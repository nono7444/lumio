// Client de l'API Jellyfin : connexion, bibliothèque, lecture, suivi de progression.
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { serverCall } from './chat';
import type { JellyfinSession, Settings } from './settings';

export const TICKS_PER_SECOND = 10_000_000;

export type JfItem = {
  Id: string;
  Name: string;
  Type: 'Movie' | 'Series' | 'Season' | 'Episode' | 'BoxSet' | 'CollectionFolder' | 'Folder' | string;
  CollectionType?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  Overview?: string;
  OfficialRating?: string;
  CommunityRating?: number;
  RunTimeTicks?: number;
  Genres?: string[];
  Tags?: string[];
  Path?: string;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ChildCount?: number;
  ImageTags?: { Primary?: string; Logo?: string; Thumb?: string; Backdrop?: string };
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  SeriesPrimaryImageTag?: string;
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  ProviderIds?: { Tmdb?: string; Imdb?: string; Tvdb?: string };
  UserData?: {
    PlaybackPositionTicks?: number;
    PlayedPercentage?: number;
    Played?: boolean;
    UnplayedItemCount?: number;
    IsFavorite?: boolean;
  };
  People?: { Id: string; Name: string; Role?: string; Type: string; PrimaryImageTag?: string }[];
};

export type JfMediaSource = {
  Id: string;
  Container?: string;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  TranscodingUrl?: string;
  RunTimeTicks?: number;
  Name?: string;
  MediaStreams?: { Type?: string; Height?: number; Width?: number }[];
};

export class JellyfinError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

const VERSION = Constants.expoConfig?.version ?? '1.0.0';
const DEVICE_NAME = Platform.isTV ? 'Android TV' : Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'web' ? 'Mac' : 'Android';

const trimUrl = (u: string) => {
  let url = u.trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'http://' + url;
  // L'URL de l'interface web (…/web/index.html) n'est pas celle de l'API
  return url.replace(/\/web(\/.*)?$/i, '');
};

function authHeader(deviceId: string, token?: string) {
  const parts = [
    `Client="Lumio"`,
    `Device="${DEVICE_NAME}"`,
    `DeviceId="${deviceId || 'lumio'}"`,
    `Version="${VERSION}"`,
  ];
  if (token) parts.push(`Token="${token}"`);
  return `MediaBrowser ${parts.join(', ')}`;
}

async function call<T>(
  base: string,
  deviceId: string,
  token: string | undefined,
  path: string,
  init?: RequestInit,
  timeoutMs = 20000
): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${trimUrl(base)}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: {
        Accept: 'application/json',
        Authorization: authHeader(deviceId, token),
        'X-Emby-Authorization': authHeader(deviceId, token),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (!res.ok) {
      if (res.status === 401) throw new JellyfinError('Identifiants refusés ou session expirée', 401);
      throw new JellyfinError(`HTTP ${res.status}`, res.status);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new JellyfinError('Serveur injoignable (délai dépassé)');
    if (e instanceof JellyfinError) throw e;
    throw new JellyfinError(`Serveur injoignable : ${e?.message ?? e}`);
  } finally {
    clearTimeout(t);
  }
}

// ——— Connexion ———

export async function serverInfo(url: string, deviceId: string) {
  return call<{ ServerName: string; Version: string; Id: string }>(url, deviceId, undefined, '/System/Info/Public');
}

export async function login(url: string, username: string, password: string, deviceId: string): Promise<JellyfinSession> {
  const base = trimUrl(url);
  const info = await serverInfo(base, deviceId);
  const res = await call<{ AccessToken: string; User: { Id: string; Name: string } }>(
    base,
    deviceId,
    undefined,
    '/Users/AuthenticateByName',
    { method: 'POST', body: JSON.stringify({ Username: username, Pw: password }) }
  );
  const user = res.User as { Id: string; Name: string; Policy?: { IsAdministrator?: boolean } };
  return {
    url: base,
    token: res.AccessToken,
    userId: user.Id,
    userName: user.Name,
    serverName: info.ServerName,
    isAdmin: Boolean(user.Policy?.IsAdministrator),
  };
}

// ——— Connexion par code (Jellyfin Quick Connect) : pour la TV, validée depuis le téléphone ———

export async function quickConnectStart(url: string, deviceId: string) {
  const r = await call<{ Code: string; Secret: string }>(trimUrl(url), deviceId, undefined, '/QuickConnect/Initiate', { method: 'POST' });
  return { code: r.Code, secret: r.Secret };
}

export async function quickConnectReady(url: string, deviceId: string, secret: string) {
  const r = await call<{ Authenticated?: boolean }>(trimUrl(url), deviceId, undefined, `/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`);
  return Boolean(r.Authenticated);
}

export async function quickConnectLogin(url: string, deviceId: string, secret: string): Promise<JellyfinSession> {
  const base = trimUrl(url);
  const info = await serverInfo(base, deviceId);
  const res = await call<{ AccessToken: string; User: { Id: string; Name: string; Policy?: { IsAdministrator?: boolean } } }>(
    base,
    deviceId,
    undefined,
    '/Users/AuthenticateWithQuickConnect',
    { method: 'POST', body: JSON.stringify({ Secret: secret }) }
  );
  return {
    url: base,
    token: res.AccessToken,
    userId: res.User.Id,
    userName: res.User.Name,
    serverName: info.ServerName,
    isAdmin: Boolean(res.User.Policy?.IsAdministrator),
  };
}

/** Rafraîchit le rôle (admin ou non) de l'utilisateur connecté. */
export async function fetchIsAdmin(s: Settings) {
  const { get } = api(s);
  const me = await get<{ Policy?: { IsAdministrator?: boolean } }>('/Users/Me');
  return Boolean(me.Policy?.IsAdministrator);
}

export async function logout(s: Settings) {
  if (!s.jellyfin) return;
  await call(s.jellyfin.url, devId(s), s.jellyfin.token, '/Sessions/Logout', { method: 'POST' }).catch(() => {});
}

// ——— Bibliothèque ———

const episodeCache = new Map<string, { at: number; p: Promise<JfItem[]>; items?: JfItem[] }>();

const FIELDS = 'PrimaryImageAspectRatio,ProductionYear,Overview,Genres,Tags,Path,ProviderIds,CommunityRating,OfficialRating,ChildCount';

/** Identifiant d'appareil de la session en cours (chaque profil de la famille a le sien). */
export const devId = (s: Settings) => s.jellyfin?.deviceId || s.deviceId;

