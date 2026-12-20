// Mise à jour depuis l'appli, sans passer par FlareStore :
// — iPhone / iPad : le serveur Lumio signe chaque version avec le certificat de l'admin → lien itms-services:// que
//   iOS installe directement (par-dessus, réglages conservés) ;
// — Android : l'APK est téléchargé dans l'appli, puis l'installateur d'Android s'ouvre.
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import { useEffect, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';

import { ANDROID_APK_URL } from './app-update';
import { serverCall } from './chat';
import type { Settings } from './settings';

export type ServerUpdate = {
  ios: { version: string | null; notes: string | null; install: string | null; signing: string; progress: number | null };
  android: { apk: string };
};

let cache: { at: number; data: ServerUpdate | null } = { at: 0, data: null };
const listeners = new Set<() => void>();

export async function refreshServerUpdate(s: Settings, force = false) {
  if (!s.chatUrl || !s.jellyfin) return null;
  if (!force && Date.now() - cache.at < 5 * 60_000) return cache.data;
  try {
    cache = { at: Date.now(), data: await serverCall<ServerUpdate>(s, '/api/app/update') };
  } catch {
    cache = { at: Date.now(), data: cache.data };
  }
  listeners.forEach((l) => l());
  return cache.data;
}

/** Ce que le serveur propose pour la mise à jour (version signée iPhone, APK Android). */
export function useServerUpdate(s: Settings) {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    refreshServerUpdate(s);
    const sub = AppState.addEventListener('change', (st) => st === 'active' && refreshServerUpdate(s));
    return () => {
      listeners.delete(l);
      sub.remove();
    };
  }, [s.chatUrl, s.jellyfin?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  return cache.data;
}

/** L'iPhone peut-il installer la mise à jour directement ? (version signée prête sur le serveur) */
export const iosDirectInstall = (u: ServerUpdate | null, version?: string | null) =>
  Platform.OS === 'ios' && !!u?.ios.install && (!version || u.ios.version === version);

/**
 * Lance la mise à jour. [onProgress] reçoit 0 → 1 pendant le téléchargement de l'APK (Android).
 * Renvoie un message à afficher si ça n'a pas pu se faire tout seul.
 */
export async function installUpdate(s: Settings, onProgress?: (p: number) => void): Promise<string | null> {
  if (Platform.OS === 'ios') {
    const u = await refreshServerUpdate(s, true);
    if (!u?.ios.install) {
      if (u?.ios.signing === 'downloading' || u?.ios.signing === 'signing') return 'La nouvelle version est en cours de préparation sur le serveur : réessaie dans une minute.';
      return 'La mise à jour directe n’est pas encore réglée sur le serveur : mets à jour depuis FlareStore.';
    }
    // iOS demande « Installer Lumio ? », télécharge et remplace l'appli (Lumio se ferme pendant l'installation)
    await Linking.openURL(u.ios.install);
    return null;
  }
  if (Platform.OS === 'android') {
    const file = `${FileSystem.cacheDirectory}lumio-update.apk`;
    await FileSystem.deleteAsync(file, { idempotent: true }).catch(() => {});
    const dl = FileSystem.createDownloadResumable(ANDROID_APK_URL, file, {}, (p) => {
      if (p.totalBytesExpectedToWrite > 0) onProgress?.(p.totalBytesWritten / p.totalBytesExpectedToWrite);
    });
    const res = await dl.downloadAsync();
    if (!res || res.status < 200 || res.status >= 300) return 'Téléchargement impossible : vérifie ta connexion et réessaie.';
    const uri = await FileSystem.getContentUriAsync(res.uri);
    try {
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
        data: uri,
        type: 'application/vnd.android.package-archive',
        flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
      });
    } catch {
      // Installateur introuvable : on ouvre le lien dans le navigateur
      await Linking.openURL(ANDROID_APK_URL).catch(() => {});
    }
    return null;
  }
  return null;
}
