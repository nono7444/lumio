// Lumio : les univers de l'appli (films et séries Jellyfin, Lumio Auto pour l'admin, livres, livres audio, TV en direct).
// Twitch (admin) : univers façon appli Twitch — Accueil (Suivis / Live), Parcourir, Rediffs ; juste au-dessus des Réglages.
// Le choix est gardé sur le téléphone ; Films & séries est l'univers par défaut.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

import { IS_AUDIO, IS_BOOKS } from './variant';

export type Universe = 'media' | 'auto' | 'books' | 'audio' | 'music' | 'tv' | 'twitch';
export const UNIVERSES: { id: Universe; label: string; icon: 'film' | 'headset' | 'library' | 'tv' | 'flash' | 'settings' | 'logo-twitch' | 'musical-notes'; home: string; admin?: boolean }[] = [
  { id: 'media', label: 'Films & séries', icon: 'film', home: 'index' },
  { id: 'tv', label: 'TV en direct', icon: 'tv', home: 'live' },
  { id: 'books', label: 'Livres', icon: 'library', home: 'shelf' },
  { id: 'music', label: 'Musique', icon: 'musical-notes', home: 'mhome' },
  { id: 'audio', label: 'Livres audio', icon: 'headset', home: 'listen' },
  { id: 'twitch', label: 'Twitch', icon: 'logo-twitch', home: 'thome', admin: true },
  // Réglages (ex-Lumio Auto) : gestion du serveur, torrents, demandes, rediffusions Twitch — réservé à l'admin
  { id: 'auto', label: 'Réglages', icon: 'settings', home: 'perf', admin: true },
];
/** Onglets de chaque univers (le Profil est commun). */
export const UNIVERSE_TABS: Record<Universe, string[]> = {
  media: ['index', 'search', 'library', 'calendar', 'watchlist', 'settings'],
  auto: ['perf', 'seed', 'demandes', 'proposals', 'iptv-admin', 'qbit', 'disks', 'server', 'playing', 'settings'],
  books: ['shelf', 'findbook', 'booktop', 'settings'],
  audio: ['listen', 'find', 'settings'],
  music: ['mhome', 'mlib', 'msearch', 'settings'],
  tv: ['live', 'guide', 'matches', 'settings'],
  twitch: ['thome', 'tbrowse', 'twitch', 'settings'],
};

const KEY = 'lumio:univers';
let current: Universe = IS_AUDIO ? 'audio' : IS_BOOKS ? 'books' : 'media';
const subs = new Set<() => void>();
// Univers relu au lancement : la barre d'onglets doit encore ouvrir son écran d'accueil (l'appli démarre sur Accueil)
let restoredPending = false;
export function takeRestoredUniverse() {
  const v = restoredPending;
  restoredPending = false;
  return v;
}
AsyncStorage.getItem(KEY)
  .then((raw) => {
    const v = raw;
    if ((v === 'audio' || v === 'music' || v === 'books' || v === 'media' || v === 'tv' || v === 'auto' || v === 'twitch') && !IS_AUDIO && !IS_BOOKS && v !== current) {
      current = v;
      restoredPending = true;
      subs.forEach((f) => f());
    }
  })
  .catch(() => {});

export function setUniverse(u: Universe) {
  if (u === current) return;
  current = u;
  AsyncStorage.setItem(KEY, u).catch(() => {});
  subs.forEach((f) => f());
}
export const getUniverse = () => current;
export const useUniverse = () =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => current
  );
