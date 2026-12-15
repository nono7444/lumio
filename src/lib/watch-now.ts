// « Regarder » un titre absent du serveur : le serveur Lumio cherche le torrent du site dans le cache TorBox (par son empreinte
// seulement) et renvoie un lien de lecture ; le titre part en téléchargement en arrière-plan.
// Les clés restent sur le serveur : l'appli ne reçoit que le lien de lecture.
import { serverCall } from './chat';
import type { Settings } from './settings';

/** enabled : prêt à servir (interrupteur allumé + moteur + une clé) ; on : l'interrupteur seul */
export type WatchNowStatus = { enabled: boolean; streaming?: boolean; health?: { ok: boolean; loostream?: boolean | null; torbox: boolean | null; alldebrid: boolean | null; wawacity: boolean | null; at: string } | null; on?: boolean; torbox: boolean; alldebrid: boolean; download: boolean };
export type WatchNowResult = {
  url: string;
  service: 'torbox' | 'alldebrid' | 'loostream';
  source: string | null;
  /** Flux HLS (LooStream) */
  hls?: boolean;
  hoster: string | null;
  name: string | null;
  quality: string | null;
  language: string | null;
  sizeBytes: number;
  /** Position gardée par le serveur (secondes) pour reprendre là où on s'était arrêté */
  position?: number;
  download?: { state: 'started' | 'pending' | 'declined' | 'already' | 'skipped' | 'off'; reason?: string };
};

/** Un lien de la liste « Streaming » (admin) */
export type StreamSource = {
  id: string;
  /** « 4K », « 1080p »… */
  res: string | null;
  /** « WEB-DL · HEVC · HDR » */
  format: string | null;
  /** MULTI, VFF, VF, VFQ, VOSTFR, VO */
  lang: string | null;
  /** D'où vient le lien : TorBox ou AllDebrid */
  via: 'TorBox' | 'AllDebrid' | string;
  /** Site WAStream (Wawacity, Zone-Téléchargement…) ou indexeur */
  site?: string | null;
  origin?: string | null;
  size: number;
  name: string;
};

export const watchNowApi = {
  /** Liste des liens pour une qualité (caches TorBox / AllDebrid + sites WAStream) */
  list: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number; title?: string; quality: 1080 | 2160 }) =>
    serverCall<{ quality: number; sources: StreamSource[]; tried: string[]; autoplay?: string }>(s, '/api/watch/list', { method: 'POST', body: JSON.stringify(body) }),
  /** Ouvre le lien choisi : renvoie l'adresse à lire */
  pick: (s: Settings, id: string) =>
    serverCall<{ url: string; service: string; name?: string; source?: string; hoster?: string }>(s, '/api/watch/pick', { method: 'POST', body: JSON.stringify({ id }) }),
  status: (s: Settings) => serverCall<WatchNowStatus>(s, '/api/watch/now'),
  start: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; quality?: number; season?: number; episode?: number; title?: string; year?: string; poster?: string; backdrop?: string; streamOnly?: boolean; fresh?: boolean }) =>
    serverCall<WatchNowResult>(s, '/api/watch/now', { method: 'POST', body: JSON.stringify(body) }),
  /** Menu « Streaming » : d'où le flux peut venir, par qualité */
  probe: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number; title?: string }) =>
    serverCall<Record<string, { torbox: boolean; alldebrid: boolean; wawacity: boolean; loostream?: boolean }>>(s, '/api/watch/probe', { method: 'POST', body: JSON.stringify(body) }),
  /** Position de lecture d'un streaming (gardée sur le serveur, recopiée dans Jellyfin quand le fichier arrive) */
  progress: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number; position: number; duration?: number; title?: string }) =>
    serverCall<{ ok: boolean }>(s, '/api/watch/progress', { method: 'POST', body: JSON.stringify(body) }).catch(() => null),
  /** Où on s'était arrêté (secondes), quel que soit l'appareil (TV, téléphone, Jellyfin) */
  position: (s: Settings, q: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number }) =>
    serverCall<{ position: number }>(
      s,
      `/api/watch/progress?type=${q.type}&tmdbId=${q.tmdbId}${q.season != null ? `&season=${q.season}` : ''}${q.episode != null ? `&episode=${q.episode}` : ''}`,
    )
      .then((r) => Number(r?.position) || 0)
      .catch(() => 0),
  /** Série en streaming : dernier épisode regardé et progression de chaque épisode (« saison:épisode ») */
  series: (s: Settings, tmdbId: number) =>
    serverCall<{ last: { season: number; episode: number; pos: number; dur: number } | null; eps: Record<string, { pos: number; dur: number }> }>(s, `/api/watch/series?tmdbId=${tmdbId}`),
  /** Émission : saisons / épisodes trouvés sur les sites (numérotation C411 : S14E01…) */
  episodes: (s: Settings, tmdbId: number, title: string) =>
    serverCall<{ seasons: { season: number; episodes: { episode: number; count: number }[] }[] }>(s, `/api/watch/episodes?tmdbId=${tmdbId}&title=${encodeURIComponent(title)}`),
  /** Préparer un épisode en avance : la recherche du flux part tout de suite, « Lire » le retrouve prêt */
  prepare: (s: Settings, body: { type: 'tv' | 'movie'; tmdbId: number; season?: number; episode?: number; title?: string; quality?: number }) =>
    serverCall<{ ok: boolean }>(s, '/api/watch/prepare', { method: 'POST', body: JSON.stringify(body) }).catch(() => null),
  /** Admin : sources du streaming, allumées / éteintes */
  sources: (s: Settings, change?: { id: string; on: boolean }) =>
    serverCall<{ sources: { id: string; name: string; on: boolean }[] }>(s, '/api/watch/sources', change ? { method: 'PUT', body: JSON.stringify(change) } : undefined),
  /** Admin : clé TorBox (envoyée au serveur, jamais relue) et interrupteurs */
  save: (s: Settings, body: { torboxKey?: string; enabled?: boolean; download?: boolean }) =>
    serverCall<WatchNowStatus>(s, '/api/watch/now', { method: 'PUT', body: JSON.stringify(body) }),
};

/** D'où vient le flux, en clair (« LooStream · Coflix », « TorBox », « Wawacity »…). */
export const watchOrigin = (w: Pick<WatchNowResult, 'service' | 'source'>) =>
  w.service === 'loostream' ? w.source || 'LooStream' : w.source === 'wawacity' ? 'Wawacity' : w.service === 'torbox' ? 'TorBox' : 'AllDebrid';
