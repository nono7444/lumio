// Lumio → univers Twitch : lancer un live ou une rediffusion depuis n'importe quel écran (Accueil, Parcourir, Rediffs).
// Qualité et « sans pub » : les choix faits dans l'onglet Rediffs (gardés sur le téléphone).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { Alert } from 'react-native';

import type { Settings } from './settings';
import { fmtDay, twitchApi, type TwitchLive, type TwitchQuality, type TwitchVod } from './twitch';

export const TWITCH = '#9146FF';
export const TWITCH_SOFT = '#BF94FF';
const QKEY = 'lumio:twitch-qualite';
const ADKEY = 'lumio:twitch-sanspub';

/** Qualité voulue → la plus proche proposée (même hauteur ou en dessous). */
export function pickQuality(list: TwitchQuality[], want: string): TwitchQuality | null {
  if (want === 'auto' || !list.length) return null;
  const exact = list.find((q) => q.id === want);
  if (exact) return exact;
  if (want === 'chunked') return list.find((q) => q.id === 'chunked') ?? list[0];
  const h = Number(want.match(/^(\d+)/)?.[1] ?? 0);
  return list.filter((q) => q.id !== 'audio_only' && q.height <= h).sort((a, b) => b.height - a.height || b.fps - a.fps)[0] ?? list[list.length - 1];
}

async function prefs() {
  const [q, ad] = await Promise.all([AsyncStorage.getItem(QKEY).catch(() => null), AsyncStorage.getItem(ADKEY).catch(() => null)]);
  return { quality: q || 'auto', adFree: ad !== '0' };
}

export async function playTwitchLive(s: Settings, l: Pick<TwitchLive, 'login' | 'name' | 'title'>) {
  try {
    const { quality, adFree } = await prefs();
    const r = await twitchApi.live(s, l.login, adFree);
    const q = pickQuality(r.qualities ?? [], quality);
    router.push({
      pathname: '/player',
      params: {
        kind: 'url',
        uri: q?.url ?? r.url,
        hls: '1',
        title: `${l.name} · en direct`,
        subtitle: [l.title, q?.name, r.adFree ? `sans pub (${r.source})` : 'flux officiel'].filter(Boolean).join(' · '),
      },
    });
  } catch (e) {
    Alert.alert('Live indisponible', e instanceof Error ? e.message : String(e));
  }
}

export async function playTwitchVod(s: Settings, v: TwitchVod, channel: string) {
  try {
    const { quality } = await prefs();
    const r = await twitchApi.play(s, v.id);
    const q = pickQuality(r.qualities ?? [], quality);
    const start = v.progress && !v.progress.done ? v.progress.pos : 0;
    router.push({
      pathname: '/player',
      params: {
        kind: 'url',
        uri: q?.url ?? r.url,
        hls: '1',
        title: v.title,
        subtitle: `${channel} · ${fmtDay(v.createdAt)}${q ? ` · ${q.name}` : ''}`,
        start: String(Math.floor(start)),
        twitch: v.id,
        twitchLen: String(v.length),
      },
    });
  } catch (e) {
    Alert.alert('Lecture impossible', e instanceof Error ? e.message : String(e));
  }
}

/** « 1,8 k », « 181 k », « 141 » */
export const fmtViewers = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace('.', ',')} k` : String(n));
/** Durée façon Twitch : « 26:39:10 », « 5:43:00 » */
export const fmtClock = (sec: number) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
export const liveThumb = (login: string, w = 440, h = 248) => `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-${w}x${h}.jpg?t=${Math.floor(Date.now() / 60000)}`;
