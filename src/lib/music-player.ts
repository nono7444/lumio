// Lumio Musique : le lecteur de musique (un seul pour l'appli). File d'attente, aléatoire, répétition, arrière-plan,
// écran verrouillé, lecture signalée à Jellyfin. Le lecteur de livres audio est mis en pause quand la musique démarre.
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer, type AudioStatus } from 'expo-audio';
import { useSyncExternalStore } from 'react';

import { claimAudio, registerAudio } from './audio-focus';
import { artistsOf, musicApi, musicImage, musicStreamUrl, type MusicItem } from './music';
import type { Settings } from './settings';

export type Repeat = 'off' | 'all' | 'one';
type State = {
  queue: MusicItem[];
  /** Ordre de lecture (indices dans queue) : mélangé en aléatoire */
  order: number[];
  at: number; // position dans order
  pos: number;
  dur: number;
  playing: boolean;
  buffering: boolean;
  shuffle: boolean;
  repeat: Repeat;
  /** D'où vient la file : « Album · Nom », « Playlist · Nom »… */
  from: string;
};

let state: State = { queue: [], order: [], at: 0, pos: 0, dur: 0, playing: false, buffering: false, shuffle: false, repeat: 'off', from: '' };
const subs = new Set<() => void>();
const set = (p: Partial<State>) => {
  state = { ...state, ...p };
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => (subs.add(f), () => subs.delete(f));
export const useMusic = () => useSyncExternalStore(subscribe, () => state);
export const musicState = () => state;
export const currentTrack = (st: State = state) => (st.order.length ? st.queue[st.order[st.at]] ?? null : null);

let player: AudioPlayer | null = null;
let settingsRef: Settings | null = null;
let lastReport = 0;
let reported: string | null = null;

async function ensure() {
  if (player) return player;
  await setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: true, interruptionMode: 'doNotMix' }).catch(() => {});
  player = createAudioPlayer(null, { updateInterval: 500 });
  player.addListener('playbackStatusUpdate', onStatus);
  return player;
}

function shuffled(n: number, first: number) {
  const rest = Array.from({ length: n }, (_, i) => i).filter((i) => i !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [first, ...rest];
}

function lockScreen(t: MusicItem) {
  if (!player || !settingsRef) return;
  try {
    player.setActiveForLockScreen(
      true,
      { title: t.Name, artist: artistsOf(t) || undefined, albumTitle: t.Album ?? undefined, artworkUrl: musicImage(settingsRef, t, 600) },
      { showSeekForward: false, showSeekBackward: false }
    );
  } catch {}
}

function onStatus(st: AudioStatus) {
  set({ pos: st.currentTime, dur: st.duration || state.dur, playing: st.playing, buffering: st.isBuffering });
  const t = currentTrack();
  if (t && settingsRef && Date.now() - lastReport > 10_000) {
    lastReport = Date.now();
    musicApi.reportProgress(settingsRef, t.Id, st.currentTime, !st.playing);
  }
  if (st.didJustFinish) onEnd();
}

function onEnd() {
  if (state.repeat === 'one') {
    player?.seekTo(0).catch(() => {});
    player?.play();
    return;
  }
  if (state.at + 1 < state.order.length) return loadAt(state.at + 1, true);
  if (state.repeat === 'all' && state.order.length) return loadAt(0, true);
  set({ playing: false });
}

function loadAt(at: number, autoplay: boolean) {
  if (!player || !settingsRef) return;
  const prev = currentTrack();
  if (prev && reported === prev.Id) musicApi.reportStop(settingsRef, prev.Id, state.pos);
  set({ at, pos: 0, dur: 0 });
  const t = currentTrack();
  const uri = t && musicStreamUrl(settingsRef, t.Id);
  if (!t || !uri) return;
  player.replace({ uri });
  if (autoplay) player.play();
  lockScreen(t);
  reported = t.Id;
  musicApi.reportStart(settingsRef, t.Id);
}

/** Joue une liste de titres à partir de l'un d'eux (aléatoire : ce titre d'abord, le reste mélangé). */
export async function playTracks(s: Settings, tracks: MusicItem[], start = 0, opts: { shuffle?: boolean; from?: string } = {}) {
  if (!tracks.length) return;
  settingsRef = s;
  await ensure();
  claimAudio('music');
  const shuffle = opts.shuffle ?? state.shuffle;
  const first = opts.shuffle && start === 0 ? Math.floor(Math.random() * tracks.length) : start;
  const order = shuffle ? shuffled(tracks.length, first) : tracks.map((_, i) => i);
  set({ queue: tracks, order, shuffle, from: opts.from ?? '' });
  loadAt(shuffle ? 0 : first, true);
}

/** Ajoute après le titre en cours (« Lire ensuite ») ou à la fin. */
export function enqueue(tracks: MusicItem[], next = false) {
  if (!state.queue.length) return;
  const base = state.queue.length;
  const queue = [...state.queue, ...tracks];
  const added = tracks.map((_, i) => base + i);
  const order = next ? [...state.order.slice(0, state.at + 1), ...added, ...state.order.slice(state.at + 1)] : [...state.order, ...added];
  set({ queue, order });
}

/** Les titres à venir, dans l'ordre de lecture. */
export const upNext = (st: State = state) => st.order.slice(st.at + 1).map((i) => st.queue[i]);
export function jumpTo(offset: number) {
  loadAt(state.at + 1 + offset, true);
}

export function toggle() {
  if (!player || !currentTrack()) return;
  if (state.playing) player.pause();
  else {
    claimAudio('music');
    player.play();
  }
}
export function next() {
  if (state.at + 1 < state.order.length) loadAt(state.at + 1, true);
  else if (state.repeat === 'all' && state.order.length) loadAt(0, true);
}
/** Début du titre, ou titre précédent si on vient de le commencer. */
export function prev() {
  if (state.pos > 4 || state.at === 0) {
    player?.seekTo(0).catch(() => {});
    return;
  }
  loadAt(state.at - 1, true);
}
export function seekTo(sec: number) {
  if (!player) return;
  player.seekTo(Math.max(0, Math.min(sec, state.dur || sec))).catch(() => {});
  set({ pos: sec });
}
export function setShuffle(on: boolean) {
  if (!state.queue.length) return set({ shuffle: on });
  const cur = state.order[state.at];
  const order = on ? shuffled(state.queue.length, cur) : state.queue.map((_, i) => i);
  set({ shuffle: on, order, at: on ? 0 : cur });
}
export const cycleRepeat = () => set({ repeat: state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off' });

/** Met la musique en pause (quand un livre audio démarre). */
export function pauseMusic() {
  if (state.playing) player?.pause();
}
registerAudio('music', pauseMusic);
export function stopMusic() {
  const t = currentTrack();
  if (t && settingsRef) musicApi.reportStop(settingsRef, t.Id, state.pos);
  player?.pause();
  try {
    player?.clearLockScreenControls();
  } catch {}
  set({ queue: [], order: [], at: 0, playing: false, from: '' });
}
