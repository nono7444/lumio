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

/** Adresse de lecture : le fichier tel quel si le téléphone le lit, sinon converti en AAC par Jellyfin. */
export function musicStreamUrl(s: Settings, id: string) {
  const j = s.jellyfin;
  if (!j) return null;
  const q = new URLSearchParams({
    UserId: j.userId,
    DeviceId: devId(s) || 'lumio',
    MaxStreamingBitrate: '320000',
    Container: 'mp3,aac,m4a|aac,m4b|aac,flac,alac,wav',
    TranscodingContainer: 'ts',
    TranscodingProtocol: 'hls',
    AudioCodec: 'aac',
    api_key: j.token,
  });
  return `${j.url}/Audio/${id}/universal?${q.toString()}`;
}

export const artistsOf = (it: MusicItem) => it.AlbumArtist || it.Artists?.join(', ') || it.ArtistItems?.map((a) => a.Name).join(', ') || '';
export const fmtDur = (ticks?: number) => {
  if (!ticks) return '';
  const s = Math.round(ticks / 1e7);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};

export const musicApi = {
  /** Bibliothèques « Musique » de Jellyfin */
  libraries: async (s: Settings) => {
    const { j, get } = api(s);
    const r = await get<{ Items: { Id: string; Name: string; CollectionType?: string }[] }>(`/Users/${j.userId}/Views`);
    return r.Items.filter((v) => v.CollectionType === 'music');
  },
  /** Titres écoutés récemment */
  recentTracks: (s: Settings, limit = 20) => {
    const { j, get } = api(s);
    return get<List>(
      `/Users/${j.userId}/Items?IncludeItemTypes=Audio&Recursive=true&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}&EnableImageTypes=Primary`
    ).then((r) => r.Items);
  },
  /** Albums ajoutés récemment */
  latestAlbums: (s: Settings, limit = 24) => {
    const { j, get } = api(s);
    return get<List>(
      `/Users/${j.userId}/Items?IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=DateCreated&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}`
    ).then((r) => r.Items);
  },
  /** Les plus écoutés */
  mostPlayed: (s: Settings, limit = 20) => {
    const { j, get } = api(s);
    return get<List>(
      `/Users/${j.userId}/Items?IncludeItemTypes=Audio&Recursive=true&Filters=IsPlayed&SortBy=PlayCount&SortOrder=Descending&Limit=${limit}&Fields=${FIELDS}`
    ).then((r) => r.Items);
  },
  albums: (s: Settings, sort: 'SortName' | 'DateCreated' | 'ProductionYear' = 'SortName') => {
    const { j, get } = api(s);
    const order = sort === 'SortName' ? 'Ascending' : 'Descending';
    return get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=MusicAlbum&Recursive=true&SortBy=${sort},SortName&SortOrder=${order}&Fields=${FIELDS}`).then(
      (r) => r.Items
    );
  },
  artists: (s: Settings) => {
    const { j, get } = api(s);
    return get<List>(`/Artists/AlbumArtists?UserId=${j.userId}&SortBy=SortName&SortOrder=Ascending&Fields=${FIELDS}`).then((r) => r.Items);
  },
  playlists: (s: Settings) => {
    const { j, get } = api(s);
    return get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=Playlist&Recursive=true&SortBy=SortName&Fields=${FIELDS}`).then((r) =>
      r.Items.filter((p) => (p.ChildCount ?? 1) > 0)
    );
  },
  favorites: (s: Settings) => {
    const { j, get } = api(s);
    return get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=Audio&Recursive=true&Filters=IsFavorite&SortBy=SortName&Fields=${FIELDS}`).then((r) => r.Items);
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
    const { j, get } = api(s);
    return get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=Audio&Recursive=true&SortBy=Random&Limit=${limit}&Fields=${FIELDS}`).then((r) => r.Items);
  },
  search: async (s: Settings, q: string) => {
    const { j, get } = api(s);
    const t = encodeURIComponent(q.trim());
    const [artists, albums, tracks] = await Promise.all([
      get<List>(`/Artists?UserId=${j.userId}&SearchTerm=${t}&Limit=10&Fields=${FIELDS}`).then((r) => r.Items),
      get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=MusicAlbum&Recursive=true&SearchTerm=${t}&Limit=20&Fields=${FIELDS}`).then((r) => r.Items),
      get<List>(`/Users/${j.userId}/Items?IncludeItemTypes=Audio&Recursive=true&SearchTerm=${t}&Limit=30&Fields=${FIELDS}`).then((r) => r.Items),
    ]);
    return { artists, albums, tracks };
  },
  setFavorite: (s: Settings, id: string, on: boolean) => {
    const { j, post, del } = api(s);
    return on ? post(`/Users/${j.userId}/FavoriteItems/${id}`) : del(`/Users/${j.userId}/FavoriteItems/${id}`);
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