export function api(s: Settings) {
  const j = s.jellyfin;
  if (!j) throw new JellyfinError('Non connecté à Jellyfin');
  const get = <T,>(path: string) => call<T>(j.url, devId(s), j.token, path);
  const post = <T,>(path: string, body?: unknown) =>
    call<T>(j.url, devId(s), j.token, path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
  const del = <T,>(path: string) => call<T>(j.url, devId(s), j.token, path, { method: 'DELETE' });
  return { j, get, post, del };
}

// Dossiers de chaque bibliothèque (donnés par le serveur Lumio) : Jellyfin renvoie parfois des titres
// d'autres bibliothèques quand on lui demande une seule bibliothèque ; on garde ceux dont le chemin est dans ses dossiers.
let rootsCache: { key: string; at: number; p: Promise<Map<string, string[]>> } | null = null;
const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
function libraryRoots(s: Settings) {
  const key = `${s.chatUrl}|${s.jellyfin?.userId}`;
  if (!rootsCache || rootsCache.key !== key || Date.now() - rootsCache.at > 10 * 60_000) {
    // Jellyfin 12 : l'identifiant d'une bibliothèque vue par l'utilisateur peut différer de celui de ses réglages,
    // on fait donc aussi le lien par le nom.
    const { j, get } = api(s);
    const norm = (n?: string) => (n ?? '').trim().toLowerCase();
    const p = Promise.all([
      serverCall<{ libraries: { id: string; name: string; locations: string[] }[] }>(s, '/api/jf/libraries'),
      get<{ Items: JfItem[] }>(`/Users/${j.userId}/Views`).catch(() => ({ Items: [] as JfItem[] })),
    ])
      .then(([r, v]) => {
        const map = new Map<string, string[]>();
        for (const l of r.libraries) if (l.locations?.length) map.set(l.id, l.locations.map(normPath));
        for (const view of v.Items) {
          if (map.has(view.Id)) continue;
          const lib = r.libraries.find((l) => norm(l.name) === norm(view.Name));
          if (lib?.locations?.length) map.set(view.Id, lib.locations.map(normPath));
        }
        return map;
      })
      .catch(() => new Map<string, string[]>());
    rootsCache = { key, at: Date.now(), p };
  }
  return rootsCache.p;
}
/** Dossiers racines de toutes les bibliothèques (chemins Jellyfin), pour ne jamais déplacer une bibliothèque entière. */
export async function jfLibraryFolders(s: Settings): Promise<string[]> {
  if (!s.chatUrl) return [];
  return [...new Set([...(await libraryRoots(s)).values()].flat())];
}
async function keepIn<T extends { Path?: string }>(s: Settings, parentId: string | undefined, items: T[]): Promise<T[]> {
  if (!parentId || !s.chatUrl) return items;
  const roots = (await libraryRoots(s)).get(parentId);
  if (!roots?.length) return items;
  return items.filter((i) => {
    if (!i.Path) return true;
    const p = normPath(i.Path);
    return roots.some((r) => p === r || p.startsWith(r + '/'));
  });
}

// Index « type:tmdb:id » / « type:imdb:id » → Id Jellyfin, pour savoir si un titre est déjà sur le serveur
let providerCache: { key: string; at: number; map: Promise<Map<string, string>> } | null = null;
function providerIndex(s: Settings) {
  const key = `${s.jellyfin?.url}|${s.jellyfin?.userId}`;
  if (providerCache && providerCache.key === key && Date.now() - providerCache.at < 5 * 60_000) return providerCache.map;
  const { j, get } = api(s);
  const map = get<{ Items: JfItem[] }>(
    `/Users/${j.userId}/Items?Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds&EnableImages=false&EnableUserData=false`
  ).then(({ Items }) => {
    const m = new Map<string, string>();
    for (const i of Items) {
      const t = i.Type === 'Movie' ? 'movie' : 'tv';
      if (i.ProviderIds?.Tmdb) m.set(`${t}:tmdb:${i.ProviderIds.Tmdb}`, i.Id);
      if (i.ProviderIds?.Imdb) m.set(`${t}:imdb:${i.ProviderIds.Imdb}`, i.Id);
    }
    return m;
  });
  map.catch(() => {
    providerCache = null;
  });
  providerCache = { key, at: Date.now(), map };
  return map;
}

export type JfSession = {
  Id: string;
  UserId?: string;
  UserName?: string;
  Client?: string;
  DeviceName?: string;
  RemoteEndPoint?: string;
  LastActivityDate?: string;
  NowPlayingItem?: JfItem & {
    SeriesName?: string;
    ParentIndexNumber?: number;
    IndexNumber?: number;
    RunTimeTicks?: number;
    SeriesPrimaryImageTag?: string;
    ProductionYear?: number;
  };
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; PlayMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode' };
  TranscodingInfo?: {
    VideoCodec?: string;
    AudioCodec?: string;
    Bitrate?: number;
    Height?: number;
    IsVideoDirect?: boolean;
    IsAudioDirect?: boolean;
    CompletionPercentage?: number;
    TranscodeReasons?: string[];
    HardwareAccelerationType?: string;
  };
};

export type JfActivity = { Id: number; Name: string; Type: string; ItemId?: string; Date: string; UserId?: string; ShortOverview?: string };

export const jf = {
  /** Lumio TV : valide le code affiché sur la TV (Jellyfin Quick Connect) avec le compte de ce téléphone. */
  authorizeTv: (s: Settings, code: string) =>
    api(s).post<unknown>(`/QuickConnect/Authorize?code=${encodeURIComponent(code.replace(/\s+/g, ''))}`),

  /** Admin : sessions actives du serveur (qui regarde quoi). */
  sessions: (s: Settings) => api(s).get<JfSession[]>('/Sessions?ActiveWithinSeconds=900'),
  /** Historique de visionnage (journal d'activité Jellyfin, admin) : lectures démarrées, tous les comptes */
  history: (s: Settings, limit = 150) =>
    api(s).get<{ Items: JfActivity[] }>(`/System/ActivityLog/Entries?startIndex=0&limit=${limit}&hasUserId=true`),

  /** Oublie l'index des titres (après un téléchargement terminé, pour voir le nouveau film). */
  invalidateIndex: () => {
    providerCache = null;
  },

  views: (s: Settings) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Users/${j.userId}/Views`).then((r) =>
      r.Items.filter((v) => !v.CollectionType || ['movies', 'tvshows', 'mixed', 'homevideos', 'boxsets'].includes(v.CollectionType))
    );
  },

  resume: (s: Settings) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(
      `/Users/${j.userId}/Items/Resume?Limit=20&MediaTypes=Video&Fields=${FIELDS}&EnableImageTypes=Primary,Backdrop,Thumb`
    ).then((r) => r.Items);
  },

  /** Prochain épisode à regarder d'une série (ou le premier si rien n'est commencé) */
  seriesNextUp: async (s: Settings, seriesId: string): Promise<JfItem | null> => {
    const { j, get } = api(s);
    const up = await get<{ Items: JfItem[] }>(`/Shows/NextUp?UserId=${j.userId}&SeriesId=${seriesId}&Limit=1&Fields=${FIELDS}`).then((r) => r.Items[0]);
    if (up) return up;
    const eps = await get<{ Items: JfItem[] }>(`/Shows/${seriesId}/Episodes?UserId=${j.userId}&Limit=1&Fields=${FIELDS}`).then((r) => r.Items);
    return eps[0] ?? null;
  },

  nextUp: (s: Settings) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Shows/NextUp?UserId=${j.userId}&Limit=20&Fields=${FIELDS}`).then((r) => r.Items);
  },

  latest: (s: Settings, parentId: string) => {
    const { j, get } = api(s);
    return get<JfItem[]>(`/Users/${j.userId}/Items/Latest?ParentId=${parentId}&Limit=30&Fields=${FIELDS}&GroupItems=true`).then((l) =>
      keepIn(s, parentId, l)
    );
  },

  items: (
    s: Settings,
    opts: {
      parentId?: string;
      types?: string;
      sort?: string;
      order?: 'Ascending' | 'Descending';
      start?: number;
      limit?: number;
      search?: string;
      filters?: string;
      genres?: string;
    }
  ) => {
    const { j, get } = api(s);
    const q = new URLSearchParams({
      Recursive: 'true',
      Fields: FIELDS,
      SortBy: opts.sort ?? 'SortName',
      SortOrder: opts.order ?? 'Ascending',
      StartIndex: String(opts.start ?? 0),
      Limit: String(opts.limit ?? 60),
      EnableTotalRecordCount: 'true',
    });
    if (opts.parentId) q.set('ParentId', opts.parentId);
    if (opts.types) q.set('IncludeItemTypes', opts.types);
    if (opts.search) q.set('SearchTerm', opts.search);
    if (opts.filters) q.set('Filters', opts.filters);
    if (opts.genres) q.set('Genres', opts.genres);
    return get<{ Items: JfItem[]; TotalRecordCount: number }>(`/Users/${j.userId}/Items?${q}`).then(async (r) => {
      // Pour la pagination, StartIndex compte les titres reçus (même ceux écartés ici)
      const kept = await keepIn(s, opts.parentId, r.Items);
      return { ...r, Items: kept, Received: r.Items.length };
    });
  },

  /**
   * Derniers ajouts, mais seulement les sorties de l'année en cours et des suivantes (et de l'année d'avant tant qu'il y en a peu) :
   * films sortis cette année, séries commencées cette année (pas les nouvelles saisons d'anciennes séries).
   * Ordre : du plus récemment ajouté sur le serveur au plus ancien.
   */
  recentReleases: async (
    s: Settings,
    opts: { parentId?: string; kind: 'movies' | 'series' | 'both'; limit?: number }
  ): Promise<JfItem[]> => {
    const { j, get } = api(s);
    const limit = opts.limit ?? 30;
    const run = async (year: number) => {
      const since = `${year}-01-01T00:00:00Z`;
      const base = (types: string, n: number) => {
        const q = new URLSearchParams({
          Recursive: 'true',
          IncludeItemTypes: types,
          MinPremiereDate: since,
          SortBy: 'DateCreated',
          SortOrder: 'Descending',
          Limit: String(n),
          Fields: `${FIELDS},DateCreated,PremiereDate`,
        });
        if (opts.parentId) q.set('ParentId', opts.parentId);
        return get<{ Items: (JfItem & { DateCreated?: string })[] }>(`/Users/${j.userId}/Items?${q}`).then((r) => r.Items);
      };
      const [movies, series] = await Promise.all([
        opts.kind !== 'series' ? base('Movie', opts.parentId ? limit * 3 : limit).then((l) => keepIn(s, opts.parentId, l)) : Promise.resolve([]),
        opts.kind !== 'movies'
          ? (async () => {
              // Épisodes sortis cette année, regroupés par série dans l'ordre d'ajout
              const eps = await base('Episode', 300);
              const order: string[] = [];
              const added = new Map<string, string>();
              for (const e of eps)
                if (e.SeriesId && !added.has(e.SeriesId)) {
                  added.set(e.SeriesId, e.DateCreated ?? '');
                  order.push(e.SeriesId);
                }
              const ids = order.slice(0, limit * 4);
              if (!ids.length) return [];
              const r = await get<{ Items: JfItem[] }>(`/Users/${j.userId}/Items?Ids=${ids.join(',')}&Fields=${FIELDS},PremiereDate`);
              // Seulement les séries de l'année en cours et des suivantes
              const startYear = (x: JfItem & { PremiereDate?: string }) => x.ProductionYear ?? (x.PremiereDate ? Number(x.PremiereDate.slice(0, 4)) : 0);
              const list = ids
                .map((id) => r.Items.find((x) => x.Id === id))
                .filter((x): x is JfItem => Boolean(x) && startYear(x as JfItem) >= year)
                .map((x) => ({ ...x, DateCreated: added.get(x.Id) }));
              return (await keepIn(s, opts.parentId, list)).slice(0, limit);
            })()
          : Promise.resolve([]),
      ]);
      return [...movies, ...series]
        .sort((a, b) => (b.DateCreated ?? '').localeCompare(a.DateCreated ?? ''))
        .slice(0, limit) as JfItem[];
    };
    const year = new Date().getFullYear();
    const list = await run(year);
    // Début d'année : encore (presque) rien de sorti → on ajoute les sorties de l'année d'avant, sinon l'accueil est vide
    return list.length >= Math.min(limit, 12) ? list : run(year - 1);
  },

  /** Le fichier vidéo existe-t-il encore sur le disque ? (Jellyfin garde les épisodes supprimés tant qu'il n'a pas refait le tour) */
  fileExists: async (s: Settings, id: string) => {
    const { j } = api(s);
    try {
      const r = await fetch(`${j.url}/Videos/${id}/stream?static=true&api_key=${j.token}`, { headers: { Range: 'bytes=0-0' } });
      return r.ok;
    } catch {
      return true; // serveur injoignable : ce n'est pas un fichier disparu
    }
  },

  item: (s: Settings, id: string) => {
    const { j, get } = api(s);
    return get<JfItem>(`/Users/${j.userId}/Items/${id}`);
  },

  /** Saisons présentes sur le serveur (sans les saisons « manquantes » que Jellyfin peut afficher : elles se demandent à part) */
  seasons: (s: Settings, seriesId: string) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Shows/${seriesId}/Seasons?UserId=${j.userId}&IsMissing=false&Fields=ChildCount`).then((r) => r.Items);
  },

  /**
   * Épisodes d'une saison : requête légère (seulement le résumé et une image par type), sans les épisodes manquants,
   * gardée en mémoire : la saison s'affiche tout de suite la fois suivante, puis se met à jour (vu / en cours).
   */
  episodes: (s: Settings, seriesId: string, seasonId: string) => {
    const { j, get } = api(s);
    const key = `${j.userId}:${seasonId}`;
    const hit = episodeCache.get(key);
    // Même saison demandée deux fois en même temps (préchargement + clic) : une seule requête
    if (hit && !hit.items && Date.now() - hit.at < 30_000) return hit.p;
    const p = get<{ Items: JfItem[] }>(
      `/Shows/${seriesId}/Episodes?UserId=${j.userId}&SeasonId=${seasonId}&IsMissing=false&Fields=Overview&EnableImageTypes=Primary,Thumb,Backdrop&ImageTypeLimit=1`
    )
      .then((r) => {
        const e = episodeCache.get(key);
        if (e) e.items = r.Items;
        if (episodeCache.size > 200) episodeCache.delete(episodeCache.keys().next().value!);
        return r.Items;
      })
      .catch((e) => {
        episodeCache.delete(key);
        throw e;
      });
    episodeCache.set(key, { at: Date.now(), p, items: hit?.items });
    return p;
  },

  /** Vignettes d'aperçu (trickplay) d'un fichier : la plus petite taille ≥ 240 px, sinon la plus grande */
  trickplay: async (s: Settings, itemId: string) => {
    const { j, get } = api(s);
    type Info = { Width: number; Height: number; TileWidth: number; TileHeight: number; ThumbnailCount: number; Interval: number };
    const r = await get<{ Trickplay?: Record<string, Record<string, Info>> }>(`/Users/${j.userId}/Items/${itemId}?Fields=Trickplay`).catch(() => null);
    const bySource = r?.Trickplay ? Object.entries(r.Trickplay)[0] : null;
    if (!bySource) return null;
    const [source, sizes] = bySource;
    const list = Object.values(sizes).sort((a, b) => a.Width - b.Width);
    const t = list.find((x) => x.Width >= 240) ?? list[list.length - 1];
    if (!t || !t.ThumbnailCount || !t.Interval) return null;
    return {
      tile: (i: number) => `${j.url}/Videos/${itemId}/Trickplay/${t.Width}/${i}.jpg?MediaSourceId=${source}&api_key=${j.token}`,
      width: t.Width,
      height: t.Height,
      tileWidth: t.TileWidth,
      tileHeight: t.TileHeight,
      interval: t.Interval,
      count: t.ThumbnailCount,
    };
  },

  /** Intro, récap, générique détectés par Jellyfin (extension « Intro Skipper », Jellyfin 10.10+) */
  mediaSegments: async (s: Settings, itemId: string) => {
    const { get } = api(s);
    const r = await get<{ Items: { Type: string; StartTicks: number; EndTicks: number }[] }>(`/MediaSegments/${itemId}`).catch(() => ({ Items: [] }));
    const map: Record<string, 'intro' | 'recap' | 'outro' | 'preview'> = { Intro: 'intro', Recap: 'recap', Outro: 'outro', Preview: 'preview' };
    return (r.Items ?? [])
      .filter((x) => map[x.Type] && x.EndTicks > x.StartTicks)
      .map((x) => ({ type: map[x.Type], start: x.StartTicks / 1e7, end: x.EndTicks / 1e7 }));
  },

  /** Épisodes déjà chargés (affichage immédiat sans indicateur de chargement) */
  cachedEpisodes: (s: Settings, seasonId: string) => {
    const hit = s.jellyfin ? episodeCache.get(`${s.jellyfin.userId}:${seasonId}`) : undefined;
    return hit?.items;
  },

  /**
   * Retrouve un titre TMDB dans Jellyfin. AnyProviderIdEquals est peu fiable selon les versions :
   * on cherche par titre puis on compare l'id TMDB (ou IMDb) dans les ProviderIds.
   */
  findByTmdb: async (s: Settings, type: 'movie' | 'tv', tmdbId: number, title: string, imdbId?: string | null) => {
    if (!s.jellyfin) return null;
    // 1) Index de toute la bibliothèque par identifiants (fiable même si le titre diffère : VO, VF…)
    const idx = await providerIndex(s).catch(() => null);
    const hit = idx?.get(`${type}:tmdb:${tmdbId}`) ?? (imdbId ? idx?.get(`${type}:imdb:${imdbId}`) : undefined);
    if (hit) return jf.item(s, hit).catch(() => null);
    if (idx) return null;
    // 2) Repli : recherche par titre
    const { Items } = await jf.items(s, {
      types: type === 'movie' ? 'Movie' : 'Series',
      search: title,
      limit: 25,
    });
    return (
      Items.find((i) => i.ProviderIds?.Tmdb === String(tmdbId)) ??
      (imdbId ? Items.find((i) => i.ProviderIds?.Imdb === imdbId) : undefined) ??
      null
    );
  },

  genres: (s: Settings, parentId?: string) => {
    const { j, get } = api(s);
    return get<{ Items: { Id: string; Name: string }[] }>(
      `/Genres?UserId=${j.userId}&SortBy=SortName${parentId ? `&ParentId=${parentId}` : ''}`
    ).then((r) => r.Items);
  },

  similar: (s: Settings, id: string) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Items/${id}/Similar?UserId=${j.userId}&Limit=15&Fields=${FIELDS}`).then((r) => r.Items);
  },

  favorites: (s: Settings) =>
    jf.items(s, { types: 'Movie,Series', filters: 'IsFavorite', sort: 'DateCreated', order: 'Descending', limit: 30 }).then((r) => r.Items),

  setFavorite: (s: Settings, id: string, fav: boolean) => {
    const { j } = api(s);
    return call(j.url, devId(s), j.token, `/Users/${j.userId}/FavoriteItems/${id}`, { method: fav ? 'POST' : 'DELETE' });
  },

  /** Prochain épisode à regarder pour une série (Jellyfin « À suivre »). */
  nextUpForSeries: (s: Settings, seriesId: string) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Shows/NextUp?UserId=${j.userId}&SeriesId=${seriesId}&Limit=1&Fields=${FIELDS}`).then(
      (r) => r.Items[0] ?? null
    );
  },

  allEpisodes: (s: Settings, seriesId: string) => {
    const { j, get } = api(s);
    return get<{ Items: JfItem[] }>(`/Shows/${seriesId}/Episodes?UserId=${j.userId}&Fields=${FIELDS}`).then((r) => r.Items);
  },

  /** Épisode qui suit celui-ci dans la série. */
  nextEpisode: async (s: Settings, episode: JfItem) => {
    if (!episode.SeriesId) return null;
    const { j, get } = api(s);
    const r = await get<{ Items: JfItem[] }>(
      `/Shows/${episode.SeriesId}/Episodes?UserId=${j.userId}&StartItemId=${episode.Id}&Limit=2&Fields=${FIELDS}`
    );
    return r.Items.find((e) => e.Id !== episode.Id) ?? null;
  },

  /** Admin : supprime le titre de Jellyfin ET ses fichiers sur le disque */
  deleteItem: (s: Settings, id: string) => {
    const { j } = api(s);
    return call(j.url, devId(s), j.token, `/Items/${id}`, { method: 'DELETE' });
  },
  // ——— Admin : corriger les métadonnées ———

  /** Cherche les correspondances possibles (TMDB, IMDb…) pour un film ou une série mal identifié */
  remoteSearch: (s: Settings, item: JfItem, q: { name?: string; year?: number; tmdb?: string; imdb?: string; tvdb?: string }) => {
    const { post } = api(s);
    const kind = item.Type === 'Series' ? 'Series' : 'Movie';
    const ProviderIds: Record<string, string> = {};
    if (q.tmdb) ProviderIds.Tmdb = q.tmdb;
    if (q.imdb) ProviderIds.Imdb = q.imdb;
    if (q.tvdb) ProviderIds.Tvdb = q.tvdb;
    return post<JfRemoteResult[]>(`/Items/RemoteSearch/${kind}`, {
      ItemId: item.Id,
      IncludeDisabledProviders: true,
      SearchInfo: { Name: q.name || undefined, Year: q.year || undefined, ProviderIds },
    });
  },
  /** Applique la correspondance choisie (titre, résumé, affiche… sont remplacés) */
  applyMatch: async (s: Settings, id: string, result: JfRemoteResult) => {
    const { j } = api(s);
    providerCache = null;
    // Jellyfin recharge toute la fiche pendant cet appel : on lui laisse le temps
    await call(j.url, devId(s), j.token, `/Items/RemoteSearch/Apply/${id}?ReplaceAllImages=true`, {
      method: 'POST',
      body: JSON.stringify(result),
    }, 90000).catch((e) => {
      // Délai dépassé : la correspondance est souvent appliquée quand même, on continue
      if (!(e instanceof JellyfinError) || e.status) throw e;
    });
    await jf.ensureImages(s, id, result.ImageUrl);
  },
  /** Affiche (et fond) manquants après une correction : on les télécharge nous-mêmes */
  ensureImages: async (s: Settings, id: string, posterUrl?: string, force = false) => {
    const { j, get } = api(s);
    const item = await get<JfItem>(`/Users/${j.userId}/Items/${id}`).catch(() => null);
    const dl = (type: string, url: string) =>
      call(j.url, devId(s), j.token, `/Items/${id}/RemoteImages/Download?Type=${type}&ImageUrl=${encodeURIComponent(url)}`, { method: 'POST' }, 60000);
    const first = async (type: string) => {
      const r = await get<{ Images?: { Url: string; Language?: string }[] }>(`/Items/${id}/RemoteImages?Type=${type}&Limit=10&IncludeAllLanguages=true`);
      const imgs = r.Images ?? [];
      return (imgs.find((i) => i.Language === 'fr') ?? imgs.find((i) => !i.Language || i.Language === 'en') ?? imgs[0])?.Url;
    };
    if (force || !item?.ImageTags?.Primary) {
      const url = posterUrl || (await first('Primary').catch(() => undefined));
      if (url) await dl('Primary', url);
    }
    if (force || !item?.BackdropImageTags?.length) {
      const url = await first('Backdrop').catch(() => undefined);
      if (url) await dl('Backdrop', url).catch(() => {});
    }
  },
  /** Recharge toutes les métadonnées et images depuis Internet */
  refreshMetadata: async (s: Settings, id: string) => {
    const { post } = api(s);
    await post(
      `/Items/${id}/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh&ImageRefreshMode=FullRefresh&ReplaceAllMetadata=true&ReplaceAllImages=true`
    );
  },
  /** Modifie à la main titre / année / résumé (champs verrouillés pour ne pas être écrasés) */
  editMetadata: async (s: Settings, id: string, patch: { Name?: string; OriginalTitle?: string; ProductionYear?: number | null; Overview?: string }) => {
    const { j, get, post } = api(s);
    const full = await get<Record<string, any>>(`/Users/${j.userId}/Items/${id}`);
    const locked = new Set<string>(full.LockedFields ?? []);
    if (patch.Name !== undefined) locked.add('Name');
    if (patch.Overview !== undefined) locked.add('Overview');
    if (patch.ProductionYear !== undefined) locked.add('ProductionYear');
    providerCache = null;
    return post(`/Items/${id}`, { ...full, ...patch, LockedFields: [...locked] });
  },

  setPlayed: (s: Settings, id: string, played: boolean) => {
    const { j } = api(s);
    return call(j.url, devId(s), j.token, `/Users/${j.userId}/PlayedItems/${id}`, { method: played ? 'POST' : 'DELETE' });
  },
  /** Retire un titre de « Continuer à regarder » (position remise à zéro, sans le marquer vu) */
  clearResume: (s: Settings, id: string) => {
    const { j } = api(s);
    return call(j.url, devId(s), j.token, `/UserItems/${id}/UserData?userId=${j.userId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ PlaybackPositionTicks: 0 }),
    });
  },
};

