// Erreurs Lumio : plantages et erreurs de lecture envoyés au serveur Lumio (même idée que GlitchTip / Sentry).
// L'admin les voit regroupées dans Profil → Serveur → Erreurs des applis. Rien ne part ailleurs que sur ton serveur.
// Hors connexion (ou plantage au démarrage), elles attendent dans l'appareil et partent au lancement suivant.
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { useEffect } from 'react';
import { Platform } from 'react-native';

import { serverCall } from '@/lib/chat';
import { useSettings, type Settings } from '@/lib/settings';

export type ErrorKind = 'crash' | 'error' | 'player' | 'freeze';
type Pending = { kind: ErrorKind; message: string; stack?: string; context?: Record<string, unknown>; at: number };

const KEY = 'lumio.errors.pending';
let current: Settings | null = null;
let sending = false;

const base = () => ({
  app: 'lumio',
  version: `${Constants.expoConfig?.version ?? '?'} (${Platform.OS})`,
  device: Platform.OS === 'ios' ? (Platform.isPad ? 'iPad' : 'iPhone') : String((Platform.constants as { Model?: string })?.Model ?? 'Android'),
  os: `${Platform.OS} ${Platform.Version}`,
});

async function readPending(): Promise<Pending[]> {
  try {
    return JSON.parse((await AsyncStorage.getItem(KEY)) || '[]');
  } catch {
    return [];
  }
}

async function flush() {
  const s = current;
  if (!s?.chatUrl || !s.jellyfin || sending) return;
  sending = true;
  try {
    const list = await readPending();
    const left: Pending[] = [];
    for (const e of list) {
      try {
        await serverCall(s, '/api/errors', { method: 'POST', body: JSON.stringify({ ...base(), ...e, context: { ...e.context, quand: new Date(e.at).toISOString() } }) });
      } catch {
        left.push(e);
      }
    }
    await AsyncStorage.setItem(KEY, JSON.stringify(left.slice(-20)));
  } finally {
    sending = false;
  }
}

/** Envoie une erreur au serveur Lumio (gardée dans l'appareil si le serveur ne répond pas). */
export function reportError(kind: ErrorKind, err: unknown, context?: Record<string, unknown>) {
  const e = err instanceof Error ? err : new Error(String(err));
  const item: Pending = { kind, message: e.message || String(err), stack: e.stack, context, at: Date.now() };
  readPending()
    .then((l) => AsyncStorage.setItem(KEY, JSON.stringify([...l, item].slice(-20))))
    .then(flush)
    .catch(() => {});
}

// Plantage JavaScript : on le garde, puis on laisse React Native faire comme d'habitude
const EU = (globalThis as { ErrorUtils?: { getGlobalHandler: () => (e: unknown, fatal?: boolean) => void; setGlobalHandler: (h: (e: unknown, fatal?: boolean) => void) => void } }).ErrorUtils;
if (EU && !(globalThis as { __lumioErrors?: boolean }).__lumioErrors) {
  (globalThis as { __lumioErrors?: boolean }).__lumioErrors = true;
  const prev = EU.getGlobalHandler();
  EU.setGlobalHandler((e, fatal) => {
    const er = e instanceof Error ? e : new Error(String(e));
    // Écrit tout de suite (l'appli peut se fermer juste après), envoi au prochain lancement si besoin
    readPending()
      .then((l) => AsyncStorage.setItem(KEY, JSON.stringify([...l, { kind: fatal ? 'crash' : 'error', message: er.message, stack: er.stack, at: Date.now() }].slice(-20))))
      .then(flush)
      .catch(() => {});
    prev(e, fatal);
  });
}

/** Branché une fois à la racine : connaît le serveur et envoie ce qui attendait. */
export function useErrorReporter() {
  const { settings } = useSettings();
  useEffect(() => {
    current = settings;
    flush().catch(() => {});
  }, [settings]);
}

// ── Lecture côté admin ──
export type ErrorEvent = { at: number; user: string; version: string; device: string; os: string; stack: string; context: Record<string, string> };
export type ErrorIssue = {
  id: string;
  app: 'lumio' | 'lumio-tv';
  kind: ErrorKind;
  message: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  users: string[];
  status: 'open' | 'resolved';
  events: ErrorEvent[];
};
export const errorsApi = {
  list: (s: Settings) => serverCall<{ issues: ErrorIssue[] }>(s, '/api/errors').then((r) => r.issues ?? []),
  resolve: (s: Settings, id: string) => serverCall(s, `/api/errors/${id}/resolve`, { method: 'POST', body: '{}' }),
  reopen: (s: Settings, id: string) => serverCall(s, `/api/errors/${id}/reopen`, { method: 'POST', body: '{}' }),
  remove: (s: Settings, id: string) => serverCall(s, `/api/errors/${id}`, { method: 'DELETE' }),
  clear: (s: Settings) => serverCall(s, '/api/errors', { method: 'DELETE' }),
};
