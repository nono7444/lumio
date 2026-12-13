// Lumio Musique : titres téléchargés pour écouter hors ligne (comme Finamp). Le fichier d'origine est gardé sur le
// téléphone ; le lecteur le prend à la place du serveur. Liste gardée dans AsyncStorage. Code original Lumio.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { useSyncExternalStore } from 'react';

import { devId } from './jellyfin';
import type { MusicItem } from './music';
import type { Settings } from './settings';

type Entry = { uri: string; size: number; at: number; item: MusicItem };
type State = { files: Record<string, Entry>; queue: string[]; current: string | null; progress: number; error: string | null };

const KEY = 'lumio:musique-hors-ligne';
const DIR = `${FileSystem.documentDirectory}musique/`;
let state: State = { files: {}, queue: [], current: null, progress: 0, error: null };
const pending = new Map<string, MusicItem>();
const subs = new Set<() => void>();
const set = (p: Partial<State>) => {
  state = { ...state, ...p };
  subs.forEach((f) => f());
};
export const useOffline = () => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => state);

let loaded = false;
async function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) set({ files: JSON.parse(raw) });
  } catch {}
}
load();
const persist = () => AsyncStorage.setItem(KEY, JSON.stringify(state.files)).catch(() => {});

/** Fichier du téléphone pour ce titre (null s'il n'est pas téléchargé). */
export const localUri = (id: string) => state.files[id]?.uri ?? null;
export const isOffline = (id: string) => Boolean(state.files[id]);
export const offlineTracks = () =>
  Object.values(state.files)
    .sort((a, b) => b.at - a.at)
    .map((e) => e.item);
export const offlineSize = () => Object.values(state.files).reduce((n, e) => n + e.size, 0);

const EXT: Record<string, string> = { 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };

/** Ajoute des titres à la file de téléchargement (un à la fois). */
export async function downloadTracks(s: Settings, tracks: MusicItem[]) {
  await load();
  const add = tracks.filter((t) => !state.files[t.Id] && !pending.has(t.Id));
  if (!add.length) return;
  for (const t of add) pending.set(t.Id, t);
  set({ queue: [...state.queue, ...add.map((t) => t.Id)], error: null });
  if (!state.current) run(s);
}

async function run(s: Settings) {
  await FileSystem.makeDirectoryAsync(DIR, { intermediates: true }).catch(() => {});
  while (state.queue.length) {
    const [id, ...rest] = state.queue;
    const item = pending.get(id);
    set({ queue: rest, current: id, progress: 0 });
    const j = s.jellyfin;
    if (!item || !j) continue;
    const tmp = `${DIR}${id}.part`;
    try {
      const url = `${j.url}/Audio/${id}/stream?static=true&DeviceId=${encodeURIComponent(devId(s) || 'lumio')}&api_key=${j.token}`;
      const dl = FileSystem.createDownloadResumable(url, tmp, {}, (p) => {
        if (p.totalBytesExpectedToWrite > 0) set({ progress: p.totalBytesWritten / p.totalBytesExpectedToWrite });
      });
      const r = await dl.downloadAsync();
      if (!r || r.status >= 400) throw new Error(`HTTP ${r?.status ?? '?'}`);
      const type = String(r.headers['Content-Type'] ?? r.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const uri = `${DIR}${id}.${EXT[type] ?? 'mp3'}`;
      await FileSystem.deleteAsync(uri, { idempotent: true });
      await FileSystem.moveAsync({ from: tmp, to: uri });
      const info = await FileSystem.getInfoAsync(uri);
      set({ files: { ...state.files, [id]: { uri, size: info.exists ? (info.size ?? 0) : 0, at: Date.now(), item } } });
      persist();
    } catch (e: any) {
      await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
      set({ error: `${item.Name} : ${e?.message ?? e}` });
    } finally {
      pending.delete(id);
    }
  }
  set({ current: null, progress: 0 });
}

export async function removeOffline(ids: string[]) {
  const files = { ...state.files };
  for (const id of ids) {
    const e = files[id];
    if (e) await FileSystem.deleteAsync(e.uri, { idempotent: true }).catch(() => {});
    delete files[id];
  }
  set({ files });
  persist();
}