export type JfRemoteResult = {
  Name: string;
  ProductionYear?: number;
  PremiereDate?: string;
  Overview?: string;
  ImageUrl?: string;
  SearchProviderName?: string;
  ProviderIds?: Record<string, string>;
};

// ——— Images ———

/**
 * Vignette d'un épisode : son image si Jellyfin l'a déjà, sinon tout de suite l'image de fond de la série
 * (sans tag, Jellyfin extrait l'image de la vidéo à la demande : très lent, c'est ce qui faisait attendre).
 */
export function jfEpisodeThumb(s: Settings, e: JfItem) {
  if (e.ImageTags?.Primary) return jfImage(s, e.Id, 'Primary', { tag: e.ImageTags.Primary, maxWidth: 400, quality: 80 });
  const parent = e.ParentBackdropItemId ?? e.SeriesId;
  if (parent) return jfImage(s, parent, 'Backdrop', { tag: e.ParentBackdropImageTags?.[0], maxWidth: 400, quality: 80 });
  return undefined;
}

export function jfImage(
  s: Settings,
  itemId: string | undefined,
  type: 'Primary' | 'Backdrop' | 'Logo' | 'Thumb' = 'Primary',
  opts: { tag?: string; maxHeight?: number; maxWidth?: number; quality?: number } = {}
) {
  if (!s.jellyfin || !itemId) return undefined;
  // TV : images en haute définition (écran 1080p / 4K vu de près)
  // TV : un peu plus net que le téléphone, sans images géantes qui saturent la mémoire de la box
  const k = 1;
  const q = new URLSearchParams({ quality: String(opts.quality ?? (Platform.isTV ? 95 : 90)) });
  if (opts.tag) q.set('tag', opts.tag);
  if (opts.maxHeight) q.set('maxHeight', String(Math.round(opts.maxHeight * k)));
  if (opts.maxWidth) q.set('maxWidth', String(Math.min(3840, Math.round(opts.maxWidth * k))));
  return `${s.jellyfin.url}/Items/${itemId}/Images/${type}?${q}`;
}

