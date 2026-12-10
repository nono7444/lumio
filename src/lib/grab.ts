// Sans serveur Lumio : l'admin ajoute directement dans Radarr / Sonarr (avec choix du dossier),
// les autres passent par une demande Seerr. Avec le serveur Lumio, tout passe par requests.ts.
import { arr, invalidateLibrary, radarr, sonarr } from './arr';
import type { ServerFolder } from './lumio-server';
import { seerr } from './seerr';
import { arrReady, isManager, type Settings } from './settings';
import { tmdb, type TmdbMovie, type TmdbTv } from './tmdb';

export type GrabTarget = { type: 'movie' | 'tv'; tmdbId: number; season?: number; seasons?: number[]; allSeasons?: boolean };

export type FolderChoice = {
  type: 'movie' | 'tv';
  title?: string;
  folders: ServerFolder[];
  suggested: string | null;
  /** Lecture en streaming en même temps : le bouton « annuler » devient « regarder sans télécharger » */
  streaming?: boolean;
};

export type GrabOptions = {
  /** Demande le dossier à l'utilisateur ; null = ne pas télécharger */
  chooseFolder?: (c: FolderChoice) => Promise<string | null>;
  streaming?: boolean;
};

const ANIME_RE = /anim[eé]/i;
const KIDS_RE = /kid|enfant|jeunesse|famil|dessin/i;
const lastPart = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? p;

/** Anime japonais, contenu jeunesse, ou rien de particulier. */
export function mediaFlavor(d: TmdbMovie | TmdbTv): 'anime' | 'kids' | null {
  const g = new Set((d.genres ?? []).map((x) => x.id));
  const jp = d.original_language === 'ja' || ('origin_country' in d && Boolean(d.origin_country?.includes('JP')));
  if (g.has(16) && jp) return 'anime';
  if (g.has(10762) || g.has(10751) || g.has(16)) return 'kids';
  return null;
}

/** Dossier proposé par défaut selon le genre du titre. */
export function suggestFolder(folders: ServerFolder[], flavor: 'anime' | 'kids' | null, fallback?: string | null) {
  if (flavor === 'anime') {
    const hit = folders.find((f) => ANIME_RE.test(lastPart(f.path)));
    if (hit) return hit.path;
  }
  // Animé sans dossier « Animés » (film d'animation japonais côté Radarr) : dossier Kids s'il existe
  if (flavor === 'kids' || flavor === 'anime') {
    const hit = folders.find((f) => KIDS_RE.test(lastPart(f.path)));
    if (hit) return hit.path;
  }
  if (fallback && folders.some((f) => f.path === fallback)) return fallback;
  return folders.find((f) => !ANIME_RE.test(lastPart(f.path)) && !KIDS_RE.test(lastPart(f.path)))?.path ?? folders[0]?.path ?? null;
}

/** undefined = pas de choix possible (dossier par défaut), null = l'utilisateur ne veut pas télécharger. */
async function pick(
  opts: GrabOptions,
  type: 'movie' | 'tv',
  details: TmdbMovie | TmdbTv,
  folders: ServerFolder[],
  fallback?: string | null
): Promise<string | null | undefined> {
  if (!folders.length) return undefined;
  // Dossier choisi tout seul selon le genre (Animés, Kids, sinon Films / Séries) : plus de question
  return suggestFolder(folders, mediaFlavor(details), fallback) ?? undefined;
}

const isAnimeFolder = (p?: string | null) => Boolean(p && ANIME_RE.test(lastPart(p)));
const SKIPPED = 'Pas de téléchargement : lecture en streaming seulement.';

// Dossiers racine mis en cache : Radarr / Sonarr mettent parfois plusieurs secondes à les lister
const rootCache = new Map<string, { at: number; list: ServerFolder[] }>();
async function cachedRootFolders(svc: Parameters<typeof arr.rootFolders>[0]): Promise<ServerFolder[]> {
  const key = svc.url;
  const hit = rootCache.get(key);
  const load = () =>
    arr.rootFolders(svc).then((l: any) => {
      rootCache.set(key, { at: Date.now(), list: l });
      return l as ServerFolder[];
    });
  if (hit) {
    if (Date.now() - hit.at > 10 * 60 * 1000) load().catch(() => {});
    return hit.list;
  }
  return load().catch(() => []);
}

export async function grab(s: Settings, t: GrabTarget, opts: GrabOptions = {}): Promise<string | null> {
  if (!isManager(s)) return request(s, t);

  if (t.type === 'movie') {
    if (!s.radarr.url || !s.radarr.apiKey) return null;
    const existing = await radarr.byTmdb(s.radarr, t.tmdbId);
    if (existing) return existing.hasFile ? null : 'Déjà dans Radarr : le téléchargement suit son cours.';
    if (!arrReady(s.radarr)) return null;
    const [details, folders] = await Promise.all([tmdb.movie(s, t.tmdbId), cachedRootFolders(s.radarr)]);
    const folder = await pick(opts, 'movie', details, folders, s.radarr.rootFolderPath);
    if (folder === null) return opts.streaming ? SKIPPED : null;
    await radarr.add(s.radarr, t.tmdbId, { rootFolderPath: folder });
    invalidateLibrary();
    return `Ajouté à Radarr${folder ? ` (${folder})` : ''} : le film se télécharge en arrière-plan.`;
  }

  if (!s.sonarr.url || !s.sonarr.apiKey) return null;
  const tv = await tmdb.tv(s, t.tmdbId);
  const tvdb = tv.external_ids?.tvdb_id;
  if (!tvdb) return null;
  const wanted = wantedSeasons(tv, t);

  const existing = await sonarr.byTvdb(s.sonarr, tvdb);
  if (existing) {
    const missing = wanted.filter((n) => !existing.seasons.find((x) => x.seasonNumber === n)?.monitored);
    if (!missing.length) return null;
    await sonarr.monitorSeasons(s.sonarr, existing, missing);
    invalidateLibrary();
    return missing.length === 1 ? `Saison ${missing[0]} envoyée à Sonarr.` : `${missing.length} saisons envoyées à Sonarr.`;
  }
  if (!arrReady(s.sonarr)) return null;
  const folders = await cachedRootFolders(s.sonarr);
  const folder = await pick(opts, 'tv', tv, folders, s.sonarr.rootFolderPath);
  if (folder === null) return opts.streaming ? SKIPPED : null;
  await sonarr.add(s.sonarr, tvdb, wanted, { rootFolderPath: folder, seriesType: isAnimeFolder(folder) ? 'anime' : undefined });
  invalidateLibrary();
  return wanted.length > 1
    ? `Série ajoutée à Sonarr${folder ? ` (${folder})` : ''} : elle se télécharge en arrière-plan.`
    : `Série ajoutée à Sonarr (saison ${wanted[0]}).`;
}

function wantedSeasons(tv: TmdbTv, t: GrabTarget) {
  const all = tv.seasons.filter((x) => x.season_number > 0).map((x) => x.season_number);
  if (t.seasons?.length) return t.seasons;
  if (t.allSeasons || !t.season) return all;
  return [t.season];
}

/** Demande Seerr (quand le serveur Lumio ne gère pas les téléchargements). */
export async function request(s: Settings, t: GrabTarget): Promise<string | null> {
  if (!s.seerr?.url) return null;
  if (t.type === 'movie') {
    await seerr.requestMovie(s, t.tmdbId);
    return 'Demande envoyée : le film sera ajouté après validation.';
  }
  await seerr.requestTv(s, t.tmdbId, t.allSeasons || !t.season ? 'all' : [t.season]);
  return 'Demande envoyée : la série sera ajoutée après validation.';
}
