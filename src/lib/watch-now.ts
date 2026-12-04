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

export const watchNowApi = {
  status: (s: Settings) => serverCall<WatchNowStatus>(s, '/api/watch/now'),
  start: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; quality?: number; season?: number; episode?: number; title?: string; year?: string; poster?: string; backdrop?: string; streamOnly?: boolean }) =>
    serverCall<WatchNowResult>(s, '/api/watch/now', { method: 'POST', body: JSON.stringify(body) }),
  /** Menu « Streaming » : d'où le flux peut venir, par qualité */
  probe: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number; title?: string }) =>
    serverCall<Record<string, { torbox: boolean; alldebrid: boolean; wawacity: boolean; loostream?: boolean }>>(s, '/api/watch/probe', { method: 'POST', body: JSON.stringify(body) }),
  /** Position de lecture d'un streaming (gardée sur le serveur, recopiée dans Jellyfin quand le fichier arrive) */
  progress: (s: Settings, body: { type: 'movie' | 'tv'; tmdbId: number; season?: number; episode?: number; position: number; duration?: number; title?: string }) =>
    serverCall<{ ok: boolean }>(s, '/api/watch/progress', { method: 'POST', body: JSON.stringify(body) }).catch(() => null),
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