/** Animé japonais (dossier « Animés », genre ou tag « Anime ») — les dessins animés pour enfants ne comptent pas. */
export const isAnime = (i: JfItem) =>
  /[\\/]anim[eé]s?([\\/]|$)/i.test(i.Path ?? '') ||
  (i.Genres ?? []).some((g) => /^anim[eé]$/i.test(g)) ||
  (i.Tags ?? []).some((t) => /^anim[eé]$/i.test(t));

/**
 * Image TMDB d'un élément Jellyfin, servie par le serveur Lumio (qui a la clé) : utilisée quand Jellyfin n'a pas d'image
 * (métadonnées en cours de remplacement, image supprimée…). Par identifiant TMDB, sinon par titre + année.
 */
export function tmdbArtFor(s: Settings, i: JfItem, kind: 'poster' | 'backdrop' = 'poster') {
  if (!s.chatUrl) return undefined;
  const base = s.chatUrl.trim().replace(/\/+$/, '').replace(/^(?!https?:\/\/)/i, 'https://');
  const episode = i.Type === 'Episode' || i.Type === 'Season';
  const type = i.Type === 'Movie' ? 'movie' : i.Type === 'Series' || episode ? 'tv' : null;
  if (!type) return undefined;
  const q = new URLSearchParams();
  if (kind === 'backdrop') q.set('kind', 'backdrop');
  const tmdbId = episode ? undefined : i.ProviderIds?.Tmdb;
  if (tmdbId) return `${base}/poster/${type}/${tmdbId}${q.toString() ? `?${q.toString()}` : ''}`;
  const name = episode ? i.SeriesName : i.Name;
  if (!name) return undefined;
  q.set('q', name);
  if (!episode && i.ProductionYear) q.set('y', String(i.ProductionYear));
  return `${base}/poster/find/${type}?${q}`;
}

