// Lumio Musique : la musique de la bibliothèque Jellyfin (albums, artistes, playlists, titres), façon appli de streaming.
// Interface inspirée de Jellify (MIT) : accueil « Écouté récemment / Ajouté récemment / Playlists », bibliothèque par onglets,
// lecteur plein écran aux couleurs de la pochette. Code original Lumio.
import type { AudioJob, AudioResult, AudioSource } from './audiobooks';
import { serverCall } from './chat';
import { api, devId } from './jellyfin';
import type { Settings } from './settings';

export type MusicItem = {
  Id: string;
  Name: string;
  Type: 'MusicAlbum' | 'MusicArtist' | 'Audio' | 'Playlist' | string;
  AlbumId?: string;
  Album?: string;
  AlbumArtist?: string;
  Artists?: string[];
  ArtistItems?: { Id: string; Name: string }[];
  AlbumArtists?: { Id: string; Name: string }[];
  ProductionYear?: number;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  RunTimeTicks?: number;
  ChildCount?: number;
  ImageTags?: { Primary?: string };
  AlbumPrimaryImageTag?: string;
  ImageBlurHashes?: { Primary?: Record<string, string> };
  Container?: string;
  MediaSources?: { Container?: string }[];
  UserData?: { IsFavorite?: boolean; PlayCount?: number; LastPlayedDate?: string };
};

const FIELDS = 'PrimaryImageAspectRatio,ChildCount,ProductionYear,RunTimeTicks,AlbumArtist,Artists,ArtistItems,AlbumArtists';
type List = { Items: MusicItem[]; TotalRecordCount?: number };

/** Pochette (de l'album pour un titre). */
export function musicImage(s: Settings, it: Pick<MusicItem, 'Id' | 'ImageTags' | 'AlbumId' | 'AlbumPrimaryImageTag'> | null | undefined, size = 400) {
  const j = s.jellyfin;
  if (!j || !it) return undefined;
  if (it.ImageTags?.Primary) return `${j.url}/Items/${it.Id}/Images/Primary?maxWidth=${size}&quality=90&tag=${it.ImageTags.Primary}`;
  if (it.AlbumId && it.AlbumPrimaryImageTag) return `${j.url}/Items/${it.AlbumId}/Images/Primary?maxWidth=${size}&quality=90&tag=${it.AlbumPrimaryImageTag}`;
  return undefined;
}

/** Formats que l'iPhone et Android lisent tels quels. */
const DIRECT = new Set(['mp3', 'm4a', 'aac', 'flac', 'alac', 'wav', 'm4b', 'mp4']);
const containerCache = new Map<string, string>();
/** Adresse de lecture, avec l'extension dans l'adresse (sans elle, le lecteur de l'iPhone ne sait pas quoi faire et
 *  reste à charger) : le fichier tel quel s'il est lisible, sinon converti en MP3 par Jellyfin. */
export async function musicStreamUrl(s: Settings, it: MusicItem) {
  const j = s.jellyfin;
  if (!j) return null;
  let c = (it.Container ?? containerCache.get(it.Id) ?? '').split(',')[0].toLowerCase();
  if (!c) {
    try {
      const full = await api(s).get<MusicItem>(`/Users/${j.userId}/Items/${it.Id}`);
      c = (full.Container ?? full.MediaSources?.[0]?.Container ?? '').split(',')[0].toLowerCase();
      if (c) containerCache.set(it.Id, c);
    } catch {}
  }
  const dev = encodeURIComponent(devId(s) || 'lumio');
  if (DIRECT.has(c)) return `${j.url}/Audio/${it.Id}/stream.${c === 'alac' ? 'm4a' : c}?static=true&DeviceId=${dev}&api_key=${j.token}`;
  return `${j.url}/Audio/${it.Id}/stream.mp3?AudioCodec=mp3&AudioBitrate=320000&DeviceId=${dev}&api_key=${j.token}`;
}

// ——— Couleur de la pochette (comme Finamp) : la couleur moyenne du BlurHash que donne Jellyfin ———
const B83 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
function avgColor(hash: string): [number, number, number] | null {
  if (!hash || hash.length < 6) return null;
  let v = 0;
  for (const c of hash.slice(2, 6)) {
    const i = B83.indexOf(c);
    if (i < 0) return null;
    v = v * 83 + i;
  }
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function hsl([r, g, b]: [number, number, number]) {
  const R = r / 255, G = g / 255, Bb = b / 255;
  const mx = Math.max(R, G, Bb), mn = Math.min(R, G, Bb);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) h = mx === R ? ((G - Bb) / d) % 6 : mx === G ? (Bb - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, sat, l] as const;
}
/** Teinte de la pochette : vive pour les boutons, sombre pour le fond. Null si Jellyfin n'a pas de BlurHash. */
export function artColors(it: MusicItem | null | undefined) {
  const hashes = it?.ImageBlurHashes?.Primary;
  const hash = hashes && (Object.values(hashes)[0] as string | undefined);
  const c = hash ? avgColor(hash) : null;
  if (!c) return null;
  const [h, sat] = hsl(c);
  const s2 = Math.round(Math.max(0.5, Math.min(0.85, sat + 0.25)) * 100);
  return { accent: `hsl(${Math.round(h)}, ${s2}%, 62%)`, deep: `hsl(${Math.round(h)}, ${Math.round(s2 * 0.6)}%, 16%)`, mid: `hsl(${Math.round(h)}, ${Math.round(s2 * 0.6)}%, 28%)` };
}

