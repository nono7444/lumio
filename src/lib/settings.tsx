import AsyncStorage from '@react-native-async-storage/async-storage';
import { setHapticsEnabled } from './haptics';
import * as FileSystem from 'expo-file-system/legacy';
import { createContext, ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { loadFromJellyfin, loadFromKeychain, saveToJellyfin, saveToKeychain } from './backup';

export type Addon = {
  /** URL de base, sans /manifest.json final */
  base: string;
  name: string;
  /** catalogues désactivés par l'utilisateur (clé type:id) */
  hidden?: string[];
};

export type ArrConfig = {
  url: string;
  apiKey: string;
  qualityProfileId?: number;
  rootFolderPath?: string;
  /** Sonarr v3 uniquement (ignoré par Sonarr v4) */
  languageProfileId?: number;
  /** Lance la recherche dès l'ajout */
  searchOnAdd: boolean;
};

export type RadarrConfig = ArrConfig & {
  minimumAvailability: 'announced' | 'inCinemas' | 'released';
};

export type SonarrConfig = ArrConfig & {
  seasonFolder: boolean;
};

export type JellyfinSession = {
  url: string;
  token: string;
  userId: string;
  userName: string;
  serverName?: string;
  /** Admin Jellyfin : ajout direct Radarr/Sonarr. Sinon : demandes via Seerr */
  isAdmin?: boolean;
  /** Profil de la famille : appareil Jellyfin à part (sinon Jellyfin fermerait la session du compte principal) */
  deviceId?: string;
  profile?: { id: string; name: string; avatar: string; color: string; kind: 'adult' | 'kid' };
};

/** Compte principal (admin) qui possède les profils de la famille : on revient dessus depuis « Qui regarde ? ». */
export type Household = { owner: JellyfinSession; askOnLaunch: boolean; count: number };

export type SeerrConfig = {
  url: string;
  /** Clé API (admin uniquement, facultative : la session Jellyfin suffit) */
  apiKey?: string;
  userName?: string;
};

/** Rangée de l'accueil : ordre et visibilité choisis par l'utilisateur */
export type HomeRow = { id: string; hidden?: boolean };
/** Onglet de la barre du bas */
export type TabPref = { name: string; hidden?: boolean };
export type LiveVpnConfig = {
  enabled: boolean;
  /** Démarrer le VPN automatiquement en ouvrant la Live TV */
  auto: boolean;
  onShortcut: string;
  offShortcut: string;
};

export type HomeBackground = 'titles' | 'auto' | 'halloween' | 'christmas' | 'photo';

export type BetterPostersConfig = {
  enabled: boolean;
  rating: boolean;
  genre: boolean;
  /** '' = moyenne, sinon IM, TM, RT, MC, TR, LB */
  ratingSource: string;
};

export type Settings = {
  /** Identifiant d'appareil stable, envoyé à Jellyfin */
  deviceId: string;
  jellyfin: JellyfinSession | null;
  household?: Household | null;
  /** L'utilisateur a choisi de continuer sans Jellyfin */
  skipJellyfin: boolean;
  betterPosters: BetterPostersConfig;
  seerr: SeerrConfig | null;
  homeLayout: HomeRow[];
  /** Fond du haut de l'accueil : titres du serveur, selon la saison, Halloween, Noël ou une photo choisie */
  homeBackground: HomeBackground;
  /** Photo choisie (copiée dans les fichiers de l'appli) */
  homeBackgroundPhoto?: string;
  tabsLayout: TabPref[];
  /** Apparence (Profil → Apparence) : couleurs, arrondis, reflet de l'accueil… */
  look?: Partial<import('./look').Look>;
  /** Rangées de l'onglet Bibliothèque : ordre et visibilité */
  libraryLayout: HomeRow[];
  /** Enchaîner automatiquement l'épisode suivant */
  autoNext: boolean;
  /** Vibrations au toucher (coupées par défaut) */
  haptics: boolean;
  /** Addon Stremio des sorties numériques (onglet Calendrier) */
  calendarAddon: string;
  /** Thème saisonnier : 'auto' (selon la date), 'off', ou un thème forcé */
  seasonTheme: string;
  /** Serveur du chat famille */
  chatUrl: string;
  /** Qualité de lecture Jellyfin par défaut (id de QUALITIES, 'original' = lecture directe) */
  quality: string;
  /** Moteur de lecture : mpv (lit tout, MKV inclus) ou lecteur natif du téléphone */
  player: 'mpv' | 'native';
  /** Bibliothèque : image choisie pour chaque carte (id de bibliothèque → URL) */
  libraryCovers?: Record<string, string>;
  /** TV : taille de l'interface (0,65 à 1) */
  tvScale?: number;
  /** TV : sons de navigation façon Apple TV */
  tvSounds?: boolean;
  /** Clé API v3 ou jeton v4 TMDB (obligatoire : recherche + fiches) */
  tmdbKey: string;
  language: string;
  radarr: RadarrConfig;
  sonarr: SonarrConfig;
  addons: Addon[];
  showTrending: boolean;
  /** Sources Live TV : listes IPTV (M3U, Xtream) et addons Stremio de chaînes */
  liveSources: LiveSource[];
  /** Chaînes favorites (clés « source:chaîne ») */
  liveFavorites: string[];
  /** Live TV : langue affichée ('fr' = chaînes en français, 'all' = tout, ou un code pays) */
  liveLang: string;
  /** Matchs : équipes (et joueurs) favoris, rangés en tête de l'onglet Matchs */
  liveTeams?: FavTeam[];
  /** Séries en streaming : qualité choisie (720, 1080 ou 2160 = 4K) */
  streamQuality?: number;
  /** Accueil « Divertissement & replay » : émissions choisies (vide = choix automatique) */
  replayShows?: { id: number; name: string; poster: string | null }[];
  /** VPN (Proton VPN…) piloté par des raccourcis iOS autour de la Live TV */
  liveVpn: LiveVpnConfig;
  /** Calendrier et Chat retirés de la barre du bas (migration faite une fois) */
  tabsV2?: boolean;
};

export type FavTeam = { id: string; name: string; logo?: string | null; sport: string };

export type LiveSource = {
  id: string;
  name: string;
  kind: 'm3u' | 'stremio';
  /** Lien de la liste M3U, ou adresse de l'addon Stremio */
  url: string;
};

export const DEFAULT_ADDON: Addon = {
  base: 'https://v3-cinemeta.strem.io',
  name: 'Cinemeta',
};

const newDeviceId = () =>
  'lumio-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

const DEFAULTS: Settings = {
  deviceId: '',
  jellyfin: null,
  skipJellyfin: false,
  betterPosters: { enabled: false, rating: true, genre: false, ratingSource: '' },
  player: 'mpv',
  quality: 'original',
  seerr: null,
  homeLayout: [],
  homeBackground: 'titles',
  tabsLayout: [],
  libraryLayout: [],
  autoNext: true,
  haptics: false,
  calendarAddon: 'https://releasio-pearl.vercel.app/%7B%22posterSource%22%3A%22btttr%22%2C%22badge%22%3A%22bar%22%2C%22availability%22%3A%22all%22%2C%22titleMode%22%3A%22title%22%7D',
  seasonTheme: 'auto',
  chatUrl: '',
  tmdbKey: '',
  language: 'fr-FR',
  radarr: { url: '', apiKey: '', searchOnAdd: true, minimumAvailability: 'released' },
  sonarr: { url: '', apiKey: '', searchOnAdd: true, seasonFolder: true },
  addons: [DEFAULT_ADDON],
  showTrending: true,
  liveSources: [],
  liveFavorites: [],
  liveLang: 'fr',
  liveVpn: { enabled: false, auto: false, onShortcut: 'Lumio VPN On', offShortcut: 'Lumio VPN Off' },
};

const KEY = 'lumio-native:settings:v2';
// Copie dans un fichier de l'appli : une 2e mémoire si AsyncStorage revient vide au lancement
const FILE = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}lumio-settings.json` : null;

type Stored = Partial<Settings> & { _savedAt?: number };
const parse = (raw: string | null | undefined): Stored | null => {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};
/** La copie la plus récente des trois (AsyncStorage, fichier, trousseau iOS). */
async function loadStored(): Promise<Stored | null> {
  const [a, f, k] = await Promise.all([
    AsyncStorage.getItem(KEY).then(parse).catch(() => null),
    FILE ? FileSystem.readAsStringAsync(FILE).then(parse).catch(() => null) : Promise.resolve(null),
    loadFromKeychain().catch(() => null) as Promise<Stored | null>,
  ]);
  const all = [a, f, k].filter((x): x is Stored => !!x);
  if (!all.length) return null;
  // Copies datées : la plus récente gagne ; sinon (ancien format) celle qui a une session Jellyfin
  return all.sort((x, y) => (y._savedAt ?? 0) - (x._savedAt ?? 0) || Number(!!y.jellyfin) - Number(!!x.jellyfin))[0];
}

function mergeSettings(saved: Partial<Settings>): Settings {
  return {
    ...DEFAULTS,
    ...saved,
    radarr: { ...DEFAULTS.radarr, ...saved.radarr },
    sonarr: { ...DEFAULTS.sonarr, ...saved.sonarr },
    // Better Posters retiré : toujours désactivé, même s'il était activé avant
    betterPosters: { ...DEFAULTS.betterPosters, ...saved.betterPosters, enabled: false },
    liveVpn: { ...DEFAULTS.liveVpn, ...saved.liveVpn },
    // Calendrier et Chat passent en haut de l'accueil : retirés une fois de la barre du bas
    tabsLayout: saved.tabsV2
      ? (saved.tabsLayout ?? [])
      : (saved.tabsLayout ?? []).map((t) => (t.name === 'calendar' || t.name === 'chat' ? { ...t, hidden: true } : t)),
    tabsV2: true,
    // Seerr n'est plus utilisé : les demandes passent par le serveur Lumio
    seerr: null,
  };
}

/** Garde uniquement les réglages locaux réellement renseignés (pour ne pas écraser ceux du serveur par des vides). */
function stripEmpty(s: Settings): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const [k, v] of Object.entries(s) as [keyof Settings, unknown][]) {
    if (v === '' || v == null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (k === 'radarr' || k === 'sonarr') {
      if (!(v as { url?: string }).url) continue;
    }
    (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

type Ctx = {
  settings: Settings;
  ready: boolean;
  update: (patch: Partial<Settings>) => Promise<void>;
};

const SettingsContext = createContext<Ctx | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  // Vibrations : suivent le réglage (coupées par défaut)
  useEffect(() => setHapticsEnabled(settings.haptics === true), [settings.haptics]);
  const [ready, setReady] = useState(false);
  const current = useRef(settings);
  current.current = settings;

  const keychainTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cloudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loaded = useRef(false);
  const flush = useCallback((next: Settings) => {
    // Rien n'est écrit avant d'avoir relu les réglages (sinon les valeurs par défaut écraseraient la session)
    if (!loaded.current) return;
    const json = JSON.stringify({ ...next, _savedAt: Date.now() });
    AsyncStorage.setItem(KEY, json).catch(() => {});
    if (FILE) FileSystem.writeAsStringAsync(FILE, json).catch(() => {});
    return json;
  }, []);

  useEffect(() => {
    (async () => {
      // Appli réinstallée ou AsyncStorage vide : la copie fichier ou celle du trousseau iOS prend le relais
      const stored = await loadStored();
      let saved: Partial<Settings> | null = null;
      if (stored) {
        const { _savedAt: _t, ...rest } = stored;
        saved = rest;
      }
      if (saved) {
        const merged = mergeSettings(saved);
        current.current = merged;
        setSettings(merged);
      }
      // Identifiant d'appareil généré une fois pour toutes
      if (!current.current.deviceId) {
        const next = { ...current.current, deviceId: newDeviceId() };
        current.current = next;
        setSettings(next);
      }
      loaded.current = true;
      const json = flush(current.current);
      if (json) saveToKeychain(json);
      setReady(true);
    })();
  }, [flush]);

  // Appli mise en arrière-plan (avant d'être fermée) : tout est réécrit tout de suite, trousseau compris
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') {
        const json = flush(current.current);
        if (json) saveToKeychain(json);
      }
    });
    return () => sub.remove();
  }, [flush]);

  const persist = useCallback((next: Settings, cloud: boolean) => {
    const json = flush(next);
    if (!json) return;
    if (keychainTimer.current) clearTimeout(keychainTimer.current);
    keychainTimer.current = setTimeout(() => saveToKeychain(json), 800);
    if (cloud && next.jellyfin) {
      if (cloudTimer.current) clearTimeout(cloudTimer.current);
      cloudTimer.current = setTimeout(() => saveToJellyfin(next), 3000);
    }
  }, [flush]);

  const update = useCallback(
    async (patch: Partial<Settings>) => {
      const prev = current.current;
      let next = { ...prev, ...patch };
      // Nouvelle connexion Jellyfin : on restaure les réglages enregistrés sur le serveur
      if (patch.jellyfin && patch.jellyfin.token !== prev.jellyfin?.token) {
        const cloud = await loadFromJellyfin(next);
        if (cloud) {
          // Appli neuve (rien de configuré) : le serveur fait foi ; sinon les réglages locaux priment
          const fresh = !prev.tmdbKey && !prev.radarr.url && !prev.sonarr.url && !prev.seerr;
          const base = fresh ? cloud : { ...cloud, ...stripEmpty(next) };
          next = { ...mergeSettings(base), jellyfin: next.jellyfin, household: next.household, deviceId: next.deviceId, skipJellyfin: false };
        }
      }
      current.current = next;
      setSettings(next);
      persist(next, true);
    },
    [persist]
  );

  return (
    <SettingsContext.Provider value={{ settings, ready, update }}>{children}</SettingsContext.Provider>
  );
}

export function useSettings() {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings hors de SettingsProvider');
  return ctx;
}

export const hasTmdb = (s: Settings) => Boolean(s.tmdbKey.trim());

/** Utilisateur qui peut piloter Radarr/Sonarr directement (admin Jellyfin, ou pas de Jellyfin du tout) */
export const isManager = (s: Settings) => !s.jellyfin || s.jellyfin.isAdmin !== false;

/** Prêt à ajouter : URL, clé, profil et dossier racine choisis. */
export const arrReady = (c: ArrConfig) =>
  Boolean(c.url && c.apiKey && c.qualityProfileId && c.rootFolderPath);