/** Affiche d'un élément (pour un épisode : l'affiche de la série). Sans image Jellyfin : l'affiche TMDB. */
export function jfPoster(s: Settings, i: JfItem, maxHeight = 450) {
  if (i.ImageTags?.Primary && i.Type !== 'Episode') return jfImage(s, i.Id, 'Primary', { tag: i.ImageTags.Primary, maxHeight });
  if (i.SeriesId && i.SeriesPrimaryImageTag) return jfImage(s, i.SeriesId, 'Primary', { tag: i.SeriesPrimaryImageTag, maxHeight });
  if (i.ImageTags?.Primary) return jfImage(s, i.Id, 'Primary', { tag: i.ImageTags.Primary, maxHeight });
  return tmdbArtFor(s, i, 'poster');
}

export function jfBackdrop(s: Settings, i: JfItem, maxWidth = 1280) {
  if (i.BackdropImageTags?.length) return jfImage(s, i.Id, 'Backdrop', { tag: i.BackdropImageTags[0], maxWidth });
  if (i.ParentBackdropItemId && i.ParentBackdropImageTags?.length)
    return jfImage(s, i.ParentBackdropItemId, 'Backdrop', { tag: i.ParentBackdropImageTags[0], maxWidth });
  if (i.ImageTags?.Thumb) return jfImage(s, i.Id, 'Thumb', { tag: i.ImageTags.Thumb, maxWidth });
  return tmdbArtFor(s, i, 'backdrop') ?? jfPoster(s, i, 900);
}