export type LyricLine = { Text: string; Start?: number };

export const artistsOf = (it: MusicItem) => it.AlbumArtist || it.Artists?.join(', ') || it.ArtistItems?.map((a) => a.Name).join(', ') || '';
export const fmtDur = (ticks?: number) => {
  if (!ticks) return '';
  const s = Math.round(ticks / 1e7);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};

// Seulement les bibliothèques « Musique » (sinon Jellyfin mélange les artistes des autres bibliothèques)
let libsCache: { key: string; ids: Promise<string[]> } | null = null;
function musicLibIds(s: Settings) {
  const key = `${s.jellyfin?.url}|${s.jellyfin?.userId}`;
  if (!libsCache || libsCache.key !== key) {
    const { j, get } = api(s);
    const ids = get<{ Items: { Id: string; CollectionType?: string }[] }>(`/Users/${j.userId}/Views`).then((r) =>
      r.Items.filter((v) => v.CollectionType === 'music').map((v) => v.Id)
    );
    ids.catch(() => (libsCache = null));
    libsCache = { key, ids };
  }
  return libsCache.ids;
}
/** Même requête dans chaque bibliothèque Musique, résultats réunis (sans doublon). */
async function inMusic(s: Settings, path: (parent: string) => string) {
  const { get } = api(s);
  const ids = await musicLibIds(s);
  if (!ids.length) return [] as MusicItem[];
  const lists = await Promise.all(ids.map((id) => get<List>(path(id)).then((r) => r.Items)));
  const seen = new Set<string>();
  return lists.flat().filter((x) => (seen.has(x.Id) ? false : (seen.add(x.Id), true)));
}

