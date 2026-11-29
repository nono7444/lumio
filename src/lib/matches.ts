// Matchs du jour (tous les sports) lus sur le serveur Lumio, et équipes favorites.
import { serverCall } from './chat';
import type { FavTeam, Settings } from './settings';

export type MatchChannel = { id: string; name: string; logo: string | null; url: string; sure?: boolean };
export type Match = {
  id: string;
  title: string;
  sport: string;
  comp?: string | null;
  home?: string;
  away?: string;
  homeId?: string | null;
  awayId?: string | null;
  homeLogo?: string | null;
  awayLogo?: string | null;
  score?: string | null;
  clock?: string | null;
  tv?: string[];
  start: number;
  end: number;
  hour: string;
  live: boolean;
  /** Terminé (score final) */
  done?: boolean;
  desc?: string;
  channels: MatchChannel[];
};
export type MatchInfo = { espn: number; livefoot: number | string; epg: number };

export const SPORT_ICON: Record<string, string> = {
  Football: '⚽',
  Rugby: '🏉',
  Basket: '🏀',
  Tennis: '🎾',
  'Sport auto': '🏎️',
  Combat: '🥊',
  Hand: '🤾',
  Hockey: '🏒',
  'Football US': '🏈',
  Baseball: '⚾',
  Golf: '⛳',
  Cyclisme: '🚴',
  'Autres sports': '🏅',
  Sport: '🏆',
};
export const sportIcon = (s: string) => SPORT_ICON[s] ?? '🏆';

let memo: { at: number; list: Match[]; info: MatchInfo | null } | null = null;
let pending: Promise<{ list: Match[]; info: MatchInfo | null }> | null = null;

/** Matchs du jour (gardés 2 min en mémoire, partagés entre la Live TV et l'onglet Matchs). */
export function cachedMatches() {
  return memo?.list ?? null;
}
export async function loadMatches(s: Settings, refresh = false) {
  if (!refresh && memo && Date.now() - memo.at < 120_000) return memo;
  if (!refresh && pending) return pending;
  pending = serverCall<{ matches: Match[]; info?: MatchInfo }>(s, `/api/iptv/matches${refresh ? '?refresh=1' : ''}`)
    .then((r) => {
      memo = { at: Date.now(), list: r.matches ?? [], info: r.info ?? null };
      return memo;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export type TeamEntry = { id: string; name: string; short?: string; logo?: string | null; sport: string; comp?: string };
let teamsMemo: TeamEntry[] | null = null;
/** Annuaire des équipes (championnats, sélections, joueurs du jour), gardé pour la session. */
export async function loadTeams(s: Settings) {
  if (teamsMemo?.length) return teamsMemo;
  const r = await serverCall<{ teams: TeamEntry[] }>(s, '/api/iptv/teams');
  teamsMemo = r.teams ?? [];
  return teamsMemo;
}

/** Nom simplifié pour comparer deux équipes (« Paris Saint-Germain » = « PSG », sans « FC », accents…). */
export const teamKey = (t?: string | null) =>
  String(t || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/paris saint[- ]germain|paris sg/g, 'psg')
    .replace(/\b(fc|afc|cf|ac|as|sc|us|rc|ogc|losc|stade|olympique|club|de|du|la|le)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Équipe favorite qui joue ce match (par identifiant ESPN, sinon par nom ; pour un programme du guide TV sans
 * équipes séparées, « Rugby : Angleterre - France », par le titre et le même sport). */
export function favSide(m: Match, teams: FavTeam[]): FavTeam | null {
  for (const t of teams) {
    if ((m.homeId && m.homeId === t.id) || (m.awayId && m.awayId === t.id)) return t;
    const k = teamKey(t.name);
    if (!k) continue;
    if (m.home || m.away) {
      if (teamKey(m.home) === k || teamKey(m.away) === k) return t;
      continue;
    }
    const sameSport = !t.sport || t.sport === m.sport || m.sport === 'Sport' || m.sport === 'Autres sports';
    if (sameSport && ` ${teamKey(m.title)} `.includes(` ${k} `)) return t;
  }
  return null;
}