export function jfLogo(s: Settings, i: JfItem) {
  if (i.ImageTags?.Logo) return jfImage(s, i.Id, 'Logo', { tag: i.ImageTags.Logo, maxWidth: 600 });
  if (i.ParentLogoItemId && i.ParentLogoImageTag)
    return jfImage(s, i.ParentLogoItemId, 'Logo', { tag: i.ParentLogoImageTag, maxWidth: 600 });
  return undefined;
}

// ——— Lecture ———

/**
 * Profil de l'appareil envoyé à Jellyfin : ce que le lecteur natif sait lire directement.
 * Le reste est transcodé en HLS par le serveur.
 */
/** Appli Mac (Electron / Chromium) : MP4 et WebM lus directement, le reste converti en HLS H.264 / AAC (lu par hls.js). */
const WEB_PROFILE = {
  Name: 'Lumio Mac',
  MaxStreamingBitrate: 120_000_000,
  MaxStaticBitrate: 120_000_000,
  MusicStreamingTranscodingBitrate: 384_000,
  DirectPlayProfiles: [
    { Container: 'mp4,m4v,mov', Type: 'Video', VideoCodec: 'h264,hevc,av1', AudioCodec: 'aac,mp3,opus,flac,alac' },
    { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9,av1', AudioCodec: 'opus,vorbis' },
  ],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      Protocol: 'hls',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      Context: 'Streaming',
      MaxAudioChannels: '2',
      MinSegments: 1,
      BreakOnNonKeyFrames: true,
    },
  ],
  ContainerProfiles: [],
  CodecProfiles: [],
  SubtitleProfiles: [
    { Format: 'vtt', Method: 'Hls' },
    { Format: 'subrip', Method: 'Hls' },
    { Format: 'ass', Method: 'Encode' },
    { Format: 'ssa', Method: 'Encode' },
    { Format: 'pgssub', Method: 'Encode' },
    { Format: 'dvdsub', Method: 'Encode' },
  ],
};