export const musicApi = {
  /** Bibliothèques « Musique » de Jellyfin */
  libraries: async (s: Settings) => {
    const { j, get } = api(s);
    const r = await get<{ Items: { Id: string; Name: string; CollectionType?: string }[] }>(`/Users/${j.userId}/Views`);
    return r.Items.filter((v) => v.CollectionType === 'music');
  },
  /** Titres écoutés récemment */
  recentTracks: (s: Settings, limit = 20) => {
    const { j } = api(s);
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=Audio&Recursive=true&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}&EnableImageTypes=Primary`);
  },
  /** Albums ajoutés récemment */
  latestAlbums: (s: Settings, limit = 24) => {
    const { j } = api(s);
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=DateCreated&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}`);
  },
  /** Les plus écoutés */
  mostPlayed: (s: Settings, limit = 20) => {
    const { j } = api(s);
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=Audio&Recursive=true&Filters=IsPlayed&SortBy=PlayCount&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}`);
  },
  albums: (s: Settings, sort: 'SortName' | 'DateCreated' | 'ProductionYear' = 'SortName') => {
    const { j } = api(s);
    const order = sort === 'SortName' ? 'Ascending' : 'Descending';
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=${sort},SortName&SortOrder=${order}&Fields=${FIELDS}`);
  },
  /** Artistes de la bibliothèque Musique : ceux des albums qui y sont rangés (le filtre de Jellyfin sur les artistes
   *  laisse passer ceux des autres bibliothèques). Photo reprise de la fiche artiste de Jellyfin quand elle existe. */
  artists: async (s: Settings) => {
    const { j, get } = api(s);
    const albums = await inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=MusicAlbum&Recursive=true&Fields=${FIELDS}`);
    const byId = new Map<string, MusicItem>();
    for (const a of albums)
      for (const ar of a.AlbumArtists ?? []) if (ar.Id && !byId.has(ar.Id)) byId.set(ar.Id, { Id: ar.Id, Name: ar.Name, Type: 'MusicArtist' });
    if (!byId.size) return [];
    // Photos : fiches artistes de Jellyfin (par paquets)
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 80) {
      const part = ids.slice(i, i + 80).join(',');
      const r = await get<List>(`/Users/${j.userId}/Items?Ids=${part}&Fields=${FIELDS}`).catch(() => ({ Items: [] as MusicItem[] }));
      for (const it of r.Items) if (byId.has(it.Id)) byId.set(it.Id, { ...it, Type: 'MusicArtist' });
    }
    return [...byId.values()].sort((a, b) => a.Name.localeCompare(b.Name, 'fr', { sensitivity: 'base' }));
  },
  playlists: (s: Settings) => {
    const { j, get } = api(s);
    return get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=Playlist&Recursive=true&SortBy=SortName&Fields=${FIELDS}`).then((r) =>
      r.Items.filter((p) => (p.ChildCount ?? 1) > 0)
    );
  },
  favorites: (s: Settings) => {
    const { j } = api(s);
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=Audio&Recursive=true&Filters=IsFavorite&SortBy=SortName&Fields=${FIELDS}`);
  },
  item: (s: Settings, id: string) => {
    const { j, get } = api(s);
    return get<MusicItem>(`/Users/${j.userId}/Items/${id}`);
  },
  /** Titres d'un album, dans l'ordre du disque */
  albumTracks: (s: Settings, albumId: string) => {
    const { j, get } = api(s);
    return get<List>(`/Users/${j.userId}/Items?ParentId=${albumId}&IncludeItemTypes=Audio&SortBy=ParentIndexNumber,IndexNumber,SortName&Fields=${FIELDS}`).then(
      (r) => r.Items
    );
  },
  playlistTracks: (s: Settings, id: string) => {
    const { j, get } = api(s);
    return get<List>(`/Playlists/${id}/Items?UserId=${j.userId}&Fields=${FIELDS}`).then((r) => r.Items);
  },
  artistAlbums: (s: Settings, artistId: string) => {
    const { j, get } = api(s);
    return get<List>(
      `/Users/${j.userId}/Items?AlbumArtistIds=${artistId}&IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=ProductionYear,SortName&SortOrder=Descending&Fields=${FIELDS}`
    ).then((r) => r.Items);
  },
  artistTopTracks: (s: Settings, artistId: string, limit = 10) => {
    const { j, get } = api(s);
    return get<List>(
      `/Users/${j.userId}/Items?ArtistIds=${artistId}&IncludeItemTypes=Audio&Recursive=true&SortBy=PlayCount,SortName&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}`
    ).then((r) => r.Items);
  },
  /** Mix d'un artiste ou d'un titre (« Radio ») */
  instantMix: (s: Settings, id: string) => {
    const { j, get } = api(s);
    return get<List>(`/Items/${id}/InstantMix?UserId=${j.userId}&Limit=50&Fields=${FIELDS}`).then((r) => r.Items);
  },
  shuffleAll: (s: Settings, limit = 100) => {
    const { j } = api(s);
    return inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=Audio&Recursive=true&SortBy=Random&Limit=${limit}&Fields=${FIELDS}`);
  },
  search: async (s: Settings, q: string) => {
    const { j } = api(s);
    const t = encodeURIComponent(q.trim());
    const [artists, albums, tracks] = await Promise.all([
      musicApi.artists(s).then((l) => l.filter((a) => a.Name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(q.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''))).slice(0, 10)),
      inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=MusicAlbum&Recursive=true&SearchTerm=${t}&Limit=20&Fields=${FIELDS}`),
      inMusic(s, (pid) => `/Users/${j.userId}/Items?ParentId=${pid}&IncludeItemTypes=Audio&Recursive=true&SearchTerm=${t}&Limit=30&Fields=${FIELDS}`),
    ]);
    return { artists, albums, tracks };
  },
  setFavorite: (s: Settings, id: string, on: boolean) => {
    const { j, post, del } = api(s);
    return on ? post(`/Users/${j.userId}/FavoriteItems/${id}`) : del(`/Users/${j.userId}/FavoriteItems/${id}`);
  },
  /** Paroles (Jellyfin 10.9+) : synchronisées (Start en ticks) ou simples. Null s'il n'y en a pas. */
  lyrics: async (s: Settings, id: string) => {
    try {
      const r = await api(s).get<{ Lyrics?: LyricLine[] }>(`/Audio/${id}/Lyrics`);
      return r?.Lyrics?.length ? r.Lyrics : null;
    } catch {
      return null;
    }
  },
  /** Lecture signalée à Jellyfin (historique, « écouté récemment », compteur) */
  reportStart: (s: Settings, id: string) => api(s).post('/Sessions/Playing', { ItemId: id, CanSeek: true, PlayMethod: 'DirectStream' }).catch(() => {}),
  reportProgress: (s: Settings, id: string, sec: number, paused: boolean) =>
    api(s).post('/Sessions/Playing/Progress', { ItemId: id, PositionTicks: Math.round(sec * 1e7), IsPaused: paused }).catch(() => {}),
  reportStop: (s: Settings, id: string, sec: number) =>
    api(s).post('/Sessions/Playing/Stopped', { ItemId: id, PositionTicks: Math.round(sec * 1e7) }).catch(() => {}),
};

/** Admin : chercher un album sur les sites et le télécharger dans le dossier Musique (serveur Lumio). */
export const musicDl = {
  search: (s: Settings, q: string) => serverCall<{ results: AudioResult[]; sources: AudioSource[] }>(s, `/api/music/search?q=${encodeURIComponent(q)}`),
  download: (s: Settings, id: string) => serverCall<{ ok: boolean; via: string; message: string }>(s, '/api/music/download', { method: 'POST', body: JSON.stringify({ id }) }),
  jobs: (s: Settings) => serverCall<{ jobs: AudioJob[]; dir: { root: string; folder: string } | null }>(s, '/api/music/jobs'),
};