function deviceProfile(engine: PlaybackEngine) {
  if (engine === 'cast') return CAST_PROFILE;
  if (Platform.OS === 'web') return WEB_PROFILE;
  if (engine === 'mpv') return MPV_PROFILE;
  const android = Platform.OS === 'android';
  return {
    Name: 'Lumio',
    MaxStreamingBitrate: 120_000_000,
    MaxStaticBitrate: 120_000_000,
    MusicStreamingTranscodingBitrate: 384_000,
    DirectPlayProfiles: [
      {
        Container: android ? 'mp4,m4v,mkv,webm,mov' : 'mp4,m4v,mov',
        Type: 'Video',
        VideoCodec: android ? 'h264,hevc,vp9,av1' : 'h264,hevc',
        AudioCodec: android ? 'aac,ac3,eac3,mp3,opus,flac,vorbis' : 'aac,ac3,eac3,mp3,alac,flac',
      },
    ],
    TranscodingProfiles: [
      {
        Container: 'ts',
        Type: 'Video',
        Protocol: 'hls',
        VideoCodec: 'h264,hevc',
        AudioCodec: 'aac,ac3,eac3',
        Context: 'Streaming',
        MaxAudioChannels: '6',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [],
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'Hls' },
      { Format: 'subrip', Method: 'Hls' },
      { Format: 'ass', Method: 'Encode' },
      { Format: 'ssa', Method: 'Encode' },
      { Format: 'pgssub', Method: 'Encode' },
      { Format: 'dvdsub', Method: 'Encode' },
    ],
  };
}

/** Chromecast (récepteur par défaut) : MP4/WebM H.264 en direct, le reste transcodé en HLS H.264/AAC stéréo. */
const CAST_PROFILE = {
  Name: 'Lumio Chromecast',
  MaxStreamingBitrate: 20_000_000,
  MaxStaticBitrate: 20_000_000,
  MusicStreamingTranscodingBitrate: 384_000,
  DirectPlayProfiles: [
    { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac,mp3' },
    { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9', AudioCodec: 'vorbis,opus' },
  ],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      Protocol: 'hls',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      Context: 'Streaming',
      MaxAudioChannels: '2',
      MinSegments: 1,
      BreakOnNonKeyFrames: true,
    },
  ],
  ContainerProfiles: [],
  CodecProfiles: [],
  SubtitleProfiles: [
    { Format: 'vtt', Method: 'Hls' },
    { Format: 'subrip', Method: 'Encode' },
    { Format: 'ass', Method: 'Encode' },
    { Format: 'ssa', Method: 'Encode' },
    { Format: 'pgssub', Method: 'Encode' },
    { Format: 'dvdsub', Method: 'Encode' },
  ],
};

/** mpv (FFmpeg) lit pratiquement tout : lecture directe de quasiment tous les fichiers. */
const MPV_PROFILE = {
  Name: 'Lumio mpv',
  MaxStreamingBitrate: 200_000_000,
  MaxStaticBitrate: 200_000_000,
  MusicStreamingTranscodingBitrate: 384_000,
  DirectPlayProfiles: [
    {
      Container: 'mkv,mp4,m4v,mov,avi,webm,ts,m2ts,mpegts,wmv,flv,ogm,ogv,3gp',
      Type: 'Video',
      VideoCodec: 'h264,hevc,h265,av1,vp8,vp9,mpeg2video,mpeg4,msmpeg4v3,vc1,wmv3',
      AudioCodec: 'aac,ac3,eac3,dts,truehd,mlp,flac,alac,mp3,mp2,opus,vorbis,pcm_s16le,pcm_s24le,wmav2',
    },
  ],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      Protocol: 'hls',
      VideoCodec: 'h264,hevc',
      AudioCodec: 'aac,ac3,eac3',
      Context: 'Streaming',
      MaxAudioChannels: '8',
      MinSegments: 1,
      BreakOnNonKeyFrames: true,
    },
  ],
  ContainerProfiles: [],
  CodecProfiles: [],
  // Sous-titres intégrés lus par mpv (libass) : aucun incrustage côté serveur
  SubtitleProfiles: ['ass', 'ssa', 'subrip', 'srt', 'vtt', 'webvtt', 'pgssub', 'dvdsub', 'dvbsub', 'mov_text'].flatMap((f) => [
    { Format: f, Method: 'Embed' },
    { Format: f, Method: 'External' },
  ]),
};

export type PlaybackTarget = {
  uri: string;
  isHls: boolean;
  itemId: string;
  mediaSourceId: string;
  playSessionId?: string;
  playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode';
};

export type PlaybackEngine = 'mpv' | 'native' | 'cast';

/** Qualités proposées dans le lecteur (débit et hauteur max). « original » = lecture directe. */
export type Quality = { id: string; label: string; bitrate?: number; maxHeight?: number };
export const QUALITIES: Quality[] = [
  { id: 'original', label: 'Original' },
  { id: '2160', label: '4K · 40 Mb/s', bitrate: 40_000_000, maxHeight: 2160 },
  { id: '1080h', label: '1080p · 20 Mb/s', bitrate: 20_000_000, maxHeight: 1080 },
  { id: '1080', label: '1080p · 10 Mb/s', bitrate: 10_000_000, maxHeight: 1080 },
  { id: '720', label: '720p · 4 Mb/s', bitrate: 4_000_000, maxHeight: 720 },
  { id: '480', label: '480p · 1,5 Mb/s', bitrate: 1_500_000, maxHeight: 480 },
];

// ——— Lecture en local (même réseau que le serveur) ———
// Par le tunnel Cloudflare, un film lourd se lit par à-coups (démarre, s'arrête, redémarre…).
// À la maison, on lit directement sur l'adresse locale de Jellyfin si elle répond et que c'est bien le même serveur.
// L'adresse locale est donnée par le serveur Lumio (/tv/setup) : elle n'est pas écrite dans l'appli.
let lanCache: { key: string; at: number; base: string | null } | null = null;

async function probe(base: string, ms: number): Promise<{ Id?: string } | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(`${trimUrl(base)}/System/Info/Public`, { signal: ctrl.signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function playbackBase(s: Settings): Promise<string> {
  const j = s.jellyfin!;
  if (/^http:\/\/(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.|localhost|127\.)/.test(j.url)) return trimUrl(j.url);
  const key = `${j.url}|${s.chatUrl}`;
  if (lanCache && lanCache.key === key && Date.now() - lanCache.at < 5 * 60_000) return lanCache.base ?? trimUrl(j.url);
  let candidates: string[] = [];
  try {
    if (s.chatUrl) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const r = await fetch(`${trimUrl(s.chatUrl)}/tv/setup`, { signal: ctrl.signal }).finally(() => clearTimeout(t));
      const cfg = r.ok ? ((await r.json()) as { localJellyfinUrl?: string | null }) : null;
      if (cfg?.localJellyfinUrl) candidates = [cfg.localJellyfinUrl];
    }
  } catch {}
  let found: string | null = null;
  const remote = await probe(j.url, 4000);
  for (const c of candidates) {
    const info = await probe(c, 1500);
    if (info && (!remote?.Id || info.Id === remote.Id)) {
      found = trimUrl(c);
      break;
    }
  }
  lanCache = { key, at: Date.now(), base: found };
  return found ?? trimUrl(j.url);
}

export async function getPlayback(
  s: Settings,
  itemId: string,
  startSeconds = 0,
  engine: PlaybackEngine = 'mpv',
  quality?: Quality
): Promise<PlaybackTarget> {
  const { j, post } = api(s);
  // Qualité choisie : on force le transcodage par le serveur au débit / à la hauteur demandés
  const forced = quality?.bitrate ? quality : undefined;
  const q = new URLSearchParams({
    UserId: j.userId,
    StartTimeTicks: String(Math.round(startSeconds * TICKS_PER_SECOND)),
    AutoOpenLiveStream: 'true',
    ...(forced ? { EnableDirectPlay: 'false', EnableDirectStream: 'false', AllowVideoStreamCopy: 'false', MaxStreamingBitrate: String(forced.bitrate) } : {}),
  });
  const info = await post<{ MediaSources: JfMediaSource[]; PlaySessionId?: string }>(`/Items/${itemId}/PlaybackInfo?${q}`, {
    DeviceProfile: deviceProfile(engine),
    UserId: j.userId,
    MaxStreamingBitrate: forced?.bitrate ?? (engine === 'cast' ? 20_000_000 : 120_000_000),
    ...(forced ? { EnableDirectPlay: false, EnableDirectStream: false, AllowVideoStreamCopy: false } : {}),
  });
  // Plusieurs versions (« - 2160p » et « - 1080p ») : Jellyfin met la 1080p en premier (ordre des noms) ; on prend la meilleure
  // définition, sauf si une qualité réduite est demandée (le serveur transcode alors depuis la version la plus légère)
  const height = (m: JfMediaSource) => Math.max(0, ...(m.MediaStreams ?? []).filter((x) => x.Type === 'Video').map((x) => x.Height ?? 0));
  const sources = [...(info.MediaSources ?? [])].sort((a, b) => (forced ? height(a) - height(b) : height(b) - height(a)));
  const src = sources[0];
  if (!src) throw new JellyfinError('Aucune source vidéo pour cet élément');

  const common = { itemId, mediaSourceId: src.Id, playSessionId: info.PlaySessionId };
  // TV : vidéo lue sur l'adresse locale quand on est à la maison
  const base = Platform.isTV ? await playbackBase(s) : trimUrl(j.url);
  if (!forced && (src.SupportsDirectPlay || src.SupportsDirectStream)) {
    const p = new URLSearchParams({
      static: 'true',
      MediaSourceId: src.Id,
      DeviceId: devId(s),
      api_key: j.token,
      ...(info.PlaySessionId ? { PlaySessionId: info.PlaySessionId } : {}),
    });
    const ext = (src.Container ?? 'mp4').split(',')[0];
    return {
      ...common,
      uri: `${base}/Videos/${itemId}/stream.${ext}?${p}`,
      isHls: false,
      playMethod: src.SupportsDirectPlay ? 'DirectPlay' : 'DirectStream',
    };
  }
  if (src.TranscodingUrl) {
    let uri = `${base}${src.TranscodingUrl}`;
    const add = (k: string, v: string) => {
      uri = /[?&]/.test(uri) && new RegExp(`[?&]${k}=`, 'i').test(uri)
        ? uri.replace(new RegExp(`([?&]${k}=)[^&]*`, 'i'), `$1${v}`)
        : `${uri}${uri.includes('?') ? '&' : '?'}${k}=${v}`;
    };
    if (!/[?&]api_key=/i.test(uri)) add('api_key', j.token);
    if (forced) {
      // Sans ça, Jellyfin (12 surtout) recopie la vidéo d'origine telle quelle et ne change que le son :
      // l'image restait en qualité d'origine même en 720p ou 480p.
      add('AllowVideoStreamCopy', 'false');
      add('EnableAutoStreamCopy', 'false');
      add('VideoCodec', 'h264');
    }
    if (forced?.maxHeight) {
      add('MaxHeight', String(forced.maxHeight));
      add('MaxWidth', String(Math.round((forced.maxHeight * 16) / 9)));
    }
    if (forced?.bitrate) {
      add('MaxStreamingBitrate', String(forced.bitrate));
      add('VideoBitrate', String(Math.round(forced.bitrate * 0.9)));
    }
    return { ...common, uri, isHls: true, playMethod: 'Transcode' };
  }
  throw new JellyfinError('Le serveur ne propose ni lecture directe ni transcodage');
}

type Report = { target: PlaybackTarget; positionSeconds: number; isPaused?: boolean };

const reportBody = ({ target, positionSeconds, isPaused }: Report) => ({
  ItemId: target.itemId,
  MediaSourceId: target.mediaSourceId,
  PlaySessionId: target.playSessionId,
  PlayMethod: target.playMethod,
  PositionTicks: Math.round(positionSeconds * TICKS_PER_SECOND),
  IsPaused: Boolean(isPaused),
  CanSeek: true,
});

export const playback = {
  start: (s: Settings, r: Report) => api(s).post('/Sessions/Playing', reportBody(r)).catch(() => {}),
  progress: (s: Settings, r: Report) => api(s).post('/Sessions/Playing/Progress', reportBody(r)).catch(() => {}),
  /** Fin de lecture ; une conversion en cours est aussi arrêtée (sinon Jellyfin continue d'encoder tout le film). */
  stop: (s: Settings, r: Report) => {
    const { j, post } = api(s);
    const done = post('/Sessions/Playing/Stopped', reportBody(r)).catch(() => {});
    if (r.target.playMethod === 'Transcode') {
      const q = new URLSearchParams({ DeviceId: devId(s), ...(r.target.playSessionId ? { PlaySessionId: r.target.playSessionId } : {}) });
      call(j.url, devId(s), j.token, `/Videos/ActiveEncodings?${q}`, { method: 'DELETE' }).catch(() => {});
    }
    return done;
  },
};

export const ticksToSeconds = (t?: number) => (t ? t / TICKS_PER_SECOND : 0);

export function formatRuntime(ticks?: number) {
  const min = Math.round(ticksToSeconds(ticks) / 60);
  if (!min) return '';
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}` : `${min} min`;
}
