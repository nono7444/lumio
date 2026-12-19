// Serveur Lumio : chat familial + demandes façon Seerr (Radarr / Sonarr) + état des services.
// Sans dépendance. Authentification : le jeton Jellyfin de l'appli, vérifié auprès de ton serveur Jellyfin.
// Les clés Radarr / Sonarr restent ici, jamais sur les téléphones.
//
// Le fonctionnement des demandes reprend celui de Seerr (projet MIT) :
// statuts de demande EN ATTENTE / APPROUVÉE / REFUSÉE / ÉCHEC / TERMINÉE,
// statuts de média INCONNU / EN ATTENTE / EN COURS / PARTIELLEMENT DISPONIBLE / DISPONIBLE,
// validation automatique par utilisateur, quotas, demandes saison par saison.
'use strict';

const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = Number(process.env.PORT || 3456);
const JELLYFIN_URL = (process.env.JELLYFIN_URL || 'http://jellyfin:8096').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || '/data';
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const IDEAS_FILE = path.join(DATA_DIR, 'ideas.json');
const RATINGS_FILE = path.join(DATA_DIR, 'ratings.json');
const LIVE_FILE = path.join(DATA_DIR, 'live-sources.json');
const MAX_MESSAGES = 3000;
const MAX_TEXT = 2000;
const VERSION = '3.259.0';

// Mêmes valeurs que Seerr
const RequestStatus = { PENDING: 1, APPROVED: 2, DECLINED: 3, FAILED: 4, COMPLETED: 5 };
const MediaStatus = { UNKNOWN: 1, PENDING: 2, PROCESSING: 3, PARTIALLY_AVAILABLE: 4, AVAILABLE: 5 };

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

let messages = readJson(MESSAGES_FILE, []);
let config = readJson(CONFIG_FILE, {});
let requests = readJson(REQUESTS_FILE, []);
let userPrefs = readJson(USERS_FILE, {});
let ideas = readJson(IDEAS_FILE, []);
let ratings = readJson(RATINGS_FILE, {});
// Sources Live TV de chaque utilisateur (envoyées par son téléphone, lues par Lumio TV) — restent sur ce serveur
let liveSources = readJson(LIVE_FILE, {});

const timers = {};
function persist(file, getData) {
  clearTimeout(timers[file]);
  timers[file] = setTimeout(() => writeJson(file, getData()), 250);
}
const saveMessages = () => persist(MESSAGES_FILE, () => messages);
const saveRequests = () => persist(REQUESTS_FILE, () => requests);
const saveUsers = () => persist(USERS_FILE, () => userPrefs);
const saveIdeas = () => persist(IDEAS_FILE, () => ideas);
const saveRatings = () => persist(RATINGS_FILE, () => ratings);
const saveLive = () => persist(LIVE_FILE, () => liveSources);
// Notes passées de 5 étoiles à 10 tomates : les anciennes notes sont doublées une seule fois
if (!config.ratingsOn10) {
  for (const e of Object.values(ratings)) for (const v of Object.values(e.votes || {})) v.stars = Math.min(10, (Number(v.stars) || 0) * 2);
  config.ratingsOn10 = true;
  writeJson(RATINGS_FILE, ratings);
  writeJson(CONFIG_FILE, config);
}
const saveConfig = () => writeJson(CONFIG_FILE, config);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ——— Config Radarr / Sonarr : envoyée depuis l'appli par un admin, ou variables d'environnement ———
// Lumio Auto actif : Radarr et Sonarr ne sont plus utilisés du tout (même s'ils sont encore configurés)
// (et pour de bon une fois Lumio Auto activé : Radarr / Sonarr ont été retirés du serveur)
const arrOff = () => Boolean(config.auto && (config.auto.enabled === true || config.auto.arrRemoved === true));
function arrConfig(kind) {
  if (arrOff()) return null;
  const c = { ...(config[kind] || {}) };
  const env = kind.toUpperCase();
  if (process.env[`${env}_URL`]) c.url = process.env[`${env}_URL`];
  if (process.env[`${env}_API_KEY`]) c.apiKey = process.env[`${env}_API_KEY`];
  if (c.url) c.url = String(c.url).trim().replace(/\/+$/, '');
  return c.url && c.apiKey ? c : null;
}
const label = (kind) => (kind === 'radarr' ? 'Radarr' : 'Sonarr');
const kindOf = (type) => (type === 'tv' ? 'sonarr' : 'radarr');

// Réglages généraux (comme « Paramètres → Utilisateurs » de Seerr)
// Quotas pour protéger le ratio : 2 films et 1 série par semaine pour les membres (l'admin n'a pas de limite). Posé une seule fois.
if (!config.quotaPresetRatio) {
  config.quotaPresetRatio = true;
  config.defaultMovieQuotaLimit = 2;
  config.defaultMovieQuotaDays = 7;
  config.defaultTvQuotaLimit = 1;
  config.defaultTvQuotaDays = 7;
  config.tvQuotaUnit = 'series';
  try {
    writeJson(CONFIG_FILE, config);
  } catch {}
}
const tvBySeries = () => config.tvQuotaUnit === 'series';
// Plus de quota pour les membres (demandé par l'admin) : tout passe à illimité, une seule fois.
// Les quotas restent réglables ensuite dans Utilisateurs si besoin.
if (!config.quotaOff) {
  config.quotaOff = true;
  config.defaultMovieQuotaLimit = 0;
  config.defaultTvQuotaLimit = 0;
  for (const p of Object.values(userPrefs)) {
    if (p && typeof p === 'object') {
      delete p.movieQuotaLimit;
      delete p.tvQuotaLimit;
    }
  }
  try {
    writeJson(CONFIG_FILE, config);
    writeJson(USERS_FILE, userPrefs);
  } catch {}
}

function settings() {
  return {
    ntfyTopic: ntfyTopic(),
    ntfyServer: NTFY_SERVER,
    ntfyEnabled: config.ntfyEnabled !== false,
    publicUrl: publicUrl() || null,
    defaultAutoApprove: config.defaultAutoApprove !== false,
    defaultMovieQuotaLimit: Number(config.defaultMovieQuotaLimit) || 0,
    defaultMovieQuotaDays: Number(config.defaultMovieQuotaDays) || 7,
    defaultTvQuotaLimit: Number(config.defaultTvQuotaLimit) || 0,
    defaultTvQuotaDays: Number(config.defaultTvQuotaDays) || 7,
    tvQuotaUnit: tvBySeries() ? 'series' : 'seasons',
    usersSeeAllRequests: config.usersSeeAllRequests === true,
    lockedProfile: lockedProfileName('radarr'),
    lockedProfileSonarr: lockedProfileName('sonarr'),
  };
}

// ——— Notifications push (ntfy) pour l'admin : nouvelle demande, échec, disponible ———
// L'admin s'abonne au sujet dans l'appli ntfy (iOS / Android). Les boutons « Valider » / « Refuser »
// de la notification appellent /hooks/… avec une signature HMAC (pas besoin d'ouvrir l'appli).
if (!config.hookSecret) {
  config.hookSecret = crypto.randomBytes(24).toString('hex');
  config.ntfyTopic = config.ntfyTopic || `lumio-${crypto.randomBytes(8).toString('hex')}`;
  writeJson(CONFIG_FILE, config);
}
// Sujet « famille » : messages du chat, nouvelles demandes, titres disponibles (chacun s'y abonne dans ntfy)
if (!config.familyTopic) {
  config.familyTopic = `lumio-famille-${crypto.randomBytes(8).toString('hex')}`;
  writeJson(CONFIG_FILE, config);
}
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const ntfyTopic = () => process.env.NTFY_TOPIC || config.ntfyTopic;
const publicUrl = () => (process.env.PUBLIC_URL || config.publicUrl || '').replace(/\/+$/, '');
const sign = (id, action) => crypto.createHmac('sha256', config.hookSecret).update(`${action}:${id}`).digest('hex').slice(0, 32);

async function notify({ title, message, tags, image, click, actions, topic }) {
  const to = topic || ntfyTopic();
  if (config.ntfyEnabled === false || !to) return;
  try {
    await fetch(NTFY_SERVER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(process.env.NTFY_TOKEN ? { Authorization: `Bearer ${process.env.NTFY_TOKEN}` } : {}) },
      body: JSON.stringify({ topic: to, title, message, tags, attach: image, click: click || 'lumio://activity', actions }),
    });
  } catch {}
}
/** Notification pour toute la famille (sujet partagé). */
const notifyFamily = (o) => notify({ ...o, topic: config.familyTopic });

function notifyRequest(r, what) {
  const base = publicUrl();
  const pending = r.status === RequestStatus.PENDING;
  const actions = [];
  if (pending && base) {
    actions.push({ action: 'http', label: 'Valider', url: `${base}/hooks/approve?id=${r.id}&sig=${sign(r.id, 'approve')}`, method: 'POST', clear: true });
    actions.push({ action: 'http', label: 'Refuser', url: `${base}/hooks/decline?id=${r.id}&sig=${sign(r.id, 'decline')}`, method: 'POST', clear: true });
  }
  actions.push({ action: 'view', label: 'Voir', url: 'lumio://activity' });
  notify({
    title: pending ? `Demande à valider · ${r.requestedBy.name}` : r.status === RequestStatus.FAILED ? `Demande en échec · ${r.requestedBy.name}` : `Nouvelle demande · ${r.requestedBy.name}`,
    message: `${r.title}${r.year ? ` (${r.year})` : ''}${what}${r.status === RequestStatus.FAILED && r.error ? `\n${r.error}` : pending ? '' : '\nTéléchargement lancé.'}`,
    tags: [pending ? 'hourglass' : r.status === RequestStatus.FAILED ? 'warning' : 'inbox_tray'],
    image: r.poster,
    actions,
  });
}

// ——— Vérification du jeton Jellyfin (cache 10 min) ———
const sessions = new Map();

function jfHeaders(token) {
  return { Authorization: `MediaBrowser Client="LumioServer", Device="server", DeviceId="lumio-server", Version="${VERSION}", Token="${token}"` };
}

// ——— Watch Party Lumio : regarder ensemble (Lumio TV), sans compte Nuvio — salons en mémoire sur le serveur ———
// Même protocole que la Watch Party de NuvioTV (créer / rejoindre par code, position partagée, présence),
// mais réservé aux comptes Jellyfin de Lumio. Messages en temps réel par attente longue (/poll).
const parties = new Map(); // id → salon
const partyCodes = new Map(); // code → id
const PARTY_MAX = 8;
const PARTY_IDLE_MS = 6 * 3600e3;
const PARTY_MEMBER_GONE_MS = 90e3;
function partyNewCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const c = Array.from({ length: 6 }, () => A[crypto.randomInt(A.length)]).join('');
    if (!partyCodes.has(c)) return c;
  }
}
function partySnap(pt, memberId) {
  return {
    ok: true,
    server_time_ms: Date.now(),
    member_id: memberId || null,
    party: { id: pt.id, code: pt.code, host_member_id: pt.host, host_only: pt.hostOnly, media: pt.media, playback: pt.playback || null, max_members: PARTY_MAX },
    members: [...pt.members.values()].map((m) => ({ id: m.id, display_name: m.name, avatar_url: null, avatar_color: m.color || null })),
  };
}
const partyErr = (code) => ({ error: code, server_time_ms: Date.now() });
function partyPush(pt, event, payload, from) {
  pt.seq += 1;
  pt.events.push({ seq: pt.seq, event, payload: payload || {}, from: from || null });
  if (pt.events.length > 300) pt.events.splice(0, pt.events.length - 300);
  pt.at = Date.now();
  for (const w of pt.waiters.splice(0)) w();
}
function partyMemberOf(pt, deviceId) {
  return [...pt.members.values()].find((m) => m.device === String(deviceId || ''));
}
function partyDrop(pt, memberId, reason) {
  const m = pt.members.get(memberId);
  if (!m) return;
  pt.members.delete(memberId);
  pt.presence.delete(memberId);
  partyPush(pt, 'member_left', { member_id: memberId, display_name: m.name, reason: reason || 'left' });
  if (pt.host === memberId) {
    const next = pt.members.values().next().value;
    pt.host = next ? next.id : null;
  }
  if (!pt.members.size) partyClose(pt, 'empty');
}
function partyClose(pt, reason) {
  if (pt.ended) return;
  pt.ended = true;
  partyPush(pt, 'ended', { reason: reason || 'ended' });
  partyCodes.delete(pt.code);
  setTimeout(() => parties.delete(pt.id), 60e3);
}
setInterval(() => {
  const now = Date.now();
  for (const pt of parties.values()) {
    if (pt.ended) continue;
    for (const m of [...pt.members.values()]) if (now - m.seen > PARTY_MEMBER_GONE_MS) partyDrop(pt, m.id, 'timeout');
    if (!pt.ended && now - pt.at > PARTY_IDLE_MS) partyClose(pt, 'idle');
  }
}, 30e3);

async function partyRoutes(req, res, p, user) {
  if (!p.startsWith('/api/party/')) return false;
  const rpc = p.match(/^\/api\/party\/rpc\/([a-z_]+)$/);
  if (rpc && req.method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const fn = rpc[1];
    const ident = () => ({ device: String(b.p_device_id || '').slice(0, 80), name: String(b.p_display_name || user.name || 'Lumio').slice(0, 40), color: /^#[0-9a-f]{6}$/i.test(b.p_avatar_color || '') ? b.p_avatar_color : null });
    const byId = () => { const pt = parties.get(String(b.p_party_id || '')); return pt && !pt.ended ? pt : null; };
    const join = (pt) => {
      const id0 = ident();
      if (!id0.device) return partyErr('unavailable');
      let m = partyMemberOf(pt, id0.device);
      if (!m) {
        if (pt.members.size >= PARTY_MAX) return partyErr('party_full');
        m = { id: crypto.randomUUID(), device: id0.device, name: id0.name, color: id0.color, user: user.id, seen: Date.now() };
        pt.members.set(m.id, m);
        partyPush(pt, 'member_joined', { member_id: m.id, display_name: m.name }, m.id);
      }
      m.seen = Date.now();
      return partySnap(pt, m.id);
    };
    let out;
    switch (fn) {
      case 'watch_party_enabled': res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('true'); return true;
      case 'watch_party_clock': res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(String(Date.now())); return true;
      case 'watch_party_create': {
        if (!b.p_media || typeof b.p_media !== 'object') { out = partyErr('unavailable'); break; }
        const pt = { id: crypto.randomUUID(), code: partyNewCode(), host: null, hostOnly: false, media: b.p_media, playback: b.p_playback || null, members: new Map(), presence: new Map(), events: [], seq: 0, waiters: [], at: Date.now(), ended: false };
        parties.set(pt.id, pt);
        partyCodes.set(pt.code, pt.id);
        out = join(pt);
        if (out.member_id) { pt.host = out.member_id; out = partySnap(pt, out.member_id); }
        break;
      }
      case 'watch_party_join': {
        const pt = parties.get(partyCodes.get(String(b.p_code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')) || '');
        out = !pt || pt.ended ? partyErr('party_not_found') : join(pt);
        break;
      }
      case 'watch_party_preview': {
        const pt = parties.get(partyCodes.get(String(b.p_code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')) || '');
        if (!pt || pt.ended) { out = { error: 'party_not_found' }; break; }
        const h = pt.members.get(pt.host);
        out = { media: pt.media, host: h ? { id: h.id, display_name: h.name, avatar_url: null, avatar_color: h.color || null } : null, members: pt.members.size, max_members: PARTY_MAX };
        break;
      }
      default: {
        const pt = byId();
        if (!pt) { out = partyErr(fn === 'watch_party_leave' ? 'party_ended' : 'party_not_found'); break; }
        const me = partyMemberOf(pt, b.p_device_id);
        if (!me) { out = partyErr('not_member'); break; }
        me.seen = Date.now();
        const host = pt.host === me.id;
        if (fn === 'watch_party_heartbeat') out = partySnap(pt, me.id);
        else if (fn === 'watch_party_update') {
          if (pt.hostOnly && !host) { out = partySnap(pt, me.id); break; }
          if (b.p_media && typeof b.p_media === 'object') pt.media = b.p_media;
          if (b.p_playback && typeof b.p_playback === 'object') pt.playback = b.p_playback;
          pt.at = Date.now();
          out = partySnap(pt, me.id);
        } else if (fn === 'watch_party_leave') { partyDrop(pt, me.id, 'left'); out = { ok: true, server_time_ms: Date.now() }; }
        else if (fn === 'watch_party_end') { if (host) partyClose(pt, 'host_ended'); out = host ? { ok: true, server_time_ms: Date.now() } : partySnap(pt, me.id); }
        else if (fn === 'watch_party_set_host_only') { if (host) { pt.hostOnly = Boolean(b.p_host_only); partyPush(pt, 'control', { host_only: pt.hostOnly }, me.id); } out = partySnap(pt, me.id); }
        else if (fn === 'watch_party_remove_member') { if (host && b.p_member_id !== me.id) partyDrop(pt, String(b.p_member_id || ''), 'removed'); out = partySnap(pt, me.id); }
        else out = partyErr('unavailable');
      }
    }
    send(res, 200, out);
    return true;
  }
  const rt = p.match(/^\/api\/party\/([0-9a-f-]{36})\/(send|track|poll)$/);
  if (!rt) return false;
  const pt = parties.get(rt[1]);
  if (rt[2] === 'poll' && req.method === 'GET') {
    const q = new URL(req.url, 'http://x').searchParams;
    const memberId = String(q.get('member') || '');
    const after = Number(q.get('after')) || 0;
    if (!pt) return send(res, 200, { ended: true, events: [{ seq: after + 1, event: 'ended', payload: { reason: 'party_not_found' } }], seq: after + 1, presence: {} }), true;
    const m = pt.members.get(memberId);
    if (m) m.seen = Date.now();
    // after < 0 : premier appel, on ne rejoue pas l'historique, on donne juste la position actuelle
    if (after < 0) return send(res, 200, { events: [], seq: pt.seq, presence: Object.fromEntries(pt.presence), ended: pt.ended }), true;
    // « presence » sert seulement à réveiller l'attente : la présence part à part
    const pick = () => pt.events.filter((e) => e.seq > after && e.from !== memberId && e.event !== 'presence');
    const woke = () => pt.events.some((e) => e.seq > after && e.from !== memberId);
    if (!woke() && !pt.ended) {
      await new Promise((r) => {
        const t = setTimeout(r, 20e3);
        pt.waiters.push(() => { clearTimeout(t); r(); });
        req.on('close', () => { clearTimeout(t); r(); });
      });
    }
    const now = Date.now();
    const presence = {};
    for (const [id, st] of pt.presence) {
      const mm = pt.members.get(id);
      if (mm && now - mm.seen < PARTY_MEMBER_GONE_MS) presence[id] = st;
    }
    send(res, 200, { events: pick().map((e) => ({ seq: e.seq, event: e.event, payload: e.payload })), seq: pt.seq, presence, ended: pt.ended });
    return true;
  }
  if (!pt || pt.ended) return send(res, 200, { ok: false }), true;
  const b = await readBody(req).catch(() => ({}));
  const memberId = String(b.member_id || '');
  const m = pt.members.get(memberId);
  if (!m) return send(res, 200, { ok: false }), true;
  m.seen = Date.now();
  if (rt[2] === 'send' && typeof b.event === 'string' && /^[a-z_]{2,30}$/.test(b.event)) partyPush(pt, b.event, b.payload && typeof b.payload === 'object' ? b.payload : {}, memberId);
  if (rt[2] === 'track') { pt.presence.set(memberId, b.payload && typeof b.payload === 'object' ? b.payload : {}); partyPush(pt, 'presence', {}, memberId); }
  send(res, 200, { ok: true });
  return true;
}

// Regarder sur la TV : lecture en attente par compte Jellyfin, et dernier passage de Lumio TV
const castQueue = new Map();
const castSeen = new Map();
async function whoAmI(token) {
  if (!token) return null;
  const hit = sessions.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  try {
    const res = await fetch(`${JELLYFIN_URL}/Users/Me`, { headers: jfHeaders(token) });
    if (!res.ok) return null;
    const me = await res.json();
    const user = { id: me.Id, name: me.Name, admin: Boolean(me.Policy && me.Policy.IsAdministrator), token };
    sessions.set(token, { user, until: Date.now() + 10 * 60 * 1000 });
    // Jeton gardé en mémoire pour lire le contenu de Jellyfin (celui d'un admin de préférence)
    if (user.admin || !jfIndexToken) jfIndexToken = token;
    if (user.admin) jfAdminToken = token;
    return user;
  } catch {
    return null;
  }
}

/** Droits d'un utilisateur : l'admin Jellyfin a tous les droits. */
function permissionsOf(user) {
  const s = settings();
  const p = userPrefs[user.id] || {};
  return {
    admin: user.admin,
    // Membres : « Demander » ne lance rien, l'admin reçoit une notification et décide (config.membersAutoApprove pour revenir en arrière)
    autoApprove: user.admin || (config.membersAutoApprove === true && (p.autoApprove != null ? Boolean(p.autoApprove) : s.defaultAutoApprove)),
    movieQuotaLimit: user.admin ? 0 : p.movieQuotaLimit != null ? Number(p.movieQuotaLimit) : s.defaultMovieQuotaLimit,
    movieQuotaDays: p.movieQuotaDays != null ? Number(p.movieQuotaDays) : s.defaultMovieQuotaDays,
    tvQuotaLimit: user.admin ? 0 : p.tvQuotaLimit != null ? Number(p.tvQuotaLimit) : s.defaultTvQuotaLimit,
    tvQuotaDays: p.tvQuotaDays != null ? Number(p.tvQuotaDays) : s.defaultTvQuotaDays,
  };
}

/** Quota restant, compté comme Seerr : films = nombre de demandes, séries = nombre de saisons. */
/** Bonus du rang d'un membre (films, saisons en plus sur le quota), d'après le dernier classement calculé. */
function gradeBonusOf(userId) {
  const u = rewardsCache && rewardsCache.value.users.find((x) => x.id === userId);
  return (u && u.grade && u.grade.bonus) || { movies: 0, seasons: 0 };
}

function quotaOf(user) {
  const base = permissionsOf(user);
  const bonus = gradeBonusOf(user.id);
  // Un quota de 0 = illimité : le bonus ne s'ajoute qu'aux quotas fixés
  const perm = {
    ...base,
    movieQuotaLimit: base.movieQuotaLimit ? base.movieQuotaLimit + (bonus.movies || 0) : 0,
    tvQuotaLimit: base.tvQuotaLimit ? base.tvQuotaLimit + (bonus.seasons || 0) : 0,
  };
  const since = (days) => Date.now() - days * 86400000;
  const mine = requests.filter((r) => r.requestedBy.id === user.id && r.status !== RequestStatus.DECLINED);
  const movieUsed = mine.filter((r) => r.type === 'movie' && Date.parse(r.createdAt) > since(perm.movieQuotaDays)).length;
  const tvRecent = mine.filter((r) => r.type === 'tv' && Date.parse(r.createdAt) > since(perm.tvQuotaDays));
  const tvUsed = tvBySeries() ? new Set(tvRecent.map((r) => r.tmdbId)).size : tvRecent.reduce((n, r) => n + (r.seasons || []).length, 0);
  return {
    movie: { limit: perm.movieQuotaLimit, days: perm.movieQuotaDays, used: movieUsed, remaining: perm.movieQuotaLimit ? Math.max(0, perm.movieQuotaLimit - movieUsed) : null },
    tv: { limit: perm.tvQuotaLimit, days: perm.tvQuotaDays, used: tvUsed, remaining: perm.tvQuotaLimit ? Math.max(0, perm.tvQuotaLimit - tvUsed) : null, unit: tvBySeries() ? 'series' : 'seasons' },
    bonus,
  };
}

// ——— Appels Radarr / Sonarr ———
/** Erreur Radarr / Sonarr « hors service » (injoignable, délai, erreur 5xx, clé refusée) : le groupe de secours prend le relais. */
const arrDown = (e, msg) => Object.assign(e instanceof HttpError ? e : new HttpError(502, msg || String(e)), { arrDown: true });
async function arr(kind, p, init = {}) {
  const c = arrConfig(kind);
  if (!c) throw arrDown(new HttpError(503, `${label(kind)} n'est pas configuré sur le serveur Lumio`));
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(`${c.url}/api/v3${p}`, {
      ...init,
      signal: ctrl.signal,
      headers: { 'X-Api-Key': c.apiKey, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      if (res.status === 401) msg = 'clé API refusée';
      else if (Array.isArray(body)) msg = body.map((e) => e.errorMessage).filter(Boolean).join(' · ') || msg;
      else if (body && body.message) msg = body.message;
      const err = new HttpError(502, `${label(kind)} : ${msg}`);
      throw res.status === 401 || res.status >= 500 ? arrDown(err) : err;
    }
    return body;
  } catch (e) {
    if (e && e.name === 'AbortError') throw arrDown(new HttpError(504, `${label(kind)} ne répond pas`));
    if (e instanceof HttpError) throw e;
    throw arrDown(new HttpError(502, `${label(kind)} injoignable`));
  } finally {
    clearTimeout(t);
  }
}

// Cache des dossiers / profils Radarr-Sonarr : /rootfolder est lent (Radarr scanne les dossiers non liés).
// On répond tout de suite avec la dernière liste connue et on la rafraîchit en arrière-plan.
const arrMetaCache = new Map();
function arrMetaCached(key, load, maxAge = 10 * 60 * 1000) {
  const hit = arrMetaCache.get(key);
  const refresh = () => {
    if (hit && hit.loading) return hit.loading;
    const loading = load().then((v) => { arrMetaCache.set(key, { at: Date.now(), value: v }); return v; })
      .catch((e) => { const h = arrMetaCache.get(key); if (h) h.loading = null; throw e; });
    if (hit) hit.loading = loading; else arrMetaCache.set(key, { at: 0, value: null, loading });
    return loading;
  };
  if (hit && hit.value) {
    if (Date.now() - hit.at > maxAge) refresh().catch(() => {});
    return Promise.resolve(hit.value);
  }
  return (hit && hit.loading) || refresh();
}
function arrMetaWarm() {
  if (autoOn()) {
    for (const k of ['radarr', 'sonarr']) folders(k).catch(() => {});
    return;
  }
  for (const k of ['radarr', 'sonarr']) {
    arrMetaCached(`rf:${k}`, () => arr(k, '/rootfolder'), 0).catch(() => {});
    arrMetaCached(`qp:${k}`, () => arr(k, '/qualityprofile'), 0).catch(() => {});
  }
}
setTimeout(arrMetaWarm, 20 * 1000);
setInterval(arrMetaWarm, 5 * 60 * 1000);

async function folders(kind) {
  if (autoOn()) {
    // Lumio Auto : liste lue sur les disques, gardée 5 min (un disque en veille met du temps à répondre)
    const hit = arrMetaCache.get(`auto:${kind}`);
    let list = hit && Date.now() - hit.at < 5 * 60 * 1000 ? hit.value : null;
    if (!list) {
      list = autoFolderChoices(kind);
      arrMetaCache.set(`auto:${kind}`, { at: Date.now(), value: list });
    }
    const def = (autoCfg().folders || {})[kind === 'radarr' ? 'movie' : 'tv'];
    return { folders: list.map((f) => ({ path: f.path, accessible: true })), default: (list.find((f) => f.path === def) || list[0] || {}).path || null };
  }
  const list = await arrMetaCached(`rf:${kind}`, () => arr(kind, '/rootfolder'));
  const c = arrConfig(kind);
  // Ordre de préférence : Films d'abord (Kids en dernier) ; pour les séries, Séries puis Animés
  const last = (p2) => String(p2).replace(/\/+$/, '').split('/').pop().toLowerCase();
  const score = (p2) => {
    const n = last(p2);
    if (/kid|enfant|jeunesse|famil/.test(n)) return 9;
    if (kind === 'radarr') return /film|movie/.test(n) ? 0 : /anim/.test(n) ? 2 : 1;
    return /s[eé]rie|tv|show/.test(n) ? 0 : /anim/.test(n) ? 1 : 2;
  };
  const sorted = [...list].sort((a, b) => score(a.path) - score(b.path));
  return {
    folders: sorted.map((f) => ({ path: f.path, freeSpace: f.freeSpace, accessible: f.accessible !== false })),
    default: c.rootFolderPath || (sorted[0] && sorted[0].path) || null,
  };
}

// Profil de qualité imposé à toutes les demandes, s'il existe dans Radarr / Sonarr :
// films → « HD-1080p nono », séries et animés (Sonarr) → « HD-1080p copy »
const lockedProfileName = (kind) =>
  kind === 'sonarr'
    ? (config.lockedProfileSonarr !== undefined ? config.lockedProfileSonarr : process.env.LOCKED_PROFILE_SONARR || 'HD-1080p copy') || ''
    : (config.lockedProfile !== undefined ? config.lockedProfile : process.env.LOCKED_PROFILE || 'HD-1080p nono') || '';
// Comparaison souple : « HD - 1080p Copy » = « HD-1080p copy »
const normName = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

async function profiles(kind) {
  if (autoOn()) {
    const pf = autoProfile();
    const name = `Lumio Auto · FR ${pf.resolution}p${pf.h265 === 'required' ? ' H.265' : ''}`;
    return { profiles: [{ id: 1, name }], default: 1, locked: { id: 1, name } };
  }
  const list = await arrMetaCached(`qp:${kind}`, () => arr(kind, '/qualityprofile'));
  const c = arrConfig(kind);
  const lockName = normName(lockedProfileName(kind));
  const locked = lockName ? list.find((p) => normName(p.name) === lockName) : null;
  return {
    profiles: list.map((p) => ({ id: p.id, name: p.name })),
    default: (locked && locked.id) || c.qualityProfileId || (list[0] && list[0].id) || null,
    locked: locked ? { id: locked.id, name: locked.name } : null,
  };
}

async function checkFolder(kind, wanted) {
  const { folders: list, default: def } = await folders(kind);
  if (!wanted) return def;
  const clean = String(wanted).replace(/\/+$/, '');
  const hit = list.find((f) => f.path.replace(/\/+$/, '') === clean);
  if (!hit) throw new HttpError(400, `Dossier inconnu : ${wanted}`);
  return hit.path;
}

async function checkProfile(kind, wanted) {
  const { profiles: list, default: def, locked } = await profiles(kind);
  if (locked) return locked.id; // profil imposé : on ignore tout autre choix
  if (!wanted) {
    if (!def) throw new HttpError(500, 'Aucun profil de qualité');
    return def;
  }
  if (!list.some((p) => p.id === Number(wanted))) throw new HttpError(400, 'Profil de qualité inconnu');
  return Number(wanted);
}

const isAnimeFolder = (p) => Boolean(p && /anim[eé]/i.test(String(p).replace(/\/+$/, '').split('/').pop() || ''));

/** Envoie une demande approuvée à Radarr / Sonarr. */
async function sendToArr(r) {
  if (r.type === 'movie') {
    const c = arrConfig('radarr');
    const existing = (await arr('radarr', `/movie?tmdbId=${r.tmdbId}`))[0];
    if (existing) {
      if (existing.hasFile) return;
      if (!existing.monitored) await arr('radarr', `/movie/${existing.id}`, { method: 'PUT', body: JSON.stringify({ ...existing, monitored: true }) });
      await arr('radarr', '/command', { method: 'POST', body: JSON.stringify({ name: 'MoviesSearch', movieIds: [existing.id] }) });
      console.log(`Radarr : ${r.title} déjà présent, surveillé, recherche lancée`);
      return;
    }
    const found = await arr('radarr', `/movie/lookup/tmdb?tmdbId=${r.tmdbId}`);
    r.rootFolderPath = await checkFolder('radarr', r.rootFolderPath);
    r.qualityProfileId = await checkProfile('radarr', r.qualityProfileId);
    await arr('radarr', '/movie', {
      method: 'POST',
      body: JSON.stringify({
        ...found,
        id: undefined,
        qualityProfileId: r.qualityProfileId,
        rootFolderPath: r.rootFolderPath,
        monitored: true,
        minimumAvailability: c.minimumAvailability || 'released',
        // Toujours chercher à l'ajout : une demande doit partir en téléchargement
        addOptions: { searchForMovie: true, monitor: 'movieOnly' },
      }),
    });
    console.log(`Radarr : ${r.title} ajouté dans ${r.rootFolderPath}, recherche lancée`);
    return;
  }

  const c = arrConfig('sonarr');
  if (!r.tvdbId) throw new HttpError(400, 'Identifiant TVDB manquant');
  const seasons = (r.seasons || []).map(Number).filter((n) => n > 0);
  const existing = (await arr('sonarr', `/series?tvdbId=${r.tvdbId}`))[0];
  if (existing) {
    const seasonOf = (n) => existing.seasons.find((s) => s.seasonNumber === n) || {};
    const missing = seasons.filter((n) => !seasonOf(n).monitored);
    if (missing.length || !existing.monitored) {
      const set = new Set(missing);
      await arr('sonarr', `/series/${existing.id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...existing, monitored: true, seasons: existing.seasons.map((s) => (set.has(s.seasonNumber) ? { ...s, monitored: true } : s)) }),
      });
    }
    // Recherche lancée pour toutes les saisons demandées qui n'ont pas encore tous leurs épisodes
    // (avant : une saison déjà surveillée mais vide n'était jamais recherchée, la demande restait sans effet)
    const toSearch = seasons.filter((n) => {
      const st = seasonOf(n).statistics || {};
      return !(st.episodeFileCount > 0 && st.episodeFileCount >= (st.episodeCount || 0));
    });
    for (const n of toSearch)
      await arr('sonarr', '/command', { method: 'POST', body: JSON.stringify({ name: 'SeasonSearch', seriesId: existing.id, seasonNumber: n }) });
    console.log(`Sonarr : ${r.title} — saisons ${seasons.join(', ')} surveillées, recherche lancée pour ${toSearch.join(', ') || 'aucune (déjà complètes)'}`);
    return;
  }
  const list = await arr('sonarr', `/series/lookup?term=${encodeURIComponent(`tvdb:${r.tvdbId}`)}`);
  const found = list && list[0];
  if (!found) throw new HttpError(404, 'Série introuvable dans Sonarr');
  r.rootFolderPath = await checkFolder('sonarr', r.rootFolderPath);
  r.qualityProfileId = await checkProfile('sonarr', r.qualityProfileId);
  const wanted = new Set(seasons);
  await arr('sonarr', '/series', {
    method: 'POST',
    body: JSON.stringify({
      ...found,
      id: undefined,
      qualityProfileId: r.qualityProfileId,
      ...(c.languageProfileId ? { languageProfileId: c.languageProfileId } : {}),
      rootFolderPath: r.rootFolderPath,
      seasonFolder: c.seasonFolder !== false,
      monitored: true,
      seriesType: isAnimeFolder(r.rootFolderPath) ? 'anime' : found.seriesType || 'standard',
      seasons: found.seasons.map((s) => ({ seasonNumber: s.seasonNumber, monitored: wanted.has(s.seasonNumber) })),
      addOptions: {
        searchForMissingEpisodes: true,
        searchForCutoffUnmetEpisodes: false,
        ignoreEpisodesWithFiles: true,
        ignoreEpisodesWithoutFiles: false,
      },
    }),
  });
  console.log(`Sonarr : ${r.title} ajouté dans ${r.rootFolderPath} (saisons ${seasons.join(', ')}), recherche lancée`);
}

// ——— Bibliothèque Radarr / Sonarr (cache 60 s) pour les statuts ———
let library = null;
let libraryAt = 0;
let libraryPending = null;

// ——— Contenu déjà présent dans Jellyfin (y compris ce qui n'est pas géré par Radarr / Sonarr) ———
let jfIndexToken = null;
let missingScanAt = 0;
let jfAdminToken = null; // jeton d'un admin (sous-titres : il faut le droit de les gérer)
async function loadJfIndex() {
  const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
  if (!token) return null;
  const get = async (types, fields, extra = {}) => {
    const q = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: types, Fields: fields, EnableImages: 'false', EnableUserData: 'false', ...extra });
    const r = await fetch(`${JELLYFIN_URL}/Items?${q}`, { headers: jfHeaders(token) });
    if (!r.ok) throw new Error(`Jellyfin HTTP ${r.status}`);
    return (await r.json()).Items || [];
  };
  // Épisodes vraiment présents sur le disque (une série supprimée garde parfois ses saisons vides ou « manquantes »)
  const [items, episodes] = await Promise.all([get('Movie,Series', 'ProviderIds,Path'), get('Episode', 'ParentId', { IsMissing: 'false', LocationTypes: 'FileSystem' })]);
  const idx = { movies: new Set(), moviesImdb: new Set(), series: new Map(), seriesTvdb: new Map(), seriesById: new Map(), seriesJf: new Map(), seriesJfTvdb: new Map() };
  for (const i of items) {
    const p = i.ProviderIds || {};
    if (i.Type === 'Movie') {
      if (p.Tmdb) idx.movies.add(Number(p.Tmdb));
      if (p.Imdb) idx.moviesImdb.add(p.Imdb);
    } else if (i.Type === 'Series') {
      const set = new Set();
      idx.seriesById.set(i.Id, set);
      if (p.Tmdb) idx.series.set(Number(p.Tmdb), set);
      if (p.Tvdb) idx.seriesTvdb.set(Number(p.Tvdb), set);
      if (p.Tmdb) idx.seriesJf.set(Number(p.Tmdb), { id: i.Id, path: i.Path || null });
      if (p.Tvdb) idx.seriesJfTvdb.set(Number(p.Tvdb), { id: i.Id, path: i.Path || null });
    }
  }
  // Saisons qui ont au moins un épisode (fichier) dans Jellyfin ; une série sans aucun épisode n'est plus « sur le serveur »
  for (const e of episodes) {
    const set = idx.seriesById.get(e.SeriesId);
    if (set && e.ParentIndexNumber > 0) set.add(e.ParentIndexNumber);
  }
  for (const set of idx.seriesById.values()) {
    if (set.size) continue;
    for (const m of [idx.series, idx.seriesTvdb]) for (const [k, v] of m) if (v === set) m.delete(k);
  }
  return idx;
}
const jfSeasons = (lib, tmdbId, tvdbId) => (lib.jf && ((tvdbId && lib.jf.seriesTvdb.get(Number(tvdbId))) || lib.jf.series.get(tmdbId))) || null;

async function loadLibrary(force = false) {
  if (!force && library && Date.now() - libraryAt < 60_000) return library;
  if (libraryPending) return libraryPending;
  libraryPending = (async () => {
    const [movies, series] = await Promise.all([
      arrConfig('radarr') ? arr('radarr', '/movie').catch(() => null) : null,
      arrConfig('sonarr') ? arr('sonarr', '/series').catch(() => null) : null,
    ]);
    const lib = { movies: new Map(), seriesByTvdb: new Map(), seriesByTmdb: new Map() };
    for (const m of movies || []) lib.movies.set(m.tmdbId, { hasFile: Boolean(m.hasFile), monitored: Boolean(m.monitored) });
    for (const s of series || []) {
      const entry = {
        tvdbId: s.tvdbId,
        seasons: (s.seasons || []).map((x) => ({
          seasonNumber: x.seasonNumber,
          monitored: Boolean(x.monitored),
          files: (x.statistics && x.statistics.episodeFileCount) || 0,
          aired: (x.statistics && (x.statistics.totalEpisodeCount != null ? Math.min(x.statistics.totalEpisodeCount, x.statistics.episodeCount || x.statistics.totalEpisodeCount) : x.statistics.episodeCount)) || 0,
        })),
      };
      lib.seriesByTvdb.set(s.tvdbId, entry);
      if (s.tmdbId) lib.seriesByTmdb.set(s.tmdbId, entry);
    }
    lib.queueAt = Date.now();
    [lib.queue, lib.jf] = await Promise.all([
      queueIndex().catch(() => ({ movies: new Map(), series: new Map() })),
      loadJfIndex().catch(() => null),
    ]);
    library = lib;
    libraryAt = Date.now();
    return lib;
  })().finally(() => {
    libraryPending = null;
  });
  return libraryPending;
}

const activeReq = (r) => r.status === RequestStatus.PENDING || r.status === RequestStatus.APPROVED;

function seasonArrStatus(entry, n) {
  const s = entry && entry.seasons.find((x) => x.seasonNumber === n);
  if (!s) return MediaStatus.UNKNOWN;
  if (s.files > 0 && s.aired > 0 && s.files >= s.aired) return MediaStatus.AVAILABLE;
  if (s.files > 0) return MediaStatus.PARTIALLY_AVAILABLE;
  if (s.monitored) return MediaStatus.PROCESSING;
  return MediaStatus.UNKNOWN;
}

/** Statut d'un média (et de ses saisons), comme la fiche Seerr. */
function mediaStatus(lib, type, tmdbId, tvdbId, seasonNumbers) {
  const reqs = requests.filter((r) => r.type === type && r.tmdbId === tmdbId);
  if (type === 'movie') {
    const m = lib.movies.get(tmdbId);
    let status = MediaStatus.UNKNOWN;
    if ((m && m.hasFile) || (lib.jf && lib.jf.movies.has(tmdbId))) status = MediaStatus.AVAILABLE;
    else if (reqs.some((r) => r.status === RequestStatus.PENDING)) status = MediaStatus.PENDING;
    else if ((m && m.monitored) || reqs.some((r) => r.status === RequestStatus.APPROVED)) status = MediaStatus.PROCESSING;
    return { status, seasons: [] };
  }
  const entry = (tvdbId && lib.seriesByTvdb.get(Number(tvdbId))) || lib.seriesByTmdb.get(tmdbId);
  const inJf = jfSeasons(lib, tmdbId, tvdbId);
  const nums = seasonNumbers && seasonNumbers.length ? seasonNumbers : entry ? entry.seasons.map((s) => s.seasonNumber).filter((n) => n > 0) : inJf ? [...inJf] : [];
  const seasons = nums.map((n) => {
    let st = seasonArrStatus(entry, n);
    // Saison déjà dans Jellyfin mais inconnue de Sonarr (ajoutée à la main) : disponible, on ne la retélécharge pas
    if (st === MediaStatus.UNKNOWN && inJf && inJf.has(n)) st = MediaStatus.AVAILABLE;
    if (st === MediaStatus.UNKNOWN || st === MediaStatus.PROCESSING) {
      const r = reqs.find((x) => activeReq(x) && (x.seasons || []).includes(n));
      if (r && r.status === RequestStatus.PENDING && st === MediaStatus.UNKNOWN) st = MediaStatus.PENDING;
      else if (r) st = MediaStatus.PROCESSING;
    }
    const se = entry && entry.seasons.find((x) => x.seasonNumber === n);
    // Nombre d'épisodes présents / sortis : la fiche affiche « 6/10 épisodes » pour une saison partielle
    return se ? { seasonNumber: n, status: st, have: se.files, total: se.aired } : { seasonNumber: n, status: st };
  });
  let status = MediaStatus.UNKNOWN;
  if (seasons.length && seasons.every((s) => s.status === MediaStatus.AVAILABLE)) status = MediaStatus.AVAILABLE;
  else if (seasons.some((s) => s.status === MediaStatus.AVAILABLE || s.status === MediaStatus.PARTIALLY_AVAILABLE)) status = MediaStatus.PARTIALLY_AVAILABLE;
  else if (seasons.some((s) => s.status === MediaStatus.PROCESSING)) status = MediaStatus.PROCESSING;
  else if (seasons.some((s) => s.status === MediaStatus.PENDING)) status = MediaStatus.PENDING;
  return { status, seasons };
}

/** Une demande approuvée dont le média est arrivé passe à « Terminée ». */
function refreshCompleted(lib) {
  let changed = false;
  for (const r of requests) {
    if (r.status !== RequestStatus.APPROVED || r.via === 'secour' || r.via === 'auto') continue;
    let done = false;
    if (r.type === 'movie') done = Boolean((lib.movies.get(r.tmdbId) || {}).hasFile);
    else {
      const entry = (r.tvdbId && lib.seriesByTvdb.get(Number(r.tvdbId))) || lib.seriesByTmdb.get(r.tmdbId);
      done = Boolean(entry) && (r.seasons || []).every((n) => seasonArrStatus(entry, n) === MediaStatus.AVAILABLE);
    }
    if (done) {
      r.status = RequestStatus.COMPLETED;
      r.completedAt = new Date().toISOString();
      changed = true;
      notify({ title: 'Disponible dans Jellyfin', message: `${r.title} · demandé par ${r.requestedBy.name}`, tags: ['tada'], image: r.poster });
      notifyFamily({ title: '🎉 Disponible', message: `${r.title} est prêt à regarder`, tags: ['tada'], image: r.poster, click: 'lumio://' });
    }
  }
  if (changed) saveRequests();
}

// Demandes en échec (Radarr / Sonarr injoignable un instant…) : renvoyées automatiquement, 3 essais sur 24 h
setInterval(async () => {
  const day = Date.now() - 24 * 3600e3;
  for (const r of requests) {
    if (r.status !== RequestStatus.FAILED || Date.parse(r.createdAt) < day || (r.autoRetries || 0) >= 3) continue;
    r.autoRetries = (r.autoRetries || 0) + 1;
    try {
      await sendOrSecour(r);
      r.status = RequestStatus.APPROVED;
      delete r.error;
      console.log(`Demande « ${r.title} » renvoyée avec succès (essai ${r.autoRetries})`);
    } catch (e) {
      r.error = String(e.message || e);
    }
    saveRequests();
  }
}, 10 * 60_000);

// Vérifie régulièrement l'arrivée des médias demandés
setInterval(() => {
  if (!requests.some((r) => r.status === RequestStatus.APPROVED)) return;
  loadLibrary(true).then(refreshCompleted).catch(() => {});
}, 2 * 60 * 1000);

// ——— Suppression dans Jellyfin → suppression dans Radarr / Sonarr ———
// Un film ou une série supprimé(e) dans Jellyfin (fichiers effacés) restait dans Radarr / Sonarr, qui le retéléchargeait.
// Toutes les 10 minutes : ce qui était dans Jellyfin et n'y est plus, ET n'a plus aucun fichier dans Radarr / Sonarr,
// est retiré de Radarr / Sonarr (sans exclusion : on peut le redemander). Saison supprimée seule : elle n'est plus surveillée.
// Les demandes correspondantes sont closes : la fiche affiche de nouveau « Demander ».
// Garde-fous : rien si Jellyfin ne répond pas ou semble vide, et au plus 10 suppressions par passage (disque débranché…).
const JF_SEEN_FILE = path.join(DATA_DIR, 'jellyfin-seen.json');
let jfSeen = readJson(JF_SEEN_FILE, null); // { movies: [tmdbId], series: { tvdbId: [saisons] } }
async function syncJellyfinDeletions() {
  if (config.jfDeleteSync === false) return;
  const idx = await loadJfIndex().catch(() => null);
  if (!idx) return;
  const nowMovies = new Set(idx.movies);
  const nowSeries = new Map([...idx.seriesTvdb.entries()].map(([k, v]) => [Number(k), v]));
  const prev = jfSeen;
  jfSeen = { movies: [...nowMovies], series: Object.fromEntries([...nowSeries].map(([k, v]) => [k, [...v]])) };
  writeJson(JF_SEEN_FILE, jfSeen);
  if (!prev) return; // premier passage : on mémorise seulement
  const prevCount = prev.movies.length + Object.keys(prev.series).length;
  if (nowMovies.size + nowSeries.size < prevCount * 0.7) {
    console.log('Suppressions Jellyfin : bibliothèque soudain plus petite, rien n’est supprimé (Jellyfin en cours de scan ou disque absent ?)');
    jfSeen = prev;
    writeJson(JF_SEEN_FILE, prev);
    return;
  }
  const goneMovies = prev.movies.filter((id) => !nowMovies.has(id));
  const goneSeries = Object.keys(prev.series).map(Number).filter((id) => !nowSeries.has(id));
  const goneSeasons = [];
  for (const [id, now] of nowSeries) {
    const before = prev.series[id];
    if (before) for (const n of before) if (!now.has(n)) goneSeasons.push([id, n]);
  }
  if (!goneMovies.length && !goneSeries.length && !goneSeasons.length) return;
  if (goneMovies.length + goneSeries.length > 10) {
    console.log(`Suppressions Jellyfin : ${goneMovies.length + goneSeries.length} titres disparus d'un coup, rien n'est supprimé par sécurité`);
    return;
  }
  const closeRequests = (type, match) => {
    for (const r of requests) {
      if (r.type !== type || !match(r)) continue;
      if (r.status === RequestStatus.APPROVED || r.status === RequestStatus.COMPLETED) {
        r.status = RequestStatus.COMPLETED;
        r.deletedAt = new Date().toISOString();
        r.closed = true;
      }
    }
  };
  const done = [];
  if (goneMovies.length && arrConfig('radarr')) {
    const movies = await arr('radarr', '/movie').catch(() => []);
    for (const tmdbId of goneMovies) {
      const m = movies.find((x) => x.tmdbId === tmdbId);
      if (m && m.hasFile) continue; // fichier encore là : Jellyfin le retrouvera au prochain scan
      if (m) await arr('radarr', `/movie/${m.id}?deleteFiles=false&addImportExclusion=false`, { method: 'DELETE' }).catch(() => null);
      closeRequests('movie', (r) => r.tmdbId === tmdbId);
      done.push(m ? m.title : `film ${tmdbId}`);
    }
  }
  if ((goneSeries.length || goneSeasons.length) && arrConfig('sonarr')) {
    const series = await arr('sonarr', '/series').catch(() => []);
    for (const tvdbId of goneSeries) {
      const sr = series.find((x) => x.tvdbId === tvdbId);
      if (sr && sr.statistics && sr.statistics.episodeFileCount > 0) continue;
      if (sr) await arr('sonarr', `/series/${sr.id}?deleteFiles=false&addImportListExclusion=false`, { method: 'DELETE' }).catch(() => null);
      closeRequests('tv', (r) => Number(r.tvdbId) === tvdbId || (sr && r.tmdbId === sr.tmdbId));
      done.push(sr ? sr.title : `série ${tvdbId}`);
    }
    // Saisons supprimées seules : plus surveillées (sinon Sonarr les retélécharge)
    const bySeries = new Map();
    for (const [id, n] of goneSeasons) bySeries.set(id, [...(bySeries.get(id) || []), n]);
    for (const [tvdbId, nums] of bySeries) {
      const sr = series.find((x) => x.tvdbId === tvdbId);
      if (!sr) continue;
      const off = nums.filter((n) => {
        const se = (sr.seasons || []).find((x) => x.seasonNumber === n);
        return se && se.monitored && !(se.statistics && se.statistics.episodeFileCount > 0);
      });
      if (!off.length) continue;
      const full = await arr('sonarr', `/series/${sr.id}`).catch(() => null);
      if (!full) continue;
      for (const se of full.seasons || []) if (off.includes(se.seasonNumber)) se.monitored = false;
      await arr('sonarr', `/series/${sr.id}`, { method: 'PUT', body: JSON.stringify(full) }).catch(() => null);
      closeRequests('tv', (r) => (Number(r.tvdbId) === tvdbId || r.tmdbId === sr.tmdbId) && (r.seasons || []).every((n) => off.includes(n)));
      done.push(`${sr.title} (saison${off.length > 1 ? 's' : ''} ${off.join(', ')})`);
    }
  }
  if (done.length) {
    saveRequests();
    libraryAt = 0; // statuts recalculés tout de suite : « Demander » réapparaît dans l'appli
    console.log(`Supprimé dans Jellyfin, retiré de Radarr / Sonarr : ${done.join(' · ')}`);
    notify({ title: 'Supprimé de Radarr / Sonarr', message: `Supprimé dans Jellyfin : ${done.join(', ')}`, tags: ['wastebasket'] });
  }
}
setTimeout(() => syncJellyfinDeletions().catch((e) => console.log('Suppressions Jellyfin :', e.message)), 60_000);
setInterval(() => syncJellyfinDeletions().catch((e) => console.log('Suppressions Jellyfin :', e.message)), 10 * 60_000);

// ——— Jellyfin : toutes les métadonnées et images remplacées par TMDB (Paramètres → Serveur sur iPhone) ———
async function jellyfinReplaceAllMetadata(token) {
  const r = await fetch(`${JELLYFIN_URL}/Library/VirtualFolders`, { headers: jfHeaders(token) });
  if (!r.ok) throw new HttpError(502, `Jellyfin a refusé (HTTP ${r.status})`);
  const libs = (await r.json()).filter((l) => ['movies', 'tvshows', 'mixed', undefined, null, ''].includes(l.CollectionType) && l.ItemId);
  const q = new URLSearchParams({
    Recursive: 'true',
    MetadataRefreshMode: 'FullRefresh',
    ImageRefreshMode: 'FullRefresh',
    ReplaceAllMetadata: 'true',
    ReplaceAllImages: 'true',
  });
  let ok = 0;
  for (const l of libs) {
    const x = await fetch(`${JELLYFIN_URL}/Items/${l.ItemId}/Refresh?${q}`, { method: 'POST', headers: jfHeaders(token) }).catch(() => null);
    if (x && x.ok) ok++;
  }
  if (!ok) throw new HttpError(502, 'Jellyfin n’a lancé aucune actualisation');
  return libs.filter((l) => l.ItemId).map((l) => l.Name);
}

// ——— Sous-titres français (OpenSubtitles via le plugin « Open Subtitles » de Jellyfin) ———
// Recherche / téléchargement à la demande depuis le lecteur, et automatiquement pour les nouveaux films et épisodes
// sans sous-titres français (le fichier est enregistré par Jellyfin : il apparaît ensuite partout, TV comprise).
const subToken = () => process.env.JELLYFIN_API_KEY || jfAdminToken;
const FR_LANGS = new Set(['fre', 'fra', 'fr', 'french']);
async function jfItemStreams(token, itemId) {
  const r = await fetch(`${JELLYFIN_URL}/Items?Ids=${encodeURIComponent(itemId)}&Fields=MediaSources,MediaStreams,Path`, { headers: jfHeaders(token) });
  if (!r.ok) throw new HttpError(502, `Jellyfin a refusé (HTTP ${r.status})`);
  const it = ((await r.json()).Items || [])[0];
  if (!it) throw new HttpError(404, 'Titre introuvable dans Jellyfin');
  const ms = (it.MediaSources || [])[0] || {};
  return { item: it, mediaSourceId: ms.Id || it.Id, streams: ms.MediaStreams || it.MediaStreams || [] };
}
const frSubs = (streams) => streams.filter((x) => x.Type === 'Subtitle' && FR_LANGS.has(String(x.Language || '').toLowerCase()));
async function searchFrSubtitles(token, itemId) {
  const r = await fetch(`${JELLYFIN_URL}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/fre?IsPerfectMatch=false`, { headers: jfHeaders(token) });
  if (!r.ok) throw new HttpError(502, r.status === 404 ? 'Recherche indisponible : installe le plugin « Open Subtitles » dans Jellyfin' : `Jellyfin a refusé (HTTP ${r.status})`);
  const list = (await r.json()) || [];
  return list
    .map((x) => ({
      id: x.Id,
      name: x.Name || x.Comment || 'Sous-titres',
      provider: x.ProviderName || '',
      format: x.Format || '',
      downloads: x.DownloadCount || 0,
      rating: x.CommunityRating || 0,
      hearingImpaired: Boolean(x.HearingImpaired),
      forced: Boolean(x.Forced),
      perfect: Boolean(x.IsHashMatch),
    }))
    .sort((a, b) => Number(b.perfect) - Number(a.perfect) || Number(a.hearingImpaired) - Number(b.hearingImpaired) || b.downloads - a.downloads)
    .slice(0, 30);
}
/** Télécharge le sous-titre dans Jellyfin et renvoie la piste créée (pour l'ajouter tout de suite au lecteur). */
async function downloadSubtitle(token, itemId, subtitleId) {
  const before = new Set(frSubs((await jfItemStreams(token, itemId)).streams).map((x) => x.Index));
  const r = await fetch(`${JELLYFIN_URL}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${encodeURIComponent(subtitleId)}`, { method: 'POST', headers: jfHeaders(token) });
  if (!r.ok) throw new HttpError(502, `Téléchargement refusé par Jellyfin (HTTP ${r.status})`);
  // Jellyfin enregistre le fichier puis actualise le titre : on attend la nouvelle piste (20 s max)
  for (let i = 0; i < 10; i++) {
    await new Promise((ok) => setTimeout(ok, 2000));
    const st = await jfItemStreams(token, itemId).catch(() => null);
    const added = st && frSubs(st.streams).find((x) => !before.has(x.Index) && x.IsExternal);
    if (added) return { mediaSourceId: st.mediaSourceId, index: added.Index, codec: added.Codec || 'srt', title: added.DisplayTitle || 'Français' };
  }
  return { mediaSourceId: null, index: null, pending: true };
}
// Automatique : nouveaux films / épisodes (7 derniers jours) sans sous-titres français ni audio français
const subTried = new Set();
async function autoFrenchSubtitles() {
  const token = subToken();
  if (!token || config.autoFrenchSubs === false) return;
  const since = new Date(Date.now() - 7 * 86400e3).toISOString();
  const q = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Movie,Episode', MinDateLastSaved: since, Fields: 'MediaStreams,DateCreated', SortBy: 'DateCreated', SortOrder: 'Descending', Limit: '60' });
  const r = await fetch(`${JELLYFIN_URL}/Items?${q}`, { headers: jfHeaders(token) });
  if (!r.ok) return;
  let done = 0;
  for (const it of (await r.json()).Items || []) {
    if (done >= 15 || subTried.has(it.Id)) continue;
    const streams = it.MediaStreams || [];
    const frAudio = streams.some((x) => x.Type === 'Audio' && FR_LANGS.has(String(x.Language || '').toLowerCase()));
    if (frSubs(streams).length || frAudio) continue;
    subTried.add(it.Id);
    const list = await searchFrSubtitles(token, it.Id).catch(() => []);
    const best = list.find((x) => !x.forced);
    if (!best) continue;
    await fetch(`${JELLYFIN_URL}/Items/${it.Id}/RemoteSearch/Subtitles/${encodeURIComponent(best.id)}`, { method: 'POST', headers: jfHeaders(token) }).catch(() => null);
    done++;
  }
  if (done) console.log(`Sous-titres français ajoutés automatiquement : ${done}`);
}
setTimeout(() => autoFrenchSubtitles().catch(() => {}), 3 * 60_000);
setInterval(() => autoFrenchSubtitles().catch(() => {}), 60 * 60_000);

// ——— Disques et nettoyage (Profil → Stockage) ———
// Espace des disques vu par Radarr / Sonarr et plus gros titres.
async function diskSpace() {
  const lists = await Promise.all(
    ['radarr', 'sonarr'].map((k) => (arrConfig(k) ? arr(k, '/diskspace').catch(() => []) : []))
  );
  const byPath = new Map();
  for (const d of lists.flat()) {
    if (!d || !d.totalSpace || d.totalSpace < 20e9) continue; // petits volumes système ignorés
    const key = `${d.totalSpace}:${Math.round(d.freeSpace / 1e9)}`; // même disque monté à deux endroits
    if (![...byPath.values()].some((x) => x.key === key)) byPath.set(d.path, { key, path: d.path, label: d.label || d.path, free: d.freeSpace, total: d.totalSpace });
  }
  return [...byPath.values()].map(({ key, ...d }) => d).sort((a, b) => a.path.localeCompare(b.path));
}
let diskCache = null;
async function diskSummary() {
  if (diskCache && Date.now() - diskCache.at < 5 * 60_000) return diskCache.value;
  const value = await diskSpace().catch(() => []);
  diskCache = { at: Date.now(), value };
  return value;
}
/** Ce que chaque membre de la famille a regardé (films vus, séries entamées), via Jellyfin. */
async function watchedSets(token) {
  const out = { movies: new Map(), series: new Map() }; // tmdbId / tvdbId → date de dernière lecture
  const ur = await fetch(`${JELLYFIN_URL}/Users`, { headers: jfHeaders(token) });
  if (!ur.ok) return out;
  const users = await ur.json();
  const sr = await fetch(`${JELLYFIN_URL}/Items?Recursive=true&IncludeItemTypes=Series&Fields=ProviderIds&EnableImages=false`, { headers: jfHeaders(token) });
  const seriesIds = new Map(); // id Jellyfin → tvdb
  if (sr.ok) for (const x of (await sr.json()).Items || []) if (x.ProviderIds && x.ProviderIds.Tvdb) seriesIds.set(x.Id, Number(x.ProviderIds.Tvdb));
  const keep = (map, k, d) => {
    if (!k) return;
    const t = d ? Date.parse(d) : 0;
    if (!map.has(k) || map.get(k) < t) map.set(k, t);
  };
  for (const u of users) {
    const q = (types) => `${JELLYFIN_URL}/Users/${u.Id}/Items?Recursive=true&IncludeItemTypes=${types}&Filters=IsPlayed&Fields=ProviderIds&EnableImages=false`;
    const [m, e] = await Promise.all([
      fetch(q('Movie'), { headers: jfHeaders(token) }).then((r) => (r.ok ? r.json() : { Items: [] })).catch(() => ({ Items: [] })),
      fetch(q('Episode'), { headers: jfHeaders(token) }).then((r) => (r.ok ? r.json() : { Items: [] })).catch(() => ({ Items: [] })),
    ]);
    for (const x of m.Items || []) keep(out.movies, x.ProviderIds && Number(x.ProviderIds.Tmdb), x.UserData && x.UserData.LastPlayedDate);
    for (const x of e.Items || []) keep(out.series, seriesIds.get(x.SeriesId), x.UserData && x.UserData.LastPlayedDate);
  }
  return out;
}
/** Sans Radarr / Sonarr : les titres des dossiers de la bibliothèque, avec leur taille sur le disque. */
let diskTitlesCache = null;
function dirSize(dir) {
  let n = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    try {
      if (e.isDirectory()) n += dirSize(f);
      else if (e.isFile()) n += fs.statSync(f).size;
    } catch {}
  }
  return n;
}
function diskTitles() {
  if (diskTitlesCache && Date.now() - diskTitlesCache.at < 10 * 60e3) return diskTitlesCache.items;
  const items = [];
  const seen = new Set();
  for (const [kind, type] of [['radarr', 'movie'], ['sonarr', 'tv']])
    for (const f of autoFolderChoices(kind)) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      let names = [];
      try {
        names = fs.readdirSync(f.path, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
      } catch {}
      for (const n of names) {
        const full = path.join(f.path, n);
        const size = dirSize(full);
        if (!size) continue;
        const m = n.match(/\[tmdbid-(\d+)\]/);
        const y = n.match(/\((\d{4})\)/);
        let added = null;
        try {
          added = fs.statSync(full).birthtime.toISOString();
        } catch {}
        items.push({ kind: 'disk', id: Buffer.from(full).toString('base64url'), type, tmdbId: m ? Number(m[1]) : null, title: n.replace(/\s*\[[^\]]*\]/g, '').replace(/\s*\(\d{4}\)/, '').trim(), year: y ? Number(y[1]) : null, size, added, watched: false, lastPlayed: null, poster: null, folder: f.folder });
      }
    }
  diskTitlesCache = { at: Date.now(), items };
  return items;
}
async function storageReport(token) {
  if (arrOff()) {
    const disks = await diskSpace().catch(() => []);
    const biggest = [...diskTitles()].sort((a, b) => b.size - a.size).slice(0, 25);
    return { disks, candidates: [], biggest, totalCandidates: 0 };
  }
  const [disks, movies, series, watched] = await Promise.all([
    diskSpace(),
    arrConfig('radarr') ? arr('radarr', '/movie').catch(() => []) : [],
    arrConfig('sonarr') ? arr('sonarr', '/series').catch(() => []) : [],
    watchedSets(token).catch(() => ({ movies: new Map(), series: new Map() })),
  ]);
  const items = [];
  for (const m of movies) {
    if (!m.hasFile || !m.sizeOnDisk) continue;
    const last = watched.movies.get(m.tmdbId) || 0;
    items.push({ kind: 'radarr', id: m.id, type: 'movie', tmdbId: m.tmdbId, title: m.title, year: m.year, size: m.sizeOnDisk, added: m.added, watched: last > 0, lastPlayed: last ? new Date(last).toISOString() : null, poster: ((m.images || []).find((i) => i.coverType === 'poster') || {}).remoteUrl || null });
  }
  for (const sr of series) {
    const size = sr.statistics && sr.statistics.sizeOnDisk;
    if (!size) continue;
    const last = watched.series.get(sr.tvdbId) || 0;
    items.push({ kind: 'sonarr', id: sr.id, type: 'tv', tmdbId: sr.tmdbId, title: sr.title, year: sr.year, size, added: sr.added, watched: last > 0, lastPlayed: last ? new Date(last).toISOString() : null, poster: ((sr.images || []).find((i) => i.coverType === 'poster') || {}).remoteUrl || null });
  }
  // Plus de suggestions « à nettoyer » (titres jamais / plus regardés) : l'admin supprime lui-même ce qu'il veut
  const candidates = [];
  const biggest = [...items].sort((a, b) => b.size - a.size).slice(0, 25);
  return { disks, candidates, biggest, totalCandidates: candidates.reduce((n, x) => n + x.size, 0) };
}
// Alerte : un disque à moins de 10 % d'espace libre (une notification par jour au plus)
setInterval(async () => {
  const disks = await diskSpace().catch(() => []);
  const low = disks.filter((d) => d.free / d.total < 0.1);
  if (!low.length) return;
  const today = new Date().toISOString().slice(0, 10);
  if (config.lastDiskAlert === today) return;
  config.lastDiskAlert = today;
  saveConfig();
  notify({
    title: 'Disque presque plein',
    message: low.map((d) => `${d.label} : ${(d.free / 1e9).toFixed(0)} Go libres sur ${(d.total / 1e12).toFixed(1)} To`).join('\n') + '\nProfil → Stockage pour faire de la place.',
    tags: ['floppy_disk'],
    click: 'lumio://settings',
  });
}, 60 * 60_000);

// ——— Appels JSON à Jellyfin ———
async function jfJson(token, p2, init = {}) {
  const r = await fetch(`${JELLYFIN_URL}${p2}`, { ...init, headers: { ...jfHeaders(token), ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (!r.ok) throw new HttpError(502, `Jellyfin a refusé ${p2} (HTTP ${r.status})`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
// ——— Retrait d'une demande de Radarr / Sonarr (suppression d'une demande par l'admin) ———
// Film : téléchargements en cours annulés, film retiré de Radarr (fichiers gardés ou effacés).
// Série : saisons de la demande plus surveillées, téléchargements annulés, épisodes effacés si demandé ;
// série retirée de Sonarr s'il ne lui reste rien (aucune saison surveillée ni fichier).
async function removeFromArr(r, deleteFiles) {
  const kind = r.type === 'movie' ? 'radarr' : 'sonarr';
  if (!arrConfig(kind)) return null;
  const cancelQueue = async (match) => {
    const q = await arr(kind, '/queue?pageSize=500&includeUnknownMovieItems=false&includeUnknownSeriesItems=false').catch(() => null);
    let n = 0;
    for (const rec of (q && q.records) || []) {
      if (!match(rec)) continue;
      await arr(kind, `/queue/${rec.id}?removeFromClient=true&blocklist=false`, { method: 'DELETE' }).catch(() => null);
      n++;
    }
    return n;
  };
  if (kind === 'radarr') {
    const m = (await arr('radarr', `/movie?tmdbId=${r.tmdbId}`).catch(() => []))[0];
    if (!m) return 'Le film n’était plus dans Radarr.';
    const n = await cancelQueue((rec) => rec.movieId === m.id);
    await arr('radarr', `/movie/${m.id}?deleteFiles=${deleteFiles}&addImportExclusion=false`, { method: 'DELETE' });
    console.log(`Demande supprimée : « ${m.title} » retiré de Radarr${deleteFiles ? ' avec ses fichiers' : ''} (${n} téléchargement(s) annulé(s))`);
    return `${deleteFiles ? 'Film et fichiers supprimés' : 'Film retiré de Radarr (fichiers gardés)'}${n ? `, ${n} téléchargement${n > 1 ? 's' : ''} annulé${n > 1 ? 's' : ''}` : ''}.`;
  }
  const sr = r.tvdbId ? (await arr('sonarr', `/series?tvdbId=${r.tvdbId}`).catch(() => []))[0] : null;
  if (!sr) return 'La série n’était plus dans Sonarr.';
  const seasons = (r.seasons || []).map(Number);
  const n = await cancelQueue((rec) => rec.seriesId === sr.id && (!seasons.length || seasons.includes(rec.seasonNumber)));
  if (deleteFiles) {
    const files = (await arr('sonarr', `/episodefile?seriesId=${sr.id}`).catch(() => [])) || [];
    const ids = files.filter((f) => !seasons.length || seasons.includes(f.seasonNumber)).map((f) => f.id);
    if (ids.length) await arr('sonarr', '/episodefile/bulk', { method: 'DELETE', body: JSON.stringify({ episodeFileIds: ids }) }).catch(() => null);
  }
  const full = await arr('sonarr', `/series/${sr.id}`);
  for (const se of full.seasons || []) if (!seasons.length || seasons.includes(se.seasonNumber)) se.monitored = false;
  // Autres saisons encore utiles (surveillées ou avec des fichiers) : la série reste dans Sonarr ; sinon elle est retirée
  const stillUsed = (full.seasons || []).filter(
    (se) => se.seasonNumber > 0 && (seasons.length ? !seasons.includes(se.seasonNumber) : false) && (se.monitored || (se.statistics && se.statistics.episodeFileCount > 0))
  );
  if (!stillUsed.length) {
    await arr('sonarr', `/series/${sr.id}?deleteFiles=${deleteFiles}&addImportListExclusion=false`, { method: 'DELETE' });
    console.log(`Demande supprimée : « ${sr.title} » retirée de Sonarr${deleteFiles ? ' avec ses fichiers' : ''}`);
    return `${deleteFiles ? 'Série et fichiers supprimés' : 'Série retirée de Sonarr (fichiers gardés)'}${n ? `, ${n} téléchargement${n > 1 ? 's' : ''} annulé${n > 1 ? 's' : ''}` : ''}.`;
  }
  await arr('sonarr', `/series/${sr.id}`, { method: 'PUT', body: JSON.stringify(full) });
  const what = seasons.length ? `saison${seasons.length > 1 ? 's' : ''} ${seasons.join(', ')}` : 'série';
  console.log(`Demande supprimée : « ${sr.title} » ${what} plus surveillée(s)${deleteFiles ? ', épisodes effacés' : ''}`);
  return `${what[0].toUpperCase() + what.slice(1)} plus téléchargée${seasons.length > 1 ? 's' : ''}${deleteFiles ? ', épisodes effacés' : ''}${n ? `, ${n} téléchargement${n > 1 ? 's' : ''} annulé${n > 1 ? 's' : ''}` : ''}.`;
}

// ——— Liste « À voir » de chaque membre de la famille (films et séries à ne pas oublier) ———
const WATCHLIST_FILE = path.join(DATA_DIR, 'watchlist.json');
let watchlists = readJson(WATCHLIST_FILE, {}); // userId → [{ type, tmdbId, title, year, poster, backdrop, addedAt }]
const saveWatchlists = () => persist(WATCHLIST_FILE, () => watchlists);
// Titres retirés de « À voir » : userId → { "type:tmdbId": date (ms) }. Sert aux applis qui gardent une copie
// (Nuvio iOS) pour savoir qu'un titre a été retiré sur un autre appareil, et ne pas le renvoyer.
const WATCHLIST_REMOVED_FILE = path.join(DATA_DIR, 'watchlist-removed.json');
let watchlistRemoved = readJson(WATCHLIST_REMOVED_FILE, {});
const saveWatchlistRemoved = () => persist(WATCHLIST_REMOVED_FILE, () => watchlistRemoved);
// Date de sortie en numérique (VOD) d'un film, en France de préférence ; série : prochain épisode ou 1re diffusion
const digitalCache = new Map();
async function digitalDate(type, id) {
  const k = `${type}:${id}`;
  const hit = digitalCache.get(k);
  if (hit && Date.now() - hit.at < 24 * 3600e3) return hit.v;
  let v = null;
  try {
    if (type === 'movie') {
      const r = await tmdbGet(`/movie/${id}/release_dates`);
      const all = (r && r.results) || [];
      const pick = (cc) => {
        const c = all.find((x) => x.iso_3166_1 === cc);
        const d = c && (c.release_dates || []).filter((x) => x.type === 4).map((x) => x.release_date).sort()[0];
        return d || null;
      };
      v = pick('FR') || pick('US') || all.flatMap((x) => (x.release_dates || []).filter((y) => y.type === 4).map((y) => y.release_date)).sort()[0] || null;
      if (!v) {
        const m = await tmdbGet(`/movie/${id}`);
        v = (m && m.release_date) || null;
      }
    } else {
      const t = await tmdbGet(`/tv/${id}`);
      v = (t && ((t.next_episode_to_air && t.next_episode_to_air.air_date) || t.first_air_date)) || null;
    }
  } catch {}
  digitalCache.set(k, { at: Date.now(), v: v ? String(v).slice(0, 10) : null });
  return v ? String(v).slice(0, 10) : null;
}

// ——— Séries sorties en « parties » (Lupin, La Casa de Papel…) : réparation de la numérotation dans Sonarr ———
// Netflix publie certaines saisons en plusieurs parties, et beaucoup de sorties sont numérotées par partie
// (« S02 » = 2e partie) alors que Sonarr / TheTVDB rangent les deux premières parties dans la saison 1.
// Sonarr range alors « S02E01 » (chapitre 6) à la place du 1er épisode de SA saison 2 (la partie 3).
// Les parties se repèrent toutes seules : épisodes d'une même saison sortis le même jour (mise en ligne d'un bloc).
// Un fichier n'est déplacé que si c'est sans ambiguïté : il vient d'un lot dont le nombre d'épisodes correspond
// à une partie et pas à la saison Sonarr. Déplacement fait par l'import manuel de Sonarr ; doublon : supprimé
// et sa sortie mise sur liste noire (Sonarr ne la reprendra plus).
function seriesParts(episodes) {
  const bySeason = new Map();
  for (const e of episodes) if (e.seasonNumber > 0) bySeason.set(e.seasonNumber, [...(bySeason.get(e.seasonNumber) || []), e]);
  const parts = [];
  let split = false;
  for (const n of [...bySeason.keys()].sort((a, b) => a - b)) {
    const eps = bySeason.get(n).sort((a, b) => a.episodeNumber - b.episodeNumber);
    const day = (e) => (e.airDateUtc || e.airDate || '').slice(0, 10);
    const batches = [];
    for (const e of eps) {
      const last = batches[batches.length - 1];
      if (last && day(last[last.length - 1]) === day(e) && day(e)) last.push(e);
      else batches.push([e]);
    }
    // Saison en parties : au moins 2 blocs, chacun d'au moins 2 épisodes sortis le même jour
    if (batches.length >= 2 && batches.every((b) => b.length >= 2)) {
      split = true;
      parts.push(...batches);
    } else parts.push(eps);
  }
  return split ? parts : null;
}
const SXXEYY = /S(\d{1,2})[ ._-]?E(\d{1,3})/i;
async function numberingPlan(series) {
  const [episodes, files] = await Promise.all([
    arr('sonarr', `/episode?seriesId=${series.id}`),
    arr('sonarr', `/episodefile?seriesId=${series.id}`),
  ]);
  const parts = seriesParts(episodes || []);
  if (!parts) return null;
  const seasonCount = (n) => (episodes || []).filter((e) => e.seasonNumber === n).length;
  const epByFile = new Map((episodes || []).filter((e) => e.episodeFileId).map((e) => [e.episodeFileId, e]));
  // Lots : fichiers importés ensemble (même saison, même groupe, même qualité, à 2 h près)
  const lotKey = (f) => [f.seasonNumber, f.releaseGroup || '', (f.quality && f.quality.quality && f.quality.quality.name) || '', Math.floor(Date.parse(f.dateAdded || 0) / 7.2e6)].join('|');
  const lots = new Map();
  for (const f of files || []) lots.set(lotKey(f), [...(lots.get(lotKey(f)) || []), f]);
  const moves = [];
  for (const f of files || []) {
    const cur = epByFile.get(f.id);
    const m = SXXEYY.exec(f.sceneName || '') || SXXEYY.exec((f.relativePath || '').split('/').pop() || '');
    if (!cur || !m) continue;
    const X = Number(m[1]);
    const Y = Number(m[2]);
    const part = parts[X - 1];
    const target = part && part[Y - 1];
    if (!target || (target.seasonNumber === cur.seasonNumber && target.episodeNumber === cur.episodeNumber)) continue;
    // Preuve : le lot compte autant d'épisodes que la partie X, et pas autant que la saison X de Sonarr
    const lot = lots.get(lotKey(f)) || [];
    if (!(lot.length === part.length && lot.length !== seasonCount(X))) continue;
    const occupied = (episodes || []).find((e) => e.id === target.id && e.hasFile && e.episodeFileId !== f.id);
    moves.push({
      fileId: f.id,
      path: f.path,
      from: `S${String(cur.seasonNumber).padStart(2, '0')}E${String(cur.episodeNumber).padStart(2, '0')}`,
      to: `S${String(target.seasonNumber).padStart(2, '0')}E${String(target.episodeNumber).padStart(2, '0')}`,
      targetEpisodeId: target.id,
      duplicate: Boolean(occupied),
      file: f,
    });
  }
  return { seriesId: series.id, title: series.title, parts: parts.length, moves };
}
async function applyNumbering(plan) {
  let moved = 0;
  let removed = 0;
  const toImport = plan.moves.filter((m) => !m.duplicate);
  // Doublons (l'épisode cible a déjà un fichier) : fichier mal rangé supprimé, sortie mise sur liste noire
  for (const m of plan.moves.filter((x) => x.duplicate)) {
    await arr('sonarr', `/episodefile/${m.fileId}`, { method: 'DELETE' }).catch(() => null);
    removed++;
  }
  if (plan.moves.some((x) => x.duplicate)) {
    const hist = await arr('sonarr', `/history/series?seriesId=${plan.seriesId}&eventType=grabbed`).catch(() => []);
    const bad = new Set(plan.moves.filter((x) => x.duplicate).map((x) => x.file.sceneName).filter(Boolean));
    for (const h of hist || []) if (bad.has(h.sourceTitle)) await arr('sonarr', `/history/failed/${h.id}`, { method: 'POST' }).catch(() => null);
  }
  if (toImport.length) {
    // L'import manuel de Sonarr rattache chaque fichier au bon épisode (et le renomme)
    const folders = [...new Set(toImport.map((m) => m.path.replace(/\/[^/]+$/, '')))];
    const items = [];
    for (const folder of folders) {
      const list = await arr('sonarr', `/manualimport?folder=${encodeURIComponent(folder)}&seriesId=${plan.seriesId}&filterExistingFiles=false`).catch(() => []);
      items.push(...(list || []));
    }
    const files = [];
    for (const m of toImport) {
      const it = items.find((x) => x.path === m.path);
      files.push({
        path: m.path,
        seriesId: plan.seriesId,
        episodeIds: [m.targetEpisodeId],
        quality: (it && it.quality) || m.file.quality,
        languages: (it && it.languages) || m.file.languages || [],
        releaseGroup: m.file.releaseGroup || (it && it.releaseGroup) || '',
        indexerFlags: 0,
        releaseType: 'singleEpisode',
      });
    }
    await arr('sonarr', '/command', { method: 'POST', body: JSON.stringify({ name: 'ManualImport', importMode: 'move', files }) });
    moved = files.length;
  }
  if (moved || removed) {
    console.log(`Numérotation « ${plan.title} » : ${moved} épisode(s) remis à leur place, ${removed} doublon(s) supprimé(s)`);
    library = null;
  }
  return { moved, removed };
}
async function seriesByTvdbOrTmdb(tvdbId, tmdbId) {
  if (tvdbId) return (await arr('sonarr', `/series?tvdbId=${tvdbId}`).catch(() => []))[0] || null;
  const all = await arr('sonarr', '/series').catch(() => []);
  return (all || []).find((x) => x.tmdbId === tmdbId) || null;
}
// Passage automatique : toutes les 6 h (et 10 min après le démarrage), sur toutes les séries de Sonarr
async function autoFixNumbering() {
  if (!arrConfig('sonarr') || config.autoFixNumbering === false) return;
  const all = (await arr('sonarr', '/series').catch(() => [])) || [];
  const fixed = [];
  for (const sr of all) {
    if (!sr.statistics || !sr.statistics.episodeFileCount) continue;
    const plan = await numberingPlan(sr).catch(() => null);
    if (!plan || !plan.moves.length) continue;
    const r = await applyNumbering(plan).catch((e) => (console.log(`Numérotation « ${sr.title} » :`, e.message), null));
    if (r && (r.moved || r.removed)) fixed.push(`${sr.title} (${r.moved + r.removed} épisode${r.moved + r.removed > 1 ? 's' : ''})`);
  }
  if (fixed.length) notify({ title: 'Épisodes remis dans l’ordre', message: fixed.join(', '), tags: ['wrench'] });
}
setTimeout(() => autoFixNumbering().catch(() => {}), 10 * 60_000);
setInterval(() => autoFixNumbering().catch(() => {}), 6 * 3600_000);

// ——— Changer le numéro d'une saison (fiche Jellyfin, admin) : ex. « Saison 3 » qui est en fait la saison 2 ———
// Sonarr gère les fichiers : chaque épisode SxxEyy est rattaché à S(to)Eyy par l'import manuel de Sonarr (qui renomme).
// Sinon : renommage direct sur le disque (dossier « Season 03 » → « Season 02 », S03E05 → S02E05, sous-titres compris).
// Ensuite Jellyfin réactualise la série.
async function jfSeriesRefresh(token, seriesId) {
  const q = new URLSearchParams({ Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'Default', ReplaceAllMetadata: 'true', ReplaceAllImages: 'false' });
  await fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
  setTimeout(() => fetch(`${JELLYFIN_URL}/Items/${seriesId}/Refresh?${q}`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {}), 25_000);
}
/** Chemin vu par Jellyfin (/media/jellyfin1/SERIES/…) → chemin vu par le serveur Lumio (disques LUMIO_DISKS). */
function localPath(jfPath) {
  if (!jfPath) return null;
  if (fs.existsSync(jfPath)) return jfPath;
  const parts = jfPath.split('/');
  for (const d of disks()) {
    for (const key of [d.name, path.basename(d.dir)]) {
      const i = parts.indexOf(key);
      if (i < 0) continue;
      const candidate = path.join(d.dir, ...parts.slice(i + 1));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}
async function renumberSeason(token, { jfSeriesId, from, to }) {
  from = Number(from);
  to = Number(to);
  if (!(from >= 0) || !(to >= 0)) throw new HttpError(400, 'Numéros de saison invalides');
  // Même numéro : on range seulement (vidéos « S02Exx » encore dans des dossiers d'une autre saison → « Season 02 »)
  const tidyOnly = from === to;
  const it = ((await jfJson(token, `/Items?Ids=${encodeURIComponent(jfSeriesId)}&Fields=ProviderIds,Path`)) || {}).Items?.[0];
  if (!it) throw new HttpError(404, 'Série introuvable dans Jellyfin');
  const tvdbId = Number((it.ProviderIds || {}).Tvdb) || null;
  const tmdbId = Number((it.ProviderIds || {}).Tmdb) || null;
  const pad = (n) => String(n).padStart(2, '0');

  // 1) Sonarr, s'il a les fichiers de cette saison
  const sr = !tidyOnly && arrConfig('sonarr') ? await seriesByTvdbOrTmdb(tvdbId, tmdbId).catch(() => null) : null;
  if (sr) {
    const [episodes, files] = await Promise.all([arr('sonarr', `/episode?seriesId=${sr.id}`), arr('sonarr', `/episodefile?seriesId=${sr.id}`)]);
    const inFrom = (files || []).filter((f) => f.seasonNumber === from);
    if (inFrom.length) {
      const epOfFile = (f) => (episodes || []).filter((e) => e.episodeFileId === f.id);
      const moves = [];
      const missing = [];
      for (const f of inFrom) {
        for (const e of epOfFile(f)) {
          const target = (episodes || []).find((x) => x.seasonNumber === to && x.episodeNumber === e.episodeNumber);
          if (!target) missing.push(`S${pad(to)}E${pad(e.episodeNumber)}`);
          else moves.push({ fileId: f.id, path: f.path, from: `S${pad(from)}E${pad(e.episodeNumber)}`, to: `S${pad(to)}E${pad(e.episodeNumber)}`, targetEpisodeId: target.id, duplicate: Boolean(target.hasFile && target.episodeFileId !== f.id), file: f });
        }
      }
      if (missing.length) throw new HttpError(409, `La saison ${to} n’a pas ces épisodes dans Sonarr : ${missing.join(', ')}`);
      const dup = moves.filter((m) => m.duplicate);
      if (dup.length) throw new HttpError(409, `Ces épisodes de la saison ${to} ont déjà un fichier : ${dup.map((m) => m.to).join(', ')}. Supprime-les d’abord.`);
      const r = await applyNumbering({ seriesId: sr.id, title: sr.title, moves });
      jfSeriesRefresh(token, jfSeriesId);
      return { ok: true, message: `${r.moved} épisode${r.moved > 1 ? 's' : ''} passé${r.moved > 1 ? 's' : ''} de la saison ${from} à la saison ${to} (par Sonarr). Jellyfin se met à jour dans une minute.` };
    }
  }

  // 2) Sur le disque, directement : dossier de la série parcouru (dossiers de sorties et sous-dossiers par épisode compris),
  // chaque vidéo « S03Exx » rangée dans « Season 02 » sous le nom « S02Exx », avec ses sous-titres / .nfo.
  const seriesDir = localPath(it.Path);
  if (!seriesDir) throw new HttpError(502, `Le serveur Lumio n’a pas accès au dossier de la série (${it.Path}). Ajoute ce disque à LUMIO_DISKS.`);
  const VIDEO = /\.(mkv|mp4|avi|m4v|ts|mov|wmv)$/i;
  const epRe = new RegExp(`S0*${from}E(\\d+)`, 'i');
  // Vidéos déjà renommées (S02Exx) mais restées dans un dossier « …S03… » : rangées aussi
  const epReTo = new RegExp(`S0*${to}E(\\d+)`, 'i');
  const fromDirRe = new RegExp(`(^|[._ -])(S|Season[ ._-]?|Saison[ ._-]?)0*${from}(?!\\d)`, 'i');
  const found = [];
  const walk = async (dir, depth) => {
    for (const ent of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 3) await walk(full, depth + 1);
      else if (ent.isFile() && VIDEO.test(ent.name) && !/sample/i.test(ent.name)) {
        const rel = path.relative(seriesDir, dir);
        if (tidyOnly) {
          // Rangement : vidéo de la saison, ailleurs que dans « Season NN »
          if (epReTo.test(ent.name) && rel && path.resolve(dir) !== path.resolve(seriesDir, `Season ${pad(to)}`)) found.push(full);
        } else if (epRe.test(ent.name)) found.push(full);
        else if (epReTo.test(ent.name) && rel.split(path.sep).some((seg) => fromDirRe.test(seg))) found.push(full);
      }
    }
  };
  await walk(seriesDir, 0);
  if (!found.length)
    throw new HttpError(404, tidyOnly ? `Rien à ranger : les épisodes de la saison ${to} sont déjà dans « Season ${pad(to)} ».` : `Aucune vidéo « S${pad(from)}Exx » trouvée dans ${path.basename(seriesDir)}`);
  const targetDir = path.join(seriesDir, `Season ${pad(to)}`);
  await fs.promises.mkdir(targetDir, { recursive: true });
  let moved = 0;
  const problems = [];
  const oldDirs = new Set();
  for (const file of found) {
    const dir = path.dirname(file);
    const stem = path.basename(file).replace(/\.[^.]+$/, '');
    for (const name of await fs.promises.readdir(dir)) {
      if (!name.startsWith(stem)) continue;
      const renamed = name.replace(epRe, (m, e) => `S${pad(to)}E${e}`);
      const dest = path.join(targetDir, renamed);
      if (fs.existsSync(dest)) {
        problems.push(renamed);
        continue;
      }
      await fs.promises.rename(path.join(dir, name), dest);
    }
    if (dir !== targetDir) oldDirs.add(dir);
    moved++;
  }
  // Anciens dossiers (épisode puis sortie) devenus vides ou avec seulement des .nfo / images : supprimés
  const junk = (n) => /\.(nfo|jpg|png|txt|url|exe|srr|sfv)$/i.test(n) || /sample/i.test(n);
  const cleanup = async (d) => {
    if (!d.startsWith(seriesDir + path.sep) || d === targetDir) return;
    const left = await fs.promises.readdir(d).catch(() => null);
    if (left && left.every(junk)) {
      await fs.promises.rm(d, { recursive: true, force: true }).catch(() => {});
      await cleanup(path.dirname(d));
    }
  };
  for (const d of oldDirs) await cleanup(d);
  if (!moved) throw new HttpError(502, `Le serveur Lumio n’a pas accès à ces fichiers (${problems.slice(0, 2).join(', ')}). Monte le dossier des séries dans son conteneur, au même chemin que Jellyfin.`);
  jfSeriesRefresh(token, jfSeriesId);
  console.log(`Saison renumérotée : « ${it.Name} » saison ${from} → ${to} (${moved} fichier(s))`);
  return { ok: true, message: `${moved} épisode${moved > 1 ? 's' : ''} ${tidyOnly ? `rangé${moved > 1 ? 's' : ''} dans « Season ${pad(to)} »` : `passé${moved > 1 ? 's' : ''} de la saison ${from} à la saison ${to}`}. Jellyfin se met à jour dans une minute.${problems.length ? ` (${problems.length} fichier(s) laissé(s) en place : un fichier du même nom existe déjà dans « Season ${pad(to)} »)` : ''}` };
}

// ——— En attente dans Radarr / Sonarr : surveillés mais pas encore téléchargés (onglet Demandes) ———
let wantedCache = null;
async function arrWanted() {
  if (wantedCache && Date.now() - wantedCache.at < 60_000) return wantedCache.value;
  const img = (x) => ((x.images || []).find((i) => i.coverType === 'poster') || {}).remoteUrl || null;
  const [movies, missing, queue] = await Promise.all([
    arrConfig('radarr') ? arr('radarr', '/movie').catch(() => []) : [],
    arrConfig('sonarr') ? arr('sonarr', '/wanted/missing?page=1&pageSize=1000&monitored=true&includeSeries=true&sortKey=airDateUtc&sortDirection=descending').catch(() => null) : null,
    queueIndex().catch(() => ({ movies: new Map(), series: new Map() })),
  ]);
  const items = [];
  const now = Date.now();
  for (const m of movies || []) {
    if (!m.monitored || m.hasFile) continue;
    const release = m.digitalRelease || m.physicalRelease || m.inCinemas || null;
    const q = queue.movies.get(m.tmdbId);
    items.push({
      type: 'movie',
      tmdbId: m.tmdbId,
      title: m.title,
      year: m.year,
      poster: img(m),
      added: m.added,
      released: Boolean(m.isAvailable),
      release,
      state: q ? q.state : m.isAvailable ? 'searching' : 'upcoming',
      progress: q && q.progress != null ? q.progress : null,
    });
  }
  const bySeries = new Map();
  for (const r of (missing && missing.records) || []) {
    const srs = r.series;
    if (!srs || (r.airDateUtc && Date.parse(r.airDateUtc) > now)) continue;
    const e = bySeries.get(srs.id) || { type: 'tv', tmdbId: srs.tmdbId, tvdbId: srs.tvdbId, title: srs.title, year: srs.year, poster: img(srs), added: srs.added, missing: 0, seasons: new Set(), released: true };
    e.missing++;
    e.seasons.add(r.seasonNumber);
    bySeries.set(srs.id, e);
  }
  for (const e of bySeries.values()) {
    const q = queue.series.get(e.tvdbId) || [];
    const prog = q.filter((x) => x.progress != null);
    items.push({
      ...e,
      seasons: [...e.seasons].sort((a, b) => a - b),
      state: q.length ? (q.some((x) => x.state === 'warning') ? 'warning' : 'downloading') : 'searching',
      progress: prog.length ? Math.round(prog.reduce((n, x) => n + x.progress, 0) / prog.length) : null,
    });
  }
  // En téléchargement d'abord, puis recherche, puis à venir ; les plus récents en premier
  const rank = { downloading: 0, importing: 0, warning: 1, searching: 2, upcoming: 3 };
  items.sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2) || Date.parse(b.added || 0) - Date.parse(a.added || 0));
  wantedCache = { at: Date.now(), value: items };
  return items;
}

// ——— Récompenses de la famille : points, grades et badges ———
// Heures regardées et coups de cœur (Jellyfin), notes données, demandes, messages du chat, titres « À voir ».
// 10 rangs, un écusson chacun dans l'appli (tier 0 à 9 : bois, bronze, cuivre, argent, acier, puis écussons dorés).
// Bonus de rang : demandes en plus sur le quota (films, saisons), pour les membres qui ont un quota.
const GRADES = [
  { min: 0, name: 'Spectateur', emoji: '🍿', tier: 0, bonus: { movies: 0, seasons: 0 } },
  { min: 100, name: 'Habitué', emoji: '🎟️', tier: 1, bonus: { movies: 0, seasons: 1 } },
  { min: 250, name: 'Cinéphile', emoji: '🎬', tier: 2, bonus: { movies: 1, seasons: 1 } },
  { min: 500, name: 'Critique', emoji: '📝', tier: 3, bonus: { movies: 1, seasons: 2 } },
  { min: 900, name: 'Expert', emoji: '🔎', tier: 4, bonus: { movies: 2, seasons: 2 } },
  { min: 1500, name: 'Réalisateur', emoji: '🎥', tier: 5, bonus: { movies: 2, seasons: 3 } },
  { min: 2500, name: 'Producteur', emoji: '💼', tier: 6, bonus: { movies: 3, seasons: 3 } },
  { min: 4000, name: 'Star', emoji: '🌟', tier: 7, bonus: { movies: 3, seasons: 4 } },
  { min: 6000, name: 'Icône', emoji: '👑', tier: 8, bonus: { movies: 4, seasons: 5 } },
  { min: 9000, name: 'Légende', emoji: '🏆', tier: 9, bonus: { movies: 5, seasons: 6 } },
];
const BADGES = [
  { id: 'marathon', emoji: '🏃', name: 'Marathonien', desc: '100 heures regardées', test: (x) => x.hours >= 100 },
  { id: 'binge', emoji: '📺', name: 'Accro aux séries', desc: '200 épisodes vus', test: (x) => x.episodes >= 200 },
  { id: 'cine', emoji: '🎞️', name: 'Ciné-club', desc: '50 films vus', test: (x) => x.movies >= 50 },
  { id: 'critic', emoji: '⭐', name: 'Critique', desc: '20 titres notés', test: (x) => x.ratings >= 20 },
  { id: 'heart', emoji: '❤️', name: 'Coup de cœur', desc: '25 « J’aime »', test: (x) => x.likes >= 25 },
  { id: 'explorer', emoji: '🧭', name: 'Explorateur', desc: '10 demandes', test: (x) => x.requests >= 10 },
  { id: 'chatty', emoji: '💬', name: 'Bavard', desc: '50 messages dans le chat', test: (x) => x.messages >= 50 },
  { id: 'planner', emoji: '🔖', name: 'Prévoyant', desc: '15 titres dans « À voir »', test: (x) => x.watchlist >= 15 },
  { id: 'first', emoji: '🥇', name: 'Premier de la famille', desc: 'Le plus de points', test: (x, rank) => rank === 1 },
];
let rewardsCache = null;
async function rewardsBoard(token) {
  if (rewardsCache && Date.now() - rewardsCache.at < 10 * 60_000) return rewardsCache.value;
  const users = ((await jfJson(token, '/Users').catch(() => [])) || []).filter((u) => !(u.Policy && u.Policy.IsDisabled));
  const rows = [];
  for (const u of users) {
    const q = (types, filter) =>
      jfJson(token, `/Users/${u.Id}/Items?Recursive=true&IncludeItemTypes=${types}&Filters=${filter}&Fields=RunTimeTicks&EnableImages=false`).catch(() => ({ Items: [] }));
    const [played, favs] = await Promise.all([q('Movie,Episode', 'IsPlayed'), q('Movie,Series,Episode', 'IsFavorite')]);
    const items = (played && played.Items) || [];
    const ticks = items.reduce((n, x) => n + (x.RunTimeTicks || 0), 0);
    const x = {
      id: u.Id,
      name: u.Name,
      hours: Math.round(ticks / 36e9),
      movies: items.filter((i) => i.Type === 'Movie').length,
      episodes: items.filter((i) => i.Type === 'Episode').length,
      likes: ((favs && favs.Items) || []).length,
      ratings: Object.values(ratings).filter((e) => e.votes && e.votes[u.Id]).length,
      requests: requests.filter((r) => r.requestedBy && r.requestedBy.id === u.Id).length,
      messages: messages.filter((m) => m.userId === u.Id).length,
      watchlist: (watchlists[u.Id] || []).length,
    };
    x.points = x.hours * 10 + x.ratings * 15 + x.likes * 3 + x.requests * 5 + x.messages * 1 + x.watchlist * 2;
    rows.push(x);
  }
  rows.sort((a, b) => b.points - a.points);
  rows.forEach((x, i) => {
    x.rank = i + 1;
    const g = [...GRADES].reverse().find((g) => x.points >= g.min) || GRADES[0];
    const next = GRADES.find((n) => n.min > x.points) || null;
    x.grade = { name: g.name, emoji: g.emoji, min: g.min, tier: g.tier, bonus: g.bonus };
    x.next = next ? { name: next.name, emoji: next.emoji, min: next.min, tier: next.tier } : null;
    x.badges = BADGES.filter((b) => b.test(x, x.rank)).map(({ id, emoji, name, desc }) => ({ id, emoji, name, desc }));
  });
  const value = { users: rows, grades: GRADES, badges: BADGES.map(({ id, emoji, name, desc }) => ({ id, emoji, name, desc })) };
  rewardsCache = { at: Date.now(), value };
  return value;
}

// Classement recalculé régulièrement : les bonus de rang (quotas) restent à jour même si personne n'ouvre les stats
setInterval(() => {
  const t = jfAdminToken || process.env.JELLYFIN_API_KEY;
  if (t) rewardsBoard(t).catch(() => {});
}, 15 * 60_000);

/** Saisons d'une série dans la numérotation de Sonarr (TheTVDB), avec le nombre d'épisodes. */
async function arrSeasons(tvdbId) {
  if (arrOff() && tvdbId) {
    // Sans Sonarr : saisons d'après TMDB (identifiant TVDB → série TMDB)
    const f = await tmdbGet(`/find/${tvdbId}`, { external_source: 'tvdb_id' }).catch(() => null);
    const id = f && f.tv_results && f.tv_results[0] && f.tv_results[0].id;
    const tv = id ? await tmdbGet(`/tv/${id}`).catch(() => null) : null;
    if (!tv) return null;
    return (tv.seasons || []).filter((x) => x.season_number > 0).map((x) => ({ seasonNumber: x.season_number, episodes: x.episode_count || null })).sort((a, b) => a.seasonNumber - b.seasonNumber);
  }
  if (!tvdbId || !arrConfig('sonarr')) return null;
  const existing = (await arr('sonarr', `/series?tvdbId=${tvdbId}`).catch(() => []))[0];
  const src = existing || ((await arr('sonarr', `/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`).catch(() => [])) || [])[0];
  if (!src) return null;
  return (src.seasons || [])
    .filter((x) => x.seasonNumber > 0)
    .map((x) => ({ seasonNumber: x.seasonNumber, episodes: (x.statistics && (x.statistics.totalEpisodeCount || x.statistics.episodeCount)) || null }))
    .sort((a, b) => a.seasonNumber - b.seasonNumber);
}

// Nouvelle version de l'appli iOS publiée → notification push à l'admin (ntfy)
const APP_SOURCE = process.env.APP_SOURCE_URL || 'https://github.com/nono7444/lumio/releases/latest/download/altstore.json';
async function checkAppRelease() {
  try {
    const r = await fetch(APP_SOURCE);
    if (!r.ok) return;
    const app = ((await r.json()).apps || [])[0] || {};
    const v = (app.versions || [])[0] || {};
    const version = v.version || app.version;
    if (!version || version === config.lastAppVersion) return;
    const first = !config.lastAppVersion;
    config.lastAppVersion = version;
    saveConfig();
    if (first) return; // premier démarrage : on mémorise sans prévenir
    const notes = v.localizedDescription && !/^Build build-\d+$/.test(v.localizedDescription) ? `\n${v.localizedDescription}` : '';
    notify({ title: `Lumio ${version} est disponible`, message: `Mets à jour depuis FlareStore.${notes}`, tags: ['arrow_down'], click: 'lumio://settings' });
  } catch {}
}
setTimeout(checkAppRelease, 20_000);
setInterval(checkAppRelease, 30 * 60 * 1000);

/** État du téléchargement dans la file Radarr / Sonarr (pour voir ce qui bloque). */
function trackOf(rec) {
  const state = rec.trackedDownloadState || rec.status;
  const problem = rec.trackedDownloadStatus === 'warning' || rec.trackedDownloadStatus === 'error' || state === 'importBlocked' || state === 'failedPending' || state === 'failed' || Boolean(rec.errorMessage);
  const messages = [rec.errorMessage, ...((rec.statusMessages || []).flatMap((m) => m.messages || []))].filter(Boolean);
  const progress = rec.size > 0 ? Math.round((1 - rec.sizeleft / rec.size) * 100) : null;
  return {
    state: problem ? 'warning' : state === 'importPending' || state === 'importing' ? 'importing' : 'downloading',
    progress,
    message: problem ? messages[0] || 'Intervention manuelle nécessaire dans ' + (rec.movie ? 'Radarr' : 'Sonarr') : undefined,
    release: rec.title,
  };
}

async function queueIndex() {
  const out = { movies: new Map(), series: new Map() };
  const [rq, sq] = await Promise.all([
    arrConfig('radarr') ? arr('radarr', '/queue?page=1&pageSize=200&includeMovie=true').catch(() => null) : null,
    arrConfig('sonarr') ? arr('sonarr', '/queue?page=1&pageSize=500&includeSeries=true&includeEpisode=true').catch(() => null) : null,
  ]);
  for (const r of (rq && rq.records) || []) if (r.movie) out.movies.set(r.movie.tmdbId, trackOf(r));
  for (const r of (sq && sq.records) || []) {
    if (!r.series) continue;
    const list = out.series.get(r.series.tvdbId) || [];
    list.push({ season: r.episode ? r.episode.seasonNumber : null, ...trackOf(r) });
    out.series.set(r.series.tvdbId, list);
  }
  return out;
}

function downloadOf(r, lib) {
  if (r.via === 'auto' && r.status === RequestStatus.APPROVED) return autoDownloadOf(r);
  // Groupe de secours : progression des téléchargements Lumio Secour (même forme que la file Radarr / Sonarr)
  if (r.via === 'secour' && r.status === RequestStatus.APPROVED && r.secour) {
    const cur = r.secour.items.find((i) => i.status === 'downloading' || i.status === 'searching');
    const job = cur && cur.download ? downloads.find((d) => d.id === cur.download) : null;
    const pct = job && job.size ? Math.round((job.done / job.size) * 100) : null;
    return {
      state: 'downloading',
      via: 'secour',
      progress: r.secour.total > 1 ? Math.round(((r.secour.done + (pct || 0) / 100) / r.secour.total) * 100) : pct,
      count: r.secour.total > 1 ? r.secour.total - r.secour.done : undefined,
      title: cur ? `Lumio Secour${cur.label ? ` · ${cur.label}` : ''}${cur.status === 'searching' ? ' · recherche' : ''}` : 'Lumio Secour · en file d’attente',
      // Pourquoi Lumio Secour (Wawacity) : 4K choisie, bouton « DL »… (plus de « Radarr ne répond pas » d'office)
      reason: r.secour.reason || null,
    };
  }
  if (!lib || !lib.queue || r.status !== RequestStatus.APPROVED) return undefined;
  if (r.type === 'movie') {
    const t = lib.queue.movies.get(r.tmdbId);
    if (t) return t;
  } else {
    const items = (lib.queue.series.get(Number(r.tvdbId)) || []).filter((x) => x.season == null || (r.seasons || []).includes(x.season));
    if (items.length) {
      const bad = items.find((x) => x.state === 'warning');
      if (bad) return bad;
      const avg = items.filter((x) => x.progress != null);
      return {
        state: items.some((x) => x.state === 'downloading') ? 'downloading' : 'importing',
        progress: avg.length ? Math.round(avg.reduce((n, x) => n + x.progress, 0) / avg.length) : null,
        count: items.length,
      };
    }
  }
  // Série : une partie des saisons est déjà là et le reste n'est trouvé nulle part → « Partiel » plutôt que « recherche »
  if (r.type === 'tv') {
    const asked = mediaStatus(lib, 'tv', r.tmdbId, r.tvdbId, r.seasons);
    const got = (x) => x.status === MediaStatus.AVAILABLE || x.status === MediaStatus.PARTIALLY_AVAILABLE;
    if (asked.seasons.some(got)) {
      // Compte sur toute la série (toutes ses saisons), pas seulement les saisons demandées
      const all = mediaStatus(lib, 'tv', r.tmdbId, r.tvdbId, null);
      const list = all.seasons.length >= asked.seasons.length ? all.seasons : asked.seasons;
      const have = list.filter((x) => x.status === MediaStatus.AVAILABLE).length;
      const some = list.filter((x) => x.status === MediaStatus.PARTIALLY_AVAILABLE).length;
      return { state: 'partial', available: have, partial: some, total: list.length };
    }
  }
  // Approuvée mais rien dans la file : Radarr / Sonarr cherche encore une release
  return { state: 'searching' };
}

function publicRequest(r, lib) {
  const media = lib ? mediaStatus(lib, r.type, r.tmdbId, r.tvdbId, r.type === 'tv' ? r.seasons : undefined) : null;
  return {
    ...r,
    mediaStatus: media ? media.status : MediaStatus.UNKNOWN,
    seasonStatuses: media ? media.seasons : [],
    download: downloadOf(r, lib),
  };
}

// ——— Accélérer les imports : Radarr / Sonarr ne regardent le client de téléchargement qu'une fois par minute ———
const lastRefresh = { radarr: 0, sonarr: 0 };
function refreshDownloads(kinds = ['radarr', 'sonarr'], minGap = 10_000) {
  for (const kind of kinds) {
    if (!arrConfig(kind) || Date.now() - lastRefresh[kind] < minGap) continue;
    lastRefresh[kind] = Date.now();
    arr(kind, '/command', { method: 'POST', body: JSON.stringify({ name: 'RefreshMonitoredDownloads' }) }).catch(() => {});
  }
}

// Toutes les 20 s : un téléchargement fini attend d'être importé → on lance l'import tout de suite ;
// un élément vient de quitter la file (importé) → Jellyfin rescanne sans attendre son propre passage.
const queueSeen = { radarr: null, sonarr: null }; // Map id → titre (null avant le premier passage)
let jfRefreshAt = 0;
async function fastImportTick() {
  let imported = false;
  for (const kind of ['radarr', 'sonarr']) {
    if (!arrConfig(kind)) continue;
    let q;
    try {
      q = await arr(kind, '/queue?page=1&pageSize=200');
    } catch {
      continue;
    }
    const recs = q.records || [];
    const now = new Map(recs.map((r) => [r.downloadId || r.id, r.title || 'Téléchargement']));
    const before = queueSeen[kind];
    if (before) {
      for (const [id, t] of now)
        if (!before.has(id)) notify({ title: `⬇️ Téléchargement lancé · ${label(kind)}`, message: t, tags: ['arrow_down'], click: 'lumio://activity' });
      for (const [id, t] of before)
        if (!now.has(id)) {
          imported = true;
          notify({ title: `✅ Importé · ${label(kind)}`, message: t, tags: ['white_check_mark'], click: 'lumio://activity' });
        }
    }
    queueSeen[kind] = now;
    const waiting = recs.some(
      (r) => r.trackedDownloadState === 'importPending' || r.status === 'completed' || (r.size > 0 && r.sizeleft === 0 && r.trackedDownloadState !== 'importing')
    );
    if (waiting) refreshDownloads([kind], 20_000);
  }
  if (imported && Date.now() - jfRefreshAt > 30_000) {
    jfRefreshAt = Date.now();
    // Laisse le temps au déplacement / lien du fichier de se terminer
    setTimeout(() => {
      const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
      if (token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
      loadLibrary(true).then(refreshCompleted).catch(() => {});
    }, 8000);
  }
}
setInterval(() => fastImportTick().catch(() => {}), 20_000);

/** Relance la recherche d'une demande approuvée et dit si une version est partie en téléchargement. */
async function recheckRequest(r) {
  if (autoOn() || r.via === 'auto') return autoRecheck(r);
  const kind = r.type === 'movie' ? 'radarr' : 'sonarr';
  let command;
  let match;
  if (r.type === 'movie') {
    const m = (await arr('radarr', `/movie?tmdbId=${r.tmdbId}`))[0];
    if (!m) {
      await sendToArr(r);
      return { found: false, message: 'Film renvoyé à Radarr, la recherche est lancée.' };
    }
    if (m.hasFile) return { found: true, available: true, message: 'Le film est déjà téléchargé, il arrive dans Jellyfin.' };
    command = { name: 'MoviesSearch', movieIds: [m.id] };
    match = (x) => x.movieId === m.id;
  } else {
    const ser = (await arr('sonarr', `/series?tvdbId=${r.tvdbId}`))[0];
    if (!ser) {
      await sendToArr(r);
      return { found: false, message: 'Série renvoyée à Sonarr, la recherche est lancée.' };
    }
    const seasons = (r.seasons || []).map(Number).filter((n) => n > 0);
    command = seasons.length === 1 ? { name: 'SeasonSearch', seriesId: ser.id, seasonNumber: seasons[0] } : { name: 'SeriesSearch', seriesId: ser.id };
    match = (x) => x.seriesId === ser.id && (!seasons.length || seasons.includes(x.seasonNumber ?? (x.episode && x.episode.seasonNumber)));
  }
  const cmd = await arr(kind, '/command', { method: 'POST', body: JSON.stringify(command) });
  let st = cmd;
  for (let i = 0; i < 40 && st && !['completed', 'failed', 'aborted', 'cancelled'].includes(st.status); i++) {
    await sleep(2000);
    st = await arr(kind, `/command/${cmd.id}`).catch(() => st);
  }
  if (st && st.status !== 'completed' && st.status !== 'started' && st.status !== 'queued')
    return { found: false, message: `${label(kind)} : recherche ${st.status === 'failed' ? 'en échec' : 'interrompue'}${st.message ? ` (${st.message})` : ''}` };
  const q = await arr(kind, `/queue?page=1&pageSize=200${kind === 'sonarr' ? '&includeEpisode=true' : ''}`).catch(() => ({ records: [] }));
  const hit = (q.records || []).find(match);
  if (hit) {
    loadLibrary(true).catch(() => {});
    return { found: true, message: `Trouvé : ${hit.title || 'une version'} part en téléchargement.` };
  }
  if (st && st.status !== 'completed') return { found: false, pending: true, message: `${label(kind)} cherche encore, regarde dans quelques minutes.` };
  return { found: false, message: `Toujours rien de disponible. ${label(kind)} continue de chercher tout seul régulièrement.` };
}

// ——— Plateformes (mode « production ») : Netflix, Disney+, Prime Video, Apple TV+, Max, Canal+ ———
// Dans ta bibliothèque : titres dont le studio / la chaîne (renseignés par Jellyfin depuis TMDB) correspond à la plateforme.
// Dernières sorties : créations récentes de la plateforme (TMDB : chaînes pour les séries, sociétés de production pour les films),
// marquées « sur ton serveur » ou non, pour pouvoir demander ce qu'on a raté.
const PLATFORMS = [
  { id: 'netflix', name: 'Netflix', provider: 8, color: '#E50914', networks: [213], companies: ['Netflix'], studio: /netflix/i },
  {
    id: 'disney',
    name: 'Disney+',
    provider: 337,
    color: '#113CCF',
    networks: [2739],
    companies: ['Walt Disney Pictures', 'Pixar', 'Marvel Studios', 'Lucasfilm Ltd.', 'Walt Disney Animation Studios'],
    studio: /disney|pixar|marvel studios|lucasfilm/i,
  },
  { id: 'prime', name: 'Prime Video', provider: 119, color: '#00A8E1', networks: [1024], companies: ['Amazon Studios', 'Amazon MGM Studios'], studio: /amazon|prime video/i },
  { id: 'apple', name: 'Apple TV+', provider: 350, color: '#8E8E93', networks: [2552], companies: ['Apple Studios', 'Apple Original Films'], studio: /apple tv|apple studios|apple original/i },
  { id: 'max', name: 'Max', provider: 1899, color: '#002BE7', networks: [49, 3186], companies: ['HBO Films'], studio: /\bhbo\b|^max$/i },
  { id: 'canal', name: 'Canal+', provider: 381, color: '#1A1A1A', networks: [285], companies: ['Canal+', 'StudioCanal'], studio: /canal\+|studiocanal/i },
];
let providerIcons = null; // provider_id → chemin de l'icône (TMDB, France)
async function providerIcon(id) {
  if (!id) return null;
  if (!providerIcons) {
    const map = {};
    for (const kind of ['movie', 'tv']) {
      const r = await tmdbGet(`/watch/providers/${kind}`, { watch_region: 'FR' }).catch(() => null);
      for (const x of (r && r.results) || []) if (x.logo_path && !map[x.provider_id]) map[x.provider_id] = x.logo_path;
    }
    if (!Object.keys(map).length) return null;
    providerIcons = map;
  }
  return providerIcons[id] ? `https://image.tmdb.org/t/p/w300${providerIcons[id]}` : null;
}
const platformMeta = new Map(); // id → { logo, networks (vérifiés), companies (ids), at }
async function platformInfo(pf) {
  const hit = platformMeta.get(pf.id);
  if (hit && Date.now() - hit.at < 7 * 86400e3) return hit;
  // Chaînes : identifiants TMDB vérifiés par leur nom (une chaîne inconnue est ignorée) ; logo de la première
  let logo = null;
  const networks = [];
  for (const id of pf.networks) {
    const n = await tmdbGet(`/network/${id}`).catch(() => null);
    if (!n || !n.name) continue;
    networks.push(id);
    if (!logo && n.logo_path) logo = n.logo_path;
  }
  // Sociétés de production : retrouvées par leur nom exact
  const companies = [];
  for (const name of pf.companies) {
    const r = await tmdbGet('/search/company', { query: name }).catch(() => null);
    const exact = ((r && r.results) || []).filter((c) => String(c.name).toLowerCase() === name.toLowerCase());
    for (const c of exact.slice(0, 2)) {
      companies.push(c.id);
      if (!logo && c.logo_path) logo = c.logo_path;
    }
  }
  // Icône officielle en couleur (celle de l'appli, carrée) : plus belle et toujours lisible, contrairement aux logos recolorés
  const icon = await providerIcon(pf.provider).catch(() => null);
  const v = { logo: logo ? `https://image.tmdb.org/t/p/w300${logo}` : null, icon, networks, companies, at: Date.now() };
  platformMeta.set(pf.id, v);
  return v;
}

/** Bibliothèque Jellyfin avec studios / chaînes (gardée 30 min). */
let studioLib = null;
async function jfStudioLibrary(token) {
  if (studioLib && Date.now() - studioLib.at < 30 * 60_000) return studioLib.items;
  const q = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Movie,Series', Fields: 'Studios,ProviderIds,PremiereDate,DateCreated', EnableImages: 'false', EnableUserData: 'false' });
  const r = await fetch(`${JELLYFIN_URL}/Items?${q}`, { headers: jfHeaders(token) });
  if (!r.ok) throw new HttpError(502, `Jellyfin : HTTP ${r.status}`);
  const items = ((await r.json()).Items || [])
    .map((i) => ({
      type: i.Type === 'Series' ? 'tv' : 'movie',
      tmdbId: Number(i.ProviderIds && i.ProviderIds.Tmdb) || 0,
      title: i.Name,
      year: i.ProductionYear ? String(i.ProductionYear) : undefined,
      date: i.PremiereDate || (i.ProductionYear ? `${i.ProductionYear}-01-01` : null),
      added: i.DateCreated || null,
      studios: (i.Studios || []).map((x) => x.Name).filter(Boolean),
    }))
    .filter((i) => i.tmdbId);
  studioLib = { at: Date.now(), items };
  return items;
}

/** Affiches TMDB (en cache), quelques-unes à la fois. */
async function withPosters(list) {
  const out = [...list];
  let i = 0;
  const worker = async () => {
    while (i < out.length) {
      const k = i++;
      const x = out[k];
      if (x.poster) continue;
      const art = await tmdbArt(x.type, x.tmdbId).catch(() => null);
      out[k] = { ...x, poster: art && art.p ? `https://image.tmdb.org/t/p/w342${art.p}` : null };
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

const platformCache = new Map(); // `${id}:${sort}` → { at, value }
async function platformPage(pf, token, sort) {
  const key = `${pf.id}:${sort}`;
  const hit = platformCache.get(key);
  if (hit && Date.now() - hit.at < 15 * 60_000) return hit.value;
  const info = await platformInfo(pf);
  const all = await jfStudioLibrary(token);
  const onServer = new Set(all.map((x) => `${x.type}:${x.tmdbId}`));
  const byDate = (a, b) => (Date.parse(b.date || 0) || 0) - (Date.parse(a.date || 0) || 0);
  const order = (list) => (sort === 'asc' ? [...list].sort(byDate).reverse() : [...list].sort(byDate));

  // Sur ton serveur
  const library = order(all.filter((x) => x.studios.some((n) => pf.studio.test(n)))).map(({ studios, added, ...x }) => ({ ...x, available: true }));

  // Dernières sorties de la plateforme (films et séries déjà sortis)
  const today = new Date().toISOString().slice(0, 10);
  const latest = [];
  if (info.companies.length) {
    for (const page of [1, 2]) {
      const d = await tmdbGet('/discover/movie', {
        with_companies: info.companies.join('|'),
        sort_by: 'primary_release_date.desc',
        'primary_release_date.lte': today,
        'vote_count.gte': '10',
        include_adult: 'false',
        page: String(page),
      }).catch(() => null);
      for (const m of (d && d.results) || [])
        latest.push({ type: 'movie', tmdbId: m.id, title: m.title, year: (m.release_date || '').slice(0, 4) || undefined, date: m.release_date || null, poster: m.poster_path ? `https://image.tmdb.org/t/p/w342${m.poster_path}` : null });
    }
  }
  if (info.networks.length) {
    for (const page of [1, 2]) {
      const d = await tmdbGet('/discover/tv', {
        with_networks: info.networks.join('|'),
        sort_by: 'first_air_date.desc',
        'first_air_date.lte': today,
        'vote_count.gte': '5',
        include_adult: 'false',
        page: String(page),
      }).catch(() => null);
      for (const t of (d && d.results) || [])
        latest.push({ type: 'tv', tmdbId: t.id, title: t.name, year: (t.first_air_date || '').slice(0, 4) || undefined, date: t.first_air_date || null, poster: t.poster_path ? `https://image.tmdb.org/t/p/w342${t.poster_path}` : null });
    }
  }
  const seen = new Set();
  const latestOut = order(latest.filter((x) => !seen.has(`${x.type}:${x.tmdbId}`) && seen.add(`${x.type}:${x.tmdbId}`)))
    .slice(0, 60)
    .map((x) => ({ ...x, available: onServer.has(`${x.type}:${x.tmdbId}`) }));

  const libraryOut = await withPosters(library);
  // Tout mélangé (sur ton serveur ou à demander), par date de sortie : surtout les dernières sorties
  const mixed = new Map();
  for (const x of [...latestOut, ...libraryOut]) if (!mixed.has(`${x.type}:${x.tmdbId}`)) mixed.set(`${x.type}:${x.tmdbId}`, x);
  const items = order([...mixed.values()]).slice(0, 120);
  const value = { id: pf.id, name: pf.name, logo: info.logo, icon: info.icon || null, color: pf.color, items, library: libraryOut, latest: latestOut };
  platformCache.set(key, { at: Date.now(), value });
  return value;
}

// ——— Propositions : dernières sorties des plateformes absentes du serveur, pour ne rien rater ———
// Par personne : titres écartés (« Pas intéressé ») et date de la dernière visite (pastille « nouveautés »).
const PROPOSALS_FILE = path.join(DATA_DIR, 'proposals.json');
const proposalsState = readJson(PROPOSALS_FILE, {}); // userId → { dismissed: { 'movie:123': iso }, seenAt: iso }
const saveProposals = () => writeJson(PROPOSALS_FILE, proposalsState);
const PROPOSALS_DAYS = 60;

async function proposalsFor(user) {
  const me = proposalsState[user.id] || {};
  const dismissed = me.dismissed || {};
  const lib = await loadLibrary().catch(() => null);
  const asked = new Set(
    requests
      .filter((x) => x.status === RequestStatus.PENDING || x.status === RequestStatus.APPROVED)
      .map((x) => `${x.type}:${x.tmdbId}`)
  );
  const since = Date.now() - PROPOSALS_DAYS * 86400_000;
  const seenAt = Date.parse(me.seenAt || 0) || 0;
  const out = new Map();
  const pages = await Promise.all(PLATFORMS.map((pf) => platformPage(pf, user.token, 'desc').catch(() => null)));
  for (const [i, pf] of PLATFORMS.entries()) {
    const page = pages[i];
    for (const x of (page && page.latest) || []) {
      const key = `${x.type}:${x.tmdbId}`;
      if (x.available || dismissed[key] || asked.has(key)) continue;
      if (!x.date || Date.parse(x.date) < since) continue;
      // Déjà suivi dans Radarr / Sonarr (en téléchargement ou partiellement là) → pas une proposition
      if (lib && mediaStatus(lib, x.type, x.tmdbId, null, null).status !== MediaStatus.UNKNOWN) continue;
      const prev = out.get(key);
      if (prev) { if (!prev.platforms.includes(pf.name)) prev.platforms.push(pf.name); continue; }
      out.set(key, { ...x, platform: pf.id, platforms: [pf.name], color: pf.color });
    }
  }
  const items = [...out.values()].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)).slice(0, 150);
  // « Nouveau » : sorti depuis la dernière visite de l'onglet
  for (const x of items) x.isNew = seenAt > 0 && (Date.parse(x.date) || 0) > seenAt - 86400_000;
  return { items, newCount: seenAt ? items.filter((x) => x.isNew).length : 0, days: PROPOSALS_DAYS };
}

// ——— Collections : regroupe les films de Jellyfin par saga TMDB (« belongs_to_collection »), au moins 2 films ———
const COLLECTIONS_FILE = path.join(DATA_DIR, 'collections.json');
const collCache = readJson(COLLECTIONS_FILE, { movies: {}, sets: {} }); // movies: tmdbId → { c: id|null, at }, sets: id → infos
let collectionsList = null;
let collectionsAt = 0;
let collectionsBuilding = false;
const tmdbKey = () => process.env.TMDB_KEY || config.tmdbKey || null;
async function tmdbGet(p2, params = {}) {
  const key = tmdbKey();
  if (!key) throw new Error('Clé TMDB manquante');
  const v4 = key.length > 40;
  const qs = new URLSearchParams({ language: 'fr-FR', ...params });
  if (!v4) qs.set('api_key', key);
  const r = await fetch(`https://api.themoviedb.org/3${p2}?${qs}`, { headers: v4 ? { Authorization: `Bearer ${key}` } : {} });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`TMDB HTTP ${r.status}`);
  return r.json();
}
// Genre d'un titre pour les filtres « Séries anime » / « Dessins animés » : animation japonaise ou pour adultes → anime,
// animation enfants / famille → cartoon, sinon null. Gardé en mémoire 30 jours.
const kindCache = new Map(); // "tv:1429" → { v, at }
async function mediaKind(type, id) {
  const k = `${type}:${id}`;
  const c = kindCache.get(k);
  if (c && Date.now() - c.at < 30 * 86400e3) return c.v;
  const d = await tmdbGet(`/${type === 'tv' ? 'tv' : 'movie'}/${id}`).catch(() => null);
  if (!d) return null;
  const ids = (d.genres || []).map((g) => g.id);
  const anim = ids.includes(16);
  const jp = d.original_language === 'ja' || (d.origin_country || []).includes('JP');
  // Dessins animés = animation pour enfants / famille ; le reste (japonais, ou adulte comme Arcane) → anime
  const kids = ids.includes(10751) || ids.includes(10762);
  const v = anim ? (jp || !kids ? 'anime' : 'cartoon') : null;
  kindCache.set(k, { v, at: Date.now() });
  return v;
}
// Affiches / fonds TMDB (affiche en français si possible) : gardés en mémoire 7 jours, une seule requête TMDB à la fois par titre
const posterCache = new Map(); // "movie:603" → { p: '/affiche.jpg' | null, b: '/fond.jpg' | null, at }
const posterPending = new Map();
async function tmdbArt(type, id) {
  const k = `${type}:${id}`;
  const hit = posterCache.get(k);
  if (hit && Date.now() - hit.at < 7 * 86400e3) return hit;
  if (posterPending.has(k)) return posterPending.get(k);
  const job = (async () => {
    const d = await tmdbGet(`/${type}/${id}`, { append_to_response: 'images', include_image_language: 'fr,null,en' });
    const imgs = (d && d.images) || {};
    const fr = (imgs.posters || []).find((x) => x.iso_639_1 === 'fr');
    const clean = (imgs.backdrops || []).find((x) => !x.iso_639_1);
    const v = { p: (fr && fr.file_path) || (d && d.poster_path) || null, b: (clean && clean.file_path) || (d && d.backdrop_path) || null, at: Date.now() };
    if (posterCache.size > 20000) posterCache.clear();
    posterCache.set(k, v);
    return v;
  })().finally(() => posterPending.delete(k));
  posterPending.set(k, job);
  return job;
}
const tmdbPosterPath = async (type, id) => (await tmdbArt(type, id)).p;
// Titre sans identifiant TMDB (métadonnées en cours de remplacement dans Jellyfin) : recherche par nom + année
const findCache = new Map();
async function tmdbFindId(type, q, year) {
  const k = `${type}:${q.toLowerCase()}:${year || ''}`;
  if (findCache.has(k)) return findCache.get(k);
  const params = { query: q, include_adult: 'false' };
  if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = year;
  let d = await tmdbGet(`/search/${type}`, params);
  if (year && !(d && d.results && d.results.length)) d = await tmdbGet(`/search/${type}`, { query: q, include_adult: 'false' });
  const id = (d && d.results && d.results[0] && d.results[0].id) || null;
  if (findCache.size > 5000) findCache.clear();
  findCache.set(k, id);
  return id;
}

// Notes : complète l'identifiant IMDb des titres notés (pour les pastilles de Lumio TV), en arrière-plan
let ratingImdbFilling = false;
async function fillRatingImdb() {
  if (ratingImdbFilling || !tmdbKey()) return;
  const todo = Object.values(ratings).filter((e) => !e.imdb && !e.imdbChecked).slice(0, 25);
  if (!todo.length) return;
  ratingImdbFilling = true;
  try {
    for (const e of todo) {
      const ext = await tmdbGet(`/${e.type === 'tv' ? 'tv' : 'movie'}/${e.tmdbId}/external_ids`).catch(() => null);
      if (ext && ext.imdb_id) e.imdb = ext.imdb_id;
      else e.imdbChecked = true;
    }
    saveRatings();
  } finally {
    ratingImdbFilling = false;
  }
}

async function buildCollections() {
  if (collectionsBuilding || (collectionsList && Date.now() - collectionsAt < 6 * 3600_000)) return;
  const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
  if (!token || !tmdbKey()) return;
  collectionsBuilding = true;
  try {
    const qs = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Movie', Fields: 'ProviderIds,ProductionYear', EnableImages: 'false', EnableUserData: 'false' });
    const r = await fetch(`${JELLYFIN_URL}/Items?${qs}`, { headers: jfHeaders(token) });
    if (!r.ok) throw new Error(`Jellyfin HTTP ${r.status}`);
    const movies = ((await r.json()).Items || []).filter((m) => m.ProviderIds && m.ProviderIds.Tmdb);
    // Saga de chaque film (en cache ; on revérifie les films « sans saga » tous les 30 jours)
    const todo = movies.filter((m) => {
      const c = collCache.movies[m.ProviderIds.Tmdb];
      return !c || (c.c == null && Date.now() - c.at > 30 * 86400_000);
    });
    for (let i = 0; i < todo.length; i += 8) {
      await Promise.all(
        todo.slice(i, i + 8).map(async (m) => {
          const d = await tmdbGet(`/movie/${m.ProviderIds.Tmdb}`).catch(() => undefined);
          if (d === undefined) return;
          const b = d && d.belongs_to_collection;
          collCache.movies[m.ProviderIds.Tmdb] = { c: b ? b.id : null, at: Date.now() };
        })
      );
      if (i % 80 === 0) writeJson(COLLECTIONS_FILE, collCache);
    }
    const groups = new Map();
    for (const m of movies) {
      const c = (collCache.movies[m.ProviderIds.Tmdb] || {}).c;
      if (!c) continue;
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(m);
    }
    const out = [];
    for (const [id, list] of groups) {
      if (list.length < 2) continue;
      let set = collCache.sets[id];
      if (!set || Date.now() - set.at > 14 * 86400_000) {
        const d = await tmdbGet(`/collection/${id}`).catch(() => null);
        if (d) {
          set = {
            name: String(d.name || '').replace(/\s*[-–]\s*(Saga|Collection)$/i, '').replace(/^(Saga|Collection)\s+/i, '') || d.name,
            overview: d.overview || '',
            poster: d.poster_path ? `https://image.tmdb.org/t/p/w500${d.poster_path}` : null,
            backdrop: d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : null,
            total: (d.parts || []).length,
            at: Date.now(),
          };
          collCache.sets[id] = set;
        }
      }
      if (!set) continue;
      out.push({
        id,
        name: set.name,
        overview: set.overview,
        poster: set.poster,
        backdrop: set.backdrop,
        total: set.total,
        items: list
          .map((m) => ({ jfId: m.Id, tmdbId: Number(m.ProviderIds.Tmdb), title: m.Name, year: m.ProductionYear || null }))
          .sort((a, b) => (a.year || 0) - (b.year || 0)),
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    collectionsList = out;
    collectionsAt = Date.now();
    writeJson(COLLECTIONS_FILE, collCache);
  } finally {
    collectionsBuilding = false;
  }
}
setTimeout(() => buildCollections().catch(() => {}), 60_000);

// ——— File de téléchargement ———
async function queue() {
  if (autoOn()) return autoQueue();
  const out = [];
  const errors = [];
  await Promise.all(
    ['radarr', 'sonarr'].map(async (kind) => {
      if (!arrConfig(kind)) return;
      try {
        const q = await arr(
          kind,
          kind === 'radarr' ? '/queue?page=1&pageSize=100&includeMovie=true' : '/queue?page=1&pageSize=100&includeSeries=true&includeEpisode=true'
        );
        for (const r of q.records || []) {
          out.push({
            id: r.id,
            source: kind,
            title: r.title,
            status: r.status,
            trackedDownloadState: r.trackedDownloadState,
            trackedDownloadStatus: r.trackedDownloadStatus,
            size: r.size,
            sizeleft: r.sizeleft,
            timeleft: r.timeleft,
            errorMessage: r.errorMessage,
            movie: r.movie ? { title: r.movie.title, tmdbId: r.movie.tmdbId, year: r.movie.year } : undefined,
            series: r.series ? { title: r.series.title, tvdbId: r.series.tvdbId, tmdbId: r.series.tmdbId } : undefined,
            episode: r.episode ? { seasonNumber: r.episode.seasonNumber, episodeNumber: r.episode.episodeNumber, title: r.episode.title } : undefined,
          });
        }
      } catch (e) {
        errors.push(String(e.message || e));
      }
    })
  );
  return { records: out, errors };
}

// ——— État des services ———
async function probe(url, headers) {
  const start = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const ms = Date.now() - start;
    if (!res.ok) return { ok: false, ms, error: res.status === 401 ? 'clé API refusée' : `HTTP ${res.status}` };
    return { ok: true, ms, body: await res.json().catch(() => null) };
  } catch (e) {
    return { ok: false, ms: Date.now() - start, error: e && e.name === 'AbortError' ? 'délai dépassé' : 'injoignable' };
  } finally {
    clearTimeout(t);
  }
}

async function status() {
  const out = { lumio: { ok: true, version: VERSION, pending: requests.filter((r) => r.status === RequestStatus.PENDING).length } };
  const jf = await probe(`${JELLYFIN_URL}/System/Info/Public`);
  out.jellyfin = { ok: jf.ok, ms: jf.ms, error: jf.error, version: jf.body && jf.body.Version, name: jf.body && jf.body.ServerName };
  // Lumio Auto avec qBittorrent : qBittorrent et le VPN (port ouvert) sont surveillés
  const qc = (config.auto && config.auto.qbit) || {};
  if (config.auto && (config.auto.enabled || config.auto.arrRemoved) && qc.url) {
    const t0 = Date.now();
    try {
      const ver = await (await qbitFetch('/api/v2/app/version')).text();
      out.qbit = { ok: true, configured: true, ms: Date.now() - t0, version: ver.replace(/^v/, '') };
    } catch (e) {
      out.qbit = { ok: false, configured: true, ms: Date.now() - t0, error: e.message };
    }
    out.vpn = vpnPort.port
      ? { ok: true, configured: true, ms: 0, version: `port ${vpnPort.port}` }
      : { ok: false, configured: true, ms: 0, error: vpnPort.error || 'aucun port ouvert' };
  }
  await Promise.all(
    ['radarr', 'sonarr'].map(async (kind) => {
      if (arrOff()) return;
      const c = arrConfig(kind);
      if (!c) return (out[kind] = { ok: false, configured: false, error: 'non configuré' });
      const st = await probe(`${c.url}/api/v3/system/status`, { 'X-Api-Key': c.apiKey });
      const entry = { ok: st.ok, configured: true, ms: st.ms, error: st.error, version: st.body && st.body.version };
      if (st.ok) {
        try {
          entry.disks = (await folders(kind)).folders;
          const q = await arr(kind, '/queue?page=1&pageSize=1');
          entry.queue = q.totalRecords || 0;
        } catch {}
      }
      out[kind] = entry;
    })
  );
  return out;
}


// ——— Supervision façon UptimeRobot : historique des services (24 h) et état de la machine en direct ———
const UPTIME_FILE = path.join(DATA_DIR, 'uptime.json');
let uptime = readJson(UPTIME_FILE, {});
const UPTIME_KEEP = 7 * 24 * 12; // 7 jours, un point toutes les 5 min

async function recordUptime() {
  try {
    const st = await status();
    const t = Date.now();
    // Radarr / Sonarr retirés : on oublie leur historique
    if (arrOff() && (uptime.radarr || uptime.sonarr)) {
      delete uptime.radarr;
      delete uptime.sonarr;
    }
    for (const key of ['lumio', 'jellyfin', 'radarr', 'sonarr', 'qbit', 'vpn']) {
      const e = st[key];
      if (!e || e.configured === false) continue;
      const list = (uptime[key] = uptime[key] || []);
      list.push({ t, ok: Boolean(e.ok), ms: e.ms || 0 });
      if (list.length > UPTIME_KEEP) list.splice(0, list.length - UPTIME_KEEP);
    }
    writeJson(UPTIME_FILE, uptime);
  } catch {}
}
setTimeout(recordUptime, 20_000);
setInterval(recordUptime, 5 * 60_000);

// Processeur, mémoire, température (lus dans /proc et /sys de la machine)
let cpuPrev = null;
const sysHistory = [];
function readCpu() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = line[3] + (line[4] || 0);
    const total = line.reduce((a, b) => a + b, 0);
    let pct = null;
    if (cpuPrev) pct = Math.max(0, Math.min(100, Math.round((1 - (idle - cpuPrev.idle) / (total - cpuPrev.total || 1)) * 100)));
    cpuPrev = { idle, total };
    return pct;
  } catch {
    return null;
  }
}
function readTemp() {
  let best = null;
  try {
    const base = '/sys/class/thermal';
    for (const z of fs.readdirSync(base).filter((d) => d.startsWith('thermal_zone'))) {
      try {
        const type = fs.readFileSync(`${base}/${z}/type`, 'utf8').trim();
        const v = Number(fs.readFileSync(`${base}/${z}/temp`, 'utf8').trim()) / 1000;
        if (!(v > 0 && v < 130)) continue;
        // Priorité au processeur (x86_pkg_temp, coretemp…)
        if (/x86_pkg|cpu|core|soc/i.test(type)) return Math.round(v);
        best = Math.max(best || 0, Math.round(v));
      } catch {}
    }
  } catch {}
  try {
    const hw = '/sys/class/hwmon';
    for (const h of fs.readdirSync(hw)) {
      const name = fs.readFileSync(`${hw}/${h}/name`, 'utf8').trim();
      if (!/coretemp|k10temp|cpu/i.test(name)) continue;
      const v = Number(fs.readFileSync(`${hw}/${h}/temp1_input`, 'utf8').trim()) / 1000;
      if (v > 0) return Math.round(v);
    }
  } catch {}
  return best;
}
function readMem() {
  try {
    const m = Object.fromEntries(
      fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map((l) => {
        const [k, v] = l.split(':');
        return [k, Number(String(v).trim().split(' ')[0]) * 1024];
      })
    );
    return { total: m.MemTotal, used: m.MemTotal - (m.MemAvailable ?? m.MemFree) };
  } catch {
    return null;
  }
}
// Débit internet : octets reçus / envoyés par seconde sur les cartes réseau de la machine
// (pour voir celles de l'hôte et pas seulement du conteneur, monter « /proc:/host/proc:ro »)
const NET_DEV = ['/host/proc/1/net/dev', '/proc/net/dev'].find((f) => {
  try {
    fs.accessSync(f);
    return true;
  } catch {
    return false;
  }
});
let netPrev = null;
function readNet() {
  try {
    let rx = 0;
    let tx = 0;
    for (const line of fs.readFileSync(NET_DEV, 'utf8').split('\n').slice(2)) {
      const [name, rest] = line.split(':');
      if (!rest) continue;
      const n = name.trim();
      if (/^(lo|docker|veth|br-|virbr|tun|wg)/.test(n)) continue;
      const f = rest.trim().split(/\s+/).map(Number);
      rx += f[0];
      tx += f[8];
    }
    const t = Date.now();
    const out = netPrev ? { rx: Math.max(0, Math.round(((rx - netPrev.rx) * 1000) / (t - netPrev.t))), tx: Math.max(0, Math.round(((tx - netPrev.tx) * 1000) / (t - netPrev.t))) } : null;
    netPrev = { rx, tx, t };
    return out;
  } catch {
    return null;
  }
}
function sampleSystem() {
  const cpu = readCpu();
  if (cpu == null) return;
  const net = readNet();
  const s = { t: Date.now(), cpu, temp: readTemp(), rx: net ? net.rx : null, tx: net ? net.tx : null };
  sysHistory.push(s);
  if (sysHistory.length > 90) sysHistory.shift();
}
readCpu();
setInterval(sampleSystem, 2000);

let publicStatusCache = null;
let watchStatsCache = null;

const UPTIME_NAMES = { lumio: 'Serveur Lumio', jellyfin: 'Jellyfin', radarr: 'Radarr', sonarr: 'Sonarr', qbit: 'qBittorrent', vpn: 'VPN (ProtonVPN)' };
/** 24 barres d'une heure (1 = tout allait bien, 0,5 = coupure, 0 = hors ligne, -1 = pas de mesure) et % de disponibilité. */
function uptimeSummary(k) {
  const since = Date.now() - 24 * 3600_000;
  const hist = (uptime[k] || []).filter((x) => x.t >= since);
  const bars = [];
  for (let h = 23; h >= 0; h--) {
    const from = Date.now() - (h + 1) * 3600_000;
    const pts = hist.filter((x) => x.t >= from && x.t < from + 3600_000);
    bars.push(pts.length ? (pts.every((x) => x.ok) ? 1 : pts.some((x) => x.ok) ? 0.5 : 0) : -1);
  }
  const pct = hist.length ? Math.round((hist.filter((x) => x.ok).length / hist.length) * 1000) / 10 : null;
  return { uptime: pct, bars };
}

function publicIdea(i, user) {
  const { votes, ...rest } = i;
  return { ...rest, votes: votes.length, voted: votes.includes(user.id), mine: i.createdBy.id === user.id };
}

// ——— Chat ———
const LUMIO_BOT = { id: 'lumio', name: 'Lumio', admin: true };
// Anciennes annonces automatiques (demandes, validations…) : masquées, le chat sert juste à discuter
const AUTO_KINDS = new Set(['request', 'approved', 'declined', 'available', 'grab']);
const chatMessages = () => messages.filter((m) => !AUTO_KINDS.has(m.kind));

function cleanMedia(m) {
  if (!m || typeof m !== 'object') return undefined;
  const type = m.type === 'tv' ? 'tv' : 'movie';
  const tmdbId = Number(m.tmdbId);
  if (!tmdbId) return undefined;
  return {
    type,
    tmdbId,
    title: String(m.title || '').slice(0, 200),
    year: m.year ? String(m.year).slice(0, 4) : undefined,
    poster: typeof m.poster === 'string' && /^https:\/\//.test(m.poster) ? m.poster.slice(0, 500) : undefined,
  };
}
const mediaOf = (r) => cleanMedia({ type: r.type, tmdbId: r.tmdbId, title: r.title, year: r.year, poster: r.poster });

function postMessage(user, text, media, kind) {
  const msg = {
    id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    userId: user.id,
    userName: user.name,
    admin: user.admin,
    text,
    media,
    kind,
    createdAt: new Date().toISOString(),
  };
  messages.push(msg);
  if (messages.length > MAX_MESSAGES) messages = messages.slice(-MAX_MESSAGES);
  saveMessages();
  if (!kind && user.id !== 'lumio')
    notifyFamily({
      title: `💬 ${user.name}`,
      message: text ? String(text).slice(0, 300) : media ? `Propose « ${media.title} »` : 'Nouveau message',
      tags: ['speech_balloon'],
      image: media && media.poster,
      click: 'lumio://chat',
    });
  return msg;
}

// ——— HTTP ———
function send(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Jellyfin-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      data += c;
      // Sécurité : au-delà de la limite, on arrête de lire (sinon un envoi géant remplit la mémoire)
      if (data.length > limit) {
        over = true;
        data = '';
        reject(new HttpError(413, 'trop volumineux'));
        req.pause();
      }
    });
    req.on('end', () => {
      if (over) return;
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new HttpError(400, 'JSON invalide'));
      }
    });
  });
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined && o[k] !== '').map((k) => [k, o[k]]));

// ——— Disques et téléchargements AllDebrid (admin) ———
// Disques visibles par le serveur : LUMIO_DISKS="Films:/media/jellyfin1,Séries:/media/jellyfin2"
// (les dossiers doivent être montés dans le conteneur, voir README).
function disks() {
  const raw = process.env.LUMIO_DISKS || process.env.ROOT_DIRS || '';
  return raw
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.indexOf(':');
      const name = i > 0 ? x.slice(0, i) : path.basename(x);
      const dir = path.resolve(i > 0 ? x.slice(i + 1) : x);
      return { name, dir };
    })
    .filter((d) => fs.existsSync(d.dir));
}

/** Chemin absolu sûr à l'intérieur d'un disque (refuse « .. » et les liens qui sortent du disque). */
// ——— Jaquettes des dossiers de films et séries (Disques → recherche et dossiers) ———
// Ordre : image dans le dossier (poster.jpg…), identifiant TMDB (nom du dossier ou .nfo), sinon recherche TMDB « Titre (Année) ».
const POSTER_VIDEO = /\.(mkv|mp4|avi|mov|m4v|ts|webm)$/i;
const filePosterCache = new Map(); // "disque:chemin" → { url, at }
function parseMediaName(name) {
  let n = name.replace(POSTER_VIDEO, '');
  const id = n.match(/[{[]\s*tmdb(?:id)?[-= ]\s*(\d+)\s*[}\]]/i);
  n = n.replace(/[{[][^}\]]*[}\]]/g, ' ');
  const y = n.match(/(?:^|[\s.(_-])((?:19|20)\d{2})(?=$|[\s.)_-])/);
  let title = y ? n.slice(0, y.index) : n;
  title = title.replace(/[._]+/g, ' ').replace(/\s*[(-]\s*$/, '').replace(/\s+/g, ' ').trim();
  // Sans année : on coupe aux mots techniques (1080p, MULTI, x265…)
  if (!y) title = title.split(/\s(?:2160p|1080p|720p|4k|multi|vff|vfq|french|truefrench|x26[45]|h26[45]|hevc|web|bluray|hdlight|s\d{2})\b/i)[0].trim();
  return { title, year: y ? Number(y[1]) : null, tmdbId: id ? Number(id[1]) : null };
}
async function filePoster(rootName, rel, isDir) {
  const k = `${rootName}:${rel}`;
  const hit = filePosterCache.get(k);
  if (hit && Date.now() - hit.at < 7 * 86400e3) return hit.url;
  const { full } = safePath(rootName, rel);
  const name = path.basename(full);
  // Dossier Livres : la couverture du livre (ou du premier tome du dossier), jamais une affiche de film
  try {
    const bd = booksDir();
    const books = bd && safePath(bd.root, bd.folder).full;
    if (books && (full === books || full.startsWith(books + path.sep))) {
      let target = null;
      if (!isDir) target = BOOK_EXT[path.extname(name).toLowerCase()] && BOOK_EXT[path.extname(name).toLowerCase()] !== 'audio' ? full : null;
      else target = (await walkFiles(full)).filter((f) => { const t = BOOK_EXT[path.extname(f).toLowerCase()]; return t && t !== 'audio'; }).sort(natural)[0] || null;
      const url = target ? `/api/books/f/${bookSign(rootName, path.relative(safePath(rootName, '').full, target))}/cover` : null;
      filePosterCache.set(k, { at: Date.now(), url });
      return url;
    }
  } catch {}
  if (!isDir && (!POSTER_VIDEO.test(name) || /S\d{1,2}E\d{1,3}/i.test(name))) return null; // épisodes : pas de jaquette
  let url = null;
  let kind = 'movie';
  let tmdbId = null;
  if (isDir) {
    let entries = [];
    try {
      entries = await fs.promises.readdir(full, { withFileTypes: true });
    } catch {}
    // 1. Image rangée dans le dossier (Jellyfin, Radarr, Sonarr…)
    const img = entries.find((e) => e.isFile() && /^(poster|folder|cover)\.(jpe?g|png|webp)$/i.test(e.name));
    if (img) url = `/api/books/f/${bookSign(rootName, path.join(rel, img.name))}/file`;
    // Série : sous-dossiers « Saison » / « Season » ou épisodes SxxExx
    if (entries.some((e) => (e.isDirectory() && /^(season|saison|specials)\b/i.test(e.name)) || /S\d{1,2}E\d{1,3}/i.test(e.name))) kind = 'tv';
    // 2. Identifiant TMDB dans un .nfo
    const nfo = entries.find((e) => e.isFile() && /\.nfo$/i.test(e.name));
    if (!url && nfo) {
      try {
        const txt = (await fs.promises.readFile(path.join(full, nfo.name), 'utf8')).slice(0, 20000);
        const m = txt.match(/<tmdbid>(\d+)<\/tmdbid>/i) || txt.match(/<uniqueid[^>]*type="tmdb"[^>]*>(\d+)</i);
        if (m) tmdbId = Number(m[1]);
        if (/<tvshow\b/i.test(txt)) kind = 'tv';
      } catch {}
    }
  }
  if (!url) {
    const pm = parseMediaName(name);
    tmdbId = tmdbId || pm.tmdbId;
    try {
      let posterPath = null;
      if (tmdbId) posterPath = (await tmdbGet(`/${kind}/${tmdbId}`))?.poster_path || null;
      if (!posterPath && pm.title.length >= 2) {
        const tries = kind === 'tv' ? ['tv', 'movie'] : ['movie', 'tv'];
        for (const t of tries) {
          const params = { query: pm.title };
          if (pm.year) params[t === 'tv' ? 'first_air_date_year' : 'year'] = String(pm.year);
          const r = await tmdbGet(`/search/${t}`, params);
          posterPath = (r?.results || []).find((x) => x.poster_path)?.poster_path || null;
          if (posterPath) break;
        }
      }
      if (posterPath) url = `https://image.tmdb.org/t/p/w185${posterPath}`;
    } catch {}
  }
  filePosterCache.set(k, { url, at: Date.now() });
  return url;
}

function safePath(rootName, rel) {
  const d = disks().find((x) => x.name === rootName);
  if (!d) throw new HttpError(404, 'disque inconnu');
  const full = path.resolve(d.dir, '.' + path.sep + String(rel || '').replace(/^\/+/, ''));
  if (full !== d.dir && !full.startsWith(d.dir + path.sep)) throw new HttpError(400, 'chemin interdit');
  return { root: d, full };
}

async function diskInfo(d) {
  try {
    const st = await fs.promises.statfs(d.dir);
    return { name: d.name, free: st.bavail * st.bsize, total: st.blocks * st.bsize };
  } catch {
    return { name: d.name, free: null, total: null };
  }
}

async function listDir(rootName, rel) {
  const { full } = safePath(rootName, rel);
  const entries = await fs.promises.readdir(full, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    let size = 0;
    let mtime = null;
    try {
      const st = await fs.promises.stat(path.join(full, e.name));
      size = st.size;
      mtime = st.mtime.toISOString();
    } catch {}
    out.push({ name: e.name, dir: e.isDirectory(), size, mtime });
  }
  out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'fr') : a.dir ? -1 : 1));
  return out;
}

// AllDebrid : la clé reste sur le serveur (jamais renvoyée à l'appli)
const AD_API = 'https://api.alldebrid.com';
async function ad(pathname, params = {}) {
  const key = process.env.ALLDEBRID_KEY || config.alldebridKey;
  if (!key) throw new HttpError(400, 'Clé AllDebrid non configurée');
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach((x) => body.append(`${k}[]`, String(x)));
    else if (v !== undefined && v !== null) body.append(k, String(v));
  }
  const r = await fetch(`${AD_API}${pathname}`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body });
  const j = await r.json().catch(() => null);
  if (!j || j.status !== 'success') throw new HttpError(502, `AllDebrid : ${(j && j.error && (j.error.message || j.error.code)) || `HTTP ${r.status}`}`);
  return j.data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lien hébergeur / AllDebrid → lien direct (attend les liens « différés »). */
/** Hébergeur d'un lien (1fichier, Uptobox, Rapidgator…), pour les messages d'erreur. */
const linkHost = (link) => {
  try {
    return new URL(link).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const frDebridError = (m) =>
  String(m || '')
    .replace(/This link is not available on the file hoster website/i, 'fichier supprimé ou indisponible chez l’hébergeur')
    .replace(/This host is not supported|Host unsupported|unsupported host/i, 'hébergeur non pris en charge')
    .replace(/Link is dead|link_dead|dead link/i, 'lien mort');

/** AllDebrid : lien hébergeur → lien direct (attend les liens « différés »). */
async function adUnlock(link, job) {
  const d = await ad('/v4/link/unlock', { link });
  if (d.link) return { url: d.link, name: d.filename, size: d.filesize };
  if (d.delayed) {
    for (let i = 0; i < 120 && !job.cancelled; i++) {
      await sleep(5000);
      const s = await ad('/v4/link/delayed', { id: d.delayed });
      if (s.status === 2 && s.link) return { url: s.link, name: d.filename, size: d.filesize };
      if (s.status === 3) throw new Error('AllDebrid : génération du lien impossible');
    }
  }
  throw new Error('AllDebrid : lien indisponible');
}

/** TorBox (téléchargements web) : lien hébergeur → TorBox récupère le fichier → lien direct. */
async function tbUnlock(link, job) {
  const c = await tb('/webdl/createwebdownload', { method: 'POST', form: { link } });
  const id = c && (c.webdownload_id ?? c.id);
  if (!id) throw new Error('TorBox : lien refusé');
  // TorBox télécharge le fichier chez l'hébergeur avant de le servir (souvent quelques secondes, jusqu'à 15 min)
  for (let i = 0; i < 180 && !job.cancelled; i++) {
    const l = await tb('/webdl/mylist', { query: { id, bypass_cache: 'true' } });
    const w = Array.isArray(l) ? l.find((x) => String(x.id) === String(id)) : l;
    if (w && w.download_finished && Array.isArray(w.files) && w.files.length) {
      const f = w.files[0];
      const url = await tb('/webdl/requestdl', { query: { token: torboxKey(), web_id: id, file_id: f.id } });
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('TorBox : pas de lien de téléchargement');
      return { url, name: f.name || f.short_name || w.name, size: Number(f.size || w.size) || 0 };
    }
    if (w && /error|fail|dead|stalled/i.test(String(w.download_state || ''))) throw new Error(`TorBox : ${w.download_state}`);
    if (job.status === 'debrid' || job.status === 'downloading') job.note = 'TorBox récupère le fichier chez l’hébergeur…';
    await sleep(5000);
  }
  throw new Error('TorBox : délai dépassé');
}

/**
 * Lien hébergeur (Wawacity…) → lien direct : AllDebrid d'abord, puis TorBox si AllDebrid refuse
 * (fichier supprimé chez lui, hébergeur non pris en charge…). L'erreur dit quel hébergeur ne passe pas.
 */
async function unlockLink(link, job) {
  const host = linkHost(link);
  const errs = [];
  const tries = [];
  if (process.env.ALLDEBRID_KEY || config.alldebridKey) tries.push(['AllDebrid', adUnlock]);
  if (torboxKey()) tries.push(['TorBox', tbUnlock]);
  for (const [name, f] of tries) {
    if (job.cancelled) break;
    try {
      const r = await f(link, job);
      if (errs.length) console.log(`Téléchargement : ${host || 'lien'} débridé par ${name} après refus (${errs.join(' ; ')})`);
      return r;
    } catch (e) {
      const msg = frDebridError(String(e.message || e).replace(/^(AllDebrid|TorBox) : /, ''));
      errs.push(`${name} : ${msg}`);
      console.log(`Téléchargement : ${host || 'lien'} refusé par ${name} — ${msg}`);
    }
  }
  if (!tries.length) throw new HttpError(400, 'Aucun service de débridage configuré (AllDebrid ou TorBox)');
  throw new HttpError(502, `${errs.join(' · ')}${host ? ` (hébergeur : ${host})` : ''}`);
}

function flattenFiles(nodes, prefix = '') {
  const out = [];
  for (const n of nodes || []) {
    if (n.e) out.push(...flattenFiles(n.e, prefix ? `${prefix}/${n.n}` : n.n));
    else if (n.l) out.push({ rel: prefix ? `${prefix}/${n.n}` : n.n, link: n.l, size: n.s });
  }
  return out;
}

/** Fichier .torrent envoyé à AllDebrid (multipart) → identifiant du magnet chez AllDebrid. */
async function uploadTorrentFile(name, buf) {
  const key = process.env.ALLDEBRID_KEY || config.alldebridKey;
  if (!key) throw new HttpError(400, 'Clé AllDebrid non configurée');
  const form = new FormData();
  form.append('files[]', new Blob([buf], { type: 'application/x-bittorrent' }), name.endsWith('.torrent') ? name : `${name}.torrent`);
  const r = await fetch(`${AD_API}/v4/magnet/upload/file`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
  const j = await r.json().catch(() => null);
  if (!j || j.status !== 'success') throw new HttpError(502, `AllDebrid : ${(j && j.error && (j.error.message || j.error.code)) || `HTTP ${r.status}`}`);
  const f = j.data && j.data.files && j.data.files[0];
  if (!f || f.error) throw new HttpError(502, `AllDebrid : ${(f && f.error && f.error.message) || 'fichier .torrent refusé'}`);
  return { id: f.id, name: f.name || name.replace(/\.torrent$/i, ''), ready: Boolean(f.ready) };
}

/** Magnet (ou .torrent déjà envoyé : « adid:<id> ») → attend qu'AllDebrid l'ait récupéré → fichiers avec leurs liens. */
async function magnetFiles(magnet, job) {
  let m;
  if (/^adid:\d+$/.test(magnet)) m = { id: Number(magnet.slice(5)), name: job.name };
  else {
    const up = await ad('/v4/magnet/upload', { magnets: [magnet] });
    m = up.magnets && up.magnets[0];
    if (!m || m.error) throw new Error(`AllDebrid : ${(m && m.error && m.error.message) || 'magnet refusé'}`);
  }
  job.name = m.name || job.name;
  for (let i = 0; i < 2880 && !job.cancelled; i++) {
    const st = await ad('/v4.1/magnet/status', { id: m.id });
    const info = Array.isArray(st.magnets) ? st.magnets[0] : st.magnets;
    if (info) {
      job.name = info.filename || job.name;
      if (info.statusCode === 4) break;
      if (info.statusCode >= 5) throw new Error(`AllDebrid : ${info.status || 'erreur'}`);
      job.status = 'debrid';
      job.size = info.size || job.size;
      job.done = info.downloaded || 0;
      job.speed = info.downloadSpeed || 0;
    }
    await sleep(job.done ? 5000 : 3000);
  }
  if (job.cancelled) return [];
  const f = await ad('/v4/magnet/files', { id: [m.id] });
  const mm = f.magnets && f.magnets[0];
  return flattenFiles(mm && mm.files);
}

// ——— Lumio Secour intégré : le moteur de liens (fork de WAStream, en Python) tourne dans ce conteneur ———
// Lancé et surveillé par ce serveur, il n'écoute que sur 127.0.0.1 : rien n'est exposé, ce n'est plus un addon Stremio.
// Désactivable avec LUMIO_SECOUR_EMBEDDED=0 (ou remplacé par un service à part avec LUMIO_SECOUR_URL).
// Réglages du moteur par variables d'environnement : préfixe SECOUR_ (ex. SECOUR_WAWACITY_URL=https://…), ou depuis l'appli.
// Python du moteur : image récente (/opt/secour), sinon installé tout seul dans /data/secour (voir installSecourEngine)
const SECOUR_VENV = path.join(DATA_DIR, 'secour', 'venv');
const secourPy = () =>
  process.env.LUMIO_SECOUR_PYTHON || (fs.existsSync('/opt/secour/bin/python') ? '/opt/secour/bin/python' : path.join(SECOUR_VENV, 'bin', 'python'));
const SECOUR_PORT = Number(process.env.LUMIO_SECOUR_PORT || 7010);
let secourProc = null;
let secourRestarts = 0;
let secourInstall = null; // { state: 'installing' | 'error', message }
const secourWanted = () => !process.env.LUMIO_SECOUR_URL && process.env.LUMIO_SECOUR_EMBEDDED !== '0';
const secourEmbedded = () => secourWanted() && fs.existsSync(secourPy());

/** Lance une commande, renvoie sa sortie (erreur si le code de sortie n'est pas 0). */
function run(cmd, args, { input, timeout = 15 * 60_000 } = {}) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    c.on('close', (code) => {
      clearTimeout(t);
      code === 0 ? resolve(out) : reject(new Error(`${cmd} : code ${code} — ${out.trim().split('\n').slice(-4).join(' | ')}`));
    });
    if (input) {
      c.stdin.end(input);
    }
  });
}

/**
 * Installation sans SSH : avec l'ancienne image (node:alpine, sans Python), le serveur installe lui-même
 * Python (apk) et le moteur Lumio Secour (code de cette version, pris sur GitHub) dans /data/secour.
 * Refait à chaque nouvelle version du serveur, et Python est remis après une reconstruction du conteneur.
 */
async function installSecourEngine() {
  if (!secourWanted() || process.env.LUMIO_SECOUR_PYTHON || fs.existsSync('/opt/secour/bin/python') || secourInstall?.state === 'installing') return;
  const dir = path.join(DATA_DIR, 'secour');
  const stamp = path.join(dir, 'engine.json');
  const done = readJson(stamp, {});
  const pyOk = fs.existsSync('/usr/bin/python3');
  if (done.version === VERSION && pyOk && fs.existsSync(path.join(SECOUR_VENV, 'bin', 'python'))) return;
  if (!fs.existsSync('/sbin/apk')) return; // autre système : il faut l'image Docker récente
  secourInstall = { state: 'installing', message: 'Installation de Lumio Secour…' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!pyOk) {
      console.log('Lumio Secour : installation de Python dans le conteneur…');
      await run('apk', ['add', '--no-cache', 'python3']);
    }
    if (done.version !== VERSION || !fs.existsSync(path.join(SECOUR_VENV, 'bin', 'python'))) {
      console.log(`Lumio Secour : téléchargement du moteur (serveur ${VERSION})…`);
      const ref = process.env.LUMIO_SECOUR_REF || 'main';
      const r = await fetch(`https://codeload.github.com/nono7444/lumio/tar.gz/refs/heads/${ref}`);
      if (!r.ok) throw new Error(`GitHub : HTTP ${r.status}`);
      const tgz = Buffer.from(await r.arrayBuffer());
      const src = path.join(dir, 'src');
      fs.rmSync(src, { recursive: true, force: true });
      fs.mkdirSync(src, { recursive: true });
      await run('tar', ['-xz', '-C', src, '--strip-components=4', `lumio-${ref}/server/lumio/secour`], { input: tgz });
      if (!fs.existsSync(path.join(src, 'pyproject.toml'))) throw new Error('code du moteur introuvable dans l’archive GitHub');
      fs.rmSync(SECOUR_VENV, { recursive: true, force: true });
      await run('python3', ['-m', 'venv', SECOUR_VENV]);
      const pip = path.join(SECOUR_VENV, 'bin', 'pip');
      try {
        await run(pip, ['install', '--no-cache-dir', '--quiet', src]);
      } catch (e) {
        // Paquet sans version précompilée pour alpine : outils de compilation, puis nouvel essai
        console.log(`Lumio Secour : compilation nécessaire (${e.message.slice(0, 160)})`);
        await run('apk', ['add', '--no-cache', 'build-base', 'python3-dev', 'libffi-dev']);
        await run(pip, ['install', '--no-cache-dir', '--quiet', src]);
      }
      writeJson(stamp, { version: VERSION, at: new Date().toISOString() });
    }
    secourInstall = null;
    console.log('Lumio Secour : moteur installé');
    startEmbeddedSecour();
  } catch (e) {
    secourInstall = { state: 'error', message: `Installation de Lumio Secour impossible : ${String((e && e.message) || e).slice(0, 300)}` };
    console.log(secourInstall.message);
    setTimeout(() => {
      secourInstall = null;
      installSecourEngine();
    }, 30 * 60_000);
  }
}

function startEmbeddedSecour() {
  if (!secourEmbedded() || secourProc) return;
  // Secrets propres au moteur : créés une fois, gardés dans config.json (jamais dans Git ni dans l'appli)
  if (!config.secourEmbeddedKey) config.secourEmbeddedKey = crypto.randomBytes(24).toString('hex');
  if (!config.secourSecret) config.secourSecret = crypto.randomBytes(32).toString('hex');
  saveConfig();
  const dir = path.join(DATA_DIR, 'secour');
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    TZ: process.env.TZ || 'Europe/Paris',
    PORT: String(SECOUR_PORT),
    LUMIO_SECOUR_HOST: '127.0.0.1',
    LUMIO_API_KEY: config.secourEmbeddedKey,
    SECRET_KEY: config.secourSecret,
    DATABASE_TYPE: 'sqlite',
    DATABASE_PATH: path.join(dir, 'secour.db'),
    LOG_LEVEL: process.env.SECOUR_LOG_LEVEL || 'INFO',
    // Contrôle des sites : une fois par nuit vers minuit (déclenché par ce serveur), plus toutes les minutes
    HEALTH_CHECK_INTERVAL: process.env.SECOUR_HEALTH_CHECK_INTERVAL || String(7 * 86400),
    // Adresses des sites suivies toutes seules (redirection de l'ancienne adresse vers la nouvelle), toutes les 6 h
    // et dès qu'un site ne répond plus
    DOMAIN_SYNC_ENABLED: process.env.SECOUR_DOMAIN_SYNC_ENABLED || 'true',
    DOMAIN_SYNC_INTERVAL: process.env.SECOUR_DOMAIN_SYNC_INTERVAL || String(6 * 3600),
  };
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('SECOUR_') && k !== 'SECOUR_LOG_LEVEL') env[k.slice(7)] = v;
  const { spawn } = require('child_process');
  const child = spawn(secourPy(), ['-m', 'lumio_secour.main'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  secourProc = child;
  const log = (buf) => {
    for (const line of String(buf).split('\n')) {
      // eslint-disable-next-line no-control-regex
      const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (clean && !/\| DEBUG/.test(clean)) console.log(`[Secour] ${clean.slice(0, 400)}`);
      // Un site a changé d'adresse (redirection suivie par le moteur) : l'admin est prévenu
      const moved = clean.match(/\[Lumio\] (.+?) a déménagé : (\S+) → (\S+)/);
      if (moved) notify({ title: '🛟 Lumio Secour : nouvelle adresse', message: `${moved[1]} : ${moved[2]} → ${moved[3]} (mise à jour toute seule)`, tags: ['globe_with_meridians'] }).catch(() => {});
    }
  };
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  child.on('error', (e) => console.log(`Lumio Secour : démarrage impossible — ${e.message}`));
  child.on('exit', (code) => {
    secourProc = null;
    const wait = Math.min(60, 5 * ++secourRestarts);
    console.log(`Lumio Secour arrêté (code ${code}), relance dans ${wait} s`);
    setTimeout(startEmbeddedSecour, wait * 1000);
  });
  setTimeout(() => (secourRestarts = 0), 120_000);
  console.log(`Lumio Secour intégré lancé (127.0.0.1:${SECOUR_PORT})`);
}
for (const sig of ['SIGTERM', 'SIGINT'])
  process.on(sig, () => {
    if (secourProc) secourProc.kill('SIGTERM');
    process.exit(0);
  });

/** Après un téléchargement Lumio Secour : Radarr / Sonarr arrêtent de chercher ce titre (pas de doublon), sans rien effacer. */
async function arrHandOff(r) {
  try {
    if (r.type === 'movie') {
      if (!arrConfig('radarr')) return;
      const m = (await arr('radarr', `/movie?tmdbId=${r.tmdbId}`))[0];
      if (!m) return;
      if (m.monitored) await arr('radarr', `/movie/${m.id}`, { method: 'PUT', body: JSON.stringify({ ...m, monitored: false }) });
      const q = await arr('radarr', '/queue?page=1&pageSize=200').catch(() => ({ records: [] }));
      for (const x of (q.records || []).filter((x) => x.movieId === m.id))
        await arr('radarr', `/queue/${x.id}?removeFromClient=true&blocklist=false`, { method: 'DELETE' }).catch(() => {});
    } else {
      if (!arrConfig('sonarr') || !r.tvdbId) return;
      const s = (await arr('sonarr', `/series?tvdbId=${r.tvdbId}`))[0];
      if (!s) return;
      const wanted = new Set((r.seasons || []).map(Number));
      if (s.seasons.some((x) => wanted.has(x.seasonNumber) && x.monitored))
        await arr('sonarr', `/series/${s.id}`, { method: 'PUT', body: JSON.stringify({ ...s, seasons: s.seasons.map((x) => (wanted.has(x.seasonNumber) ? { ...x, monitored: false } : x)) }) });
      const q = await arr('sonarr', '/queue?page=1&pageSize=500&includeEpisode=true').catch(() => ({ records: [] }));
      for (const x of (q.records || []).filter((x) => x.seriesId === s.id && (!x.episode || wanted.has(x.episode.seasonNumber))))
        await arr('sonarr', `/queue/${x.id}?removeFromClient=true&blocklist=false`, { method: 'DELETE' }).catch(() => {});
    }
    console.log(`Lumio Secour : « ${r.title} » retiré de la recherche ${r.type === 'movie' ? 'Radarr' : 'Sonarr'}`);
  } catch (e) {
    console.log(`Lumio Secour : ${r.type === 'movie' ? 'Radarr' : 'Sonarr'} pas mis à jour pour « ${r.title} » (${e.message})`);
  }
}

// ——— Adresse connue d'un site, posée une fois dans le moteur quand le site a déménagé sans redirection ———
// Une seule fois par adresse : ensuite l'admin (ou le suivi automatique) peut la changer sans être écrasé.
// Sources : toutes celles qui ont une adresse (chacune se coupe dans Réglages → Streaming → Sources du streaming)
const SECOUR_SEED = { MOVIX_URL: 'https://movix.miami', WAWACITY_URL: 'https://www.wawacity.rentals', FREE_TELECHARGER_URL: 'https://www.free-telecharger.one', LUMIO_SOURCES: ['wawacity', 'zone-telechargement', 'free-telecharger', 'movix', 'webshare'] };
const secourSeedTimer = setInterval(async () => {
  const todo = Object.entries(SECOUR_SEED).filter(([k, v]) => JSON.stringify((config.secourSeeded || {})[k]) !== JSON.stringify(v));
  if (!todo.length) return clearInterval(secourSeedTimer);
  if (!secourEmbedded() || !secourProc) return;
  try {
    const r = await secour('/lumio/settings', { method: 'PUT', body: { updates: Object.fromEntries(todo) }, timeout: 15000 });
    const res = (r && r.results) || {};
    for (const [k, v] of todo) {
      if (!res[k]) continue;
      if (res[k] === 'ok' || res[k] === 'env_locked') config.secourSeeded = { ...(config.secourSeeded || {}), [k]: v };
      console.log(`Lumio Secour : adresse ${k} → ${v} (${res[k]})`);
    }
    saveConfig();
  } catch {
    // moteur pas encore prêt : nouvel essai dans une minute
  }
}, 60_000);

// ——— Chaque nuit vers minuit (heure de Paris) : contrôle des sites, nouvelles adresses suivies toutes seules ———
setInterval(async () => {
  if (!secourUrl() || !secourKey()) return;
  const now = new Date();
  const paris = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (t) => (paris.find((x) => x.type === t) || {}).value;
  const day = `${part('year')}-${part('month')}-${part('day')}`;
  if (part('hour') !== '00' || config.secourNightly === day) return;
  config.secourNightly = day;
  saveConfig();
  try {
    const r = await secour('/lumio/check', { method: 'POST', timeout: 300000 });
    console.log(`Lumio Secour : contrôle de nuit — ${r.summary ? `${r.summary.online}/${r.summary.total} sources en ligne` : 'fait'}`);
  } catch (e) {
    console.log(`Lumio Secour : contrôle de nuit impossible — ${e.message}`);
  }
}, 5 * 60_000);

// ——— Groupe de secours : quand Radarr / Sonarr ne marchent plus, Lumio Secour prend le relais ———
// La demande reste « approuvée » : Lumio cherche les liens, les convertit avec la clé AllDebrid du serveur
// et range les fichiers façon Jellyfin (Films/Titre (année)/…, Séries/Titre (année)/Season 01/…), un à la fois.
const secourAutoOn = () => config.secourAuto !== false && Boolean(secourUrl() && secourKey()) && Boolean(secourDebridKey()) && disks().length > 0;

/** Dossier de destination : réglé dans l'appli, sinon SECOUR_MOVIES / SECOUR_SERIES (« disque:dossier »), sinon deviné. */
function secourTarget(kind, r) {
  const set = (config.secourTargets || {})[kind];
  if (set && disks().some((d) => d.name === set.root)) return set;
  const envv = process.env[kind === 'movie' ? 'SECOUR_MOVIES' : 'SECOUR_SERIES'];
  if (envv && envv.includes(':')) {
    const [root, ...rest] = envv.split(':');
    if (disks().some((d) => d.name === root)) return { root, folder: rest.join(':').replace(/^\/+|\/+$/g, '') };
  }
  // Même nom de dossier que dans Radarr / Sonarr (ex. /movies/Films → « Films » sur un des disques)
  const wanted = r && r.rootFolderPath ? String(r.rootFolderPath).replace(/\/+$/, '').split('/').pop() : '';
  const guesses = [wanted, ...(kind === 'movie' ? ['Films', 'films', 'Movies', 'movies'] : ['Séries', 'Series', 'séries', 'series', 'TV', 'tv'])].filter(Boolean);
  for (const g of guesses) for (const d of disks()) if (fs.existsSync(path.join(d.dir, g))) return { root: d.name, folder: g };
  const d = disks()[0];
  return d ? { root: d.name, folder: kind === 'movie' ? 'Films' : 'Séries' } : null;
}
function secourAutoView() {
  return {
    enabled: config.secourAuto !== false,
    force: Boolean(config.secourForce),
    ready: secourAutoOn(),
    alldebrid: Boolean(secourDebridKey()),
    service: secourService(),
    engine: Boolean(secourUrl() && secourKey()),
    disks: disks().map((d) => d.name),
    movie: secourTarget('movie'),
    tv: secourTarget('tv'),
    queue: secourQueue.length + (secourBusy ? 1 : 0),
  };
}

/** Envoie à Radarr / Sonarr ; s'ils sont hors service, bascule sur le groupe de secours. */
async function sendOrSecour(r) {
  // 4K : Wawacity d'abord (fichier choisi par l'admin, ou le meilleur pour une demande de la famille), C411 ensuite pour ce qui manque
  if (autoOn() && r.uhd && (r.uhdSecour || r.family) && secourUrl() && secourKey() && secourDebridKey() && !r.uhdSecourDone) {
    startSecour(r, r.uhdSecour ? 'Wawacity choisi (4K)' : 'Wawacity d’abord (4K)', { pick: r.uhdSecour && r.uhdSecour.pick, templates: r.uhdSecour && r.uhdSecour.templates, uhd: true });
    return;
  }
  // Lumio Auto actif : il remplace Radarr / Sonarr
  if (autoOn()) {
    await autoFromRequest(r);
    return;
  }

  // Simulation (admin) : Radarr / Sonarr considérés en panne, tout passe par Lumio Secour
  if (config.secourForce && secourAutoOn()) {
    startSecour(r, 'simulation : Radarr / Sonarr considérés en panne');
    return;
  }
  try {
    await sendToArr(r);
    if (r.via === 'secour' && r.secour && r.secour.state !== 'running') delete r.via;
  } catch (e) {
    if (!(e && e.arrDown) || !secourAutoOn()) throw e;
    if (r.via === 'secour' && r.secour && ['queued', 'running'].includes(r.secour.state)) return;
    startSecour(r, e.message);
  }
}

// ——— « Regarder » un titre absent du serveur (tout le monde) ———
// 1. Streaming : le torrent du site (C411) est cherché, par son empreinte seulement, dans le cache TorBox. S'il y est,
//    TorBox donne un lien de lecture tout de suite. Le site ne voit rien : aucune clé du site ne part chez TorBox.
// 2. Rien ne se télécharge tout seul : une demande en attente est créée, l'admin la valide ou la refuse dans Lumio Auto.
//    La validation lance le téléchargement (cache AllDebrid / TorBox sous 2,0 de ratio, sinon torrent C411).
// 3. La position de lecture est gardée ici, puis recopiée dans Jellyfin quand le fichier arrive : on reprend au même endroit.
const watchCacheOn = () => Boolean(torboxKey() || secourDebridKey()) && autoOn();
// Streaming retiré de Lumio et Lumio TV (3 déc. 2026) : coupé ici, le code reste (remettre à false pour le rallumer)
const STREAMING_REMOVED = true; // pour la famille ; l'admin garde un bouton « Streaming » (4 déc. 2026)
const watchNowOn = () => config.watchNow !== false && watchCacheOn();
// enabled : le bouton « Lire » s'affiche sur un titre absent, même sans TorBox (il envoie alors seulement la demande)
// streaming : bouton « Streaming » de l'admin (cache TorBox / AllDebrid, puis Wawacity)
// État des services de streaming (pastille verte / rouge sur l'icône) : vérifié toutes les 5 min, jamais bloquant
let watchHealthCache = null;
let watchHealthBusy = null;
function watchHealth() {
  const fresh = watchHealthCache && Date.now() - watchHealthCache.at < 5 * 60e3;
  if (!fresh && !watchHealthBusy) {
    watchHealthBusy = (async () => {
      const out = { at: Date.now(), torbox: null, alldebrid: null, wawacity: null };
      await Promise.all([
        torboxKey() ? tb('/user/me').then((u) => (out.torbox = Boolean(u))).catch(() => (out.torbox = false)) : null,
        secourDebridKey() ? ad('/v4/user').then((r) => (out.alldebrid = Boolean(r && r.user && r.user.isPremium))).catch(() => (out.alldebrid = false)) : null,
        secourUrl() && secourKey()
          ? secour('/lumio/health', { timeout: 15000 })
              .then((h) => {
                const e = ((h && h.sources) || []).find((x) => /wawa/i.test(JSON.stringify([x.name, x.source, x.id])));
                out.wawacity = Boolean(secourDebridKey()) && !(e && (e.ok === false || e.online === false || /down|error|fail|offline|\bko\b/i.test(String(e.status || ''))));
              })
              .catch(() => (out.wawacity = false))
          : null,
      ]);
      out.ok = [out.torbox, out.alldebrid, out.wawacity].some((x) => x === true);
      watchHealthCache = out;
    })().finally(() => (watchHealthBusy = null));
  }
  return watchHealthCache ? { ok: watchHealthCache.ok, torbox: watchHealthCache.torbox, alldebrid: watchHealthCache.alldebrid, wawacity: watchHealthCache.wawacity, at: new Date(watchHealthCache.at).toISOString() } : null;
}
setInterval(() => {
  if (watchNowOn()) watchHealth();
}, 5 * 60e3);
// Membres aussi (config.watchMembers) : Wawacity d'abord, puis TorBox, puis AllDebrid ; les liens AllDebrid passent par le serveur
const watchNowView = (user) => ({ enabled: (!STREAMING_REMOVED || Boolean(user && user.admin)) && config.watchNow !== false, streaming: (Boolean(user && (user.admin || (!STREAMING_REMOVED && config.watchMembers !== false))) && watchNowOn()) || Boolean(user && !user.admin && vodAccountFor(user)), iptvVod: Boolean(vodAccountFor(user)), on: config.watchNow !== false, torbox: Boolean(torboxKey()), alldebrid: Boolean(secourDebridKey()), download: config.watchNowDownload !== false, members: config.watchMembers !== false, health: watchNowOn() ? watchHealth() : null });
const watchCache = new Map(); // « type:tmdb:s:e » → { at, out } : un second appareil reprend le même lien pendant 20 min
// ── Erreurs Lumio (même idée que GlitchTip / Sentry, écrit pour Lumio) ──────────────────────────────
// Les applis (téléphone, Lumio TV) envoient leurs plantages, erreurs de lecture et images figées.
// Le serveur les regroupe en « problèmes » (même erreur au même endroit = un seul problème, avec un compteur),
// garde les derniers événements de chacun, et l'admin les voit dans Profil → Serveur → Erreurs.
// Rien ne sort de ce serveur ; clés et jetons sont effacés des messages avant d'être gardés.
const ERRORS_FILE = path.join(DATA_DIR, 'errors.json');
let errorIssues = readJson(ERRORS_FILE, []);
const ERR_MAX_ISSUES = 300;
const ERR_MAX_EVENTS = 10;
const errRate = new Map(); // limite : 30 envois par minute et par utilisateur
let errSaveTimer = null;
const errSave = () => { clearTimeout(errSaveTimer); errSaveTimer = setTimeout(() => { try { writeJson(ERRORS_FILE, errorIssues); } catch {} }, 1500); };
// Efface ce qui ressemble à une clé, un jeton, un mot de passe ou des identifiants dans une adresse
function errScrub(v, max = 4000) {
  return String(v == null ? '' : v)
    .replace(/([?&](?:api[_-]?key|apikey|token|access_token|api_token|key|password|pass|pwd|auth|x-emby-token|agent)=)[^&\s"']+/gi, '$1***')
    .replace(/((?:api[_-]?key|token|password|authorization|x-emby-token|x-api-key)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',}]+/gi, '$1***')
    .replace(/(https?:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, '$1***@')
    .replace(/\/(get|live|movie|series)\/[^\/\s]+\/[^\/\s]+\//gi, '/$1/***/***/') // identifiants IPTV dans l'adresse
    .replace(/\b[a-f0-9]{32,}\b/gi, '***')
    .slice(0, max);
}
// Même erreur au même endroit → même empreinte (les nombres et adresses sont neutralisés)
function errFingerprint(e) {
  const norm = (t) => String(t || '').replace(/https?:\/\/\S+/g, 'URL').replace(/\b0x[0-9a-f]+\b/gi, 'X').replace(/\d+/g, '#').trim().slice(0, 200);
  const frame = String(e.stack || '').split('\n').map((l) => l.trim()).find((l) => /^at\s|@|\.(kt|java|tsx?|js):\d/.test(l)) || '';
  return crypto.createHash('sha1').update([e.app, e.kind, norm(e.message), norm(frame)].join('|')).digest('hex').slice(0, 16);
}
function errorReport(user, b) {
  const now = Date.now();
  const r = errRate.get(user.id) || { t: now, n: 0 };
  if (now - r.t > 60000) { r.t = now; r.n = 0; }
  if (++r.n > 30) { errRate.set(user.id, r); return { ok: false, limited: true }; }
  errRate.set(user.id, r);
  const ctx = b && typeof b.context === 'object' && b.context ? b.context : {};
  const e = {
    app: ['lumio', 'lumio-tv'].includes(b.app) ? b.app : 'lumio',
    kind: ['crash', 'error', 'player', 'freeze'].includes(b.kind) ? b.kind : 'error',
    message: errScrub(b.message, 500) || 'Erreur sans message',
    stack: errScrub(b.stack, 6000),
  };
  const ev = {
    at: now,
    user: user.name || user.id,
    version: errScrub(b.version, 40),
    device: errScrub(b.device, 80),
    os: errScrub(b.os, 40),
    stack: e.stack,
    context: Object.fromEntries(Object.entries(ctx).slice(0, 15).map(([k, v]) => [errScrub(k, 40), errScrub(v, 300)])),
  };
  const id = errFingerprint(e);
  let issue = errorIssues.find((i) => i.id === id);
  if (!issue) {
    issue = { id, app: e.app, kind: e.kind, message: e.message, firstSeen: now, lastSeen: now, count: 0, users: [], status: 'open', events: [] };
    errorIssues.push(issue);
  }
  issue.count += 1;
  issue.lastSeen = now;
  if (issue.status === 'resolved') issue.status = 'open'; // revenu après une correction : on le rouvre
  if (!issue.users.includes(ev.user)) issue.users = [...issue.users, ev.user].slice(-20);
  issue.events = [ev, ...issue.events].slice(0, ERR_MAX_EVENTS);
  if (errorIssues.length > ERR_MAX_ISSUES) {
    errorIssues.sort((a, b2) => b2.lastSeen - a.lastSeen);
    errorIssues = errorIssues.slice(0, ERR_MAX_ISSUES);
  }
  errSave();
  return { ok: true, id };
}
const errorList = () => [...errorIssues].sort((a, b) => (a.status === b.status ? b.lastSeen - a.lastSeen : a.status === 'open' ? -1 : 1));

const WATCH_POS_FILE = path.join(DATA_DIR, 'watch-positions.json');
let watchPos = {};
try {
  watchPos = JSON.parse(fs.readFileSync(WATCH_POS_FILE, 'utf8')) || {};
} catch {
  watchPos = {};
}
const saveWatchPos = () => fs.promises.writeFile(WATCH_POS_FILE, JSON.stringify(watchPos)).catch(() => {});
const watchKey = (type, tmdbId, season, episode) => (type === 'tv' ? `tv:${tmdbId}:${season || 1}:${episode || 1}` : `movie:${tmdbId}`);
/** Position gardée (secondes) pour reprendre : rien si le titre était presque fini. */
function watchPosition(user, type, tmdbId, season, episode) {
  const e = (watchPos[user.id] || {})[watchKey(type, tmdbId, season, episode)];
  if (!e || !(e.pos > 30) || (e.dur > 0 && e.pos / e.dur > 0.93)) return 0;
  return Math.floor(e.pos);
}
/** Élément Jellyfin d'un film ou d'un épisode (numéro TMDB), gardé 6 h. */
const jfItemIdCache = new Map();
async function jfItemIdOf(token, e) {
  const ck = watchKey(e.type, e.tmdbId, e.season, e.episode);
  const hit = jfItemIdCache.get(ck);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.id;
  const find = async (types, extra = {}) => {
    const q = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: types, Fields: 'ProviderIds', EnableImages: 'false', AnyProviderIdEquals: `tmdb.${e.tmdbId}`, Limit: '5', ...extra });
    let r = await fetch(`${JELLYFIN_URL}/Items?${q}`, { headers: jfHeaders(token) });
    let items = r.ok ? (await r.json()).Items || [] : [];
    let it = items.find((i) => String((i.ProviderIds || {}).Tmdb || '') === String(e.tmdbId));
    if (!it && e.title) {
      const q2 = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: types, Fields: 'ProviderIds', EnableImages: 'false', searchTerm: e.title, Limit: '30' });
      r = await fetch(`${JELLYFIN_URL}/Items?${q2}`, { headers: jfHeaders(token) });
      items = r.ok ? (await r.json()).Items || [] : [];
      it = items.find((i) => String((i.ProviderIds || {}).Tmdb || '') === String(e.tmdbId));
    }
    return it || null;
  };
  let id = null;
  if (e.type === 'movie') id = ((await find('Movie')) || {}).Id || null;
  else {
    const show = await find('Series');
    if (show) {
      const r = await fetch(`${JELLYFIN_URL}/Shows/${show.Id}/Episodes?season=${e.season}&Fields=ProviderIds`, { headers: jfHeaders(token) });
      const ep = r.ok ? ((await r.json()).Items || []).find((i) => i.IndexNumber === e.episode && i.ParentIndexNumber === e.season) : null;
      id = ep ? ep.Id : null;
    }
  }
  jfItemIdCache.set(ck, { at: Date.now(), id });
  if (jfItemIdCache.size > 500) jfItemIdCache.delete(jfItemIdCache.keys().next().value);
  return id;
}
/** Position Jellyfin de cette personne pour ce titre : { pos (s), dur (s), at (ms) } ou null. */
async function jfUserPosition(user, type, tmdbId, season, episode) {
  const token = process.env.JELLYFIN_API_KEY || jfAdminToken || user.token;
  if (!token) return null;
  const id = await jfItemIdOf(token, { type, tmdbId, season, episode }).catch(() => null);
  if (!id) return null;
  const r = await fetch(`${JELLYFIN_URL}/Users/${user.id}/Items/${id}`, { headers: jfHeaders(token) }).catch(() => null);
  if (!r || !r.ok) return null;
  const it = await r.json();
  const ud = it.UserData || {};
  return { pos: (Number(ud.PlaybackPositionTicks) || 0) / 1e7, dur: (Number(it.RunTimeTicks) || 0) / 1e7, at: Date.parse(ud.LastPlayedDate || '') || 0, played: Boolean(ud.Played) };
}
/** Reprise pour l'appli : la position la plus récente entre le streaming et Jellyfin (secondes) et la durée connue. */
async function watchResume(user, type, tmdbId, season, episode) {
  const e = (watchPos[user.id] || {})[watchKey(type, tmdbId, season, episode)];
  const j = await jfUserPosition(user, type, tmdbId, season, episode).catch(() => null);
  const cands = [e ? { pos: e.pos, dur: Number(e.dur) || 0, at: e.at } : null, j && j.pos > 0 ? j : null].filter(Boolean).sort((a, b) => b.at - a.at);
  const best = cands[0];
  if (!best || !(best.pos > 30) || (best.dur > 0 && best.pos / best.dur > 0.93)) return { position: 0, duration: 0 };
  return { position: Math.floor(best.pos), duration: best.dur || 0 };
}
function watchProgress(user, b) {
  const type = b.type === 'tv' || b.type === 'series' ? 'tv' : 'movie';
  const tmdbId = Number(b.tmdbId);
  const pos = Number(b.position);
  if (!tmdbId || !(pos >= 0)) throw new HttpError(400, 'Position invalide');
  const season = type === 'tv' ? Number(b.season) || 1 : null;
  const episode = type === 'tv' ? Number(b.episode) || 1 : null;
  const mine = (watchPos[user.id] = watchPos[user.id] || {});
  mine[watchKey(type, tmdbId, season, episode)] = { type, tmdbId, season, episode, title: String(b.title || '').slice(0, 200), pos, dur: Number(b.duration) || 0, at: Date.now() };
  // 200 titres par personne au plus
  const keys = Object.keys(mine);
  if (keys.length > 200) for (const k of keys.sort((x, y) => mine[x].at - mine[y].at).slice(0, keys.length - 200)) delete mine[k];
  saveWatchPos();
  return { ok: true };
}
// Liens AllDebrid relayés par le serveur : AllDebrid ne voit que l'adresse du serveur, quel que soit l'endroit où l'on regarde.
// Jeton au hasard dans l'adresse (pas de clé), valable 12 h.
const streamTokens = new Map();
function streamToken(url, who, name) {
  const t = crypto.randomBytes(18).toString('hex');
  streamTokens.set(t, { url, who, at: Date.now() });
  for (const [k, v] of streamTokens) if (Date.now() - v.at > 12 * 3600e3) streamTokens.delete(k);
  const ext = (String(name || '').match(/\.(mkv|mp4|m4v|avi|ts|mov|webm)$/i) || [])[0] || '.mkv';
  return `${t}/video${ext.toLowerCase()}`;
}
/** Versions du site pour ce titre : la mieux classée qui est en cache TorBox (lien direct) ou AllDebrid (relayé) → { rel, hash, via, adId } ou null.
 *  Seule l'empreinte part chez TorBox / AllDebrid, jamais le .torrent ni la clé du site. */
// Liste des épisodes trouvés sur les indexeurs (numérotation des sites), gardée 1 h
const watchEpsCache = new Map();
async function watchIndexerEpisodes(tmdbId, title) {
  const key = `${tmdbId}:${title.toLowerCase()}`;
  const hit = watchEpsCache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.out;
  let item = findItem('tv', tmdbId);
  if (!item) {
    item = { id: 'watch', type: 'tv', tmdbId, title: title || `#${tmdbId}`, seasons: [], requestIds: [] };
    try { await autoMeta(item, true); } catch {}
  }
  const names = [...new Set([title, item.title, item.originalTitle].filter(Boolean))];
  const norm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const wanted = names.map(norm).filter(Boolean);
  const eps = new Map(); // saison → Map(épisode → nb de versions)
  const ixs = autoIndexers().filter((ix) => ix.enabled !== false && ix.search !== false);
  await Promise.all(ixs.map(async (ix) => {
    try {
      await idxCaps(ix);
      const steps = [];
      const byId = autoIdQuery(ix, item, { kind: 'series' });
      if (byId) steps.push(byId);
      for (const n of names.slice(0, 2)) steps.push({ mode: 'search', q: n });
      for (const st of steps) {
        for (const offset of [0, 100]) {
          const r = await idxQuery(ix, { q: st.q || '', cats: catsFor(ix, item), mode: st.mode, ids: st.ids || {}, offset });
          for (const rel of r.items || []) {
            const pr = autoParse(rel.title);
            if (pr.season == null || pr.episode == null || pr.pack) continue;
            // Recherche par nom : le nom de la version doit commencer par le titre de l’émission
            const nt = norm(rel.title);
            if (!st.ids && !wanted.some((w) => nt.startsWith(w))) continue;
            if (!eps.has(pr.season)) eps.set(pr.season, new Map());
            const m = eps.get(pr.season);
            for (let e = pr.episode; e <= (pr.episodeEnd || pr.episode); e++) m.set(e, (m.get(e) || 0) + 1);
          }
          if (!r.items || r.items.length < 100) break;
        }
      }
    } catch {}
  }));
  const seasons = [...eps.entries()].sort((a, b) => b[0] - a[0]).map(([season, m]) => ({ season, episodes: [...m.entries()].sort((a, b) => a[0] - b[0]).map(([episode, count]) => ({ episode, count })) }));
  const out = { seasons };
  if (seasons.length) watchEpsCache.set(key, { at: Date.now(), out });
  return out;
}

async function watchCands(type, tmdbId, season, episode, title, tried, quality) {
  let item = findItem(type, tmdbId);
  if (!item) {
    // Titre pas encore suivi : fiche provisoire, juste pour la recherche (rien n'est enregistré)
    item = { id: 'watch', type, tmdbId, title: title || `#${tmdbId}`, seasons: type === 'tv' ? [season] : [], requestIds: [] };
    await autoMeta(item, true);
  }
  // Qualité choisie : copie du titre avec sa propre résolution (le suivi de Lumio Auto n'est pas touché)
  if (quality) item = { ...item, _res: quality };
  const want = type === 'movie' ? { kind: 'movie' } : { kind: 'episode', season, episode };
  // Pour lire un épisode, un pack de la bonne saison convient aussi (le bon fichier est choisi dedans)
  const packOk = (r) => type === 'tv' && r.reasons.length === 1 && /^pack de saison/.test(r.reasons[0]) && ((r.parsed.pack && r.parsed.season === season) || (r.parsed.seasons || []).includes(season));
  let { results } = await autoSearch(item, want);
  // Rien pour « S01E03 » : souvent seule la saison complète existe (« S01 », « Saison 1 ») → on cherche la saison, puis le titre seul
  if (type === 'tv' && !results.some((r) => !r.rejected || packOk(r))) {
    const seen = new Set(results.map((r) => r.guid));
    const add = (list) => {
      for (const r of list) if (!seen.has(r.guid)) seen.add(r.guid), results.push(autoScore(r, item, want));
    };
    add((await autoSearch(item, { kind: 'season', season })).results);
    if (!results.some((r) => !r.rejected || packOk(r))) {
      const names = [...new Set([item.title, item.originalTitle].filter(Boolean))];
      for (const ix of autoIndexers().filter((x) => x.enabled !== false && x.search !== false)) {
        for (const n of names) {
          const r = await idxQuery(ix, { q: n, cats: catsFor(ix, item), mode: 'search' }).catch(() => ({ items: [] }));
          add(r.items || []);
        }
      }
    }
    results.sort((a, b) => (a.rejected ? 1 : 0) - (b.rejected ? 1 : 0) || b.score - a.score);
  }
  // Streaming : les règles de téléchargement (VF, 1080p, H.265, taille, sources) sont assouplies en second choix ;
  // seuls « autre titre / autre épisode / liste noire / mauvaise version » restent bloquants. VF d'abord, puis VOSTFR.
  const SOFT = /VOSTFR|version française|langue non acceptée|VF2|VFQ|\d+p \(|résolution inconnue|H\.265|Go \(max|source \(minimum|Dolby Vision|^pack de saison/;
  const loose = (r) => r.reasons.every((x) => SOFT.test(x)) && (!r.reasons.some((x) => /^pack de saison/.test(x)) || (r.parsed.pack && r.parsed.season === season) || (r.parsed.seasons || []).includes(season));
  const strict = results.filter((r) => !r.rejected || packOk(r));
  const extra = results
    .filter((r) => !strict.includes(r) && loose(r) && !(r.parsed.resolution > 1080))
    .sort((a, b) => Number(!!a.parsed.vostfr) - Number(!!b.parsed.vostfr) || b.score - a.score);
  const ok = [...strict, ...extra].slice(0, 8);
  if (!ok.length) {
    tried.push(results.length ? `aucune version${quality ? ` ${quality === 2160 ? '4K' : `${quality}p`}` : ''} correcte sur le site` : 'rien trouvé sur le site');
    return null;
  }
  const cands = [];
  let fetched = 0;
  for (const rel of ok) {
    let hash = rel.hash || null;
    if (!hash && fetched < 4) {
      fetched++;
      const t = await fetchTorrent(rel).catch(() => null);
      hash = t ? (t.buf ? torrentHash(t.buf) : magnetHash(t.magnet)) : null;
    }
    if (hash) cands.push({ rel, hash: hash.toLowerCase() });
  }
  if (!cands.length) {
    tried.push('empreinte des torrents illisible');
    return null;
  }
  return cands;
}
// Sources du streaming allumées / éteintes par l'admin (Réglages → Streaming) : config.streamOff = ['torbox', 'wawacity', …]
const STREAM_SOURCES = [
  ['torbox', 'TorBox (cache torrents)'],
  ['alldebrid', 'AllDebrid (cache torrents)'],
  ['wawacity', 'Wawacity'],
  ['zone-telechargement', 'Zone-Téléchargement'],
  ['webshare', 'Webshare'],
  ['movix', 'Movix'],
  ['free-telecharger', 'Free-Telecharger'],
  ['darki', 'Darki'],
];
const streamOn = (id) => !(config.streamOff || []).includes(id);
const secourSourceId = (src) => {
  const x = String(src || '').toLowerCase();
  return STREAM_SOURCES.map(([id]) => id).find((id) => x.replace(/[\s_]+/g, '-').includes(id.split('-')[0])) || x;
};
// ——— Streaming (admin) : liste des sources à choisir, puis ouverture de celle touchée ———
// Liste : versions en cache TorBox, en cache AllDebrid, et liens des sites WAStream (Wawacity…), pour une qualité.
// Rien n'est gardé chez TorBox / AllDebrid tant qu'on n'a pas choisi. Chaque source a un identifiant valable 30 min.
const watchPicks = new Map();
// Étiquettes d'un lien de streaming, comme WAStream dans Stremio : résolution, format, langue
function streamLabels(text, language) {
  const low = String(text || '').replace(/[._]+/g, ' ').toLowerCase();
  const res = /\b(2160p|4k|uhd)\b/.test(low) ? '4K' : /\b1080[pi]?\b/.test(low) ? '1080p' : /\b720p?\b/.test(low) ? '720p' : null;
  const fmt = [];
  if (/\bremux\b/.test(low)) fmt.push('REMUX');
  else if (/\bblu ?ray|bdrip|brrip\b/.test(low)) fmt.push('BluRay');
  else if (/\bweb[ -]?dl\b/.test(low)) fmt.push('WEB-DL');
  else if (/\bweb[ -]?rip|\bweb\b/.test(low)) fmt.push('WEBRip');
  else if (/\bhdtv\b/.test(low)) fmt.push('HDTV');
  if (/\b(x ?265|h ?265|hevc)\b/.test(low)) fmt.push('HEVC');
  else if (/\bav1\b/.test(low)) fmt.push('AV1');
  else if (/\b(x ?264|h ?264|avc)\b/.test(low)) fmt.push('H.264');
  if (/\b(dv|dovi|dolby ?vision)\b/.test(low)) fmt.push('Dolby Vision');
  else if (/\bhdr(10\+?|10plus)?\b/.test(low)) fmt.push('HDR');
  const l = `${String(language || '').toLowerCase()} ${low}`;
  const lang = /\bmulti\b/.test(l)
    ? 'MULTI'
    : /\b(vostfr|subfrench|vost)\b/.test(l)
      ? 'VOSTFR'
      : QUEBEC_RE.test(l)
        ? 'VFQ'
        : /\b(vff|truefrench|vf2)\b/.test(l)
          ? 'VFF'
          : /\b(french|fran[cç]ais|vfi|vf)\b/.test(l)
            ? 'VF'
            : /\b(english|anglais|vo)\b/.test(l)
              ? 'VO'
              : null;
  return { res, format: fmt.join(' · ') || null, lang };
}
/** TMDB par le titre (et l'année si connue) — pour les fiches sans identifiant (animés). Gardé en mémoire. */
const titleIdCache = new Map();
async function tmdbIdByTitle(type, title, year) {
  const t = title.trim().slice(0, 200);
  if (!t || !tmdbKey()) return 0;
  const k = `${type}:${t.toLowerCase()}:${year || ''}`;
  if (titleIdCache.has(k)) return titleIdCache.get(k);
  const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const yearOf = (x) => Number(String((type === 'tv' ? x.first_air_date : x.release_date) || '').slice(0, 4)) || 0;
  const search = async (params) => {
    const r = await tmdbGet(`/search/${type}`, { query: t, include_adult: 'false', ...params }).catch(() => null);
    return (r && r.results) || [];
  };
  let list = year ? await search(type === 'tv' ? { first_air_date_year: String(year) } : { year: String(year) }) : [];
  if (!list.length) list = await search({});
  const want = norm(t);
  const same = (x) => [x.name, x.title, x.original_name, x.original_title].some((n) => norm(n) === want);
  const close = (x) => !year || Math.abs(yearOf(x) - year) <= 1;
  const hit = list.find((x) => same(x) && close(x)) || list.find(same) || list.find(close) || list[0];
  const id = hit ? Number(hit.id) || 0 : 0;
  if (id) titleIdCache.set(k, id);
  return id;
}

// ——— Vidéo à la demande de l'abonnement IPTV (Xtream) : première source du bouton « Streaming » ———
// Le catalogue (films + séries, avec leur identifiant TMDB) est relu une fois par jour. Si le titre y est, dans la qualité
// demandée, il est lu directement (par le VPN si l'abonnement y passe) ; sinon TorBox puis AllDebrid, comme avant.
// Compte de l'admin : son IPTV du serveur ; membre : l'abonnement rangé sur son compte (onglet IPTV).
// Abonnement à 1 connexion : si la Live TV ou une autre lecture l'occupe, on passe aux autres sources.
function vodAccountFor(user) {
  if (!user || !user.id) return null;
  const c = iptvCfg();
  if (c && iptvAllowed(user)) {
    const x = iptvXtreamFrom(c.url);
    if (x) return { key: `relay:${x.server}:${x.user}`, x, proxy: c.vpn === false ? null : String(c.proxy || process.env.IPTV_PROXY || 'http://gluetun:8888'), relay: true };
  }
  for (const src of liveSources[user.id] || []) {
    const x = iptvXtreamFrom(src.url);
    if (x) return { key: `user:${x.server}:${x.user}`, x, proxy: src.vpn ? userVpnProxy(user.id) : null, relay: false };
  }
  return null;
}
const vodCatalogs = new Map(); // clé du compte → { at, movies: Map tmdb → [...], series: Map tmdb → [...], loading }
const vodActive = new Map(); // clé du compte → lectures en cours
async function vodJson(acc, action, extra = '') {
  const api = `${acc.x.server}/player_api.php?username=${encodeURIComponent(acc.x.user)}&password=${encodeURIComponent(acc.x.pass)}&action=${action}${extra}`;
  const r = await iptvGet(api, {}, 0, acc.proxy);
  if (r.statusCode !== 200) {
    r.resume();
    throw new Error(iptvRefusal(r));
  }
  const chunks = [];
  for await (const c of r) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// Version dans une autre langue, marquée par le fournisseur (« DE - Fool Night », « |DE| », catégorie « GERMANY SERIES »…) :
// jamais donnée, sinon la lecture part en allemand alors qu'une autre source a la VF
const VOD_FOREIGN = /^\s*[|[(]?\s*(de|ger|en|eng|uk|us|es|esp|it|ita|pt|br|nl|pl|tr|ar|ru|ro|al|alb|ex-?yu|exyu|gr|se|dk|no|fi|hu|cz|sk|bg|hr|in|hi|ir|kr|jp|cn)\s*[|\])]?\s*[-:|]|\b(german|deutsch|germany|english|spanish|espa[nñ]ol|italian|italiano|portugu[eê]s|dutch|polish|turkish|t[uü]rk|arabic|russian|nordic|ex-?yu)\b/i;
const vodForeign = (name, cat) => !vodFrench(name, cat) && (VOD_FOREIGN.test(name || '') || VOD_FOREIGN.test(cat || ''));
const vodFrench = (name, cat) => /^\s*(fr|vf|vff|french)\b/i.test(name) || /\[(fr|vf)\]|\bfr\b|fran[cç]ais|french/i.test(cat || '');
function vodCatalog(acc) {
  const cur = vodCatalogs.get(acc.key);
  if (cur && cur.movies && Date.now() - cur.at < 24 * 3600e3) return Promise.resolve(cur);
  if (cur && cur.loading) return cur.loading;
  const loading = (async () => {
    const [mc, ms, sc, ss] = await Promise.all([
      vodJson(acc, 'get_vod_categories').catch(() => []),
      vodJson(acc, 'get_vod_streams'),
      vodJson(acc, 'get_series_categories').catch(() => []),
      vodJson(acc, 'get_series').catch(() => []),
    ]);
    const catName = (list) => new Map((Array.isArray(list) ? list : []).map((c) => [String(c.category_id), String(c.category_name || '')]));
    const mcat = catName(mc);
    const scat = catName(sc);
    const movies = new Map();
    for (const v of Array.isArray(ms) ? ms : []) {
      const tmdb = Number(v.tmdb || v.tmdb_id);
      if (!tmdb || v.is_adult == 1) continue;
      const cat = mcat.get(String(v.category_id)) || '';
      const name = String(v.name || '');
      const e = { id: v.stream_id, ext: String(v.container_extension || 'mkv').replace(/[^a-z0-9]/gi, '') || 'mkv', name, fr: vodFrench(name, cat), foreign: vodForeign(name, cat), res: streamLabels(`${name} ${cat}`).res };
      (movies.get(tmdb) || movies.set(tmdb, []).get(tmdb)).push(e);
    }
    const series = new Map();
    for (const v of Array.isArray(ss) ? ss : []) {
      const tmdb = Number(v.tmdb || v.tmdb_id);
      if (!tmdb) continue;
      const cat = scat.get(String(v.category_id)) || '';
      const name = String(v.name || '');
      (series.get(tmdb) || series.set(tmdb, []).get(tmdb)).push({ id: v.series_id, name, fr: vodFrench(name, cat), foreign: vodForeign(name, cat) });
    }
    const out = { at: Date.now(), movies, series, info: new Map() };
    vodCatalogs.set(acc.key, out);
    console.log(`IPTV : catalogue à la demande chargé (${movies.size} films, ${series.size} séries avec TMDB)`);
    return out;
  })();
  vodCatalogs.set(acc.key, { ...(cur || {}), loading });
  loading.catch((e) => {
    console.log(`IPTV : catalogue à la demande illisible (${e.message})`);
    vodCatalogs.set(acc.key, { ...(cur || {}), loading: null, at: cur?.at || 0 });
  });
  return loading;
}
// Catalogue de l'IPTV du serveur préparé au démarrage (le premier « Streaming » n'attend pas)
setTimeout(() => {
  const c = iptvCfg();
  const x = c && iptvXtreamFrom(c.url);
  if (x) vodCatalog({ key: `relay:${x.server}:${x.user}`, x, proxy: c.vpn === false ? null : String(c.proxy || process.env.IPTV_PROXY || 'http://gluetun:8888'), relay: true }).catch(() => {});
}, 60_000).unref?.();
/** Le titre dans l'abonnement, à la qualité voulue (2160 = 4K seulement ; sinon une version non 4K) → { url, name, res, ext } ou null. */
async function vodFind(acc, type, tmdbId, season, episode, quality, tried) {
  // Premier appel : le catalogue peut être long à lire ; on n'attend pas plus de 20 s (il continue en arrière-plan)
  const cat = await Promise.race([vodCatalog(acc), sleep(20000).then(() => null)]).catch((e) => (tried.push(`IPTV : ${e.message}`), null));
  if (!cat || !cat.movies) {
    tried.iptv = 'loading';
    return null;
  }
  const want4k = quality === 2160;
  const okRes = (res) => (want4k ? res === '4K' : res !== '4K');
  const { user: u, pass, server } = acc.x;
  if (type === 'movie') {
    const list = (cat.movies.get(tmdbId) || []).filter((e) => okRes(e.res) && !e.foreign).sort((a, b) => Number(b.fr) - Number(a.fr));
    const e = list[0];
    if (!e) return null;
    return { url: `${server}/movie/${encodeURIComponent(u)}/${encodeURIComponent(pass)}/${e.id}.${e.ext}`, name: e.name, res: e.res || '1080p', ext: e.ext, fr: e.fr };
  }
  // Séries : la qualité n'est connue que par le nom ; la 4K n'est donnée que si le nom le dit
  const shows = (cat.series.get(tmdbId) || []).filter((e) => !e.foreign && (want4k ? streamLabels(e.name).res === '4K' : streamLabels(e.name).res !== '4K')).sort((a, b) => Number(b.fr) - Number(a.fr));
  for (const sh of shows.slice(0, 3)) {
    let info = cat.info.get(sh.id);
    if (!info || Date.now() - info.at > 6 * 3600e3) {
      const j = await vodJson(acc, 'get_series_info', `&series_id=${sh.id}`).catch(() => null);
      info = { at: Date.now(), episodes: (j && j.episodes) || {} };
      cat.info.set(sh.id, info);
    }
    const eps = info.episodes[String(season)] || [];
    const ep = (Array.isArray(eps) ? eps : Object.values(eps)).find((x) => Number(x.episode_num) === Number(episode));
    if (ep && ep.id) {
      const ext = String(ep.container_extension || 'mkv').replace(/[^a-z0-9]/gi, '') || 'mkv';
      return { url: `${server}/series/${encodeURIComponent(u)}/${encodeURIComponent(pass)}/${ep.id}.${ext}`, name: `${sh.name} · S${season}E${episode}`, res: streamLabels(sh.name).res || '1080p', ext, fr: sh.fr };
    }
  }
  return null;
}
/** Abonnement occupé (1 connexion) : Live TV en cours sur le compte du serveur, ou une autre lecture à la demande. */
function vodBusy(acc) {
  if ((vodActive.get(acc.key) || 0) > 0) return true;
  return acc.relay && iptvStreams.size > 0;
}
/** Lien de lecture (par le serveur, jamais les identifiants IPTV) pour un titre trouvé dans l'abonnement. */
function vodLink(base, acc, hit, who) {
  const t = crypto.randomBytes(18).toString('hex');
  streamTokens.set(t, { url: hit.url, who, at: Date.now(), vod: { key: acc.key, proxy: acc.proxy } });
  return `${base}/watch/s/${t}/video.${hit.ext || 'mkv'}`;
}
/** Relais d'une vidéo à la demande, par morceaux (avance / retour rapide), par le VPN si l'abonnement y passe. */
async function vodRelay(st, req, res) {
  const key = st.vod.key;
  vodActive.set(key, (vodActive.get(key) || 0) + 1);
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    vodActive.set(key, Math.max(0, (vodActive.get(key) || 1) - 1));
  };
  res.on('close', release);
  try {
    const h = {};
    if (req.headers.range) h.Range = req.headers.range;
    // Le fournisseur renvoie d'abord vers son serveur vidéo : l'adresse finale est gardée, les morceaux suivants
    // (avance, retour, reprise du lecteur) y vont directement, sans refaire le détour à chaque fois
    let r = st.finalUrl ? await iptvGet(st.finalUrl, h, 0, st.vod.proxy).catch(() => null) : null;
    if (r && r.statusCode !== 200 && r.statusCode !== 206) {
      r.resume();
      r = null;
    }
    if (!r) {
      r = await iptvGet(st.url, h, 0, st.vod.proxy);
      if (r.finalUrl && r.finalUrl !== st.url) st.finalUrl = r.finalUrl;
    }
    if (r.statusCode !== 200 && r.statusCode !== 206) {
      r.resume();
      release();
      res.writeHead(r.statusCode === 404 ? 404 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(r.statusCode === 404 ? 'Vidéo introuvable chez le fournisseur IPTV' : iptvRefusal(r));
    }
    const out = { 'Content-Type': r.headers['content-type'] || 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    for (const k of ['content-length', 'content-range']) if (r.headers[k]) out[k] = r.headers[k];
    res.writeHead(r.statusCode, out);
    if (req.method === 'HEAD') {
      r.destroy();
      return res.end();
    }
    // Connexion coupée par le fournisseur en cours de route (5G, connexion reprise, pause) : on reprend au même octet,
    // sans que le lecteur le voie (avant : le relais s'arrêtait et le lecteur croyait le film fini)
    let start = 0;
    let end = null;
    const cr = /bytes (\d+)-(\d+)\//.exec(String(r.headers['content-range'] || ''));
    if (cr) (start = Number(cr[1])), (end = Number(cr[2]));
    else if (r.headers['content-length']) end = Number(r.headers['content-length']) - 1;
    let sent = 0;
    let tries = 0;
    let sinceRetry = 0;
    let closed = false;
    let cur = r;
    req.on('close', () => {
      closed = true;
      cur.destroy();
    });
    const feed = (up) => {
      cur = up;
      if (up.socket) up.socket.setTimeout(0);
      let fin = false;
      up.on('data', (c) => {
        sent += c.length;
        sinceRetry += c.length;
        if (sinceRetry > 4e6) tries = 0;
        if (!res.write(c)) {
          up.pause();
          res.once('drain', () => up.resume());
        }
      });
      const over = async () => {
        if (fin) return;
        fin = true;
        if (closed || res.writableEnded) return;
        if (end != null && start + sent <= end && tries < 4) {
          tries++;
          sinceRetry = 0;
          await new Promise((ok) => setTimeout(ok, 400 * tries));
          if (closed) return;
          const nx = await iptvGet(st.finalUrl || st.url, { Range: `bytes=${start + sent}-${end}` }, 0, st.vod.proxy).catch(() => null);
          if (nx && nx.statusCode === 206 && !closed) {
            console.log(`IPTV : flux coupé à ${Math.round((start + sent) / 1e6)} Mo, repris (essai ${tries})`);
            return feed(nx);
          }
          if (nx) nx.resume();
          console.log(`IPTV : flux coupé à ${Math.round((start + sent) / 1e6)} Mo, reprise impossible`);
        }
        res.end();
      };
      up.on('end', over);
      up.on('aborted', over);
      up.on('error', over);
      up.on('close', over);
    };
    feed(r);
  } catch (e) {
    release();
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`IPTV injoignable (${e.message})`);
  }
}

async function watchList(user, b) {
  const vodAcc = vodAccountFor(user);
  if (!user.admin && !vodAcc) throw new HttpError(403, 'Réservé à l’admin');
  const type = b.type === 'tv' || b.type === 'series' ? 'tv' : 'movie';
  let tmdbId = Number(b.tmdbId);
  // Lumio TV : la fiche peut ne connaître que l'identifiant IMDb
  if (!tmdbId && b.imdbId) tmdbId = Number((await resolveIds(type, { imdbId: String(b.imdbId) }).catch(() => ({}))).tmdbId) || 0;
  // Animés : la fiche peut n'avoir ni TMDB ni IMDb (kitsu:…, AniDB) → on cherche le titre (+ année) sur TMDB
  if (!tmdbId && b.title) tmdbId = await tmdbIdByTitle(type, String(b.title), Number(b.year) || 0);
  if (!tmdbId) throw new HttpError(400, 'Titre introuvable sur TMDB');
  const season = type === 'tv' ? Number(b.season) || 1 : null;
  const episode = type === 'tv' ? Number(b.episode) || 1 : null;
  const quality = Number(b.quality) === 2160 ? 2160 : 1080;
  const tried = [];
  // 1. Abonnement IPTV (vidéo à la demande) : trouvé dans la qualité voulue → lancé directement
  let iptvNote = null;
  if (vodAcc) {
    if (vodBusy(vodAcc)) (iptvNote = 'busy'), tried.push('IPTV occupée (Live TV en cours)');
    else {
      const hit = await vodFind(vodAcc, type, tmdbId, season, episode, quality, tried).catch((e) => (tried.push(`IPTV : ${e.message}`), null));
      iptvNote = hit ? null : tried.iptv || 'absent';
      console.log(`Streaming : « ${b.title || tmdbId} » ${hit ? `trouvé dans l'abonnement IPTV (${hit.name})` : iptvNote === 'loading' ? ': catalogue IPTV pas encore prêt' : `absent de l'abonnement IPTV en ${quality === 2160 ? '4K' : '1080p'}`}`);
      if (hit) {
        const id = crypto.randomBytes(6).toString('hex');
        watchPicks.set(id, { kind: 'iptv', hit, accKey: vodAcc.key, type, tmdbId, season, episode, at: Date.now() });
        return {
          quality,
          autoplay: id,
          sources: [{ id, service: 'IPTV', via: 'IPTV', direct: true, name: hit.name, quality: hit.res, res: hit.res, lang: hit.fr ? 'VF' : null, size: 0, origin: 'Abonnement IPTV' }],
          tried: [],
        };
      }
    }
  }
  if (!user.admin) return { quality, iptv: iptvNote, sources: [], tried: tried.length ? tried : [`pas dans ton abonnement IPTV en ${quality === 2160 ? '4K' : '1080p'}`] };
  const resOf = (q) => (/2160|4k|uhd/i.test(String(q || '')) ? 2160 : /1080/.test(String(q || '')) ? 1080 : /720/.test(String(q || '')) ? 720 : 0);
  // Sites WAStream : cherchés en même temps que les caches
  const sitesP = (async () => {
    if (!(secourUrl() && secourKey() && secourDebridKey())) return [];
    const ext = await tmdbGet(`/${type}/${tmdbId}/external_ids`).catch(() => null);
    if (!ext || !ext.imdb_id) return [];
    const q = type === 'movie' ? { imdb: ext.imdb_id, type: 'movie' } : { imdb: ext.imdb_id, type: 'series', season: String(season), episode: String(episode) };
    const f = await secour(`/lumio/links?${new URLSearchParams(q)}`, { timeout: 90000 }).catch((e) => (tried.push(`sites : ${e.message}`), null));
    return rankSecourLinks((f && f.links) || []).filter((l) => streamOn(secourSourceId(l.source)) && resOf(l.quality) === quality).slice(0, 12).map((l) => ({ l, type: q.type }));
  })();
  // Caches TorBox / AllDebrid
  const candKey = `${type}:${tmdbId}:${season}:${episode}:${quality}`;
  const prev = watchCandsCache.get(candKey);
  let cands = prev && Date.now() - prev.at < 30 * 60e3 ? prev.cands : null;
  if (!cands) {
    cands = await watchCands(type, tmdbId, season, episode, b.title, tried, quality).catch((e) => (tried.push(e.message), null));
    if (cands && cands.length) watchCandsCache.set(candKey, { at: Date.now(), cands });
  }
  const out = [];
  const add = (src) => {
    const id = crypto.randomBytes(6).toString('hex');
    watchPicks.set(id, { ...src.pick, type, tmdbId, season, episode, at: Date.now() });
    delete src.pick;
    out.push({ id, ...src });
  };
  const relInfo = (rel) => {
    const pz = autoParse(rel.title);
    const lb = streamLabels(rel.title);
    return { name: rel.title, quality: pz.resolution ? `${pz.resolution}p` : null, size: Number(rel.size) || 0, origin: rel.indexer || null, ...lb, res: lb.res || (pz.resolution === 2160 ? '4K' : pz.resolution ? `${pz.resolution}p` : null) };
  };
  if (cands && cands.length) {
    let tbHit = new Set();
    if (torboxKey() && streamOn('torbox') && Date.now() > torboxOffUntil) {
      try {
        const d = await tb('/torrents/checkcached', { query: { hash: cands.map((c) => c.hash).join(','), format: 'list', list_files: 'false' } });
        tbHit = new Set((Array.isArray(d) ? d.map((x) => x && x.hash) : Object.keys(d || {})).map((h) => String(h || '').toLowerCase()));
      } catch (e) {
        tried.push(`TorBox : ${e.message}`);
      }
    }
    for (const c of cands) if (tbHit.has(c.hash)) add({ service: 'TorBox', via: 'TorBox', direct: true, ...relInfo(c.rel), pick: { kind: 'torbox', hash: c.hash } });
    const rest = cands.filter((c) => !tbHit.has(c.hash));
    if (rest.length && secourDebridKey() && streamOn('alldebrid')) {
      try {
        const u = await ad('/v4/magnet/upload', { magnets: rest.map((c) => `magnet:?xt=urn:btih:${c.hash}`) });
        const ms = (u && u.magnets) || [];
        for (let i = 0; i < rest.length; i++) {
          const m = ms[i];
          if (!m || m.error || !m.id) continue;
          if (m.ready) add({ service: 'AllDebrid', via: 'AllDebrid', direct: true, ...relInfo(rest[i].rel), pick: { kind: 'alldebrid', hash: rest[i].hash } });
          await ad('/v4/magnet/delete', { id: m.id }).catch(() => {});
        }
      } catch (e) {
        tried.push(`AllDebrid : ${e.message}`);
      }
    }
  }
  for (const { l, type: lt } of await sitesP.catch(() => []))
    add({
      service: 'WAStream',
      direct: true,
      name: l.name || l.filename || [l.source, l.quality].filter(Boolean).join(' · '),
      quality: l.quality || null,
      language: l.language || null,
      size: Number(l.sizeBytes) || 0,
      origin: [l.source, l.hoster].filter(Boolean).join(' · ') || null,
      ...(() => {
        const lb = streamLabels(`${l.quality || ''} ${l.name || l.filename || ''}`, l.language);
        return { ...lb, res: lb.res || (resOf(l.quality) === 2160 ? '4K' : `${resOf(l.quality) || quality}p`) };
      })(),
      // Les liens des sites passent par AllDebrid
      via: 'AllDebrid',
      site: l.source || null,
      pick: { kind: 'site', link: { link: l.link, hoster: l.hoster, source: l.source, season: l.season, episode: l.episode, type: lt } },
    });
  for (const [k, v] of watchPicks) if (Date.now() - v.at > 30 * 60e3) watchPicks.delete(k);
  return { quality, iptv: iptvNote, sources: out, tried: out.length ? [] : tried };
}
/** Lien TorBox d'une source choisie dans la liste (Lumio TV, choix des sources). */
async function watchPickTorbox(e) {
  const { type, season, episode } = e;
  const c = await tb('/torrents/createtorrent', { method: 'POST', form: { magnet: `magnet:?xt=urn:btih:${e.hash}`, seed: 3, allow_zip: 'false' } });
  const id = c && c.torrent_id;
  if (!id) throw new Error('TorBox n’a pas pris le torrent');
  let t = null;
  for (let i = 0; i < 10; i++) {
    const l = await tb('/torrents/mylist', { query: { id, bypass_cache: 'true' } });
    t = Array.isArray(l) ? l.find((x) => String(x.id) === String(id)) : l;
    if (t && t.download_finished && Array.isArray(t.files) && t.files.length) break;
    await sleep(2000);
  }
  const file = watchPickVideo((t && t.files) || [], type, season, episode, (f) => f.name || f.short_name || '');
  if (!file) throw new Error('fichier vidéo introuvable dans le torrent');
  const url = await tb('/torrents/requestdl', { query: { token: torboxKey(), torrent_id: id, file_id: file.id } });
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('TorBox n’a pas donné de lien');
  return { url, service: 'torbox', name: file.name || null };
}
async function watchPickOpen(user, b) {
  const e = watchPicks.get(String(b.id || ''));
  if (!user.admin && !(e && e.kind === 'iptv')) throw new HttpError(403, 'Réservé à l’admin');
  if (!e) throw new HttpError(410, 'Liste trop ancienne : rouvre le choix des sources');
  if (e.kind === 'iptv') {
    const acc = vodAccountFor(user);
    if (!acc || acc.key !== e.accKey) throw new HttpError(403, 'Abonnement IPTV indisponible');
    if (vodBusy(acc)) throw new HttpError(409, 'Ton abonnement IPTV est occupé (Live TV en cours) : choisis une autre source');
    return { url: vodLink(b._base || publicUrl(), acc, e.hit, user.name), service: 'iptv', name: e.hit.name };
  }
  const { type, season, episode } = e;
  if (e.kind === 'torbox') {
    // TorBox refuse (forfait gratuit sans API…) : mis de côté pour que les listes suivantes proposent AllDebrid en premier
    try {
      return await watchPickTorbox(e);
    } catch (err) {
      const msg = String((err && err.message) || err);
      torboxOffUntil = Date.now() + (/plan|upgrade|paid|subscription/i.test(msg) ? 6 * 3600e3 : 10 * 60e3);
      console.log(`Streaming : TorBox refuse (${msg.replace(/^TorBox : /, '')}), mis de côté`);
      throw err;
    }
  }
  if (e.kind === 'alldebrid') {
    const u = await ad('/v4/magnet/upload', { magnets: [`magnet:?xt=urn:btih:${e.hash}`] });
    const m = u && u.magnets && u.magnets[0];
    if (!m || !m.id || !m.ready) throw new Error('plus dans le cache AllDebrid');
    const f = await ad('/v4/magnet/files', { id: [m.id] });
    const mm = f.magnets && f.magnets[0];
    const file = watchPickVideo(flattenFiles(mm && mm.files), type, season, episode, (x) => x.rel || '');
    if (!file) throw new Error('fichier vidéo introuvable dans le torrent');
    const direct = await unlockLink(file.link, {});
    return { url: direct.url, service: 'alldebrid', name: file.rel || null };
  }
  const r = await secour('/lumio/resolve', { method: 'POST', body: e.link, timeout: 120000 });
  if (!r || !r.url) throw new Error('le site n’a pas donné de lien');
  return { url: r.url, service: 'alldebrid', source: e.link.source || null, hoster: e.link.hoster || null, name: fileNameFromUrl(r.url) || null };
}

const watchCandsCache = new Map();
/** TorBox mis de côté jusqu'à cette date (refus du forfait, panne) : le streaming passe directement par AllDebrid. */
let torboxOffUntil = 0;
async function watchFind(type, tmdbId, season, episode, title, tried, quality = null, first = 'torbox') {
  if (!streamOn('torbox') && !streamOn('alldebrid')) return null;
  // Versions trouvées sur les sites gardées 30 min (la recherche est l'étape la plus longue)
  const candKey = `${type}:${tmdbId}:${season}:${episode}:${quality || ''}`;
  const prev = watchCandsCache.get(candKey);
  let cands = prev && Date.now() - prev.at < 30 * 60e3 ? prev.cands : null;
  if (!cands) {
    cands = await watchCands(type, tmdbId, season, episode, title, tried, quality);
    if (cands && cands.length) watchCandsCache.set(candKey, { at: Date.now(), cands });
  }
  if (!cands) return null;
  const tryTorbox = async () => {
  if (torboxKey() && streamOn('torbox') && Date.now() > torboxOffUntil) {
    try {
      const d = await tb('/torrents/checkcached', { query: { hash: cands.map((c) => c.hash).join(','), format: 'list', list_files: 'false' } });
      const cached = new Set((Array.isArray(d) ? d.map((x) => x && x.hash) : Object.keys(d || {})).map((h) => String(h || '').toLowerCase()));
      const hit = cands.find((c) => cached.has(c.hash));
      if (hit) return { ...hit, via: 'torbox' };
    } catch (e) {
      tried.push(`TorBox : ${e.message}`);
    }
  }
  return null;
  };
  // AllDebrid : les empreintes sont proposées, celles qui ne sont pas prêtes tout de suite sont retirées aussitôt
  const tryAlldebrid = async () => {
  if (secourDebridKey() && streamOn('alldebrid')) {
    try {
      const u = await ad('/v4/magnet/upload', { magnets: cands.map((c) => `magnet:?xt=urn:btih:${c.hash}`) });
      const ms = (u && u.magnets) || [];
      let hit = null;
      for (let i = 0; i < cands.length; i++) {
        const m = ms[i];
        if (!m || m.error || !m.id) continue;
        if (m.ready && !hit) hit = { ...cands[i], via: 'alldebrid', adId: m.id };
        else await ad('/v4/magnet/delete', { id: m.id }).catch(() => {});
      }
      if (hit) return hit;
    } catch (e) {
      tried.push(`AllDebrid : ${e.message}`);
    }
  }
  return null;
  };
  // Ordre : TorBox puis AllDebrid (admin, lien direct), ou AllDebrid puis TorBox (membres, relayé par le serveur)
  for (const f of first === 'alldebrid' ? [tryAlldebrid, tryTorbox] : [tryTorbox, tryAlldebrid]) {
    const hit = await f();
    if (hit) return hit;
  }
  tried.push(`${cands.length} version(s) du site, aucune dans le cache ${[torboxKey() ? 'TorBox' : null, secourDebridKey() ? 'AllDebrid' : null].filter(Boolean).join(' ni ')}`);
  return null;
}
/** Menu « Streaming » : pour chaque qualité, d'où le flux peut venir (TorBox direct, AllDebrid relayé, Wawacity relayé).
 *  Rien n'est gardé chez AllDebrid : les empreintes proposées sont retirées aussitôt. Résultat gardé 15 min. */
const probeCache = new Map();
async function watchProbe(user, b) {
  const type = b.type === 'tv' ? 'tv' : 'movie';
  const tmdbId = Number(b.tmdbId);
  if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
  if (!user.admin && config.watchMembers === false) throw new HttpError(403, 'Streaming réservé à l’admin');
  const season = type === 'tv' ? Number(b.season) || 1 : null;
  const episode = type === 'tv' ? Number(b.episode) || 1 : null;
  const ck = `${type}:${tmdbId}:${season}:${episode}`;
  const hit = probeCache.get(ck);
  if (hit && Date.now() - hit.at < 15 * 60e3) return hit.out;
  const out = {};
  const qualities = [1080, 720];
  // Wawacity : une seule recherche pour toutes les qualités
  let wawa = [];
  if (secourUrl() && secourKey() && secourDebridKey()) {
    try {
      const ext = await tmdbGet(`/${type}/${tmdbId}/external_ids`).catch(() => null);
      if (ext && ext.imdb_id) {
        const q = type === 'movie' ? { imdb: ext.imdb_id, type: 'movie' } : { imdb: ext.imdb_id, type: 'series', season: String(season), episode: String(episode) };
        const f = await secour(`/lumio/links?${new URLSearchParams(q)}`, { timeout: 90000 });
        wawa = ((f && f.links) || []).filter((l) => /wawa/i.test(String(l.source || '')));
      }
    } catch {}
  }
  const resOf = (l) => (/2160|4k|uhd/i.test(String(l.quality || '')) ? 2160 : /1080/.test(String(l.quality || '')) ? 1080 : /720/.test(String(l.quality || '')) ? 720 : 0);
  for (const q of qualities) {
    const r0 = { torbox: false, alldebrid: false, wawacity: wawa.some((l) => resOf(l) === q) };
    const cands = await watchCands(type, tmdbId, season, episode, b.title, [], q).catch(() => null);
    if (cands && cands.length) {
      if (torboxKey() && Date.now() > torboxOffUntil) {
        try {
          const d = await tb('/torrents/checkcached', { query: { hash: cands.map((c) => c.hash).join(','), format: 'list', list_files: 'false' } });
          const cached = new Set((Array.isArray(d) ? d.map((x) => x && x.hash) : Object.keys(d || {})).map((h) => String(h || '').toLowerCase()));
          r0.torbox = cands.some((c) => cached.has(c.hash));
        } catch {}
      }
      if (secourDebridKey()) {
        try {
          const u = await ad('/v4/magnet/upload', { magnets: cands.map((c) => `magnet:?xt=urn:btih:${c.hash}`) });
          for (const m of (u && u.magnets) || []) {
            if (m && m.ready) r0.alldebrid = true;
            if (m && m.id) await ad('/v4/magnet/delete', { id: m.id }).catch(() => {});
          }
        } catch {}
      }
    }
    out[q] = r0;
  }
  probeCache.set(ck, { at: Date.now(), out });
  if (probeCache.size > 300) probeCache.delete(probeCache.keys().next().value);
  return out;
}
/** Le bon fichier vidéo d'une liste (le plus gros ; pour une série, celui de l'épisode). */
function watchPickVideo(files, type, season, episode, nameOf) {
  const videos = files.filter((f) => VIDEO_EXT.test(nameOf(f)) && !/\bsample\b/i.test(nameOf(f))).sort((x, y) => (Number(y.size) || 0) - (Number(x.size) || 0));
  if (type !== 'tv' || videos.length < 2) return videos[0] || null;
  return (
    videos.find((f) => {
      const pz = autoParse(String(nameOf(f)).split('/').pop());
      return pz.episode != null && (pz.season == null || pz.season === season) && episode >= pz.episode && episode <= (pz.episodeEnd || pz.episode);
    }) || null
  );
}
/** Demande d'un membre en attente : une version du site est-elle dans le cache TorBox / AllDebrid ? Si oui, demande validée toute seule et
 *  Lumio Auto prend exactement cette version, par le cache, puis la partage. Sinon elle attend l'admin. Série : saison demandée, épisode 1
 *  (ou pack de la saison) comme témoin. */
async function familyCacheCheck(r) {
  if (!autoOn() || !(torboxKey() || secourDebridKey())) return;
  const tried = [];
  const season = r.type === 'tv' ? (r.seasons || [])[0] || 1 : null;
  const hit = await watchFind(r.type, r.tmdbId, season, r.type === 'tv' ? 1 : null, r.title, tried);
  if (!hit || r.status !== RequestStatus.PENDING) {
    if (!hit) console.log(`Demande « ${r.title} » de ${r.requestedBy.name} : rien en cache (${tried.slice(-1)[0] || '?'}), elle attend l'admin`);
    return;
  }
  watchPrefer.set(`${r.type}:${r.tmdbId}`, { guid: hit.rel.guid, hash: hit.hash, at: Date.now() });
  r.cacheHit = hit.via;
  await approveRequest({ id: 'lumio', name: `Cache ${hit.via === 'torbox' ? 'TorBox' : 'AllDebrid'}` }, r, {});
  saveRequests();
  console.log(`Demande « ${r.title} » de ${r.requestedBy.name} validée toute seule : en cache ${hit.via} (${hit.rel.title})`);
  notify({ title: '✅ Demande validée toute seule', message: `${r.title} (${r.requestedBy.name}) : en cache ${hit.via === 'torbox' ? 'TorBox' : 'AllDebrid'}, rien de compté sur le site`, tags: ['white_check_mark'], click: 'lumio://auto' }).catch(() => {});
}
/** Titre demandé par un membre de la famille : toujours le cache d'abord (quel que soit le ratio), sinon torrent normal. */
const itemFamily = (item) => (item.requestIds || []).some((id) => (requests.find((x) => x.id === id) || {}).family);
/** Streaming en dernier recours : liens Wawacity (Lumio Secour), le premier qu'AllDebrid arrive à ouvrir (3 essais au plus). */
async function watchWawacity(type, tmdbId, season, episode, quality = null) {
  const kind = type === 'movie' ? 'movie' : 'tv';
  const ext = await tmdbGet(`/${kind}/${tmdbId}/external_ids`).catch(() => null);
  const imdb = ext && ext.imdb_id;
  if (!imdb) throw new Error('identifiant IMDb introuvable');
  const query = type === 'movie' ? { imdb, type: 'movie' } : { imdb, type: 'series', season: String(season), episode: String(episode) };
  const found = await secour(`/lumio/links?${new URLSearchParams(query)}`, { timeout: 90000 });
  const resOf = (l) => (/2160|4k|uhd/i.test(String(l.quality || '')) ? 2160 : /1080/.test(String(l.quality || '')) ? 1080 : /720/.test(String(l.quality || '')) ? 720 : 0);
  // Toutes les sources du moteur (fork de WAStream) : Wawacity d'abord, puis les autres sites
  const all = rankSecourLinks((found && found.links) || []).filter((l) => streamOn(secourSourceId(l.source)) && (quality ? resOf(l) === quality : resOf(l) !== 2160));
  const links = [...all.filter((l) => /wawa/i.test(String(l.source || ''))), ...all.filter((l) => !/wawa/i.test(String(l.source || '')))].slice(0, 5);
  for (const l of links) {
    try {
      const r = await secour('/lumio/resolve', { method: 'POST', body: { link: l.link, hoster: l.hoster, source: l.source, season: l.season, episode: l.episode, type: query.type }, timeout: 120000 });
      if (r && r.url) return { url: r.url, name: fileNameFromUrl(r.url) || `${tmdbId}.mkv`, size: Number(l.sizeBytes) || 0, hoster: [l.source, l.hoster].filter(Boolean).join(' · ') || null, quality: l.quality, language: l.language };
    } catch (e) {
      console.log(`Lire : lien Wawacity ${l.hoster || '?'} en échec (${e.message})`);
    }
  }
  return null;
}
/** Le film / l'épisode est-il déjà sur Jellyfin ? */
async function watchPresent(type, tmdbId, season, episode) {
  const item = findItem(type, tmdbId) || { type, tmdbId };
  if (type === 'movie') return movieInJellyfin(item);
  const { have } = await jfSeriesEpisodes(item);
  return have.has(`${season}:${episode}`);
}
// Version regardée en streaming : Lumio Auto prend ensuite exactement ce torrent, par le cache (rien de compté), puis le partage
const watchPrefer = new Map();
const watchPreferOf = (item) => {
  const p0 = watchPrefer.get(`${item.type}:${item.tmdbId}`);
  return p0 && Date.now() - p0.at < 3 * 86400e3 ? p0 : null;
};

// ——— Calendrier : radar des sorties VOD d'amtVOD (amtvod.fr, addon Stremio) ———
// Les catalogues de l'addon (« Disponible en VOD », « Sorties VOD confirmées », « Au cinéma & prédictions ») sont relus
// toutes les heures et renvoyés à l'appli, avec le numéro TMDB de chaque film pour ouvrir sa fiche.
// Adresse de l'addon : config.radarUrl (manifest.json), amtvod.fr par défaut.
const RADAR_DEFAULT = 'https://amtvod.fr/addon/manifest.json';
let radarCache = null;
let radarBusy = null;
const radarTmdb = new Map(); // tt… → numéro TMDB
function radarStatusOf(cat) {
  const t = `${cat.id || ''} ${cat.name || ''}`;
  if (/dispo|available|vod[-_ ]?ready/i.test(t) && !/confirm|pr[ée]vu|upcoming/i.test(t)) return 'available';
  if (/confirm|upcoming|sorties?[-_ ]?vod|date/i.test(t) && !/cin[ée]/i.test(t)) return 'confirmed';
  if (/cin[ée]|theat|pr[ée]dict/i.test(t)) return 'cinema';
  return 'other';
}
async function radarTmdbId(meta) {
  const m = String(meta.id || '').match(/^tmdb:(\d+)/) || String(meta.moviedb_id || '').match(/^(\d+)$/);
  if (m) return Number(m[1]);
  const imdb = String(meta.imdb_id || meta.id || '').match(/tt\d{5,}/);
  if (!imdb) return null;
  if (radarTmdb.has(imdb[0])) return radarTmdb.get(imdb[0]);
  const f = await tmdbGet(`/find/${imdb[0]}`, { external_source: 'imdb_id' }).catch(() => null);
  const hit = f && ((f.movie_results || [])[0] || (f.tv_results || [])[0]);
  const id = hit ? hit.id : null;
  radarTmdb.set(imdb[0], id);
  return id;
}
// ——— Sortie d'un titre : déjà sorti (« Télécharger ») ou pas encore (« Demander », avec la date) ———
// Le calendrier (radar amtVOD) passe d'abord, puis les dates TMDB (sortie numérique en France, sinon aux États-Unis, sinon cinéma).
const releaseCache = new Map(); // "movie:603" → { v, at }
const releaseDay = (s) => {
  const d = s ? new Date(String(s).slice(0, 10) + 'T12:00:00Z') : null;
  return d && !isNaN(d) ? d : null;
};
const releaseFr = (d) => d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
async function releaseTmdb(type, tmdbId) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (type === 'tv') {
    const d = await tmdbGet(`/tv/${tmdbId}`);
    const first = releaseDay(d && d.first_air_date);
    if (!first) return { state: 'upcoming', label: 'Date de diffusion pas encore annoncée', date: null };
    if (first >= today) return { state: 'upcoming', label: `Première diffusion le ${releaseFr(first)}`, date: first.toISOString().slice(0, 10) };
    return { state: 'released', label: null, date: first.toISOString().slice(0, 10) };
  }
  const d = await tmdbGet(`/movie/${tmdbId}`, { append_to_response: 'release_dates' });
  const results = (d && d.release_dates && d.release_dates.results) || [];
  const pick = (country, types) =>
    (results.find((r) => r.iso_3166_1 === country)?.release_dates || [])
      .filter((x) => types.includes(x.type))
      .map((x) => releaseDay(x.release_date))
      .filter(Boolean)
      .sort((a, b) => a - b)[0] || null;
  const digitalFr = pick('FR', [4]);
  const digital = digitalFr || pick('US', [4]);
  if (digital && digital >= today)
    return { state: 'upcoming', label: `Sortie numérique le ${releaseFr(digital)}${digitalFr ? '' : ' (date US)'}`, date: digital.toISOString().slice(0, 10) };
  if (digital) return { state: 'released', label: null, date: digital.toISOString().slice(0, 10) };
  // Déjà sorti en numérique ou en physique quelque part
  if (results.some((r) => r.release_dates.some((x) => (x.type === 4 || x.type === 5) && (releaseDay(x.release_date) || today) < today))) return { state: 'released', label: null, date: null };
  const cinema = pick('FR', [2, 3]) || releaseDay(d && d.release_date);
  if (!cinema) return { state: 'upcoming', label: 'Date de sortie pas encore annoncée', date: null };
  if (cinema >= today) return { state: 'upcoming', label: `Au cinéma le ${releaseFr(cinema)}`, date: cinema.toISOString().slice(0, 10) };
  // Sorti au cinéma il y a moins de 4 mois, sans date numérique : encore en salle
  if (today - cinema < 120 * 86400e3) return { state: 'upcoming', label: 'Au cinéma · sortie numérique pas encore annoncée', date: cinema.toISOString().slice(0, 10) };
  return { state: 'released', label: null, date: cinema.toISOString().slice(0, 10) };
}
async function releaseInfo(type, tmdbId) {
  const k = `${type}:${tmdbId}`;
  const hit = releaseCache.get(k);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.v;
  // Calendrier : on n'attend pas son chargement (il se prépare pour la prochaine fois)
  if (!radarCache) radarLoad().catch(() => {});
  let fromRadar = null;
  const rank = { available: 3, confirmed: 2, cinema: 1 };
  for (const sec of (radarCache && radarCache.sections) || []) {
    const it = (sec.items || []).find((i) => i.tmdbId === tmdbId && i.type === type);
    if (it && rank[sec.status] && (!fromRadar || rank[sec.status] > rank[fromRadar.status])) fromRadar = { status: sec.status, info: it.releaseInfo };
  }
  const tm = await releaseTmdb(type, tmdbId).catch(() => null);
  let v;
  if (fromRadar && fromRadar.status === 'available') v = { state: 'released', label: null, date: tm && tm.date, source: 'calendrier' };
  else if (fromRadar && fromRadar.status === 'confirmed')
    v = { state: 'upcoming', label: tm && tm.state === 'upcoming' && /numérique/.test(tm.label || '') ? tm.label : `Sortie numérique${fromRadar.info ? ` : ${fromRadar.info}` : ' confirmée'}`, date: tm && tm.date, source: 'calendrier' };
  else if (fromRadar && fromRadar.status === 'cinema')
    v = { state: 'upcoming', label: tm && tm.state === 'upcoming' ? tm.label : 'Au cinéma · sortie numérique pas encore annoncée', date: tm && tm.date, source: 'calendrier' };
  else if (tm) v = { ...tm, source: 'tmdb' };
  else v = { state: 'released', label: null, date: null, source: 'inconnu' };
  releaseCache.set(k, { v, at: Date.now() });
  return v;
}

async function radarLoad(force = false) {
  if (!force && radarCache && Date.now() - radarCache.at < 3600e3) return radarCache;
  if (radarBusy) return radarBusy;
  radarBusy = (async () => {
    const manifestUrl = String(config.radarUrl || RADAR_DEFAULT);
    const base = manifestUrl.replace(/\/manifest\.json(\?.*)?$/, '');
    const get = async (u) => {
      const r = await fetch(u, { headers: { 'User-Agent': 'Lumio', Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`amtVOD : HTTP ${r.status}`);
      return r.json();
    };
    const man = await get(manifestUrl);
    const cats = (man.catalogs || []).filter((c) => !(c.extra || []).some((e) => e && e.isRequired) && !(c.extraRequired || []).length);
    const sections = [];
    for (const c of cats) {
      try {
        const j = await get(`${base}/catalog/${encodeURIComponent(c.type)}/${encodeURIComponent(c.id)}.json`);
        const items = [];
        for (const m of (j.metas || []).slice(0, 120)) {
          items.push({
            id: String(m.id || ''),
            type: m.type === 'series' ? 'tv' : 'movie',
            tmdbId: await radarTmdbId(m).catch(() => null),
            name: String(m.name || '').trim(),
            poster: m.poster || null,
            background: m.background || null,
            releaseInfo: m.releaseInfo != null ? String(m.releaseInfo) : null,
            description: m.description ? String(m.description).trim().slice(0, 600) : null,
            genres: Array.isArray(m.genres) ? m.genres.slice(0, 3) : [],
            badges: Array.isArray(m.links) ? m.links.filter((l) => l && l.name && /badge|statut|status|langue|audio|qualit/i.test(String(l.category || ''))).map((l) => String(l.name)).slice(0, 6) : [],
          });
        }
        sections.push({ id: c.id, name: c.name || c.id, status: radarStatusOf(c), items });
      } catch (e) {
        sections.push({ id: c.id, name: c.name || c.id, status: radarStatusOf(c), items: [], error: e.message });
      }
    }
    radarCache = { at: Date.now(), source: man.name || 'amtVOD', sections, error: null };
    return radarCache;
  })()
    .catch((e) => {
      radarCache = { at: Date.now() - 3000e3, source: 'amtVOD', sections: (radarCache && radarCache.sections) || [], error: e.message };
      return radarCache;
    })
    .finally(() => (radarBusy = null));
  return radarBusy;
}


// ——— Recherche tolérante aux fautes (Lumio TV ; même méthode que l'appli, src/lib/smart-search.ts) ———
const sNorm = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function sSimilar(a, b) {
  const x = sNorm(a).replace(/ /g, '');
  const y = sNorm(b).replace(/ /g, '');
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (y.startsWith(x) || x.startsWith(y)) return (0.9 * Math.min(x.length, y.length)) / Math.max(x.length, y.length) + 0.1;
  const pairs = (t) => {
    const m = new Map();
    for (let i = 0; i < t.length - 1; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) || 0) + 1);
    return m;
  };
  const px = pairs(x);
  const py = pairs(y);
  let inter = 0;
  for (const [k, n] of px) inter += Math.min(n, py.get(k) || 0);
  return (2 * inter) / (x.length - 1 + y.length - 1 || 1);
}
function sTitleScore(q, r) {
  const n = sNorm(q).split(' ').length;
  const head = (t) => sNorm(t).split(' ').slice(0, n).join(' ');
  return Math.max(...[r.title || r.name || '', r.original_title || r.original_name || ''].flatMap((t) => [sSimilar(q, t), sSimilar(q, head(t)) * 0.95]));
}
function sVariants(q) {
  const words = sNorm(q).split(' ').filter(Boolean);
  const cut = (w) => (w.length <= 3 ? w : w.slice(0, Math.max(3, Math.ceil(w.length * 0.55))));
  const out = new Set([words.map(cut).join(' ')]);
  for (const w of words.filter((w) => w.length >= 5).sort((a, b) => b.length - a.length).slice(0, 2)) out.add(cut(w));
  out.add(words.map((w) => w.replace(/(.)\1+/g, '$1')).join(' '));
  out.delete(sNorm(q));
  return [...out].filter((v) => v.length >= 3).slice(0, 4);
}
async function smartTmdbSearch(type, query, page) {
  const run = (qq) => tmdbGet(`/search/${type}`, { query: qq, include_adult: 'false', page }).then((d) => (d && d.results) || []);
  const first = await run(query);
  if (String(page) !== '1') return first;
  const best = first.reduce((m, r) => Math.max(m, sTitleScore(query, r)), 0);
  if (sNorm(query).length < 4 || (first.length >= 3 && best >= 0.7)) return first;
  const more = (await Promise.all(sVariants(query).map((v) => run(v).catch(() => [])))).flat();
  const seen = new Set();
  const all = [];
  for (const r of [...first, ...more]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    all.push({ r, score: sTitleScore(query, r) + Math.min(0.15, Math.log10(1 + (r.popularity || 0)) / 20) });
  }
  return all.filter((x) => x.score >= 0.4 || first.includes(x.r)).sort((a, b) => b.score - a.score).map((x) => x.r);
}

// Même épisode demandé deux fois (préparation en avance puis « Lire », ou téléphone puis TV) : une seule recherche
const watchInflight = new Map();
function watchNow(user, b) {
  const k = `${user.id}:${b.type}:${b.tmdbId}:${b.season || ''}:${b.episode || ''}:${b.quality || ''}`;
  if (watchInflight.has(k)) return watchInflight.get(k);
  const pr = watchNowRun(user, b).finally(() => setTimeout(() => watchInflight.delete(k), 1000));
  watchInflight.set(k, pr);
  return pr;
}
async function watchNowRun(user, b) {
  // Abonnement IPTV (vidéo à la demande) : première source, pour l'admin comme pour un membre qui a le sien
  const vodAcc = vodAccountFor(user);
  if (vodAcc && Number(b.tmdbId)) {
    const vt = b.type === 'tv' || b.type === 'series' ? 'tv' : 'movie';
    const vq = Number(b.quality) === 2160 ? 2160 : 1080;
    const vs = vt === 'tv' ? Number(b.season) || 1 : null;
    const ve = vt === 'tv' ? Number(b.episode) || 1 : null;
    const hit = vodBusy(vodAcc) ? null : await vodFind(vodAcc, vt, Number(b.tmdbId), vs, ve, vq, []).catch(() => null);
    if (hit) {
      console.log(`Lire en streaming : « ${b.title || b.tmdbId} » pour ${user.name} (abonnement IPTV)`);
      return { url: vodLink(b._base || publicUrl(), vodAcc, hit, user.name), service: 'iptv', name: hit.name, quality: hit.res, ...(await watchResume(user, vt, Number(b.tmdbId), vs, ve)) };
    }
  }
  if (STREAMING_REMOVED && !(user && user.admin)) throw new HttpError(400, 'Le streaming a été retiré de Lumio : télécharge ou demande le titre depuis sa fiche.');
  if (config.watchNow === false) throw new HttpError(400, 'Le bouton « Lire » des titres absents est coupé sur le serveur');
  const type = b.type === 'tv' || b.type === 'series' ? 'tv' : 'movie';
  const tmdbId = Number(b.tmdbId);
  if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
  const season = type === 'tv' ? Number(b.season) || 1 : null;
  const episode = type === 'tv' ? Number(b.episode) || 1 : null;
  // Membres : streaming ouvert sauf si l'admin l'a coupé (config.watchMembers = false)
  if (!user.admin && config.watchMembers === false) throw new HttpError(403, 'Le streaming est réservé à l’admin : utilise « Demander ».');
  const member = !user.admin;
  // Streaming : 1080p ou 720p (la 4K est retirée, trop lourde à relayer)
  // Streaming : 720p, 1080p ou 4K (la 4K est proposée par l'appli : membres via le serveur, admin à la maison)
  const quality = [2160, 1080, 720].includes(Number(b.quality)) ? Number(b.quality) : null;
  const qLabel = quality ? (quality === 2160 ? '4K' : `${quality}p`) : null;
  // Déjà sur Jellyfin (streaming choisi pour une autre qualité) : rien à télécharger en arrière-plan
  const present = await watchPresent(type, tmdbId, season, episode).catch(() => false);
  // « Lire » d'un titre absent : le streaming démarre et le titre est demandé en même temps (cache d'abord, comme toujours)
  // Séries en streaming (« Continuer », liste d'épisodes) : rien ne se télécharge, sauf si on choisit « Télécharger »
  const dlOf = (streamed) => (present ? Promise.resolve({ state: 'already' }) : b.streamOnly ? Promise.resolve({ state: 'skipped' }) : watchDownload(user, b, type, tmdbId, season, streamed));
  const ck = `${type}:${tmdbId}:${season}:${episode}:${quality || ''}`;
  // Lien gardé illisible dans le lecteur (expiré, hébergeur mort) : l'appli redemande avec « fresh » → on en cherche un neuf
  if (b.fresh) {
    watchCache.delete(ck);
    console.log(`Streaming : lien illisible signalé (${type} ${tmdbId}${type === 'tv' ? ` S${season}E${episode}` : ''}), recherche d'un nouveau`);
  }
  let cachedOut = watchCache.get(ck);
  // Lien gardé : vérifié avant d'être redonné (expiré, hébergeur en panne → on en cherche un neuf) —
  // vaut pour toutes les applis (téléphone, Lumio TV) sans qu'elles aient à le signaler
  if (cachedOut && Date.now() - cachedOut.at < 3 * 60 * 60e3 && /^https?:\/\//.test(cachedOut.out.url) && !cachedOut.out.url.includes('/watch/s/') && !cachedOut.out.hls) {
    const alive = await fetch(cachedOut.out.url, { headers: { Range: 'bytes=0-0', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(6000), redirect: 'follow' })
      .then((r) => (r.body?.cancel?.().catch(() => {}), r.status < 400))
      .catch(() => false);
    if (!alive) {
      watchCache.delete(ck);
      cachedOut = null;
      console.log(`Streaming : lien gardé mort (${type} ${tmdbId}${type === 'tv' ? ` S${season}E${episode}` : ''}), recherche d'un nouveau`);
    }
  }
  // Même épisode déjà trouvé (préparé à l'ouverture de la fiche, autre appareil, autre membre) : même lien pendant 3 h
  if (cachedOut && Date.now() - cachedOut.at < 3 * 60 * 60e3) return { ...cachedOut.out, ...(await watchResume(user, type, tmdbId, season, episode)), download: await dlOf(true) };
  const tried = [];
  let out = null;
  try {
    if (!watchCacheOn()) throw new Error('streaming pas configuré sur le serveur (clé TorBox ou AllDebrid)');
    // Tout le monde : TorBox d'abord (lien direct, rapide, ne passe pas par la connexion de la maison), puis AllDebrid relayé
    void member;
    // Les sites WAStream (Wawacity…) sont cherchés EN MÊME TEMPS que les caches : s'il n'y a rien en cache,
    // leur lien est déjà prêt (avant : cherché seulement après l'échec des caches → bien plus long)
    const wawaP =
      !out && secourUrl() && secourKey() && secourDebridKey()
        ? watchWawacity(type, tmdbId, season, episode, quality).then(
            (w) => ({ w }),
            (e) => ({ e })
          )
        : null;
    let hit = out ? null : await watchFind(type, tmdbId, season, episode, b.title, tried, quality, 'torbox');
    if (hit && hit.via === 'torbox') {
      try {
      const c = await tb('/torrents/createtorrent', { method: 'POST', form: { magnet: `magnet:?xt=urn:btih:${hit.hash}`, seed: 3, allow_zip: 'false' } });
      const id = c && c.torrent_id;
      if (!id) throw new Error('TorBox n’a pas pris le torrent');
      let t = null;
      for (let i = 0; i < 10; i++) {
        const l = await tb('/torrents/mylist', { query: { id, bypass_cache: 'true' } });
        t = Array.isArray(l) ? l.find((x) => String(x.id) === String(id)) : l;
        if (t && t.download_finished && Array.isArray(t.files) && t.files.length) break;
        await sleep(2000);
      }
      const file = watchPickVideo((t && t.files) || [], type, season, episode, (f) => f.name || f.short_name || '');
      if (!file) throw new Error('fichier vidéo introuvable dans le torrent');
      const url = await tb('/torrents/requestdl', { query: { token: torboxKey(), torrent_id: id, file_id: file.id } });
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('TorBox n’a pas donné de lien');
      out = { url, service: 'torbox', sizeBytes: Number(file.size) || 0 };
      } catch (e) {
        // TorBox refuse (forfait gratuit sans API, panne…) : on passe tout de suite à AllDebrid au lieu de tout abandonner,
        // et TorBox est mis de côté (6 h si c'est le forfait, 10 min sinon) pour ne plus faire attendre
        const msg = String((e && e.message) || e).replace(/^TorBox : /, '');
        tried.push(`TorBox : ${msg}`);
        torboxOffUntil = Date.now() + (/plan|upgrade|paid|subscription/i.test(msg) ? 6 * 3600e3 : 10 * 60e3);
        console.log(`Streaming : TorBox refuse (${msg}), on passe à AllDebrid`);
        hit = await watchFind(type, tmdbId, season, episode, b.title, tried, quality, 'alldebrid');
      }
    }
    if (!out && hit && hit.via === 'alldebrid') {
      try {
      const f = await ad('/v4/magnet/files', { id: [hit.adId] });
      const mm = f.magnets && f.magnets[0];
      const file = watchPickVideo(flattenFiles(mm && mm.files), type, season, episode, (x) => x.rel || '');
      if (!file) throw new Error('fichier vidéo introuvable dans le torrent');
      const direct = await unlockLink(file.link, {});
      if (!b._base) throw new Error('adresse du serveur inconnue');
      // Admin : lien AllDebrid en direct (ne passe pas par la connexion de la maison) ; membres : relayé
      out = { url: user.admin ? direct.url : `${b._base}/watch/s/${streamToken(direct.url, user.name, file.rel)}`, service: 'alldebrid', sizeBytes: Number(file.size) || 0 };
      } catch (e) {
        // AllDebrid en échec : Wawacity (cherché en même temps) prend le relais au lieu de tout abandonner
        tried.push(`AllDebrid : ${String((e && e.message) || e)}`);
      }
    }
    // Dernier recours : Wawacity (Lumio Secour), lien ouvert par AllDebrid et relayé par le serveur
    if (!out && wawaP) {
      try {
        const r = await wawaP;
        if (r.e) throw r.e;
        const w = r.w;
        if (w) {
          if (!b._base) throw new Error('adresse du serveur inconnue');
          out = { url: user.admin ? w.url : `${b._base}/watch/s/${streamToken(w.url, user.name, w.name)}`, service: 'alldebrid', sizeBytes: w.size || 0, source: 'wawacity', hoster: w.hoster || null, name: w.name, quality: w.quality || null, language: w.language || null };
          watchCache.set(ck, { at: Date.now(), out });
          console.log(`Lire en streaming : « ${b.title || tmdbId} » pour ${user.name} (Wawacity en dernier recours, ${w.hoster || '?'})`);
        } else tried.push(`rien sur Wawacity ni les autres sites de WAStream${qLabel ? ` en ${qLabel}` : ''}`);
      } catch (e) {
        tried.push(`Wawacity : ${e.message.replace(/^Lumio Secour : /, '')}`);
      }
    }
    if (out && hit && out.source !== 'wawacity') {
      const pz = autoParse(hit.rel.title);
      Object.assign(out, { source: hit.rel.indexer || null, hoster: null, name: hit.rel.title, quality: pz.resolution ? `${pz.resolution}p` : null, language: null });
      watchCache.set(ck, { at: Date.now(), out });
      if (watchCache.size > 200) watchCache.delete(watchCache.keys().next().value);
      if (!present) watchPrefer.set(`${type}:${tmdbId}`, { guid: hit.rel.guid, hash: hit.hash, at: Date.now() });
      console.log(`Lire en streaming : « ${b.title || tmdbId} » pour ${user.name} (cache ${hit.via === 'torbox' ? 'TorBox' : 'AllDebrid, relayé par le serveur'}, ${hit.rel.title})`);
    }
  } catch (e) {
    tried.push(String((e && e.message) || e));
  }
  // Titre absent : streaming lancé → le même torrent se télécharge tout seul (par le cache, puis partage) ; sinon une demande t'attend
  const dl = await dlOf(Boolean(out));
  if (out) return { ...out, ...(await watchResume(user, type, tmdbId, season, episode)), download: dl };
  const dlNote = dl.state === 'pending' ? ' La demande est envoyée : le titre arrivera sur le serveur une fois validée.' : dl.state === 'started' ? ' Il se télécharge sur le serveur.' : dl.state === 'already' ? ' Il est déjà en cours de téléchargement sur le serveur.' : dl.state === 'declined' ? ' La demande a été refusée.' : dl.reason ? ` Demande impossible : ${dl.reason}` : '';
  throw new HttpError(404, `Pas de streaming${qLabel ? ` en ${qLabel}` : ''} pour l’instant${tried.length ? ` (${tried.slice(0, 2).join(' ; ')})` : ''}.${dlNote}`);
}
/** « Lire » d'un titre absent : le titre est demandé en même temps (sans quota). Admin : le téléchargement part tout de suite
 *  (cache AllDebrid / TorBox d'abord). Membre : demande normale, validée toute seule si le titre est en cache, sinon l'admin
 *  la valide dans Lumio Auto → Demandes. Sans doublon, et rien de nouveau après un refus de moins de 7 jours. */
async function watchDownload(user, b, type, tmdbId, season, streamed) {
  if (config.watchNowDownload === false) return { state: 'off' };
  const same = (x) => x.type === type && x.tmdbId === tmdbId && (type === 'movie' || (x.seasons || []).includes(season));
  const had = requests.find((x) => same(x) && activeReq(x));
  // Admin : le téléchargement part tout de suite ; membre : demande normale (validée toute seule si le titre est en cache)
  const autoGo = Boolean(user.admin);
  if (had) {
    if (streamed && !had.streamed) (had.streamed = true), saveRequests();
    if (autoGo && had.status === RequestStatus.PENDING) {
      await approveRequest(user, had, {}).catch(() => {});
      return { state: had.status === RequestStatus.APPROVED ? 'started' : 'pending', requestId: had.id };
    }
    return { state: had.status === RequestStatus.PENDING ? 'pending' : 'already', requestId: had.id };
  }
  if (!user.admin && requests.some((x) => same(x) && x.status === RequestStatus.DECLINED && Date.now() - Date.parse(x.modifiedAt || x.createdAt) < 7 * 86400e3)) return { state: 'declined' };
  try {
    const r = await createRequest(user, { type, tmdbId, title: b.title, year: b.year, poster: b.poster, backdrop: b.backdrop, seasons: type === 'tv' ? [season] : undefined }, { noQuota: true, streamed: Boolean(streamed) });
    return { state: r.status === RequestStatus.PENDING ? 'pending' : r.status === RequestStatus.APPROVED ? 'started' : 'skipped', requestId: r.id, reason: r.error };
  } catch (e) {
    // 409 : déjà disponible ou déjà demandé
    return { state: e && e.status === 409 ? 'already' : 'skipped', reason: String((e && e.message) || e) };
  }
}
/** Le fichier est arrivé dans Jellyfin : la position gardée pendant le streaming y est recopiée (toutes les 2 min). */
async function watchApplyPositions() {
  const token = process.env.JELLYFIN_API_KEY || jfAdminToken;
  if (!token) return;
  let changed = false;
  for (const [userId, mine] of Object.entries(watchPos)) {
    for (const e of Object.values(mine)) {
      // Nouvelle position du streaming depuis la dernière recopie (et pas trop vieille)
      if ((e.appliedAt || 0) >= e.at || !(e.pos > 30) || Date.now() - e.at > 30 * 86400e3) continue;
      try {
        const itemId = await jfItemIdOf(token, e);
        if (!itemId) continue;
        // Jellyfin a été regardé plus récemment (TV, Infuse…) : on garde sa position
        const cur = await fetch(`${JELLYFIN_URL}/Users/${userId}/Items/${itemId}`, { headers: jfHeaders(token) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const jfAt = cur && cur.UserData && Date.parse(cur.UserData.LastPlayedDate || '');
        if (jfAt && jfAt > e.at) {
          e.appliedAt = e.at;
          changed = true;
          continue;
        }
        const done = e.dur > 0 && e.pos / e.dur > 0.93;
        const body = JSON.stringify({ PlaybackPositionTicks: done ? 0 : Math.floor(e.pos * 1e7), Played: done, LastPlayedDate: new Date(e.at).toISOString() });
        let r = await fetch(`${JELLYFIN_URL}/UserItems/${itemId}/UserData?userId=${userId}`, { method: 'POST', headers: { ...jfHeaders(token), 'Content-Type': 'application/json' }, body });
        if (!r.ok) r = await fetch(`${JELLYFIN_URL}/Users/${userId}/Items/${itemId}/UserData`, { method: 'POST', headers: { ...jfHeaders(token), 'Content-Type': 'application/json' }, body });
        if (r.ok) {
          e.applied = true;
          e.appliedAt = e.at;
          changed = true;
          console.log(`Streaming : position de « ${e.title} » recopiée dans Jellyfin (${Math.round(e.pos / 60)} min)`);
        }
      } catch {
        // Jellyfin injoignable : prochain passage
      }
    }
  }
  if (changed) saveWatchPos();
}
setInterval(() => watchApplyPositions().catch(() => {}), 2 * 60_000);

const secourQueue = [];
// Demande refusée ou supprimée pendant le travail : on s'arrête
const secourStopped = (r) => !requests.includes(r) || r.status === RequestStatus.DECLINED || !r.secour || r.secour.state === 'cancelled';
let secourBusy = false;
function startSecour(r, reason, opts = {}) {
  if (!secourUrl() || !secourKey()) throw new HttpError(400, 'Lumio Secour n’est pas prêt');
  if (!secourDebridKey() && !torboxKey()) throw new HttpError(400, `Clé ${secourServiceName()} non configurée (Lumio Secour)`);
  if (!secourTarget(r.type === 'movie' ? 'movie' : 'tv', r)) throw new HttpError(400, 'Aucun disque configuré (LUMIO_DISKS)');
  r.status = RequestStatus.APPROVED;
  r.via = 'secour';
  r.secour = { state: 'queued', reason: String(reason || '').slice(0, 200), startedAt: new Date().toISOString(), done: 0, total: 0, items: [] };
  // Source imposée (bouton « DL » → choix du site), sinon toutes les sources
  if (opts.source) r.secour.source = String(opts.source).slice(0, 60);
  // Fichier précis choisi par l'admin (film)
  if (opts.pick && /^https?:\/\//.test(String(opts.pick.link || ''))) r.secour.pick = pick(opts.pick, ['link', 'hoster', 'source', 'season', 'episode', 'quality', 'language', 'sizeBytes', 'name']);
  // 4K : versions choisies par saison, et seulement des fichiers 4K
  if (opts.templates) r.secour.templates = opts.templates;
  if (opts.uhd) (r.secour.uhd = true), (r.secour.source = r.secour.source || 'wawacity');
  // Bouton « DL » : qualité choisie (2160 ou 1080)
  if ([2160, 1080, 720].includes(Number(opts.quality))) r.secour.quality = Number(opts.quality);
  delete r.error;
  saveRequests();
  if (!secourQueue.includes(r.id)) secourQueue.push(r.id);
  console.log(`Groupe de secours : « ${r.title} » confié à Lumio Secour (${r.secour.reason})`);
  notify({ title: '🛟 Lumio Secour prend le relais', message: `${r.title} — ${r.secour.reason}`, tags: ['sos'], image: r.poster, click: 'lumio://activity' }).catch(() => {});
  runSecourQueue();
}

const cleanName = (t) => String(t || 'Sans titre').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
const pad2 = (n) => String(n).padStart(2, '0');

/** Classe les liens : dispo AllDebrid, français / multi, 1080p, puis taille raisonnable. */
function rankSecourLinks(links) {
  const lang = (l) => {
    const t = String(l || '');
    if (/multi/i.test(t)) return 0;
    if (/vostfr|sub/i.test(t)) return 30;
    if (/fr|vf/i.test(t)) return 2;
    if (/unknown/i.test(t)) return 20;
    return 40;
  };
  const res = (q) => {
    const t = String(q || '');
    if (/1080/.test(t)) return 0;
    if (/2160|4k|uhd/i.test(t)) return 8;
    if (/720/.test(t)) return 10;
    return 25;
  };
  const size = (b) => (!b ? 6 : b > 25e9 ? 12 : b < 300e6 ? 15 : 0);
  return [...links].sort((a, b) => (a.cached ? 0 : 100) + lang(a.language) + res(a.quality) + size(a.sizeBytes) - ((b.cached ? 0 : 100) + lang(b.language) + res(b.quality) + size(b.sizeBytes)));
}

/** Cherche et télécharge un film ou un épisode ; essaie les meilleurs liens l'un après l'autre. */
async function secourGrab(r, item, target, folder, baseName, query) {
  const dir = safePath(target.root, folder).full;
  const existing = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.startsWith(`${baseName}.`) && !f.endsWith('.part')) : null;
  if (existing) {
    item.status = 'present';
    return true;
  }
  item.status = 'searching';
  const qs = new URLSearchParams(query);
  // Fichier choisi à la main (bouton « Movix » de la TV) : on prend celui-là, sans recherche ni classement
  const picked = r.secour && r.secour.pick && query.type === 'movie' ? r.secour.pick : null;
  const found = picked ? { links: [picked] } : await secour(`/lumio/links?${qs}`, { timeout: 120000 });
  const wanted = !picked && r.secour && r.secour.source ? r.secour.source.toLowerCase() : '';
  const all = (found && found.links) || [];
  let pool = wanted ? all.filter((l) => String(l.source || '').toLowerCase().includes(wanted)) : all;
  if (r.secour && r.secour.uhd) pool = pool.filter((l) => /2160|4k|uhd/i.test(String(l.quality || '')));
  if (r.secour && r.secour.quality) {
    const rq = r.secour.quality;
    pool = pool.filter((l) => (rq === 2160 ? /2160|4k|uhd/i : rq === 1080 ? /1080/ : /720/).test(String(l.quality || '')));
  }
  // Séries : H.265 obligatoire (place sur le disque) — un lien H.264 n'est jamais pris
  if (!picked && query.type === 'tv') pool = pool.filter((l) => /x\.?265|h\.?265|hevc/i.test([l.quality, l.name, l.title, l.filename].filter(Boolean).join(' ')));
  let candidates = picked ? [picked] : rankSecourLinks(pool).slice(0, 6);
  // Série en 4K : la version choisie pour la saison (qualité, langue, hébergeur) passe devant
  const tpl = r.secour && r.secour.templates && query.season ? r.secour.templates[Number(query.season)] : null;
  if (!picked && tpl) {
    const score = (l) => (l.quality === tpl.quality ? 4 : 0) + (l.language === tpl.language ? 2 : 0) + (l.hoster === tpl.hoster ? 1 : 0);
    candidates = [...candidates].sort((a, b) => score(b) - score(a));
  }
  if (!candidates.length) {
    item.status = 'notfound';
    item.error = wanted ? `Aucun lien sur ${r.secour.source}${all.length ? ` (${all.length} ailleurs)` : ''}` : 'Aucun lien trouvé';
    return false;
  }
  for (const l of candidates) {
    if (secourStopped(r)) return false;
    const job = {
      id: crypto.randomBytes(5).toString('hex'), link: l.link, root: target.root, folder, status: 'queued', quiet: true,
      name: `${r.title}${item.label ? ` · ${item.label}` : ''}`, baseName, size: Number(l.sizeBytes) || 0, done: 0, speed: 0,
      token: process.env.JELLYFIN_API_KEY || jfAdminToken || jfIndexToken, createdAt: new Date().toISOString(),
      secour: { link: l.link, hoster: l.hoster, source: l.source, season: l.season, episode: l.episode, type: query.type },
    };
    downloads.push(job);
    item.status = 'downloading';
    item.download = job.id;
    item.quality = l.quality;
    await runDownload(job);
    if (job.status === 'done') {
      item.status = 'done';
      delete item.error;
      return true;
    }
    item.error = job.error || 'échec';
    console.log(`Groupe de secours : ${job.name} — lien ${l.hoster} en échec (${item.error}), lien suivant`);
  }
  item.status = 'error';
  return false;
}

/** Fichiers 4K arrivés par Lumio Secour : notés pour que Lumio Auto ne les reprenne pas sur C411. */
function uhdHave(r, done) {
  const key = autoItemKey(r.type === 'tv' ? 'tv' : 'movie', r.tmdbId);
  auto.have4k[key] = [...new Set([...(auto.have4k[key] || []), ...done])];
  autoSave();
}
async function processSecour(r) {
  const s = r.secour;
  s.state = 'running';
  s.items = [];
  const kind = r.type === 'movie' ? 'movie' : 'tv';
  const target = secourTarget(kind, r);
  const ext = await tmdbGet(`/${kind}/${r.tmdbId}/external_ids`).catch(() => null);
  const imdb = ext && ext.imdb_id;
  if (!imdb) throw new Error('Identifiant IMDb introuvable sur TMDB');
  const show = `${cleanName(r.title)}${r.year ? ` (${r.year})` : ''}`;
  if (kind === 'movie') {
    const item = { label: '', status: 'queued' };
    s.items.push(item);
    s.total = 1;
    saveRequests();
    const ok = await secourGrab(r, item, target, path.posix.join(target.folder, show), s.uhd ? `${show} - 2160p` : show, { imdb, type: 'movie' });
    if (ok && s.uhd) uhdHave(r, ['movie']);
    s.done = ok ? 1 : 0;
    if (!ok) throw new Error(item.error || 'aucun lien utilisable');
    return;
  }
  // Séries : épisodes déjà sortis des saisons demandées
  const today = new Date().toISOString().slice(0, 10);
  for (const n of (r.seasons || []).map(Number).filter((x) => x > 0)) {
    const season = await tmdbGet(`/tv/${r.tmdbId}/season/${n}`).catch(() => null);
    for (const ep of (season && season.episodes) || []) if (ep.air_date && ep.air_date <= today) s.items.push({ label: `S${pad2(n)}E${pad2(ep.episode_number)}`, season: n, episode: ep.episode_number, status: 'queued' });
  }
  s.total = s.items.length;
  saveRequests();
  if (!s.total) throw new Error('Aucun épisode sorti pour ces saisons');
  for (const item of s.items) {
    if (secourStopped(r)) return;
    try {
      const ok = await secourGrab(r, item, target, path.posix.join(target.folder, show, `Season ${pad2(item.season)}`), `${show} - ${item.label}${s.uhd ? ' - 2160p' : ''}`, {
        imdb, type: 'series', season: String(item.season), episode: String(item.episode),
      });
      if (ok) s.done += 1;
      if (ok && s.uhd) uhdHave(r, [`${item.season}:${item.episode}`]);
    } catch (e) {
      item.status = 'error';
      item.error = String((e && e.message) || e);
    }
    saveRequests();
  }
  if (!s.done) throw new Error('Aucun épisode trouvé');
}

/** 4K : après Wawacity, Lumio Auto suit le titre en 4K et va chercher sur C411 ce qui manque encore. */
function uhdHandOff(r, err) {
  r.uhdSecourDone = true;
  if (err) {
    r.status = RequestStatus.APPROVED;
    delete r.error;
    console.log(`Demande « ${r.title} » : Wawacity sans résultat (${err}), passage à C411 en 4K`);
  }
  autoFromRequest(r).catch((e) => console.log(`Demande « ${r.title} » : Lumio Auto impossible — ${e.message}`));
}
async function runSecourQueue() {
  if (secourBusy) return;
  secourBusy = true;
  try {
    while (secourQueue.length) {
      const r = requests.find((x) => x.id === secourQueue[0]);
      if (r && r.via === 'secour' && r.status === RequestStatus.APPROVED) {
        try {
          await processSecour(r);
          r.secour.state = 'done';
          if (r.uhd && autoOn()) uhdHandOff(r, null);
          r.status = RequestStatus.COMPLETED;
          r.completedAt = new Date().toISOString();
          arrHandOff(r).catch(() => {});
          const missing = r.secour.items.filter((i) => !['done', 'present'].includes(i.status)).length;
          const what = r.type === 'tv' ? ` (${r.secour.done}/${r.secour.total} épisodes${missing ? `, ${missing} introuvable${missing > 1 ? 's' : ''}` : ''})` : '';
          notify({ title: '🛟 Disponible via Lumio Secour', message: `${r.title}${what} · demandé par ${r.requestedBy.name}`, tags: ['tada'], image: r.poster }).catch(() => {});
          notifyFamily({ title: '🎉 Disponible', message: `${r.title} est prêt à regarder`, tags: ['tada'], image: r.poster, click: 'lumio://' });
        } catch (e) {
          if (r.secour.state !== 'cancelled' && r.uhd && autoOn()) {
            r.secour.state = 'error';
            uhdHandOff(r, String((e && e.message) || e));
          } else if (r.secour.state !== 'cancelled') {
            r.secour.state = 'error';
            r.status = RequestStatus.FAILED;
            r.error = `Lumio Secour : ${String((e && e.message) || e)}`;
            notify({ title: '🛟 Lumio Secour : échec', message: `${r.title} — ${r.error}`, tags: ['warning'], image: r.poster }).catch(() => {});
          }
        }
        saveRequests();
        library = null;
      }
      secourQueue.shift();
    }
  } finally {
    secourBusy = false;
  }
}

// ——— Service de téléchargement de Lumio Secour : AllDebrid (clé gardée sur ce serveur) ———
const secourService = () => 'alldebrid';
const secourDebridKey = () => process.env.ALLDEBRID_KEY || config.alldebridKey || '';
const secourServiceName = () => 'AllDebrid';

// ——— Lumio Secour : liens d'hébergeurs pour un film ou un épisode ———
// Adresse et clé : LUMIO_SECOUR_URL / LUMIO_SECOUR_KEY, ou envoyées par l'appli de l'admin.
// La clé AllDebrid reste ici : elle est transmise à Lumio Secour à chaque appel, jamais à l'appli.
// Intégré : le moteur tourne dans le même conteneur (127.0.0.1) et a priorité sur une ancienne adresse enregistrée.
const secourUrl = () => (process.env.LUMIO_SECOUR_URL || (secourEmbedded() ? `http://127.0.0.1:${SECOUR_PORT}` : config.secourUrl) || '').replace(/\/+$/, '');
const secourKey = () => process.env.LUMIO_SECOUR_KEY || (secourEmbedded() ? config.secourEmbeddedKey : config.secourKey) || '';
// TorBox : second service de téléchargement direct, quand AllDebrid n'arrive pas à ouvrir un lien. La clé reste sur le serveur.
const torboxKey = () => process.env.TORBOX_KEY || config.torboxKey || '';
async function secour(pathname, { method = 'GET', body, timeout = 60000, service } = {}) {
  if (!secourUrl() || !secourKey()) throw new HttpError(400, 'Lumio Secour n’est pas configuré');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const adKey = service === 'torbox' ? torboxKey() : secourDebridKey();
    const tk = tmdbKey();
    const r = await fetch(`${secourUrl()}${pathname}`, {
      method,
      signal: ctrl.signal,
      headers: {
        'X-Lumio-Key': secourKey(),
        ...(adKey ? { 'X-Debrid-Key': adKey, 'X-Debrid-Service': service || secourService() } : {}),
        ...(tk ? { 'X-Tmdb-Key': tk } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new HttpError(r.status === 401 ? 502 : r.status >= 500 ? 502 : r.status, `Lumio Secour : ${(j && (j.detail || j.error)) || `HTTP ${r.status}`}`);
    return j;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, e && e.name === 'AbortError' ? 'Lumio Secour ne répond pas (délai dépassé)' : `Lumio Secour injoignable : ${(e && e.message) || e}`);
  } finally {
    clearTimeout(t);
  }
}

/** Nom de fichier lisible à partir d'un lien direct (…/Film.2024.1080p.mkv). */
function fileNameFromUrl(u) {
  try {
    const last = decodeURIComponent(new URL(u).pathname.split('/').pop() || '');
    return last && /\.\w{2,4}$/.test(last) ? last : '';
  } catch {
    return '';
  }
}

const downloads = [];

async function downloadTo(url, dest, job) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const ctrl = new AbortController();
  job.abort = () => ctrl.abort();
  const r = await fetch(url, { signal: ctrl.signal });
  if (!r.ok || !r.body) throw new Error(`Téléchargement : HTTP ${r.status}`);
  if (!job.size) job.size = Number(r.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(part);
  let last = Date.now();
  let lastBytes = job.done;
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!out.write(Buffer.from(value))) await new Promise((res) => out.once('drain', res));
      job.done += value.length;
      const now = Date.now();
      if (now - last > 1000) {
        job.speed = Math.round(((job.done - lastBytes) * 1000) / (now - last));
        last = now;
        lastBytes = job.done;
      }
    }
  } finally {
    await new Promise((res) => out.end(res));
  }
  await fs.promises.rename(part, dest);
}

async function runDownload(job) {
  if (!job.quiet) notify({ title: '⬇️ Téléchargement AllDebrid lancé', message: job.name || job.link.slice(0, 120), tags: ['arrow_down'], click: 'lumio://downloads' });
  try {
    const { full } = safePath(job.root, job.folder);
    let files;
    if (job.secour) {
      job.status = 'debrid';
      // AllDebrid d'abord ; s'il n'arrive pas à ouvrir le lien et qu'une clé TorBox est là, TorBox essaie à son tour
      let r;
      try {
        if (!secourDebridKey() && torboxKey()) throw new Error('pas de clé AllDebrid');
        r = await secour('/lumio/resolve', { method: 'POST', body: job.secour, timeout: 180000 });
      } catch (e) {
        if (!torboxKey()) throw e;
        console.log(`Lumio Secour : AllDebrid n'a pas ouvert le lien (${e.message}), essai avec TorBox`);
        try {
          r = await secour('/lumio/resolve', { method: 'POST', body: job.secour, timeout: 180000, service: 'torbox' });
          job.via = 'torbox';
        } catch (e2) {
          throw new Error(`${e.message} ; TorBox : ${e2.message.replace(/^Lumio Secour : /, '')}`);
        }
      }
      const fromUrl = fileNameFromUrl(r.url);
      const ext = (fromUrl.match(/\.\w{2,4}$/) || ['.mkv'])[0];
      const name = job.baseName ? `${job.baseName}${ext}` : job.fileName || fromUrl || `${job.name || 'fichier'}.mkv`;
      files = [{ rel: name, direct: r.url }];
    } else if (/^magnet:\?/i.test(job.link) || /^[a-f0-9]{40}$/i.test(job.link) || /^adid:\d+$/.test(job.link)) {
      job.status = 'debrid';
      files = await magnetFiles(job.link, job);
    } else if (/^tbid:\d+$/.test(job.link)) {
      job.status = 'debrid';
      job.via = 'torbox';
      files = await torboxFiles(job.link.slice(5), job);
    } else {
      // Plusieurs liens (pack Wawacity, archive en plusieurs parties) : tous téléchargés dans le même dossier
      files = (job.links && job.links.length ? job.links : [job.link]).map((link) => ({ rel: null, link }));
    }
    // Fichier pris dans le cache pour un torrent du site : mêmes chemins que dans le torrent (qBittorrent le retrouvera)
    if (job.layout) {
      const base = (x) => String(x || '').split('/').pop();
      const placed = [];
      for (const want of job.layout) {
        const same = files.filter((f) => Number(f.size) === want.size);
        const f = same.find((x) => base(x.rel) === base(want.rel)) || (same.length === 1 ? same[0] : null) || files.find((x) => base(x.rel) === base(want.rel) && !Number(x.size));
        if (!f) {
          // Petit fichier annexe absent du cache (.nfo, sous-titre…) : qBittorrent le prendra, quelques Ko
          if (want.size < 20e6 && !/\.(mkv|mp4|avi|m4v|ts|mov|wmv)$/i.test(want.rel)) continue;
          throw new Error('le cache ne contient pas les mêmes fichiers que le torrent');
        }
        placed.push({ ...f, rel: want.rel });
      }
      files = placed;
    }
    job.status = 'downloading';
    job.done = 0;
    const unlocked = [];
    for (const f of files) {
      if (job.cancelled) break;
      const u = f.direct ? { url: f.direct, name: f.rel, size: 0 } : await unlockLink(f.link, job);
      unlocked.push({ ...u, rel: f.rel || u.name });
    }
    job.size = unlocked.reduce((n, u) => n + (Number(u.size) || 0), 0) || job.size;
    if (unlocked.length === 1 && !job.name) job.name = unlocked[0].name;
    for (const u of unlocked) {
      if (job.cancelled) break;
      const rel = String(u.rel || 'fichier').replace(/\.\.+/g, '_');
      job.current = path.basename(rel);
      await downloadTo(u.url, path.join(full, rel), job);
      (job.written = job.written || []).push(path.join(full, rel));
    }
    if (job.cancelled) {
      job.status = 'cancelled';
      return;
    }
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    // Jellyfin voit les nouveaux fichiers tout de suite
    if (job.token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(job.token) }).catch(() => {});
    if (!job.quiet) notify({ title: 'Téléchargement terminé', message: job.name || 'Fichier', tags: ['white_check_mark'] }).catch(() => {});
  } catch (e) {
    job.status = job.cancelled ? 'cancelled' : 'error';
    job.error = String((e && e.message) || e);
  }
}


// Déplacements entre disques : copie avec progression (le pourcentage s'affiche dans l'appli), puis suppression
const moveJobs = [];
async function sizeOf(p) {
  const st = await fs.promises.stat(p);
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const e of await fs.promises.readdir(p)) n += await sizeOf(path.join(p, e));
  return n;
}
async function copyWithProgress(from, to, job) {
  const st = await fs.promises.stat(from);
  if (st.isDirectory()) {
    await fs.promises.mkdir(to, { recursive: true });
    for (const e of await fs.promises.readdir(from)) await copyWithProgress(path.join(from, e), path.join(to, e), job);
    return;
  }
  await new Promise((resolve, reject) => {
    const r = fs.createReadStream(from);
    const w = fs.createWriteStream(to);
    r.on('data', (c) => (job.done += c.length));
    r.on('error', reject);
    w.on('error', reject);
    w.on('finish', resolve);
    r.pipe(w);
  });
}
async function runMove(job, from, to, token) {
  try {
    job.total = await sizeOf(from);
    await copyWithProgress(from, to, job);
    await fs.promises.rm(from, { recursive: true, force: true });
    job.status = 'done';
    if (token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
  } catch (e) {
    job.status = 'error';
    job.error = String((e && e.message) || e);
  }
  setTimeout(() => {
    const i = moveJobs.indexOf(job);
    if (i >= 0) moveJobs.splice(i, 1);
  }, 10 * 60 * 1000);
}

const publicJob = (j) => ({
  id: j.id, name: j.name, link: j.link.slice(0, 120), root: j.root, folder: j.folder, status: j.status,
  size: j.size || 0, done: j.done || 0, speed: j.speed || 0, current: j.current, error: j.error,
  createdAt: j.createdAt, finishedAt: j.finishedAt, by: j.by,
});

// ——— Book : livres, BD, mangas et livres audio (C411, Tr4ker, Wawacity) → AllDebrid → disque, puis lecture dans l'appli ———
// Analyse des titres et des pages Wawacity reprise de Book Loo Store (licence MIT, github.com/Loo-stick/bookloo).
// Les clés C411 / Tr4ker restent sur ce serveur (réglées par l'admin dans l'appli), comme la clé AllDebrid.
const BOOK_KINDS = {
  mangas: { label: 'Mangas', torznab: [7030], wawa: 'mangas' },
  bd: { label: 'BD', torznab: [7030], wawa: 'bd' },
  comics: { label: 'Comics', torznab: [7030], wawa: 'bd' },
  livres: { label: 'Livres', torznab: [7020], wawa: 'ebooks' },
  audio: { label: 'Livres audio', torznab: [3030], wawa: null },
  music: { label: 'Musique', torznab: [3000, 3010, 3040], wawa: null },
};
function autoIndexerKey(re) {
  try {
    const ix = autoIndexers().find((x) => x && x.key && (re.test(String(x.type || '')) || re.test(String(x.url || '')) || re.test(String(x.name || ''))));
    return ix ? String(ix.key).trim() : '';
  } catch {
    return '';
  }
}
const BOOK_TRACKERS = {
  // Clé : celle réglée pour les livres (Serveur → Livres : C411 et Tr4ker), sinon celle de l'indexeur de Lumio Auto
  c411: { label: 'C411', url: 'https://c411.org/api/torznab', urlFrom: /c411/i, key: () => process.env.BOOKS_C411_KEY || (config.books && config.books.c411Key) || autoIndexerKey(/c411/i) || '' },
  // Adresse : celle de l'indexeur Tr4ker de Lumio Auto s'il y en a un (c'est celle qui marche au quotidien)
  tr4ker: { label: 'Tr4ker', url: 'https://tr4ker.net/torznab', urlFrom: /tr4ker/i, key: () => process.env.BOOKS_TR4KER_KEY || (config.books && config.books.tr4kerKey) || autoIndexerKey(/tr4ker/i) || '' },
};
const BOOK_EXT = { '.cbz': 'bd', '.cbr': 'bd', '.zip': 'bd', '.epub': 'epub', '.pdf': 'pdf', '.mp3': 'audio', '.m4b': 'audio', '.m4a': 'audio', '.aac': 'audio', '.ogg': 'audio', '.flac': 'audio' };
// Sites des livres (C411, Tr4ker, Wawacity) : souvent bloqués par le DNS de la box / du FAI → même DNS de secours
// (1.1.1.1, Quad9, Google) que Lumio Auto, avec une réponse qui ressemble à celle de fetch.
async function siteFetch(url, { headers = {}, timeout = 20000 } = {}) {
  const r = await autoHttp(url, { headers, timeout });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.text(), json: async () => JSON.parse(r.text()), arrayBuffer: async () => r.buf };
}
const bookFound = new Map(); // id → { kind: 'torrent'|'wawa', link, title, source, at }
const wawaBase = () => String(process.env.BOOKS_WAWACITY_URL || (config.books && config.books.wawacity) || process.env.SECOUR_WAWACITY_URL || 'https://www.wawacity.estate').replace(/\/+$/, '');

function booksDir() {
  const b = config.books || {};
  const d = disks();
  if (!d.length) return null;
  const root = b.root && d.some((x) => x.name === b.root) ? b.root : d[0].name;
  return { root, folder: b.root ? b.folder || '' : 'Livres' };
}

const decodeHtml = (s) =>
  String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, ' ');
const textOf = (html) => decodeHtml(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Numéro de tome, plage (pack) ou intégrale, depuis le nom d'une release. */
function bookVolumes(title) {
  const t = String(title).replace(/[._]+/g, ' ');
  if (/\bint[eé]grale?\b|\bcomplete\b|\bcollection compl[eè]te\b/i.test(t)) return { genre: 'pack', range: 'Intégrale' };
  let m = t.match(/\b(?:T(?:ome)?s?|Vol(?:ume)?s?\.?)\s*0*(\d{1,4})\s*(?:-|à|a|au|to)\s*(?:T(?:ome)?\s*)?0*(\d{1,4})\b/i);
  if (m && Number(m[2]) > Number(m[1])) return { genre: 'pack', range: `T${Number(m[1])} à T${Number(m[2])}` };
  m = t.match(/\(\s*Tomes?\s*0*(\d{1,4})\s*(?:-|à)\s*0*(\d{1,4})\s*\)/i);
  if (m && Number(m[2]) > Number(m[1])) return { genre: 'pack', range: `T${Number(m[1])} à T${Number(m[2])}` };
  m = t.match(/\b(?:T(?:ome)?|Vol(?:ume)?\.?|V|#)\s*0*(\d{1,4})\b/i);
  if (m) return { genre: 'tome', tome: Number(m[1]) };
  return { genre: 'livre' };
}
const bookFormat = (t) => {
  const m = String(t).match(/\b(cbz|cbr|epub|pdf|mobi|azw3|mp3|m4b|flac)\b/i);
  return m ? m[1].toUpperCase() : '';
};
const notFrench = (t) => /\b(ENG|ENGLISH|VO|SPANISH|ITA|GERMAN|JAP|RAW)\b/i.test(t) && !/\b(FR|FRENCH|VF|VOSTFR|MULTI)\b/i.test(t);

// Livres / audio repérés au nom quand le site range mal ses catégories (Tr4ker : catégories maison)
const BOOK_TITLE_RE = { mangas: /\b(cbz|cbr|manga|tome|t\d{1,3}|vol)\b/i, bd: /\b(cbz|cbr|bd|tome|t\d{1,3})\b/i, comics: /\b(cbz|cbr|comics?)\b/i, livres: /\b(epub|pdf|mobi|azw3?|ebook|livre)\b/i, audio: /\b(mp3|m4b|aac|flac|audio ?book|livre audio|lu par)\b/i };
/** Adresses et clés possibles d'un site, dans l'ordre : l'indexeur de Lumio Auto (adresse + clé, ce qui marche au
 *  quotidien), puis l'adresse officielle avec la clé réglée pour les livres, puis avec celle de Lumio Auto. */
function bookTrackerCandidates(tr, id) {
  const out = [];
  const add = (base, key) => {
    if (base && key && !out.some((c) => c.base === base && c.key === key)) out.push({ base, key });
  };
  if (process.env[`BOOKS_${id.toUpperCase()}_KEY`]) add(tr.url, process.env[`BOOKS_${id.toUpperCase()}_KEY`]);
  try {
    const ix = autoIndexers().find((x) => x && x.url && x.key && (tr.urlFrom.test(String(x.url)) || tr.urlFrom.test(String(x.name || '')) || tr.urlFrom.test(String(x.type || ''))));
    if (ix) add(String(ix.url).trim().replace(/[?#].*$/, '').replace(/\/+$/, ''), String(ix.key).trim());
  } catch {}
  add(tr.url, config.books && config.books[`${id}Key`]);
  add(tr.url, autoIndexerKey(tr.urlFrom));
  return out;
}
async function torznabSearch(id, q, kind) {
  const tr = BOOK_TRACKERS[id];
  const cands = bookTrackerCandidates(tr, id);
  if (!cands.length) return { id, label: tr.label, state: 'nokey', items: [] };
  let last = null;
  for (const c of cands) {
    last = await torznabOnce(id, tr, c.base, c.key, q, kind);
    if (last.state === 'ok') return last;
  }
  return last;
}
async function torznabOnce(id, tr, base, key, q, kind, anyCat = false) {
  const url = `${base}?t=search&q=${encodeURIComponent(q)}${anyCat ? '' : `&cat=${BOOK_KINDS[kind].torznab.join(',')}`}&limit=100&apikey=${encodeURIComponent(key)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await siteFetch(url, { headers: { 'User-Agent': 'Lumio' }, timeout: 15000 });
    const xml = await r.text();
    const err = xml.match(/<error[^>]*description="([^"]*)"/i);
    if (err) return { id, label: tr.label, state: 'error', message: decodeHtml(err[1]), items: [] };
    if (!r.ok) return { id, label: tr.label, state: 'error', message: `HTTP ${r.status}`, items: [] };
    const items = [];
    for (const block of xml.split(/<item>/i).slice(1)) {
      const title = decodeHtml((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim();
      const enc = block.match(/<enclosure[^>]*url="([^"]+)"/i);
      const link = decodeHtml(enc ? enc[1] : ((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '').trim());
      const attr = (n) => (block.match(new RegExp(`name="${n}"\\s+value="([^"]*)"`, 'i')) || [])[1];
      const size = Number(attr('size') || (block.match(/<size>(\d+)<\/size>/i) || [])[1] || 0);
      if (!title || !link) continue;
      const cats = [...block.matchAll(/name="category"\s+value="(\d+)"/gi)].map((m) => Number(m[1]));
      items.push({ title, link, size, seeders: Number(attr('seeders') || 0), hash: (attr('infohash') || '').toLowerCase(), source: tr.label, cats });
    }
    if (anyCat) {
      // Sans filtre de catégorie : on garde la bonne famille (7000 livres, 3030 audio) ou un nom qui ressemble à un livre
      const fam = kind === 'audio' ? (c) => c === 3030 : kind === 'music' ? (c) => c >= 3000 && c < 4000 && c !== 3030 : (c) => c >= 7000 && c < 8000;
      const keep = items.filter((it) => it.cats.some(fam) || (BOOK_TITLE_RE[kind] ? BOOK_TITLE_RE[kind].test(it.title.replace(/[._]+/g, ' ')) : false));
      return { id, label: tr.label, state: 'ok', items: keep };
    }
    // Rien dans la catégorie : le site range peut-être ailleurs (Tr4ker) → nouvelle recherche sans catégorie
    if (!items.length) return torznabOnce(id, tr, base, key, q, kind, true);
    return { id, label: tr.label, state: 'ok', items };
  } catch (e) {
    return { id, label: tr.label, state: 'error', message: ctrl.signal.aborted ? 'pas de réponse' : String(e.message || e), items: [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Livres : aussi tous les autres indexeurs de Lumio Auto (Torznab, Prowlarr et ses sites), dans les catégories
 * livres / BD / mangas / audio. C411 et Tr4ker sont déjà cherchés à part ; les limites par heure de chaque site sont respectées.
 */
async function autoIndexersBookSearch(q, kind) {
  const cats = BOOK_KINDS[kind].torznab;
  const ixs = autoIndexers().filter((ix) => ix.enabled !== false && ix.search !== false && ix.url && !/c411|tr4ker/i.test(`${ix.type} ${ix.url} ${ix.name}`));
  return Promise.all(
    ixs.map(async (ix) => {
      const id = `ix-${ix.id}`;
      const label = ix.name || (ix.type === 'prowlarr' ? 'Prowlarr' : 'Indexeur');
      const r = await idxQuery(ix, { q, cats }).catch((e) => ({ error: String(e.message || e), items: [] }));
      if (r.skipped) return { id, label, state: 'error', message: 'limite de recherches par heure atteinte', items: [] };
      if (r.error) return { id, label, state: 'error', message: r.error, items: [] };
      const items = (r.items || [])
        .filter((x) => x.title && x.link)
        .map((x) => ({ title: x.title, link: x.magnet || x.link, size: x.size || 0, seeders: x.seeders ?? null, hash: x.hash || '', source: ix.type === 'prowlarr' ? String(x.indexer || label).replace(/\s*\(Prowlarr\)$/, '') : label }));
      return { id, label, state: 'ok', items };
    })
  );
}

/** Livres sur Zone-Téléchargement (essai) : le moteur Lumio Secour cherche les fiches et lit leurs liens d'hébergeurs. */
async function ztBookSearch(q, kind) {
  const label = 'Zone-Téléchargement';
  if (!secourUrl() || !secourKey()) return { id: 'zt', label, state: 'skip', items: [] };
  try {
    const r = await secour(`/lumio/books?${new URLSearchParams({ q, kind })}`, { timeout: 60000 });
    const items = [];
    for (const it of (r && r.items) || []) {
      // Un hébergeur = une copie complète (ses liens sont les parties) : on garde le premier hébergeur seulement,
      // sinon le même livre serait téléchargé une fois par hébergeur
      const byHost = new Map();
      for (const l of it.links || []) if (l.link) byHost.set(l.hoster, [...(byHost.get(l.hoster) || []), l.link]);
      const links = [...byHost.values()][0] || [];
      if (!links.length) continue;
      const rel = (it.links.find((l) => l.release) || {}).release;
      const size = rel && rel.match(/([\d.,]+)\s*([KMGT])o/i);
      items.push({
        title: [it.title, rel && !String(it.title).toLowerCase().includes(String(rel).toLowerCase()) ? `(${rel.replace(/\s*\([^)]*\)\s*$/, '')})` : null].filter(Boolean).join(' '),
        link: links,
        size: size ? Math.round(parseFloat(size[1].replace(',', '.')) * { K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[size[2].toUpperCase()]) : 0,
        seeders: null,
        source: label,
        zt: true,
      });
    }
    return { id: 'zt', label, state: 'ok', items, message: r && r.found && !items.length ? `${r.found} fiche(s) sans lien lisible` : undefined };
  } catch (e) {
    return { id: 'zt', label, state: 'error', message: String(e.message || e).slice(0, 120), items: [] };
  }
}

async function wawaSearch(q, kind) {
  if (!BOOK_KINDS[kind].wawa) return { id: 'wawacity', label: 'Wawacity', state: 'skip', items: [] };
  try {
    const r = await siteFetch(`${wawaBase()}/?p=ebooks&search=${encodeURIComponent(q)}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 });
    const html = (await r.text()).replace(/<!--[\s\S]*?-->/g, '');
    const items = [];
    const seen = new Set();
    const re = /<a\s+href="\?p=ebook&(?:amp;)?id=(\d+)-[^"]*"([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && items.length < 40) {
      if (seen.has(m[1])) continue;
      const title = textOf(m[2]);
      if (!title) continue;
      seen.add(m[1]);
      items.push({ title, link: m[1], size: 0, seeders: null, source: 'Wawacity', wawa: true });
    }
    return { id: 'wawacity', label: 'Wawacity', state: 'ok', items };
  } catch (e) {
    return { id: 'wawacity', label: 'Wawacity', state: 'error', message: String(e.message || e), items: [] };
  }
}

/** Liens d'une fiche Wawacity : dl-protect → (redirecteur AllDebrid) → hébergeur → AllDebrid. */
async function wawaLinks(id) {
  // « musique:123 » : fiche de la rubrique Musiques ; sinon une fiche e-book
  const mu = String(id).match(/^musique:(\d+)$/);
  const r = await siteFetch(mu ? `${wawaBase()}/?p=musique&id=${mu[1]}` : `${wawaBase()}/?p=ebook&id=${encodeURIComponent(id)}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 20000 });
  const html = (await r.text()).replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  for (const block of html.split(/<tr[^>]*class="link-row"[^>]*>/i).slice(1)) {
    const l = block.match(/href="(https?:\/\/dl-protect[^"]+)"/i);
    if (!l) continue;
    const url = decodeHtml(l[1]);
    const fn = url.match(/[?&]fn=([^&]+)/);
    if (fn) {
      try {
        const v = Buffer.from(decodeURIComponent(fn[1]), 'base64').toString('utf8');
        if (v.includes('|')) continue; // encart publicitaire
      } catch {}
    }
    const cells = block.split(/<\/td>/i).map(textOf).filter(Boolean);
    if (!cells[1] || /^anonyme$/i.test(cells[1])) continue;
    out.push({ host: cells[1], url });
  }
  return out;
}

/** Tous les liens d'un hébergeur (une fiche « pack » ou une archive en plusieurs parties a plusieurs lignes, et un
 *  lien protégé peut cacher plusieurs fichiers) : on garde le 1er hébergeur dont tous les liens s'ouvrent. */
async function wawaResolveAll(id) {
  const links = await wawaLinks(id);
  if (!links.length) throw new HttpError(422, 'Cette fiche Wawacity ne donne aucun lien');
  const byHost = new Map();
  for (const l of links) byHost.set(l.host, [...(byHost.get(l.host) || []), l]);
  for (const [, rows] of byHost) {
    const got = [];
    let ok = true;
    for (const l of rows) {
      let done = false;
      for (let i = 0; i < 3 && !done; i++) {
        try {
          const d = await ad('/v4/link/redirector', { link: l.url });
          const hosts = (d.links || []).filter((x) => /^https?:\/\//.test(x));
          if (hosts.length) {
            for (const h of hosts) if (!got.includes(h)) got.push(h);
            done = true;
          } else break;
        } catch (e) {
          if (!/REDIRECTOR_ERROR|TEMPORARY|UNAVAILABLE/i.test(String(e.message))) break;
          await sleep(3000);
        }
      }
      if (!done) {
        ok = false;
        break;
      }
    }
    if (ok && got.length) return got;
  }
  // Aucun hébergeur complet : au moins un lien (ancien comportement)
  return [await wawaResolve(id)];
}

async function wawaResolve(id) {
  const links = await wawaLinks(id);
  if (!links.length) throw new HttpError(422, 'Cette fiche Wawacity ne donne aucun lien');
  for (const l of links) {
    for (let i = 0; i < 3; i++) {
      try {
        const d = await ad('/v4/link/redirector', { link: l.url });
        const host = (d.links || []).find((x) => /^https?:\/\//.test(x));
        if (host) return host;
        break;
      } catch (e) {
        if (!/REDIRECTOR_ERROR|TEMPORARY|UNAVAILABLE/i.test(String(e.message))) break;
        await sleep(3000);
      }
    }
  }
  throw new HttpError(502, 'AllDebrid n’a pu ouvrir aucun lien de cette fiche');
}

// ——— Lecture : liens signés (images, lecteur PDF et audio n'envoient pas de jeton) ———
const BOOK_SECRET = (() => {
  const f = path.join(DATA_DIR, 'books.secret');
  try {
    const s = fs.readFileSync(f);
    if (s.length >= 32) return s;
  } catch {}
  const s = crypto.randomBytes(32);
  try { fs.writeFileSync(f, s, { mode: 0o600 }); } catch {}
  return s;
})();
function bookSign(root, rel) {
  // Expiration arrondie au jour : le lien reste identique toute la journée, le téléphone garde les images en cache
  const e = (Math.floor(Date.now() / 86400e3) + 2) * 86400e3;
  const body = Buffer.from(JSON.stringify({ r: root, p: rel, e })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', BOOK_SECRET).update(body).digest('base64url')}`;
}
function bookVerify(tok) {
  const [body, sig] = String(tok).split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', BOOK_SECRET).update(body).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (t.e < Date.now()) return null;
    return safePath(t.r, t.p).full;
  } catch {
    return null;
  }
}

// ——— ZIP (CBZ, EPUB) lu directement sur le disque ———
const zipCache = new Map();
async function zipEntries(file) {
  const st = await fs.promises.stat(file);
  const hit = zipCache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.entries;
  const fh = await fs.promises.open(file, 'r');
  try {
    const tailLen = Math.min(st.size, 66000);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, st.size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Archive illisible (pas un ZIP / CBZ)');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOff);
    const entries = [];
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const size = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28);
      const xlen = cd.readUInt16LE(p + 30);
      const clen = cd.readUInt16LE(p + 32);
      const off = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nlen).toString('utf8');
      if (!name.endsWith('/')) entries.push({ name, method, csize, size, off });
      p += 46 + nlen + xlen + clen;
    }
    zipCache.set(file, { mtime: st.mtimeMs, entries });
    if (zipCache.size > 30) zipCache.delete(zipCache.keys().next().value);
    return entries;
  } finally {
    await fh.close();
  }
}
async function zipRead(file, e) {
  if (e.size > 200 * 1024 * 1024) throw new Error('Fichier trop gros');
  const fh = await fs.promises.open(file, 'r');
  try {
    const h = Buffer.alloc(30);
    await fh.read(h, 0, 30, e.off);
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error('Entrée illisible');
    const start = e.off + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
    const raw = Buffer.alloc(e.csize);
    await fh.read(raw, 0, e.csize, start);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    throw new Error('Compression non prise en charge');
  } finally {
    await fh.close();
  }
}
const isImage = (n) => /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(n) && !/(^|\/)(__MACOSX|\.)/.test(n);
const natural = (a, b) => a.localeCompare(b, 'fr', { numeric: true, sensitivity: 'base' });
const IMG_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml' };
const imgType = (n) => IMG_TYPES[String(n).split('.').pop().toLowerCase()] || 'application/octet-stream';

async function epubBook(file) {
  const entries = await zipEntries(file);
  const by = (n) => entries.find((e) => e.name === n);
  const container = by('META-INF/container.xml');
  if (!container) throw new Error('Ce fichier n’est pas un EPUB');
  const opfPath = ((await zipRead(file, container)).toString('utf8').match(/full-path="([^"]+)"/i) || [])[1];
  const opfE = opfPath && by(opfPath);
  if (!opfE) throw new Error('Livre sans manifeste');
  const opf = (await zipRead(file, opfE)).toString('utf8');
  const dir = opfPath.includes('/') ? opfPath.replace(/\/[^/]*$/, '') : '';
  const manifest = {};
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const id = (m[0].match(/\bid="([^"]+)"/i) || [])[1];
    const href = (m[0].match(/\bhref="([^"]+)"/i) || [])[1];
    if (id && href) manifest[id] = path.posix.normalize((dir ? `${dir}/` : '') + decodeURIComponent(href));
  }
  const chapters = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/gi)].map((m) => manifest[m[1]]).filter(Boolean);
  const title = textOf((opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i) || [])[1] || '');
  const author = textOf((opf.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i) || [])[1] || '') || null;
  // Couverture : <meta name="cover">, item « cover-image » (EPUB 3), sinon une image nommée « cover »
  const metaCover = (opf.match(/<meta\b[^>]*name="cover"[^>]*>/i) || [''])[0].match(/content="([^"]+)"/i);
  let cover = metaCover ? manifest[metaCover[1]] : null;
  if (!cover) {
    const it = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => m[0]).find((x) => /properties="[^"]*cover-image/i.test(x));
    const href = it && (it.match(/\bhref="([^"]+)"/i) || [])[1];
    if (href) cover = path.posix.normalize((dir ? `${dir}/` : '') + decodeURIComponent(href));
  }
  if (!cover || !isImage(cover)) cover = (entries.find((e) => isImage(e.name) && /cover|couv/i.test(e.name)) || {}).name || null;
  return { entries, chapters, title, author, cover };
}

function bookTitle(name) {
  const base = String(name)
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[._]+/g, ' ')
    // « V001 », « v12 » (scans) → « T01 », « T12 »
    .replace(/(^|[\s\-[(])v(\d{1,4})\b/gi, (_, a, n) => `${a}T${String(Number(n)).padStart(2, '0')}`)
    // « InstinctT01 » (numéro collé au titre) → « Instinct T01 »
    .replace(/([a-zà-ÿ])(T\d{1,4})\b/g, '$1 $2');
  // Numéro du tome où qu'il soit dans le nom (« Black Clover 2016 FRENCH T33 … »)
  const tm = base.match(/\b(?:t(?:ome)?|vol(?:ume)?)\s*-?\s*(\d{1,4})\b/i);
  let t = base
    .replace(/\[[^\]]*\]/g, '')
    // Auteur, uploader, année, intervalle de tomes entre parenthèses : « (Akutami) », « (Arakawa) (Cyberbad+) », « (2020) »
    .replace(/\s*\([^)]*\)/g, ' ')
    .replace(/\b(FRENCH|FR|VF|MULTi|CBZ|CBR|EPUB|PDF|Digital|NoTag|Scan)\b.*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s,:-]+$/, '')
    .trim();
  if (tm) {
    // L'année de l'édition n'est pas le numéro du tome
    t = t.replace(/\s*\(?\b(19|20)\d{2}\b\)?/g, '').trim();
    if (!new RegExp(`\\b(?:t(?:ome)?|vol(?:ume)?)\\s*-?\\s*0*${Number(tm[1])}\\b`, 'i').test(t)) t = `${t} T${tm[1].padStart(2, '0')}`;
  }
  return t || name;
}
/** Série et numéro d'après le titre (« Kaamelott, 07 … », « Jujutsu Kaisen T30 », « One Piece - Tome 12 »). */
function bookSeries(title, bd) {
  const t = String(title).replace(/\s+/g, ' ').trim();
  const pats = [
    /^(.+?)[\s,:-]+(?:t(?:ome)?|vol(?:ume)?\.?|#|n°)\s*(\d{1,4})(?:\D|$)/i,
    /^(.+?),\s*(\d{1,4})(?:\D|$)/,
    /^(.+?)\s+-\s+(\d{1,4})(?:\D|$)/,
    ...(bd ? [/^(.+?)\s+(\d{1,4})(?:\s|$)/] : []),
  ];
  for (const re of pats) {
    const m = t.match(re);
    if (m && m[1].trim().length >= 2 && !/^(19|20)\d{2}$/.test(m[2])) return { name: m[1].replace(/[\s,:-]+$/, '').trim(), index: Number(m[2]) };
  }
  return null;
}

// Lumio Livres : position de lecture par personne, titre / auteur des EPUB (lus dans le fichier) en cache
const BOOKS_STATE_FILE = path.join(DATA_DIR, 'books-state.json');
const BOOK_COVERS_DIR = path.join(DATA_DIR, 'book-covers');
let booksState = { progress: {}, meta: {} };
try {
  booksState = { ...booksState, ...JSON.parse(fs.readFileSync(BOOKS_STATE_FILE, 'utf8')) };
} catch {}
let booksStateTimer = null;
const saveBooksState = () => {
  clearTimeout(booksStateTimer);
  booksStateTimer = setTimeout(() => fs.promises.writeFile(BOOKS_STATE_FILE, JSON.stringify(booksState)).catch(() => {}), 1000);
};
const sha16 = (x) => crypto.createHash('sha1').update(x).digest('hex').slice(0, 16);
/** Identifiant d'un livre : son chemin dans le dossier « Livres » (il ne change pas si le dossier change de disque). */
function bookId(file) {
  try {
    const d = booksDir();
    const { full } = safePath(d.root, d.folder);
    if (file.startsWith(full + path.sep)) return sha16(`b:${path.relative(full, file)}`);
  } catch {}
  return sha16(file);
}
/** Titre et auteur : ceux de l'EPUB, sinon « Auteur - Titre » du nom de fichier. */
async function bookInfo(file, name, st) {
  const id = bookId(file);
  const sig = `${st.size}-${Math.round(st.mtimeMs)}-v6`; // v6 : « InstinctT01 » séparé en « Instinct T01 »
  const c = booksState.meta[id];
  if (c && c.sig === sig) return c;
  let title = bookTitle(name);
  let author = null;
  const m = title.match(/^(.+?)\s+-\s+(.+)$/);
  // « Auteur - Titre » seulement pour les livres : pour une BD, « Naruto - Édition Hokage T04 » est un titre entier
  if (m && !/\.(cbz|cbr|zip)$/i.test(name) && !/\b(t(ome)?\s*\d|vol)/i.test(m[1])) [author, title] = [m[1].trim(), m[2].trim()];
  if (/\.epub$/i.test(name)) {
    try {
      const b = await epubBook(file);
      if (b.title) title = b.title;
      if (b.author) author = b.author;
    } catch {}
  }
  const out = { sig, title, author };
  // Titre changé (ex. le numéro du tome enfin reconnu) : la couverture est recherchée de nouveau
  // (seulement si le titre a vraiment changé : retirer « (Akutami) » ne relance pas la recherche)
  const bare = (x) => String(x || '').replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').replace(/[\s,:-]+$/, '').trim();
  if (c && bare(c.title) !== bare(title)) {
    for (const ext of ['img', 'none']) fs.promises.rm(path.join(BOOK_COVERS_DIR, `${id}.v3.${ext}`), { force: true }).catch(() => {});
  }
  booksState.meta[id] = out;
  saveBooksState();
  return out;
}

/** Ancien identifiant (chemin complet) → nouveau : positions de lecture et infos reprises une fois. */
function bookMigrate(file) {
  const id = bookId(file);
  const old = sha16(file);
  if (old !== id) {
    for (const mine of Object.values(booksState.progress)) if (mine[old] && !mine[id]) (mine[id] = mine[old]), delete mine[old];
    if (booksState.meta[old] && !booksState.meta[id]) (booksState.meta[id] = booksState.meta[old]), delete booksState.meta[old];
    saveBooksState();
  }
  return id;
}

// ——— Rangement du dossier « Livres » : tout ce que la liseuse ne sait pas ouvrir devient un CBZ / un fichier lisible ———
// • .rar / .7z / .zip qui contiennent des livres (pack « Tomes 01-04 ») : décompressés dans un dossier à leur nom ;
// • .cbr (BD en RAR) : converties en .cbz ;
// • dossier rempli d'images (un tome en pages) : regroupé en un .cbz.
// Page de code des vieux ZIP Windows (CP850) pour les lettres françaises ; le reste en Latin-1
const CP850 = { 0x80: 'Ç', 0x81: 'ü', 0x82: 'é', 0x83: 'â', 0x84: 'ä', 0x85: 'à', 0x87: 'ç', 0x88: 'ê', 0x89: 'ë', 0x8a: 'è', 0x8b: 'ï', 0x8c: 'î', 0x8e: 'Ä', 0x90: 'É', 0x93: 'ô', 0x94: 'ö', 0x96: 'û', 0x97: 'ù', 0x99: 'Ö', 0x9a: 'Ü', 0xb7: 'À', 0xd2: 'Ê', 0xd4: 'È', 0xe2: 'Ô' };
function decodeName(buf) {
  const utf = buf.toString('utf8');
  if (!utf.includes('\uFFFD')) return null; // déjà bon
  const cp = [...buf].some((b) => b >= 0x80 && b < 0xa0); // octets 0x80-0x9F : CP850 (en Latin-1 ce sont des codes de contrôle)
  return [...buf].map((b) => (b < 0x80 ? String.fromCharCode(b) : cp ? CP850[b] || '_' : String.fromCharCode(b))).join('');
}
async function fixNames(dir, depth = 0) {
  if (depth > 6) return;
  const dirBuf = Buffer.isBuffer(dir) ? dir : Buffer.from(dir);
  for (const e of await fs.promises.readdir(dirBuf, { withFileTypes: true, encoding: 'buffer' }).catch(() => [])) {
    let nameBuf = e.name;
    const better = decodeName(nameBuf);
    if (better) {
      const to = Buffer.concat([dirBuf, Buffer.from(path.sep), Buffer.from(better.replace(/[/\\]/g, '_'))]);
      try {
        await fs.promises.rename(Buffer.concat([dirBuf, Buffer.from(path.sep), nameBuf]), to);
        nameBuf = Buffer.from(better);
        console.log(`Livres : nom corrigé → ${better}`);
      } catch {}
    }
    if (e.isDirectory()) await fixNames(Buffer.concat([dirBuf, Buffer.from(path.sep), nameBuf]), depth + 1);
  }
}

let bookTidyRunning = false;
let bookTidyAt = 0;
const bookTidyFailed = new Set();
const BOOK_ARCHIVE = /\.(rar|7z|zip|cbr)$/i;
async function walkFiles(dir, depth = 0, out = []) {
  if (depth > 6) return out;
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.')) continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) await walkFiles(f, depth + 1, out);
    else out.push(f);
  }
  return out;
}
/** Un .zip est une BD (images) ou un paquet de livres ? */
async function zipHoldsBooks(file) {
  try {
    const names = (await zipEntries(file)).map((e) => e.name);
    return names.some((n) => /\.(cbz|cbr|epub|pdf|rar|zip)$/i.test(n)) || !names.some(isImage);
  } catch {
    return true; // illisible comme ZIP : on laisse bsdtar essayer
  }
}
async function packCbz(srcDir, out) {
  // Noms sans « ./ » devant (sinon les pages passent pour des fichiers cachés)
  const names = (await walkFiles(srcDir)).map((f) => path.relative(srcDir, f)).filter((n) => isImage(n)).sort(natural);
  if (!names.length) throw new Error('aucune image');
  await run('bsdtar', ['--format', 'zip', '--options', 'zip:compression=store', '-cf', `${out}.tmp`, '-C', srcDir, ...names], { timeout: 30 * 60_000 });
  await fs.promises.rename(`${out}.tmp`, out);
}
// ——— PDF scanné → CBZ ———
// Un PDF de BD scannée contient une image JPEG par page : on les reprend telles quelles (aucune perte, rapide, sans outil).
// Sinon (pages dessinées autrement), pdftoppm s'il est installé. Un PDF de texte (roman) n'est pas touché.
async function pdfToCbz(file) {
  const out = file.replace(/\.pdf$/i, '.cbz');
  if (fs.existsSync(out)) return false;
  const tmp = `${file}.lumio-pages`;
  await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  await fs.promises.mkdir(tmp, { recursive: true });
  try {
    const buf = await fs.promises.readFile(file);
    const pages = (buf.toString('latin1').match(/\/Type\s*\/Page(?![a-z])/g) || []).length;
    let n = 0;
    let pos = 0;
    while ((pos = buf.indexOf('/DCTDecode', pos)) !== -1) {
      const objStart = buf.lastIndexOf(' obj', pos);
      const dict = buf.slice(Math.max(0, objStart), Math.min(buf.length, pos + 300)).toString('latin1');
      pos += 10;
      if (!/\/Subtype\s*\/Image/.test(dict)) continue;
      const w = Number((dict.match(/\/Width\s+(\d+)/) || [])[1] || 0);
      if (w && w < 300) continue; // vignettes, masques
      let st = buf.indexOf('stream', pos);
      if (st < 0) break;
      st += 6;
      if (buf[st] === 0x0d) st++;
      if (buf[st] === 0x0a) st++;
      let end = buf.indexOf('endstream', st);
      if (end < 0) break;
      while (end > st && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) end--;
      if (buf[st] !== 0xff || buf[st + 1] !== 0xd8) continue;
      n++;
      await fs.promises.writeFile(path.join(tmp, `${String(n).padStart(4, '0')}.jpg`), buf.subarray(st, end));
      pos = end;
    }
    // Une image par page (à 10 % près) : c'est un scan
    let ok = n >= 5 && (!pages || (n >= pages * 0.9 && n <= pages * 1.3));
    if (!ok) {
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
      await fs.promises.mkdir(tmp, { recursive: true });
      // Pas des JPEG par page : pdftoppm (poppler) s'il est là ; seulement pour un PDF surtout fait d'images
      const textual = /\/Font\b/.test(buf.subarray(0, Math.min(buf.length, 4e6)).toString('latin1')) && n < 5;
      if (textual) return false;
      try {
        await run('pdftoppm', ['-jpeg', '-jpegopt', 'quality=88', '-r', '120', file, path.join(tmp, 'p')], { timeout: 30 * 60_000 });
        ok = (await fs.promises.readdir(tmp)).some((x) => /\.jpg$/i.test(x));
      } catch {
        return false;
      }
    }
    if (!ok) return false;
    await packCbz(tmp, out);
    // Le PDF laisse la place au CBZ (sinon le tome apparaît deux fois)
    await fs.promises.unlink(file).catch(() => {});
    return true;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
// ——— BD en RAR lue tout de suite : copie CBZ dans le dossier de données (le rangement convertira l'original ensuite) ———
const CBZ_CACHE = path.join(DATA_DIR, 'cbz-cache');
const cbzBusy = new Map();
async function readableZip(file) {
  try {
    await zipEntries(file);
    return file;
  } catch {}
  const st = await fs.promises.stat(file);
  const out = path.join(CBZ_CACHE, `${crypto.createHash('sha1').update(file).digest('hex').slice(0, 20)}.cbz`);
  const have = await fs.promises.stat(out).catch(() => null);
  if (have && have.mtimeMs >= st.mtimeMs) return out;
  if (!cbzBusy.has(out))
    cbzBusy.set(
      out,
      (async () => {
        await fs.promises.mkdir(CBZ_CACHE, { recursive: true });
        // Vieilles copies : on garde les 30 plus récentes (≈ quelques Go au plus)
        const old = (await fs.promises.readdir(CBZ_CACHE).catch(() => [])).filter((n) => n.endsWith('.cbz'));
        if (old.length > 30) {
          const withT = await Promise.all(old.map(async (n) => [n, (await fs.promises.stat(path.join(CBZ_CACHE, n)).catch(() => ({ mtimeMs: 0 }))).mtimeMs]));
          for (const [n] of withT.sort((a, b) => a[1] - b[1]).slice(0, old.length - 30)) await fs.promises.unlink(path.join(CBZ_CACHE, n)).catch(() => {});
        }
        const tmp = `${out}.dir`;
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
        await fs.promises.mkdir(tmp, { recursive: true });
        try {
          try {
            await run('unrar', ['x', '-o+', '-y', '-p-', file, `${tmp}${path.sep}`], { timeout: 10 * 60_000 });
          } catch {
            await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
            await fs.promises.mkdir(tmp, { recursive: true });
            await run('bsdtar', ['-xf', file, '-C', tmp], { timeout: 10 * 60_000 });
          }
          await packCbz(tmp, out);
          console.log(`Livres : ${path.basename(file)} ouvert depuis une copie CBZ`);
        } catch (e) {
          throw new Error(`Archive illisible : ni ZIP ni RAR lisible (protégée par mot de passe ou abîmée ?)`);
        } finally {
          await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
        }
      })().finally(() => cbzBusy.delete(out))
    );
  await cbzBusy.get(out);
  return out;
}
async function bookTidy(force) {
  if (bookTidyRunning || (!force && Date.now() - bookTidyAt < 2 * 60e3)) return;
  const d = booksDir();
  if (!d) return;
  bookTidyRunning = true;
  bookTidyAt = Date.now();
  try {
    const { full } = safePath(d.root, d.folder);
    // 00. Noms de fichiers mal encodés (archives faites sous Windows : « �dition ») : renommés en vrai UTF-8,
    //     sinon ils sont illisibles (ENOENT) pour tout le reste
    await fixNames(full).catch(() => {});
    // 0. Fichier sans la bonne extension (nom tronqué par l'hébergeur) : RAR / ZIP / 7z reconnus à leurs premiers octets
    for (const f of await walkFiles(full)) {
      const ext = path.extname(f).toLowerCase();
      if (BOOK_EXT[ext] || /\.(rar|7z|zip|jpe?g|png|webp|gif|txt|nfo|url|part|lumio-part|tmp)$/i.test(f)) continue;
      try {
        const fh = await fs.promises.open(f, 'r');
        const { buffer } = await fh.read(Buffer.alloc(8), 0, 8, 0);
        await fh.close();
        const kind = buffer.slice(0, 4).toString('latin1') === 'Rar!' ? '.rar' : buffer[0] === 0x50 && buffer[1] === 0x4b ? '.zip' : buffer[0] === 0x37 && buffer[1] === 0x7a && buffer[2] === 0xbc ? '.7z' : buffer.slice(0, 4).toString('latin1') === '%PDF' ? '.pdf' : null;
        if (kind) {
          await fs.promises.rename(f, `${f}${kind}`);
          console.log(`Livres : ${path.basename(f)} reconnu comme ${kind}`);
        }
      } catch {}
    }
    // 1. Archives de livres → dossier
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const f of await walkFiles(full)) {
        const name = path.basename(f);
        if (!/\.(rar|7z|zip)$/i.test(name) || name.endsWith('.part') || bookTidyFailed.has(f)) continue;
        const part = name.match(/\.part(\d+)\.rar$/i);
        if (part && Number(part[1]) !== 1) continue;
        if (/\.zip$/i.test(name) && !(await zipHoldsBooks(f))) continue; // BD en .zip : lisible telle quelle
        const out = path.join(path.dirname(f), name.replace(/(\.part\d+)?\.(rar|7z|zip)$/i, ''));
        try {
          await fs.promises.mkdir(out, { recursive: true });
          // RAR (surtout en plusieurs parties) : unrar d'abord, il suit les .part2, .part3… ; sinon bsdtar
          let okRar = false;
          if (/\.rar$/i.test(name)) {
            try {
              await run('unrar', ['x', '-o+', '-y', '-p-', f, `${out}${path.sep}`], { timeout: 60 * 60_000 });
              okRar = true;
            } catch {}
          }
          if (!okRar) await run('bsdtar', ['-xf', f, '-C', out], { timeout: 60 * 60_000 });
          await fs.promises.unlink(f).catch(() => {});
          if (part) for (const n of await fs.promises.readdir(path.dirname(f)).catch(() => [])) if (/\.part\d+\.rar$/i.test(n) && n.startsWith(name.replace(/\.part\d+\.rar$/i, ''))) await fs.promises.unlink(path.join(path.dirname(f), n)).catch(() => {});
          changed = true;
          console.log(`Livres : ${name} décompressé`);
        } catch (e) {
          // Archive abîmée ou protégée par mot de passe : pas de dossier vide, et on ne réessaie pas à chaque fois
          await fs.promises.rmdir(out).catch(() => {});
          bookTidyFailed.add(f);
          console.log(`Livres : ${name} pas décompressé (${e.message})`);
        }
      }
      if (!changed) break;
    }
    // 2. .cbr → .cbz
    for (const f of await walkFiles(full)) {
      if (!/\.cbr$/i.test(f)) continue;
      const tmp = `${f}.lumio-tmp`;
      try {
        // Certains .cbr sont en fait des ZIP : il suffit de les renommer
        let isZip = false;
        try {
          isZip = (await zipEntries(f)).some((e) => isImage(e.name));
        } catch {}
        const out = f.replace(/\.cbr$/i, '.cbz');
        if (isZip) await fs.promises.rename(f, out);
        else {
          await fs.promises.mkdir(tmp, { recursive: true });
          // RAR5 / archives « solides » : bsdtar ne sait pas toujours les lire → unrar d'abord, bsdtar en secours
          try {
            await run('unrar', ['x', '-o+', '-y', '-p-', f, `${tmp}${path.sep}`], { timeout: 30 * 60_000 });
          } catch (e) {
            await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
            await fs.promises.mkdir(tmp, { recursive: true });
            await run('bsdtar', ['-xf', f, '-C', tmp], { timeout: 30 * 60_000 });
          }
          await packCbz(tmp, out);
          await fs.promises.unlink(f).catch(() => {});
        }
        console.log(`Livres : ${path.basename(f)} converti en CBZ`);
      } catch (e) {
        console.log(`Livres : ${path.basename(f)} pas converti (${e.message})`);
      } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
    // 2 bis. PDF de BD / mangas scannés → .cbz (une image par page) : lus comme les autres BD, page par page
    for (const f of await walkFiles(full)) {
      if (!/\.pdf$/i.test(f) || bookTidyFailed.has(f)) continue;
      try {
        if (await pdfToCbz(f)) console.log(`Livres : ${path.basename(f)} converti en CBZ`);
        else bookTidyFailed.add(f); // PDF de texte (roman…) : il reste en PDF
      } catch (e) {
        bookTidyFailed.add(f);
        console.log(`Livres : ${path.basename(f)} pas converti (${e.message})`);
      }
    }
    // 3. Dossier de pages (au moins 8 images, aucun autre livre dedans) → un .cbz du même nom
    const dirs = new Map();
    for (const f of await walkFiles(full)) {
      const dir = path.dirname(f);
      if (dir === full) continue;
      const e = dirs.get(dir) || { img: 0, other: 0 };
      if (isImage(path.basename(f))) e.img++;
      else if (BOOK_EXT[path.extname(f).toLowerCase()]) e.other++;
      dirs.set(dir, e);
    }
    for (const [dir, e] of dirs) {
      if (e.img < 8 || e.other) continue;
      const kids = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      if (kids.some((k) => k.isDirectory())) continue;
      try {
        await packCbz(dir, `${dir}.cbz`);
        await fs.promises.rm(dir, { recursive: true, force: true });
        console.log(`Livres : ${path.basename(dir)} regroupé en CBZ`);
      } catch (err) {
        console.log(`Livres : ${path.basename(dir)} pas regroupé (${err.message})`);
      }
    }
    // 4. Tomes posés en vrac à la racine (« One Piece T103.cbz ») → rangés dans le dossier de leur série
    //    (« One Piece/ »), créé s'il n'existe pas ; un dossier existant au nom proche est réutilisé
    await bookFolderize(full).catch((e) => console.log(`Livres : rangement en dossiers impossible (${e.message})`));
  } finally {
    bookTidyRunning = false;
  }
}

// Dossiers « de catégorie » (on range dedans plutôt qu'à côté)
const BOOK_CATEGORY_DIR = /^(mangas?|manhwas?|webtoons?|bd|bds|comics?|bandes? dessin[ée]es?|livres?|romans?|ebooks?|scans?)$/i;
/** Deux noms de série désignent-ils la même série ? (« Tsugai - Daemons of the Shadow Realm » = « Daemons of the Shadow Realm ») */
function sameSeries(a, b) {
  const na = bookNorm(a);
  const nb = bookNorm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const parts = (x) => String(x).split(/\s+[-–]\s+|\s*:\s+/).map(bookNorm).filter((p) => p.length >= 4);
  return parts(a).includes(nb) || parts(b).includes(na);
}
/** Un tome rangé dans « Tsugai - Daemons of the Shadow Realm/ » mais nommé « Daemons of the Shadow Realm T08 » prend le nom
 *  du dossier : tous les tomes d'une série se regroupent en une seule collection dans l'appli. */
function bookTitleInFolder(title, rel, kind) {
  if (kind !== 'bd') return title;
  // Série en parties (« Dragon Ball Z - 1re partie T01 ») : numérotée à la suite plus loin (bookMergeParts)
  if (PART_RE.test(String(title))) return title;
  const segs = String(rel).split('/').slice(0, -1).filter((x) => !BOOK_CATEGORY_DIR.test(x));
  const folder = segs[0];
  if (!folder) return title;
  const ser = bookSeries(title, true);
  if (!ser || bookNorm(ser.name) === bookNorm(folder) || !(sameSeries(folder, ser.name) || moreSpecificSeries(folder, ser.name))) return title;
  return `${folder} T${String(ser.index).padStart(2, '0')}`;
}
/** Nom de série d'un dossier de téléchargement (« Dragon Ball SD - Tomes 1-6 [Team] » → « Dragon Ball SD »). */
function downloadSeriesName(dir) {
  const t = bookTitle(dir);
  const ser = bookSeries(t, true);
  const n = (ser ? ser.name : t.replace(/\s*\b(T\d{1,4}\b.*|tomes?\b.*|int[ée]grale?\b.*)$/i, '')).replace(/[\s,:-]+$/, '').trim();
  return n.length >= 2 ? n : null;
}
/** « Dragon Ball en couleurs » est une édition plus précise de « Dragon Ball » (mais pas « Dragon Ball - Tome »). */
function moreSpecificSeries(specific, general) {
  const a = bookNorm(specific);
  const b = bookNorm(general);
  if (!a || !b || a === b || !a.startsWith(b + ' ')) return false;
  return !/^(t(ome)?s?|vol(ume)?s?|int[ée]grale?|integral|cbz|cbr|fr|french|vf)\b/.test(a.slice(b.length + 1));
}
/** Joli nom de dossier pour une série */
function seriesFolderName(name) {
  let n = String(name).replace(/[\\/:*?"<>|]+/g, ' - ').replace(/\s+/g, ' ').replace(/^[\s.-]+|[\s.-]+$/g, '');
  if (n === n.toUpperCase() && /[A-Z]{3}/.test(n)) n = n.toLowerCase().replace(/(^|\s)(\p{L})/gu, (m, a, c) => a + c.toUpperCase());
  return n.slice(0, 120);
}
/**
 * Range chaque tome dans le dossier de sa série :
 *  - tomes en vrac à la racine (« One Piece T103.cbz ») ;
 *  - tomes dans des dossiers de téléchargement (« One Piece (01-100+3HS) (Oda) [Digital] (PRiNTER) », « Bleach.74.Tomes… »,
 *    « One Piece T111 - FR - Ebook Officiel ») → « One Piece/ », « Bleach/ » ;
 *  - un dossier existant au nom proche est réutilisé (« Tsugai - Daemons of the Shadow Realm » pour « Daemons of the Shadow Realm »).
 * Les dossiers de téléchargement vidés (il ne reste que .nfo, .txt, images de présentation) sont supprimés.
 * La lecture en cours, le titre et la couverture suivent chaque tome déplacé.
 */
async function bookFolderize(full) {
  const top = await fs.promises.readdir(full, { withFileTypes: true }).catch(() => []);
  // Où ranger : la racine, et chaque dossier de catégorie (Mangas/, BD/…)
  const bases = [full, ...top.filter((e) => e.isDirectory() && BOOK_CATEGORY_DIR.test(e.name)).map((e) => path.join(full, e.name))];
  let moved = 0;
  const touched = new Set();
  for (const base of bases) {
    const kids = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => []);
    const folders = kids.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !BOOK_CATEGORY_DIR.test(e.name)).map((e) => e.name);
    // Dossier de série « propre » : son nom est lui-même un nom de série (pas de [ ], ( ), « Tomes », numéros…)
    const clean = (n) => !/[[\]()]|\b(tomes?|int[ée]grale?|integral|t\d{1,4}|v\d{1,4}|cbz|cbr|epub|pdf|fr|french|vf|digital|officiel)\b|\d{2,}/i.test(n.replace(/[._]+/g, ' '));
    const findFolder = (series) => folders.find((f) => clean(f) && sameSeries(f, series));
    const files = [];
    for (const e of kids) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(base, e.name);
      if (e.isFile()) files.push({ file: p, from: null });
      else if (e.isDirectory() && !BOOK_CATEGORY_DIR.test(e.name)) {
        // Fichiers d'un dossier de série propre : déjà rangés
        if (clean(e.name)) continue;
        for (const f of await walkFiles(p)) files.push({ file: f, from: p });
      }
    }
    for (const { file, from } of files) {
      const ext = path.extname(file).toLowerCase();
      const kind = BOOK_EXT[ext];
      if (!kind || kind === 'audio' || file.endsWith('.part')) continue;
      const nm = path.basename(file);
      // Série d'après le nom du fichier, sinon d'après le dossier de téléchargement
      const ser = bookSeries(bookTitle(nm), kind === 'bd');
      const fromName = from ? downloadSeriesName(path.basename(from)) : null;
      let seriesName = (ser && ser.name) || fromName;
      // Édition précise d'après le dossier de téléchargement : « Dragon Ball en couleurs », « Dragon Ball Super »…
      // (des tomes nommés « Dragon Ball T03 » ne doivent pas rejoindre la série classique)
      if (ser && fromName && moreSpecificSeries(fromName, ser.name)) seriesName = fromName;
      if (!seriesName || bookNorm(seriesName).length < 2) continue;
      let folder = findFolder(seriesName);
      if (!folder) {
        folder = seriesFolderName(seriesName);
        if (!folder) continue;
        await fs.promises.mkdir(path.join(base, folder), { recursive: true });
        folders.push(folder);
        console.log(`Livres : dossier « ${folder} » créé`);
      }
      const to = path.join(base, folder, nm);
      if (to === file) continue;
      const me = await fs.promises.stat(file).catch(() => null);
      if (!me) continue;
      // Fichier encore en cours d'écriture (téléchargement, décompression) : on attend le prochain passage
      if (Date.now() - me.mtimeMs < 3 * 60_000) continue;
      const there = await fs.promises.stat(to).catch(() => null);
      if (there) {
        if (!from) continue;
        // Déjà rangé sous le même nom : on garde la version la plus complète (la plus grosse), l'autre est retirée
        if (me.size > there.size) {
          await fs.promises.rename(file, to).catch(() => {});
          console.log(`Livres : « ${nm} » remplacé par la version plus complète`);
        } else {
          await fs.promises.unlink(file).catch(() => {});
          console.log(`Livres : doublon « ${nm} » retiré`);
        }
        touched.add(from);
        filePosterCache.clear();
        continue;
      }
      const oldId = bookId(file);
      const side = bookSideCover(file);
      try {
        await fs.promises.rename(file, to);
      } catch {
        continue;
      }
      // La couverture mise à la main suit le tome
      if (side) await fs.promises.rename(side, to.slice(0, -path.extname(to).length) + path.extname(side)).catch(() => {});
      const newId = bookId(to);
      for (const mine of Object.values(booksState.progress || {})) if (mine[oldId] && !mine[newId]) (mine[newId] = mine[oldId]), delete mine[oldId];
      if (booksState.meta[oldId]) (booksState.meta[newId] = booksState.meta[oldId]), delete booksState.meta[oldId];
      for (const x of ['img', 'none']) await fs.promises.rename(path.join(BOOK_COVERS_DIR, `${oldId}.v3.${x}`), path.join(BOOK_COVERS_DIR, `${newId}.v3.${x}`)).catch(() => {});
      if (from) touched.add(from);
      moved++;
    }
  }
  // Dossiers de téléchargement vidés : supprimés s'il ne reste que des petits fichiers sans importance
  for (const dir of touched) {
    const left = await walkFiles(dir);
    const junk = left.every((f) => /\.(nfo|txt|url|sfv|md5|db|ini|jpe?g|png|webp|gif|html?)$/i.test(f));
    const pics = left.filter((f) => isImage(path.basename(f))).length;
    if (junk && pics <= 6) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      console.log(`Livres : dossier « ${path.basename(dir)} » vidé et supprimé`);
    }
  }
  if (moved) {
    saveBooksState();
    filePosterCache.clear();
    console.log(`Livres : ${moved} tome(s) rangé(s) dans le dossier de leur série`);
  }
  return moved;
}

// Scans en cours (Scanner un tome) : en mémoire ; un scan abandonné est effacé au bout de 24 h
const scanJobs = new Map();
async function scanFinish(job) {
  job.state = 'building';
  try {
    const files = (await fs.promises.readdir(job.work)).filter((f) => /^\d{4}\.(jpg|png)$/.test(f)).sort();
    if (files.length < job.total) throw new Error(`${files.length} pages reçues sur ${job.total}`);
    // CBZ = zip des images dans l'ordre, sans recompression (les JPEG le sont déjà)
    const part = `${job.target}.part`;
    await run('bsdtar', ['--format', 'zip', '--options', 'zip:compression=store', '-cf', part, '-C', job.work, ...files], { timeout: 10 * 60_000 });
    if (fs.existsSync(job.target)) throw new Error('Un tome du même nom est apparu entre-temps');
    await fs.promises.rename(part, job.target);
    await fs.promises.rm(job.work, { recursive: true, force: true });
    job.state = 'done';
    console.log(`Livres : tome scanné ${path.basename(job.target)} (${files.length} pages, par ${job.by})`);
    notify({ title: '📖 Tome scanné', message: `${job.series} — tome ${job.tome} (${files.length} pages) est dans Lumio Livres`, tags: 'books' }).catch(() => {});
  } catch (e) {
    job.state = 'error';
    job.error = String(e.message || e);
    console.log(`Livres : scan de ${job.series} T${job.tome} en échec — ${job.error}`);
  }
}
setInterval(() => {
  for (const [id, j] of scanJobs) {
    if (Date.now() - j.at < 24 * 3600e3) continue;
    scanJobs.delete(id);
    fs.promises.rm(j.work, { recursive: true, force: true }).catch(() => {});
  }
}, 3600e3);

async function bookLibrary() {
  const dir = booksDir();
  if (!dir) return { dir: null, books: [] };
  const { full } = safePath(dir.root, dir.folder);
  await fs.promises.mkdir(full, { recursive: true }).catch(() => {});
  const found = [];
  const walk = async (rel, depth) => {
    if (depth > 5 || found.length > 3000) return;
    let list = [];
    try { list = await fs.promises.readdir(path.join(full, rel), { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r, depth + 1);
      else if (BOOK_EXT[path.extname(e.name).toLowerCase()] && !e.name.endsWith('.part')) {
        try { found.push({ rel: r, name: e.name, st: await fs.promises.stat(path.join(full, r)) }); } catch {}
      }
    }
  };
  await walk('', 0);
  const infos = new Map();
  for (const f of found) infos.set(f.rel, await bookInfo(path.join(full, f.rel), f.name, f.st));
  bookCoversWarm(found.map((f) => path.join(full, f.rel)));
  return {
    dir,
    books: found
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
      .map((f) => {
        const rel = dir.folder ? `${dir.folder}/${f.rel}` : f.rel;
        const info = infos.get(f.rel);
        return {
          id: bookMigrate(path.join(full, f.rel)),
          name: f.name,
          title: bookTitleInFolder(info.title, f.rel, BOOK_EXT[path.extname(f.name).toLowerCase()]),
          author: info.author,
          folder: f.rel.includes('/') ? f.rel.replace(/\/[^/]*$/, '') : '',
          path: rel,
          format: BOOK_EXT[path.extname(f.name).toLowerCase()],
          size: f.st.size,
          modified: f.st.mtime.toISOString(),
          token: bookSign(dir.root, rel),
          // Version de la couverture (date du fichier gardé sur le serveur) : le téléphone la retélécharge quand elle change
          coverV: bookCoverVersion(path.join(full, f.rel)),
          // BD / CBZ : « manga » ou « bd » (dossier, sinon série trouvée sur MangaDex)
          comic: BOOK_EXT[path.extname(f.name).toLowerCase()] === 'bd' ? comicKind(f.rel, info.title) : undefined,
        };
      })
      .map((b, _, all) => bookMergeParts(b, all)),
  };
}
/** Séries en « parties » (Dragon Ball Z - 1re partie T01 … 8ème partie T06) : une seule collection, tomes numérotés à la suite.
 *  Le décalage de chaque partie = nombre de tomes des parties d'avant (le plus grand numéro trouvé dans chacune). */
const PART_RE = /^(.+?)\s*[-–:]\s*(\d{1,2})\s*(?:re|er|ère|e|ème|eme|nd|nde)?\s+partie\b.*?\bT(\d{1,3})\b/i;
let partsMemo = { list: null, offsets: null };
function bookMergeParts(b, all) {
  if (b.format !== 'bd') return b;
  const m = String(b.title).match(PART_RE);
  if (!m) return b;
  if (partsMemo.list !== all) {
    // Plus grand tome de chaque partie, par série
    const max = new Map();
    for (const x of all) {
      const k = x.format === 'bd' && String(x.title).match(PART_RE);
      if (!k) continue;
      const key = `${bookNorm(k[1])}|${Number(k[2])}`;
      max.set(key, Math.max(max.get(key) || 0, Number(k[3])));
    }
    const offsets = new Map();
    for (const key of max.keys()) {
      const [ser, part] = key.split('|');
      let off = 0;
      for (let p = 1; p < Number(part); p++) off += max.get(`${ser}|${p}`) || 0;
      offsets.set(key, off);
    }
    partsMemo = { list: all, offsets };
  }
  const off = partsMemo.offsets.get(`${bookNorm(m[1])}|${Number(m[2])}`) || 0;
  const n = off + Number(m[3]);
  return { ...b, title: `${m[1].trim()} T${String(n).padStart(2, '0')}` };
}

/** Couverture d'un livre : celle de l'EPUB, 1re planche d'un CBZ, sinon cherchée en ligne (gardée sur le serveur). */
const sniffType = (buf) => (buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : buf[0] === 0x52 && buf[1] === 0x49 ? 'image/webp' : 'image/jpeg');
/** Saturation moyenne d'une image (0 = noir et blanc) : une 1re page en noir et blanc n'est pas une couverture. */
async function imageSaturation(buf) {
  const tmp = path.join(require('os').tmpdir(), `lumio-cov-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.promises.writeFile(tmp, buf);
    const out = await run('ffmpeg', ['-v', 'error', '-i', tmp, '-vf', 'scale=96:-1,signalstats,metadata=print:key=lavfi.signalstats.SATAVG:file=-', '-frames:v', '1', '-f', 'null', '-'], { timeout: 20_000 });
    const m = String(out).match(/SATAVG=([\d.]+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  } finally {
    fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}
/** Couverture choisie à la main : image rangée à côté du tome, même nom (« Dragon Ball T05.jpg » pour « Dragon Ball T05.cbz »). */
const COVER_SIDE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];
function bookSideCover(file) {
  const base = file.slice(0, -path.extname(file).length);
  for (const e of COVER_SIDE_EXT) if (fs.existsSync(base + e)) return base + e;
  return null;
}
function bookCoverVersion(file) {
  try {
    const side = bookSideCover(file);
    return Math.round(fs.statSync(side || path.join(BOOK_COVERS_DIR, `${bookId(file)}.v3.img`)).mtimeMs);
  } catch {
    return 0;
  }
}
/** Prépare les couvertures en arrière-plan (2 à la fois) : elles sont déjà prêtes quand on ouvre l'onglet. */
let coversWarming = false;
function bookCoversWarm(files) {
  if (coversWarming) return;
  coversWarming = true;
  (async () => {
    const todo = [];
    for (const f of files) {
      const id = bookId(f);
      const ok = await fs.promises.access(path.join(BOOK_COVERS_DIR, `${id}.v3.img`)).then(() => true, () => false);
      const none = await fs.promises.access(path.join(BOOK_COVERS_DIR, `${id}.v3.none`)).then(() => true, () => false);
      if (!ok && !none) todo.push(f);
    }
    const work = async () => {
      while (todo.length) await bookCover(todo.shift()).catch(() => {});
    };
    await Promise.all([work(), work()]);
    // Anciennes couvertures (souvent japonaises) : supprimées une fois les nouvelles prêtes
    for (const n of await fs.promises.readdir(BOOK_COVERS_DIR).catch(() => [])) {
      if (!n.includes('.v3.')) fs.promises.rm(path.join(BOOK_COVERS_DIR, n), { force: true }).catch(() => {});
    }
  })().finally(() => (coversWarming = false));
}
// ——— Mangas ou BD ? ———
// D'abord le dossier (« Mangas », « BD », « Comics »), sinon la série cherchée une fois sur MangaDex (trouvée = manga,
// sinon BD) ; résultat gardé. Les séries pas encore vérifiées passent en arrière-plan (une à la fois).
const comicQueue = new Set();
let comicRunning = false;
function comicKind(rel, title) {
  const dir = String(rel).toLowerCase();
  if (/(^|\/)(mangas?|manhwas?|webtoons?|scans?)(\/|$)/.test(dir)) return 'manga';
  if (/(^|\/)(bd|bds|comics?|bandes? dessin[ée]es?|franco)(\/|$)/.test(dir)) return 'bd';
  const ser = bookSeries(title, true);
  const name = ser ? ser.name : title;
  const key = bookNorm(name);
  const known = (booksState.comicKind ||= {})[key];
  if (known) return known;
  if (key) comicQueue.add(name);
  setTimeout(comicRun, 2000);
  return 'manga'; // en attendant : la plupart des CBZ sont des mangas
}
async function comicRun() {
  if (comicRunning || !comicQueue.size) return;
  comicRunning = true;
  try {
    for (const name of [...comicQueue].slice(0, 30)) {
      comicQueue.delete(name);
      const info = await seriesInfo(name).catch(() => undefined);
      if (info === undefined) continue; // MangaDex injoignable : on réessaiera
      booksState.comicKind[bookNorm(name)] = info ? 'manga' : 'bd';
      await sleep(400);
    }
    saveBooksState();
  } finally {
    comicRunning = false;
    if (comicQueue.size) setTimeout(comicRun, 5000);
  }
}

// ——— Découvrir : mangas du moment (AniList), top livres et top livres audio (Apple Books France) ———
const discoverCache = new Map();
async function discoverList(kind) {
  const hit = discoverCache.get(kind);
  if (hit && Date.now() - hit.at < 12 * 3600_000) return hit.items;
  let items = [];
  const big = (u) => String(u || '').replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/400x600bb.$2');
  const getJson = async (url, opts) => (await fetch(url, { signal: AbortSignal.timeout(12000), ...opts }).catch(() => null))?.json().catch(() => null);
  // Nom de série sans « Tome 3 », « T03 », « Vol. 2 » (pour regrouper et pour la recherche)
  const serieOf = (t) => String(t || '').replace(/\s*[-–:,]?\s*(tome|t|vol\.?|volume)\s*\d+.*$/i, '').trim();
  const googleNewest = async (subject) => {
    const j = await getJson(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`subject:${subject}`)}&langRestrict=fr&orderBy=newest&printType=books&maxResults=40`);
    const seen = new Set();
    const out = [];
    for (const v of (j && j.items) || []) {
      const vi = v.volumeInfo || {};
      const name = serieOf(vi.title);
      const key = bookNorm(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const img = vi.imageLinks && (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail);
      out.push({ rank: out.length + 1, title: vi.title, search: name, author: (vi.authors || [])[0] || vi.publisher || null, year: vi.publishedDate ? Number(String(vi.publishedDate).slice(0, 4)) : null, cover: img ? String(img).replace(/^http:/, 'https:').replace('&edge=curl', '') : null });
    }
    return out;
  };
  if (kind === 'manga') {
    // Nouvelles séries commencées en 2026 ou après, les plus suivies d'abord (AniList)
    const query = `query { Page(perPage: 30) { media(type: MANGA, sort: [POPULARITY_DESC], isAdult: false, startDate_greater: 20251231) { title { romaji english } coverImage { large } startDate { year } averageScore countryOfOrigin } } }`;
    const j = await getJson('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query }) });
    items = ((j && j.data && j.data.Page && j.data.Page.media) || []).map((m, i) => ({
      rank: i + 1,
      title: m.title.english || m.title.romaji,
      search: m.title.romaji || m.title.english,
      author: [m.countryOfOrigin === 'KR' ? 'Manhwa' : m.countryOfOrigin === 'CN' ? 'Manhua' : null, m.averageScore ? `${m.averageScore} %` : null].filter(Boolean).join(' · ') || null,
      year: m.startDate && m.startDate.year,
      cover: m.coverImage && m.coverImage.large,
    }));
  } else if (kind === 'manga-fr') {
    // Derniers tomes de mangas parus en français (Google Books, les plus récents d'abord, une ligne par série)
    items = await googleNewest('manga');
  } else if (kind === 'bd') {
    // Top BD Apple Books France (rayon BD et romans graphiques, sans les mangas), sinon les dernières BD parues
    const o = await getJson('https://itunes.apple.com/fr/rss/toppaidebooks/limit=60/genre=9026/json');
    items = ((o && o.feed && o.feed.entry) || [])
      .filter((x) => !/manga/i.test((x.category && x.category.attributes && x.category.attributes.label) || ''))
      .map((x, i) => ({
        rank: i + 1,
        title: x['im:name'] && x['im:name'].label,
        search: serieOf(x['im:name'] && x['im:name'].label),
        author: x['im:artist'] && x['im:artist'].label,
        year: null,
        cover: big(((x['im:image'] || []).slice(-1)[0] || {}).label),
      }));
    if (!items.length) items = await googleNewest('"bandes dessinées"');
  } else {
    // Livres audio : classement Apple Books France
    const j = await getJson('https://rss.applemarketingtools.com/api/v2/fr/audio-books/top/25/audio-books.json');
    items = ((j && j.feed && j.feed.results) || []).map((x, i) => ({ rank: i + 1, title: x.name, search: x.name, author: x.artistName, year: null, cover: big(x.artworkUrl100) }));
    if (!items.length) {
      const o = await getJson('https://itunes.apple.com/fr/rss/topaudiobooks/limit=25/json');
      items = ((o && o.feed && o.feed.entry) || []).map((x, i) => ({
        rank: i + 1,
        title: x['im:name'] && x['im:name'].label,
        search: x['im:name'] && x['im:name'].label,
        author: x['im:artist'] && x['im:artist'].label,
        year: null,
        cover: big(((x['im:image'] || []).slice(-1)[0] || {}).label),
      }));
    }
  }
  items = items.filter((x) => x.title);
  if (items.length) discoverCache.set(kind, { at: Date.now(), items });
  return items;
}

/** Tomes d'une série parus en français (Google Books) : numéro → date, ISBN, image. Les tomes à venir à part. */
async function frenchTomes(series) {
  const key = bookNorm(series);
  if (key.length < 2) return null;
  const out = new Map();
  const soon = new Map();
  const today = new Date().toISOString().slice(0, 10);
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // « Ripper - Tome 05 », « Ripper T05 », « Ripper. Vol. 5 », « Ripper, volume 5 »
  const tomeRe = new RegExp(`^${esc(key)}\\s+(?:tome|t|vol|volume|n)\\s*0*(\\d{1,3})(?:\\s|$)`);
  const add = (n, entry) => {
    if (!n || n > 400) return;
    const target = entry.date && entry.date.length >= 10 && entry.date > today ? soon : out;
    const cur = target.get(n);
    if (!cur) target.set(n, entry);
    else target.set(n, { ...entry, ...Object.fromEntries(Object.entries(cur).filter(([, v]) => v)) });
  };
  const skip = (full) => /\b(pack|coffret|integrale|tomes|edition collector|artbook|guide)\b/.test(full);
  // 1) Apple Books France (fiable, sans clé) : « Ripper - Tome 5 » en livre numérique, avec sa date de sortie
  try {
    const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(series)}&country=fr&media=ebook&entity=ebook&limit=200`, { signal: AbortSignal.timeout(10000) });
    const j = r.ok ? await r.json() : null;
    for (const it of (j && j.results) || []) {
      const full = bookNorm(it.trackName);
      if (skip(full)) continue;
      const m = full.match(tomeRe);
      const art = it.artworkUrl100 ? String(it.artworkUrl100).replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/400x600bb.$2') : null;
      if (m) add(Number(m[1]), { date: it.releaseDate ? String(it.releaseDate).slice(0, 10) : null, isbn: null, title: it.trackName, cover: art });
    }
    if (!r.ok) console.log(`Tomes parus (${series}) : Apple Books répond ${r.status}`);
  } catch (e) {
    console.log(`Tomes parus (${series}) : Apple Books injoignable (${e.message})`);
  }
  // 2) Google Books (papier, avec ISBN) : peut refuser sans clé, on fait sans
  for (const start of [0, 40]) {
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`intitle:"${series}"`)}&langRestrict=fr&printType=books&maxResults=40&startIndex=${start}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (!resp || !resp.ok) {
      console.log(`Tomes parus (${series}) : Google Books ${resp ? `répond ${resp.status}` : 'injoignable'}`);
      break;
    }
    const j = await resp.json().catch(() => null);
    const items = (j && j.items) || [];
    for (const it of items) {
      const vi = it.volumeInfo || {};
      if (vi.language && vi.language !== 'fr') continue;
      const full = bookNorm([vi.title, vi.subtitle].filter(Boolean).join(' '));
      // Pas les packs, coffrets, intégrales (« tomes 1, 2, 3 »)
      if (skip(full)) continue;
      const m = full.match(tomeRe);
      const n = m && Number(m[1]);
      if (!n) continue;
      const date = String(vi.publishedDate || '');
      const isbn = (vi.industryIdentifiers || []).find((x) => x.type === 'ISBN_13')?.identifier || null;
      const img = vi.imageLinks && (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail);
      const entry = { date: date || null, isbn, title: [vi.title, vi.subtitle].filter(Boolean).join(' – '), cover: img ? String(img).replace(/^http:/, 'https:') : null };
      add(n, entry);
    }
    if (items.length < 40) break;
  }
  for (const n of out.keys()) soon.delete(n);
  return { out, soon };
}

/** Tomes parus d'une série sur MangaDex (numéros et couvertures, en français s'il y en a), gardés 24 h. */
const seriesInfoCache = new Map();
async function seriesInfo(series) {
  const k = bookNorm(series);
  const hit = seriesInfoCache.get(k);
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.v;
  const ua = { 'User-Agent': 'Lumio/1.0 (serveur familial)' };
  const j = await (await fetch(`https://api.mangadex.org/manga?title=${encodeURIComponent(series)}&limit=10&order[relevance]=desc`, { headers: ua, signal: AbortSignal.timeout(10000) })).json();
  const want = coverWords(series);
  // Titre identique d'abord (« One Piece », pas « One Piece Party »), sinon celui qui contient tous les mots
  const titlesOf = (m) => [...Object.values(m.attributes?.title || {}), ...(m.attributes?.altTitles || []).flatMap((x) => Object.values(x))].map(String);
  const list = j.data || [];
  const manga =
    list.find((m) => titlesOf(m).some((t) => bookNorm(t) === k)) ||
    list.find((m) => titlesOf(m).some((t) => {
      const got = coverWords(t);
      return want.length && want.every((w) => got.includes(w));
    }));
  let v = null;
  if (manga) {
    const covers = [];
    for (let off = 0; off < 500; off += 100) {
      const c = await (await fetch(`https://api.mangadex.org/cover?manga[]=${manga.id}&limit=100&offset=${off}&order[volume]=asc`, { headers: ua, signal: AbortSignal.timeout(10000) })).json();
      covers.push(...(c.data || []));
      if (!c.data || c.data.length < 100) break;
    }
    const byVol = new Map();
    for (const c of covers) {
      const n = Number(c.attributes?.volume);
      if (!Number.isInteger(n) || n < 1 || n > 400) continue;
      const cur = byVol.get(n);
      const rank = (x) => ['fr', 'ja', 'en'].indexOf(x?.attributes?.locale) >>> 0;
      if (!cur || rank(c) < rank(cur)) byVol.set(n, c);
    }
    const last = Number(manga.attributes?.lastVolume) || 0;
    const total = Math.max(last, ...byVol.keys(), 0);
    const volumes = [];
    for (let n = 1; n <= total; n++) {
      const c = byVol.get(n);
      volumes.push({ n, cover: c ? `https://uploads.mangadex.org/covers/${manga.id}/${c.attributes.fileName}.256.jpg` : null, fr: c?.attributes?.locale === 'fr' });
    }
    v = { source: 'MangaDex', title: titlesOf(manga)[0] || series, total, status: manga.attributes?.status || null, volumes };
  }
  // Tomes parus en France (Google Books) : MangaDex connaît mal les mangas français et les BD
  // (Ripper : 1 tome sur MangaDex, 5 en librairie). On garde le plus grand des deux.
  const fr = await frenchTomes(series).catch(() => null);
  if (fr && fr.out.size) {
    const frMax = Math.max(...fr.out.keys());
    if (!v) v = { source: 'Google Books', title: series, total: 0, status: null, volumes: [] };
    const byN = new Map(v.volumes.map((x) => [x.n, x]));
    const total = Math.max(v.total, frMax);
    const volumes = [];
    for (let n = 1; n <= total; n++) {
      const cur = byN.get(n) || { n, cover: null, fr: false };
      const g = fr.out.get(n);
      volumes.push(g ? { ...cur, cover: cur.cover || g.cover, fr: true, date: g.date, isbn: g.isbn, title: g.title } : cur);
    }
    v = { ...v, source: v.source === 'MangaDex' && frMax > v.total ? 'MangaDex + Google Books' : v.source, total, volumes };
    // Tome annoncé (date à venir) : connu, mais pas encore « paru »
    if (fr.soon.size) v.upcoming = [...fr.soon.entries()].map(([n, g]) => ({ n, date: g.date, title: g.title })).sort((a, b) => a.n - b.n);
  }
  seriesInfoCache.set(k, { at: Date.now(), v });
  return v;
}
/** Couverture d'un tome de manga sur MangaDex (édition française d'abord, sinon japonaise). */
async function mangadexCover(series, tome) {
  const ua = { 'User-Agent': 'Lumio/1.0 (serveur familial)' };
  const j = await (await fetch(`https://api.mangadex.org/manga?title=${encodeURIComponent(series)}&limit=5&order[relevance]=desc`, { headers: ua, signal: AbortSignal.timeout(10000) })).json();
  const want = coverWords(series);
  const manga = (j.data || []).find((m) => {
    const titles = [...Object.values(m.attributes?.title || {}), ...(m.attributes?.altTitles || []).flatMap((x) => Object.values(x))];
    return titles.some((t) => {
      const got = coverWords(String(t));
      return want.length && want.every((w) => got.includes(w));
    });
  });
  if (!manga) return null;
  const c = await (await fetch(`https://api.mangadex.org/cover?manga[]=${manga.id}&limit=100`, { headers: ua, signal: AbortSignal.timeout(10000) })).json();
  const vols = (c.data || []).filter((x) => Number(x.attributes?.volume) === tome);
  const pick = ['fr', 'ja', 'en'].map((l) => vols.find((x) => x.attributes?.locale === l)).find(Boolean) || vols[0];
  if (!pick) return null;
  const r = await fetch(`https://uploads.mangadex.org/covers/${manga.id}/${pick.attributes.fileName}.512.jpg`, { headers: ua, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length > 3000 ? buf : null;
}
/** Couverture d'un livre, gardée sur le serveur : celle de l'EPUB ; pour une BD / un manga, la couverture du tome
 *  sur MangaDex, sinon la 1re page si elle est en couleur, sinon une couverture trouvée en ligne. */
async function bookCover(file) {
  const ext = path.extname(file).toLowerCase();
  const id = bookId(file);
  const cached = path.join(BOOK_COVERS_DIR, `${id}.v3.img`); // v3 : édition française officielle d'abord
  // Couverture mise à la main, rangée avec le tome : toujours prioritaire
  const side = bookSideCover(file);
  if (side) {
    try {
      const buf = await fs.promises.readFile(side);
      return { buf, type: sniffType(buf) };
    } catch {}
  }
  try {
    const buf = await fs.promises.readFile(cached);
    return { buf, type: sniffType(buf) };
  } catch {}
  const miss = path.join(BOOK_COVERS_DIR, `${id}.v3.none`);
  try {
    if (Date.now() - (await fs.promises.stat(miss)).mtimeMs < 7 * 86400e3) return null;
  } catch {}
  await fs.promises.mkdir(BOOK_COVERS_DIR, { recursive: true }).catch(() => {});
  const keep = async (buf) => {
    await fs.promises.writeFile(cached, buf).catch(() => {});
    return { buf, type: sniffType(buf) };
  };
  const info = booksState.meta[id] || { title: bookTitle(path.basename(file)), author: null };
  try {
    if (ext === '.epub') {
      const b = await epubBook(file);
      const e = b.cover && b.entries.find((x) => x.name === b.cover);
      if (e) return keep(await zipRead(file, e));
    } else if (ext === '.cbz' || ext === '.zip') {
      // Édition française officielle d'abord (Apple Books FR, Google Books en français, avec le bon numéro de tome) :
      // la 1re page du fichier est parfois la couverture japonaise. Puis 1re page en couleur, puis MangaDex.
      const ser = bookSeries(info.title, true);
      const q = ser ? `${ser.name} tome ${ser.index}` : info.title;
      const online = await audioCoverSearch(q, info.author, 'ebook', ser ? ser.index : null).catch(() => null);
      if (online) return keep(online);
      const e = (await zipEntries(file)).filter((x) => isImage(x.name)).sort((a, b) => natural(a.name, b.name))[0];
      const first = e ? await zipRead(file, e) : null;
      const sat = first ? await imageSaturation(first) : null;
      if (first && (sat == null || sat > 8)) return keep(first);
      if (ser) {
        const md = await mangadexCover(ser.name, ser.index).catch(() => null);
        if (md) return keep(md);
      }
      if (first) return keep(first);
    }
  } catch {}
  // En ligne (Apple Books, Google Books, Open Library), une fois par semaine au plus si rien n'est trouvé
  const buf = await audioCoverSearch(info.title, info.author, 'ebook').catch(() => null);
  if (!buf) {
    await fs.promises.writeFile(miss, '').catch(() => {});
    return null;
  }
  return keep(buf);
}

/** Routes de lecture par lien signé (sans jeton Jellyfin). Renvoie true si la requête est traitée. */
async function bookFileRoutes(req, res, p, q) {
  const m = p.match(/^\/api\/books\/f\/([A-Za-z0-9_.-]+)\/(file|cover|pages|page\/\d+|epub|epub\/\d+|res)$/);
  if (!m || req.method !== 'GET') return false;
  const file = bookVerify(m[1]);
  if (!file) {
    send(res, 403, { error: 'Lien expiré : rouvre le livre depuis Book' });
    return true;
  }
  const what = m[2];
  try {
    if (what === 'cover') {
      const img = await bookCover(file);
      if (!img) {
        res.writeHead(404, { 'Cache-Control': 'private, max-age=3600' });
        res.end();
        return true;
      }
      res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.buf.length, 'Cache-Control': 'private, max-age=604800' });
      res.end(img.buf);
      return true;
    }
    if (what === 'file') {
      const st = await fs.promises.stat(file);
      const ext = path.extname(file).toLowerCase();
      const type = { '.pdf': 'application/pdf', '.epub': 'application/epub+zip', '.mp3': 'audio/mpeg', '.m4b': 'audio/mp4', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska' }[ext] || 'application/octet-stream';
      const range = String(req.headers.range || '').match(/bytes=(\d*)-(\d*)/);
      let start = 0;
      let end = st.size - 1;
      if (range) {
        if (range[1]) start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
        if (!range[1] && range[2]) start = Math.max(0, st.size - Number(range[2]));
      }
      res.writeHead(range ? 206 : 200, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}),
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
      });
      // Gros morceaux (1 Mo) : beaucoup moins de travail pour le processeur sur les vidéos ; arrêt net si le lecteur coupe
      const rs = fs.createReadStream(file, { start, end, highWaterMark: 1024 * 1024 });
      res.on('close', () => rs.destroy());
      rs.pipe(res);
      return true;
    }
    if (what === 'pages' || what.startsWith('page/')) {
      // BD en RAR (.cbr pas encore convertie, ou RAR déguisé en .cbz) : convertie à la volée dans un cache
      const zf = await readableZip(file);
      const pages = (await zipEntries(zf)).filter((e) => isImage(e.name)).sort((a, b) => natural(a.name, b.name));
      if (!pages.length) throw new Error('Aucune planche lisible (seuls les CBZ s’ouvrent ici)');
      if (what === 'pages') {
        send(res, 200, { title: bookTitle(path.basename(file)), pages: pages.length });
        return true;
      }
      const e = pages[Number(what.slice(5))];
      if (!e) throw new Error('Page absente');
      const buf = await zipRead(zf, e);
      res.writeHead(200, { 'Content-Type': imgType(e.name), 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400' });
      res.end(buf);
      return true;
    }
    const book = await epubBook(file);
    if (what === 'epub') {
      const titles = [];
      for (const [i, c] of book.chapters.entries()) {
        const e = book.entries.find((x) => x.name === c);
        let t = null;
        if (e) {
          const html = (await zipRead(file, e)).toString('utf8');
          t = textOf((html.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
        }
        titles.push(t && t.length < 120 ? t : `Chapitre ${i + 1}`);
      }
      send(res, 200, { title: book.title || bookTitle(path.basename(file)), chapters: titles });
      return true;
    }
    if (what === 'res') {
      const name = String(q.get('f') || '');
      const e = book.entries.find((x) => x.name === name);
      if (!e || !isImage(name) && !/\.svg$/i.test(name)) throw new Error('Ressource absente');
      const buf = await zipRead(file, e);
      res.writeHead(200, { 'Content-Type': imgType(name), 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400' });
      res.end(buf);
      return true;
    }
    // Un chapitre en page HTML, prête à lire (taille et thème choisis dans l'appli)
    const n = Number(what.slice(5));
    const c = book.chapters[n];
    const e = c && book.entries.find((x) => x.name === c);
    if (!e) throw new Error('Chapitre absent');
    const base = c.includes('/') ? c.replace(/\/[^/]*$/, '') : '';
    let html = (await zipRead(file, e)).toString('utf8');
    html = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [null, html])[1]
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<(link|meta|style)[^>]*>(?:[\s\S]*?<\/style>)?/gi, '')
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '')
      .replace(/\s(src|xlink:href|href)="([^"]+)"/gi, (all, attr, val) => {
        if (/^(https?:|#|mailto:|data:)/i.test(val)) return attr.toLowerCase() === 'href' ? '' : all;
        if (attr.toLowerCase() === 'href' && !isImage(val)) return '';
        const target = path.posix.normalize((base ? `${base}/` : '') + decodeURIComponent(val.split('#')[0]));
        return ` ${attr}="/api/books/f/${m[1]}/res?f=${encodeURIComponent(target)}"`;
      });
    const theme = q.get('theme') === 'clair' ? ['#fff', '#111'] : q.get('theme') === 'sepia' ? ['#f4ecd8', '#3b2f1e'] : ['#000', '#e8e6e3'];
    const size = Math.min(32, Math.max(13, Number(q.get('size')) || 19));
    const page = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>
html,body{margin:0;background:${theme[0]};color:${theme[1]}}
body{font:${size}px/1.6 "New York","Iowan Old Style",Georgia,serif;padding:calc(env(safe-area-inset-top) + 64px) 22px calc(env(safe-area-inset-bottom) + 90px);word-wrap:break-word;-webkit-hyphens:auto;hyphens:auto}
article{max-width:680px;margin:0 auto}img,svg{max-width:100%;height:auto;display:block;margin:1em auto}
h1,h2,h3{line-height:1.25;font-family:-apple-system,system-ui,sans-serif}p{margin:0 0 .9em;text-align:justify}a{color:inherit}
</style></head><body><article>${html}</article></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
    return true;
  } catch (e) {
    send(res, 422, { error: String(e.message || e) });
    return true;
  }
}

// ——— Dossier des livres / livres audio : changement de disque (déplacement des fichiers) ———
const folderMoves = { audio: null, books: null, twitch: null };
/** Dossier d'un univers sur les disques du serveur. */
function kindDir(kind) {
  if (kind === 'audio') return audioDir();
  if (kind === 'books') return booksDir();
  const t = config.twitch || {};
  const d = disks();
  if (!d.length) return null;
  const root = t.root && d.some((x) => x.name === t.root) ? t.root : d[0].name;
  return { root, folder: t.folder || 'Twitch' };
}
async function dirSize(dir) {
  let total = 0;
  const walk = async (d) => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) await walk(f);
      else total += (await fs.promises.stat(f).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return total;
}
async function folderInfo(kind) {
  const dir = kindDir(kind);
  const mv = folderMoves[kind];
  let size = null;
  // Pendant un déplacement (suivi toutes les 2 s) on ne recompte pas tout le dossier
  if (dir && !(mv && mv.status === 'running')) size = await dirSize(safePath(dir.root, dir.folder).full).catch(() => null);
  return { dir, size, disks: await Promise.all(disks().map(diskInfo)), move: mv ? { ...mv, pct: mv.size ? Math.min(100, Math.round((mv.done / mv.size) * 100)) : 100 } : null };
}
/** Déplace « Livres audio » ou « Livres » vers un autre disque, puis le réglage suit. */
async function folderMove(kind, root) {
  const cur = kindDir(kind);
  if (!cur) throw new HttpError(400, 'Aucun disque configuré (LUMIO_DISKS)');
  if (!disks().some((d) => d.name === root)) throw new HttpError(404, 'Disque inconnu');
  if (root === cur.root) throw new HttpError(400, 'Le dossier est déjà sur ce disque');
  if (folderMoves[kind] && folderMoves[kind].status === 'running') throw new HttpError(409, 'Un déplacement est déjà en cours');
  const busy =
    kind === 'audio'
      ? audioJobs.some((j) => !['done', 'error'].includes(j.status))
      : kind === 'twitch'
        ? twitchJobs.some((j) => ['queued', 'running'].includes(j.status))
        : downloads.some((j) => j.book && ['queued', 'debrid', 'downloading'].includes(j.status));
  if (busy) throw new HttpError(409, 'Des téléchargements sont en cours : attends qu’ils soient finis');
  // Jamais tout un disque : seulement un dossier « Livres » / « Livres audio »
  if (!cur.folder) throw new HttpError(400, `Les ${kind === 'audio' ? 'livres audio' : 'livres'} sont à la racine du disque ${cur.root} : déplacement refusé pour ne pas tout emporter`);
  const folder = cur.folder;
  const from = safePath(cur.root, cur.folder).full;
  const to = safePath(root, folder).full;
  const size = await dirSize(from);
  const free = (await diskInfo(disks().find((d) => d.name === root))).free;
  if (free != null && free < size + 1e9) throw new HttpError(400, `Pas assez de place sur ${root} (${Math.round(size / 1e9)} Go à déplacer)`);
  const job = (folderMoves[kind] = { status: 'running', from: cur.root, to: root, size, done: 0, current: null, startedAt: new Date().toISOString(), error: null });
  (async () => {
    try {
      await fs.promises.mkdir(to, { recursive: true });
      if (fs.existsSync(from)) {
        // Fichier par fichier, avec le nombre d'octets copiés (pourcentage dans l'appli). Même disque : simple
        // renommage ; disques différents (ou montages Docker différents, erreur EXDEV) : copie puis effacement.
        for (const f of await walkFiles(from, 0)) {
          const rel = path.relative(from, f);
          const dst = path.join(to, rel);
          job.current = rel;
          await fs.promises.mkdir(path.dirname(dst), { recursive: true });
          const st = await fs.promises.stat(f);
          try {
            await fs.promises.rename(f, dst);
            job.done += st.size;
          } catch (e) {
            if (e.code !== 'EXDEV') throw e;
            await new Promise((resolve, reject) => {
              const rs = fs.createReadStream(f);
              const ws = fs.createWriteStream(`${dst}.lumio-part`);
              rs.on('data', (c) => (job.done += c.length));
              rs.on('error', reject);
              ws.on('error', reject);
              ws.on('finish', resolve);
              rs.pipe(ws);
            });
            await fs.promises.rename(`${dst}.lumio-part`, dst);
            await fs.promises.utimes(dst, st.atime, st.mtime).catch(() => {});
            await fs.promises.unlink(f);
          }
        }
        await fs.promises.rm(from, { recursive: true, force: true });
      }
      job.current = null;
      if (kind === 'audio') {
        config.audio = { root, folder };
        audioLibCache = null;
      } else if (kind === 'twitch') config.twitch = { ...(config.twitch || {}), root, folder };
      else config.books = { ...(config.books || {}), root, folder };
      saveConfig();
      job.status = 'done';
      notify({ title: `📦 ${kind === 'audio' ? 'Livres audio' : kind === 'twitch' ? 'Rediffusions Twitch' : 'Livres'} déplacés sur ${root}`, message: `${Math.round(size / 1e8) / 10} Go`, tags: 'package' }).catch(() => {});
    } catch (e) {
      job.status = 'error';
      job.error = e.message || String(e);
    }
    job.endedAt = new Date().toISOString();
  })();
  return job;
}
async function folderRoutes(req, res, p, user, kind) {
  if (p !== `/api/${kind}/folder`) return false;
  requireAdmin(user);
  if (req.method === 'GET') {
    send(res, 200, await folderInfo(kind));
    return true;
  }
  if (req.method === 'POST') {
    const b = await readBody(req);
    await folderMove(kind, String(b.root || ''));
    send(res, 200, await folderInfo(kind));
    return true;
  }
  return false;
}

/** Routes Book (utilisateur connecté). Renvoie true si la requête est traitée. */
async function bookRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/books')) return false;
  if (await folderRoutes(req, res, p, user, 'books')) return true;
  // Vignette d'un résultat de recherche (couverture trouvée en ligne d'après le nom)
  if (req.method === 'GET' && p === '/api/books/cover-find') {
    send(res, 200, { url: await coverFind(q.get('q'), q.get('kind') === 'livres' ? 'ebook' : 'comic') });
    return true;
  }
  if (req.method === 'GET' && p === '/api/books/settings') {
    const dir = booksDir();
    send(res, 200, {
      c411: Boolean(BOOK_TRACKERS.c411.key()),
      tr4ker: Boolean(BOOK_TRACKERS.tr4ker.key()),
      alldebrid: Boolean(process.env.ALLDEBRID_KEY || config.alldebridKey),
      wawacity: wawaBase(),
      dir,
      disks: disks().map((d) => d.name),
      admin: Boolean(user.admin),
    });
    return true;
  }
  if (req.method === 'PUT' && p === '/api/books/settings') {
    requireAdmin(user);
    const b = await readBody(req);
    const cur = config.books || {};
    if (typeof b.c411Key === 'string') cur.c411Key = b.c411Key.trim() || undefined;
    if (typeof b.tr4kerKey === 'string') cur.tr4kerKey = b.tr4kerKey.trim() || undefined;
    if (typeof b.wawacity === 'string') cur.wawacity = b.wawacity.trim().replace(/\/+$/, '') || undefined;
    if (typeof b.root === 'string') {
      safePath(b.root, b.folder || '');
      cur.root = b.root;
      cur.folder = String(b.folder || '');
    }
    config.books = cur;
    saveConfig();
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'GET' && p === '/api/books/search') {
    const query = String(q.get('q') || '').trim();
    const kind = BOOK_KINDS[q.get('kind')] ? q.get('kind') : 'mangas';
    if (query.length < 2) {
      send(res, 200, { results: [], sources: [] });
      return true;
    }
    const all = (
      await Promise.all([torznabSearch('c411', query, kind), torznabSearch('tr4ker', query, kind), wawaSearch(query, kind), ztBookSearch(query, kind), autoIndexersBookSearch(query, kind).catch(() => [])])
    ).flat();
    const now = Date.now();
    for (const [k, v] of bookFound) if (now - v.at > 3 * 3600_000) bookFound.delete(k);
    const words = query.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/\s+/).filter((w) => w.length > 1);
    const seen = new Set();
    const results = [];
    for (const s of all) {
      for (const it of s.items) {
        if (notFrench(it.title)) continue;
        const dedupe = it.hash || `${it.source}:${it.title}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const id = crypto.randomBytes(6).toString('hex');
        bookFound.set(id, { kind: it.zt ? 'zt' : it.wawa ? 'wawa' : 'torrent', link: it.link, title: it.title, source: it.source, at: now, hash: it.hash });
        const norm = it.title.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[._]+/g, ' ');
        results.push({
          id,
          title: it.title,
          source: it.source,
          size: it.size || 0,
          seeders: it.seeders,
          format: bookFormat(it.title),
          close: words.every((w) => norm.includes(w)),
          ...bookVolumes(it.title),
        });
      }
    }
    const weight = { tome: 0, livre: 1, pack: 2 };
    results.sort((a, b) => Number(b.close) - Number(a.close) || weight[a.genre] - weight[b.genre] || (a.tome ?? 0) - (b.tome ?? 0) || (b.seeders ?? 0) - (a.seeders ?? 0));
    send(res, 200, { results, sources: all.map((s) => ({ id: s.id, label: s.label, state: s.state, count: s.items.length, message: s.message })) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/download') {
    const b = await readBody(req);
    const found = bookFound.get(String(b.id || ''));
    if (!found) throw new HttpError(404, 'Résultat expiré : relance la recherche');
    const job = await bookStartDownload(found, user.name);
    send(res, 201, { job: publicJob(job) });
    return true;
  }
  // Admin : classer une série en manga ou en BD à la main
  if (req.method === 'POST' && p === '/api/books/comic-kind') {
    requireAdmin(user);
    const b = await readBody(req);
    if (!['manga', 'bd'].includes(b.kind)) throw new HttpError(400, 'Type manquant');
    // Mêmes clés que le classement automatique (nom de série tiré du titre de chaque tome)
    const keys = new Set([b.name, ...(Array.isArray(b.titles) ? b.titles : [])].filter(Boolean).map((t) => {
      const ser = bookSeries(String(t), true);
      return bookNorm(ser ? ser.name : String(t));
    }).filter(Boolean));
    if (!keys.size) throw new HttpError(400, 'Série manquante');
    for (const k of keys) (booksState.comicKind ||= {})[k] = b.kind;
    saveBooksState();
    send(res, 200, { ok: true });
    return true;
  }
  // Découvrir : mangas du moment, top livres, top livres audio
  if (req.method === 'GET' && p === '/api/books/discover') {
    const kind = ['manga', 'manga-fr', 'bd', 'audio'].includes(q.get('kind')) ? q.get('kind') : 'manga';
    send(res, 200, { kind, items: await discoverList(kind).catch(() => []) });
    return true;
  }
  // Tous les tomes parus d'une série (MangaDex) : pour afficher aussi ceux qu'on n'a pas dans la collection
  if (req.method === 'GET' && p === '/api/books/series-info') {
    const name = String(q.get('name') || '').trim();
    if (name.length < 2) throw new HttpError(400, 'Nom de série manquant');
    send(res, 200, (await seriesInfo(name).catch(() => null)) || { source: null, total: 0, volumes: [] });
    return true;
  }
  // Compléter les séries tout seul : état, interrupteur, vérification immédiate
  if (req.method === 'GET' && p === '/api/books/auto') {
    send(res, 200, bookAutoPublic());
    return true;
  }
  if (req.method === 'PUT' && p === '/api/books/auto') {
    requireAdmin(user);
    const b = await readBody(req);
    config.books = { ...(config.books || {}), autoComplete: Boolean(b.enabled) };
    saveConfig();
    if (b.enabled) bookAutoRun().catch(() => {});
    send(res, 200, bookAutoPublic());
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/fetch-tomes') {
    requireAdmin(user);
    const b = await readBody(req);
    const tomes = [...new Set((b.tomes || []).map(Number).filter((n) => n > 0 && n < 500))].sort((x, y) => x - y);
    if (!b.name || !tomes.length) throw new HttpError(400, 'Série ou tomes manquants');
    bookFetchTomes(String(b.name), ['mangas', 'bd', 'livres'].includes(b.kind) ? b.kind : 'mangas', tomes, user.name).catch(() => {});
    send(res, 202, { ok: true, count: tomes.length });
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/auto/run') {
    requireAdmin(user);
    bookAutoRun(true).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    send(res, 200, bookAutoPublic());
    return true;
  }
  return false;
}

// ——— Livres : compléter les séries tout seul ———
// Toutes les 6 h (si activé) : pour chaque série de la bibliothèque (BD, mangas, livres), les tomes manquants entre 1 et le
// dernier, plus le tome suivant. Une recherche par série (C411, Tr4ker, Wawacity), on garde le bon tome en français
// (pas les packs), et on télécharge comme à la main. Un tome introuvable est réessayé plus tard (3 jours, 1 jour pour le suivant).
const BOOK_AUTO_EVERY = 6 * 3600_000;
const BOOK_AUTO_MAX = 12; // téléchargements lancés au plus par passage
const BOOK_AUTO_AHEAD = 12; // tomes suivants cherchés après le dernier (One Piece : du 101 au 112)
let bookAutoRunning = false;
const bookAutoState = () => (booksState.auto ||= { tried: {}, log: [], missing: [], lastRun: null });
const bookNorm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function bookAutoPublic() {
  const a = bookAutoState();
  const recent = Date.now() - 2 * 86400_000;
  const downloading = (a.log || []).filter((l) => l.status === 'started' && Date.parse(l.at) > recent).map((l) => ({ key: bookNorm(l.series), tome: l.tome }));
  // Tomes suivants vus sur un site (pas encore chez toi) : ajoutés aux manquants
  const ahead = {};
  for (const [k, at] of Object.entries(a.found || {})) {
    if (Date.now() - at > 30 * 86400_000) continue;
    const [key, n] = k.split('#');
    (ahead[key] ||= []).push(Number(n));
  }
  const missing = (a.missing || []).map((m) => ({ ...m, key: m.key || bookNorm(m.name) }));
  for (const [key, list] of Object.entries(ahead)) {
    const m = missing.find((x) => x.key === key);
    if (m) m.gaps = [...new Set([...m.gaps, ...list])].sort((x, y) => x - y);
    else missing.push({ key, name: key, gaps: list.sort((x, y) => x - y), max: 0 });
  }
  return { enabled: Boolean(config.books && config.books.autoComplete), running: bookAutoRunning, lastRun: a.lastRun, missing, downloading, log: (a.log || []).slice(0, 40) };
}
function bookAutoLog(entry) {
  const a = bookAutoState();
  a.log = [{ at: new Date().toISOString(), ...entry }, ...(a.log || [])].slice(0, 80);
}
/** Séries de la bibliothèque et tomes manquants. */
function bookAutoGaps(books) {
  const series = new Map();
  for (const b of books) {
    if (b.format === 'audio') continue;
    const ser = bookSeries(b.title, b.format === 'bd') || bookSeries(String(b.name).replace(/\.[^.]+$/, '').replace(/[._]+/g, ' '), b.format === 'bd');
    if (!ser || ser.index < 1 || ser.index > 400) continue;
    const key = bookNorm(ser.name);
    if (!key) continue;
    const cur = series.get(key) || { key, name: ser.name, format: b.format, have: new Set() };
    cur.have.add(ser.index);
    series.set(key, cur);
  }
  const out = [];
  for (const sr of series.values()) {
    const max = Math.max(...sr.have);
    const gaps = [];
    for (let n = 1; n < max && gaps.length < 40; n++) if (!sr.have.has(n)) gaps.push(n);
    out.push({ key: sr.key, name: sr.name, kind: sr.format === 'bd' ? 'mangas' : 'livres', count: sr.have.size, max, gaps, next: max + 1, have: sr.have });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
async function bookAutoRun(manual = false) {
  if (bookAutoRunning) return;
  if (!manual && !(config.books && config.books.autoComplete)) return;
  if (!booksDir()) return;
  bookAutoRunning = true;
  const a = bookAutoState();
  let started = 0;
  try {
    const lib = await bookLibrary();
    const gaps = bookAutoGaps(lib.books);
    a.missing = gaps.filter((g) => g.gaps.length).map((g) => ({ key: g.key, name: g.name, gaps: g.gaps, max: g.max }));
    a.found = a.found || {}; // tomes suivants qui existent (vus sur un site) : affichés « manquant » dans la collection
    const busy = new Set(downloads.filter((j) => j.book && ['queued', 'debrid', 'downloading'].includes(j.status)).map((j) => bookNorm(j.name)));
    const now = Date.now();
    for (const g of gaps) {
      if (started >= BOOK_AUTO_MAX) break;
      // Tomes voulus : les trous, puis le suivant ; sans ceux essayés récemment
      for (const k of Object.keys(a.found)) if (k.startsWith(`${g.key}#`) && g.have.has(Number(k.split('#')[1]))) delete a.found[k];
      const ahead = Array.from({ length: BOOK_AUTO_AHEAD }, (_, i) => ({ n: g.next + i, wait: 86400_000, next: true }));
      const wanted = [...g.gaps.map((n) => ({ n, wait: 3 * 86400_000 })), ...ahead].filter((w) => {
        const t = a.tried[`${g.key}#${w.n}`];
        return !t || now - t > (manual ? 3600_000 : w.wait);
      });
      if (!wanted.length) continue;
      const res = await Promise.all([torznabSearch('c411', g.name, g.kind), torznabSearch('tr4ker', g.name, g.kind), wawaSearch(g.name, g.kind)]);
      for (const w of wanted) a.tried[`${g.key}#${w.n}`] = now;
      const fits = (it) => {
        if (notFrench(it.title)) return false;
        const vol = bookVolumes(it.title);
        if (vol.genre !== 'tome') return false;
        const ser = bookSeries(String(it.title).replace(/[._]+/g, ' '), true);
        return ser && bookNorm(ser.name) === g.key && ser.index === vol.tome;
      };
      const pool = res.flatMap((r) => r.items).filter(fits);
      // Recherche large limitée à 100 résultats (souvent les vieux tomes) : recherche ciblée « Série T101 » pour
      // les tomes pas trouvés (6 au plus par série et par passage)
      let targeted = 0;
      for (const w of wanted) {
        if (targeted >= 6 || pool.some((it) => bookVolumes(it.title).tome === w.n)) continue;
        targeted++;
        const more = await Promise.all([torznabSearch('c411', `${g.name} T${String(w.n).padStart(2, '0')}`, g.kind), torznabSearch('tr4ker', `${g.name} T${String(w.n).padStart(2, '0')}`, g.kind)]);
        let hits = more.flatMap((r) => r.items).filter(fits);
        if (!hits.length) {
          const alt = await Promise.all([torznabSearch('c411', `${g.name} tome ${w.n}`, g.kind), torznabSearch('tr4ker', `${g.name} tome ${w.n}`, g.kind)]);
          hits = alt.flatMap((r) => r.items).filter(fits);
        }
        pool.push(...hits);
        // Pas de tome N : inutile de chercher N+1, N+2… (pas encore sortis)
        if (w.next && !hits.some((it) => bookVolumes(it.title).tome === w.n)) break;
      }
      for (const it of pool) {
        const t = bookVolumes(it.title).tome;
        if (t > g.max && !g.have.has(t)) a.found[`${g.key}#${t}`] = now;
      }
      for (const w of wanted) {
        if (started >= BOOK_AUTO_MAX) break;
        const hits = pool.filter((it) => bookVolumes(it.title).tome === w.n);
        if (!hits.length) continue;
        if ([...busy].some((b) => b.includes(g.key) && new RegExp(`(^|\\D)0*${w.n}(\\D|$)`).test(b))) continue;
        // Même format que le reste de la série (CBZ pour les BD, EPUB pour les livres), puis le plus partagé
        const fmt = g.kind === 'mangas' ? /cbz|cbr/i : /epub/i;
        hits.sort((x, y) => Number(fmt.test(y.title)) - Number(fmt.test(x.title)) || (y.seeders || 0) - (x.seeders || 0));
        const it = hits[0];
        try {
          const job = await bookStartDownload({ kind: it.wawa ? 'wawa' : 'torrent', link: it.link, title: it.title, source: it.source, hash: it.hash }, 'Lumio (série auto)');
          busy.add(bookNorm(job.name));
          started++;
          bookAutoLog({ series: g.name, tome: w.n, status: 'started', title: it.title, source: it.source });
        } catch (e) {
          bookAutoLog({ series: g.name, tome: w.n, status: 'error', title: it.title, message: String(e.message || e) });
        }
      }
    }
    a.lastRun = new Date().toISOString();
    if (manual && !started) bookAutoLog({ status: 'none', message: 'Aucun tome manquant trouvé pour le moment' });
  } catch (e) {
    bookAutoLog({ status: 'error', message: String(e.message || e) });
  } finally {
    bookAutoRunning = false;
    saveBooksState();
  }
}
/** Télécharger tout de suite des tomes précis d'une série (bouton « Télécharger les tomes manquants » d'une collection) :
 *  recherche large + recherche ciblée par tome (C411, Tr4ker, Wawacity), version française au même format, en arrière-plan. */
const bookFetching = new Set();
async function bookFetchTomes(name, kind, tomes, by) {
  const key = bookNorm(name);
  if (!key || bookFetching.has(key)) return;
  bookFetching.add(key);
  try {
    const fits = (it) => {
      if (notFrench(it.title)) return false;
      const vol = bookVolumes(it.title);
      if (vol.genre !== 'tome') return false;
      const ser = bookSeries(String(it.title).replace(/[._]+/g, ' '), true);
      return ser && sameSeries(ser.name, name) && ser.index === vol.tome;
    };
    const res = await Promise.all([torznabSearch('c411', name, kind), torznabSearch('tr4ker', name, kind), wawaSearch(name, kind)]);
    const pool = res.flatMap((r) => r.items).filter(fits);
    for (const n of tomes.slice(0, 40)) {
      if (pool.some((it) => bookVolumes(it.title).tome === n)) continue;
      const pad = String(n).padStart(2, '0');
      let more = await Promise.all([torznabSearch('c411', `${name} T${pad}`, kind), torznabSearch('tr4ker', `${name} T${pad}`, kind), wawaSearch(`${name} tome ${n}`, kind)]);
      let hits = more.flatMap((r) => r.items).filter(fits);
      if (!hits.length) {
        more = await Promise.all([torznabSearch('c411', `${name} tome ${n}`, kind), torznabSearch('tr4ker', `${name} tome ${n}`, kind)]);
        hits = more.flatMap((r) => r.items).filter(fits);
      }
      pool.push(...hits);
    }
    const busy = downloads.filter((j) => j.book && ['queued', 'debrid', 'downloading'].includes(j.status)).map((j) => bookNorm(j.name));
    const fmt = kind === 'mangas' || kind === 'bd' ? /cbz|cbr/i : /epub/i;
    for (const n of tomes) {
      const hits = pool.filter((it) => bookVolumes(it.title).tome === n);
      if (!hits.length) {
        bookAutoLog({ series: name, tome: n, status: 'error', message: 'aucune version trouvée' });
        continue;
      }
      if (busy.some((b) => b.includes(key) && new RegExp(`(^|\\D)0*${n}(\\D|$)`).test(b))) continue;
      hits.sort((x, y) => Number(fmt.test(y.title)) - Number(fmt.test(x.title)) || (y.seeders || 0) - (x.seeders || 0));
      const it = hits[0];
      try {
        await bookStartDownload({ kind: it.wawa ? 'wawa' : 'torrent', link: it.link, title: it.title, source: it.source, hash: it.hash }, by);
        bookAutoLog({ series: name, tome: n, status: 'started', title: it.title, source: it.source });
      } catch (e) {
        bookAutoLog({ series: name, tome: n, status: 'error', title: it.title, message: String(e.message || e) });
      }
    }
  } finally {
    bookFetching.delete(key);
    saveBooksState();
  }
}
setTimeout(() => bookAutoRun().catch(() => {}), 5 * 60_000);
setInterval(() => bookAutoRun().catch(() => {}), BOOK_AUTO_EVERY);

/** Lance le téléchargement d'un résultat de recherche (torrent C411 / Tr4ker par AllDebrid, ou liens Wawacity). */
async function bookStartDownload(found, by) {
  {
    const dir = booksDir();
    if (!dir) throw new HttpError(503, 'Aucun disque n’est relié au serveur Lumio');
    let link;
    let links = null;
    let name = found.title;
    if (found.kind === 'torrent' && /^magnet:/i.test(found.link)) {
      // Indexeur qui ne donne qu'un magnet (Prowlarr, certains sites) : AllDebrid le prend tel quel
      link = found.link;
    } else if (found.kind === 'torrent') {
      const r = await siteFetch(found.link, { headers: { 'User-Agent': 'Lumio' }, timeout: 30000 }).catch(() => null);
      const buf = r && r.ok ? Buffer.from(await r.arrayBuffer()) : null;
      if (buf && buf[0] === 0x64) {
        const up = await uploadTorrentFile(`${cleanName(found.title)}.torrent`, buf);
        link = `adid:${up.id}`;
        name = up.name || name;
      } else if (found.hash) {
        // Pas de .torrent (lien qui redirige vers un magnet) : on repart de l'empreinte du torrent
        link = `magnet:?xt=urn:btih:${found.hash}`;
      } else if (!r || !r.ok) {
        throw new HttpError(502, `${found.source} n’a pas donné le .torrent (HTTP ${r ? r.status : 'injoignable'})`);
      } else {
        throw new HttpError(502, `${found.source} n’a pas donné un vrai .torrent`);
      }
    } else if (found.kind === 'zt') {
      // Zone-Téléchargement : liens d'hébergeurs déjà trouvés par le moteur, AllDebrid essaie l'un après l'autre
      links = [...found.link];
      link = links[0];
    } else {
      links = await wawaResolveAll(found.link);
      link = links[0];
    }
    const job = { id: crypto.randomBytes(5).toString('hex'), link, links, root: dir.root, folder: dir.folder, status: 'queued', book: true, quiet: true,
      name, size: 0, done: 0, speed: 0, token: null, createdAt: new Date().toISOString(), by };
    downloads.push(job);
    // Packs (.rar, .zip de plusieurs tomes), BD en .cbr ou en dossiers d'images : rangés en CBZ lisibles
    runDownload(job)
      .then(() => bookTidy(true))
      .catch(() => {});
    return job;
  }
}

async function bookRoutesMore(req, res, p, q, user) {
  if (req.method === 'GET' && p === '/api/books/jobs') {
    send(res, 200, { jobs: downloads.filter((j) => j.book).map(publicJob).reverse() });
    return true;
  }
  const jm = p.match(/^\/api\/books\/jobs\/([\w-]+)$/);
  if (req.method === 'DELETE' && jm) {
    // Sécurité : seul l'admin annule ou retire un téléchargement de livre
    requireAdmin(user);
    const i = downloads.findIndex((x) => x.id === jm[1] && x.book);
    if (i < 0) throw new HttpError(404, 'introuvable');
    const job = downloads[i];
    if (['queued', 'debrid', 'downloading'].includes(job.status)) {
      job.cancelled = true;
      if (job.abort) job.abort();
    } else downloads.splice(i, 1);
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'GET' && p === '/api/books/library') {
    bookTidy(false).catch(() => {});
    const lib = await bookLibrary();
    const mine = booksState.progress[user.name] || {};
    for (const b of lib.books) b.progress = mine[b.id] || null;
    lib.admin = Boolean(user.admin);
    lib.downloading = downloads.filter((j) => j.book && ['queued', 'debrid', 'downloading'].includes(j.status)).length;
    lib.tidying = bookTidyRunning;
    // Admin : fichiers du dossier que la liseuse ne sait pas ouvrir (pour comprendre un livre qui n'apparaît pas)
    if (user.admin && lib.dir) {
      const { full } = safePath(lib.dir.root, lib.dir.folder);
      const odd = [];
      for (const f of await walkFiles(full).catch(() => [])) {
        if (BOOK_EXT[path.extname(f).toLowerCase()] || isImage(path.basename(f))) continue;
        const st = await fs.promises.stat(f).catch(() => null);
        if (st && st.size > 200e3) odd.push({ name: path.relative(full, f), size: st.size });
        if (odd.length >= 30) break;
      }
      lib.unread = odd;
    }
    send(res, 200, lib);
    return true;
  }
  // Position de lecture : { chapter, scroll } (EPUB), { page } (BD), pourcentage, terminé
  const pm = p.match(/^\/api\/books\/progress\/([a-f0-9]{16})$/);
  if (req.method === 'PUT' && pm) {
    const b = await readBody(req);
    const mine = (booksState.progress[user.name] = booksState.progress[user.name] || {});
    const num = (v, max) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Number(v))) : 0);
    mine[pm[1]] = { chapter: num(b.chapter, 1e5), scroll: num(b.scroll, 1), page: num(b.page, 1e5), pct: num(b.pct, 1), done: Boolean(b.done), at: Date.now() };
    saveBooksState();
    send(res, 200, { ok: true });
    return true;
  }
  // Admin : recharger titre et couverture d'un ou plusieurs tomes (refait la recherche de couverture)
  if (req.method === 'POST' && p === '/api/books/refresh') {
    if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
    const b = await readBody(req);
    const files = [...new Set((Array.isArray(b.tokens) ? b.tokens : [b.token]).map((t) => bookVerify(String(t || ''))).filter(Boolean))].slice(0, 300);
    if (!files.length) throw new HttpError(400, 'Aucun livre');
    for (const f of files) {
      const id = bookId(f);
      delete booksState.meta[id];
      for (const ext of ['img', 'none']) await fs.promises.rm(path.join(BOOK_COVERS_DIR, `${id}.v3.${ext}`), { force: true });
      zipCache.delete(f);
    }
    saveBooksState();
    const todo = [...files];
    const work = async () => {
      while (todo.length) await bookCover(todo.shift()).catch(() => {});
    };
    // Jusqu'à 25 s d'attente (le reste continue en arrière-plan)
    await Promise.race([Promise.all([work(), work(), work()]), new Promise((r) => setTimeout(r, 25_000))]);
    send(res, 200, { ok: true, count: files.length, left: todo.length });
    return true;
  }
  // Admin : propositions de couvertures (Apple Books FR, Google Books en français, Open Library) pour un tome
  if (req.method === 'POST' && p === '/api/books/cover-choices') {
    if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
    const b = await readBody(req);
    const file = bookVerify(String(b.token || ''));
    if (!file) throw new HttpError(403, 'Lien expiré');
    const info = booksState.meta[bookId(file)] || { title: bookTitle(path.basename(file)), author: null };
    const ser = bookSeries(info.title, true);
    const query = String(b.q || '').trim() || (ser ? `${ser.name} tome ${ser.index}` : info.title);
    const isComic = /\.(cbz|cbr|zip)$/i.test(file);
    send(res, 200, { query, covers: await coverCandidates(query, b.q ? null : isComic ? null : info.author, isComic ? 'comic' : 'ebook', 18) });
    return true;
  }
  // Admin : couverture choisie à la main (lien d'image ou image envoyée depuis le téléphone)
  // ——— Scanner un tome (admin) : le téléphone scanne les pages, le serveur en fait un CBZ rangé avec la série ———
  // start { folder, series, tome, total } → { id } ; puis chaque page part seule (POST /api/books/scan/page?id=&n=,
  // corps = l'image JPEG brute) : l'appli les envoie en arrière-plan, téléphone verrouillé compris. Dès que les
  // « total » pages sont là, le tome est assemblé tout seul (l'appli n'a pas besoin de rester ouverte).
  if (req.method === 'POST' && p === '/api/books/scan/start') {
    if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
    const b = await readBody(req);
    const dir = booksDir();
    if (!dir) throw new HttpError(400, 'Aucun disque pour les livres');
    const series = String(b.series || '').replace(/[\/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    const tome = Math.floor(Number(b.tome));
    const total = Math.floor(Number(b.total));
    if (!series || !(tome >= 0 && tome < 10000)) throw new HttpError(400, 'Série ou numéro de tome manquant');
    if (!(total >= 1 && total <= 2000)) throw new HttpError(400, 'Nombre de pages invalide');
    const { full } = safePath(dir.root, path.posix.join(dir.folder || '', String(b.folder || '')));
    await fs.promises.mkdir(full, { recursive: true });
    const target = path.join(full, `${series} - T${String(tome).padStart(2, '0')}.cbz`);
    if (fs.existsSync(target)) throw new HttpError(409, `Le tome ${tome} de ${series} est déjà sur le serveur`);
    const id = crypto.randomBytes(8).toString('hex');
    const work = path.join(DATA_DIR, 'scans', id);
    await fs.promises.mkdir(work, { recursive: true });
    scanJobs.set(id, { id, target, total, got: new Set(), series, tome, by: user.name, at: Date.now(), work, state: 'receiving' });
    send(res, 200, { id, name: path.basename(target) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/scan/page') {
    if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
    const job = scanJobs.get(String(q.get('id') || ''));
    const n = Math.floor(Number(q.get('n')));
    if (!job) throw new HttpError(404, 'Scan inconnu ou expiré');
    if (!(n >= 1 && n <= job.total)) throw new HttpError(400, 'Numéro de page invalide');
    // Image brute (JPEG du scanner), 25 Mo au plus
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 25 * 1024 * 1024) throw new HttpError(413, 'Page trop lourde');
      chunks.push(c);
    }
    const buf = Buffer.concat(chunks);
    const jpg = buf[0] === 0xff && buf[1] === 0xd8;
    const png = buf[0] === 0x89 && buf[1] === 0x50;
    if (!jpg && !png) throw new HttpError(400, 'Ce n’est pas une image');
    await fs.promises.writeFile(path.join(job.work, `${String(n).padStart(4, '0')}${png ? '.png' : '.jpg'}`), buf);
    job.got.add(n);
    job.at = Date.now();
    if (job.got.size >= job.total && job.state === 'receiving') scanFinish(job).catch(() => {});
    send(res, 200, { ok: true, got: job.got.size, total: job.total });
    return true;
  }
  if (req.method === 'GET' && p === '/api/books/scan/status') {
    const job = scanJobs.get(String(q.get('id') || ''));
    if (!job) throw new HttpError(404, 'Scan inconnu ou expiré');
    send(res, 200, { state: job.state, got: job.got.size, total: job.total, name: path.basename(job.target), error: job.error || null });
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/cover') {
    if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
    const b = await readBody(req, 15 * 1024 * 1024);
    const file = bookVerify(String(b.token || ''));
    if (!file) throw new HttpError(403, 'Lien expiré');
    let buf = null;
    if (b.data) buf = Buffer.from(String(b.data).replace(/^data:[^,]*,/, ''), 'base64');
    else if (/^https?:\/\//i.test(String(b.url || ''))) {
      const r = await fetch(String(b.url), { headers: { 'User-Agent': 'Mozilla/5.0 Lumio' }, signal: AbortSignal.timeout(20000) }).catch(() => null);
      if (!r || !r.ok) throw new HttpError(400, 'Image introuvable à ce lien');
      buf = Buffer.from(await r.arrayBuffer());
    } else throw new HttpError(400, 'Donne un lien d’image (https://…) ou une image');
    const isImg = buf && buf.length > 1000 && buf.length < 12 * 1024 * 1024 &&
      ((buf[0] === 0xff && buf[1] === 0xd8) || (buf[0] === 0x89 && buf[1] === 0x50) || (buf[0] === 0x52 && buf[1] === 0x49 && buf.slice(8, 12).toString() === 'WEBP'));
    if (!isImg) throw new HttpError(400, 'Ce n’est pas une image JPEG, PNG ou WebP');
    const id = bookId(file);
    // Rangée avec le tome, dans son dossier (même nom, extension de l'image) ; l'ancienne est remplacée
    const ext = buf[0] === 0x89 ? '.png' : buf[0] === 0x52 ? '.webp' : '.jpg';
    const base = file.slice(0, -path.extname(file).length);
    for (const e of COVER_SIDE_EXT) if (e !== ext) await fs.promises.rm(base + e, { force: true }).catch(() => {});
    await fs.promises.writeFile(base + ext, buf);
    await fs.promises.mkdir(BOOK_COVERS_DIR, { recursive: true }).catch(() => {});
    await fs.promises.writeFile(path.join(BOOK_COVERS_DIR, `${id}.v3.img`), buf);
    await fs.promises.rm(path.join(BOOK_COVERS_DIR, `${id}.v3.none`), { force: true });
    send(res, 200, { ok: true, coverV: bookCoverVersion(file) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/books/delete') {
    const b = await readBody(req);
    const file = bookVerify(String(b.token || ''));
    if (!file) throw new HttpError(403, 'Lien expiré');
    const side = bookSideCover(file);
    await fs.promises.rm(file, { force: true });
    if (side) await fs.promises.rm(side, { force: true }).catch(() => {});
    zipCache.delete(file);
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}


// ═══════════════════════════════════════════════════════════════════════════════════════════════
// Livres audio (appli Lumio Audio) : recherche C411 / Tr4ker (catégorie 3030) et Wawacity, téléchargement, bibliothèque
// - Recherche et téléchargement : admin seulement ; écoute : tout le monde
// - Torrent : cache AllDebrid / TorBox d'abord (rien ne compte sur le ratio), sinon qBittorrent (partage), puis lien dur
//   des fichiers dans le dossier « Livres audio » ; Wawacity : lien AllDebrid, archives (.zip, .rar) décompressées
// - Bibliothèque : un livre = un dossier qui contient des fichiers audio (ou un .m4b seul) ; « Auteur - Titre » ou
//   « Auteur/Titre » reconnus ; couverture : image du dossier, sinon Open Library
// - Lecture : liens signés de Book (/api/books/f/<jeton>/file, avec Range) ; position d'écoute gardée par personne
// ═══════════════════════════════════════════════════════════════════════════════════════════════
const AUDIO_EXT = /\.(mp3|m4b|m4a|aac|ogg|oga|opus|flac|wav)$/i;
const AUDIO_ARCHIVE = /\.(zip|rar|7z)$/i;
const AUDIO_FILE = path.join(DATA_DIR, 'audiobooks.json');
const audioState = readJson(AUDIO_FILE, {});
for (const k of ['progress', 'covers', 'pending', 'meta']) if (!audioState[k] || typeof audioState[k] !== 'object') audioState[k] = {};
const saveAudio = () => writeJson(AUDIO_FILE, audioState);

function audioDir() {
  const a = config.audio || {};
  const d = disks();
  if (!d.length) return null;
  const root = a.root && d.some((x) => x.name === a.root) ? a.root : d[0].name;
  return { root, folder: a.root ? a.folder || 'Livres audio' : 'Livres audio' };
}
const audioId = (rel) => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 16);

/** Nom de dossier ou de fichier nettoyé (points, crochets, format, « > » de Wawacity…). */
const audioClean = (n) =>
  String(n || '')
    .replace(/\.(m4b|mp3|m4a|flac)$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\[[^\]]*\]|\((?:mp3|m4b|flac|\d+\s*k(?:bps)?|livre audio|audiobooks?|lu par[^)]*|int[eé]gral[e]?|unabridged)\)/gi, ' ')
    .replace(/\b(mp3|m4b|flac|aac|\d{2,3}\s?kbps|livres? audio|audiobooks?|french|fr|multi|notag|\d{4})\b/gi, ' ')
    .replace(/^[\s>|:-]+|[\s|:-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
/** « Auteur - Titre », dossier parent = auteur, parent « Titre Auteur » (téléchargement) → { title, author, narrator } */
function audioMeta(dirRel) {
  const parts = dirRel.split('/').filter(Boolean);
  const raw = audioClean(parts[parts.length - 1] || 'Livre audio') || 'Livre audio';
  let title = raw;
  let author = null;
  const m = raw.match(/^(.+?)\s+-\s+(.+)$/);
  if (m) [author, title] = [m[1].trim(), m[2].trim()];
  // « 03 Le Retour du Roi », « T02 - … » : le numéro du tome n'est pas dans le titre
  const num = title.match(/^(?:t(?:ome)?\s*)?(\d{1,3})\s*[-–.]?\s+(?=\D)/i);
  if (num) title = title.slice(num[0].length).trim();
  if (!m && parts.length >= 2) {
    const parent = audioClean(parts[parts.length - 2]);
    const segs = parent.split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
    const low = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    // « Le Hobbit J R R Tolkien / Le Hobbit » : ce qui reste après le titre est l'auteur
    if (low(parent).startsWith(low(title)) && parent.length > title.length + 2) author = parent.slice(title.length).replace(/^[\s-]+/, '').trim();
    // « J R R Tolkien - Le Seigneur des Anneaux - La trilogie / 03 Le Retour du Roi » : auteur = 1er morceau
    else if (segs.length >= 2) author = low(segs[0]).includes(low(title)) ? segs[segs.length - 1] : segs[0];
    else if (low(parent) !== low(title)) author = parent;
  }
  // « J R R Tolkien » → « J.R.R. Tolkien » (les points ont été retirés avec ceux du nom de dossier)
  if (author) author = author.replace(/\b([A-Z])\s+(?=[A-Z]\b)/g, '$1.').replace(/\b([A-Z])\s+(?=[A-Z][a-zà-ÿ])/g, '$1. ');
  const narr = dirRel.match(/lu par ([^\]\)\/]+)/i);
  return { title: title || raw, author: author || null, narrator: narr ? narr[1].trim() : null };
}

// ——— Métadonnées et couvertures, comme Audiobookshelf ———
// 1. Étiquettes du fichier audio (ffprobe) : album → titre, artiste de l'album / artiste → auteur, compositeur → narrateur ;
// 2. couverture intégrée au fichier (ffmpeg -map 0:v:0 -frames:v 1) enregistrée à côté du livre (cover.jpg) ;
// 3. sinon couverture cherchée en ligne : Apple Books (livres audio, carré), Google Books, Open Library.
const audioTagClean = (v) => {
  // Étiquettes : pas de nettoyage des points (« J.R.R. Tolkien »), seulement disques et mentions de format
  const t = String(v || '')
    .replace(/\b(cd|dis[ck]|disque|partie|part)\s*\d+\b/gi, ' ')
    .replace(/\[[^\]]*\]|\((?:mp3|m4b|livre audio|audiobooks?|int[eé]grale?|unabridged|abridged)\)/gi, ' ')
    .replace(/^[\s>|:-]+|[\s|:,-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t && !/^(track|piste|chapitre|chapter|unknown|inconnu)\b/i.test(t) && !/^\d+$/.test(t) ? t : null;
};
async function audioProbe(file) {
  const out = await run('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 30_000 });
  const j = JSON.parse(out);
  const tags = {};
  for (const [k, v] of Object.entries((j.format && j.format.tags) || {})) tags[k.toLowerCase()] = v;
  const pic = (j.streams || []).some((st) => st.codec_type === 'video');
  return { tags, pic };
}
const coverWords = (t) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2);
/** Couvertures possibles (adresses), dans l'ordre : Apple Books, Google Books, Open Library. */
async function coverCandidates(title, author, media = 'audiobook', limit = 12) {
  const out = [];
  const add = (u) => u && !out.includes(u) && out.push(u);
  const term = `${title} ${author || ''}`.trim();
  await Promise.all([
    (async () => {
      const q = new URLSearchParams({ term, media: media === 'comic' ? 'ebook' : media, entity: media === 'comic' ? 'ebook' : media, country: 'fr', limit: '10' });
      const j = await (await fetch(`https://itunes.apple.com/search?${q}`, { signal: AbortSignal.timeout(10000) })).json();
      for (const r of j.results || []) if (r.artworkUrl100) add(r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1000x1000bb.'));
    })().catch(() => {}),
    (async () => {
      const j = await (await fetch(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(term)}&maxResults=10&langRestrict=fr`, { signal: AbortSignal.timeout(10000) })).json();
      for (const it of j.items || []) {
        const l = (it.volumeInfo || {}).imageLinks;
        const u = l && (l.thumbnail || l.smallThumbnail);
        if (u) add(u.replace(/^http:/, 'https:').replace(/&edge=curl/, '').replace(/zoom=\d/, 'zoom=1'));
      }
    })().catch(() => {}),
    (async () => {
      const j = await (await fetch(`https://openlibrary.org/search.json?q=${encodeURIComponent(term)}&limit=8&fields=cover_i`, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Lumio' } })).json();
      for (const d of j.docs || []) if (d.cover_i) add(`https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg`);
    })().catch(() => {}),
  ]);
  return out.slice(0, limit);
}
/** Nom de torrent / fiche → titre cherchable (« Les.Debutantes.T02.FR.MP3-NOTAG » → « Les Debutantes T02 »). */
function releaseTitle(name) {
  return String(name || '')
    .replace(/^[>\s]+/, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[._]+/g, ' ')
    .split(/\b(?:19|20)\d{2}\b|\b(?:FRENCH|FR|VFF?|MULTI|MP3|M4B|FLAC|EPUB|PDF|CBZ|CBR|AZW3|MOBI|AUDIOBOOKS?|LIVRES? AUDIO|\d{2,3}\s?KBPS)\b/i)[0]
    .replace(/\s*-\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}
const coverFindCache = new Map();
async function coverFind(name, media) {
  const t = releaseTitle(name);
  if (t.length < 2) return null;
  const key = `${media}|${t.toLowerCase()}`;
  const c = coverFindCache.get(key);
  if (c && Date.now() - c.at < 86400e3) return c.url;
  const url = (await coverCandidates(t, null, media, 1).catch(() => []))[0] || null;
  coverFindCache.set(key, { url, at: Date.now() });
  if (coverFindCache.size > 2000) coverFindCache.delete(coverFindCache.keys().next().value);
  return url;
}

/** num : numéro de tome exigé dans le titre trouvé (sinon on prendrait la couverture d'un autre tome). */
async function audioCoverSearch(title, author, media = 'audiobook', num = null) {
  return (await audioCoverSearchOnce(title, author, media, num)) || (author ? await audioCoverSearchOnce(title, null, media, num) : null);
}
async function audioCoverSearchOnce(title, author, media = 'audiobook', num = null) {
  // « tome », « vol » : absents de beaucoup de titres (« Dandadan T01 »), ils ne comptent pas
  const want = coverWords(title).filter((w) => !/^(tome|vol|volume)$/.test(w));
  const fits = (name) => {
    const got = coverWords(name || '');
    if (num != null && !new RegExp(`(^|\\D)0*${num}(\\D|$)`).test(String(name || ''))) return false;
    return want.length && want.filter((w) => got.includes(w)).length >= Math.ceil(want.length * 0.6);
  };
  const tries = [
    async () => {
      const q = new URLSearchParams({ term: `${title} ${author || ''}`.trim(), media, entity: media, country: 'fr', limit: '10' });
      const j = await (await fetch(`https://itunes.apple.com/search?${q}`, { signal: AbortSignal.timeout(10000) })).json();
      const r = (j.results || []).find((x) => fits(x.collectionName || x.trackName)) || null; // livres : trackName
      return r && r.artworkUrl100 ? r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1000x1000bb.') : null;
    },
    async () => {
      const q = encodeURIComponent(`intitle:${title}${author ? ` inauthor:${author}` : ''}`);
      const j = await (await fetch(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=10&langRestrict=fr`, { signal: AbortSignal.timeout(10000) })).json();
      const v = (j.items || []).map((x) => x.volumeInfo || {}).find((x) => fits(x.title) && x.imageLinks);
      const u = v && (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail);
      return u ? u.replace(/^http:/, 'https:').replace(/&edge=curl/, '').replace(/zoom=\d/, 'zoom=1') : null;
    },
    async () => {
      const q = new URLSearchParams({ title, limit: '5', fields: 'cover_i,title' });
      if (author) q.set('author', author);
      const j = await (await fetch(`https://openlibrary.org/search.json?${q}`, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Lumio' } })).json();
      const d = (j.docs || []).find((x) => x.cover_i && fits(x.title));
      return d ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null;
    },
  ];
  for (const t of tries) {
    const url = await t().catch(() => null);
    if (!url) continue;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!r || !r.ok || !/^image\//.test(r.headers.get('content-type') || '')) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3000) return buf;
  }
  return null;
}
/** Complète les livres en arrière-plan (un à la fois) ; la bibliothèque est relue après chaque livre. */
let audioEnriching = false;
async function audioEnrich(books, dir) {
  if (audioEnriching) return;
  audioEnriching = true;
  try {
    const { full } = safePath(dir.root, dir.folder);
    for (const b of books) {
      const m = audioState.meta[b.id] || {};
      const first = path.join(full, b.path.endsWith(b.files[0].name) ? b.path : path.join(b.path, b.files[0].name));
      const coverFile = b.group ? path.join(full, path.dirname(b.path), `${path.basename(b.path).replace(/\.\w+$/, '')}.jpg`) : path.join(full, b.path, 'cover.jpg');
      let changed = false;
      if (m.v !== 2) Object.assign(m, { v: 2, probed: 0, coverTried: 0 });
      if (!m.probed) {
        let missing = false;
        try {
          const { tags, pic } = await audioProbe(first);
          m.title = audioTagClean(tags.album) || null;
          m.author = audioTagClean(tags.album_artist) || audioTagClean(tags.artist) || null;
          if (m.author && m.title && m.author.toLowerCase() === m.title.toLowerCase()) m.author = null;
          m.narrator = audioTagClean(tags.composer) || null;
          if (pic && !b.coverRel) {
            await run('ffmpeg', ['-y', '-v', 'quiet', '-i', first, '-map', '0:v:0', '-frames:v', '1', coverFile], { timeout: 60_000 }).catch(() => {});
            if (fs.existsSync(coverFile)) b.coverRel = 'embedded';
          }
        } catch (e) {
          missing = e && e.code === 'ENOENT'; // ffmpeg pas encore dans l'image : on réessaiera après la mise à jour
        }
        if (!missing) m.probed = Date.now();
        changed = true;
      }
      if (!b.coverRel && !fs.existsSync(coverFile) && (!m.coverTried || Date.now() - m.coverTried > 7 * 86400e3)) {
        const buf = await audioCoverSearch(m.title || b.title, m.author || b.author).catch(() => null);
        if (buf) await fs.promises.writeFile(coverFile, buf).catch(() => {});
        m.coverTried = Date.now();
        changed = true;
      }
      if (changed) {
        audioState.meta[b.id] = m;
        saveAudio();
        audioLibCache = null;
      }
    }
  } finally {
    audioEnriching = false;
  }
}

let audioLibCache = null;
/** Livres audio du dossier (relu au plus toutes les 30 s). */
// ——— Vrais titres et collections des livres audio ———
// « LE_SEIGNEUR_DES_ANNEAUX_2 » → « Les Deux Tours » dans la collection « Le Seigneur des Anneaux » (tome 2) ;
// « Le_Retour_du_Roi » → « Le Retour du Roi » (tome 3 de la même collection) ; « JOHN_RONALD_REUEL_TOLKIEN » → « John Ronald Reuel Tolkien ».
const AUDIO_SMALL = new Set(['de', 'des', 'du', 'la', 'le', 'les', 'et', 'à', 'au', 'aux', 'en', 'un', 'une', 'sur', 'par', 'pour', 'dans', 'of', 'the', 'and', 'a']);
function audioPretty(v) {
  let t = String(v || '')
    .replace(/_+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?![^)]*\btome\b)[^)]*\)/gi, ' ') // uploader, année, format entre parenthèses
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,:-]+|[\s.,:-]+$/g, '')
    .trim();
  // Tout en majuscules → casse normale (petits mots en minuscules, sauf le premier)
  if (t && t === t.toUpperCase() && /\p{Lu}{3}/u.test(t)) {
    t = t
      .toLowerCase()
      .split(' ')
      .map((w, i) => (!/[aeiouyàâéèêëîïôûù]/.test(w) && w.length <= 4 && /^\p{L}+$/u.test(w) ? w.toUpperCase() : i > 0 && AUDIO_SMALL.has(w) ? w : w.replace(/^(\p{L})/u, (c) => c.toUpperCase()).replace(/^([ldj]')(\p{L})/iu, (m, a, c) => a + c.toUpperCase())))
      .join(' ');
  }
  // « J R R Tolkien », « J_R_R_Tolkien » → « J.R.R. Tolkien »
  t = t.replace(/\b([A-Z])\s+(?=[A-Z]\b)/g, '$1.').replace(/\b([A-Z])\s+(?=[A-Z][a-zà-ÿ])/g, '$1. ').replace(/\b([A-Z])\.([A-Z])\.([A-Z]) /g, '$1.$2.$3. ');
  return t;
}
// Grandes séries connues : le tome se reconnaît à son titre seul (« Le Retour du Roi » sans le nom de la série)
const AUDIO_SAGAS = [
  // Tolkien : Le Hobbit, puis Le Seigneur des Anneaux (« Seigneur des Anneaux 2 » = tome 3 de la collection), puis Le Silmarillion
  {
    name: 'Tolkien – Terre du Milieu',
    re: /seigneur des anneaux|lord of the rings/i,
    offset: 1,
    vols: ['Le Hobbit', 'La Fraternité de l\'Anneau', 'Les Deux Tours', 'Le Retour du Roi', 'Le Silmarillion'],
    match: [/\bhobbit\b/i, /fraternit[ée] de l.?anneau|communaut[ée] de l.?anneau|fellowship/i, /deux tours|two towers/i, /retour du roi|return of the king/i, /silmarillion/i],
  },
  { name: 'Harry Potter', re: /harry potter/i, vols: ['à l\'école des sorciers', 'et la Chambre des secrets', 'et le Prisonnier d\'Azkaban', 'et la Coupe de feu', 'et l\'Ordre du phénix', 'et le Prince de sang-mêlé', 'et les Reliques de la Mort'], match: [/[ée]cole des sorciers|philosopher/i, /chambre des secrets|chamber of secrets/i, /prisonnier d.?azkaban|prisoner of azkaban/i, /coupe de feu|goblet of fire/i, /ordre du ph[ée]nix|order of the phoenix/i, /prince de sang|half.blood/i, /reliques de la mort|deathly hallows/i] },
  { name: 'Hunger Games', re: /hunger games/i, vols: ['Hunger Games', 'L\'Embrasement', 'La Révolte'], match: [/^hunger games$/i, /embrasement|catching fire/i, /r[ée]volte|mockingjay/i] },
  {
    name: 'The Witcher (Le Sorceleur)',
    re: /witcher|sorceleur/i,
    vols: ['Le Dernier Vœu', 'L\'Épée de la Providence', 'Le Sang des elfes', 'Le Temps du mépris', 'Le Baptême du feu', 'La Tour de l\'Hirondelle', 'La Dame du lac', 'La Saison des orages', 'La Croisée des corbeaux'],
    match: [/dernier v(œ|oe)ux?|last wish/i, /[ée]p[ée]e de la providence|sword of destiny/i, /sang des elfes|blood of elves/i, /temps du m[ée]pris|time of contempt/i, /bapt[êe]me du feu|baptism of fire/i, /tour de l.?hirondelle|tower of (the )?swallow/i, /dame du lac|lady of the lake/i, /saison des orages|season of storms/i, /crois[ée]e des corbeaux|crossroads of ravens/i],
  },
  {
    name: 'Dune',
    re: /\bdune\b/i,
    vols: ['Dune', 'Le Messie de Dune', 'Les Enfants de Dune', 'L\'Empereur-Dieu de Dune', 'Les Hérétiques de Dune', 'La Maison des Mères'],
    match: [/^dune$/i, /messie de dune|dune messiah/i, /enfants de dune|children of dune/i, /empereur.dieu|god emperor/i, /h[ée]r[ée]tiques de dune|heretics of dune/i, /maison des m[èe]res|chapterhouse/i],
  },
];
/** Collection d'un livre audio : { name, index } ; le titre devient celui du tome quand il est connu. */
const n0 = (t) => /(?:\b(?:t(?:ome)?|vol(?:ume)?|livre)\s*|\s)\d{1,2}\b/i.test(t);
function audioSeriesOf(b) {
  const title = b.title || '';
  // Nom du dossier du livre (« The Witcher T08 La Saison Des Orages… ») : sert quand le titre seul ne suffit pas
  const top = audioPretty(audioClean(String(b.path || '').split('/').filter(Boolean)[0] || ''));
  for (const g of AUDIO_SAGAS) {
    let i = g.match.findIndex((re) => re.test(title));
    if (i < 0 && g.re.test(top)) i = g.match.findIndex((re) => re.test(top));
    if (i >= 0) return { name: g.name, index: i + 1, title: g.vols[i] === g.name ? title : g.vols[i] };
    if (g.re.test(title)) {
      const n = Number((title.match(/(?:\b(?:t(?:ome)?|vol(?:ume)?|livre)\s*|\s)(\d{1,2})\b/i) || [])[1] || 0) + (n0(title) ? g.offset || 0 : 0);
      if (n >= 1 && n <= g.vols.length) return { name: g.name, index: n, title: g.vols[n - 1] };
    }
  }
  // « Nom 2 », « Nom T02 », « Nom - Tome 3 », « Nom, livre 1 » : collection générique
  const m = title.match(/^(.+?)[\s,:-]+(?:t(?:ome)?\.?|vol(?:ume)?\.?|livre|partie|#)?\s*(\d{1,3})(?:\s*[-:–]\s*(.+))?$/i);
  if (m && m[1].trim().length >= 3 && !/^(19|20)\d{2}$/.test(m[2])) return { name: m[1].trim(), index: Number(m[2]), title: m[3] ? m[3].trim() : title };
  // Dossier parent commun (« Tolkien - Le Seigneur des Anneaux - La trilogie / 03 Le Retour du Roi »)
  const parts = String(b.path || '').split('/').filter(Boolean);
  if (parts.length >= 2) {
    const parent = audioPretty(audioClean(parts[parts.length - 2]));
    const num = parts[parts.length - 1].match(/^(?:t(?:ome)?\s*)?(\d{1,3})\b/i);
    if (num && parent.length >= 3) return { name: parent.split(/\s+-\s+/).find((x) => x.length > 3 && !/trilogie|int[ée]grale|saga/i.test(x)) || parent, index: Number(num[1]), title };
  }
  return null;
}
async function audioLibrary(force = false) {
  if (!force && audioLibCache && Date.now() - audioLibCache.at < 30e3) return audioLibCache;
  const dir = audioDir();
  if (!dir) return { at: Date.now(), dir: null, books: [] };
  const { full } = safePath(dir.root, dir.folder);
  await fs.promises.mkdir(full, { recursive: true }).catch(() => {});
  const books = [];
  const walk = async (rel, depth) => {
    if (depth > 6 || books.length > 2000) return;
    let list = [];
    try {
      list = await fs.promises.readdir(path.join(full, rel), { withFileTypes: true });
    } catch {
      return;
    }
    let audio = list.filter((e) => e.isFile() && AUDIO_EXT.test(e.name) && !e.name.startsWith('.')).map((e) => e.name).sort(natural);
    const images = list.filter((e) => e.isFile() && /\.(jpe?g|png|webp)$/i.test(e.name)).map((e) => e.name);
    let subs = list.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    // Livre en plusieurs disques (CD1, CD2, Disque 1, Partie 2…) : un seul livre, pistes à la suite
    const discs = subs.filter((e) => /^(cd|dis[ck]|disque|partie|part|vol(ume)?)[\s._-]*\d+/i.test(e.name)).map((e) => e.name).sort(natural);
    if (discs.length) {
      for (const d of discs) {
        const inner = await fs.promises.readdir(path.join(full, rel, d)).catch(() => []);
        audio = audio.concat(inner.filter((n) => AUDIO_EXT.test(n) && !n.startsWith('.')).sort(natural).map((n) => `${d}/${n}`));
      }
      subs = subs.filter((e) => !discs.includes(e.name));
    }
    // Un .m4b par livre quand ils sont plusieurs à la racine d'un dossier sans sous-dossiers audio
    const m4bs = audio.filter((n) => /\.m4b$/i.test(n));
    const groups = m4bs.length > 1 && m4bs.length === audio.length ? m4bs.map((n) => [n]) : audio.length ? [audio] : [];
    for (const files of groups) {
      const bookRel = files.length === 1 && groups.length > 1 ? `${rel}/${files[0]}` : rel;
      const meta = groups.length > 1 ? audioMeta(files[0].replace(/\.m4b$/i, '')) : audioMeta(rel || dir.folder);
      const base = files[0].replace(/\.\w+$/, '');
      // Couverture choisie dans Lumio Audio d'abord (« couverture-lumio.jpg »), puis celle du dossier
      const cover =
        groups.length > 1
          ? images.find((n) => n === `${base}.couverture-lumio.jpg`) || images.find((n) => n.replace(/\.\w+$/, '') === base) || null
          : images.find((n) => n === 'couverture-lumio.jpg') ||
            images.find((n) => /^(cover|folder|front|couverture)\./i.test(n)) ||
            images.find((n) => !/couverture-lumio/.test(n)) ||
            null;
      let size = 0;
      let mtime = 0;
      const entries = [];
      for (const n of files) {
        try {
          const st = await fs.promises.stat(path.join(full, rel, n));
          size += st.size;
          mtime = Math.max(mtime, st.mtimeMs);
          entries.push({ name: n, size: st.size, rel: `${dir.folder}/${rel ? `${rel}/` : ''}${n}` });
        } catch {}
      }
      if (!entries.length) continue;
      books.push({
        id: audioId(bookRel || files[0]),
        ...meta,
        path: bookRel,
        size,
        added: new Date(mtime).toISOString(),
        files: entries,
        coverRel: cover ? `${dir.folder}/${rel ? `${rel}/` : ''}${cover}` : null,
        group: groups.length > 1,
      });
    }
    for (const s of subs) await walk(rel ? `${rel}/${s.name}` : s.name, depth + 1);
  };
  await walk('', 0);
  // Étiquettes des fichiers (plus fiables que les noms de dossiers) quand elles existent
  for (const b of books) {
    const m = audioState.meta[b.id];
    if (!m) continue;
    if (m.title) b.title = m.title;
    if (m.author) b.author = m.author;
    if (m.narrator && !b.narrator) b.narrator = m.narrator;
  }
  // Vrais noms (sans « _ », sans majuscules partout, sans uploader) et collections
  for (const b of books) {
    b.title = audioPretty(b.title) || b.title;
    if (b.author) b.author = audioPretty(b.author) || b.author;
    const ser = audioSeriesOf(b);
    if (ser) {
      b.series = { name: ser.name, index: ser.index };
      b.title = ser.title || b.title;
    }
  }
  books.sort((a, b) => b.added.localeCompare(a.added));
  audioLibCache = { at: Date.now(), dir, books };
  audioEnrich(books.map((b) => ({ ...b })), dir).catch(() => {});
  return audioLibCache;
}
/** Vue d'un livre pour l'appli : liens signés (lecture, couverture) et position d'écoute de la personne. */
async function audioView(b, user, dir) {
  const prog = (audioState.progress[user.id] || {})[b.id] || null;
  let v = '';
  if (b.coverRel) {
    try {
      v = `?v=${Math.round((await fs.promises.stat(safePath(dir.root, b.coverRel).full)).mtimeMs)}`;
    } catch {}
  }
  // ?v= : une nouvelle couverture n'est pas cachée par l'ancienne image gardée par le téléphone
  const cover = b.coverRel ? `/api/books/f/${bookSign(dir.root, b.coverRel)}/file${v}` : null;
  return {
    id: b.id,
    title: b.title,
    author: b.author,
    narrator: b.narrator,
    series: b.series || null,
    size: b.size,
    added: b.added,
    cover,
    files: b.files.map((f, i) => ({ index: i, name: f.name.replace(AUDIO_EXT, ''), size: f.size, url: `/api/books/f/${bookSign(dir.root, f.rel)}/file` })),
    progress: prog,
  };
}

// ——— Téléchargement ———
const audioJobs = [];
/** Wawacity : seulement les fiches qui ressemblent à des livres audio (la rubrique ebooks mélange tout). */
async function wawaAudioSearch(q) {
  const r = await wawaSearch(`${q}`, 'livres').catch(() => ({ items: [] }));
  const items = (r.items || []).filter((it) => /livres? audio|audiobook|\bmp3\b|\bm4b\b|lu par/i.test(it.title));
  return { id: 'wawacity', label: 'Wawacity', state: r.state || 'ok', message: r.message, items };
}
/** Après un téléchargement AllDebrid / Wawacity : archives décompressées (bsdtar), puis la bibliothèque est relue. */
async function audioAfterDownload(job) {
  if (job.status !== 'done') return;
  const { full } = safePath(job.root, job.folder);
  const archives = [];
  const walk = async (d, depth) => {
    if (depth > 4) return;
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p2 = path.join(d, e.name);
      if (e.isDirectory()) await walk(p2, depth + 1);
      else if (AUDIO_ARCHIVE.test(e.name)) {
        const part = e.name.match(/\.part(\d+)\.rar$/i);
        if (!part || Number(part[1]) === 1) archives.push(p2); // archive en plusieurs morceaux : on ouvre la 1re
      }
    }
  };
  await walk(full, 0);
  for (const a of archives) {
    try {
      let okRar = false;
      if (/\.rar$/i.test(a)) {
        try {
          await run('unrar', ['x', '-o+', '-y', '-p-', a, `${path.dirname(a)}${path.sep}`], { timeout: 60 * 60_000 });
          okRar = true;
        } catch {}
      }
      if (!okRar) await run('bsdtar', ['-xf', a, '-C', path.dirname(a)], { timeout: 30 * 60_000 });
      await fs.promises.unlink(a).catch(() => {});
      // morceaux .partN.rar restants
      for (const n of await fs.promises.readdir(path.dirname(a)).catch(() => [])) if (/\.part\d+\.rar$/i.test(n)) await fs.promises.unlink(path.join(path.dirname(a), n)).catch(() => {});
    } catch (e) {
      job.error = `Décompression impossible (${path.basename(a)}) : ${e.message}`;
    }
  }
  audioLibCache = null;
  notify({ title: '🎧 Livre audio prêt', message: job.name, tags: ['headphones'] }).catch(() => {});
}
/** Torrent pas en cache : qBittorrent le télécharge et le partage ; une fois fini, ses fichiers sont reliés (liens durs)
 *  dans le dossier du livre. */
async function audioQbitAdd(found, buf, dest) {
  const qc = autoCfg().qbit || {};
  if (!qc.url) throw new HttpError(503, 'qBittorrent n’est pas réglé (Lumio Auto → qBit) et le livre n’est pas en cache');
  const fd = new FormData();
  fd.append('torrents', new Blob([buf], { type: 'application/x-bittorrent' }), `${cleanName(found.title)}.torrent`);
  fd.append('category', qbitCategory());
  fd.append('tags', dest.music ? 'lumio-musique' : 'lumio-audio');
  fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${dest.root}`);
  const r = await qbitFetch('/api/v2/torrents/add', { method: 'POST', body: fd });
  if (/fail/i.test(await r.text())) throw new HttpError(502, 'qBittorrent a refusé le torrent');
  audioState.pending[found.hash] = { title: found.title, root: dest.root, folder: dest.folder, at: Date.now(), ...(dest.music ? { music: true } : {}) };
  saveAudio();
}
async function audioPendingTick() {
  const hashes = Object.keys(audioState.pending);
  if (!hashes.length) return;
  const list = await (await qbitFetch(`/api/v2/torrents/info?hashes=${hashes.join('|')}`)).json().catch(() => null);
  if (!Array.isArray(list)) return;
  for (const h of hashes) {
    const p2 = audioState.pending[h];
    const t = list.find((x) => String(x.hash || '').toLowerCase() === h);
    if (!t) {
      if (Date.now() - p2.at > 3600e3) delete audioState.pending[h];
      continue;
    }
    if ((Number(t.progress) || 0) < 1) continue;
    const files = await (await qbitFetch(`/api/v2/torrents/files?hash=${h}`)).json().catch(() => []);
    const base = safePath(p2.root, qbitLocalFolder()).full;
    const { full: dest } = safePath(p2.root, p2.folder);
    let n = 0;
    for (const f of files) {
      if (!AUDIO_EXT.test(f.name) && !/\.(jpe?g|png|webp)$/i.test(f.name) && !AUDIO_ARCHIVE.test(f.name)) continue;
      const src = path.join(base, f.name);
      if (!fs.existsSync(src)) continue;
      await linkFile(src, path.join(dest, f.name.split('/').slice(1).join('/') || f.name));
      n++;
    }
    delete audioState.pending[h];
    saveAudio();
    if (n) await audioAfterDownload({ id: h, status: 'done', root: p2.root, folder: p2.folder, name: p2.title, music: Boolean(p2.music) });
  }
}
setInterval(() => audioPendingTick().catch(() => {}), 60_000);

async function audioRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/audio')) return false;
  if (await folderRoutes(req, res, p, user, 'audio')) return true;
  if (req.method === 'GET' && p === '/api/audio/cover-find') {
    send(res, 200, { url: await coverFind(q.get('q'), 'audiobook') });
    return true;
  }
  if (req.method === 'GET' && p === '/api/audio/library') {
    const lib = await audioLibrary(q.get('refresh') === '1');
    const books = lib.dir ? await Promise.all(lib.books.map((b) => audioView(b, user, lib.dir))) : [];
    send(res, 200, { books, dir: lib.dir, admin: Boolean(user.admin), downloading: audioJobs.filter((j) => !['done', 'error', 'cancelled'].includes(j.status)).length + Object.keys(audioState.pending).length });
    return true;
  }
  const pm = p.match(/^\/api\/audio\/progress\/([a-f0-9]{16})$/);
  if (pm && req.method === 'POST') {
    const b = await readBody(req);
    const mine = (audioState.progress[user.id] = audioState.progress[user.id] || {});
    mine[pm[1]] = { file: Math.max(0, Math.floor(Number(b.file) || 0)), pos: Math.max(0, Number(b.pos) || 0), dur: Number(b.dur) || 0, total: Number(b.total) || 0, done: Boolean(b.done), at: Date.now() };
    saveAudio();
    send(res, 200, { ok: true });
    return true;
  }
  // — Admin —
  requireAdmin(user);
  if (req.method === 'GET' && p === '/api/audio/search') {
    const query = String(q.get('q') || '').trim();
    if (query.length < 2) return send(res, 200, { results: [], sources: [] }), true;
    const all = await Promise.all([torznabSearch('c411', query, 'audio'), torznabSearch('tr4ker', query, 'audio'), wawaAudioSearch(query)]);
    const now = Date.now();
    const seen = new Set();
    const results = [];
    const words = query.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/\s+/).filter((w) => w.length > 1);
    for (const s of all) {
      for (const it of s.items) {
        if (notFrench(it.title)) continue;
        const dedupe = it.hash || `${it.source}:${it.title}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const id = crypto.randomBytes(6).toString('hex');
        bookFound.set(id, { kind: it.wawa ? 'wawa' : 'torrent', link: it.link, title: it.title, source: it.source, at: now, hash: it.hash });
        const norm = it.title.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[._]+/g, ' ');
        results.push({ id, title: it.title, source: it.source, size: it.size || 0, seeders: it.seeders, format: bookFormat(it.title), close: words.every((w) => norm.includes(w)) });
      }
    }
    results.sort((a, b) => Number(b.close) - Number(a.close) || (b.seeders ?? 0) - (a.seeders ?? 0));
    send(res, 200, { results, sources: all.map((s) => ({ id: s.id, label: s.label, state: s.state, count: s.items.length, message: s.message })) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/audio/download') {
    const b = await readBody(req);
    const found = bookFound.get(String(b.id || ''));
    if (!found) throw new HttpError(404, 'Résultat expiré : relance la recherche');
    const dir = audioDir();
    if (!dir) throw new HttpError(503, 'Aucun disque n’est relié au serveur Lumio');
    const dest = { root: dir.root, folder: `${dir.folder}/${cleanName(audioMeta(found.title).title === found.title ? found.title : found.title.replace(/[._]+/g, ' '))}` };
    let link;
    let wlinks = null;
    let via = 'alldebrid';
    if (found.kind === 'torrent') {
      const r = await siteFetch(found.link, { headers: { 'User-Agent': 'Lumio' }, timeout: 30000 });
      if (!r.ok) throw new HttpError(502, `${found.source} n’a pas donné le .torrent (HTTP ${r.status})`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf[0] !== 0x64) throw new HttpError(502, `${found.source} n’a pas donné un vrai .torrent`);
      const hash = found.hash || null;
      // Cache d'abord (rien ne compte sur le ratio), sinon qBittorrent qui partage
      const hit = hash ? await cacheByHash(hash).catch(() => null) : null;
      if (hit) {
        link = hit.link;
        via = hit.via;
      } else if (hash) {
        await audioQbitAdd({ ...found, hash }, buf, dest);
        send(res, 201, { ok: true, via: 'qbit', message: 'Pas en cache : qBittorrent le télécharge et le partage, il arrive dans la bibliothèque une fois fini' });
        return true;
      } else {
        const up = await uploadTorrentFile(`${cleanName(found.title)}.torrent`, buf);
        link = `adid:${up.id}`;
      }
    } else {
      wlinks = await wawaResolveAll(found.link);
      link = wlinks[0];
    }
    const job = { id: crypto.randomBytes(5).toString('hex'), link, links: wlinks, root: dest.root, folder: dest.folder, status: 'queued', book: true, audio: true, quiet: true,
      name: found.title, size: 0, done: 0, speed: 0, token: null, createdAt: new Date().toISOString(), by: user.name, via };
    downloads.push(job);
    audioJobs.push(job);
    if (audioJobs.length > 50) audioJobs.shift();
    runDownload(job).then(() => audioAfterDownload(job)).catch(() => {});
    send(res, 201, { ok: true, via, message: via === 'torbox' ? 'En cache TorBox : téléchargement lancé' : 'Téléchargement lancé' });
    return true;
  }
  if (req.method === 'GET' && p === '/api/audio/jobs') {
    const jobs = audioJobs.map(publicJob).reverse();
    const pend = Object.entries(audioState.pending).map(([h, v]) => ({ id: h, name: v.title, status: 'qbit', size: 0, done: 0, speed: 0, createdAt: new Date(v.at).toISOString() }));
    send(res, 200, { jobs: [...pend, ...jobs] });
    return true;
  }
  if (req.method === 'GET' && p === '/api/audio/settings') {
    send(res, 200, { dir: audioDir(), disks: disks().map((d) => d.name), c411: Boolean(BOOK_TRACKERS.c411.key()), tr4ker: Boolean(BOOK_TRACKERS.tr4ker.key()) });
    return true;
  }
  if (req.method === 'PUT' && p === '/api/audio/settings') {
    const b = await readBody(req);
    if (typeof b.root === 'string') {
      safePath(b.root, b.folder || 'Livres audio');
      config.audio = { root: b.root, folder: String(b.folder || 'Livres audio') };
      saveConfig();
      audioLibCache = null;
    }
    send(res, 200, { dir: audioDir() });
    return true;
  }
  // Couverture : propositions en ligne, puis enregistrement (adresse choisie ou photo du téléphone)
  const cm = p.match(/^\/api\/audio\/cover\/([a-f0-9]{16})$/);
  if (cm) {
    requireAdmin(user);
    const lib = await audioLibrary();
    const b = lib.books.find((x) => x.id === cm[1]);
    if (!b || !lib.dir) throw new HttpError(404, 'Livre introuvable');
    if (req.method === 'GET') {
      const query = String(q.get('q') || '').trim();
      send(res, 200, { query: query || `${b.title} ${b.author || ''}`.trim(), covers: await coverCandidates(query || b.title, query ? null : b.author, 'audiobook', 18) });
      return true;
    }
    if (req.method === 'POST') {
      const body = await readBody(req, 12 * 1024 * 1024);
      let buf = null;
      if (typeof body.data === 'string') buf = Buffer.from(body.data, 'base64');
      else if (typeof body.url === 'string' && /^https:\/\//.test(body.url)) {
        const r = await fetch(body.url, { signal: AbortSignal.timeout(20000) });
        if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) throw new HttpError(400, 'Image introuvable à cette adresse');
        buf = Buffer.from(await r.arrayBuffer());
      }
      if (!buf || buf.length < 1000) throw new HttpError(400, 'Image vide');
      const { full } = safePath(lib.dir.root, lib.dir.folder);
      const target = b.group
        ? path.join(full, path.dirname(b.path), `${path.basename(b.path).replace(/\.\w+$/, '')}.couverture-lumio.jpg`)
        : path.join(full, b.path, 'couverture-lumio.jpg');
      if (!target.startsWith(full + path.sep)) throw new HttpError(400, 'Chemin refusé');
      await fs.promises.writeFile(target, buf);
      audioLibCache = null;
      send(res, 200, { ok: true });
      return true;
    }
  }
  const dm = p.match(/^\/api\/audio\/books\/([a-f0-9]{16})$/);
  if (dm && req.method === 'DELETE') {
    const lib = await audioLibrary(true);
    const b = lib.books.find((x) => x.id === dm[1]);
    if (!b || !lib.dir) throw new HttpError(404, 'Livre introuvable');
    const { full } = safePath(lib.dir.root, lib.dir.folder);
    const target = path.join(full, b.path);
    if (!target.startsWith(full + path.sep)) throw new HttpError(400, 'Chemin refusé');
    await fs.promises.rm(target, { recursive: true, force: true });
    audioLibCache = null;
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// ——— Twitch (univers « Twitch » de Lumio, admin) : rediffusions publiques des chaînes suivies, triées par jeu ———
// Passe par l'API GraphQL publique de twitch.tv (identifiant public du site web, pas une clé secrète).
// Les rediffusions réservées aux abonnés ne sont pas contournées : Twitch refuse leur lecture, on l'affiche.
const TWITCH_GQL_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TWITCH_FILE = path.join(DATA_DIR, 'twitch.json');
let twitchState = { channels: ['altair'], progress: {} };
try {
  twitchState = { ...twitchState, ...JSON.parse(fs.readFileSync(TWITCH_FILE, 'utf8')) };
} catch {}
let twitchSaveT = null;
const twitchSave = () => {
  clearTimeout(twitchSaveT);
  twitchSaveT = setTimeout(() => fs.promises.writeFile(TWITCH_FILE, JSON.stringify(twitchState)).catch(() => {}), 1000);
};
// Compte Twitch de l'admin (jeton de connexion du site, gardé seulement sur le serveur) : donne accès aux
// rediffusions réservées aux abonnés des chaînes auxquelles CE compte est abonné.
const twitchAuthHeader = (token) => (token ? { Authorization: `OAuth ${token}` } : {});
// Identifiant d'appareil stable (comme un navigateur) : sans lui, Twitch ignore parfois le compte connecté
// dans les jetons de lecture (rediffusions d'abonné refusées alors que le compte est abonné)
const twitchDeviceId = () => {
  if (!twitchState.deviceId) {
    twitchState.deviceId = crypto.randomBytes(16).toString('hex');
    twitchSave();
  }
  return twitchState.deviceId;
};
async function twitchGql(query, token = twitchState.auth?.token) {
  const r = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': TWITCH_GQL_ID, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'X-Device-Id': twitchDeviceId(), ...twitchAuthHeader(token) },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new HttpError(502, `Twitch ne répond pas (${r.status})`);
  const j = await r.json();
  if (j.errors && !j.data) throw new HttpError(502, `Twitch : ${j.errors[0]?.message || 'erreur'}`);
  return j.data || {};
}
const twitchLogin = (x) => String(x || '').trim().toLowerCase().replace(/^https?:\/\/(www\.)?twitch\.tv\//, '').replace(/[^a-z0-9_]/g, '');
const twitchCache = new Map();
/** Une chaîne : infos, direct en cours, rediffusions (100 dernières) avec leurs jeux (chapitres). */
async function twitchChannel(login, fresh) {
  const c = twitchCache.get(login);
  if (!fresh && c && Date.now() - c.at < 10 * 60e3) return c.data;
  const q = `query {
    user(login: ${JSON.stringify(login)}) {
      id login displayName profileImageURL(width: 150)
      stream { id title viewersCount game { name } }
      videos(first: 100, type: ARCHIVE, sort: TIME) {
        edges { node {
          id title lengthSeconds createdAt viewCount
          previewThumbnailURL(width: 640, height: 360)
          game { id name boxArtURL(width: 144, height: 192) }
          moments(momentRequestType: VIDEO_CHAPTER_MARKERS, first: 30) {
            edges { node {
              positionMilliseconds durationMilliseconds description
              details { ... on GameChangeMomentDetails { game { id name boxArtURL(width: 144, height: 192) } } }
            } }
          }
        } }
      }
    }
  }`;
  // Si Twitch refuse les chapitres (champ changé), on redemande sans : le jeu principal de chaque rediffusion suffit
  const d = await twitchGql(q).catch(() => twitchGql(q.replace(/moments\([\s\S]*?\n {10}\}\n/, '')));
  const u = d.user;
  if (!u) throw new HttpError(404, `Chaîne « ${login} » introuvable sur Twitch`);
  const vods = (u.videos?.edges || []).map(({ node: v }) => {
    const chapters = (v.moments?.edges || [])
      .map(({ node: m }) => ({ game: m.details?.game?.name || m.description || 'Autre', box: m.details?.game?.boxArtURL || null, start: Math.round((m.positionMilliseconds || 0) / 1000), length: Math.round((m.durationMilliseconds || 0) / 1000) }))
      .filter((x) => x.game);
    // Pas de chapitres : un seul jeu (celui de la rediffusion)
    if (!chapters.length && v.game) chapters.push({ game: v.game.name, box: v.game.boxArtURL || null, start: 0, length: v.lengthSeconds });
    return { id: v.id, title: v.title, length: v.lengthSeconds, createdAt: v.createdAt, views: v.viewCount, thumb: v.previewThumbnailURL || null, chapters };
  });
  const data = { login: u.login, name: u.displayName, avatar: u.profileImageURL, live: u.stream ? { title: u.stream.title, viewers: u.stream.viewersCount, game: u.stream.game?.name || null } : null, vods };
  twitchCache.set(login, { at: Date.now(), data });
  return data;
}
/** Adresse de lecture (HLS) d'une rediffusion, ou une erreur claire (abonnés seulement, supprimée…). */
async function twitchVodUrl(id) {
  const d = await twitchGql(`query { videoPlaybackAccessToken(id: ${JSON.stringify(String(id))}, params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { value signature } }`);
  const t = d.videoPlaybackAccessToken;
  if (!t?.value) throw new HttpError(404, 'Rediffusion introuvable');
  const u = `https://usher.ttvnw.net/vod/${encodeURIComponent(id)}.m3u8?${new URLSearchParams({ sig: t.signature, token: t.value, allow_source: 'true', allow_audio_only: 'true', player: 'twitchweb', playlist_include_framerate: 'true', p: String(Math.floor(Math.random() * 1e6)) })}`;
  const r = await fetch(u, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (r.status === 403) {
    // Ce que Twitch a mis dans le jeton : compte reconnu ou non, raison du refus (rien de secret)
    let info = {};
    try {
      info = JSON.parse(t.value);
    } catch {}
    const reason = info.authorization?.reason || '';
    console.log(`Twitch : rediffusion ${id} refusée — compte ${info.user_id ? 'reconnu' : 'NON reconnu'}${reason ? `, raison : ${reason}` : ''}`);
    if (!twitchState.auth?.token) throw new HttpError(403, 'Rediffusion réservée aux abonnés : connecte ton compte Twitch dans Twitch → Rediffs (icône compte).');
    if (!info.user_id) throw new HttpError(403, 'Twitch ne reconnaît plus ton compte (connexion expirée) : reconnecte-le dans Twitch → Rediffs (icône compte).');
    throw new HttpError(403, `Rediffusion réservée aux abonnés : Twitch dit que ton compte (${twitchState.auth.login}) n’est pas abonné à cette chaîne.${reason ? ` (${reason})` : ''}`);
  }
  if (!r.ok) throw new HttpError(502, `Twitch refuse la lecture (${r.status})`);
  return u;
}
/** Qualités proposées par Twitch (playlist maîtresse) : Source 1080p60, 720p60… Audio seul. */
async function twitchQualities(master) {
  const txt = await (await fetch(master, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
  const lines = txt.split(/\r?\n/);
  const names = new Map();
  for (const l of lines) {
    const m = l.match(/^#EXT-X-MEDIA:.*GROUP-ID="([^"]+)".*NAME="([^"]+)"/);
    if (m) names.set(m[1], m[2]);
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const info = lines[i];
    const url = (lines[i + 1] || '').trim();
    if (!/^https?:/.test(url)) continue;
    const group = (info.match(/VIDEO="([^"]+)"/) || [])[1] || '';
    const res = (info.match(/RESOLUTION=(\d+)x(\d+)/) || []).slice(1).map(Number);
    const fps = Number((info.match(/FRAME-RATE=([\d.]+)/) || [])[1] || 0);
    const bw = Number((info.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
    let name = names.get(group) || group || (res[1] ? `${res[1]}p` : 'Qualité');
    if (group === 'chunked') name = `${name.replace(/\s*\(source\)/i, '')} (source)`;
    if (group === 'audio_only') name = 'Audio seul';
    out.push({ id: group || name, name, height: res[1] || 0, fps: Math.round(fps), bandwidth: bw, url });
  }
  // Source d'abord, puis du plus haut au plus bas, audio seul à la fin
  return out.sort((a, b) => (a.id === 'audio_only') - (b.id === 'audio_only') || (b.id === 'chunked') - (a.id === 'chunked') || b.height - a.height || b.fps - a.fps);
}


// ——— Twitch en direct ———
// Lecture d'un live : relais sans pub d'abord (ils récupèrent la liste de lecture depuis une région sans publicité),
// sinon le flux officiel de Twitch. Avec ton compte Twitch connecté, Twitch donne aussi les qualités HEVC / AV1
// (1440p sur les chaînes qui diffusent en « Enhanced Broadcasting ») : elles s'ajoutent aux qualités du relais.
const TWITCH_RELAYS = [
  ['Luminous EU', 'https://eu.luminous.dev/live/{channel}'],
  ['Luminous EU 2', 'https://eu2.luminous.dev/live/{channel}'],
  ['Perfprod EU', 'https://lb-eu.cdn-perfprod.com/live/{channel}'],
  ['Perfprod EU 2', 'https://lb-eu2.cdn-perfprod.com/live/{channel}'],
  ['Perfprod EU 3', 'https://lb-eu3.cdn-perfprod.com/live/{channel}'],
  ['Luminous AS', 'https://as.luminous.dev/live/{channel}'],
];
async function twitchLiveOfficial(login, codecs) {
  const d = await twitchGql(`query { streamPlaybackAccessToken(channelName: ${JSON.stringify(login)}, params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { value signature } }`);
  const t = d.streamPlaybackAccessToken;
  if (!t?.value) throw new HttpError(404, 'Chaîne hors ligne ou introuvable');
  const q = new URLSearchParams({ sig: t.signature, token: t.value, allow_source: 'true', allow_audio_only: 'true', fast_bread: 'true', playlist_include_framerate: 'true', player_backend: 'mediaplayer', platform: 'web', supported_codecs: codecs, p: String(Math.floor(Math.random() * 1e7)) });
  const url = `https://usher.ttvnw.net/api/channel/hls/${login}.m3u8?${q}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  const txt = r.ok ? await r.text() : '';
  if (r.status === 404 || (r.ok && !txt.startsWith('#EXTM3U'))) throw new HttpError(404, 'Chaîne hors ligne');
  if (!r.ok) throw new HttpError(502, `Twitch refuse la lecture du live (${r.status})`);
  // Jeton signé par Twitch avec ton compte : « abonné » / « Turbo » = Twitch ne met pas de pub sur ce flux
  let adFreeSub = false;
  try {
    const v = JSON.parse(t.value);
    adFreeSub = Boolean(v.subscriber || v.turbo || v.hide_ads);
  } catch {}
  return { url, adFreeSub };
}
async function twitchLiveRelay(login) {
  const one = async ([name, tpl]) => {
    const t0 = Date.now();
    const url = `${tpl.replace('{channel}', login)}?allow_source=true&allow_audio_only=true&fast_bread=true`;
    const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    const txt = r.ok ? await r.text() : '';
    if (!txt.startsWith('#EXTM3U') || !/#EXT-X-STREAM-INF/.test(txt)) throw new Error(`${name} : ${r.status}`);
    return { name, url, ms: Date.now() - t0 };
  };
  try {
    return await Promise.any(TWITCH_RELAYS.map(one));
  } catch {
    return null;
  }
}
async function twitchLivePlay(login, adFree) {
  const off = await twitchLiveOfficial(login, 'av1,h265,h264').catch(() => twitchLiveOfficial(login, 'h264'));
  // Chaîne à laquelle tu es abonné (ou compte Turbo) : le flux officiel avec ton compte est déjà sans pub,
  // en pleine qualité — le relais anonyme, lui, peut en remettre
  if (off.adFreeSub) {
    const qualities = await twitchQualities(off.url).catch(() => []);
    return { url: off.url, qualities, source: 'ton abonnement', adFree: true };
  }
  const relay = adFree ? await twitchLiveRelay(login) : null;
  const official = off.url;
  const main = relay ? relay.url : official;
  let qualities = await twitchQualities(main).catch(() => []);
  // Qualités plus hautes que celles du relais (1440p, 4K) : prises sur le flux officiel
  if (relay && official) {
    const extra = (await twitchQualities(official).catch(() => [])).filter((q) => q.height > Math.max(0, ...qualities.map((x) => x.height)));
    qualities = [...extra.map((q) => ({ ...q, name: `${q.name} · officiel` })), ...qualities];
  }
  return { url: main, qualities, source: relay ? relay.name : 'Twitch', adFree: Boolean(relay) };
}
// Lives du moment : par jeu, en français, ou les plus regardés
const twitchBrowseCache = new Map();
async function twitchBrowse(game, fr) {
  const k = `${game || ''}|${fr ? 'fr' : ''}`;
  const hit = twitchBrowseCache.get(k);
  if (hit && Date.now() - hit.at < 2 * 60_000) return hit.v;
  const node = 'title viewersCount previewImageURL(width: 440, height: 248) game { name displayName boxArtURL(width: 144, height: 192) } broadcaster { login displayName profileImageURL(width: 70) }';
  const opts = fr ? ['{ broadcasterLanguages: [FR], sort: VIEWER_COUNT }', '{ broadcasterLanguages: [FR] }'] : ['{ sort: VIEWER_COUNT }', null];
  let edges = [];
  for (const o of opts) {
    const args = `first: 60${o ? `, options: ${o}` : ''}`;
    const q = game ? `query { game(name: ${JSON.stringify(game)}) { streams(${args}) { edges { node { ${node} } } } } }` : `query { streams(${args}) { edges { node { ${node} } } } }`;
    const d = await twitchGql(q).catch(() => null);
    edges = (game ? d?.game?.streams?.edges : d?.streams?.edges) || [];
    if (edges.length) break;
  }
  const v = edges
    .map((e) => e && e.node)
    .filter((n) => n && n.broadcaster)
    .map((n) => ({ login: n.broadcaster.login, name: n.broadcaster.displayName, avatar: n.broadcaster.profileImageURL, title: n.title, viewers: n.viewersCount || 0, game: n.game?.displayName || n.game?.name || null, thumb: n.previewImageURL ? `${n.previewImageURL}?t=${Math.floor(Date.now() / 60000)}` : null }))
    .sort((a, b) => b.viewers - a.viewers);
  twitchBrowseCache.set(k, { at: Date.now(), v });
  return v;
}
async function twitchTopGames() {
  const hit = twitchBrowseCache.get('games');
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  const d = await twitchGql('query { games(first: 40, options: { sort: VIEWER_COUNT }) { edges { node { name displayName viewersCount boxArtURL(width: 144, height: 192) } } } }').catch(() => twitchGql('query { games(first: 40) { edges { node { name displayName viewersCount boxArtURL(width: 144, height: 192) } } } }'));
  const v = (d?.games?.edges || []).map((e) => e.node).filter(Boolean).map((g) => ({ name: g.name, label: g.displayName || g.name, viewers: g.viewersCount || 0, box: g.boxArtURL }));
  twitchBrowseCache.set('games', { at: Date.now(), v });
  return v;
}

// Téléchargement d'une rediffusion sur un disque (ffmpeg recopie le flux sans le réencoder : rapide, même qualité)
const twitchJobs = [];
const safeName = (x) => String(x || '').replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Rediffusion';
async function twitchDownloadRun() {
  if (twitchJobs.some((j) => j.status === 'running')) return;
  const job = twitchJobs.find((j) => j.status === 'queued');
  if (!job) return;
  job.status = 'running';
  try {
    const dir = kindDir('twitch');
    if (!dir) throw new Error('Aucun disque configuré (LUMIO_DISKS)');
    const { full } = safePath(dir.root, dir.folder);
    const folder = path.join(full, safeName(job.channel));
    await fs.promises.mkdir(folder, { recursive: true });
    const day = (job.createdAt || '').slice(0, 10);
    const target = path.join(folder, `${day} - ${safeName(job.title)} [${job.vodId}].mp4`);
    const master = await twitchVodUrl(job.vodId);
    const qs = await twitchQualities(master);
    const pick = qs.find((x) => x.id === job.quality) || qs.find((x) => x.id === 'chunked') || qs[0];
    if (!pick) throw new Error('Aucune qualité disponible');
    job.qualityName = pick.name;
    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const c = spawn('ffmpeg', ['-y', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1', '-i', pick.url, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', `${target}.part.mp4`], { stdio: ['ignore', 'pipe', 'pipe'] });
      job.kill = () => c.kill('SIGTERM');
      let errTxt = '';
      job.movedAt = Date.now();
      // Surveillance : plus rien ne bouge depuis 15 min (et ce n'est pas la finalisation) → arrêt avec erreur
      const watch = setInterval(() => {
        if (!job.finishing && Date.now() - job.movedAt > 15 * 60_000) {
          job.stalled = true;
          c.kill('SIGTERM');
        }
      }, 60_000);
      c.on('close', () => clearInterval(watch));
      c.stdout.on('data', (d) => {
        if (/progress=end/.test(String(d))) job.finishing = true;
        const m = String(d).match(/out_time_us=(\d+)/g);
        if (m) {
          const done = Math.round(Number(m[m.length - 1].split('=')[1]) / 1e6);
          if (done !== job.done) job.movedAt = Date.now();
          job.done = done;
        }
        const sz = String(d).match(/total_size=(\d+)/g);
        if (sz) job.bytes = Number(sz[sz.length - 1].split('=')[1]);
      });
      c.stderr.on('data', (d) => (errTxt = (errTxt + d).slice(-400)));
      c.on('error', reject);
      c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(job.cancelled ? 'Annulé' : job.stalled ? 'Bloqué : plus rien ne venait de Twitch depuis 15 min, relance le téléchargement' : errTxt.trim().split('\n').pop() || `ffmpeg ${code}`))));
    });
    await fs.promises.rename(`${target}.part.mp4`, target);
    job.status = 'done';
    job.done = job.length;
    job.file = path.relative(full, target);
    const st = await fs.promises.stat(target).catch(() => ({ size: 0 }));
    (twitchState.saved = twitchState.saved || {})[job.vodId] = { file: job.file, root: dir.root, folder: dir.folder, at: Date.now(), title: job.title, channel: job.channel, createdAt: job.createdAt, length: job.length, quality: job.qualityName || job.quality, size: st.size, thumb: job.thumb || null };
    twitchSave();
    notify({ title: '📼 Rediffusion téléchargée', message: `${job.channel} · ${job.title}`, tags: 'vhs' }).catch(() => {});
  } catch (e) {
    job.status = job.cancelled ? 'cancelled' : 'error';
    job.error = e.message || String(e);
  } finally {
    job.kill = null;
    job.endedAt = Date.now();
    setTimeout(twitchDownloadRun, 500);
  }
}
const twitchJobView = (j) => ({ id: j.id, vodId: j.vodId, channel: j.channel, title: j.title, status: j.status, quality: j.qualityName || j.quality, done: j.done || 0, length: j.length, bytes: j.bytes || 0, error: j.error || null, file: j.file || null, finishing: Boolean(j.finishing), idle: j.status === 'running' && j.movedAt ? Math.round((Date.now() - j.movedAt) / 1000) : 0 });

async function twitchRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/twitch')) return false;
  requireAdmin(user);
  if (await folderRoutes(req, res, p, user, 'twitch')) return true;
  // Mes rediffusions : celles téléchargées sur le serveur (fichier encore présent), lisibles par lien signé
  if (req.method === 'GET' && p === '/api/twitch/saved') {
    const mine = twitchState.progress[user.name] || {};
    const out = [];
    for (const [vodId, x] of Object.entries(twitchState.saved || {})) {
      // Le dossier a pu changer de disque depuis : on cherche d'abord à l'endroit actuel
      const cur = kindDir('twitch');
      const places = [cur && { root: cur.root, rel: `${cur.folder}/${x.file}` }, { root: x.root, rel: `${x.folder}/${x.file}` }].filter(Boolean);
      let found = null;
      for (const pl of places) {
        try {
          const st = await fs.promises.stat(safePath(pl.root, pl.rel).full);
          found = { ...pl, size: st.size };
          break;
        } catch {}
      }
      if (!found) continue;
      out.push({ vodId, title: x.title || x.file, channel: x.channel || '', createdAt: x.createdAt || '', length: x.length || 0, quality: x.quality || '', thumb: x.thumb || null, size: found.size, at: x.at, url: `/api/books/f/${bookSign(found.root, found.rel)}/file`, progress: mine[vodId] || null });
    }
    out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    send(res, 200, { saved: out });
    return true;
  }
  const sm = p.match(/^\/api\/twitch\/saved\/(\d+)$/);
  if (sm && req.method === 'DELETE') {
    const x = (twitchState.saved || {})[sm[1]];
    if (x) {
      const cur = kindDir('twitch');
      for (const pl of [cur && { root: cur.root, rel: `${cur.folder}/${x.file}` }, { root: x.root, rel: `${x.folder}/${x.file}` }].filter(Boolean)) {
        try {
          await fs.promises.unlink(safePath(pl.root, pl.rel).full);
        } catch {}
      }
      delete twitchState.saved[sm[1]];
      twitchSave();
    }
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'GET' && p === '/api/twitch/jobs') {
    send(res, 200, { jobs: twitchJobs.slice(-30).reverse().map(twitchJobView), saved: Object.keys(twitchState.saved || {}) });
    return true;
  }
  const jm = p.match(/^\/api\/twitch\/jobs\/(\w+)$/);
  if (jm && req.method === 'DELETE') {
    const j = twitchJobs.find((x) => x.id === jm[1]);
    if (j) {
      j.cancelled = true;
      if (j.status === 'queued') j.status = 'cancelled';
      j.kill?.();
    }
    send(res, 200, { ok: true });
    return true;
  }
  const mine = (twitchState.progress[user.name] = twitchState.progress[user.name] || {});
  if (req.method === 'GET' && p === '/api/twitch/channels') {
    const fresh = q.get('refresh') === '1';
    const out = [];
    for (const login of twitchState.channels) {
      try {
        const c = await twitchChannel(login, fresh);
        out.push({ ...c, vods: c.vods.map((v) => ({ ...v, progress: mine[v.id] || null })) });
      } catch (e) {
        out.push({ login, name: login, error: e.message || String(e), vods: [] });
      }
    }
    send(res, 200, { channels: out });
    return true;
  }
  if (req.method === 'PUT' && p === '/api/twitch/channels') {
    const b = await readBody(req);
    const list = [...new Set((Array.isArray(b.channels) ? b.channels : []).map(twitchLogin).filter(Boolean))].slice(0, 20);
    // Chaîne ajoutée : vérifiée tout de suite (faute de frappe = erreur claire)
    for (const l of list) if (!twitchState.channels.includes(l)) await twitchChannel(l, true);
    twitchState.channels = list;
    twitchSave();
    send(res, 200, { channels: list });
    return true;
  }
  // Compte Twitch : connexion (jeton du site, vérifié), état, déconnexion
  if (p === '/api/twitch/account') {
    if (req.method === 'GET') {
      const a = twitchState.auth;
      send(res, 200, { account: a ? { login: a.login, name: a.name } : null });
      return true;
    }
    if (req.method === 'PUT') {
      const b = await readBody(req);
      const token = String(b.token || '').trim().replace(/^OAuth\s+/i, '');
      if (!/^[a-z0-9]{20,40}$/i.test(token)) throw new HttpError(400, 'Jeton Twitch invalide');
      const d = await twitchGql('query { currentUser { login displayName } }', token);
      if (!d.currentUser) throw new HttpError(401, 'Twitch refuse ce jeton (connexion expirée ?)');
      twitchState.auth = { token, login: d.currentUser.login, name: d.currentUser.displayName, at: Date.now() };
      twitchSave();
      twitchCache.clear();
      send(res, 200, { account: { login: twitchState.auth.login, name: twitchState.auth.name } });
      return true;
    }
    if (req.method === 'DELETE') {
      delete twitchState.auth;
      twitchSave();
      twitchCache.clear();
      send(res, 200, { account: null });
      return true;
    }
  }
  // Live d'une chaîne (sans pub par défaut)
  const lm = p.match(/^\/api\/twitch\/live\/([A-Za-z0-9_]{2,30})\/play$/);
  if (lm && req.method === 'GET') {
    send(res, 200, await twitchLivePlay(twitchLogin(lm[1]), q.get('adfree') !== '0'));
    return true;
  }
  // Lives du moment : ?game=…&fr=1 ; /api/twitch/games = jeux les plus regardés
  if (req.method === 'GET' && p === '/api/twitch/browse') {
    send(res, 200, { lives: await twitchBrowse(String(q.get('game') || '').trim(), q.get('fr') === '1') });
    return true;
  }
  if (req.method === 'GET' && p === '/api/twitch/games') {
    send(res, 200, { games: await twitchTopGames().catch(() => []) });
    return true;
  }
  const pm = p.match(/^\/api\/twitch\/vod\/(\d+)\/(play|progress)$/);
  if (pm && req.method === 'GET' && pm[2] === 'play') {
    const url = await twitchVodUrl(pm[1]);
    send(res, 200, { url, qualities: await twitchQualities(url).catch(() => []) });
    return true;
  }
  const dm = p.match(/^\/api\/twitch\/vod\/(\d+)\/download$/);
  if (dm && req.method === 'POST') {
    const b = await readBody(req);
    if (twitchJobs.some((j) => j.vodId === dm[1] && ['queued', 'running'].includes(j.status))) throw new HttpError(409, 'Déjà en cours de téléchargement');
    const job = { id: crypto.randomBytes(4).toString('hex'), vodId: dm[1], channel: String(b.channel || 'Twitch'), title: String(b.title || dm[1]), createdAt: String(b.createdAt || ''), length: Number(b.length) || 0, quality: String(b.quality || 'chunked'), thumb: /^https:\/\//.test(String(b.thumb || '')) ? String(b.thumb) : null, status: 'queued', startedAt: Date.now() };
    twitchJobs.push(job);
    if (twitchJobs.length > 100) twitchJobs.splice(0, twitchJobs.length - 100);
    twitchDownloadRun();
    send(res, 201, { job: twitchJobView(job) });
    return true;
  }
  if (pm && req.method === 'PUT' && pm[2] === 'progress') {
    const b = await readBody(req);
    const pos = Math.max(0, Number(b.pos) || 0);
    const len = Math.max(0, Number(b.length) || 0);
    mine[pm[1]] = { pos, length: len, done: len > 0 && pos > len - 120, at: Date.now() };
    twitchSave();
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// ——— Live TV par le serveur : la liste IPTV de l'admin, relayée par le serveur Lumio (et par le VPN Gluetun) ———
// Les identifiants restent sur le serveur (config.json, jamais dans Git) ; la famille reçoit une liste dont les liens
// pointent vers Lumio. Une seule connexion par chaîne, partagée entre ceux qui la regardent, et une limite de
// chaînes en même temps (celle de l'abonnement) : au-delà, Lumio répond « flux occupé ».
const IPTV_UA = 'VLC/3.0.20 LibVLC/3.0.20';
const IPTV_RELAY_ID = 'lumio-relay';
const iptvCfg = () => (config.iptvRelay && config.iptvRelay.url ? config.iptvRelay : null);
const iptvProxy = () => {
  const c = iptvCfg();
  if (!c || c.vpn === false) return null;
  return String(c.proxy || process.env.IPTV_PROXY || 'http://gluetun:8888');
};
let iptvList = { at: 0, channels: [], byId: new Map(), error: null, loading: null };
const iptvStreams = new Map(); // id de chaîne → { clients:Set, up, ready, closeT, ch, since }

/** Message clair pour un refus : proxy du VPN (Gluetun) ou fournisseur IPTV. */
function iptvRefusal(r) {
  const code = r.statusCode;
  if (code === 407 && r.headers['proxy-authenticate'])
    return 'Le proxy du VPN (Gluetun) demande un identifiant (407) : retire HTTPPROXY_USER / HTTPPROXY_PASSWORD de Gluetun, ou mets « http://identifiant:mot-de-passe@gluetun:8888 » comme proxy de la source IPTV';
  if (code === 407) return 'Le fournisseur IPTV refuse la connexion (407) : trop de connexions en même temps sur l’abonnement, ou adresse IP du VPN bloquée — essaie « Sans VPN » ou une autre chaîne';
  if (code === 401 || code === 403) return `Le fournisseur IPTV refuse la chaîne (${code}) : abonnement expiré ou adresse IP du VPN bloquée`;
  if (code === 458 || code === 509 || code === 429) return `Le fournisseur IPTV refuse la chaîne (${code}) : trop de connexions en même temps sur l’abonnement`;
  return `La source IPTV refuse la chaîne (${code})`;
}
/** GET d'une adresse IPTV, par le proxy HTTP de Gluetun quand le VPN est demandé (aucun repli sans VPN). */
function iptvGet(target, headers = {}, hops = 0, forceProxy) {
  const u = new URL(target);
  const h = { 'User-Agent': IPTV_UA, ...headers };
  const proxy = forceProxy !== undefined ? forceProxy : iptvProxy();
  return new Promise((resolve, reject) => {
    const done = (r) => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && hops < 5) {
        r.resume();
        iptvGet(new URL(r.headers.location, target).href, headers, hops + 1, forceProxy).then(resolve, reject);
        return;
      }
      r.finalUrl = target;
      resolve(r);
    };
    const guard = (rq, label) => {
      rq.on('error', (e) => reject(new Error(`${label} (${e.message})`)));
      rq.on('timeout', () => rq.destroy(new Error('délai dépassé')));
    };
    if (!proxy) {
      const rq = (u.protocol === 'https:' ? https : http).request(u, { headers: h, timeout: 20000 }, done);
      guard(rq, 'Source IPTV injoignable');
      rq.end();
      return;
    }
    let p;
    try {
      p = new URL(proxy);
    } catch {
      reject(new Error('Adresse du proxy VPN invalide'));
      return;
    }
    const auth = p.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` } : {};
    const port = Number(p.port) || 8888;
    if (u.protocol === 'http:') {
      const rq = http.request({ host: p.hostname, port, method: 'GET', path: u.href, headers: { ...h, Host: u.host, ...auth }, timeout: 20000 }, done);
      guard(rq, 'VPN injoignable');
      rq.end();
      return;
    }
    const hostPort = `${u.hostname}:${u.port || 443}`;
    const c = http.request({ host: p.hostname, port, method: 'CONNECT', path: hostPort, headers: { Host: hostPort, ...auth }, timeout: 20000 });
    c.on('connect', (pr, socket) => {
      if (pr.statusCode !== 200) {
        socket.destroy();
        reject(new Error(pr.statusCode === 407 ? iptvRefusal({ statusCode: 407, headers: { 'proxy-authenticate': 'Basic' } }) : `Le VPN refuse la connexion (${pr.statusCode})`));
        return;
      }
      const rq = https.request(
        { host: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: h, agent: false, timeout: 20000, createConnection: () => tls.connect({ socket, servername: u.hostname }) },
        done
      );
      guard(rq, 'Source IPTV injoignable');
      rq.end();
    });
    guard(c, 'VPN injoignable');
    c.end();
  });
}
async function iptvText(target) {
  const r = await iptvGet(target);
  if (r.statusCode !== 200) {
    r.resume();
    throw new Error(iptvRefusal(r));
  }
  const parts = [];
  let size = 0;
  for await (const ch of r) {
    size += ch.length;
    if (size > 300e6) throw new Error('Liste IPTV trop grosse');
    parts.push(ch);
  }
  return Buffer.concat(parts).toString('utf8');
}
/** Liste M3U → chaînes en direct (les films / séries à la demande des listes Xtream sont ignorés). */
function iptvParse(text) {
  const out = [];
  let info = null;
  let headers = {};
  const attr = (line, n) => ((line.match(new RegExp(`${n}="([^"]*)"`, 'i')) || [])[1] || '').trim() || null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const comma = line.lastIndexOf(',');
      info = { name: (comma >= 0 ? line.slice(comma + 1) : '').trim() || attr(line, 'tvg-name') || 'Chaîne', logo: attr(line, 'tvg-logo'), group: attr(line, 'group-title'), tvgId: attr(line, 'tvg-id') };
      headers = {};
    } else if (line.startsWith('#EXTVLCOPT:')) {
      const [k, ...v] = line.slice(11).split('=');
      if (/user-agent/i.test(k)) headers['User-Agent'] = v.join('=');
      if (/referr?er/i.test(k)) headers.Referer = v.join('=');
    } else if (line.startsWith('#EXTGRP:') && info && !info.group) {
      info.group = line.slice(8).trim();
    } else if (!line.startsWith('#')) {
      if (info && /^https?:\/\//i.test(line) && !/\/(movie|series)\//i.test(line)) {
        out.push({ id: crypto.createHash('sha1').update(line).digest('hex').slice(0, 12), ...info, url: line, headers });
        if (out.length >= 40000) break;
      }
      info = null;
      headers = {};
    }
  }
  return out;
}
function iptvXtreamFrom(url) {
  try {
    const u = new URL(url);
    if (!/get\.php$/i.test(u.pathname)) return null;
    const user = u.searchParams.get('username');
    const pass = u.searchParams.get('password');
    return user && pass ? { server: `${u.protocol}//${u.host}`, user, pass } : null;
  } catch {
    return null;
  }
}
// Nombre de chaînes que l'abonnement IPTV autorise en même temps (Xtream : user_info.max_connections).
// Au-delà, le fournisseur coupe une chaîne dès qu'une autre s'ouvre, et elles se coupent l'une l'autre en boucle
// (images figées chez tout le monde). Gardé 10 min ; « appris » aussi quand ce ping-pong est constaté.
let iptvAccount = { at: 0, max: null, url: null };
let iptvLearnedMax = { max: null, until: 0 };
async function iptvAccountMax() {
  const c = iptvCfg();
  if (!c) return null;
  if (iptvAccount.url === c.url && Date.now() - iptvAccount.at < 10 * 60_000) return iptvAccount.max;
  let max = null;
  const x = iptvXtreamFrom(c.url);
  if (x) {
    try {
      const j = JSON.parse(await iptvText(`${x.server}/player_api.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`));
      const n = Number(j?.user_info?.max_connections);
      if (n > 0) max = n;
    } catch {}
  }
  iptvAccount = { at: Date.now(), max, url: c.url };
  return max;
}
/** Chaînes différentes autorisées en même temps : réglage Lumio, limité par l'abonnement et par ce qu'on a constaté. */
async function iptvMaxStreams() {
  let max = Math.max(1, Number(iptvCfg()?.maxStreams) || 1);
  const acc = await iptvAccountMax().catch(() => null);
  if (acc) max = Math.min(max, acc);
  if (iptvLearnedMax.max && Date.now() < iptvLearnedMax.until) max = Math.min(max, iptvLearnedMax.max);
  return Math.max(1, max);
}

async function iptvXtreamLoad(x) {
  const api = `${x.server}/player_api.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`;
  const get = async (action) => {
    let j;
    try {
      j = JSON.parse(await iptvText(`${api}&action=${action}`));
    } catch (e) {
      throw new Error(/JSON/.test(e.message) ? 'Réponse IPTV illisible' : e.message);
    }
    return j;
  };
  const cats = await get('get_live_categories').catch(() => []);
  const streams = await get('get_live_streams');
  if (!Array.isArray(streams)) throw new Error('Identifiants IPTV refusés (ou abonnement expiré)');
  const catName = new Map((Array.isArray(cats) ? cats : []).map((c) => [String(c.category_id), c.category_name]));
  return streams.slice(0, 40000).map((st) => {
    const url = `${x.server}/live/${encodeURIComponent(x.user)}/${encodeURIComponent(x.pass)}/${st.stream_id}.ts`;
    return {
      id: crypto.createHash('sha1').update(url).digest('hex').slice(0, 12),
      name: String(st.name || '').trim() || 'Chaîne',
      logo: st.stream_icon || null,
      group: catName.get(String(st.category_id)) || null,
      tvgId: st.epg_channel_id || null,
      url,
      headers: {},
    };
  });
}
async function iptvLoad(force) {
  const c = iptvCfg();
  if (!c) throw new HttpError(404, 'Aucune source IPTV sur le serveur');
  if (!force && iptvList.channels.length && Date.now() - iptvList.at < 6 * 3600e3) return iptvList;
  if (iptvList.loading) return iptvList.loading;
  iptvList.loading = (async () => {
    try {
      // Compte Xtream (lien get.php) : son API d'abord (beaucoup de fournisseurs bloquent le téléchargement get.php),
      // la liste M3U en repli
      const x = iptvXtreamFrom(c.url);
      let channels = null;
      let apiErr = null;
      if (x) channels = await iptvXtreamLoad(x).catch((e) => ((apiErr = e), null));
      if (!channels?.length) {
        try {
          channels = iptvParse(await iptvText(c.url));
        } catch (e) {
          throw apiErr || e;
        }
      }
      if (!channels.length) throw new Error('Aucune chaîne trouvée dans la liste');
      iptvList = { at: Date.now(), channels, byId: new Map(channels.map((x) => [x.id, x])), error: null, loading: null };
    } catch (e) {
      iptvList.error = e.message;
      iptvList.loading = null;
      if (!iptvList.channels.length) throw new HttpError(502, e.message);
    }
    return iptvList;
  })();
  return iptvList.loading;
}
// Les grosses listes peuvent dépasser le délai du tunnel : on répond au bout de 25 s, le chargement continue
const iptvLoadSoon = () => Promise.race([iptvLoad(true).catch(() => {}), new Promise((r) => setTimeout(r, 25000))]);
// Jeton du lien de liste, propre à chaque membre (aucun identifiant IPTV dedans)
const iptvToken = (userId) => {
  const b = Buffer.from(String(userId)).toString('base64url');
  return `${b}.${crypto.createHmac('sha256', BOOK_SECRET).update(`iptv:${b}`).digest('base64url').slice(0, 24)}`;
};
const iptvTokenOk = (tok) => {
  const [b] = String(tok).split('.');
  return !!b && iptvToken(Buffer.from(b, 'base64url').toString('utf8')) === tok;
};
const reqBase = (req) => {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(\d+\.\d+\.\d+\.\d+|localhost)(:\d+)?$/.test(host) ? 'http' : 'https');
  return host ? `${proto}://${host}` : publicUrl();
};

// ——— Abonnement IPTV personnel d'un membre, passé par le VPN du serveur (sa liste et ses flux) ———
// Le membre garde son propre abonnement (lu seulement sur son compte) ; le serveur ne fait que transporter ses flux
// par le VPN (Gluetun). Liens signés : impossible de s'en servir comme proxy ouvert.
const VPN_PROXY = () => String(config.iptvRelay?.proxy || process.env.IPTV_PROXY || 'http://gluetun:8888');
// Deuxième VPN (conteneur gluetun2, autre pays) pour les comptes que l'admin y met (onglet IPTV → « VPN dédié ») :
// utile quand le fournisseur d'un membre refuse l'adresse du premier VPN
const VPN2_PROXY = () => String(process.env.IPTV_PROXY2 || 'http://gluetun2:8888');
const userVpnProxy = (uid) => ((config.iptvVpn2Users || []).map(String).includes(String(uid)) ? VPN2_PROXY() : VPN_PROXY());
const vpnSig = (uid, url) => crypto.createHmac('sha256', BOOK_SECRET).update(`vpn:${uid}:${url}`).digest('base64url').slice(0, 22);
function vpnLink(base, uid, url, kind) {
  const u = Buffer.from(String(uid)).toString('base64url');
  const ext = kind || (/\.m3u8(\?|$)/i.test(url) ? 'm3u8' : /\.ts(\?|$)/i.test(url) ? 'ts' : /get\.php|\.m3u(\?|$)/i.test(url) ? 'm3u' : 'bin');
  return `${base}/api/iptv/v/${u}/${vpnSig(uid, url)}/${Buffer.from(url).toString('base64url')}/f.${ext}`;
}
/** Réécrit une liste M3U (liste de chaînes) ou HLS : chaque lien passe par le VPN du serveur. */
function vpnRewrite(text, from, base, uid) {
  const channelList = /#EXTINF/i.test(text) && !/#EXT-X-/i.test(text);
  const link = (raw) => {
    let abs;
    try {
      abs = new URL(raw.trim(), from).href;
    } catch {
      return raw;
    }
    // Liste Xtream : flux MPEG-TS plutôt que HLS (un seul flux continu, plus simple à transporter)
    if (channelList) abs = abs.replace(/(\/live\/[^/]+\/[^/]+\/\d+)\.m3u8$/i, '$1.ts');
    return vpnLink(base, uid, abs);
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${link(u)}"`);
      return link(line);
    })
    .join('\n');
}
// Liste d'un abonnement Xtream personnel, triée comme la Live TV du serveur (iptvCurate : séparateurs et chaînes
// étrangères cachés, noms épurés, catégories, ordre TNT / sport, logos nets). Gardée 30 min par compte :
// le fournisseur n'est pas sollicité à chaque ouverture (sinon il bloque, code 429).
const personalLists = new Map(); // compte → { at, lines }
async function personalM3u(uid, xt, proxy) {
  const key = `${uid}|${xt.server}|${xt.user}`;
  const hit = personalLists.get(key);
  if (hit && Date.now() - hit.at < 30 * 60e3) return hit.lines;
  try {
    const acc = { x: xt, proxy };
    const [cats, streams] = await Promise.all([vodJson(acc, 'get_live_categories').catch(() => []), vodJson(acc, 'get_live_streams')]);
    if (!Array.isArray(streams)) throw new Error('Identifiants IPTV refusés (ou abonnement expiré)');
    const cat = new Map((Array.isArray(cats) ? cats : []).map((c) => [String(c.category_id), String(c.category_name || '')]));
    const raw = streams.map((st) => ({
      id: `p:${st.stream_id}`,
      name: String(st.name || ''),
      group: cat.get(String(st.category_id)) || '',
      logo: st.stream_icon || null,
      epg: st.epg_channel_id || '',
      url: `${xt.server}/live/${encodeURIComponent(xt.user)}/${encodeURIComponent(xt.pass)}/${st.stream_id}.ts`,
    }));
    // Liste sans chaîne française (abonnement étranger) : on la garde telle quelle
    const curated = iptvCurate(raw);
    const list = curated.length >= 10 ? curated : raw;
    const q = (v) => String(v || '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
    const lines = ['#EXTM3U'];
    for (const ch of list) {
      lines.push(`#EXTINF:-1 tvg-id="${q(ch.epg)}" tvg-logo="${q(ch.logo)}" group-title="${q(ch.group)}",${q(ch.name)}`);
      lines.push(ch.url);
    }
    personalLists.set(key, { at: Date.now(), lines });
    return lines;
  } catch (e) {
    // Fournisseur qui bloque ou en panne : la dernière liste connue plutôt qu'une erreur
    if (hit) return hit.lines;
    throw e;
  }
}
// Abonnement perso sans VPN : la liste triée vient du serveur, les flux vont directement chez le fournisseur
const plistSig = (uid, url) => crypto.createHmac('sha256', BOOK_SECRET).update(`plist:${uid}:${url}`).digest('base64url').slice(0, 22);
const plistLink = (base, uid, url) => `${base}/api/iptv/p/${Buffer.from(String(uid)).toString('base64url')}/${plistSig(uid, url)}/${Buffer.from(url).toString('base64url')}/f.m3u`;
async function plistRoute(req, res, p) {
  const m = p.match(/^\/api\/iptv\/p\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(?:\/[^/]*)?$/);
  if (!m || req.method !== 'GET') return false;
  let uid, url;
  try {
    uid = Buffer.from(m[1], 'base64url').toString('utf8');
    url = Buffer.from(m[3], 'base64url').toString('utf8');
  } catch {}
  const xt = url && iptvXtreamFrom(url);
  if (!uid || !xt || plistSig(uid, url) !== m[2] || !(liveSources[uid] || []).some((x) => x.url === url)) {
    send(res, 403, { error: 'Lien invalide' });
    return true;
  }
  try {
    const lines = await personalM3u(uid, xt, null);
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl', 'Cache-Control': 'no-store' });
    res.end(lines.join('\n'));
  } catch (e) {
    console.log(`IPTV perso (compte ${iptvUserNames.get(uid) || uid}) : ${e.message}`);
    send(res, 502, { error: e.message });
  }
  return true;
}
async function vpnRoute(req, res, p) {
  const m = p.match(/^\/api\/iptv\/v\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(?:\/[^/]*)?$/);
  if (!m || req.method !== 'GET') return false;
  let uid, url;
  try {
    uid = Buffer.from(m[1], 'base64url').toString('utf8');
    url = Buffer.from(m[3], 'base64url').toString('utf8');
  } catch {}
  if (!uid || !url || !/^https?:\/\//i.test(url) || vpnSig(uid, url) !== m[2]) {
    send(res, 403, { error: 'Lien invalide' });
    return true;
  }
  // Seulement tant que le membre a une source « par le VPN »
  if (!(liveSources[uid] || []).some((x) => x.vpn)) {
    send(res, 403, { error: 'Source IPTV retirée' });
    return true;
  }
  // Liste d'un compte Xtream (get.php) : souvent très lente à générer chez le fournisseur (délai dépassé) →
  // on la fabrique depuis l'API (chaînes en direct + catégories), comme pour l'IPTV du serveur
  const xt = iptvXtreamFrom(url);
  if (xt) {
    try {
      const lines = await personalM3u(uid, xt, userVpnProxy(uid));
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl', 'Cache-Control': 'no-store' });
      res.end(vpnRewrite(lines.join('\n'), url, reqBase(req), uid));
    } catch (e) {
      console.log(`IPTV par le VPN (compte ${iptvUserNames.get(uid) || uid}) : ${e.message}`);
      send(res, 502, { error: e.message });
    }
    return true;
  }
  let r;
  try {
    r = await iptvGet(url, {}, 0, userVpnProxy(uid));
  } catch (e) {
    console.log(`IPTV par le VPN (compte ${iptvUserNames.get(uid) || uid}) : ${e.message}`);
    send(res, 502, { error: e.message });
    return true;
  }
  if (r.statusCode !== 200) {
    r.resume();
    const why = iptvRefusal(r);
    console.log(`IPTV par le VPN (compte ${iptvUserNames.get(uid) || uid}) : ${why}`);
    send(res, r.statusCode === 404 ? 404 : 502, { error: why });
    return true;
  }
  const ct = String(r.headers['content-type'] || '');
  const listy = /mpegurl|x-mpegurl/i.test(ct) || /\.m3u8?(\?|$)|get\.php/i.test(url) || /\/f\.(m3u|m3u8)$/.test(p);
  if (listy) {
    const chunks = [];
    let size = 0;
    for await (const c of r) {
      size += c.length;
      if (size > 80e6) break;
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (/^#EXTM3U/.test(text.trimStart())) {
      const out = vpnRewrite(text, r.finalUrl || url, reqBase(req), uid);
      res.writeHead(200, { 'Content-Type': /#EXT-X-/.test(text) ? 'application/vnd.apple.mpegurl' : 'audio/x-mpegurl', 'Cache-Control': 'no-store' });
      res.end(out);
      return true;
    }
    res.writeHead(200, { 'Content-Type': ct || 'application/octet-stream' });
    res.end(Buffer.concat(chunks));
    return true;
  }
  // Flux : transmis tel quel, coupé dès que le spectateur s'en va
  res.writeHead(200, { 'Content-Type': ct || 'video/mp2t', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  r.pipe(res);
  req.on('close', () => r.destroy());
  return true;
}
// ——— Chaînes françaises rangées par catégorie (Généralistes, Sport, Cinéma…), triées, noms nettoyés ———
const IPTV_CATS = [
  ['Généralistes', /\b(tf1|france ?[2345]|m6|arte|c8|w9|tmc|tfx|nrj ?12|lcp|public s[eé]nat|6ter|ch[eé]rie ?25|rmc story|t18|novo19|l'?[ée]quipe(?! ?(live|21))|france ?ô|cstar)\b/i],
  ['Sport', /sport|bein|eurosport|\bdazn\b|infosport|golf|automoto|\bfoot|\brmc ?sport|equidia|l'?[ée]quipe ?(live|21)|\bligue ?1\b|\bufc\b|\bmotors?\b|\bnba\b|\bf1\b|tennis|rugby/i],
  ['Info', /\binfo|news|\bbfm|cnews|\blci\b|euronews|france ?24|\bi24\b|\btv5/i],
  ['Cinéma & séries', /cin[eé]|film|movie|\bocs\b|\btcm\b|paramount|s[eé]rie|action|warner|syfy|13e ?rue|polar|canal ?\+|\bprime\b|netflix|novelas|comedie|com[eé]die|\bab ?1\b|\btv ?breizh/i],
  ['Jeunesse', /kids?\b|jeunesse|enfant|disney|nickelodeon|\bnick\b|tiji|boomerang|cartoon|canal ?j\b|piwi|toonami|mangas?\b|\bteletoon|baby/i],
  ['Documentaires', /docu|discovery|national geo|nat ?geo|histoire|ushua[iï]a|plan[eè]te|science|animaux|d[eé]couverte|chasse|p[eê]che|voyage|trek|museum|crime district|investigation|\brmc ?d[eé]couverte/i],
  ['Musique', /music|musique|\bmtv\b|\bmcm\b|\btrace\b|nrj ?hits|clubbing|\bmezzo\b|\bm6 ?music/i],
];
const IPTV_FR = /(^|[\s|:\[(\-])(fr|france|fran[cç]ais|french|vf)([\s|:\])\-]|$)/i;
// Lettres en exposant des noms de chaînes (« ᴴᴰ », « ᴿᴬᵂ », « ᵁᴴᴰ ») → lettres normales
const IPTV_SUP = { 'ᴬ': 'A', 'ᴮ': 'B', 'ᴰ': 'D', 'ᴱ': 'E', 'ᴳ': 'G', 'ᴴ': 'H', 'ᴵ': 'I', 'ᴶ': 'J', 'ᴷ': 'K', 'ᴸ': 'L', 'ᴹ': 'M', 'ᴺ': 'N', 'ᴼ': 'O', 'ᴾ': 'P', 'ᴿ': 'R', 'ᵀ': 'T', 'ᵁ': 'U', 'ⱽ': 'V', 'ᵂ': 'W', 'ᶠ': 'F', 'ˢ': 'S', '⁴': '4', 'ᵏ': 'K', '⁸': '8' };
const iptvDesup = (n) => String(n || '').replace(/[ᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂᶠˢ⁴ᵏ⁸]+/g, (m) => ' ' + [...m].map((c) => IPTV_SUP[c] || '').join(''));
const iptvCleanName = (n) =>
  iptvDesup(n)
    .replace(/^\s*[|[(]?\s*(fr|france|vf)\s*[|\]):\-]+\s*/i, '')
    // « 8K - », « 4K | », « FHD : » devant le nom : la qualité va à la fin (« · 4K »)
    .replace(/^\s*[|[(]?\s*(8k|4k|uhd|fhd|hd|sd|hevc)\s*[|\]):\-]+\s*(.+)$/i, '$2 $1')
    .replace(/^\s*[|[(]?\s*(fr|france|vf)\s*[|\]):\-]+\s*/i, '')
    .replace(/\s*[|[(]\s*(fr|vf)\s*[|\])]\s*/gi, ' ')
    // « BEIN SPORTS FRENCH 1 » → « BEIN SPORTS 1 » (toutes les versions de la chaîne côte à côte)
    .replace(/\s+(french|fr)(?=\s|$)/gi, ' ')
    // « BEIN SPORTS 1 FRANCE HD » → « BEIN SPORTS 1 HD » ; « RAW » (flux brut) = FHD ; « ULTRA » = 4K
    .replace(/(\S)\s+france(?=\s+(hd|fhd|uhd|4k|sd|raw|ultra)\b|\s*$)/gi, '$1')
    .replace(/\braw\b/gi, 'FHD')
    .replace(/\bultra\b/gi, '4K')
    .replace(/\s{2,}/g, ' ')
    .trim() || String(n || 'Chaîne');
// Qualité lue dans le nom : 4K > FHD (1080p) > HD (720p) > SD ; le nom affiché finit par « · 4K », « · FHD »…
const IPTV_Q = [
  ['4K', /\b(8k|4320p?|4k|uhd|2160p?)\b/i, 4],
  ['FHD', /\b(fhd|full ?hd|1080[pi]?|hevc|h\.?265)\b/i, 3],
  ['HD', /\b(hd|720p?)\b/i, 2],
  ['SD', /\b(sd|576p?|480p?|low)\b/i, 1],
];
function iptvQuality(name) {
  const q = IPTV_Q.find(([, re]) => re.test(name));
  const base = IPTV_Q.reduce((n, [, re]) => n.replace(new RegExp(re.source, 'gi'), ' '), name)
    .replace(/[\s|·\-]+$/, '')
    .replace(/^[\s|·\-]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return { label: q ? q[0] : null, score: q ? q[2] : 2, base: base || name };
}
// Logos nets (PNG en grand) des chaînes françaises : dépôt public tv-logo/tv-logos, à la place des petites icônes du fournisseur
const IPTV_LOGOS = new Set('6ter ab1 ab3 abx action altice-studio animaux arte automoto-la-chaine b-smart bein-sports-1-french bein-sports-2-french bein-sports-3-french bein-sports bet bfm-business bfm-grand-lille bfm-grand-littoral bfm-lyon bfm-paris bfm-tv boing boomerang c-news c-news-prime c-star c8 canal-j canal-plus-box-office canal-plus-cinemas canal-plus-docs canal-plus-foot canal-plus-formula1 canal-plus canal-plus-grand-ecran canal-plus-hello canal-plus-kids canal-plus-ligue1 canal-plus-magic canal-plus-moto-gp canal-plus-outremer canal-plus-premier-league canal-plus-series canal-plus-sport-360 canal-plus-sport canal-plus-story canal-plus-top-14-rugby cartoon-network chasse-et-peche cine-plus-classic cine-plus-emotion cine-plus-family cine-plus-festival cine-plus-frisson cine-plus-ocs cine-plus-premier comedie-plus crime-district culturebox disney-channel disney-jr dreamsee drive-in-movie-channel equidia europe-2-pop-tv europe1-tv eurosport-1 eurosport-2 france-2 france-24 france-3 france-4 france-5 franceinfo game-one golf-plus gulli histoire-tv infosport-plus j-one kto la-chaine-meteo lci lcp lequipe ligue-1plus-10 ligue-1plus-2 ligue-1plus-3 ligue-1plus-4 ligue-1plus-5 ligue-1plus-6 ligue-1plus-7 ligue-1plus-8 ligue-1plus-9 ligue-1plus m6 m6-music mangas mcm mcm-pop mcm-top melody mezzo mezzo-live mgg-tv mon-nickelodeon-junior motorvision-plus motorvision-tv multisports-1 multisports-2 multisports-3 multisports-4 multisports-5 multisports-6 multisports nickelodeon nickelodeon-junior nickelodeon-plus nickelodeon-teen nolife non-stop-people novelas-tv novo19 nrj-12 nrj-hits ocs-choc ocs-city ocs ocs-geants ocs-max ocs-pulp ol-tv olympia-tv one-tv paramount-channel-decale paramount-channel paris-premiere pitchoun-tv piwi-plus planete-plus-aventure planete-plus-crime planete-plus polar-plus public-senat rfm-tv rmc-decouverte rmc-life rmc-sport-1 rmc-sport-2 rmc-sport-3 rmc-sport-4 rmc-sport-access-1 rmc-sport-access-2 rmc-sport-access-3 rmc-sport rmc-sport-live-10 rmc-sport-live-11 rmc-sport-live-12 rmc-sport-live-13 rmc-sport-live-14 rmc-sport-live-15 rmc-sport-live-16 rmc-sport-live-5 rmc-sport-live-6 rmc-sport-live-7 rmc-sport-live-8 rmc-sport-live-9 rmc-sport-news rmc-story rt-france rtl9 science-and-vie-tv seasons serie-club sport-en-france stingray-brava stingray-djazz t18 tcm-cinema teletoon-plus-1 teletoon-plus teva tf1 tf1-plus tf1-series-films tfx tiji tlc tmc tmc-plus toute-lhistoire trace-caribbean trace-latina trace-sport-stars trace-urban trek tv-breizh tv5-monde ultra-nature ushuaia-tv w9 warner-tv warner-tv-next'.split(' '));
const IPTV_LOGO_ALIAS = { cnews: 'c-news', cstar: 'c-star', 'france-info': 'franceinfo', 'l-equipe': 'lequipe', 'l-equipe-tv': 'lequipe', nrj12: 'nrj-12', tv5monde: 'tv5-monde', 'tv5-monde-europe': 'tv5-monde', 'canal-plus-cinema': 'canal-plus-cinemas', 'canal-plus-sport360': 'canal-plus-sport-360', 'tcm': 'tcm-cinema', 'ocs-cinema': 'ocs', 'disney-junior': 'disney-jr', 'toute-l-histoire': 'toute-lhistoire', 'science-et-vie-tv': 'science-and-vie-tv', 'bfm': 'bfm-tv', 'bfmtv': 'bfm-tv', 'lci-la-chaine-info': 'lci', 'game-one-plus-1': 'game-one', 'eurosport': 'eurosport-1', 'rmc-sport': 'rmc-sport-1' };
function iptvLogo(base) {
  let slug = String(base || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\+\s*1\b/g, ' ')
    .replace(/\+/g, ' plus ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const bein = slug.match(/^bein-sports?-(\d)$/);
  if (bein) slug = `bein-sports-${bein[1]}-french`;
  slug = IPTV_LOGO_ALIAS[slug] || slug;
  return IPTV_LOGOS.has(slug) ? `https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/france/${slug}-fr.png` : null;
}
function iptvCurate(channels) {
  const out = [];
  const seen = new Set();
  for (const ch of channels) {
    if (!IPTV_FR.test(`${ch.group || ''} ${ch.name || ''}`)) continue;
    // Pas les films / séries « 24/7 », replays et adultes
    if (/24\/7|\bvod\b|replay|adult|xxx|\+18|18\+/i.test(`${ch.group || ''} ${ch.name || ''}`)) continue;
    // Séparateurs de la liste (« ##### SPORT ##### », « ===== ») et chaînes d'autres pays (« AR - », « BE - », « CAFR - », « (FLSP 307) | »)
    if (/[#=*~]{3,}|^\s*[-_.]{4,}/.test(ch.name || '')) continue;
    if (/^\s*(\([a-z]{2,5}\s*\d+\)|(ar|be|ca|cafr|ch|uk|us|usa|de|es|it|pt|nl|tr|ma|dz|tn|afr|af|lu|qc|pl|ro|ex|ru|in|pk|latin|lat)\b)\s*[|:\-]/i.test(iptvDesup(ch.name))) continue;
    // Chaînes qui ne marchent pas (vérifiées la nuit par le serveur)
    if (iptvDead.has(ch.id)) continue;
    const name = iptvCleanName(ch.name);
    const hay = `${name} ${ch.group || ''}`;
    // Le nom de la chaîne d'abord (beIN Sports dans un groupe « Canal+ » reste du sport), puis le groupe ;
    // les chaînes beIN de films / séries / dessins animés ne sont pas du sport
    let cat = /bein ?(movies|action|anime|series|drama|box ?office)/i.test(name)
      ? (/anime/i.test(name) ? 'Jeunesse' : 'Cinéma & séries')
      : (IPTV_CATS.find(([, re]) => re.test(name)) || IPTV_CATS.find(([, re]) => re.test(hay)) || ['Autres'])[0];
    const q = iptvQuality(name);
    const label = q.label ? `${q.base} · ${q.label}` : q.base;
    const key = `${cat}|${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...ch, name: label, base: q.base, q: q.score, group: cat, logo: iptvLogo(q.base) || ch.logo });
  }
  const order = [...IPTV_CATS.map((c) => c[0]), 'Autres'];
  const coll = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
  // Généralistes dans l'ordre de la télécommande (TNT)
  const TNT = ['tf1', 'france ?2', 'france ?3', 'france ?5', 'm6', 'arte', 'c8', 'w9', 'tmc', 'tfx', 'nrj ?12', 'lcp', 'france ?4', 'cstar', 't18', 'novo19', "l'?[ée]quipe", '6ter', 'rmc story', 'ch[ée]rie ?25'].map((x) => new RegExp(`^${x}\\b`, 'i'));
  // Sport dans l'ordre des abonnements français : beIN, Canal+, RMC, Eurosport, L'Équipe, DAZN, Ligue 1+…, puis le reste
  const SPORT = ['bein sports? ?\\d', 'bein sports? max', 'bein', 'canal ?\\+ ?(sport|foot)', 'canal ?\\+', 'rmc ?sport', 'eurosport', "l'?[ée]quipe", 'dazn', 'ligue ?1', 'infosport', 'multisports', 'golf', 'automoto', 'equidia'].map((x) => new RegExp(`^${x}`, 'i'));
  const rank = (c) =>
    c.group === 'Généralistes' ? ((i) => (i < 0 ? 99 : i))(TNT.findIndex((re) => re.test(c.base)))
    : c.group === 'Sport' ? ((i) => (i < 0 ? 99 : i))(SPORT.findIndex((re) => re.test(c.base)))
    : 0;
  // Même chaîne : la meilleure qualité d'abord (TF1 · 4K, TF1 · FHD, TF1 · HD…)
  const sorted = out.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || rank(a) - rank(b) || coll.compare(a.base, b.base) || b.q - a.q);
  // Catégorie « 4K » juste après les généralistes : toutes les chaînes en 4K, réunies
  const uhd = sorted.filter((c) => c.q >= 4).map((c) => ({ ...c, group: '4K' }));
  const cut = sorted.findIndex((c) => c.group !== 'Généralistes');
  return cut < 0 ? [...sorted, ...uhd] : [...sorted.slice(0, cut), ...uhd, ...sorted.slice(cut)];
}
const iptvGz = new Map(); // liste prête (gzip) par adresse, recalculée quand la liste change
// ——— Chaînes qui ne marchent pas : vérifiées chaque nuit (4 h 30), une à la fois, uniquement quand personne ne regarde ———
// Une chaîne est « morte » si le fournisseur répond une erreur ou n'envoie aucune image en 8 s ; elle est cachée
// des listes jusqu'à la vérification suivante. Admin : POST /api/iptv/probe pour lancer la vérification tout de suite.
const IPTV_DEAD_FILE = path.join(DATA_DIR, 'iptv-dead.json');
const iptvDead = new Map(Object.entries(readJson(IPTV_DEAD_FILE, {})));
let iptvProbe = { running: false, done: 0, total: 0, dead: 0, at: 0 };
function iptvProbeOne(ch) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      resolve(ok);
    };
    const t = setTimeout(() => finish(false), 8000);
    iptvGet(ch.url)
      .then((r) => {
        if (r.statusCode >= 400) {
          r.resume();
          return finish(false);
        }
        let got = 0;
        r.on('data', (d) => {
          got += d.length;
          // 188 octets = un paquet MPEG-TS : quelques dizaines de Ko = la chaîne envoie bien de l'image
          if (got > 64 * 1024) {
            r.destroy();
            finish(true);
          }
        });
        r.on('end', () => finish(got > 8 * 1024));
        r.on('error', () => finish(got > 8 * 1024));
        setTimeout(() => r.destroy(), 8500);
      })
      .catch(() => finish(false));
  });
}
async function iptvProbeAll() {
  if (iptvProbe.running) return iptvProbe;
  const c = iptvCfg();
  if (!c) return iptvProbe;
  const list = await iptvLoad(false);
  // Toutes les chaînes françaises (y compris celles déjà marquées mortes, pour les rendre si elles reviennent)
  const keep = iptvDead;
  const saved = new Map(keep);
  keep.clear();
  const fr = iptvCurate(list.channels);
  for (const [id, v] of saved) keep.set(id, v);
  const ids = new Set(fr.map((x) => x.id));
  for (const id of saved.keys()) ids.add(id);
  const chans = [...ids].map((id) => list.byId.get(id)).filter(Boolean);
  iptvProbe = { running: true, done: 0, total: chans.length, dead: 0, at: Date.now() };
  const dead = new Map();
  for (const ch of chans) {
    // Quelqu'un regarde : on s'arrête (l'abonnement n'a qu'une connexion), la suite au prochain passage
    while (iptvStreams.size) {
      await new Promise((r) => setTimeout(r, 60e3));
      if (Date.now() - iptvProbe.at > 3 * 3600e3) break;
    }
    if (iptvStreams.size) break;
    const ok = await iptvProbeOne(ch);
    iptvProbe.done++;
    if (!ok) {
      dead.set(ch.id, { name: ch.name, at: Date.now() });
      iptvProbe.dead++;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  // Garde-fou : si presque tout est « mort », c'est le fournisseur ou le VPN qui est en panne, pas les chaînes
  if (iptvProbe.done && dead.size < iptvProbe.done * 0.6) {
    iptvDead.clear();
    for (const [id, v] of dead) iptvDead.set(id, v);
    writeJson(IPTV_DEAD_FILE, Object.fromEntries(iptvDead));
    if (iptvList) iptvList.fr = null;
    iptvGz.clear();
    console.log(`Live TV : vérification des chaînes — ${iptvProbe.done} testées, ${dead.size} ne marchent pas (cachées)`);
  } else {
    console.log(`Live TV : vérification annulée — ${dead.size}/${iptvProbe.done} chaînes sans image, sûrement une panne du fournisseur ou du VPN`);
  }
  iptvProbe.running = false;
  iptvProbe.doneAt = Date.now();
  return iptvProbe;
}
// Chaque nuit à 4 h 30 (heure de Paris)
setInterval(() => {
  const [h, m] = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date()).split(':').map(Number);
  if (h === 4 && m >= 30 && m < 40 && Date.now() - iptvProbe.at > 20 * 3600e3) iptvProbeAll().catch((e) => console.log('Vérification des chaînes :', e.message));
}, 5 * 60e3);


// ——— Matchs du jour : le guide des programmes (EPG) du fournisseur, sur les chaînes de sport et les grandes chaînes ———
// Chaque match est associé aux chaînes qui le diffusent (une connexion seulement par chaîne, comme le reste).
const MATCH_SPORT = [
  ['Autres sports', /patinage|\bski\b|biathlon|judo|natation|athl[ée]tisme|escrime|gymnastique|curling|voile|[ée]quitation|halt[ée]ro/i],
  ['Football', /foot|ligue ?1|ligue ?2|premier league|liga\b|serie a|bundesliga|champions|europa|conference league|coupe de france|\bcan\b|mondial|euro ?20|\bfc\b|\bpsg\b|\bom\b|\bol\b/i],
  ['Rugby', /rugby|top ?14|pro ?d2|six nations|6 nations|champions cup/i],
  ['Basket', /basket|\bnba\b|euroleague|betclic [ée]lite/i],
  ['Tennis', /tennis|atp|wta|roland|open d'australie|wimbledon|us open|masters 1000/i],
  ['Sport auto', /formule ?1|\bf1\b|grand prix|gp de|motogp|rallye|wec|nascar|indycar/i],
  ['Combat', /\bufc\b|\bmma\b|boxe|\bpfl\b|kickboxing/i],
  ['Hand', /handball|starligue/i],
  ['Hockey', /hockey|\bnhl\b/i],
  ['Football US', /\bnfl\b|super bowl|football am[ée]ricain/i],
  ['Cyclisme', /cyclisme|tour de france|giro|vuelta/i],
];
const MATCH_VS = /\S\s+(\/|vs\.?|v\.?|contre|@|–|-)\s+\S/i;
const MATCH_NOT = /r[ée]sum[ée]|magazine|avant[- ]match|after|plateau|journal|talk|replay|rediff|meilleurs moments|best of|highlights|d[ée]brief|le mag|l'[ée]quipe du soir|late football|canal football club|club\b|quotidien|documentaire|t[ée]l[ée]achat|programmes? de la nuit|fin des programmes/i;
let iptvMatchCache = { at: 0, list: [], loading: null };
let iptvMatchInfo = null;
const b64 = (x) => {
  try {
    const t = Buffer.from(String(x || ''), 'base64').toString('utf8');
    return /\uFFFD/.test(t) ? String(x || '') : t;
  } catch {
    return String(x || '');
  }
};
let iptvEpgRaw = new Map(); // chaîne → programme du jour (texte simplifié)
async function iptvEpgMatches() {
  const raw = new Map();
  const c = iptvCfg();
  const x = c && iptvXtreamFrom(c.url);
  if (!x) return [];
  const list = await iptvLoad(false);
  if (!list.fr) list.fr = iptvCurate(list.channels);
  // Une version par chaîne (la meilleure qualité, déjà en premier) : Sport, puis les grandes chaînes qui diffusent du sport
  const big = /^(tf1|france ?[23]|m6|w9|tmc|tfx|l'?[ée]quipe|canal ?\+|c8|cstar|6ter|rmc story)/i;
  const pick = new Map();
  for (const ch of list.fr) {
    if (ch.group === '4K') continue;
    if (ch.group !== 'Sport' && !(ch.group === 'Généralistes' && big.test(ch.base)) && !(/^canal ?\+/i.test(ch.base))) continue;
    const sid = (String(ch.url).match(/\/live\/[^/]+\/[^/]+\/(\d+)/) || [])[1];
    if (!sid || pick.has(ch.base.toLowerCase())) continue;
    pick.set(ch.base.toLowerCase(), { ch, sid });
  }
  const chans = [...pick.values()].slice(0, 160);
  const api = `${x.server}/player_api.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`;
  const now = Date.now() / 1000;
  // Aujourd'hui (heure de Paris) jusqu'à demain 6 h
  const parisDay = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const off = (() => {
    const d = new Date();
    const p = new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
    return Math.round((p - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }))) / 60000);
  })();
  const dayStart = Date.parse(`${parisDay}T00:00:00Z`) / 1000 - off * 60;
  const dayEnd = dayStart + 30 * 3600;
  const found = new Map();
  let i = 0;
  const worker = async () => {
    while (i < chans.length) {
      const { ch, sid } = chans[i++];
      let j;
      try {
        j = JSON.parse(await iptvText(`${api}&action=get_short_epg&stream_id=${sid}&limit=40`));
      } catch {
        continue;
      }
      for (const e of j?.epg_listings || []) {
        const start = Number(e.start_timestamp) || Date.parse(String(e.start).replace(' ', 'T') + 'Z') / 1000;
        const end = Number(e.stop_timestamp) || Date.parse(String(e.end).replace(' ', 'T') + 'Z') / 1000;
        if (!start || !end || end < now || start > dayEnd || end < dayStart) continue;
        const title = b64(e.title).replace(/\s+/g, ' ').trim();
        const desc = b64(e.description).replace(/\s+/g, ' ').trim();
        // Tout le programme est gardé : il sert à trouver le bon numéro (DAZN 1 ou 2, beIN 1, 2 ou 3…) d'un match
        if (!raw.has(ch.id)) raw.set(ch.id, []);
        raw.get(ch.id).push({ start: start * 1000, end: end * 1000, text: teamNorm(`${title} ${desc.slice(0, 200)}`) });
        if (!title || MATCH_NOT.test(title)) continue;
        const sport = (MATCH_SPORT.find(([, re]) => re.test(title)) || MATCH_SPORT.find(([, re]) => re.test(desc.slice(0, 160))) || [null])[0];
        const vs = MATCH_VS.test(title.replace(/^[^:]*:\s*/, ''));
        // Un match : deux équipes face à face, ou une épreuve connue (Grand Prix, tournoi…) sur une chaîne de sport
        if (!vs && !(sport && /grand prix|gp |tennis|atp|wta|cyclisme|ufc|boxe|rallye|motogp|formule/i.test(title))) continue;
        if (!sport && ch.group !== 'Sport') continue;
        const key = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '')}|${Math.round(start / 900)}`;
        const m = found.get(key) || { id: crypto.createHash('sha1').update(key).digest('hex').slice(0, 10), title, sport: sport || 'Sport', start: start * 1000, end: end * 1000, desc: desc.slice(0, 240), channels: [] };
        if (!m.channels.some((k) => k.id === ch.id)) m.channels.push({ id: ch.id, name: ch.base, logo: ch.logo || null });
        found.set(key, m);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  iptvEpgRaw = raw;
  return [...found.values()].sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
}
// ——— Programme TV (onglet « Programme ») : le guide de l'IPTV par chaîne, avec une image TMDB pour les programmes ———
const guideCache = new Map(); // id de chaîne → { at, progs }
const guideImg = new Map(); // titre simplifié → { at, img }
async function guideImage(title) {
  // « Koh-Lanta, la tribu maudite - Episode 12 » → « Koh-Lanta, la tribu maudite »
  const q = title.replace(/\s*[-:|]\s*(saison|s\d|episode|ép|épisode|partie)\b.*$/i, '').replace(/\(.*?\)/g, '').trim();
  if (!q || q.length < 3 || /^(journal|le 13h|le 20h|jt|météo|meteo|info|programmes? de nuit|fin des programmes|tirage)/i.test(q)) return null;
  const k = q.toLowerCase();
  const c = guideImg.get(k);
  if (c && Date.now() - c.at < 7 * 86400e3) return c.img;
  let img = null;
  try {
    const r = await tmdbGet('/search/multi', { query: q, include_adult: 'false' });
    const hit = (r?.results || []).find((x) => (x.media_type === 'tv' || x.media_type === 'movie') && x.backdrop_path);
    if (hit) img = `https://image.tmdb.org/t/p/w780${hit.backdrop_path}`;
  } catch {}
  guideImg.set(k, { at: Date.now(), img });
  return img;
}
// ——— Guide TV xmltvfr.fr (gratuit, mis à jour chaque jour) : programmes, résumés et images des chaînes françaises ———
// Lu en flux (fichier compressé), gardé en mémoire de 2 h avant à 36 h après ; sert dès que le fournisseur IPTV n'a rien.
const XMLTV_URLS = ['https://xmltvfr.fr/xmltv/xmltv_fr.xml.gz', 'https://xmltvfr.fr/xmltv/xmltv_tnt.xml.gz', 'https://xmltvfr.fr/xmltv/xmltv_tnt.xml'];
let xmltv = { at: 0, byName: new Map(), count: 0, loading: null };
const xmltvKey = (n) =>
  String(n || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/\b(hd|fhd|uhd|4k|sd)\b/g, '')
    .replace(/[^a-z0-9+]/g, '');
const xmlUnesc = (t) =>
  String(t || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
// « 20261211064000 +0100 » → millisecondes
function xmltvTime(t) {
  const m = String(t || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/);
  if (!m) return 0;
  const tz = m[7] || '+0000';
  const off = (tz[0] === '-' ? -1 : 1) * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - off * 60e3;
}
function xmltvFetch(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Lumio', 'Accept-Encoding': 'identity' }, timeout: 60e3 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(xmltvFetch(new URL(res.headers.location, url).toString()));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      resolve(url.endsWith('.gz') ? res.pipe(zlib.createGunzip()) : res);
    });
    req.on('timeout', () => req.destroy(new Error('délai dépassé')));
    req.on('error', reject);
  });
}
async function xmltvLoadFrom(url) {
  const stream = await xmltvFetch(url);
  const names = new Map(); // id de chaîne → noms
  const progs = new Map(); // id de chaîne → programmes
  const now = Date.now();
  const from = now - 2 * 3600e3;
  const to = now + 36 * 3600e3;
  let buf = '';
  let count = 0;
  const take = () => {
    let i;
    while ((i = buf.search(/<\/(channel|programme)>/)) >= 0) {
      const endTag = buf.indexOf('>', i) + 1;
      const el = buf.slice(0, endTag);
      buf = buf.slice(endTag);
      if (el.lastIndexOf('<channel') > el.lastIndexOf('<programme')) {
        const c = el.slice(el.lastIndexOf('<channel'));
        const id = (c.match(/id="([^"]+)"/) || [])[1];
        if (!id) continue;
        const list = [...c.matchAll(/<display-name[^>]*>([\s\S]*?)<\/display-name>/g)].map((m) => xmlUnesc(m[1]));
        names.set(id, [...(names.get(id) || []), ...list, id.replace(/\.[a-z]{2,3}$/i, '')]);
      } else {
        const pr = el.slice(el.lastIndexOf('<programme'));
        const head = pr.slice(0, pr.indexOf('>'));
        const ch = (head.match(/channel="([^"]+)"/) || [])[1];
        const start = xmltvTime((head.match(/start="([^"]+)"/) || [])[1]);
        const end = xmltvTime((head.match(/stop="([^"]+)"/) || [])[1]);
        if (!ch || !start || !end || end < from || start > to) continue;
        const title = xmlUnesc((pr.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]);
        if (!title) continue;
        const sub = xmlUnesc((pr.match(/<sub-title[^>]*>([\s\S]*?)<\/sub-title>/) || [])[1]);
        const desc = xmlUnesc((pr.match(/<desc[^>]*>([\s\S]*?)<\/desc>/) || [])[1]);
        const img = (pr.match(/<icon[^>]*src="([^"]+)"/) || [])[1] || null;
        const cat = xmlUnesc((pr.match(/<category[^>]*>([\s\S]*?)<\/category>/) || [])[1]);
        if (!progs.has(ch)) progs.set(ch, []);
        progs.get(ch).push({ start, end, title, desc: (sub && !desc.startsWith(sub) ? `${sub}. ${desc}` : desc).slice(0, 280), img: img ? xmlUnesc(img) : null, cat: cat || null });
        count++;
      }
    }
    // Garde-fou : un élément qui ne se termine jamais
    if (buf.length > 4e6) buf = buf.slice(-1e6);
  };
  await new Promise((resolve, reject) => {
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      take();
    });
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  const byName = new Map();
  for (const [id, list] of progs) {
    list.sort((a, b) => a.start - b.start);
    for (const n of names.get(id) || [id]) {
      const k = xmltvKey(n);
      if (k && !byName.has(k)) byName.set(k, list);
    }
  }
  return { byName, count };
}
async function xmltvLoad(force = false) {
  if (!force && xmltv.count && Date.now() - xmltv.at < 12 * 3600e3) return xmltv;
  if (xmltv.loading) return xmltv.loading;
  xmltv.loading = (async () => {
    for (const url of XMLTV_URLS) {
      try {
        const t0 = Date.now();
        const r = await xmltvLoadFrom(url);
        if (!r.count) throw new Error('guide vide');
        xmltv = { at: Date.now(), byName: r.byName, count: r.count, loading: null };
        console.log(`Guide TV xmltvfr.fr : ${r.byName.size} noms de chaînes, ${r.count} programmes (${Math.round((Date.now() - t0) / 1000)} s, ${url.split('/').pop()})`);
        return xmltv;
      } catch (e) {
        console.log(`Guide TV xmltvfr.fr (${url.split('/').pop()}) : ${e.message}`);
      }
    }
    xmltv.loading = null;
    return xmltv;
  })();
  return xmltv.loading;
}
/** Programmes xmltvfr.fr d'une chaîne d'après son nom (« TF1 », « France 2 », « TF1 +1 » décalé d'une heure). */
function xmltvFor(name) {
  if (!xmltv.count) return null;
  const k = xmltvKey(name);
  let list = xmltv.byName.get(k);
  if (list) return list;
  const plus1 = k.match(/^(.+?)\+1$/);
  if (plus1 && (list = xmltv.byName.get(plus1[1]))) return list.map((p) => ({ ...p, start: p.start + 3600e3, end: p.end + 3600e3 }));
  return null;
}
setTimeout(() => xmltvLoad().catch(() => {}), 45e3);
setInterval(() => xmltvLoad(true).catch(() => {}), 12 * 3600e3);

async function iptvGuide(group) {
  const c = iptvCfg();
  const x = c && iptvXtreamFrom(c.url);
  if (!x) throw new HttpError(400, 'Le programme TV demande une source IPTV Xtream envoyée au serveur');
  const list = await iptvLoad(false);
  if (!list.fr) list.fr = iptvCurate(list.channels);
  const groups = [...new Set(list.fr.filter((ch) => ch.group !== '4K').map((ch) => ch.group))];
  // Une version par chaîne (la meilleure, déjà en premier), dans l'ordre de la liste (TNT pour les généralistes)
  const pick = new Map();
  // Clé sans accents ni signes (« W9 », « W9 ᴴᴰ », « W 9 » = la même chaîne) : une seule carte par chaîne
  for (const ch of list.fr) {
    const k = xmltvKey(iptvDesup(ch.base));
    // Pas les chaînes décalées (« TF1 +1 ») : même programme qu'une heure plus tôt, elles doublaient les cartes
    if (ch.group !== group || !k || pick.has(k) || /\+\s*1\b/.test(ch.base)) continue;
    const sid = (String(ch.url).match(/\/live\/[^/]+\/[^/]+\/(\d+)/) || [])[1];
    if (sid) pick.set(k, { ch, sid });
  }
  const chans = [...pick.values()].slice(0, 60);
  const api = `${x.server}/player_api.php?username=${encodeURIComponent(x.user)}&password=${encodeURIComponent(x.pass)}`;
  const now = Date.now();
  await Promise.race([xmltvLoad(), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
  let i = 0;
  const worker = async () => {
    while (i < chans.length) {
      const { ch, sid } = chans[i++];
      // Déjà dans le guide xmltvfr.fr : pas besoin de demander au fournisseur
      if (xmltvFor(ch.base)?.some((p) => p.end > now)) continue;
      const hit = guideCache.get(ch.id);
      if (hit && now - hit.at < 20 * 60e3 && hit.progs.some((p) => p.end > now)) continue;
      try {
        const j = JSON.parse(await iptvText(`${api}&action=get_short_epg&stream_id=${sid}&limit=16`));
        const progs = (j?.epg_listings || [])
          .map((e) => ({
            start: (Number(e.start_timestamp) || Date.parse(String(e.start).replace(' ', 'T') + 'Z') / 1000) * 1000,
            end: (Number(e.stop_timestamp) || Date.parse(String(e.end).replace(' ', 'T') + 'Z') / 1000) * 1000,
            title: b64(e.title).replace(/\s+/g, ' ').trim(),
            desc: b64(e.description).replace(/\s+/g, ' ').trim().slice(0, 280),
          }))
          .filter((p) => p.start && p.end && p.title && p.end > now - 60e3)
          .sort((a, b) => a.start - b.start);
        guideCache.set(ch.id, { at: now, progs });
      } catch {
        guideCache.set(ch.id, { at: now, progs: hit?.progs || [] });
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  // Ce soir : le premier programme qui commence entre 20 h 45 et 21 h 30 (heure de Paris)
  const paris = (t) => {
    const [h, m] = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(t)).split(':').map(Number);
    return h * 60 + m;
  };
  // Guide xmltvfr.fr d'abord (images, résumés, plus de chaînes) ; sinon celui du fournisseur IPTV
  const out = chans.map(({ ch }) => {
    const fromXml = (xmltvFor(ch.base) || []).filter((p) => p.end > now);
    const progs = fromXml.length ? fromXml.map((p) => ({ ...p })) : (guideCache.get(ch.id)?.progs || []).filter((p) => p.end > now);
    const prime = progs.find((p) => p.start > now - 3600e3 && paris(p.start) >= 20 * 60 + 45 && paris(p.start) <= 21 * 60 + 30 && p.end - p.start >= 40 * 60e3) || null;
    return { id: ch.id, name: ch.base, logo: ch.logo || null, progs: progs.slice(0, 8), prime };
  });
  // Images (programme en cours et soirée) : TMDB, 4 à la fois, gardées 7 jours
  const want = [];
  for (const c of out) for (const p of [c.progs[0], c.progs[1], c.prime]) if (p && !want.includes(p)) want.push(p);
  let k = 0;
  const imgWorker = async () => {
    while (k < want.length) {
      const p = want[k++];
      if (!p.img) p.img = await guideImage(p.title);
    }
  };
  await Promise.race([Promise.all(Array.from({ length: 4 }, imgWorker)), new Promise((r) => setTimeout(r, 8000))]);
  return { groups, channels: out };
}
// Programme TV d'un abonnement perso : sa liste triée (même tri que le serveur) + le guide xmltvfr.fr et les images TMDB.
// Le fournisseur n'est pas sollicité pour le guide (une seule connexion, et il bloque vite).
const personalSource = (user) => (user?.id ? (liveSources[user.id] || []).find((x) => x.kind !== 'stremio' && iptvXtreamFrom(x.url)) : null);
async function personalGuide(user, group, reqB) {
  const src = personalSource(user);
  const lines = await personalM3u(user.id, iptvXtreamFrom(src.url), src.vpn ? userVpnProxy(user.id) : null);
  const chans = [];
  for (let i = 1; i < lines.length - 1; i += 2) {
    const inf = lines[i];
    chans.push({
      name: inf.slice(inf.lastIndexOf(',') + 1),
      group: (inf.match(/group-title="([^"]*)"/) || [])[1] || 'Autres',
      logo: (inf.match(/tvg-logo="([^"]*)"/) || [])[1] || null,
      // Flux du membre : par le VPN du serveur si sa source passe par lui, sinon direct chez son fournisseur
      url: src.vpn ? vpnLink(reqB, user.id, lines[i + 1]) : lines[i + 1],
    });
  }
  const groups = [...new Set(chans.filter((c) => c.group !== '4K').map((c) => c.group))];
  const now = Date.now();
  await Promise.race([xmltvLoad(), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
  const paris = (t) => {
    const [h, m] = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(t)).split(':').map(Number);
    return h * 60 + m;
  };
  const pick = new Map();
  for (const c of chans) {
    const base = c.name.split(' · ')[0].trim();
    const k = xmltvKey(iptvDesup(base));
    if (c.group !== group || !k || pick.has(k) || /\+\s*1\b/.test(base)) continue;
    pick.set(k, { ...c, base });
  }
  const out = [...pick.values()].slice(0, 60).map((c) => {
    const progs = (xmltvFor(c.base) || []).filter((x) => x.end > now).map((x) => ({ ...x }));
    const prime = progs.find((x) => x.start > now - 3600e3 && paris(x.start) >= 20 * 60 + 45 && paris(x.start) <= 21 * 60 + 30 && x.end - x.start >= 40 * 60e3) || null;
    return { id: c.base, name: c.base, logo: c.logo, url: c.url, progs: progs.slice(0, 8), prime };
  });
  const want = [];
  for (const c of out) for (const x of [c.progs[0], c.progs[1], c.prime]) if (x && !x.img && !want.includes(x)) want.push(x);
  let k = 0;
  const imgWorker = async () => {
    while (k < want.length) {
      const x = want[k++];
      x.img = await guideImage(x.title);
    }
  };
  await Promise.race([Promise.all(Array.from({ length: 4 }, imgWorker)), new Promise((r) => setTimeout(r, 8000))]);
  return { groups, channels: out, personal: true };
}
// ——— Football : tous les matchs du jour (ESPN, gratuit et sans clé) + la chaîne française qui les diffuse (livefoot.fr) ———
const FOOT_LEAGUES = [
  ['fra.1', 'Ligue 1'], ['fra.2', 'Ligue 2'], ['fra.coupe_de_france', 'Coupe de France'],
  ['uefa.champions', 'Ligue des champions'], ['uefa.europa', 'Ligue Europa'], ['uefa.europa.conf', 'Ligue Conférence'],
  ['eng.1', 'Premier League'], ['eng.2', 'Championship'], ['eng.fa', 'FA Cup'], ['eng.league_cup', 'Coupe de la Ligue anglaise'],
  ['esp.1', 'Liga'], ['esp.copa_del_rey', 'Coupe du Roi'], ['ita.1', 'Serie A'], ['ita.coppa_italia', 'Coupe d’Italie'],
  ['ger.1', 'Bundesliga'], ['ger.dfb_pokal', 'Coupe d’Allemagne'], ['por.1', 'Liga Portugal'], ['ned.1', 'Eredivisie'],
  ['bel.1', 'Pro League (Belgique)'], ['sco.1', 'Écosse'], ['tur.1', 'Süper Lig'], ['sau.1', 'Saudi Pro League'],
  ['usa.1', 'MLS'], ['fifa.world', 'Coupe du monde'], ['uefa.nations', 'Ligue des nations'], ['fifa.friendly', 'Matchs amicaux'],
  ['fifa.worldq.uefa', 'Qualifs Coupe du monde'], ['uefa.euroq', 'Qualifs Euro'], ['caf.nations', 'CAN'],
];
const OTHER_LEAGUES = [
  ['rugby/270559', 'Top 14', 'Rugby'], ['rugby/267979', 'Premiership', 'Rugby'], ['rugby/270557', 'URC', 'Rugby'],
  ['rugby/271937', 'Champions Cup', 'Rugby'], ['rugby/180659', 'Six Nations', 'Rugby'], ['rugby/17567', 'Championnat des Nations', 'Rugby'], ['rugby/289234', 'Tests internationaux', 'Rugby'],
  ['basketball/nba', 'NBA', 'Basket'],
  ['hockey/nhl', 'NHL', 'Hockey'],
  ['football/nfl', 'NFL', 'Football US'],
  ['baseball/mlb', 'MLB', 'Baseball'],
];
// Sports sans « domicile / extérieur » : tournois de tennis (un match par ligne), Grands Prix (une séance par ligne), galas, golf
const EVENT_LEAGUES = [
  ['tennis/atp', 'ATP', 'Tennis'], ['tennis/wta', 'WTA', 'Tennis'],
  ['racing/f1', 'Formule 1', 'Sport auto'], ['mma/ufc', 'UFC', 'Combat'], ['golf/pga', 'PGA Tour', 'Golf'],
];
// Annuaire des équipes (pour choisir ses équipes favorites) : championnats et sélections nationales
const TEAM_LEAGUES = [
  ...['fra.1', 'fra.2', 'eng.1', 'eng.2', 'esp.1', 'ita.1', 'ger.1', 'por.1', 'ned.1', 'bel.1', 'sco.1', 'tur.1', 'sau.1', 'usa.1', 'fifa.world'].map((id) => [`soccer/${id}`, FOOT_LEAGUES.find(([x]) => x === id)?.[1] || id, 'Football']),
  ...OTHER_LEAGUES,
];
const SESSION_FR = { FP1: 'Essais 1', FP2: 'Essais 2', FP3: 'Essais 3', Qual: 'Qualifications', SS: 'Qualifs sprint', SQ: 'Qualifs sprint', Sprint: 'Sprint', Race: 'Course' };
/** ESPN → lignes « match » pour les sports à épreuves (tennis, F1, UFC, golf). */
function espnEventRows(e, path, comp, sport, dayStart, dayEnd) {
  const out = [];
  const key = path.split('/')[0];
  const stOf = (x) => x?.status?.type || {};
  if (key === 'tennis') {
    const comps = [...(e.competitions || []), ...(e.groupings || []).flatMap((g) => g.competitions || [])];
    for (const c of comps) {
      const start = Date.parse(c.date || c.startDate || '');
      const st = stOf(c);
      if (!start || start < dayStart || start > dayEnd || st.state === 'post' || st.completed) continue;
      const [a, b] = c.competitors || [];
      const nm = (x) => x?.athlete?.displayName || x?.athlete?.shortName || x?.team?.displayName || null;
      if (!nm(a) || !nm(b)) continue;
      const live = st.state === 'in';
      const sets = (x) => (x?.linescores || []).map((l) => l.value ?? l.displayValue).join(' ');
      out.push({
        id: `e${c.id || `${e.id}${start}`}`, sport, comp: `${comp} · ${e.shortName || e.name || ''}`.replace(/ · $/, ''),
        home: nm(a), away: nm(b), homeId: a?.athlete?.id ? `tennis:${a.athlete.id}` : null, awayId: b?.athlete?.id ? `tennis:${b.athlete.id}` : null,
        homeLogo: a?.athlete?.flag?.href || null, awayLogo: b?.athlete?.flag?.href || null,
        score: live ? `${sets(a)} / ${sets(b)}`.trim() : null, clock: live ? st.shortDetail || null : null,
        start, end: start + 3 * 3600e3, live, tv: [], channels: [],
      });
    }
    return out.slice(0, 60);
  }
  if (key === 'racing') {
    for (const c of e.competitions || []) {
      const start = Date.parse(c.date || c.startDate || '');
      const st = stOf(c);
      if (!start || start < dayStart || start > dayEnd || st.state === 'post' || st.completed) continue;
      const ab = c.type?.abbreviation || c.type?.text || '';
      out.push({
        id: `e${c.id || `${e.id}${ab}`}`, sport, comp, title: `${e.shortName || e.name} · ${SESSION_FR[ab] || ab || 'Séance'}`,
        start, end: start + (ab === 'Race' ? 2.5 : 1.5) * 3600e3, live: st.state === 'in', clock: st.state === 'in' ? st.shortDetail || null : null, tv: [], channels: [],
      });
    }
    return out;
  }
  // UFC, golf : une ligne pour l'épreuve (le golf dure plusieurs jours : gardé tant qu'il est en cours)
  const start = Date.parse(e.date || '');
  const st = stOf(e);
  if (!start || st.state === 'post' || st.completed) return out;
  if (!(st.state === 'in' || (start >= dayStart && start <= dayEnd))) return out;
  out.push({ id: `e${e.id}`, sport, comp, title: e.name || e.shortName || comp, start, end: start + (key === 'golf' ? 6 : 5) * 3600e3, live: st.state === 'in', clock: null, tv: [], channels: [] });
  return out;
}
// Sélections nationales : ESPN garde souvent le nom anglais (rugby…), le guide TV et les Français disent « Afrique du Sud »
const NATIONS_FR = {
  'South Africa': 'Afrique du Sud', 'New Zealand': 'Nouvelle-Zélande', England: 'Angleterre', Ireland: 'Irlande', Scotland: 'Écosse',
  Wales: 'Pays de Galles', Italy: 'Italie', Argentina: 'Argentine', Australia: 'Australie', Fiji: 'Fidji', Japan: 'Japon',
  Georgia: 'Géorgie', Spain: 'Espagne', Germany: 'Allemagne', Portugal: 'Portugal', Samoa: 'Samoa', Tonga: 'Tonga',
  Uruguay: 'Uruguay', Chile: 'Chili', Romania: 'Roumanie', Canada: 'Canada', 'United States': 'États-Unis', USA: 'États-Unis',
  Belgium: 'Belgique', Netherlands: 'Pays-Bas', Switzerland: 'Suisse', Croatia: 'Croatie', Denmark: 'Danemark', Sweden: 'Suède',
  Norway: 'Norvège', Poland: 'Pologne', Austria: 'Autriche', Greece: 'Grèce', Turkey: 'Turquie', Türkiye: 'Turquie',
  Morocco: 'Maroc', Algeria: 'Algérie', Tunisia: 'Tunisie', Senegal: 'Sénégal', Egypt: 'Égypte', Brazil: 'Brésil',
  Mexico: 'Mexique', Colombia: 'Colombie', Ukraine: 'Ukraine', Hungary: 'Hongrie', 'Czechia': 'Tchéquie', 'Czech Republic': 'Tchéquie',
  Serbia: 'Serbie', Iceland: 'Islande', 'Northern Ireland': 'Irlande du Nord', 'Ivory Coast': 'Côte d’Ivoire', Cameroon: 'Cameroun', Nigeria: 'Nigéria',
};
const frName = (n) => (n && NATIONS_FR[n]) || n;
// Surnoms des sélections dans les programmes TV (texte simplifié par teamNorm)
const TEAM_NICK = {
  france: ['bleus', 'bleues', 'xv france', 'tricolores'], 'afrique sud': ['springboks', 'boks'], 'nouvelle zelande': ['all blacks'],
  angleterre: ['xv rose'], argentine: ['pumas'], australie: ['wallabies'], irlande: ['irlandais'], ecosse: ['ecossais'],
  'pays galles': ['gallois'], italie: ['italiens', 'squadra azzurra'], japon: ['brave blossoms'], fidji: ['fidjiens'],
};
const teamNorm = (t) =>
  String(t || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|afc|cf|ac|as|sc|ss|ssc|us|rc|sm|ogc|losc|stade|olympique|club|de|du|la|le|calcio|athletic|sporting|real|united|city|town|hotspur|1\.|vfb|vfl|tsg|bsc|sv|fsv|rb|ud|cd|sd|ca|fk|sk)\b/g, ' ')
    .replace(/paris saint[- ]germain|paris sg/g, 'psg')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const teamSame = (a, b) => {
  const x = teamNorm(a);
  const y = teamNorm(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const tx = x.split(' ').filter((w) => w.length > 2);
  return tx.some((w) => y.split(' ').includes(w));
};
const chanNorm = (n) =>
  String(n || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bchaine\b/g, '')
    .replace(/\+/g, 'plus')
    .replace(/sports?/g, 'sport')
    .replace(/[^a-z0-9]+/g, '')
    // beIN Sports 4 à 10 = beIN Sports MAX 4 à 10 (livefoot écrit « beIN Sports 7 », l'IPTV « BEIN SPORTS MAX 7 »)
    .replace(/^beinsport(?:max)?([4-9]|10)(?=$|[a-z])/, 'beinsportmax$1');
async function webText(url, ms = 12000) {
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'fr-FR,fr;q=0.9',
    },
    signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`${new URL(url).hostname} répond ${r.status}`);
  return r.text();
}
/** livefoot.fr : matchs de foot diffusés en France aujourd'hui, avec la chaîne (titre « Chaine beIN Sports 4 » du logo). */
async function liveFootTv(parisDay) {
  const html = await webText('https://www.livefoot.fr/programme-tv-football');
  const [y, mo, d] = parisDay.split('-').map(Number);
  const MOIS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
  // Les cellules d'une ligne sont sur plusieurs lignes du code : on remet tout à plat avant de couper par ligne de tableau
  const txt = html
    .replace(/\s+/g, ' ')
    .replace(/<img[^>]*?(?:title|alt)=["']Cha[iî]ne ([^"']+)["'][^>]*>/gi, ' [[TV:$1]] ')
    .replace(/<\/(tr|p|div|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&rsquo;/g, "'")
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const out = [];
  let today = false;
  for (const line of txt.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    const dm = line.match(/\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\s+(\d{1,2})\s+([a-z]+)\s+(\d{4})/i);
    if (dm) {
      today = Number(dm[2]) === d && MOIS.indexOf(dm[3].toLowerCase()) + 1 === mo && Number(dm[4]) === y;
      continue;
    }
    if (!today) continue;
    const m = line.match(/(\d{1,2})[:h](\d{2})\s+(.+?)\s+[-–]\s+(.+?)\s*((?:\[\[TV:[^\]]+\]\]\s*)+)/);
    if (!m) continue;
    const tv = [...m[5].matchAll(/\[\[TV:([^\]]+)\]\]/g)].map((x) => x[1].trim());
    out.push({ hh: Number(m[1]), mm: Number(m[2]), home: m[3].trim(), away: m[4].trim(), tv });
  }
  return out;
}
// ——— matchendirect.fr : la ligne 📺 « Disney+, DAZN France » de chaque page de match (gardée pour la journée) ———
const BROADCASTERS = /\b(bein|canal ?\+|canal plus|dazn|disney ?\+|ligue ?1 ?\+|amazon|prime video|m6|w9|tf1|tmc|tfx|france ?[2345]|france\.tv|l'?[ée]quipe|rmc|eurosport|apple ?tv|free|sfr|max\b|polsat|sky|rtl|tva|rds|auvio|rtbf|blue|nba league pass|youtube|twitch)/i;
// Page du jour de chaque sport sur matchendirect.fr (le foot est sur l'accueil)
const MED_PAGES = { Football: '', Rugby: 'rugby/', Basket: 'basket/', Hand: 'handball/', Tennis: 'tennis/' };
let medCache = { day: '', lists: {}, tv: new Map() };
async function medLinks(sport) {
  if (medCache.lists[sport]) return medCache.lists[sport];
  const html = await webText(`https://www.matchendirect.fr/${MED_PAGES[sport]}`);
  const links = new Map();
  // /live-score/… (foot) et les variantes des autres sports (/live-score-rugby/…)
  // Foot : /live-score/psg-lyon.html ; autres sports : /rugby/afrique-du-sud-france_0043a56f-….html
  for (const m of html.matchAll(/href=["']((?:https?:\/\/www\.matchendirect\.fr)?\/(?:live-score[a-z-]*|rugby|basket|handball|tennis)\/[^"'#?\/]+\.html)["']/gi)) {
    const u = m[1].startsWith('http') ? m[1] : `https://www.matchendirect.fr${m[1]}`;
    if (/\/(rugby|basket|handball|tennis)\/[^/]*\.html$/.test(u) && !/_[0-9a-f-]{16,}\.html$/.test(u)) continue; // pages de compétition, pas de match
    links.set(u, u.split('/').pop().replace(/\.html$/, '').replace(/_[0-9a-z-]+$/i, ''));
  }
  medCache.lists[sport] = [...links].map(([url, slug]) => ({ url, slug: ` ${teamNorm(slug.replace(/-/g, ' '))} ` }));
  console.log(`Matchs du jour : matchendirect ${sport} ${medCache.lists[sport].length} liens (${html.length} o)`);
  return medCache.lists[sport];
}
async function matchEnDirectTv(parisDay, wanted) {
  if (medCache.day !== `${parisDay}b`) medCache = { day: `${parisDay}b`, lists: {}, tv: new Map() };
  const out = new Map();
  const todo = [];
  for (const w of wanted) {
    if (!(w.sport in MED_PAGES)) continue;
    const list = await medLinks(w.sport).catch((e) => (console.log('Matchs du jour : matchendirect', w.sport, e.message), (medCache.lists[w.sport] = [])));
    const h = teamNorm(w.home).split(' ').filter((x) => x.length > 2);
    const a = teamNorm(w.away).split(' ').filter((x) => x.length > 2);
    const hit = list.find((l) => h.some((x) => l.slug.includes(` ${x}`)) && a.some((x) => l.slug.includes(` ${x}`)));
    if (hit) todo.push([w, hit.url]);
  }
  let i = 0;
  const work = async () => {
    while (i < todo.length) {
      const [w, url] = todo[i++];
      if (!medCache.tv.has(url)) {
        let tv = [];
        try {
          const txt = (await webText(url))
            .replace(/<\/(tr|p|div|li|td|span)>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&#0?39;|&rsquo;/g, "'");
          // La ligne « 📺 DAZN France, Ligue 1+ » du tableau des détails du match
          const tvLine = (txt.match(/📺\s*([^\n]+)/) || [])[1];
          if (tvLine) tv = tvLine.split(/\s*,\s*/).map((x) => x.trim()).filter((x) => x && x.length < 40 && !/[:;{}<>]|\dpx\b/.test(x));
          // Sinon : une ligne qui ne contient que des diffuseurs séparés par des virgules
          if (!tv.length) for (const line of txt.split('\n').map((l) => l.replace(/\s+/g, ' ').trim())) {
            if (!line || line.length > 120 || /[:;{}<>=]|\dpx\b/.test(line)) continue; // pas de CSS (« max-height: 400px »)
            const parts = line.split(/\s*[,/]\s*/).filter(Boolean);
            if (parts.length && parts.every((p) => BROADCASTERS.test(p) && p.length < 40)) {
              tv = parts;
              break;
            }
          }
        } catch (e) {
          console.log('Matchs du jour : matchendirect', e.message);
        }
        medCache.tv.set(url, tv);
      }
      out.set(w, medCache.tv.get(url));
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  return out;
}
// ——— agendatv-rugby.com : « Afrique du Sud - France · 17h40 Programme TV tf1 » (section « Aujourd'hui », gardée 30 min) ———
let agendaRugbyCache = { at: 0, txt: '' };
async function agendaRugbyText() {
  if (agendaRugbyCache.txt && Date.now() - agendaRugbyCache.at < 30 * 60e3) return agendaRugbyCache.txt;
  const html = await webText('https://www.agendatv-rugby.com/');
  let txt = html
    .replace(/<img[^>]*\balt=["']([^"']*)["'][^>]*>/gi, ' $1 ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&rsquo;/g, "'")
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
  const a = txt.search(/aujourd'?hui/);
  if (a >= 0) txt = txt.slice(a);
  const d = txt.search(/\bdemain\b/);
  if (d > 0) txt = txt.slice(0, d);
  agendaRugbyCache = { at: Date.now(), txt };
  return txt;
}
/** Diffuseurs d'un match de rugby du jour : l'heure du match, les deux équipes autour, et les « Programme TV x » les plus proches. */
function agendaRugbyTv(txt, m) {
  const d = new Date(m.start);
  const [hh, mm] = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(d).split(':');
  const words = (n) => teamNorm(n).split(' ').filter((w) => w.length > 2);
  const hw = words(m.home);
  const aw = words(m.away);
  if (!hw.length || !aw.length) return [];
  const re = new RegExp(`\\b0?${Number(hh)}h${mm}\\b`, 'g');
  for (const t of txt.matchAll(re)) {
    const around = txt.slice(Math.max(0, t.index - 250), t.index + 250);
    if (!hw.some((w) => around.includes(w)) || !aw.some((w) => around.includes(w))) continue;
    const near = txt.slice(t.index, t.index + 120).split(/\b\d{1,2}h\d{2}\b/).slice(0, 2).join(' ');
    const tv = [...near.matchAll(/programme tv ([a-z0-9+.'-]+)/g)].map((x) => x[1].replace(/\+/g, '+ ').trim());
    if (tv.length) return [...new Set(tv)];
  }
  return [];
}
async function espnDay(path, dates) {
  try {
    const j = JSON.parse(await webText(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${dates}&lang=fr&region=fr&limit=500`));
    return j.events || [];
  } catch {
    return [];
  }
}
let iptvEpgCache = { at: 0, list: [] };
async function iptvMatchesLoad() {
  // Guide des programmes : 1 h de cache (beaucoup de requêtes au fournisseur) ; scores et horaires : 5 min
  if (Date.now() - iptvEpgCache.at > 60 * 60e3) iptvEpgCache = { at: Date.now(), list: await iptvEpgMatches().catch(() => []) };
  const epg = iptvEpgCache.list.map((g) => ({ ...g, channels: [...g.channels] }));
  const list = await iptvLoad(false).catch(() => null);
  const fr = list ? list.fr || (list.fr = iptvCurate(list.channels)) : [];
  const now = Date.now();
  const parisDay = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const off = (() => {
    const d = new Date();
    return Math.round((new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Paris' })) - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }))) / 60000);
  })();
  const dayStart = Date.parse(`${parisDay}T00:00:00Z`) - off * 60e3;
  const dayEnd = dayStart + 30 * 3600e3;
  const ymd = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
  const dates = [...new Set([ymd(dayStart), ymd(dayStart + 24 * 3600e3)])];
  // Chaîne de l'IPTV pour un nom de chaîne (« beIN Sports 4 », « Canal+ Foot », « Ligue 1+ ») : la meilleure version
  // Nom générique (« beIN Sports », « DAZN », « Canal+ ») : toutes ses chaînes (beIN Sports 1, 2, 3…)
  const chansFor = (name) => {
    const n = chanNorm(String(name).replace(/\bfrance\b/i, ''));
    if (!n) return [];
    const exact = fr.filter((x) => x.group !== '4K' && chanNorm(x.base) === n);
    const pool = exact.length ? exact : fr.filter((x) => x.group !== '4K' && chanNorm(x.base).startsWith(n));
    const seen = new Set();
    return pool
      .filter((c) => !seen.has(c.base.toLowerCase()) && seen.add(c.base.toLowerCase()))
      .slice(0, 4)
      .map((c) => ({ id: c.id, name: c.base, logo: c.logo || null }));
  };
  const chanFor = (name) => {
    const n = chanNorm(name);
    if (!n) return null;
    const c = fr.find((x) => x.group !== '4K' && chanNorm(x.base) === n) || fr.find((x) => x.group !== '4K' && chanNorm(x.base).startsWith(n));
    return c ? { id: c.id, name: c.base, logo: c.logo || null } : null;
  };
  const matches = [];
  const add = (m) => {
    const same = matches.find((x) => x.home && m.home && Math.abs(x.start - m.start) < 3 * 3600e3 && teamSame(x.home, m.home) && teamSame(x.away, m.away));
    if (same) {
      for (const c of m.channels) if (!same.channels.some((k) => k.id === c.id)) same.channels.push(c);
      for (const t of m.tv || []) if (!same.tv.includes(t)) same.tv.push(t);
      if (!same.comp && m.comp) same.comp = m.comp;
      return same;
    }
    matches.push(m);
    return m;
  };
  // 1. Football, rugby, NBA / NHL / NFL / MLB (ESPN) ; tennis, F1, UFC, golf à part (épreuves)
  const leagues = [...FOOT_LEAGUES.map(([id, name]) => [`soccer/${id}`, name, 'Football']), ...OTHER_LEAGUES, ...EVENT_LEAGUES];
  const eventPaths = new Set(EVENT_LEAGUES.map(([p]) => p));
  let li = 0;
  const work = async () => {
    while (li < leagues.length) {
      const [path, comp, sport] = leagues[li++];
      for (const dt of dates) {
        for (const e of await espnDay(path, dt)) {
          if (eventPaths.has(path)) {
            for (const r of espnEventRows(e, path, comp, sport, dayStart, dayEnd)) if (!matches.some((x) => x.id === r.id)) matches.push(r);
            continue;
          }
          const start = Date.parse(e.date);
          if (!start || start < dayStart || start > dayEnd) continue;
          const st = e.status?.type || {};
          // Terminé : gardé avec le score final (« Mes équipes » montre aussi les résultats du jour)
          const done = st.state === 'post' || !!st.completed;
          if (done && /report|annul|postpon|cancel/i.test(st.description || st.detail || '')) continue;
          const cps = e.competitions?.[0]?.competitors || [];
          const home = cps.find((c) => c.homeAway === 'home') || cps[0];
          const away = cps.find((c) => c.homeAway === 'away') || cps[1];
          if (!home || !away) continue;
          const live = st.state === 'in';
          add({
            id: `e${e.id}`,
            sport,
            comp,
            home: frName(home.team?.shortDisplayName || home.team?.displayName),
            away: frName(away.team?.shortDisplayName || away.team?.displayName),
            // Identifiant d'équipe (équipes favorites) : « soccer:160 » = PSG dans toutes les compétitions
            homeId: home.team?.id ? `${path.split('/')[0]}:${home.team.id}` : null,
            awayId: away.team?.id ? `${path.split('/')[0]}:${away.team.id}` : null,
            homeLogo: home.team?.logo || null,
            awayLogo: away.team?.logo || null,
            score: live || done ? `${home.score ?? 0} - ${away.score ?? 0}` : null,
            clock: live ? st.shortDetail || null : null,
            done,
            start,
            end: start + (sport === 'Football' || sport === 'Rugby' ? 2 : 3) * 3600e3,
            live,
            tv: [],
            channels: [],
          });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  const info = { espn: matches.length, livefoot: 0, epg: epg.length };
  // 2. Chaînes françaises du foot (livefoot.fr) ; un match absent d'ESPN y est ajouté
  const lf = await liveFootTv(parisDay).catch((e) => (console.log('Matchs du jour : livefoot', e.message), (info.livefoot = e.message), []));
  if (!info.livefoot) info.livefoot = lf.length;
  console.log(`Matchs du jour : ESPN ${info.espn} matchs, livefoot ${info.livefoot}`);
  for (const r of lf) {
    const start = dayStart + (r.hh * 60 + r.mm) * 60e3;
    if (start + 2 * 3600e3 < now) continue;
    const channels = r.tv.map(chanFor).filter(Boolean);
    add({ id: `l${crypto.createHash('sha1').update(r.home + r.away).digest('hex').slice(0, 8)}`, sport: 'Football', comp: null, home: r.home, away: r.away, start, end: start + 2 * 3600e3, live: start <= now, tv: r.tv, channels });
  }
  // 2 bis. matchendirect.fr : les diffuseurs des matchs encore sans chaîne (ligne 📺 de la page du match)
  // Foot, rugby, basket, hand, tennis : la page du match donne le diffuseur (« 📺 TF1 » pour Afrique du Sud - France)
  const wanted = matches.filter((m) => m.sport in MED_PAGES && m.home && !m.done && !m.tv?.length && (m.homeLogo || m.comp !== 'Coupe de France'));
  const med = await matchEnDirectTv(parisDay, wanted).catch((e) => (console.log('Matchs du jour : matchendirect', e.message), (info.matchendirect = e.message), new Map()));
  if (!info.matchendirect) info.matchendirect = [...med.values()].filter((t) => t.length).length;
  for (const [m, tv] of med) {
    if (!tv.length) continue;
    m.tv = tv;
    for (const n of tv) for (const c of chansFor(n)) if (!m.channels.some((k) => k.id === c.id)) m.channels.push(c);
  }
  // 2 bis b. Rugby encore sans diffuseur : agendatv-rugby.com (XV de France sur TF1, Top 14 sur Canal+…)
  const rugby = matches.filter((m) => m.sport === 'Rugby' && m.home && !m.done && !m.channels.length);
  if (rugby.length) {
    const txt = await agendaRugbyText().catch((e) => (console.log('Matchs du jour : agendatv-rugby', e.message), ''));
    for (const m of rugby) {
      const tv = txt ? agendaRugbyTv(txt, m) : [];
      if (!tv.length) continue;
      m.channels = [];
      m.tv = tv;
      for (const n of tv) for (const c of chansFor(n)) if (!m.channels.some((k) => k.id === c.id)) m.channels.push(c);
    }
  }
  // Chaînes de livefoot.fr aussi en version « toutes les chaînes » (beIN Sports → 1, 2, 3)
  for (const m of matches) for (const n of m.tv || []) if (!m.channels.length) for (const c of chansFor(n)) m.channels.push(c);
  // 2 ter. Le bon numéro : « DAZN » ou « beIN Sports » sans numéro → la chaîne dont le programme, à l'heure du match,
  // cite une des deux équipes. Si le guide n'en dit rien, toutes les chaînes de la famille restent proposées.
  const family = (n) => chanNorm(n).replace(/\d+$/, '');
  for (const m of matches) {
    if (!m.home || m.channels.length < 2) continue;
    const words = [...teamNorm(m.home).split(' '), ...teamNorm(m.away).split(' ')].filter((w) => w.length > 3);
    if (!words.length) continue;
    const onAir = (c) =>
      (iptvEpgRaw.get(c.id) || []).some((p) => p.start <= m.start + 30 * 60e3 && p.end >= m.start + 10 * 60e3 && words.some((w) => p.text.includes(w)));
    const byFam = new Map();
    for (const c of m.channels) {
      const f = family(c.name);
      if (!byFam.has(f)) byFam.set(f, []);
      byFam.get(f).push(c);
    }
    const keep = [];
    for (const list of byFam.values()) {
      const sure = list.filter(onAir);
      for (const c of sure) c.sure = true;
      keep.push(...(sure.length ? sure : list));
    }
    m.channels = keep.sort((a, b) => Number(!!b.sure) - Number(!!a.sure));
  }
  // 2 quater. Match encore sans chaîne (rugby, basket, sélections…) : une chaîne dont le programme, à l'heure du match,
  // cite les deux équipes (titre ou résumé : « Rugby : France / Afrique du Sud » sur TF1)
  const frById = new Map(fr.map((c) => [c.id, c]));
  for (const m of matches) {
    if (!m.home || !m.away || m.done || m.channels.length) continue;
    const ws = (n) => teamNorm(n).split(' ').filter((w) => w.length > 3);
    const hw = ws(m.home);
    const aw = ws(m.away);
    if (!hw.length || !aw.length) continue;
    const at = (p) => p.start <= m.start + 30 * 60e3 && p.end >= m.start + 10 * 60e3;
    const both = (p) => hw.some((w) => p.text.includes(w)) && aw.some((w) => p.text.includes(w));
    // Sinon : le sport + une des deux équipes (ou son surnom : les Bleus, les Springboks…) — « Rugby : la finale des Bleus »
    const sportRe = (MATCH_SPORT.find(([sp]) => sp === m.sport) || [])[1];
    const nick = [...(TEAM_NICK[teamNorm(m.home)] || []), ...(TEAM_NICK[teamNorm(m.away)] || [])];
    const one = (p) => sportRe && sportRe.test(p.text) && [...hw, ...aw, ...nick].some((w) => p.text.includes(w));
    for (const test of [both, one]) {
      for (const [id, progs] of iptvEpgRaw) {
        const c = progs.some((p) => at(p) && test(p)) && frById.get(id);
        if (c && !m.channels.some((k) => k.id === id)) m.channels.push({ id, name: c.base, logo: c.logo || null, sure: test === both });
        if (m.channels.length >= 4) break;
      }
      if (m.channels.length) break;
    }
    if (m.channels.length && !m.tv?.length) m.tv = m.channels.map((c) => c.name);
  }
  // 3. Guide des programmes de l'IPTV : relie les chaînes aux matchs par les noms d'équipes ; le reste (tennis, rugby, F1…) s'ajoute tel quel
  for (const g of epg) {
    const t = g.title.replace(/^[^:]*:\s*/, '');
    const tn = teamNorm(t);
    // Équipes : premier mot du nom (« marseille ») ; tennis : le nom de famille (dernier mot)
    const word = (n, last) => {
      const w = teamNorm(n).split(' ').filter(Boolean);
      return (last ? w[w.length - 1] : w[0]) || '\u0000';
    };
    const hit =
      matches.find((m) => m.home && Math.abs(m.start - g.start) < 3 * 3600e3 && tn.includes(word(m.home)) && tn.includes(word(m.away))) ||
      matches.find((m) => m.home && m.sport === 'Tennis' && Math.abs(m.start - g.start) < 4 * 3600e3 && tn.includes(word(m.home, true)) && tn.includes(word(m.away, true))) ||
      // Grand Prix, gala UFC… : même sport, à l'heure près
      matches.find((m) => !m.home && m.sport === g.sport && m.sport !== 'Autres sports' && Math.abs(m.start - g.start) < 90 * 60e3);
    if (hit) {
      for (const c of g.channels) if (!hit.channels.some((k) => k.id === c.id)) hit.channels.push(c);
    } else matches.push({ ...g, tv: [], comp: null });
  }
  for (const m of matches) {
    m.title = m.home ? `${m.home} - ${m.away}` : m.title;
    m.live = !m.done && m.start <= now && m.end > now;
  }
  iptvMatchInfo = info;
  // Ordre : en direct, puis par heure ; les matchs avec une chaîne d'abord à heure égale
  return matches
    .filter((m) => m.done || m.end > now)
    .sort((a, b) => Number(!!a.done) - Number(!!b.done) || Number(b.live) - Number(a.live) || a.start - b.start || b.channels.length - a.channels.length);
}
let sportsTeamCache = { at: 0, list: [], loading: null };
async function sportsTeamsLoad() {
  const out = new Map();
  let i = 0;
  const work = async () => {
    while (i < TEAM_LEAGUES.length) {
      const [path, comp, sport] = TEAM_LEAGUES[i++];
      try {
        const j = JSON.parse(await webText(`https://site.api.espn.com/apis/site/v2/sports/${path}/teams?lang=fr&region=fr&limit=400`));
        for (const t of j?.sports?.[0]?.leagues?.[0]?.teams || []) {
          const x = t.team || t;
          if (!x?.id) continue;
          const id = `${path.split('/')[0]}:${x.id}`;
          if (out.has(id)) continue;
          out.set(id, { id, name: frName(x.displayName || x.name), short: frName(x.shortDisplayName || x.displayName), logo: x.logos?.[0]?.href || null, sport, comp });
        }
      } catch (e) {
        console.log('Équipes :', path, e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, work));
  return [...out.values()];
}
async function sportsTeams() {
  if (sportsTeamCache.list.length && Date.now() - sportsTeamCache.at < 7 * 86400e3) return sportsTeamCache.list;
  if (!sportsTeamCache.loading)
    sportsTeamCache.loading = sportsTeamsLoad()
      .then((list) => {
        if (list.length) sportsTeamCache = { at: Date.now(), list, loading: null };
        else sportsTeamCache.loading = null;
        return list.length ? list : sportsTeamCache.list;
      })
      .catch(() => ((sportsTeamCache.loading = null), sportsTeamCache.list));
  // Joueurs de tennis et équipes du jour (pas dans les annuaires) ajoutés depuis les matchs
  const base = await sportsTeamCache.loading;
  const ids = new Set(base.map((t) => t.id));
  const extra = [];
  for (const m of iptvMatchCache.list || []) {
    for (const [id, name, logo] of [[m.homeId, m.home, m.homeLogo], [m.awayId, m.away, m.awayLogo]]) {
      if (id && name && !ids.has(id)) {
        ids.add(id);
        extra.push({ id, name, short: name, logo: logo || null, sport: m.sport, comp: m.comp || m.sport });
      }
    }
  }
  return [...base, ...extra];
}
async function iptvMatches(force) {
  if (!iptvCfg()) return [];
  if (!force && Date.now() - iptvMatchCache.at < 5 * 60e3) return iptvMatchCache.list;
  if (iptvMatchCache.loading) return iptvMatchCache.loading;
  iptvMatchCache.loading = iptvMatchesLoad()
    .then((list) => ((iptvMatchCache = { at: Date.now(), list, loading: null }), list))
    .catch((e) => {
      console.log('Matchs du jour :', e.message);
      iptvMatchCache.loading = null;
      return iptvMatchCache.list;
    });
  return iptvMatchCache.loading;
}
const matchHour = (t) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(t));

/** Sources du serveur pour la Live TV : les chaînes françaises rangées, et la liste complète. */
// L'IPTV du serveur appartient à un compte : celui qui l'a configurée (propriétaire), plus les comptes qu'il autorise
// (config.iptvRelay.users). Les autres membres ajoutent leur propre abonnement dans leur appli (Live TV → Sources),
// lu seulement sur leur compte. Ancienne config sans propriétaire : les admins, jusqu'à ce qu'un admin l'ouvre.
const iptvAdminIds = new Set();
function iptvAllowedId(uid) {
  const c = iptvCfg();
  if (!c || !uid) return false;
  uid = String(uid);
  if (c.owner) return uid === String(c.owner) || (c.users || []).map(String).includes(uid);
  return iptvAdminIds.has(uid);
}
function iptvAllowed(user) {
  if (!user?.id) return false;
  if (user.admin) iptvAdminIds.add(String(user.id));
  return iptvAllowedId(user.id);
}
/** Ancienne config sans propriétaire : l'admin qui l'ouvre en devient le propriétaire. */
function iptvClaim(user) {
  const c = config.iptvRelay;
  if (c && !c.owner && user?.admin && user.id) {
    c.owner = String(user.id);
    saveConfig();
  }
}

function iptvRelaySources(req, user) {
  if (user?.id) iptvUserNames.set(String(user.id), user.name || 'Membre');
  const c = iptvCfg();
  if (!c || !iptvAllowed(user)) return [];
  const base = `${reqBase(req)}/api/iptv/r/${iptvToken(user.id)}`;
  // « ?v= » change à chaque mise à jour du serveur et après la vérification des chaînes : le téléphone et la TV
  // gardent la liste en mémoire plusieurs heures, ce lien différent leur fait relire la liste rangée tout de suite
  const v = `?v=${VERSION}-${iptvProbe.doneAt || 0}`;
  return [
    { id: IPTV_RELAY_ID, name: 'TV française', kind: 'm3u', url: `${base}/playlist.m3u${v}` },
    { id: `${IPTV_RELAY_ID}-all`, name: `${c.name || 'IPTV'} · tout`, kind: 'm3u', url: `${base}/all.m3u${v}` },
  ];
}
const iptvRelaySource = (req, user) => iptvRelaySources(req, user)[0] || null;
// Réserve anti-coupure de la Live TV (secondes de retard sur le direct), réglable par l'admin (config.iptvRelay.bufferSecs)
const iptvErrors = new Map(); // chaîne → dernière erreur d'ouverture (pour l'animation de chargement)
const iptvCushion = () => Math.min(120, Math.max(0, Number(iptvCfg()?.bufferSecs ?? 5)));
const TS_NULL = (() => {
  const p = Buffer.alloc(188 * 7, 0xff);
  for (let i = 0; i < 7; i++) p.set([0x47, 0x1f, 0xff, 0x10], i * 188);
  return p;
})();
// Qui regarde quoi (pour l'admin) : débits calculés toutes les 3 s
const iptvViewers = new Map(); // réponse HTTP → { user, device, ip, since, bytes, rate, channel }
const iptvHistory = []; // 30 dernières séances
const iptvUserNames = new Map(); // id Jellyfin → nom (vu quand le membre ouvre la Live TV)
setInterval(() => {
  for (const s of iptvStreams.values()) {
    s.rate = ((s.bytes - s.last) * 8) / 3;
    s.last = s.bytes;
  }
  for (const v of iptvViewers.values()) {
    v.rate = ((v.bytes - v.last) * 8) / 3;
    v.last = v.bytes;
  }
}, 3000).unref?.();
function iptvStatus() {
  const c = iptvCfg();
  return {
    configured: !!c,
    name: c?.name || null,
    host: c ? (() => { try { return new URL(c.url).hostname; } catch { return null; } })() : null,
    maxStreams: c?.maxStreams || 1,
    bufferSecs: iptvCushion(),
    vpn: c ? c.vpn !== false : true,
    channels: iptvList.channels.length,
    at: iptvList.at ? new Date(iptvList.at).toISOString() : null,
    error: iptvList.loading ? 'chargement de la liste en cours… (touche Recharger dans une minute)' : iptvList.error,
    playing: [...iptvStreams.values()].map((s) => ({
      name: s.ch.name,
      logo: s.ch.logo || null,
      group: s.ch.group || null,
      viewers: s.clients.size,
      since: new Date(s.since).toISOString(),
      bytes: s.bytes,
      rate: Math.round(s.rate),
      cuts: s.cuts || 0,
      watchers: [...s.clients].map((c) => [c, iptvViewers.get(c)]).filter(([, v]) => v).map(([c, v]) => ({
        ...v,
        since: new Date(v.since).toISOString(),
        rate: Math.round(v.rate),
        // Retard : données en attente d'envoi vers cet appareil (connexion trop lente si ça grimpe)
        lag: s.rate > 0 ? Math.round(((c.writableLength || 0) * 8) / s.rate) : 0,
      })),
    })),
    history: iptvHistory.map((h) => ({ ...h, since: new Date(h.since).toISOString(), end: new Date(h.end).toISOString() })),
  };
}
function iptvStop(id) {
  const s = iptvStreams.get(id);
  if (!s) return;
  iptvStreams.delete(id);
  clearTimeout(s.closeT);
  try { s.up?.destroy(); } catch {}
  for (const c of s.clients) c.end();
}
/** Même chaîne en qualité plus basse (« TF1 FHD » → « TF1 HD » → « TF1 SD »), ou null. */
function iptvLighter(list, ch) {
  if (!ch) return null;
  const rank = (n) => (/\b(4k|uhd|2160)\b/i.test(n) ? 4 : /\b(fhd|1080p?)\b/i.test(n) ? 3 : /\b(sd|lq|480p?|576p?)\b/i.test(n) ? 1 : 2);
  const base = (n) =>
    String(n)
      .toLowerCase()
      .replace(/^\s*[a-z]{2,3}\s*[-:|]\s*/, '')
      .replace(/\b(4k|uhd|2160p?|fhd|1080p?|hd|720p?|sd|lq|480p?|576p?|hevc|h265|raw|backup|vip)\b/g, '')
      .replace(/[^a-z0-9+]+/g, '');
  const b = base(ch.name);
  const r = rank(ch.name);
  let best = null;
  for (const c of list.channels) {
    if (c.id === ch.id || base(c.name) !== b) continue;
    const rc = rank(c.name);
    if (rc < r && (!best || rc > rank(best.name))) best = c;
  }
  return best;
}
/** Routes sans jeton Jellyfin (liste et flux, par lien signé). */
async function iptvRelayRoutes(req, res, p) {
  const m = p.match(/^\/api\/iptv\/r\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\/(playlist\.m3u|all\.m3u|c\/([0-9a-f]{12})(\.ts|\/warm|\/state))$/);
  if (!m || req.method !== 'GET') return false;
  // Lien d'un compte qui n'a pas (ou plus) accès à l'IPTV du serveur
  const relayUid = (() => {
    try {
      return Buffer.from(m[1].split('.')[0], 'base64url').toString('utf8');
    } catch {
      return '';
    }
  })();
  if (iptvTokenOk(m[1]) && !iptvAllowedId(relayUid)) {
    send(res, 403, { error: 'Cette Live TV est réservée à un autre compte : ajoute ton propre abonnement IPTV dans Live TV → Sources' });
    return true;
  }
  if (!iptvTokenOk(m[1])) {
    send(res, 403, { error: 'Lien IPTV invalide' });
    return true;
  }
  if (!iptvCfg()) {
    send(res, 404, { error: 'Aucune source IPTV sur le serveur' });
    return true;
  }
  if (m[2] === 'playlist.m3u' || m[2] === 'all.m3u') {
    const list = await iptvLoad(false);
    const base = `${reqBase(req)}/api/iptv/r/${m[1]}/c`;
    // Les matchs ont leur propre onglet (Matchs) dans Lumio et Lumio TV : plus de catégorie « Matchs du jour » dans la liste
    const ck = `${m[2]}|${base}|${list.at}`;
    let gz = iptvGz.get(ck);
    if (!gz) {
      if (m[2] === 'playlist.m3u' && !list.fr) list.fr = iptvCurate(list.channels);
      const chans = m[2] === 'playlist.m3u' ? list.fr : list.channels;
      const q = (x) => String(x || '').replace(/"/g, "'");
      const lines = ['#EXTM3U'];
      for (const ch of chans) {
        lines.push(`#EXTINF:-1${ch.tvgId ? ` tvg-id="${q(ch.tvgId)}"` : ''}${ch.logo ? ` tvg-logo="${q(ch.logo)}"` : ''}${ch.group ? ` group-title="${q(ch.group)}"` : ''},${ch.name}`, `${base}/${ch.id}.ts`);
      }
      gz = zlib.gzipSync(lines.join('\n'), { level: 6 });
      if (iptvGz.size > 40) iptvGz.clear();
      iptvGz.set(ck, gz);
    }
    // Liste compressée : bien plus rapide à travers le tunnel (la TV et le téléphone la décompressent seuls)
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', 'Content-Length': gz.length });
      res.end(gz);
    } else {
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(zlib.gunzipSync(gz));
    }
    return true;
  }
  let id = m[3];
  // Avancement de la réserve (pour l'animation de chargement des applis)
  if (m[4] === '/state') {
    const st = iptvStreams.get(id);
    const want = iptvCushion();
    const buffered = st?.firstAt ? Math.min(want, (Date.now() - st.firstAt) / 1000) : 0;
    send(res, 200, { want, buffered: Math.round(buffered * 10) / 10, ready: !!st && buffered >= want, open: !!st, error: st ? null : iptvErrors.get(id) || null });
    return true;
  }
  const list = await iptvLoad(false);
  // Secours débit (Lumio TV) : ?lite=1 → même chaîne en version plus légère (FHD → HD → SD) si la liste en a une
  if (new URL(req.url, 'http://x').searchParams.get('lite') === '1') {
    const alt = iptvLighter(list, list.byId.get(id));
    if (alt) {
      console.log(`Live TV : débit trop faible, « ${list.byId.get(id).name} » → « ${alt.name} »`);
      id = alt.id;
    }
  }
  const ch = list.byId.get(id);
  if (!ch) {
    send(res, 404, { error: 'Chaîne introuvable (recharge la liste)' });
    return true;
  }
  let s = iptvStreams.get(id);
  if (!s) {
    // Limite de l'abonnement (lue chez le fournisseur, gardée 10 min) ; la chaîne a pu s'ouvrir pendant l'attente
    await iptvMaxStreams().catch(() => 1);
    s = iptvStreams.get(id);
  }
  if (!s) {
    const max = await iptvMaxStreams();
    // Une chaîne que plus personne ne regarde libère sa place tout de suite (changement de chaîne)
    // (une chaîne préparée par ce même membre puis abandonnée — il a changé d'avis — se libère aussi)
    if (iptvStreams.size >= max)
      for (const [k, v] of iptvStreams) if (!v.clients.size && !v.waiting && (!(v.holdUntil > Date.now()) || v.holdBy === m[1])) iptvStop(k);
    if (iptvStreams.size >= max) {
      const busy = [...iptvStreams.values()].map((v) => v.ch.name).join(', ');
      send(res, 503, {
        error: `Ton abonnement IPTV n'autorise que ${max} chaîne${max > 1 ? 's' : ''} à la fois : ${busy} est déjà regardé. Rejoins cette chaîne ou attends qu'elle se libère.`,
      });
      return true;
    }
    s = { clients: new Set(), up: null, closeT: null, ch, since: Date.now(), bytes: 0, rate: 0, last: 0, buf: [], bufBytes: 0, firstAt: 0, retries: 0 };
    iptvStreams.set(id, s);
    // Listes Xtream : le flux MPEG-TS (.ts) plutôt que HLS, pour pouvoir le partager tel quel
    const target = ch.url.replace(/(\/live\/[^/]+\/[^/]+\/\d+)\.m3u8$/i, '$1.ts');
    const connect = async () => {
      const r = await iptvGet(target, ch.headers);
      if (r.statusCode !== 200) {
        r.resume();
        throw new Error(iptvRefusal(r));
      }
      if (iptvStreams.get(id) !== s) {
        r.destroy();
        return;
      }
      s.up = r;
      // Fournisseur muet (connexion ouverte mais plus aucune donnée) : on coupe au bout de 10 s pour se reconnecter,
      // sinon l'image reste figée chez tout le monde
      s.lastData = Date.now();
      const idle = setInterval(() => {
        if (iptvStreams.get(id) !== s || s.up !== r) return clearInterval(idle);
        if (Date.now() - s.lastData > 10000) {
          clearInterval(idle);
          console.log(`Live TV : « ${ch.name} » ne reçoit plus rien depuis 10 s, reconnexion`);
          r.destroy();
        }
      }, 2000);
      r.on('close', () => clearInterval(idle));
      r.on('data', (chunk) => {
        s.lastData = Date.now();
        if (!s.firstAt) s.firstAt = Date.now();
        s.retries = 0;
        s.bytes += chunk.length;
        // Réserve : les dernières secondes de la chaîne, gardées en mémoire pour les spectateurs
        const now = Date.now();
        s.buf.push({ t: now, c: chunk });
        s.bufBytes += chunk.length;
        const keep = (iptvCushion() + 5) * 1000;
        while (s.buf.length && (s.buf[0].t < now - keep || s.bufBytes > 160e6)) s.bufBytes -= s.buf.shift().c.length;
        for (const c of s.clients) {
          const v = iptvViewers.get(c);
          if (v) v.bytes += chunk.length;
          // Un appareil trop lent (bien plus que la réserve en retard) est décroché pour ne pas gêner les autres
          if (c.writableLength > 200e6) c.destroy();
          else c.write(chunk);
        }
      });
      // Coupure du fournisseur : on se reconnecte tout seul ; les spectateurs vivent sur leur réserve pendant ce temps
      let done = false;
      const lost = () => {
        if (done) return;
        done = true;
        if (iptvStreams.get(id) !== s) return;
        if ((!s.clients.size && !s.waiting && !(s.holdUntil > Date.now())) || s.retries >= 8) return iptvStop(id);
        s.retries++;
        s.cuts = (s.cuts || 0) + 1;
        // Ping-pong : plusieurs chaînes ouvertes qui se font couper sans arrêt → l'abonnement n'en accepte pas autant.
        // On ferme la plus récente (ses spectateurs voient un message clair) et on retient la limite 6 h.
        s.cutTimes = (s.cutTimes || []).filter((t) => t > Date.now() - 60_000).concat(Date.now());
        if (s.cutTimes.length >= 3 && iptvStreams.size > 1) {
          const newest = [...iptvStreams.entries()].sort((a, b) => b[1].since - a[1].since)[0];
          iptvLearnedMax = { max: iptvStreams.size - 1, until: Date.now() + 6 * 3600_000 };
          console.log(`Live TV : les chaînes se coupent l'une l'autre (abonnement limité à ${iptvLearnedMax.max}), « ${newest[1].ch.name} » fermée`);
          iptvErrors.set(newest[0], `Ton abonnement IPTV n'autorise que ${iptvLearnedMax.max} chaîne${iptvLearnedMax.max > 1 ? 's' : ''} à la fois`);
          iptvStop(newest[0]);
          if (newest[0] === id) return;
        }
        console.log(`Live TV : « ${ch.name} » coupée par le fournisseur, reconnexion ${s.retries}/8`);
        setTimeout(() => {
          if (iptvStreams.get(id) !== s) return;
          connect().catch(() => lost());
        }, Math.min(1000 * 2 ** (s.retries - 1), 8000));
      };
      r.on('end', lost);
      r.on('error', lost);
      r.on('close', lost);
    };
    iptvErrors.delete(id);
    s.ready = connect();
    s.ready.catch((e) => {
      iptvErrors.set(id, e.message);
      if (iptvStreams.get(id) === s) iptvStop(id);
    });
  }
  // L'appli prépare la réserve avant d'ouvrir le lecteur : la chaîne est gardée ouverte 40 s le temps qu'elle arrive
  if (m[4] === '/warm') {
    // Ce membre ne prépare qu'une chaîne à la fois : ses autres chaînes préparées mais pas regardées sont fermées
    for (const [k, v] of iptvStreams) if (k !== id && v.holdBy === m[1] && !v.clients.size && !v.waiting) iptvStop(k);
    s.holdBy = m[1];
    s.holdUntil = Date.now() + 40000;
    clearTimeout(s.holdT);
    s.holdT = setTimeout(() => iptvStreams.get(id) === s && !s.clients.size && !s.waiting && iptvStop(id), 41000);
    send(res, 200, { want: iptvCushion(), ok: true });
    return true;
  }
  try {
    await s.ready;
  } catch (e) {
    send(res, 502, { error: e.message });
    return true;
  }
  if (!iptvStreams.has(id)) {
    send(res, 502, { error: 'La chaîne s’est arrêtée' });
    return true;
  }
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  // Remplissage de la réserve avant de lancer l'image : des paquets « vides » MPEG-TS (ignorés par les lecteurs)
  // gardent la connexion ouverte pendant l'attente
  const want = iptvCushion() * 1000;
  let gone = false;
  req.on('close', () => (gone = true));
  const t0 = Date.now();
  s.waiting = (s.waiting || 0) + 1;
  // Ouverture directe : on attend seulement les premières données de la chaîne (plus de réserve de 15 s avant l'image).
  // Si la chaîne tournait déjà, sa réserve en mémoire part d'un coup et sert de coussin.
  while (!gone && iptvStreams.get(id) === s && !s.firstAt && Date.now() - t0 < want + 15000) {
    res.write(TS_NULL);
    await new Promise((r) => setTimeout(r, 1000));
  }
  s.waiting--;
  if (gone || iptvStreams.get(id) !== s) {
    if (!s.clients.size && !s.waiting && iptvStreams.get(id) === s) s.closeT = setTimeout(() => !s.clients.size && iptvStop(id), 3000);
    return true;
  }
  // Toute la réserve d'un coup (le lecteur la met en mémoire), puis le direct : l'image a ~30 s d'avance contre les coupures
  for (const b of s.buf) res.write(b.c);
  s.clients.add(res);
  // Quelqu'un regarde : la chaîne n'a plus besoin d'être retenue (elle se fermera 3 s après le dernier spectateur)
  s.holdUntil = 0;
  s.holdBy = null;
  // Qui regarde : membre (d'après le lien), appareil, adresse, début, débit
  const uid = (() => {
    try {
      return Buffer.from(m[1].split('.')[0], 'base64url').toString('utf8');
    } catch {
      return '';
    }
  })();
  const ua = String(req.headers['user-agent'] || '');
  iptvViewers.set(res, {
    user: iptvUserNames.get(uid) || 'Membre inconnu',
    device: /ExoPlayer|okhttp|Dalvik|Android/i.test(ua) ? 'Lumio TV / Android' : /AppleCoreMedia|iPhone|iPad|CFNetwork/i.test(ua) ? 'iPhone / iPad' : /mpv|Lavf|libmpv/i.test(ua) ? 'iPhone / iPad (mpv)' : /VLC/i.test(ua) ? 'VLC' : ua.slice(0, 40) || 'Inconnu',
    ip: String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/, ''),
    since: Date.now(),
    bytes: 0,
    rate: 0,
    last: 0,
    channel: ch.name,
  });
  clearTimeout(s.closeT);
  req.on('close', () => {
    const v = iptvViewers.get(res);
    if (v) {
      iptvHistory.unshift({ user: v.user, device: v.device, channel: v.channel, since: v.since, end: Date.now(), bytes: v.bytes });
      iptvHistory.length = Math.min(iptvHistory.length, 30);
      iptvViewers.delete(res);
    }
    s.clients.delete(res);
    if (!s.clients.size) s.closeT = setTimeout(() => !s.clients.size && iptvStop(id), 3000);
  });
  return true;
}
/** Routes admin (avec jeton) : configurer la source IPTV du serveur. */
async function iptvAdminRoutes(req, res, p, user) {
  // Programme TV d'un abonnement perso (membre sans l'IPTV du serveur, ou source perso choisie sur la TV)
  if (p === '/api/iptv/guide' && req.method === 'GET') {
    const sp = new URL(req.url, 'http://x').searchParams;
    if ((sp.get('src') === 'perso' || !iptvAllowed(user)) && personalSource(user)) {
      send(res, 200, await personalGuide(user, sp.get('group') || 'Généralistes', reqBase(req)));
      return true;
    }
  }
  if ((p === '/api/iptv/matches' || p === '/api/iptv/guide') && req.method === 'GET' && !iptvAllowed(user)) {
    send(res, 200, p === '/api/iptv/guide' ? { channels: [], restricted: true } : { at: null, info: null, matches: [], restricted: true });
    return true;
  }
  if (p === '/api/iptv/matches' && req.method === 'GET') {
    if (user?.id) iptvUserNames.set(String(user.id), user.name || 'Membre');
    const list = await iptvMatches(new URL(req.url, 'http://x').searchParams.get('refresh') === '1');
    const base = `${reqBase(req)}/api/iptv/r/${iptvToken(user.id)}/c`;
    const now = Date.now();
    send(res, 200, {
      at: iptvMatchCache.at ? new Date(iptvMatchCache.at).toISOString() : null,
      info: iptvMatchInfo,
      matches: list.map((m) => ({ ...m, live: !m.done && m.start <= now && m.end > now, hour: matchHour(m.start), channels: m.channels.map((c) => ({ ...c, url: `${base}/${c.id}.ts` })) })),
    });
    return true;
  }
  // Programme TV d'une catégorie (Généralistes par défaut) : en cours, à suivre, ce soir, avec images
  if (p === '/api/iptv/guide' && req.method === 'GET') {
    if (user?.id) iptvUserNames.set(String(user.id), user.name || 'Membre');
    const g = await iptvGuide(new URL(req.url, 'http://x').searchParams.get('group') || 'Généralistes');
    const base = `${reqBase(req)}/api/iptv/r/${iptvToken(user.id)}/c`;
    send(res, 200, { ...g, channels: g.channels.map((c) => ({ ...c, url: `${base}/${c.id}.ts` })) });
    return true;
  }
  // Annuaire des équipes (championnats + sélections) pour choisir ses équipes favorites ; gardé 7 jours
  if (p === '/api/iptv/teams' && req.method === 'GET') {
    send(res, 200, { teams: await sportsTeams() });
    return true;
  }
  if (p === '/api/iptv/relay/source' && req.method === 'GET') {
    send(res, 200, { source: iptvRelaySource(req, user), sources: iptvRelaySources(req, user) });
    return true;
  }
  if (p !== '/api/iptv/relay') return false;
  requireAdmin(user);
  iptvClaim(user);
  // L'IPTV d'un autre compte ne se gère que par son propriétaire
  if (config.iptvRelay?.owner && String(config.iptvRelay.owner) !== String(user.id)) {
    if (req.method === 'GET') return send(res, 200, { configured: false, otherOwner: true }), true;
    throw new HttpError(403, 'Cette IPTV appartient à un autre compte');
  }
  if (req.method === 'GET') {
    send(res, 200, iptvStatus());
    return true;
  }
  if (req.method === 'PUT') {
    const b = await readBody(req);
    const cur = config.iptvRelay || {};
    const next = { ...cur };
    if (b.url !== undefined) {
      const u = String(b.url || '').trim();
      if (!/^https?:\/\//i.test(u)) throw new HttpError(400, 'Lien IPTV invalide');
      next.url = u;
    }
    if (b.name !== undefined) next.name = String(b.name || '').trim().slice(0, 60) || null;
    if (b.maxStreams !== undefined) next.maxStreams = Math.min(10, Math.max(1, Number(b.maxStreams) || 1));
    if (b.vpn !== undefined) next.vpn = !!b.vpn;
    if (b.bufferSecs !== undefined) next.bufferSecs = Math.min(120, Math.max(0, Number(b.bufferSecs) || 0));
    if (b.proxy !== undefined) next.proxy = String(b.proxy || '').trim() || null;
    if (!next.url) throw new HttpError(400, 'Ajoute d’abord le lien de la liste IPTV');
    next.owner = String(user.id);
    const changed = next.url !== cur.url || next.vpn !== cur.vpn || next.proxy !== cur.proxy;
    config.iptvRelay = next;
    saveConfig();
    if (changed) {
      for (const k of [...iptvStreams.keys()]) iptvStop(k);
      iptvList = { at: 0, channels: [], byId: new Map(), error: null, loading: null };
      await iptvLoadSoon();
    }
    send(res, 200, iptvStatus());
    return true;
  }
  if (req.method === 'POST') {
    await iptvLoadSoon();
    send(res, 200, iptvStatus());
    return true;
  }
  if (req.method === 'DELETE') {
    for (const k of [...iptvStreams.keys()]) iptvStop(k);
    delete config.iptvRelay;
    saveConfig();
    iptvList = { at: 0, channels: [], byId: new Map(), error: null, loading: null };
    send(res, 200, iptvStatus());
    return true;
  }
  return false;
}

// Lumio Auto (bêta) : remplace Radarr / Sonarr pour l'essentiel, écrit pour Lumio (aucun code repris d'eux).
// - Indexeurs à soi (Torznab : C411, Tr4ker, Jackett…) et/ou Prowlarr, avec limite de requêtes par site
// - Veille RSS des nouveautés + recherche automatique de ce qui manque (films sortis, épisodes diffusés)
// - Profil : français, 1080p, H.265 (fichiers légers), tailles maximales
// - Envoi à rdt-client (API qBittorrent, comme Radarr / Sonarr) ou directement à AllDebrid
// - Import : renommage propre, rangement dans le bon dossier ([tmdbid-…] pour Jellyfin), analyse Jellyfin
// Désactivé par défaut : rien ne change tant que l'admin ne l'active pas (appli bêta → Lumio Auto).
// ═══════════════════════════════════════════════════════════════════════════════════════════════
const AUTO_FILE = path.join(DATA_DIR, 'auto.json');
const auto = readJson(AUTO_FILE, {});
for (const k of ['items', 'grabs', 'blocked', 'log']) if (!Array.isArray(auto[k])) auto[k] = [];
if (!auto.have || typeof auto.have !== 'object') auto.have = {};
// Codec de ce que Lumio Auto a rangé ({ 'tv:1399': { '2:1': { c: 'h264', at } } }) : pour remplacer plus tard par du H.265
if (!auto.haveCodec || typeof auto.haveCodec !== 'object') auto.haveCodec = {};
// 4K H.265 sur certains titres (interrupteur de l'admin) : { 'movie:123': true } ; have4k : ce qui est déjà là en 4K
if (!auto.uhd || typeof auto.uhd !== 'object') auto.uhd = {};
for (const i of auto.items || []) if (i.needsChoice && i.type === 'movie' && i.meta && i.meta.available === false) i.needsChoice = false;
if (!auto.have4k || typeof auto.have4k !== 'object') auto.have4k = {};
// Séries retirées à la main du suivi (on ne les reprend pas avec les séries en cours de la bibliothèque)
if (!Array.isArray(auto.unfollowed)) auto.unfollowed = [];
if (!Array.isArray(auto.missingHidden)) auto.missingHidden = []; // séries masquées de « À compléter »
// Radarr / Sonarr retirés dès que Lumio Auto a été configuré (même s'il est éteint = mode AllDebrid)
if (config.auto && !config.auto.arrRemoved && (config.auto.enabled === true || (Array.isArray(config.auto.indexers) && config.auto.indexers.length))) {
  config.auto.arrRemoved = true;
  saveConfig();
}
// 3.74 : les séries reprises de la bibliothèque (sans demande) ne rattrapent plus les anciens épisodes
for (const it of auto.items)
  if (it.type === 'tv' && !it.since && !(it.requestIds || []).length && (it.events || []).some((e) => /bibliothèque/.test(e.msg || '')))
    it.since = new Date(Date.parse(it.addedAt || Date.now()) - 2 * 86400e3).toISOString().slice(0, 10);
// 3.75 : plus aucune nouvelle saison lancée toute seule ; séries reprises de la bibliothèque : saison en cours seulement
if (!auto.v375) {
  auto.v375 = true;
  for (const it of auto.items) {
    if (it.type !== 'tv') continue;
    it.future = false;
    if (it.since && !(it.requestIds || []).length && it.seasons.length > 1) it.seasons = [Math.min(...it.seasons)];
    // Séries suivies depuis la bibliothèque puis demandées : les saisons demandées se rattrapent en entier
    if (it.type === 'tv' && it.since && (it.requestIds || []).length) {
      const asked = requests.filter((r) => it.requestIds.includes(r.id)).flatMap((r) => r.seasons || []).map(Number).filter((n) => n > 0);
      if (asked.length) it.fullSeasons = [...new Set([...(it.fullSeasons || []), ...asked])];
    }
  }
}
// Volume téléchargé par indexeur et par jour ({ ixId: { '2026-11-04': octets } }) : quota des trackers privés
if (!auto.dlStats || typeof auto.dlStats !== 'object') auto.dlStats = {};
// Ratio par site : compteurs cumulés de qBittorrent (gardés même après retrait des torrents) + ratio de départ saisi par l'admin
if (!auto.siteStats || typeof auto.siteStats !== 'object') auto.siteStats = {};
if (!auto.ratioBase || typeof auto.ratioBase !== 'object') auto.ratioBase = {};
// Booster de seed : torrents freeleech pris seulement pour partager
if (!Array.isArray(auto.boost)) auto.boost = [];
if (!auto.siteProfile || typeof auto.siteProfile !== 'object') auto.siteProfile = {}; // profil du site (C411) : vrai ratio, freeleech du compte
let autoSaveTimer = null;
const autoSave = () => {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => writeJson(AUTO_FILE, auto), 400);
};
const autoCfg = () => {
  if (!config.auto || typeof config.auto !== 'object') config.auto = {};
  return config.auto;
};
// Lumio Auto tourne dès qu'il a été activé une fois (Radarr / Sonarr retirés) :
// interrupteur allumé = torrents (qBittorrent…) ; éteint = mode AllDebrid, seulement les versions déjà en cache
// Deux interrupteurs dans l'appli :
//  - « Lumio Auto » (enabled) : cherche et télécharge tout seul ; éteint = les demandes attendent dans la liste
//  - « AllDebrid » (debridOnly) : seulement les versions en cache AllDebrid au lieu des torrents (qBittorrent)
// Les demandes passent par Lumio Auto dès qu'il a été configuré (Radarr / Sonarr retirés), même en pause.
const autoOn = () => autoCfg().enabled === true || autoCfg().arrRemoved === true;
const autoActive = () => autoCfg().enabled === true;
const autoDebridOnly = () => autoCfg().debridOnly === true;
function autoLog(msg, level = 'info') {
  auto.log.unshift({ at: new Date().toISOString(), level, msg: String(msg).slice(0, 400) });
  if (auto.log.length > 300) auto.log.length = 300;
  autoSave();
  console.log(`Lumio Auto : ${msg}`);
}
const autoId = () => crypto.randomBytes(5).toString('hex');

// ——— Profil de qualité ———
const AUTO_PROFILE = {
  resolution: 1080, // 2160 | 1080 | 720
  allowLower: false, // accepter 720p si rien en 1080p
  h265: 'preferred', // 'required' | 'preferred' | 'any'
  h265Wait: 48, // sortie récente : on attend une version H.265 pendant ce nombre d'heures avant de prendre du H.264
  upgradeDays: 30, // version H.264 rangée : on cherche encore du H.265 (plus léger) pendant ce nombre de jours, puis on remplace
  languages: ['multi', 'vff', 'truefrench', 'vf2', 'french'], // ordre de préférence (VF2 = VFF + VFQ : acceptée, une VFF seule passe devant ; VFQ seule refusée)
  maxMovieGb: 10,
  maxEpisodeGb: 2.5,
  minSeeders: 1,
  maxActive: 1, // téléchargements en même temps (un à la fois par défaut)
  searchEveryMin: 60,
  rssEveryMin: 20,
};
const autoProfile = () => {
  const c = autoCfg();
  // Ancien profil « H.265 obligatoire » : bloquait tout quand le site n'avait que du H.264 → H.265 de préférence + attente + remplacement
  if (c.profile && !c.profileV2) {
    c.profileV2 = true;
    if (c.profile.h265 === 'required') c.profile.h265 = 'preferred';
    saveConfig();
  }
  // Plus de VFQ par défaut (doublage québécois, même dans un MULTI)
  if (c.profile && !c.profileV3) {
    c.profileV3 = true;
    if (Array.isArray(c.profile.languages)) c.profile.languages = c.profile.languages.filter((l) => l !== 'vfq');
    saveConfig();
  }
  // VF2 = deux pistes françaises (France + Québec) : la piste québécoise passe souvent en premier → plus acceptée par défaut
  if (c.profile && !c.profileV4) {
    c.profileV4 = true;
    if (Array.isArray(c.profile.languages)) c.profile.languages = c.profile.languages.filter((l) => l !== 'vf2' && l !== 'vfq');
    saveConfig();
  }
  // Films jusqu'à 10 Go (au lieu de 8 : les versions H.265 Atmos VF2 dépassent souvent 8 Go)
  if (c.profile && !c.profileV7) {
    c.profileV7 = true;
    if (!c.profile.maxMovieGb || c.profile.maxMovieGb < 10) c.profile.maxMovieGb = 10;
    saveConfig();
  }
  // VF2 acceptée de nouveau : elle contient la VFF (une version VFF seule reste préférée)
  if (c.profile && !c.profileV6) {
    c.profileV6 = true;
    if (Array.isArray(c.profile.languages) && !c.profile.languages.includes('vf2')) {
      const i = c.profile.languages.indexOf('french');
      c.profile.languages.splice(i >= 0 ? i : c.profile.languages.length, 0, 'vf2');
    }
    saveConfig();
  }
  // Profil 1080p : H.265 de préférence (un ancien réglage « peu importe » ne le privilégiait presque pas)
  if (c.profile && !c.profileV5) {
    c.profileV5 = true;
    if (c.profile.h265 === 'any') c.profile.h265 = 'preferred';
    saveConfig();
  }
  return { ...AUTO_PROFILE, ...(c.profile || {}) };
};
/** Titre marqué 4K : 2160p en H.265 uniquement, pas de Dolby Vision seul, fichiers plus gros acceptés ; sinon le profil normal. */
// 4K : films seulement (retirée pour les séries le 4 déc. 2026, même celles déjà marquées)
const isUhd = (item) => Boolean(item && item.type !== 'tv' && auto.uhd[autoItemKey(item.type, item.tmdbId)]);
function autoProfileFor(item) {
  const pf = autoProfile();
  // Streaming de l'admin : qualité choisie dans le menu (2160 / 1080 / 720), tous codecs, fichiers plus gros acceptés
  if (item && item._res) return { ...pf, resolution: item._res, allowLower: false, h265: 'preferred', maxMovieGb: item._res === 2160 ? 90 : 40, maxEpisodeGb: item._res === 2160 ? 25 : 8, uhd: item._res === 2160 };
  // Séries (et animés) : H.265 obligatoire pour gagner un max de place — jamais de H.264, même en attendant
  // Séries : jamais de 4K (4 déc. 2026), toujours 1080p H.265
  if (item && item.type === 'tv') return { ...pf, h265: 'required' };
  if (!isUhd(item)) return pf;
  return { ...pf, resolution: 2160, h265: 'required', allowLower: false, maxMovieGb: Math.max(pf.maxMovieGb, pf.uhdMaxMovieGb || 40), maxEpisodeGb: Math.max(pf.maxEpisodeGb, pf.uhdMaxEpisodeGb || 10), uhd: true };
}
/** Date de sortie de ce qu'on cherche (film : sortie vidéo ; épisode / saison : diffusion). */
function autoWantAir(item, want) {
  const m = item.meta || {};
  if (item.type === 'movie') return m.availableFrom ? Date.parse(m.availableFrom) : null;
  const eps = (m.seasons && m.seasons[want.season]) || [];
  const airs = (want.kind === 'episode' ? eps.filter((e) => e.e === want.episode) : eps).map((e) => Date.parse(e.air)).filter(Boolean);
  return airs.length ? Math.max(...airs) : null;
}
/** Sortie récente : on n'accepte que du H.265 pendant quelques heures (les encodages légers arrivent souvent après). */
function autoWaitH265(item, want, pf = autoProfile()) {
  if (isUhd(item)) return null;
  if (pf.h265 !== 'preferred' || !(pf.h265Wait > 0)) return null;
  const air = autoWantAir(item, want);
  if (!air || Date.now() - air > 30 * 86400e3) return null;
  const until = Math.max(air, Date.parse(item.addedAt || 0) || 0) + pf.h265Wait * 3600e3;
  return until > Date.now() ? until : null;
}
/** Ce que Lumio Auto a rangé en H.264 récemment : à remplacer par du H.265 s'il apparaît. */
function autoUpgradeWants(item, pf = autoProfile()) {
  if (isUhd(item)) return [];
  if (pf.h265 === 'any' || !(pf.upgradeDays > 0)) return [];
  const hc = auto.haveCodec[autoItemKey(item.type, item.tmdbId)] || {};
  const old = Object.entries(hc).filter(([, v]) => v && v.c !== 'h265' && Date.now() - v.at < pf.upgradeDays * 86400e3).map(([k]) => k);
  if (!old.length) return [];
  if (item.type === 'movie') return old.includes('movie') ? [{ kind: 'movie', h265Only: true, upgrade: true }] : [];
  const bySeason = {};
  for (const k of old) {
    const [sn, e] = k.split(':').map(Number);
    (bySeason[sn] = bySeason[sn] || []).push(e);
  }
  return Object.entries(bySeason).map(([sn, eps]) => {
    const all = ((item.meta && item.meta.seasons && item.meta.seasons[sn]) || []).map((x) => x.e);
    return eps.length === 1 && all.length > 1
      ? { kind: 'episode', season: Number(sn), episode: eps[0], h265Only: true, upgrade: true }
      : { kind: 'season', season: Number(sn), count: all.length || eps.length, episodes: all.length ? all : eps.sort((a, b) => a - b), h265Only: true, upgrade: true };
  });
}

// ——— Réseau : DNS 1.1.1.1 pour les sites ———
// Les trackers (c411.org…) sont bloqués ou détournés par certains DNS (box, FAI) : on demande leur adresse
// directement à Cloudflare (1.1.1.1), puis Quad9 / Google en secours. Les noms internes de Docker
// (prowlarr, rdt-client, une IP locale…) restent résolus normalement par le conteneur.
const autoResolver = new (require('dns').promises.Resolver)();
autoResolver.setServers(['1.1.1.1', '1.0.0.1', '9.9.9.9', '8.8.8.8']);
const isInternalHost = (h) => !h.includes('.') || /^(\d+\.){3}\d+$/.test(h) || /\.(local|lan|internal|home)$/i.test(h);
const autoLookup = (hostname, opts, cb) => {
  const done = (address, family) => cb(null, opts && opts.all ? [{ address, family }] : address, family);
  const system = (internal) =>
    require('dns').lookup(hostname, { family: 4 }, (err, address, family) => {
      // Un site public qui pointe sur la machine elle-même : DNS qui bloque
      if (err || (!internal && (/^127\./.test(address) || address === '0.0.0.0'))) return cb(err || new Error('adresse bloquée par le DNS'));
      done(address, family);
    });
  if (isInternalHost(hostname)) return system(true);
  autoResolver
    .resolve4(hostname)
    .then((ips) => (ips && ips[0] ? done(ips[0], 4) : system()))
    .catch(() => system());
};
/** Requête HTTP(S) robuste (DNS de secours, redirections, délai) → { status, headers, buf, text() } */
function autoHttp(url, { method = 'GET', headers = {}, body = null, timeout = 30000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error('adresse invalide'));
    }
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request(
      u,
      { method, headers: { 'User-Agent': 'Lumio', ...headers }, lookup: autoLookup, timeout },
      (res) => {
        const loc = res.headers.location;
        if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
          res.resume();
          if (/^magnet:/i.test(loc)) return resolve({ status: 200, headers: res.headers, magnet: loc, buf: Buffer.alloc(0), text: () => '' });
          if (redirects <= 0) return reject(new Error('trop de redirections'));
          return autoHttp(new URL(loc, u).toString(), { method: 'GET', headers, timeout, redirects: redirects - 1 }).then(resolve, reject);
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 20e6) req.destroy(new Error('réponse trop grande'));
          else chunks.push(c);
        });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, buf, text: () => buf.toString('utf8') });
        });
      }
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('pas de réponse'), { name: 'TimeoutError' })));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const netError = (e) => {
  const code = (e && (e.code || (e.cause && e.cause.code))) || '';
  if (e && e.name === 'TimeoutError') return 'pas de réponse (délai dépassé)';
  if (code === 'ECONNREFUSED') return 'connexion refusée (ECONNREFUSED) : mauvaise adresse ou port, ou service arrêté';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `nom introuvable (${code}) : vérifie l’adresse`;
  if (code === 'ECONNRESET') return 'connexion coupée par le site';
  if (/certificate|CERT/i.test(code + (e && e.message))) return 'certificat HTTPS refusé';
  return String(code || (e && e.message) || e);
};

// ——— Indexeurs ———
// { id, name, type: 'c411' | 'torznab' | 'prowlarr', url, key, enabled, rss, search, maxPerHour, catMovie, catTv, catAnime, caps }
// C411 (d'après sa définition Torznab publique) : https://c411.org/api/torznab, clé API (page Intégrations),
// 15 requêtes / minute (4,1 s entre deux), recherche séries par tmdbid / imdbid / saison / épisode.
const IDX_PRESETS = {
  c411: { name: 'C411', url: 'https://c411.org/api/torznab', gapMs: 4100, maxPerHour: 60, catMovie: '2000', catTv: '5000', catAnime: '5070' },
  torznab: { gapMs: 3000, maxPerHour: 15, catMovie: '2000', catTv: '5000', catAnime: '5070' },
  prowlarr: { gapMs: 1000, maxPerHour: 30 },
};
const autoIndexers = () => (Array.isArray(autoCfg().indexers) ? autoCfg().indexers : []);
const idxCalls = new Map(); // id → horodatages des requêtes de la dernière heure
const idxStatus = new Map(); // id → { ok, at, message, count, url }
function idxAllowed(ix) {
  const now = Date.now();
  const list = (idxCalls.get(ix.id) || []).filter((t) => now - t < 3600e3);
  idxCalls.set(ix.id, list);
  const max = Number(ix.maxPerHour) || (IDX_PRESETS[ix.type] || IDX_PRESETS.torznab).maxPerHour;
  return list.length < max;
}
const parseCats = (v, def) =>
  String(v || def)
    .split(/[,\s]+/)
    .map(Number)
    .filter((n) => n > 0);
const torznabBase = (ix) => {
  let u = String(ix.url || '').trim().replace(/\/+$/, '');
  // « https://c411.org » ou « …/api » tout court : on complète l'adresse Torznab
  if (ix.type === 'c411' && !/\/api\/torznab$/.test(u)) u = u.replace(/\/api$/, '') + '/api/torznab';
  return u;
};
const hideKey = (u) => String(u).replace(/(apikey=)[^&]+/i, '$1•••');

const torznabAttrsSeen = {};
function parseTorznab(xml, ix) {
  const items = [];
  for (const block of xml.split(/<item>/i).slice(1)) {
    const tag = (n) => decodeHtml(((block.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`, 'i')) || [])[1] || '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim());
    const attr = (n) => (block.match(new RegExp(`name="${n}"\\s+value="([^"]*)"`, 'i')) || [])[1];
    const title = tag('title');
    const enc = block.match(/<enclosure[^>]*url="([^"]+)"/i);
    let link = decodeHtml(enc ? enc[1] : tag('link'));
    const magnet = attr('magneturl');
    if (!link && magnet) link = decodeHtml(magnet);
    if (!title || !link) continue;
    const imdb = attr('imdbid') || attr('imdb');
    // Langue donnée par le site en plus du nom (C411 : « Multi VF2 (FR + QC inclus) ») : attributs, description, catégories
    const attrs = {};
    for (const m of block.matchAll(/name="([^"]+)"\s+value="([^"]*)"/gi)) attrs[m[1].toLowerCase()] = decodeHtml(m[2]);
    const langHint = [
      ...Object.entries(attrs).filter(([k]) => /lang|audio|dub|tag|flag|genre/.test(k)).map(([, v]) => v),
      tag('description'),
      ...[...block.matchAll(/<category[^>]*>([^<]*)<\/category>/gi)].map((m) => m[1]),
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 400);
    if (!torznabAttrsSeen[ix.id]) {
      torznabAttrsSeen[ix.id] = true;
      autoLog(`${ix.name} : infos données par le site → ${Object.keys(attrs).join(', ') || 'aucune'}${tag('description') ? ' + description' : ''}`);
    }
    items.push({
      langHint: langHint || null,
      title,
      link,
      magnet: magnet ? decodeHtml(magnet) : null,
      size: Number(attr('size') || tag('size') || 0),
      seeders: attr('seeders') != null ? Number(attr('seeders')) : null,
      leechers: attr('peers') != null ? Math.max(0, Number(attr('peers')) - Number(attr('seeders') || 0)) : attr('leechers') != null ? Number(attr('leechers')) : null,
      grabs: attr('grabs') != null ? Number(attr('grabs')) : null,
      hash: (attr('infohash') || '').toLowerCase() || null,
      tmdbId: attr('tmdbid') ? Number(attr('tmdbid')) : null,
      imdbId: imdb ? (String(imdb).startsWith('tt') ? imdb : `tt${String(imdb).padStart(7, '0')}`) : null,
      guid: tag('guid') || link,
      pub: tag('pubDate') || null,
      details: tag('comments') || (tag('link') !== link ? tag('link') : null),
      // 0 = freeleech (0.5 = demi, 1 = normal) ; ou freeleech actif sur tout le compte (événement du site)
      freeleech: (attr('downloadvolumefactor') != null && attr('downloadvolumefactor') !== '' && Number(attr('downloadvolumefactor')) === 0) || autoSiteFree(ix.id),
      indexer: ix.name,
      indexerId: ix.id,
    });
  }
  return items;
}

/** Ce que l'indexeur sait chercher (t=caps) : par identifiant TMDB / IMDb, saison, épisode. */
async function idxCaps(ix, force = false) {
  if (ix.type === 'prowlarr') return null;
  if (!force && ix.caps && Date.now() - Date.parse(ix.caps.at || 0) < 7 * 864e5) return ix.caps;
  try {
    const qs = new URLSearchParams({ t: 'caps' });
    if (ix.key) qs.set('apikey', ix.key);
    const base = torznabBase(ix);
    const r = await autoHttp(`${base}${base.includes('?') ? '&' : '?'}${qs}`, { timeout: 20000 });
    const xml = r.text();
    const mode = (n) => {
      const m = xml.match(new RegExp(`<${n}[^>]*available="yes"[^>]*supportedParams="([^"]*)"`, 'i')) || xml.match(new RegExp(`<${n}[^>]*supportedParams="([^"]*)"[^>]*available="yes"`, 'i'));
      return m ? m[1].split(',').map((x) => x.trim().toLowerCase()) : null;
    };
    ix.caps = { at: new Date().toISOString(), tv: mode('tv-search'), movie: mode('movie-search') };
    saveConfig();
  } catch {}
  return ix.caps || null;
}

/**
 * Une requête à un indexeur. Avec des identifiants (tmdbid, imdbid, saison, épisode) quand le site les accepte,
 * sinon recherche texte ; sans rien : dernières sorties (veille RSS).
 */
async function idxQuery(ix, { q = '', cats = [], mode = 'search', ids = {}, offset = 0 }) {
  if (!idxAllowed(ix)) return { skipped: true, items: [] };
  const preset = IDX_PRESETS[ix.type] || IDX_PRESETS.torznab;
  const prev = idxCalls.get(ix.id);
  const gap = prev.length ? (Number(ix.gapMs) || preset.gapMs) - (Date.now() - prev[prev.length - 1]) : 0;
  if (gap > 0) await sleep(gap);
  idxCalls.get(ix.id).push(Date.now());
  let shown = '';
  try {
    let items;
    if (ix.type === 'prowlarr') {
      const qs = new URLSearchParams({ query: q, type: mode === 'tvsearch' ? 'tvsearch' : mode === 'movie' ? 'movie' : 'search', limit: '100' });
      for (const c of cats) qs.append('categories', String(c));
      const url = `${String(ix.url).replace(/\/+$/, '')}/api/v1/search?${qs}`;
      shown = url;
      const r = await autoHttp(url, { headers: { 'X-Api-Key': ix.key || '' }, timeout: 90000 });
      if (r.status === 401) throw new Error('clé API Prowlarr refusée (401)');
      if (r.status >= 400) throw new Error(`Prowlarr a répondu HTTP ${r.status}`);
      let list = [];
      try {
        list = JSON.parse(r.text());
      } catch {
        throw new Error('réponse de Prowlarr illisible (est-ce bien l’adresse de Prowlarr ?)');
      }
      items = (Array.isArray(list) ? list : [])
        .filter((x) => !x.protocol || x.protocol === 'torrent')
        .map((x) => ({
          title: x.title,
          link: x.downloadUrl || x.magnetUrl,
          magnet: x.magnetUrl || null,
          size: Number(x.size) || 0,
          seeders: x.seeders != null ? Number(x.seeders) : null,
          leechers: x.leechers != null ? Number(x.leechers) : null,
          grabs: x.grabs != null ? Number(x.grabs) : null,
          hash: (x.infoHash || '').toLowerCase() || null,
          tmdbId: x.tmdbId || null,
          imdbId: x.imdbId ? `tt${String(x.imdbId).replace(/^tt/, '').padStart(7, '0')}` : null,
          guid: x.guid || x.downloadUrl || x.magnetUrl,
          pub: x.publishDate || null,
          details: x.infoUrl || null,
          indexer: x.indexer ? `${x.indexer} (Prowlarr)` : ix.name,
          indexerId: ix.id,
        }))
        .filter((x) => x.title && x.link);
    } else {
      const base = torznabBase(ix);
      const qs = new URLSearchParams({ t: mode, limit: '100', extended: '1' });
      if (q) qs.set('q', q);
      if (offset > 0) qs.set('offset', String(offset));
      for (const [k, v] of Object.entries(ids)) if (v != null && v !== '') qs.set(k, String(v));
      if (cats.length) qs.set('cat', cats.join(','));
      if (ix.key) qs.set('apikey', ix.key);
      const url = `${base}${base.includes('?') ? '&' : '?'}${qs}`;
      shown = hideKey(url);
      const r = await autoHttp(url, { timeout: 30000 });
      const xml = r.text();
      const err = xml.match(/<error[^>]*code="(\d+)"[^>]*description="([^"]*)"/i) || xml.match(/<error[^>]*description="([^"]*)"/i);
      if (err) throw new Error(`${ix.name} : ${decodeHtml(err[err.length - 1])}${err.length > 2 ? ` (code ${err[1]})` : ''}`);
      if (r.status === 401 || r.status === 403) throw new Error(`clé API refusée (HTTP ${r.status}) : génère-la sur la page Intégrations du site`);
      if (r.status === 429) throw new Error('trop de requêtes (429) : le site limite, Lumio réessaiera plus tard');
      if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
      if (!/<rss|<channel/i.test(xml)) throw new Error('réponse inattendue (pas du Torznab) : vérifie l’adresse');
      items = parseTorznab(xml, ix);
    }
    idxStatus.set(ix.id, { ok: true, at: new Date().toISOString(), count: items.length, url: shown });
    return { items, url: shown };
  } catch (e) {
    const message = netError(e);
    idxStatus.set(ix.id, { ok: false, at: new Date().toISOString(), message, url: shown });
    return { error: message, items: [], url: shown };
  }
}

const catsFor = (ix, item) =>
  item.type === 'movie'
    ? parseCats(ix.catMovie, '2000')
    : item.anime
      ? [...parseCats(ix.catTv, '5000'), ...parseCats(ix.catAnime, '5070')]
      : parseCats(ix.catTv, '5000');

// ——— Lecture des noms de releases ———
const autoNorm = (t) =>
  String(t || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const stripArticle = (n) => n.replace(/^(the|le|la|les|l|a|an) /, '');

// Doublage québécois : VFQ, VQ, QC, Québec, French-Canadian, FRCA… (VF2 en contient aussi une)
const QUEBEC_RE = /\b(vfq|vq|qc|qu[eé]bec|canadian|french[ -]?canadian|frca|fr[ -]?ca|vf2)\b/;
function autoParse(title) {
  const t = String(title).replace(/[._]+/g, ' ').replace(/\s+/g, ' ');
  const low = t.toLowerCase();
  const r = { raw: title };
  r.resolution = /\b(2160p|4k|uhd)\b/.test(low) ? 2160 : /\b1080[pi]\b/.test(low) ? 1080 : /\b720p\b/.test(low) ? 720 : /\b(480p|576p|dvdrip|xvid)\b/.test(low) ? 480 : 0;
  r.codec = /\b(x ?265|h ?265|hevc)\b/.test(low) ? 'h265' : /\b(x ?264|h ?264|avc)\b/.test(low) ? 'h264' : /\bav1\b/.test(low) ? 'av1' : null;
  const langs = [];
  if (/\bmulti\b/.test(low)) langs.push('multi');
  if (/\bvff\b/.test(low)) langs.push('vff');
  if (/\btruefrench\b/.test(low)) langs.push('truefrench');
  if (/\bvf2\b/.test(low)) langs.push('vf2');
  if (QUEBEC_RE.test(low)) langs.push('vfq');
  if (/\bvfi\b|\bfrench\b|\bvf\b/.test(low)) langs.push('french');
  r.langs = langs;
  r.vostfr = /\b(vostfr|subfrench|vost)\b/.test(low) && !langs.length;
  r.bad = /\b(cam|camrip|hdcam|ts|telesync|hdts|tc|telecine|screener|scr|dvdscr|r5)\b/.test(low) ? 'copie de cinéma' : /\bremux\b/.test(low) ? 'remux (trop lourd)' : /\b(3d|sbs)\b/.test(low) ? 'version 3D' : null;
  r.source = /\bblu ?ray|bdrip|brrip\b/.test(low) ? 'bluray' : /\bweb ?dl\b/.test(low) ? 'webdl' : /\bweb ?rip|\bweb\b/.test(low) ? 'webrip' : /\bhdtv\b/.test(low) ? 'hdtv' : null;
  // Épisode(s)
  let m = t.match(/\bS(\d{1,2}) ?E(\d{1,4})(?: ?-? ?E?(\d{1,4}))?\b/i);
  if (m) {
    r.season = Number(m[1]);
    r.episode = Number(m[2]);
    r.episodeEnd = m[3] && Number(m[3]) > r.episode ? Number(m[3]) : r.episode;
  } else if ((m = t.match(/\bS(\d{1,2}) ?- ?S?(\d{1,2})\b/i))) {
    r.seasons = [];
    for (let s = Number(m[1]); s <= Number(m[2]); s++) r.seasons.push(s);
  } else if ((m = t.match(/\b(?:S|saison |season )(\d{1,2})\b/i))) {
    r.season = Number(m[1]);
    r.pack = true;
  } else if (/\b(int[ée]grale|complete|compl[eè]te)\b/i.test(t)) {
    r.complete = true;
  }
  // Anime : « Titre - 1093 » ou « Titre E1093 » (numérotation absolue)
  if (r.episode == null && !r.pack && !r.seasons) {
    const a = t.match(/(?: - | E| Ep ?)(\d{1,4})\b(?! ?p\b)/i);
    if (a && Number(a[1]) < 2000) r.absolute = Number(a[1]);
  }
  const years = [...t.matchAll(/\b(19[2-9]\d|20[0-4]\d)\b/g)].map((x) => ({ y: Number(x[1]), i: x.index }));
  // Nom : tout ce qui précède l'année, l'épisode ou la première étiquette technique
  const stops = [
    t.search(/\bS\d{1,2}(?: ?E\d{1,4})?\b/i),
    t.search(/\b(saison|season|int[ée]grale|complete)\b/i),
    t.search(/\b(2160p|1080[pi]|720p|480p|multi|vff|vf2|vfq|truefrench|french|vostfr|bluray|web|hdtv|x26[45]|h26[45]|hevc|repack|proper)\b/i),
    r.absolute != null ? t.search(/(?: - | E| Ep ?)\d{1,4}\b/i) : -1,
  ];
  // L'année ne coupe le nom que si ce n'est pas le tout début (« 1917 », « 2012 »)
  const yearHit = years.find((x) => x.i > 0);
  if (yearHit) stops.push(yearHit.i);
  const cut = Math.min(...stops.filter((x) => x > 0), t.length);
  r.year = yearHit ? yearHit.y : null;
  r.name = autoNorm(t.slice(0, cut).replace(/[\[(].*$/, ''));
  return r;
}

const itemNames = (item) => {
  const set = new Set();
  for (const n of [item.title, item.originalTitle, ...(item.altTitles || [])]) {
    const x = autoNorm(n);
    if (!x) continue;
    set.add(x);
    set.add(stripArticle(x));
  }
  return [...set];
};
const nameMatches = (item, rel) => {
  const n = rel.name;
  if (!n) return false;
  return itemNames(item).some((c) => n === c || stripArticle(n) === c);
};

/**
 * Note d'une release pour un titre. Toutes les raisons de refus sont gardées (comme la recherche interactive
 * de Radarr / Sonarr) : reasons[] ; rejected = la première, ou null si la release est acceptée.
 */
function autoScore(rel, item, want) {
  const pf = autoProfileFor(item);
  const p = autoParse(rel.title);
  // Le nom dit souvent juste « MULTi » : on regarde aussi la langue donnée par le site (VF2, QC, VFQ…)
  if (rel.langHint) {
    const h = String(rel.langHint).toLowerCase().replace(/[._]+/g, ' ');
    if (QUEBEC_RE.test(h) && !p.langs.includes('vfq')) p.langs.push('vfq');
    if (/\bvf2\b/.test(h) && !p.langs.includes('vf2')) p.langs.push('vf2');
    // « MULTI.VFF » / TRUEFRENCH annoncé par le site : version France confirmée (préférée)
    if (/\b(vff|truefrench)\b/.test(h) && !p.langs.includes('vff')) p.langs.push('vff');
  }
  const out = { ...rel, parsed: p, score: 0, rejected: null, reasons: [] };
  const no = (why) => out.reasons.push(why);
  // Bon titre : par identifiant quand l'indexeur le donne (TMDB / IMDb), sinon par le nom
  const idMatch = (rel.tmdbId && rel.tmdbId === item.tmdbId) || (rel.imdbId && item.imdbId && rel.imdbId === item.imdbId);
  const idOther = (rel.tmdbId && rel.tmdbId !== item.tmdbId) || (rel.imdbId && item.imdbId && rel.imdbId !== item.imdbId);
  out.matchedBy = idMatch ? 'identifiant' : nameMatches(item, p) ? 'nom' : null;
  if (autoBlocked(rel)) no('déjà essayée (liste noire)');
  if (idOther && !idMatch) no('autre titre (identifiant différent)');
  else if (!out.matchedBy) no(`autre titre (« ${p.name || '?'} »)`);
  if (item.type === 'movie') {
    if (p.season != null || p.seasons || p.episode != null) no('c’est une série');
    if (!idMatch && p.year && item.year && Math.abs(p.year - item.year) > 1) no(`autre année (${p.year})`);
  } else {
    if (want.kind === 'episode') {
      const ok = (p.season === want.season && p.episode != null && p.episode <= want.episode && p.episodeEnd >= want.episode) || (item.anime && p.absolute != null && p.absolute === want.absolute);
      if (!ok) no(p.pack || p.seasons ? 'pack de saison (épisode demandé)' : p.season != null ? `autre épisode (S${autoPad(p.season)}${p.episode != null ? `E${autoPad(p.episode)}` : ''})` : 'épisode introuvable dans le nom');
    } else if (want.kind === 'season') {
      if (!(p.pack && p.season === want.season) && !(p.seasons && p.seasons.includes(want.season))) no(p.episode != null ? 'un seul épisode (saison entière demandée)' : 'pas la saison demandée');
    }
  }
  if (p.bad) no(p.bad);
  if (p.vostfr) no('VOSTFR seulement');
  else if (!p.langs.length) no('pas de version française indiquée');
  else if (!p.langs.some((l) => pf.languages.includes(l))) no(`langue non acceptée (${p.langs.join(', ').toUpperCase()})`);
  // MULTI.VFQ : la piste française est québécoise ; refusée sauf si VFQ est dans les langues (ou VFF / TRUEFRENCH / VF2 aussi présents)
  // Toute piste québécoise est refusée (même avec une piste VFF à côté : le lecteur peut choisir la québécoise),
  // sauf si VFQ (ou VF2) est coché dans les langues
  else if (p.langs.includes('vfq') && !pf.languages.includes('vfq') && !(p.langs.includes('vf2') && pf.languages.includes('vf2'))) no(p.langs.includes('vf2') ? 'VF2 (contient le doublage québécois)' : 'VFQ (doublage québécois)');
  if (p.resolution && p.resolution > pf.resolution) no(`${p.resolution}p (trop lourd)`);
  else if (p.resolution !== pf.resolution && !(pf.allowLower && p.resolution >= 720)) no(p.resolution ? `${p.resolution}p (${pf.resolution}p demandé)` : 'résolution inconnue');
  // 4K : Dolby Vision sans base HDR10 refusé (couleurs vertes / violettes sur les écrans qui ne le gèrent pas)
  if (pf.uhd && /\b(dv|dovi|dolby[ .]?vision)\b/i.test(rel.title) && !/\bhdr(10)?(\+|plus)?\b/i.test(rel.title)) no('Dolby Vision seul (pas de HDR10)');
  if ((pf.h265 === 'required' || want.h265Only) && p.codec !== 'h265')
    no(p.codec ? `${p.codec.toUpperCase()} (${want.upgrade ? 'déjà là, on attend du H.265' : want.h265Only ? 'sortie récente : on attend du H.265' : 'H.265 demandé'})` : 'codec inconnu (H.265 demandé)');
  const gb = (rel.size || 0) / 1e9;
  const per = want.kind === 'season' ? Math.max(1, want.count || 1) : 1;
  const max = item.type === 'movie' ? pf.maxMovieGb : pf.maxEpisodeGb * per;
  if (gb > max) no(`${gb.toFixed(1)} Go (max ${max.toFixed(1)} Go)`);
  if (rel.seeders != null && rel.seeders < pf.minSeeders) no(`${rel.seeders} source (minimum ${pf.minSeeders})`);
  // Plus de quota par jour sur les trackers : l'admin surveille son ratio lui-même (volume du jour gardé pour l'affichage)
  const ixq = autoIndexers().find((x) => x.id === rel.indexerId);
  const cap = 0;
  if (autoDebridOnly() && item.notCached && Date.now() - (item.notCached[rel.guid] || 0) < 24 * 3600e3) no('pas en cache AllDebrid (réessai demain)');
  if (cap > 0 && !rel.freeleech && !autoDebridOnly()) {
    const used = autoDlToday(ixq.id) / 1e9;
    if (used + gb > cap) no(`quota du jour atteint sur ${ixq.name} (${used.toFixed(1)} / ${cap} Go)`);
  }
  out.rejected = out.reasons[0] || null;
  // Note : langue d'abord, puis codec, source, sources actives, taille raisonnable
  const li = p.langs.length ? Math.min(...p.langs.map((l) => (pf.languages.indexOf(l) >= 0 ? pf.languages.indexOf(l) : 9))) : 9;
  out.score += 100 - li * 8;
  // Piste française de France confirmée (nom ou site) : passe devant un MULTi sans précision
  if (p.langs.includes('vff') || p.langs.includes('truefrench')) out.score += 15;
  // H.265 de préférence : passe devant tout le reste (freeleech, VFF confirmée, sources actives) à langue acceptée égale
  if (p.codec === 'h265') out.score += pf.h265 === 'any' ? 5 : 70;
  // AV1 : beaucoup de box TV (Chromecast, anciennes Shield) n'ont pas de puce pour le décoder → micro-saccades.
  // Pris seulement s'il n'y a rien d'autre
  if (p.codec === 'av1') out.score -= 120;
  out.score += { bluray: 12, webdl: 10, webrip: 8, hdtv: 3 }[p.source] || 0;
  if (p.resolution === pf.resolution) out.score += 20;
  out.score += Math.min(rel.seeders || 0, 50) / 5;
  if (idMatch) out.score += 5;
  if (rel.freeleech) out.score += 40; // ne compte pas dans le ratio : toujours préféré
  if (gb > 0 && gb < 0.25 * per) out.score -= 15; // suspect, trop petit
  else if (gb > 0 && max > 0) out.score -= Math.min(15, (gb / max) * 15); // à qualité égale : le fichier le plus léger
  if (/\b(repack|proper)\b/i.test(rel.title)) out.score += 2;
  return out;
}

// Liste noire : versions en échec ou annulées (clé = guid ou empreinte), avec le titre et la raison
const blockKey = (b) => (typeof b === 'string' ? b : b.key);
const autoBlocked = (rel) => auto.blocked.some((b) => blockKey(b) === rel.guid || (rel.hash && blockKey(b) === rel.hash));

// ——— Titres suivis ———
// item : { id, type, tmdbId, tvdbId, title, originalTitle, altTitles, year, anime, root, folder, seasons, future,
//          requestIds, addedAt, meta: { at, available, seasons: { n: [{ e, air }] } }, nextSearch, fails, note }
const autoItemKey = (type, tmdbId) => `${type}:${tmdbId}`;
const findItem = (type, tmdbId) => auto.items.find((i) => i.type === type && i.tmdbId === Number(tmdbId));

function autoFolderChoices(kind) {
  const list = [];
  for (const d of disks()) {
    let names = [];
    try {
      names = fs.readdirSync(d.dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
    } catch {}
    for (const n of names) {
      const low = n.toLowerCase();
      const movie = /film|movie|kid|enfant|jeunesse|famil|4k|doc/.test(low);
      const tv = /s[eé]rie|tv|show|anim/.test(low);
      if ((kind === 'radarr' && movie && !/s[eé]rie/.test(low)) || (kind === 'sonarr' && tv)) list.push({ path: path.join(d.dir, n), root: d.name, folder: n, name: n });
    }
  }
  const score = (n) => {
    const low = n.toLowerCase();
    if (/kid|enfant|jeunesse|famil/.test(low)) return 9;
    if (kind === 'radarr') return /film|movie/.test(low) ? 0 : 2;
    return /s[eé]rie|tv|show/.test(low) ? 0 : /anim/.test(low) ? 1 : 2;
  };
  return list.sort((a, b) => score(a.name) - score(b.name));
}
/** Dossier d'arrivée : chemin Lumio exact, ou même nom de dossier qu'un chemin Radarr / Sonarr (« /movies/KIDS » → KIDS). */
function autoResolveFolder(kind, wanted) {
  const list = autoFolderChoices(kind);
  if (wanted) {
    const clean = String(wanted).replace(/\/+$/, '');
    const exact = list.find((f) => f.path === clean);
    if (exact) return exact;
    const base = clean.split('/').pop().toLowerCase();
    const same = list.find((f) => f.name.toLowerCase() === base);
    if (same) return same;
  }
  const def = (autoCfg().folders || {})[kind === 'radarr' ? 'movie' : 'tv'];
  return list.find((f) => f.path === def) || list[0] || null;
}

async function autoMeta(item, force = false) {
  if (!force && item.meta && Date.now() - Date.parse(item.meta.at || 0) < 12 * 3600e3) return item;
  const today = new Date().toISOString().slice(0, 10);
  if (item.type === 'movie') {
    const m = await tmdbGet(`/movie/${item.tmdbId}`, { append_to_response: 'release_dates,alternative_titles' });
    if (!m) throw new Error('film introuvable sur TMDB');
    item.title = m.title || item.title;
    item.originalTitle = m.original_title;
    item.imdbId = m.imdb_id || item.imdbId || null;
    item.year = m.release_date ? Number(m.release_date.slice(0, 4)) : item.year;
    item.altTitles = ((m.alternative_titles && m.alternative_titles.titles) || []).filter((x) => ['FR', 'US', 'GB', 'CA', 'BE'].includes(x.iso_3166_1)).map((x) => x.title).slice(0, 8);
    // Disponible : sortie numérique / physique passée, ou cinéma depuis plus de 45 jours
    const dates = [];
    for (const c of (m.release_dates && m.release_dates.results) || []) for (const d of c.release_dates || []) dates.push({ type: d.type, date: String(d.release_date).slice(0, 10) });
    const digital = dates.filter((d) => d.type === 4 || d.type === 5).map((d) => d.date).sort()[0];
    const cinema = dates.filter((d) => d.type === 2 || d.type === 3).map((d) => d.date).sort()[0] || m.release_date;
    const plus45 = cinema ? new Date(Date.parse(cinema) + 45 * 864e5).toISOString().slice(0, 10) : null;
    const avail = [digital, plus45].filter(Boolean).sort()[0] || null;
    item.meta = { at: new Date().toISOString(), availableFrom: avail, available: Boolean(avail && avail <= today) };
    return item;
  }
  const s = await tmdbGet(`/tv/${item.tmdbId}`, { append_to_response: 'alternative_titles,external_ids' });
  if (!s) throw new Error('série introuvable sur TMDB');
  item.title = s.name || item.title;
  item.originalTitle = s.original_name;
  item.year = s.first_air_date ? Number(s.first_air_date.slice(0, 4)) : item.year;
  item.tvdbId = item.tvdbId || (s.external_ids && s.external_ids.tvdb_id) || null;
  item.imdbId = (s.external_ids && s.external_ids.imdb_id) || item.imdbId || null;
  item.altTitles = ((s.alternative_titles && s.alternative_titles.results) || []).filter((x) => ['FR', 'US', 'GB', 'CA', 'BE', 'JP'].includes(x.iso_3166_1)).map((x) => x.title).slice(0, 8);
  if (!item.anime) item.anime = (s.genres || []).some((g) => g.id === 16) && (s.origin_country || []).includes('JP');
  const seasons = {};
  const all = (s.seasons || []).filter((x) => x.season_number > 0);
  // Saisons suivies : celles demandées, et les nouvelles saisons si « suivre la suite »
  if (item.future === true) {
    const maxKnown = Math.max(0, ...(item.seasonsKnown || []));
    for (const x of all) if (x.season_number > maxKnown && item.seasonsKnown && !item.seasons.includes(x.season_number)) item.seasons.push(x.season_number);
  }
  item.seasonsKnown = all.map((x) => x.season_number);
  for (const n of item.seasons || []) {
    const d = await tmdbGet(`/tv/${item.tmdbId}/season/${n}`).catch(() => null);
    seasons[n] = ((d && d.episodes) || []).map((e) => ({ e: e.episode_number, air: e.air_date || null }));
  }
  item.meta = { at: new Date().toISOString(), status: s.status, seasons };
  return item;
}

// ——— Ce qui est déjà là (Jellyfin + ce que Lumio Auto a importé) ———
async function jfSeriesEpisodes(item) {
  const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
  const lib = await loadLibrary().catch(() => null);
  const jfId = lib && lib.jf && lib.jf.seriesJf && ((item.tvdbId && lib.jf.seriesJfTvdb.get(Number(item.tvdbId))) || lib.jf.seriesJf.get(item.tmdbId));
  const have = new Set(auto.have[autoItemKey('tv', item.tmdbId)] || []);
  const have4k = new Set();
  if (!jfId || !token) return { have, have4k, jf: null };
  try {
    const r = await fetch(`${JELLYFIN_URL}/Shows/${jfId.id}/Episodes?IsMissing=false&Fields=Path,MediaSources`, { headers: jfHeaders(token), signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      for (const e of (await r.json()).Items || []) {
        if (e.LocationType === 'Virtual' || e.ParentIndexNumber == null || e.IndexNumber == null) continue;
        const is4k = [e.Path, ...((e.MediaSources || []).map((m) => m.Path))].some((x) => /(2160p|\b4k\b|\buhd\b)/i.test(String(x || '')));
        for (let n = e.IndexNumber; n <= (e.IndexNumberEnd || e.IndexNumber); n++) {
          have.add(`${e.ParentIndexNumber}:${n}`);
          if (is4k) have4k.add(`${e.ParentIndexNumber}:${n}`);
        }
      }
    }
  } catch {}
  return { have, have4k, jf: jfId };
}
async function movieInJellyfin(item) {
  if ((auto.have[autoItemKey('movie', item.tmdbId)] || []).length) return true;
  const lib = await loadLibrary().catch(() => null);
  return Boolean(lib && lib.jf && lib.jf.movies.has(item.tmdbId));
}

/** Ce qu'il reste à trouver pour un titre : [{ kind: 'movie' | 'season' | 'episode', season, episode, count, absolute }] */
async function autoWanted(item) {
  const busy = new Set(auto.grabs.filter((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state)).flatMap((g) => g.episodes || ['movie']));
  const uhd = isUhd(item);
  if (item.type === 'movie') {
    if (busy.has('movie')) return [];
    if (!(item.meta && item.meta.available)) return [];
    if (uhd) return (auto.have4k[autoItemKey('movie', item.tmdbId)] || []).length ? [] : [{ kind: 'movie' }];
    return (await movieInJellyfin(item)) ? [] : [{ kind: 'movie' }];
  }
  const jfEps = await jfSeriesEpisodes(item);
  const have = uhd ? new Set([...(auto.have4k[autoItemKey('tv', item.tmdbId)] || []), ...jfEps.have4k]) : jfEps.have;
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  let absolute = 0;
  const seasonNums = Object.keys((item.meta && item.meta.seasons) || {}).map(Number).sort((a, b) => a - b);
  const extra = new Set(item.extraEps || []); // épisodes lancés un par un depuis « Manquants »
  for (const n of seasonNums) {
    const eps = item.meta.seasons[n] || [];
    const full = (item.fullSeasons || []).includes(n);
    const inSeason = item.seasons.includes(n);
    // Série reprise de la bibliothèque : seulement les épisodes diffusés à partir du jour où on la suit (pas de rattrapage)
    // Épisode sans date sur TMDB (vieilles séries) : considéré comme diffusé si la série a plus d'un an
    const oldShow = Number(item.year) > 0 && Number(item.year) < new Date().getFullYear() - 1;
    const aired = eps.filter((e) => (e.air ? e.air <= today : oldShow) && (uhd || !item.since || full || extra.has(`${n}:${e.e}`) || (e.air && e.air >= item.since)));
    let missing = aired.filter((e) => !have.has(`${n}:${e.e}`) && !busy.has(`${n}:${e.e}`));
    if (!inSeason) missing = missing.filter((e) => extra.has(`${n}:${e.e}`));
    const firstAbs = absolute;
    absolute += eps.length;
    if (!missing.length) continue;
    // Saison terminée et entièrement manquante : on cherche d'abord le pack de la saison
    if (inSeason && (full || !item.since) && missing.length === eps.length && aired.length === eps.length && eps.length > 1) out.push({ kind: 'season', season: n, count: eps.length, episodes: eps.map((e) => e.e) });
    else for (const e of missing) out.push({ kind: 'episode', season: n, episode: e.e, absolute: firstAbs + e.e });
  }
  return out;
}

// ——— Recherche ———
// ——— Recherche ———
// Pour chaque indexeur : d'abord par identifiant (tmdbid / imdbid + saison / épisode) si le site sait le faire,
// puis en texte (« Titre S01E02 », « Titre 2024 ») si rien n'est revenu.
function autoTextQueries(item, want) {
  const names = [...new Set([item.title, item.originalTitle].filter(Boolean))];
  if (item.type === 'movie') return names.map((n) => `${n} ${item.year || ''}`.trim());
  if (want.kind === 'season') return names.map((n) => `${n} S${autoPad(want.season)}`);
  const q = names.map((n) => `${n} S${autoPad(want.season)}E${autoPad(want.episode)}`);
  if (item.anime && want.absolute) q.push(`${names[names.length - 1]} ${want.absolute}`);
  return q;
}
function autoIdQuery(ix, item, want) {
  const caps = ix.caps || {};
  if (item.type === 'movie') {
    const params = caps.movie || [];
    if (params.includes('tmdbid')) return { mode: 'movie', ids: { tmdbid: item.tmdbId } };
    if (params.includes('imdbid') && item.imdbId) return { mode: 'movie', ids: { imdbid: item.imdbId } };
    return null;
  }
  const params = caps.tv || [];
  const ep = want.kind === 'episode' ? { season: want.season, ep: want.episode } : want.kind === 'season' ? { season: want.season } : {};
  if (params.includes('tmdbid')) return { mode: 'tvsearch', ids: { tmdbid: item.tmdbId, ...ep } };
  if (params.includes('imdbid') && item.imdbId) return { mode: 'tvsearch', ids: { imdbid: item.imdbId, ...ep } };
  if (params.includes('tvdbid') && item.tvdbId) return { mode: 'tvsearch', ids: { tvdbid: item.tvdbId, ...ep } };
  return null;
}

async function autoSearch(item, want, { interactive = false } = {}) {
  const ixs = autoIndexers().filter((ix) => ix.enabled !== false && ix.search !== false);
  const found = new Map();
  const status = [];
  for (const ix of ixs) {
    let seen = 0;
    let error = null;
    let skipped = false;
    const tries = [];
    await idxCaps(ix);
    const byId = autoIdQuery(ix, item, want);
    const plan = [
      ...(byId ? [{ ...byId, label: `${byId.mode} ${Object.entries(byId.ids).map(([k, v]) => `${k}=${v}`).join(' ')}` }] : []),
      ...autoTextQueries(item, want).slice(0, interactive ? 3 : 2).map((q) => ({ mode: 'search', q, label: `« ${q} »` })),
    ];
    for (const step of plan) {
      const r = await idxQuery(ix, { q: step.q || '', cats: catsFor(ix, item), mode: step.mode, ids: step.ids || {} });
      tries.push({ query: step.label, count: r.items.length, error: r.error || null, skipped: Boolean(r.skipped), url: r.url || null });
      if (r.skipped) skipped = true;
      if (r.error) error = r.error;
      for (const rel of r.items) if (!found.has(rel.guid)) found.set(rel.guid, rel), seen++;
      // Une étape qui a donné des résultats suffit (sauf en recherche interactive : on montre tout)
      if (r.items.length && !interactive) break;
      if (r.error || r.skipped) break;
    }
    status.push({ id: ix.id, name: ix.name, count: seen, error, skipped, tries });
  }
  const scored = [...found.values()].map((rel) => autoScore(rel, item, want)).sort((a, b) => (a.rejected ? 1 : 0) - (b.rejected ? 1 : 0) || b.score - a.score);
  return { results: scored, status };
}

// ——— Clients de téléchargement ———
// rdt-client parle comme qBittorrent (même branchement que dans Radarr / Sonarr)
let rdtCookie = null;
async function rdtFetch(p2, init = {}, retry = true) {
  const c = autoCfg().rdt || {};
  if (!c.url) throw new Error('adresse de rdt-client manquante');
  const base = String(c.url).replace(/\/+$/, '');
  if (!rdtCookie) {
    const r = await fetch(`${base}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base },
      body: new URLSearchParams({ username: c.user || '', password: c.pass || '' }),
      signal: AbortSignal.timeout(15000),
    });
    const txt = await r.text();
    if (!r.ok || /fail/i.test(txt)) throw new Error('rdt-client refuse l’identifiant ou le mot de passe');
    rdtCookie = (r.headers.get('set-cookie') || '').split(';')[0] || 'SID=';
  }
  const r = await fetch(`${base}${p2}`, { ...init, headers: { ...(init.headers || {}), Cookie: rdtCookie, Referer: base }, signal: AbortSignal.timeout(30000) });
  if (r.status === 403 && retry) {
    rdtCookie = null;
    return rdtFetch(p2, init, false);
  }
  if (!r.ok) throw new Error(`rdt-client : HTTP ${r.status}`);
  return r;
}
const rdtCategory = () => (autoCfg().rdt && autoCfg().rdt.category) || 'lumio';

// qBittorrent (derrière le VPN Gluetun) : même API ; il partage (seed) après le téléchargement
let qbitCookie = null;
async function qbitFetch(p2, init = {}, retry = true) {
  const c = autoCfg().qbit || {};
  if (!c.url) throw new Error('adresse de qBittorrent manquante');
  const base = String(c.url).replace(/\/+$/, '');
  if (!qbitCookie) {
    const r = await fetch(`${base}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base },
      body: new URLSearchParams({ username: c.user || '', password: c.pass || '' }),
      signal: AbortSignal.timeout(15000),
    });
    const txt = await r.text();
    if (!r.ok || /fail/i.test(txt)) throw new Error(r.status === 403 ? 'qBittorrent a bloqué l’adresse après trop d’essais : attends quelques minutes' : 'qBittorrent refuse l’identifiant ou le mot de passe');
    qbitCookie = (r.headers.get('set-cookie') || '').split(';')[0] || 'SID=';
  }
  const r = await fetch(`${base}${p2}`, { ...init, headers: { ...(init.headers || {}), Cookie: qbitCookie, Referer: base }, signal: AbortSignal.timeout(30000) });
  if (r.status === 403 && retry) {
    qbitCookie = null;
    return qbitFetch(p2, init, false);
  }
  if (!r.ok) throw new Error(`qBittorrent : HTTP ${r.status}`);
  return r;
}
const qbitCategory = () => (autoCfg().qbit && autoCfg().qbit.category) || 'lumio';
const CLIENT_LABEL = { rdt: 'rdt-client', qbit: 'qBittorrent', alldebrid: 'AllDebrid', movix: 'Movix (AllDebrid)' };
const tcFetch = (kind, p2, init) => (kind === 'qbit' ? qbitFetch(p2, init) : rdtFetch(p2, init));
const tcCategory = (kind) => (kind === 'qbit' ? qbitCategory() : rdtCategory());
/** Client d'une version : celui choisi pour son indexeur, sinon celui par défaut. */
function autoClientFor(rel) {
  const c = autoCfg();
  const ix = autoIndexers().find((x) => x.id === rel.indexerId || x.name === rel.indexer);
  const ok = (k) => ['rdt', 'qbit', 'alldebrid'].includes(k);
  return ix && ok(ix.client) ? ix.client : ok(c.client) ? c.client : 'rdt';
}
// Règle des trackers privés (C411 : « 72 h de partage OU ratio 1 sur le torrent », sinon c'est un Hit & Run) :
// Lumio ne retire jamais un torrent avant, et prévient si on veut le supprimer à la main.
const HR_SEED_S = 72 * 3600;
const hrSafe = (seedTime, ratio) => (Number(seedTime) || 0) >= HR_SEED_S || (Number(ratio) || 0) >= 1;
const hrLeft = (seedTime) => Math.max(0, Math.ceil((HR_SEED_S - (Number(seedTime) || 0)) / 3600));
// Objectif de partage (seed) : ratio ou durée, le premier atteint
const autoSeed = () => ({ ratio: 1, days: 7, smart: true, summary: true, ...((autoCfg().seed) || {}) });

// Empreinte d'un .torrent (SHA-1 du dictionnaire « info »), pour suivre le téléchargement
function torrentHash(buf) {
  let i = 0;
  const skip = () => {
    const c = buf[i];
    if (c === 0x69) {
      i = buf.indexOf(0x65, i) + 1;
    } else if (c === 0x6c || c === 0x64) {
      i++;
      while (buf[i] !== 0x65) {
        if (c === 0x64) skip();
        skip();
      }
      i++;
    } else {
      const colon = buf.indexOf(0x3a, i);
      const len = Number(buf.slice(i, colon).toString());
      i = colon + 1 + len;
    }
  };
  if (buf[0] !== 0x64) return null;
  i = 1;
  while (i < buf.length && buf[i] !== 0x65) {
    const colon = buf.indexOf(0x3a, i);
    const len = Number(buf.slice(i, colon).toString());
    const key = buf.slice(colon + 1, colon + 1 + len).toString();
    i = colon + 1 + len;
    const start = i;
    skip();
    if (key === 'info') return crypto.createHash('sha1').update(buf.slice(start, i)).digest('hex');
  }
  return null;
}
function magnetHash(m) {
  const x = String(m).match(/xt=urn:btih:([a-z0-9]+)/i);
  if (!x) return null;
  const h = x[1];
  if (h.length === 40) return h.toLowerCase();
  if (h.length === 32) {
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of h.toUpperCase()) bits += abc.indexOf(ch).toString(2).padStart(5, '0');
    return bits.match(/.{4}/g).map((b) => parseInt(b, 2).toString(16)).join('');
  }
  return null;
}

async function fetchTorrent(rel) {
  if (/^magnet:/i.test(rel.link)) return { magnet: rel.link };
  let r;
  try {
    r = await autoHttp(rel.link, { timeout: 30000 });
  } catch (e) {
    if (rel.magnet) return { magnet: rel.magnet };
    throw new Error(`${rel.indexer} : .torrent injoignable (${netError(e)})`);
  }
  if (r.magnet) return { magnet: r.magnet };
  if (r.status === 401 || r.status === 403) throw new Error(`${rel.indexer} refuse le .torrent (HTTP ${r.status}) : clé ou quota`);
  if (r.status >= 400) throw new Error(`${rel.indexer} n’a pas donné le .torrent (HTTP ${r.status})`);
  const buf = r.buf;
  if (buf[0] !== 0x64) {
    if (rel.magnet) return { magnet: rel.magnet };
    throw new Error(`${rel.indexer} n’a pas donné un vrai .torrent (page d’erreur ou limite atteinte)`);
  }
  return { buf };
}

// ——— Garde du ratio : sous le seuil (1,20), le torrent du site est d'abord cherché dans le cache AllDebrid / TorBox ———
// Seule l'empreinte du torrent est envoyée (jamais le .torrent, qui porte la clé du compte) : en cache → fichier reçu sans
// rien compter sur le site ; pas en cache → torrent normal dans qBittorrent. Le fichier du cache est exactement celui du
// site : le torrent est ensuite ajouté par-dessus dans qBittorrent, vérifié, et il partage sans avoir rien téléchargé.
// Cache d'abord tant que le ratio du site n'est pas confortable (2,0) : un fichier venu du cache ne compte pas en téléchargement,
// et le seed par-dessus fait monter le ratio ; au-dessus, torrent du site directement
const autoGuard = () => ({ enabled: true, ...(autoCfg().guard || {}), ratio: 2.0 });
function autoGuardLow(rel) {
  const g = autoGuard();
  const ixId = rel.indexerId || (autoIndexers().find((x) => x.name === rel.indexer) || {}).id;
  if (!g.enabled || !ixId || rel.freeleech || autoSiteFree(ixId)) return false;
  const ratio = autoSiteRatio(ixId);
  return ratio != null && ratio < g.ratio;
}
/** Lecture d'un .torrent (bencode) → nom et fichiers (chemins et tailles), comme qBittorrent les attend sur le disque. */
function torrentLayout(buf) {
  try {
    let i = 0;
    const next = () => {
      const c = buf[i];
      if (c === 0x69) {
        const e = buf.indexOf(0x65, i);
        const n = Number(buf.slice(i + 1, e).toString());
        i = e + 1;
        return n;
      }
      if (c === 0x6c) {
        i++;
        const a = [];
        while (buf[i] !== 0x65) a.push(next());
        i++;
        return a;
      }
      if (c === 0x64) {
        i++;
        const o = {};
        while (buf[i] !== 0x65) {
          const k = next().toString();
          o[k] = next();
        }
        i++;
        return o;
      }
      const colon = buf.indexOf(0x3a, i);
      const len = Number(buf.slice(i, colon).toString());
      if (colon < 0 || !Number.isFinite(len)) throw new Error('bencode');
      i = colon + 1 + len;
      return buf.slice(colon + 1, i);
    };
    const info = next().info;
    if (!info || info['file tree']) return null; // torrents v2 : non gérés
    const clean = (b) => String(b).replace(/\.\.+/g, '_');
    const name = clean(info['name.utf-8'] || info.name || '');
    if (!name || /[\\/]/.test(name)) return null;
    if (!Array.isArray(info.files)) return { name, files: [{ rel: name, size: Number(info.length) || 0 }] };
    const files = info.files
      .filter((f) => !/p/.test(String(f.attr || '')) && Array.isArray(f['path.utf-8'] || f.path))
      .map((f) => ({ rel: [name, ...(f['path.utf-8'] || f.path).map(clean)].join('/'), size: Number(f.length) || 0 }))
      .filter((f) => !/(^|\/)\.pad\//.test(f.rel) && !/_____padding_file/.test(f.rel));
    return files.length ? { name, files } : null;
  } catch {
    return null;
  }
}
const TB_API = 'https://api.torbox.app/v1/api';
async function tb(pathname, { method = 'GET', query = {}, form = null, json = null } = {}) {
  const key = torboxKey();
  if (!key) throw new Error('clé TorBox non configurée');
  const qs = new URLSearchParams(query).toString();
  const init = { method, headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) };
  if (form) {
    init.body = new FormData();
    for (const [k, v] of Object.entries(form)) init.body.append(k, String(v));
  } else if (json) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  }
  const r = await fetch(`${TB_API}${pathname}${qs ? `?${qs}` : ''}`, init);
  const j = await r.json().catch(() => null);
  if (!j || j.success === false) throw new Error(`TorBox : ${(j && (j.detail || j.error)) || `HTTP ${r.status}`}`);
  return j.data;
}
/** Fichiers d'un torrent TorBox (« tbid:<id> ») avec un lien direct chacun. */
async function torboxFiles(id, job) {
  let t = null;
  for (let i = 0; i < 40 && !job.cancelled; i++) {
    const d = await tb('/torrents/mylist', { query: { id, bypass_cache: 'true' } });
    t = Array.isArray(d) ? d.find((x) => String(x.id) === String(id)) : d;
    if (t && t.download_finished && Array.isArray(t.files) && t.files.length) break;
    await sleep(3000);
  }
  if (!t || !t.download_finished) throw new Error('TorBox : le torrent n’est pas prêt');
  const out = [];
  for (const f of t.files) {
    const url = await tb('/torrents/requestdl', { query: { token: torboxKey(), torrent_id: id, file_id: f.id } });
    if (typeof url === 'string') out.push({ rel: f.name || f.short_name, direct: url, size: Number(f.size) || 0 });
  }
  return out;
}
/** Empreinte en cache ? Renvoie { via, link } (lien de téléchargement interne) ou null. Jamais d'erreur : sans cache, torrent normal. */
async function cacheByHash(hash) {
  if (secourDebridKey()) {
    try {
      const u = await ad('/v4/magnet/upload', { magnets: [`magnet:?xt=urn:btih:${hash}`] });
      const m = u.magnets && u.magnets[0];
      if (m && !m.error && m.ready) return { via: 'alldebrid', link: `adid:${m.id}` };
      if (m && m.id) await ad('/v4/magnet/delete', { id: m.id }).catch(() => {});
    } catch (e) {
      autoLog(`cache AllDebrid : ${e.message}`, 'warn');
    }
  }
  if (torboxKey()) {
    try {
      const d = await tb('/torrents/checkcached', { query: { hash, format: 'list', list_files: 'false' } });
      const hit = Array.isArray(d) ? d.some((x) => String(x.hash || '').toLowerCase() === hash) : Boolean(d && d[hash]);
      if (hit) {
        const c = await tb('/torrents/createtorrent', { method: 'POST', form: { magnet: `magnet:?xt=urn:btih:${hash}`, seed: 3, allow_zip: 'false' } });
        if (c && c.torrent_id) return { via: 'torbox', link: `tbid:${c.torrent_id}` };
      }
    } catch (e) {
      autoLog(`cache TorBox : ${e.message}`, 'warn');
    }
  }
  return null;
}
const OVER_DIR = path.join(DATA_DIR, 'seed-over');
const qbitLocalFolder = () => (autoCfg().qbit || {}).localFolder || 'downloads/qbit';
/** Fichier arrivé par le cache : le torrent du site est ajouté par-dessus dans qBittorrent (à l'arrêt, débit de réception
 *  bridé), vérifié, puis lancé seulement s'il est complet à 100 %. Renvoie 'wait', 'ok' (qBittorrent partage) ou 'plain'
 *  (fichier différent : torrent retiré, le fichier est rangé normalement, sans partage). */
async function seedOverStep(g) {
  const o = g.over;
  const drop = async (why) => {
    await qbitFetch('/api/v2/torrents/delete', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: o.hash, deleteFiles: 'false' }) }).catch(() => {});
    await fs.promises.unlink(o.torrent).catch(() => {});
    o.stage = 'plain';
    o.note = why;
    autoLog(`${g.title} : pas de partage par-dessus le cache (${why})`, 'warn');
    return 'plain';
  };
  const post = (p2, hashes, extra = {}) => qbitFetch(p2, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes, ...extra }) });
  try {
    if (!o.stage) {
      const qc = autoCfg().qbit || {};
      const fd = new FormData();
      fd.append('torrents', new Blob([await fs.promises.readFile(o.torrent)], { type: 'application/x-bittorrent' }), `${cleanName(g.release.title)}.torrent`);
      fd.append('category', qbitCategory());
      fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${o.root}`);
      fd.append('paused', 'true');
      fd.append('stopped', 'true');
      fd.append('dlLimit', '1024');
      fd.append('skip_checking', 'false');
      fd.append('contentLayout', 'Original');
      fd.append('root_folder', 'true');
      const r = await qbitFetch('/api/v2/torrents/add', { method: 'POST', body: fd });
      if (/fail/i.test(await r.text())) return drop('refusé par qBittorrent');
      o.stage = 'check';
      o.at = Date.now();
      return 'wait';
    }
    const list = await (await qbitFetch(`/api/v2/torrents/info?hashes=${o.hash}`)).json();
    const t = list[0];
    if (!t) return Date.now() - o.at > 3 * 60e3 ? drop('torrent absent de qBittorrent') : 'wait';
    const prog = Number(t.progress) || 0;
    if (/checking|moving|allocating/i.test(t.state || '')) return 'wait';
    if (!o.rechecked) {
      await post('/api/v2/torrents/recheck', o.hash);
      o.rechecked = Date.now();
      return 'wait';
    }
    if (Date.now() - o.rechecked < 20e3) return 'wait';
    if (prog >= 1 || (prog >= 0.99 && Number(t.amount_left) < 50e6)) {
      await post('/api/v2/torrents/setDownloadLimit', o.hash, { limit: '0' }).catch(() => {});
      await post('/api/v2/torrents/start', o.hash).catch(() => post('/api/v2/torrents/resume', o.hash).catch(() => {}));
      await fs.promises.unlink(o.torrent).catch(() => {});
      o.stage = 'seeding';
      return 'ok';
    }
    if (Date.now() - o.rechecked > 20 * 60e3 || /^(paused|stopped)DL$|missing|error/i.test(t.state || '')) return drop(`fichier vérifié à ${Math.round(prog * 100)} %`);
    return 'wait';
  } catch (e) {
    return Date.now() - (o.at || Date.now()) > 30 * 60e3 ? drop(`qBittorrent : ${e.message}`) : 'wait';
  }
}

/** Le téléchargement depuis le cache a échoué : le même torrent part normalement dans qBittorrent (rien n'est mis en liste noire). */
async function overFallback(g, why) {
  const o = g.over;
  const qc = autoCfg().qbit || {};
  const fd = new FormData();
  fd.append('torrents', new Blob([await fs.promises.readFile(o.torrent)], { type: 'application/x-bittorrent' }), `${cleanName(g.release.title)}.torrent`);
  fd.append('category', qbitCategory());
  fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${o.root}`);
  const r = await qbitFetch('/api/v2/torrents/add', { method: 'POST', body: fd });
  if (/fail/i.test(await r.text())) throw new Error('refusé par qBittorrent');
  await fs.promises.unlink(o.torrent).catch(() => {});
  g.client = 'qbit';
  g.hash = o.hash;
  g.route = { ...(g.route || {}), via: 'torrent', note: `cache en échec : ${why}` };
  delete g.over;
  delete g.jobId;
  g.lastMoveAt = Date.now();
  if (!g.release.freeleech && g.release.indexerId) {
    const day = new Date().toISOString().slice(0, 10);
    const st0 = (auto.dlStats[g.release.indexerId] = auto.dlStats[g.release.indexerId] || {});
    st0[day] = (st0[day] || 0) + (g.release.size || 0);
  }
  autoLog(`${g.title} : le cache a échoué (${why}), torrent normal envoyé à qBittorrent`, 'warn');
}

/** Envoie la release au client choisi ; renvoie les infos de suivi. */
async function autoSend(rel, item, grab) {
  const t = await fetchTorrent(rel);
  const client = autoDebridOnly() ? 'alldebrid' : autoClientFor(rel);
  const prefHit = (() => {
    const p0 = watchPreferOf(item);
    return Boolean(p0 && p0.guid === rel.guid);
  })();
  // 4K : toujours le cache AllDebrid / TorBox d'abord (gros fichiers), puis le torrent du site
  const uhdRel = autoParse(rel.title).resolution === 2160 || isUhd(item);
  if (client === 'qbit' && (autoGuardLow(rel) || prefHit || itemFamily(item) || uhdRel)) {
    grab.route = { low: true, ratio: Math.round((autoSiteRatio(rel.indexerId) || 0) * 100) / 100, via: 'torrent' };
    const why0 = uhdRel ? 'fichier 4K' : itemFamily(item) ? 'demande de la famille' : prefHit ? 'regardé en streaming' : `ratio ${grab.route.ratio} sous ${autoGuard().ratio}`;
    const qc0 = autoCfg().qbit || {};
    const dest0 = autoResolveFolder(item.type === 'movie' ? 'radarr' : 'sonarr', item.folderPath);
    const hash0 = t.buf ? torrentHash(t.buf) : null;
    const layout = t.buf ? torrentLayout(t.buf) : null;
    let known = false;
    if (hash0) known = (await (await qbitFetch(`/api/v2/torrents/info?hashes=${hash0}`)).json().catch(() => [])).length > 0;
    if (hash0 && layout && dest0 && qc0.perDisk !== false && !known) {
      const hit = await cacheByHash(hash0);
      if (hit) {
        await fs.promises.mkdir(OVER_DIR, { recursive: true });
        const tf = path.join(OVER_DIR, `${grab.id}.torrent`);
        await fs.promises.writeFile(tf, t.buf);
        const job = {
          id: crypto.randomBytes(5).toString('hex'),
          link: hit.link,
          root: dest0.root,
          folder: qbitLocalFolder(),
          layout: layout.files,
          status: 'queued',
          quiet: true,
          auto: true,
          name: rel.title,
          size: 0,
          done: 0,
          speed: 0,
          token: null,
          createdAt: new Date().toISOString(),
          by: 'Lumio Auto',
        };
        downloads.push(job);
        runDownload(job);
        grab.client = 'alldebrid';
        grab.jobId = job.id;
        grab.over = { via: hit.via, hash: hash0, name: layout.name, root: dest0.root, folder: job.folder, torrent: tf };
        grab.route.via = hit.via;
        autoLog(`${item.title} : en cache ${hit.via === 'torbox' ? 'TorBox' : 'AllDebrid'} (${why0}), rien de compté sur ${rel.indexer}`);
        return;
      }
      autoLog(`${item.title} : pas en cache (${why0}), torrent ${rel.indexer} normal`);
    }
  }
  if (client === 'rdt' || client === 'qbit') {
    const fd = new FormData();
    if (t.buf) fd.append('torrents', new Blob([t.buf], { type: 'application/x-bittorrent' }), `${cleanName(rel.title)}.torrent`);
    else fd.append('urls', t.magnet);
    fd.append('category', tcCategory(client));
    if (client === 'qbit') {
      // Un dossier de téléchargement par disque (/downloads/<disque>) : le fichier arrive sur le disque de sa
      // bibliothèque, et le lien dur marche (sinon c'est une copie le temps du partage)
      const dest = autoResolveFolder(item.type === 'movie' ? 'radarr' : 'sonarr', item.folderPath);
      const qc = autoCfg().qbit || {};
      if (dest && qc.perDisk !== false) fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${dest.root}`);
    }
    const r = await tcFetch(client, '/api/v2/torrents/add', { method: 'POST', body: fd });
    const txt = await r.text();
    if (/fail/i.test(txt)) throw new Error(`${CLIENT_LABEL[client]} a refusé le torrent`);
    grab.client = client;
    grab.hash = (t.buf ? torrentHash(t.buf) : magnetHash(t.magnet)) || rel.hash || null;
    return;
  }
  // AllDebrid direct (comme Lumio Secour) : téléchargé dans un dossier caché du disque, puis rangé
  const dest = autoResolveFolder(item.type === 'movie' ? 'radarr' : 'sonarr', item.folderPath);
  if (!dest) throw new Error('aucun dossier de destination');
  let link;
  let up;
  if (t.buf) up = await uploadTorrentFile(`${cleanName(rel.title)}.torrent`, t.buf);
  else {
    const u = await ad('/v4/magnet/upload', { magnets: [t.magnet] });
    const m = u.magnets && u.magnets[0];
    if (!m || m.error) throw new Error(`AllDebrid : ${(m && m.error && m.error.message) || 'magnet refusé'}`);
    up = { id: m.id, ready: Boolean(m.ready) };
  }
  // Mode AllDebrid (interrupteur éteint) : seulement ce qu'AllDebrid a déjà en cache (instantané, rien côté tracker)
  if (autoDebridOnly() && !up.ready) {
    await ad('/v4/magnet/delete', { id: up.id }).catch(() => {});
    throw Object.assign(new Error('pas en cache AllDebrid'), { notCached: true });
  }
  link = `adid:${up.id}`;
  const job = {
    id: crypto.randomBytes(5).toString('hex'),
    link,
    root: dest.root,
    folder: `.lumio-auto/${grab.id}`,
    status: 'queued',
    quiet: true,
    auto: true,
    name: rel.title,
    size: 0,
    done: 0,
    speed: 0,
    token: null,
    createdAt: new Date().toISOString(),
    by: 'Lumio Auto',
  };
  downloads.push(job);
  runDownload(job);
  grab.client = 'alldebrid';
  grab.jobId = job.id;
}

/** Envoie la meilleure version ; en mode AllDebrid, essaie les suivantes tant qu'elles ne sont pas en cache. */
async function autoTryGrab(item, results, want) {
  let ok = results.filter((r) => !r.rejected).slice(0, autoDebridOnly() ? 6 : 1);
  // Titre regardé en streaming : exactement la même version (même un pack de saison), elle est dans le cache
  const pref = watchPreferOf(item);
  const same = pref ? results.find((r) => r.guid === pref.guid && (!r.rejected || r.reasons.every((x) => /^pack de saison/.test(x)))) : null;
  if (same) ok = [same, ...ok.filter((r) => r !== same)];
  for (const r of ok) {
    try {
      await autoGrab(item, r, want);
      return true;
    } catch (e) {
      if (!e.notCached) return false;
    }
  }
  return false;
}
const autoDlToday = (ixId) => ((auto.dlStats[ixId] || {})[new Date().toISOString().slice(0, 10)] || 0);
async function autoGrab(item, rel, want, by = 'auto') {
  const grab = {
    id: autoId(),
    itemId: item.id,
    title: item.title,
    release: { title: rel.title, size: rel.size, indexer: rel.indexer, indexerId: rel.indexerId, freeleech: Boolean(rel.freeleech), guid: rel.guid, seeders: rel.seeders },
    episodes: item.type === 'movie' ? ['movie'] : want.kind === 'season' ? (want.episodes || []).map((e) => `${want.season}:${e}`) : episodesOf(rel, want),
    want,
    state: 'sent',
    progress: 0,
    startedAt: new Date().toISOString(),
    by,
  };
  try {
    await autoSend(rel, item, grab);
  } catch (e) {
    if (e.notCached) {
      item.notCached = item.notCached || {};
      item.notCached[rel.guid] = Date.now();
      throw e;
    }
    autoBlock(rel, `envoi impossible : ${e.message}`);
    autoEvent(item, 'failed', `Envoi impossible : ${e.message}`);
    autoLog(`${item.title} : envoi impossible (${e.message})`, 'error');
    throw e;
  }
  auto.grabs.unshift(grab);
  if (!rel.freeleech && rel.indexerId && grab.client !== 'alldebrid') {
    const day = new Date().toISOString().slice(0, 10);
    const st0 = (auto.dlStats[rel.indexerId] = auto.dlStats[rel.indexerId] || {});
    st0[day] = (st0[day] || 0) + (rel.size || 0);
    for (const d of Object.keys(st0)) if (d < new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10)) delete st0[d];
  }
  if (auto.grabs.length > 200) auto.grabs.length = 200;
  item.needsChoice = false;
  autoEvent(item, 'sent', `${want.upgrade ? 'Version H.265 plus légère trouvée, elle remplacera l’ancienne. ' : ''}Envoyé à ${CLIENT_LABEL[grab.client] || grab.client} : ${rel.title}`, { indexer: rel.indexer, size: rel.size, by });
  autoSave();
  autoLog(`${item.title} : ${rel.title} envoyé à ${CLIENT_LABEL[grab.client] || grab.client} (${rel.indexer})`);
  notify({ title: '⬇️ Lumio Auto', message: `${item.title} · ${rel.title}`, tags: ['arrow_down'], click: 'lumio://activity' });
  return grab;
}
function episodesOf(rel, want) {
  const p = autoParse(rel.title);
  if (p.episode != null && p.season != null) {
    const out = [];
    for (let e = p.episode; e <= p.episodeEnd; e++) out.push(`${p.season}:${e}`);
    return out;
  }
  return [`${want.season}:${want.episode}`];
}
function autoBlock(rel, reason = null) {
  for (const key of [rel.guid, rel.hash].filter(Boolean))
    if (!auto.blocked.some((b) => blockKey(b) === key)) auto.blocked.unshift({ key, title: rel.title, indexer: rel.indexer || null, reason, at: new Date().toISOString() });
  if (auto.blocked.length > 500) auto.blocked.length = 500;
  autoSave();
}

// ——— Suivi des téléchargements et import ———
const VIDEO_EXT = /\.(mkv|mp4|avi|m4v|ts|mov|wmv)$/i;
const SUB_EXT = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
function listFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) out.push(dir);
    return out;
  }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(f, out);
    else out.push(f);
  }
  return out;
}
/** Chemin rdt-client → chemin vu par Lumio (« /data/downloads/lumio/X » → « /media/jellyfin3/downloads/lumio/X »). */
function rdtLocalPath(remote, name, kind = 'rdt') {
  const c = autoCfg()[kind] || {};
  const tries = [];
  if (remote) {
    const from = String(c.remotePath || (kind === 'qbit' ? '/downloads' : '/data/downloads')).replace(/\/+$/, '');
    // qBittorrent : /downloads/<disque>/X → <disque>/<dossier>/X
    if (kind === 'qbit' && remote.startsWith(from + '/')) {
      const [disk, ...rest] = remote.slice(from.length + 1).split('/');
      if (disks().some((d) => d.name === disk)) {
        try {
          tries.push(safePath(disk, path.join(c.localFolder || 'downloads/qbit', ...rest)).full);
        } catch {}
      }
    }
    if (c.localRoot && remote.startsWith(from)) {
      try {
        tries.push(safePath(c.localRoot, path.join(c.localFolder || '', remote.slice(from.length))).full);
      } catch {}
    }
    tries.push(remote);
  }
  // Dernier recours : le nom du torrent dans le dossier des téléchargements
  if (c.localRoot && name) {
    try {
      const base = safePath(c.localRoot, c.localFolder || '').full;
      tries.push(path.join(base, tcCategory(kind), name), path.join(base, name));
    } catch {}
  }
  return tries.find((p2) => fs.existsSync(p2)) || null;
}

const autoPad = (n) => String(n).padStart(2, '0');
const safeFile = (n) => String(n).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.+$/, '');

/** qBittorrent : lien dur (le même fichier à deux endroits, sans place en plus) pour continuer à partager ; copie si impossible. */
async function linkFile(src, dest) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) await fs.promises.unlink(dest).catch(() => {});
  try {
    await fs.promises.link(src, dest);
  } catch {
    await fs.promises.copyFile(src, dest);
  }
}
async function moveFile(src, dest) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) await fs.promises.unlink(dest).catch(() => {});
  try {
    await fs.promises.rename(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.promises.copyFile(src, dest);
    await fs.promises.unlink(src).catch(() => {});
  }
}

/** Dossier de la série dans la bibliothèque : celui que Jellyfin connaît déjà, sinon un nouveau. */
async function seriesDir(item) {
  const { jf } = await jfSeriesEpisodes(item);
  const known = jf && jf.path ? localPath(jf.path) : null;
  if (known) return known;
  const dest = autoResolveFolder('sonarr', item.folderPath);
  if (!dest) throw new Error('aucun dossier pour les séries');
  return path.join(dest.path, safeFile(`${item.title}${item.year ? ` (${item.year})` : ''} [tmdbid-${item.tmdbId}]`));
}
function seasonDir(base, n) {
  try {
    const hit = fs.readdirSync(base, { withFileTypes: true }).find((e) => e.isDirectory() && new RegExp(`^(season|saison)\\s*0*${n}$`, 'i').test(e.name.trim()));
    if (hit) return path.join(base, hit.name);
  } catch {}
  return path.join(base, `Season ${autoPad(n)}`);
}

const is4kRelease = (grab, file) => autoParse(grab.release.title).resolution === 2160 || /(2160p|\b4k\b|\buhd\b)/i.test(path.basename(String(file || '')));
/** Nom du fichier à ranger, en gardant les deux versions : la 4K s'appelle « <nom> - 2160p », et dès qu'une 4K est là, l'autre
 *  version s'appelle « <nom> - 1080p » (le fichier sans étiquette est renommé). Une version du même type est remplacée. */
function versionTarget(dir, label, plain, ext, is4k) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => VIDEO_EXT.test(f) && (f.startsWith(`${plain}.`) || f.startsWith(`${label}.`) || f.startsWith(`${plain} - `) || f.startsWith(`${label} - `)));
  } catch {}
  const k4 = (f) => / - 2160p\.[^.]+$/.test(f);
  const del = (f) => {
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {}
  };
  if (is4k) {
    for (const f of files) {
      if (k4(f)) del(f); // ancienne 4K remplacée
      else if (!/ - 1080p\.[^.]+$/.test(f)) {
        // version sans étiquette → « - 1080p »
        const to = `${label} - 1080p${path.extname(f)}`;
        try {
          if (fs.existsSync(path.join(dir, to))) del(f);
          else fs.renameSync(path.join(dir, f), path.join(dir, to));
        } catch {}
      }
    }
    return `${label} - 2160p${ext}`;
  }
  const has4k = files.some(k4);
  const target = has4k ? `${label} - 1080p${ext}` : `${plain}${ext}`;
  for (const f of files) if (!k4(f) && f !== target) del(f); // remplacement de la version normale
  return target;
}
async function autoImport(grab, srcPath) {
  // qBittorrent : le fichier reste en place pour le partage, la bibliothèque reçoit un lien dur
  const place = grab.client === 'qbit' ? linkFile : moveFile;
  const item = auto.items.find((i) => i.id === grab.itemId);
  if (!item) throw new Error('titre retiré de Lumio Auto');
  const files = listFiles(srcPath);
  const videos = files.filter((f) => VIDEO_EXT.test(f) && !/\bsample\b/i.test(path.basename(f)) && fs.statSync(f).size > 30e6);
  if (!videos.length) throw new Error('aucune vidéo dans le téléchargement');
  const done = [];
  if (item.type === 'movie') {
    const dest = autoResolveFolder('radarr', item.folderPath);
    if (!dest) throw new Error('aucun dossier pour les films');
    const main = videos.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    const base = safeFile(`${item.title}${item.year ? ` (${item.year})` : ''}`);
    const folder = `${base} [tmdbid-${item.tmdbId}]`;
    const dir = path.join(dest.path, folder);
    // Plusieurs versions (Jellyfin) : « <dossier> - 2160p » et « <dossier> - 1080p » dans le même dossier
    const target = versionTarget(dir, folder, base, path.extname(main), is4kRelease(grab, main));
    await place(main, path.join(dir, target));
    for (const s of files.filter((f) => SUB_EXT.test(f))) await place(s, path.join(dir, `${base}.${path.basename(s).split('.').slice(-2).join('.')}`)).catch(() => {});
    done.push('movie');
  } else {
    const base = await seriesDir(item);
    const counts = Object.entries((item.meta && item.meta.seasons) || {}).sort((a, b) => a[0] - b[0]);
    for (const v of videos) {
      const p = autoParse(path.basename(v));
      let season = p.season;
      let ep = p.episode;
      let epEnd = p.episodeEnd;
      if (ep == null && p.absolute != null) {
        // Numérotation absolue (animés) → saison / épisode d'après TMDB
        let left = p.absolute;
        for (const [n, eps] of counts) {
          if (left <= eps.length) {
            season = Number(n);
            ep = epEnd = left;
            break;
          }
          left -= eps.length;
        }
      }
      if (season == null && grab.want && grab.want.season != null) season = grab.want.season;
      if (ep == null) {
        const m = path.basename(v).match(/(?:\bE|\bEp(?:isode)?\s?|\s-\s)(\d{1,3})\b/i);
        if (m) ep = epEnd = Number(m[1]);
      }
      // Lien Movix : il a été cherché pour cet épisode précis, quel que soit le nom du fichier
      if (grab.client === 'movix' && grab.want && grab.want.kind === 'episode' && videos.length === 1) (season = grab.want.season), (ep = epEnd = grab.want.episode);
      if (season == null || ep == null) continue;
      const tag = `S${autoPad(season)}E${autoPad(ep)}${epEnd > ep ? `-E${autoPad(epEnd)}` : ''}`;
      const name = safeFile(`${item.title} - ${tag}`);
      const dir = seasonDir(base, season);
      const target = versionTarget(dir, name, name, path.extname(v), is4kRelease(grab, v));
      await place(v, path.join(dir, target));
      const stem = path.basename(v, path.extname(v));
      for (const s of files.filter((f) => SUB_EXT.test(f) && path.basename(f).startsWith(stem))) await place(s, path.join(dir, `${name}${path.basename(s).slice(stem.length)}`)).catch(() => {});
      for (let e = ep; e <= epEnd; e++) done.push(`${season}:${e}`);
    }
    if (!done.length) throw new Error('aucun épisode reconnu dans le téléchargement');
  }
  const key = autoItemKey(item.type, item.tmdbId);
  auto.have[key] = [...new Set([...(auto.have[key] || []), ...done])];
  if (is4kRelease(grab, videos[0])) auto.have4k[key] = [...new Set([...(auto.have4k[key] || []), ...done])];
  const codec = autoParse(grab.release.title).codec || null;
  const hc = (auto.haveCodec[key] = auto.haveCodec[key] || {});
  for (const d of done) hc[d] = { c: codec, at: Date.now() };
  autoSave();
  const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
  if (token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
  library = null;
  return done;
}

async function autoCleanup(grab, srcPath) {
  try {
    if ((grab.client === 'rdt' || grab.client === 'qbit') && grab.hash)
      await tcFetch(grab.client, '/api/v2/torrents/delete', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: grab.hash, deleteFiles: 'true' }) });
  } catch {}
  try {
    if (['alldebrid', 'movix'].includes(grab.client) && srcPath && srcPath.includes(`${path.sep}.lumio-auto${path.sep}`)) await fs.promises.rm(srcPath, { recursive: true, force: true });
    if (grab.client === 'alldebrid' && grab.over) {
      await fs.promises.rm(path.join(safePath(grab.over.root, grab.over.folder).full, grab.over.name), { recursive: true, force: true });
      await fs.promises.unlink(grab.over.torrent).catch(() => {});
    }
  } catch {}
}

// États qBittorrent renvoyés par rdt-client, en clair
const RDT_STATES = {
  metaDL: 'récupération des infos',
  queuedDL: 'en file d’attente',
  stalledDL: 'bloqué : pas de source',
  pausedDL: 'en pause',
  stoppedDL: 'en pause',
  checkingDL: 'vérification',
  allocating: 'préparation',
  downloading: 'téléchargement',
  forcedDL: 'téléchargement (forcé)',
  moving: 'déplacement',
  error: 'erreur',
  missingFiles: 'fichiers manquants',
  uploading: 'terminé',
  stalledUP: 'terminé',
  pausedUP: 'terminé',
  stoppedUP: 'terminé',
  queuedUP: 'terminé',
  forcedUP: 'terminé',
};
let autoTicking = false;
async function autoProgressTick() {
  if (autoTicking) return; // tourne même en pause : on finit et range ce qui est déjà lancé
  autoTicking = true;
  try {
    const active = auto.grabs.filter((g) => ['sent', 'downloading'].includes(g.state));
    const lists = {};
    for (const kind of ['rdt', 'qbit'])
      if (active.some((g) => g.client === kind)) {
        try {
          lists[kind] = await (await tcFetch(kind, `/api/v2/torrents/info?category=${encodeURIComponent(tcCategory(kind))}`)).json();
        } catch (e) {
          autoLog(`${CLIENT_LABEL[kind]} injoignable (${e.message})`, 'error');
        }
      }
    for (const g of active) {
      let src = null;
      let finished = false;
      let failed = null;
      if (g.paused) continue;
      if (g.client === 'rdt' || g.client === 'qbit') {
        const rdtList = lists[g.client];
        if (!rdtList) continue;
        const t = rdtList.find((x) => (g.hash && x.hash && x.hash.toLowerCase() === g.hash) || x.name === g.release.title);
        if (!t) {
          if (Date.now() - Date.parse(g.startedAt) > 15 * 60e3) failed = `disparu de ${CLIENT_LABEL[g.client]}`;
        } else {
          g.hash = g.hash || (t.hash || '').toLowerCase();
          g.progress = Math.round((Number(t.progress) || 0) * 100);
          g.speed = Number(t.dlspeed) || 0;
          g.size = Number(t.size || t.total_size) || g.release.size || 0;
          g.downloaded = Number(t.downloaded || t.completed) || Math.round((g.size || 0) * (Number(t.progress) || 0));
          g.eta = Number(t.eta) > 0 && Number(t.eta) < 8640000 ? Number(t.eta) : g.speed > 0 && g.size ? Math.round((g.size - g.downloaded) / g.speed) : null;
          g.clientState = t.state || null;
          g.seeders = Number(t.num_complete) || 0;
          g.leechers = Number(t.num_incomplete) || 0;
          if (/^(paused|stopped)DL$/i.test(t.state || '')) g.lastMoveAt = Date.now();
          g.statusText = RDT_STATES[t.state] || (Number(t.progress) >= 1 ? 'terminé, en attente du rangement' : 'téléchargement');
          g.state = 'downloading';
          if (/error|missing/i.test(t.state || '')) failed = `${CLIENT_LABEL[g.client]} : ${t.state}`;
          else if (Number(t.progress) >= 1 && !/^(downloading|metaDL|forcedMetaDL|queuedDL|stalledDL|checkingDL|allocating|pausedDL|stoppedDL|forcedDL|moving)$/i.test(t.state || '')) {
            src = rdtLocalPath(t.content_path || (t.save_path && path.join(t.save_path, t.name)), t.name, g.client);
            if (src) finished = true;
            else if (!g.missingSince) g.missingSince = Date.now();
            else if (Date.now() - g.missingSince > 30 * 60e3) failed = `fichiers introuvables (vérifie les chemins ${CLIENT_LABEL[g.client]} dans les réglages)`;
          }
        }
      } else {
        const job = downloads.find((d) => d.id === g.jobId);
        if (!job) failed = 'téléchargement AllDebrid perdu';
        else {
          g.state = 'downloading';
          g.progress = job.size ? Math.round((job.done / job.size) * 100) : 0;
          g.speed = job.speed || 0;
          g.size = job.size || g.release.size || 0;
          g.downloaded = job.done || 0;
          g.eta = g.speed > 0 && job.size ? Math.round((job.size - job.done) / g.speed) : null;
          g.clientState = job.status;
          g.statusText = { queued: 'en file d’attente', debrid: job.via === 'torbox' ? 'préparation TorBox' : 'débridage AllDebrid', downloading: g.over ? 'téléchargement depuis le cache' : 'téléchargement' }[job.status] || job.status;
          if (job.status === 'done' && g.over && g.over.stage !== 'plain') {
            g.statusText = 'vérification avant le partage';
            g.progress = 100;
            const step = await seedOverStep(g);
            if (step === 'ok') {
              // qBittorrent prend la suite : import par lien dur au prochain passage, puis partage
              g.client = 'qbit';
              g.hash = g.over.hash;
              g.lastMoveAt = Date.now();
              autoLog(`${g.title} : fichier du cache vérifié à 100 %, partage lancé sans téléchargement`);
              continue;
            }
            if (step === 'wait') {
              g.lastMoveAt = Date.now();
              continue;
            }
          }
          if (job.status === 'done') {
            finished = true;
            src = g.over ? path.join(safePath(job.root, job.folder).full, g.over.name) : safePath(job.root, job.folder).full;
          } else if (['error', 'cancelled'].includes(job.status)) failed = job.error || 'échec AllDebrid';
        }
        if (failed && g.over && job && job.status !== 'cancelled') {
          try {
            await overFallback(g, failed);
            continue;
          } catch (e) {
            failed = `${failed} ; torrent normal impossible (${e.message})`;
          }
        }
      }
      // Bloqué trop longtemps sans avancer : on abandonne et on cherche une autre version
      if (!finished && !failed && g.state === 'downloading') {
        if (g.progress !== g.lastProgress) (g.lastProgress = g.progress), (g.lastMoveAt = Date.now());
        else if (Date.now() - (g.lastMoveAt || Date.parse(g.startedAt)) > 8 * 3600e3) failed = 'bloqué depuis 8 h';
      }
      if (failed) {
        g.state = 'failed';
        g.error = failed;
        autoBlock(g.release, failed);
        await autoCleanup(g, null);
        autoLog(`${g.title} : échec (${failed}), une autre version sera cherchée`, 'error');
        const item = auto.items.find((i) => i.id === g.itemId);
        autoEvent(item, 'failed', `Téléchargement en échec : ${failed}. Version mise en liste noire, une autre sera cherchée.`);
        if (item) item.nextSearch = Date.now() + 5 * 60e3;
        continue;
      }
      if (finished) {
        g.state = 'importing';
        autoSave();
        try {
          const done = await autoImport(g, src);
          g.state = 'done';
          g.progress = 100;
          g.doneAt = new Date().toISOString();
          if (g.client === 'qbit') {
            g.seeding = true;
            g.seedSince = Date.now();
          } else await autoCleanup(g, src);
          autoLog(`${g.title} : importé (${done.includes('movie') ? 'film' : done.length + ' épisode(s)'})`);
          autoEvent(auto.items.find((i) => i.id === g.itemId), 'imported', `Rangé dans la bibliothèque (${done.includes('movie') ? 'film' : done.length + ' épisode(s)'})`);
          notify({ title: '✅ Lumio Auto · importé', message: g.title, tags: ['white_check_mark'], click: 'lumio://activity' });
          autoCompleteRequests();
          libraryAt = 0; // la prochaine lecture de la bibliothèque repart de Jellyfin
          // Une place se libère (un téléchargement à la fois) : l'épisode suivant part tout de suite, sans attendre 15 min
          const nextIt = auto.items.find((i) => i.id === g.itemId);
          if (nextIt) nextIt.nextSearch = 0;
          setTimeout(() => autoSearchTick().catch(() => {}), 5000);
        } catch (e) {
          g.state = 'failed';
          g.error = `import : ${e.message}`;
          g.importSrc = src;
          autoLog(`${g.title} : import impossible (${e.message})`, 'error');
          autoEvent(auto.items.find((i) => i.id === g.itemId), 'failed', `Rangement impossible : ${e.message}`);
        }
      }
    }
    autoSave();
  } finally {
    autoTicking = false;
  }
}

/** Demandes passées par Lumio Auto : « Terminée » quand tout ce qui était demandé est arrivé. */
async function autoCompleteRequests() {
  let changed = false;
  for (const r of requests) {
    if (r.via !== 'auto' || r.status !== RequestStatus.APPROVED) continue;
    const item = findItem(r.type === 'movie' ? 'movie' : 'tv', r.tmdbId);
    if (!item) continue;
    const wanted = await autoWanted(item).catch(() => null);
    const busy = auto.grabs.some((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state));
    const relevant = (wanted || []).filter((w) => item.type === 'movie' || (r.seasons || []).includes(w.season));
    const ready = item.type === 'movie' ? item.meta && item.meta.available : true;
    if (wanted && ready && !busy && !relevant.length) {
      r.status = RequestStatus.COMPLETED;
      r.completedAt = new Date().toISOString();
      changed = true;
      notify({ title: 'Disponible dans Jellyfin', message: `${r.title} · demandé par ${r.requestedBy.name}`, tags: ['tada'], image: r.poster });
      notifyFamily({ title: '🎉 Disponible', message: `${r.title} est prêt à regarder`, tags: ['tada'], image: r.poster, click: 'lumio://' });
    }
  }
  if (changed) saveRequests();
}

// Historique d'un titre (comme l'onglet « Historique » de Radarr / Sonarr), affiché dans l'appli
function autoEvent(item, type, msg, extra = {}) {
  if (!item) return;
  item.events = item.events || [];
  item.events.unshift({ at: new Date().toISOString(), type, msg: String(msg).slice(0, 300), ...extra });
  if (item.events.length > 40) item.events.length = 40;
}

// Compte rendu d'une recherche (affiché dans l'appli et dans le journal)
const wantLabel = (w) => (w.kind === 'movie' ? 'film' : w.kind === 'season' ? `saison ${w.season} complète` : `S${autoPad(w.season)}E${autoPad(w.episode)}`);
function autoReport(item, want, res) {
  const kept = res.results.filter((r) => !r.rejected);
  const reasons = {};
  for (const r of res.results) if (r.rejected) reasons[r.rejected.replace(/[\d.,]+ Go \(max[^)]*\)/, 'trop lourd')] = (reasons[r.rejected.replace(/[\d.,]+ Go \(max[^)]*\)/, 'trop lourd')] || 0) + 1;
  const top = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${n} ${k}`);
  item.lastReport = {
    at: new Date().toISOString(),
    want: wantLabel(want),
    total: res.results.length,
    kept: kept.length,
    best: kept[0] ? kept[0].title : null,
    // Sources / téléchargeurs de la meilleure version trouvée (pastille des affiches, admin)
    swarm: (kept[0] || res.results[0]) ? { s: (kept[0] || res.results[0]).seeders ?? null, l: (kept[0] || res.results[0]).leechers ?? null } : null,
    sites: res.status.map((x) => ({ name: x.name, count: x.count, error: x.error || null, skipped: Boolean(x.skipped), tries: x.tries || [] })),
    reasons: top,
  };
  autoEvent(
    item,
    kept.length ? 'found' : 'none',
    `Recherche ${wantLabel(want)} : ${res.results.length} résultat(s)${kept.length ? `, ${kept.length} acceptable(s)` : top.length ? ` — écartés : ${top.join(', ')}` : ''}`,
    { sites: item.lastReport.sites.map((x) => ({ name: x.name, count: x.count, error: x.error })) }
  );
  const sites = res.status.map((x) => `${x.name} ${x.error ? `erreur (${x.error})` : x.skipped ? 'limite atteinte' : x.count}`).join(', ');
  autoLog(
    `${item.title} · ${wantLabel(want)} : ${res.results.length} trouvé(s) [${sites || 'aucun indexeur'}]${kept.length ? ` → ${kept[0].title}` : res.results.length ? ` → rien de bon (${top.join(', ')})` : ''}`,
    kept.length ? 'info' : 'warn'
  );
}

// ——— Recherche automatique de ce qui manque ———
let autoSearching = false;
async function autoSearchTick(force = false) {
  if (!autoActive() || autoSearching) return;
  autoSearching = true;
  try {
    const pf = autoProfile();
    const active = () => auto.grabs.filter((g) => ['sent', 'downloading', 'importing'].includes(g.state)).length;
    let searches = 0;
    for (const item of [...auto.items].sort((a, b) => (a.nextSearch || 0) - (b.nextSearch || 0))) {
      if (active() >= pf.maxActive) break;
      if (!force && (item.nextSearch || 0) > Date.now()) continue;
      if (item.paused) continue;
      if (searches >= 6) break; // les sites limitent le nombre de recherches
      try {
        await autoMeta(item);
      } catch (e) {
        item.note = `TMDB : ${e.message}`;
        continue;
      }
      let wanted = await autoWanted(item);
      let upgrading = false;
      if (!wanted.length) {
        const up = autoUpgradeWants(item, pf);
        if (up.length && (force || (item.nextUpgrade || 0) <= Date.now())) {
          wanted = up;
          upgrading = true;
          item.nextUpgrade = Date.now() + 24 * 3600e3;
        } else {
          item.needsChoice = false; // pas encore sorti ou complet : rien à choisir
          const dl = auto.grabs.some((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state));
          item.note = dl ? 'téléchargement en cours' : item.type === 'movie' && !(item.meta && item.meta.available) ? `pas encore sorti${item.meta && item.meta.availableFrom ? ` (prévu le ${item.meta.availableFrom})` : ''}` : up.length ? 'complet · une version H.265 plus légère est guettée' : 'rien ne manque';
          item.nextSearch = Date.now() + 6 * 3600e3;
          continue;
        }
      }
      let grabbed = false;
      let anyResult = false; // au moins une version trouvée sur un site (sinon : rien à choisir, on attend)
      let waitUntil = 0;
      let quotaWait = false;
      let notCachedAll = false;
      for (const w of wanted) {
        const u = autoWaitH265(item, w, pf);
        if (u) (w.h265Only = true), (waitUntil = Math.max(waitUntil, u));
      }
      // Une saison complète manquante : le pack d'abord, sinon les épisodes un par un
      for (const want of wanted.slice(0, 4)) {
        if (active() >= pf.maxActive) break;
        searches++;
        item.searching = wantLabel(want);
        const res1 = await autoSearch(item, want);
        autoReport(item, want, res1);
        const results = res1.results;
        if (results.length) anyResult = true;
        let best = results.find((r) => !r.rejected);
        // Une bonne version existe, mais le quota du jour du tracker est atteint : on attend demain (pas de choix à faire)
        if (!best && results.some((r) => r.reasons.length && r.reasons.every((x) => x.startsWith('quota du jour')))) quotaWait = true;
        if (!best && want.kind === 'season' && !want.upgrade) {
          // Pas de pack : on passe aux épisodes de cette saison
          for (const e of want.episodes.slice(0, 3)) {
            const w2 = { kind: 'episode', season: want.season, episode: e, h265Only: want.h265Only };
            item.searching = wantLabel(w2);
            const r2 = await autoSearch(item, w2);
            autoReport(item, w2, r2);
            searches++;
            if (r2.results.some((r) => !r.rejected)) {
              grabbed = await autoTryGrab(item, r2.results, w2);
              if (grabbed) break;
              if (autoDebridOnly()) notCachedAll = true;
            }
          }
          continue;
        }
        if (best) {
          const ok = await autoTryGrab(item, results, want);
          if (ok) grabbed = true;
          else if (autoDebridOnly()) notCachedAll = true;
        }
        if (grabbed && want.kind === 'movie') break;
      }
      item.searching = null;
      // Rien de mieux pour l'instant : pas de choix à faire, on guette
      if (!grabbed && notCachedAll) {
        item.needsChoice = false;
        item.note = 'mode AllDebrid : aucune version en cache pour l’instant (réessai dans 6 h, ou coupe AllDebrid pour passer en torrent)';
        item.nextSearch = Date.now() + 6 * 3600e3;
        item.lastSearch = new Date().toISOString();
        autoSave();
        continue;
      }
      if (!grabbed && quotaWait && !upgrading) {
        const tomorrow = new Date();
        tomorrow.setUTCHours(24, 10, 0, 0);
        item.needsChoice = false;
        item.note = 'quota du jour du tracker atteint (ratio protégé) : reprise demain';
        item.nextSearch = tomorrow.getTime();
        item.lastSearch = new Date().toISOString();
        autoSave();
        continue;
      }
      if (!grabbed && (upgrading || waitUntil)) {
        item.needsChoice = false;
        item.note = upgrading
          ? 'complet · une version H.265 plus légère est guettée'
          : `en attente d’une version H.265 (sinon H.264 à partir du ${new Date(waitUntil).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'Europe/Paris' })})`;
        item.nextSearch = upgrading ? Date.now() + 6 * 3600e3 : Math.min(Date.now() + 2 * 3600e3, waitUntil + 60e3);
        item.lastSearch = new Date().toISOString();
        autoSave();
        continue;
      }
      // Aucune version sur les sites (film pas encore sorti en vidéo…) : rien à choisir, on réessaie plus tard
      if (!grabbed && !anyResult) {
        item.needsChoice = false;
        item.note = 'aucune version sur les sites pour l’instant (réessai dans 6 h)';
        item.nextSearch = Date.now() + 6 * 3600e3;
        item.lastSearch = new Date().toISOString();
        autoSave();
        continue;
      }
      item.fails = grabbed ? 0 : (item.fails || 0) + 1;
      item.needsChoice = !grabbed;
      item.note = grabbed ? 'téléchargement lancé' : 'rien d’automatique : choisis une version (recherche interactive)';
      if (!grabbed && !item.choiceNotified) {
        item.choiceNotified = true;
        notify({ title: '🔎 Lumio Auto · à toi de choisir', message: `${item.title} : aucune version ne correspond au profil. Ouvre la recherche interactive.`, tags: ['mag'], click: 'lumio://auto' });
      }
      if (grabbed) item.choiceNotified = false;
      // Pas trouvé : on réessaie de moins en moins souvent (1 h, 3 h, 6 h, puis 12 h)
      const wait = [pf.searchEveryMin, 180, 360, 720][Math.min(item.fails || 0, 3)];
      item.nextSearch = Date.now() + (grabbed ? 15 : wait) * 60e3;
      item.lastSearch = new Date().toISOString();
      autoSave();
    }
  } catch (e) {
    autoLog(`recherche : ${e.message}`, 'error');
  } finally {
    for (const i of auto.items) i.searching = null;
    autoSearching = false;
  }
}

// ——— Veille RSS : les dernières sorties de chaque site, comparées à ce qui manque ———
let autoRssBusy = false;
async function autoRssTick() {
  if (!autoActive() || autoRssBusy || !auto.items.length) return;
  autoRssBusy = true;
  try {
    const pf = autoProfile();
    const releases = [];
    for (const ix of autoIndexers().filter((x) => x.enabled !== false && x.rss !== false && x.type !== 'prowlarr')) {
      const cats = [...new Set([...parseCats(ix.catMovie, '2000'), ...parseCats(ix.catTv, '5000'), ...parseCats(ix.catAnime, '5070')])];
      const r = await idxQuery(ix, { q: '', cats });
      releases.push(...r.items);
    }
    if (!releases.length) return;
    const active = () => auto.grabs.filter((g) => ['sent', 'downloading', 'importing'].includes(g.state)).length;
    for (const item of auto.items) {
      if (item.paused || active() >= pf.maxActive) continue;
      const names = itemNames(item);
      const mine = releases.filter((rel) => names.includes(autoParse(rel.title).name) || names.includes(stripArticle(autoParse(rel.title).name)));
      if (!mine.length) continue;
      await autoMeta(item).catch(() => null);
      const wanted = await autoWanted(item).catch(() => []);
      for (const want of wanted) {
        const best = mine.map((rel) => autoScore(rel, item, want)).filter((x) => !x.rejected).sort((a, b) => b.score - a.score)[0];
        if (best) {
          await autoGrab(item, best, want, 'rss').catch(() => {});
          break;
        }
      }
    }
  } catch (e) {
    autoLog(`veille RSS : ${e.message}`, 'error');
  } finally {
    autoRssBusy = false;
  }
}

setInterval(() => autoProgressTick().catch(() => {}), 10_000);

// ——— Partage (seed) qBittorrent : jusqu'au ratio ou à la durée voulus, puis le torrent est retiré ———
// (le fichier de la bibliothèque est un lien dur : il reste quand le torrent et sa copie sont supprimés)
if (!Array.isArray(auto.cleanLog)) auto.cleanLog = [];
/** Journal court des torrents retirés tout seuls (onglet Seed). */
function cleanNote(title, why, ratio, uploaded, boost) {
  auto.cleanLog.unshift({ title, why, ratio: ratio || 0, uploaded: uploaded || 0, boost: Boolean(boost), at: new Date().toISOString() });
  if (auto.cleanLog.length > 40) auto.cleanLog.length = 40;
}
let autoSeedBusy = false;
async function autoSeedTick() {
  if (autoSeedBusy) return;
  const seeding = auto.grabs.filter((g) => g.seeding && g.client === 'qbit' && g.hash);
  if (!seeding.length) return;
  autoSeedBusy = true;
  try {
    const list = await (await qbitFetch(`/api/v2/torrents/info?hashes=${seeding.map((g) => g.hash).join('|')}`)).json();
    const goal = autoSeed();
    for (const g of seeding) {
      const t = list.find((x) => (x.hash || '').toLowerCase() === g.hash);
      if (!t) {
        g.seeding = false;
        g.seedEnd = 'retiré de qBittorrent';
        continue;
      }
      g.ratio = Math.round((Number(t.ratio) || 0) * 100) / 100;
      g.uploaded = Number(t.uploaded) || 0;
      g.seedTime = Number(t.seeding_time) || Math.round((Date.now() - (g.seedSince || Date.now())) / 1000);
      g.upSpeed = Number(t.upspeed) || 0;
      g.leechers = Number(t.num_incomplete) || 0; // gens qui téléchargent ce torrent sur le site
      g.seeders = Number(t.num_complete) || 0;
      if (g.uploaded > (g.lastUploaded || 0)) (g.lastUploaded = g.uploaded), (g.lastUpAt = Date.now());
      if (!g.lastUpAt) g.lastUpAt = g.seedSince || Date.now();
      // On garde le partage tant que le ratio n'est pas atteint ET la durée minimum passée ; au plus 60 jours
      const byRatio = !(goal.ratio > 0) || g.ratio >= goal.ratio;
      const byTime = !(goal.days > 0) || g.seedTime >= goal.days * 86400;
      const tooLong = g.seedTime >= 60 * 86400;
      let why = null;
      if (tooLong) why = `60 j de partage (ratio ${g.ratio})`;
      else if (byRatio && byTime) {
        // Partage intelligent : encore demandé (3 personnes ou plus le téléchargent) → on le garde
        if (goal.smart && g.leechers >= 3) g.seedNote = `gardé : ${g.leechers} personnes le téléchargent`;
        else why = `ratio ${g.ratio} et ${goal.days} j atteints`;
      } else if (goal.smart && byTime && Date.now() - g.lastUpAt > 14 * 86400e3) {
        // Partage intelligent : durée minimum passée et plus personne ne le demande depuis 14 jours → place libérée
        why = `plus demandé depuis 14 j (ratio ${g.ratio})`;
      } else g.seedNote = null;
      // Après 72 h de partage : un torrent resté à 1 de ratio ou moins ne rapporte pas, il est retiré (le fichier de la bibliothèque reste)
      if (!why && g.seedTime >= HR_SEED_S && g.ratio <= 1) why = `72 h de partage, ratio ${g.ratio}`;
      if (why && !hrSafe(g.seedTime, g.ratio)) why = null; // règle C411 : 72 h ou ratio 1 avant tout retrait
      // Demande de Norman : plus aucun retrait automatique, tous les torrents restent en partage.
      // L'objectif atteint est seulement affiché (retrait possible à la main dans l'onglet Seed).
      if (why) g.seedNote = `objectif atteint (${why}), gardé en partage`;
    }
    autoSave();
  } catch (e) {
    autoLog(`partage : qBittorrent injoignable (${e.message})`, 'warn');
  } finally {
    autoSeedBusy = false;
  }
}
setInterval(() => autoSeedTick().catch(() => {}), 2 * 60_000);

// ——— Soins palliatifs (C411) : remettre en partage ce qu'on a déjà ———
// Un torrent en soins palliatifs n'a plus de source : on ne peut pas le télécharger, seulement le repartager.
// Lumio reprend ses anciens torrents C411 (partage terminé, torrent retiré) dont le film ou les épisodes sont encore dans la
// bibliothèque : le .torrent est relu, les fichiers de la bibliothèque sont reliés (liens durs, aucune place en plus) à l'endroit
// attendu par qBittorrent, vérifiés, puis partagés. Les fichiers absents (nfo, sample…) sont décochés.
// Un torrent qui a déjà assez de sources est retiré au bout de quelques heures (pas un soin palliatif) ; les autres restent
// partagés jusqu'à ce qu'ils aillent mieux, ou au plus 30 jours. Le fichier de la bibliothèque n'est jamais touché.
if (!auto.palli || typeof auto.palli !== 'object') auto.palli = {};
const palli = auto.palli;
palli.settings = Object.assign({ enabled: true, perRun: 4, keepDays: 30, maxActive: 40 }, palli.settings || {});
for (const k of ['items', 'done']) if (!Array.isArray(palli[k])) palli[k] = [];
if (!palli.tried || typeof palli.tried !== 'object') palli.tried = {}; // empreinte → date du dernier essai
const PALLI_TAG = 'lumio-palliatif';
const PALLI_HEALTHY = 5; // sources au-delà desquelles le torrent va bien
const isC411 = (rel) => {
  if (!rel) return false;
  const ix = autoIndexers().find((x) => x.id === rel.indexerId || x.name === rel.indexer);
  return Boolean(ix ? ix.type === 'c411' || /c411/i.test(ix.url || ix.name || '') : /c411/i.test(rel.indexer || ''));
};
const palliPost = (p2, form) => qbitFetch(p2, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });

/** Anciens torrents C411 qu'on pourrait repartager (partage fini, fichiers encore dans la bibliothèque). */
function palliCandidates() {
  const busy = new Set(palli.items.map((x) => x.hash));
  const out = [];
  for (const g of auto.grabs) {
    const hash = g.hash || (g.over && g.over.hash);
    if (!hash || g.seeding || busy.has(hash) || !isC411(g.release)) continue;
    if (g.state !== 'done') continue;
    if (palli.tried[hash] && Date.now() - palli.tried[hash] < 30 * 86400e3) continue;
    if (!auto.items.some((i) => i.id === g.itemId)) continue;
    busy.add(hash);
    out.push({ g, hash });
  }
  return out;
}

/** Vidéos et sous-titres du titre dans la bibliothèque, rangés par taille. */
async function palliLibrary(item) {
  let dir = null;
  if (item.type === 'movie') {
    const dest = autoResolveFolder('radarr', item.folderPath);
    if (dest && fs.existsSync(dest.path)) {
      const hit = fs.readdirSync(dest.path).find((n) => n.includes(`[tmdbid-${item.tmdbId}]`));
      if (hit) dir = path.join(dest.path, hit);
    }
  } else dir = await seriesDir(item).catch(() => null);
  const bySize = new Map();
  if (!dir || !fs.existsSync(dir)) return { dir: null, bySize };
  for (const f of listFiles(dir)) {
    if (!VIDEO_EXT.test(f) && !SUB_EXT.test(f)) continue;
    try {
      const st = fs.statSync(f);
      if (!bySize.has(st.size)) bySize.set(st.size, []);
      bySize.get(st.size).push(f);
    } catch {}
  }
  return { dir, bySize };
}

/** Prépare un ancien torrent : .torrent relu, fichiers de la bibliothèque reliés, ajout dans qBittorrent à l'arrêt. */
async function palliStart({ g, hash }) {
  palli.tried[hash] = Date.now();
  const item = auto.items.find((i) => i.id === g.itemId);
  const base = { hash, grabId: g.id, title: g.title || (item && item.title) || g.release.title, release: g.release.title, size: g.release.size || 0, at: new Date().toISOString() };
  const skip = (why) => (palli.done.unshift({ ...base, ok: false, why }), null);
  const dest = autoResolveFolder(item.type === 'movie' ? 'radarr' : 'sonarr', item.folderPath);
  if (!dest) return skip('dossier de la bibliothèque introuvable');
  const lib = await palliLibrary(item);
  if (!lib.dir) return skip('plus dans la bibliothèque');
  let t;
  try {
    t = await fetchTorrent(g.release);
  } catch (e) {
    return skip(e.message);
  }
  if (!t.buf) return skip('pas de .torrent (lien magnet)');
  const layout = torrentLayout(t.buf);
  if (!layout) return skip('.torrent illisible');
  const known = await (await qbitFetch(`/api/v2/torrents/info?hashes=${hash}`)).json().catch(() => []);
  if (known.length) return skip('déjà dans qBittorrent');
  const local = safePath(dest.root, qbitLocalFolder()).full;
  const used = new Set();
  const linked = [];
  let videoOk = 0;
  for (const f of layout.files) {
    if (!VIDEO_EXT.test(f.rel) && !SUB_EXT.test(f.rel)) continue;
    const src = (lib.bySize.get(f.size) || []).find((x) => !used.has(x));
    if (!src) continue;
    const to = path.join(local, f.rel);
    try {
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      if (!fs.existsSync(to)) await fs.promises.link(src, to); // lien dur seulement : jamais de copie
      used.add(src);
      linked.push(f.rel);
      if (VIDEO_EXT.test(f.rel)) videoOk++;
    } catch (e) {
      if (e.code === 'EXDEV') {
        await fs.promises.rm(path.join(local, layout.name), { recursive: true, force: true }).catch(() => {});
        return skip('dossier de qBittorrent sur un autre disque que la bibliothèque');
      }
    }
  }
  if (!videoOk) {
    if (linked.length) await fs.promises.rm(path.join(local, layout.name), { recursive: true, force: true }).catch(() => {});
    return skip('fichier de la bibliothèque différent du torrent');
  }
  const qc = autoCfg().qbit || {};
  const fd = new FormData();
  fd.append('torrents', new Blob([t.buf], { type: 'application/x-bittorrent' }), `${cleanName(g.release.title)}.torrent`);
  fd.append('category', qbitCategory());
  fd.append('tags', PALLI_TAG);
  fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${dest.root}`);
  fd.append('paused', 'true');
  fd.append('stopped', 'true');
  fd.append('dlLimit', '1024');
  fd.append('skip_checking', 'false');
  fd.append('contentLayout', 'Original');
  const r = await qbitFetch('/api/v2/torrents/add', { method: 'POST', body: fd });
  if (/fail/i.test(await r.text())) {
    await fs.promises.rm(path.join(local, layout.name), { recursive: true, force: true }).catch(() => {});
    return skip('refusé par qBittorrent');
  }
  const it = { ...base, root: dest.root, name: layout.name, linked, stage: 'added', since: Date.now(), seeders: null, leechers: null, uploaded: 0, ratio: 0, upSpeed: 0, note: null };
  palli.items.push(it);
  autoLog(`soins palliatifs : ${it.title} remis en partage depuis la bibliothèque (${linked.length} fichier${linked.length > 1 ? 's' : ''})`);
  return it;
}

/** Retire un torrent palliatif (le torrent et ses liens ; la bibliothèque reste). */
async function palliRemove(it, why, ok = true) {
  await palliPost('/api/v2/torrents/delete', { hashes: it.hash, deleteFiles: 'false' }).catch(() => {});
  if (it.root && it.name) {
    try {
      await fs.promises.rm(path.join(safePath(it.root, qbitLocalFolder()).full, it.name), { recursive: true, force: true });
    } catch {}
  }
  palli.items = palli.items.filter((x) => x !== it);
  palli.done.unshift({ hash: it.hash, title: it.title, release: it.release, size: it.size, at: new Date().toISOString(), ok, why, uploaded: it.uploaded, ratio: it.ratio, days: Math.round(((Date.now() - it.since) / 86400e3) * 10) / 10 });
  palli.done = palli.done.slice(0, 60);
}

let palliBusy = false;
async function palliTick(force = false) {
  if (palliBusy) return;
  const s = palli.settings;
  if (!s.enabled && !force) return;
  if (!(autoCfg().qbit || {}).url) return;
  palliBusy = true;
  try {
    // 1. Suivi des torrents en cours : vérification, puis partage ; retirés s'ils vont bien ou au bout de keepDays
    const list = palli.items.length ? await (await qbitFetch(`/api/v2/torrents/info?hashes=${palli.items.map((x) => x.hash).join('|')}`)).json() : [];
    for (const it of [...palli.items]) {
      const t = list.find((x) => (x.hash || '').toLowerCase() === it.hash);
      if (!t) {
        if (Date.now() - it.since > 10 * 60e3) await palliRemove(it, 'retiré de qBittorrent', false);
        continue;
      }
      it.seeders = Math.max(0, (Number(t.num_complete) || 0) - (it.stage === 'seeding' ? 1 : 0)); // sans compter Lumio
      it.leechers = Number(t.num_incomplete) || 0;
      it.uploaded = Number(t.uploaded) || 0;
      it.ratio = Math.round((Number(t.ratio) || 0) * 100) / 100;
      it.upSpeed = Number(t.upspeed) || 0;
      const state = String(t.state || '');
      if (/checking|moving|allocating|metaDL/i.test(state)) continue;
      if (it.stage === 'added') {
        // Fichiers absents de la bibliothèque (nfo, sample…) : décochés, puis vérification
        const files = await (await qbitFetch(`/api/v2/torrents/files?hash=${it.hash}`)).json().catch(() => []);
        const off = files.map((f, i) => ({ f, i })).filter(({ f }) => !it.linked.includes(f.name));
        if (off.length) await palliPost('/api/v2/torrents/filePrio', { hash: it.hash, id: off.map((x) => x.i).join('|'), priority: '0' }).catch(() => {});
        await palliPost('/api/v2/torrents/recheck', { hashes: it.hash }).catch(() => {});
        it.stage = 'check';
        it.checkAt = Date.now();
        continue;
      }
      if (it.stage === 'check') {
        if (Date.now() - it.checkAt < 20e3) continue;
        const prog = Number(t.progress) || 0;
        if (prog >= 1 || (prog >= 0.99 && Number(t.amount_left) < 50e6)) {
          await palliPost('/api/v2/torrents/setDownloadLimit', { hashes: it.hash, limit: '0' }).catch(() => {});
          await palliPost('/api/v2/torrents/start', { hashes: it.hash }).catch(() => palliPost('/api/v2/torrents/resume', { hashes: it.hash }).catch(() => {}));
          it.stage = 'seeding';
          it.seedAt = Date.now();
        } else if (Date.now() - it.checkAt > 30 * 60e3) await palliRemove(it, `fichiers vérifiés à ${Math.round(prog * 100)} % seulement`, false);
        continue;
      }
      if (/error|missingFiles/i.test(state)) {
        await palliRemove(it, `torrent cassé (${state})`, false);
        continue;
      }
      if (/^(paused|stopped)UP$/i.test(state)) await palliPost('/api/v2/torrents/start', { hashes: it.hash }).catch(() => palliPost('/api/v2/torrents/resume', { hashes: it.hash }).catch(() => {}));
      // En partage : au bout de 3 h, un torrent qui a déjà ses sources (et personne qui attend) n'a pas besoin de soins
      const age = Date.now() - (it.seedAt || it.since);
      // Plus de retrait automatique (« on laisse tout ») : seulement une note quand il va bien
      if (age > 3 * 3600e3 && it.seeders >= PALLI_HEALTHY && it.leechers === 0) it.note = `${it.seeders} sources : il va bien, gardé`;
      else if (age > s.keepDays * 86400e3) it.note = `${s.keepDays} j de partage, gardé`;
      else it.note = it.seeders === 0 ? 'seule source' : `${it.seeders} autre${it.seeders > 1 ? 's' : ''} source${it.seeders > 1 ? 's' : ''}`;
    }
    // 2. Nouveaux : quelques anciens torrents par passage
    const room = Math.max(0, s.maxActive - palli.items.length);
    if (room) for (const c of palliCandidates().slice(0, Math.min(room, s.perRun))) await palliStart(c).catch((e) => autoLog(`soins palliatifs : ${e.message}`, 'warn'));
    palli.done = palli.done.slice(0, 60);
    for (const [h, at] of Object.entries(palli.tried)) if (Date.now() - at > 90 * 86400e3) delete palli.tried[h];
    palli.lastRun = new Date().toISOString();
    autoSave();
  } catch (e) {
    palli.error = e.message;
  } finally {
    palliBusy = false;
  }
}
setInterval(() => palliTick().catch(() => {}), 10 * 60_000);

function palliView() {
  const zen = Object.values(auto.siteProfile || {}).map((p) => p && p.zen).find((z) => z != null);
  return {
    settings: palli.settings,
    zen: zen ?? null,
    active: palli.items.map((x) => ({ hash: x.hash, title: x.title, release: x.release, size: x.size, stage: x.stage, seeders: x.seeders, leechers: x.leechers, uploaded: x.uploaded, ratio: x.ratio, upSpeed: x.upSpeed, note: x.note, since: new Date(x.since).toISOString() })),
    done: palli.done.slice(0, 30),
    waiting: palliCandidates().length,
    lastRun: palli.lastRun || null,
    error: palli.error || null,
  };
}

// ——— Ratio par site (C411…) ———
// Toutes les 5 min : on additionne ce que chaque torrent de Lumio a envoyé / reçu depuis la dernière fois,
// rangé par site. Le freeleech reçu est compté à part (il ne compte pas dans le ratio du site).
function grabSite(g) {
  if (g.release && g.release.indexerId) return g.release.indexerId;
  const ix = autoIndexers().find((x) => g.release && x.name === g.release.indexer);
  return ix ? ix.id : null;
}
let ratioBusy = false;
async function autoRatioTick() {
  if (ratioBusy || !(autoCfg().qbit || {}).url) return;
  ratioBusy = true;
  try {
    const list = await (await qbitFetch('/api/v2/torrents/info')).json();
    const byHash = new Map(auto.grabs.filter((g) => g.hash && g.client === 'qbit').map((g) => [g.hash, g]));
    // Booster de seed : compté sur son site, téléchargement en freeleech (hors ratio)
    for (const b of auto.boost) if (b.hash && b.state !== 'removed') byHash.set(b.hash, { release: { indexerId: b.indexerId, indexer: b.indexer, freeleech: b.free !== false } });
    for (const t of list) {
      const hash = String(t.hash || '').toLowerCase();
      const g = byHash.get(hash);
      const site = g && grabSite(g);
      if (!site) continue;
      const st = (auto.siteStats[site] = auto.siteStats[site] || { up: 0, down: 0, freeDown: 0, last: {} });
      const prev = st.last[hash] || { u: 0, d: 0 };
      const u = Number(t.uploaded) || 0;
      const d = Number(t.downloaded) || 0;
      if (u > prev.u) st.up += u - prev.u;
      if (d > prev.d) {
        if (g.release && g.release.freeleech) st.freeDown += d - prev.d;
        else st.down += d - prev.d;
      }
      st.last[hash] = { u: Math.max(u, prev.u), d: Math.max(d, prev.d), at: Date.now() };
    }
    // On oublie les torrents disparus depuis 30 jours (leurs chiffres restent dans les totaux)
    for (const st of Object.values(auto.siteStats)) for (const [h, v] of Object.entries(st.last)) if (Date.now() - (v.at || 0) > 30 * 86400e3) delete st.last[h];
    autoSave();
  } catch (e) {
    // qBittorrent injoignable : on réessaie au prochain tour
  } finally {
    ratioBusy = false;
  }
}
setTimeout(() => autoRatioTick().catch(() => {}), 60_000);
setInterval(() => autoRatioTick().catch(() => {}), 5 * 60_000);

// ——— Ratio d'un site (affiché dans Lumio Auto). Plus de bascule automatique : l'admin choisit lui-même
// le torrent (« Demander ») ou le téléchargement direct (bouton « Movix ») selon son ratio. ———
/** Ratio d'un site : estimation (chiffres du profil saisis + activité de Lumio), sinon ce que Lumio a fait seul. */
function autoSiteRatio(ixId) {
  const st = auto.siteStats[ixId] || { up: 0, down: 0 };
  const base = auto.ratioBase[ixId] || null;
  // Le vrai ratio, lu sur le profil du site (C411), quand la clé en a le droit
  const prof = autoSiteProfile(ixId);
  if (prof && prof.down > 0) return prof.up / prof.down;
  if (base && base.down > 0) {
    const up = base.up + Math.max(0, st.up - (base.lumioUp || 0));
    const down = base.down + Math.max(0, st.down - (base.lumioDown || 0));
    return down > 0 ? up / down : null;
  }
  return st.down > 0 ? st.up / st.down : null;
}
// ——— Profil du site (C411 : /api/user/profile, clé avec le droit « Profil (lecture) ») ———
// Donne le vrai ratio du compte et dit si un freeleech est actif sur le compte (événement du site, fenêtre, personnel).
const autoSiteProfile = (ixId) => {
  const p = auto.siteProfile[ixId];
  return p && !p.error && Date.now() - Date.parse(p.at || 0) < 6 * 3600e3 ? p : null;
};
const autoSiteFree = (ixId) => Boolean((autoSiteProfile(ixId) || {}).freeleech);
let profileBusy = false;
async function autoProfileTick() {
  if (profileBusy) return;
  profileBusy = true;
  try {
    for (const ix of autoIndexers().filter((x) => x.enabled !== false && x.key && (x.type === 'c411' || /c411/i.test(x.url || '')))) {
      const prev = auto.siteProfile[ix.id] || {};
      try {
        const origin = torznabBase(ix).replace(/\/api(\/torznab)?$/, '');
        const r = await autoHttp(`${origin}/api/user/profile`, { headers: { Authorization: `Bearer ${ix.key}`, Accept: 'application/json' }, timeout: 20000 });
        if (r.status === 401 || r.status === 403) throw new Error('clé sans le droit « Profil (lecture) »');
        if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
        const j = JSON.parse(r.text());
        const num = (v) => Number(v && typeof v === 'object' ? v.total : v) || 0;
        const t = j.transfer || {};
        const fl = j.freeleech || {};
        const cur = { at: new Date().toISOString(), up: num(t.uploaded), down: num(t.downloaded), allowed: !(j.download && j.download.allowed === false), freeleech: Boolean(fl.active), sources: Array.isArray(fl.sources) ? fl.sources.map(String).slice(0, 5) : [] };
        cur.ratio = cur.down > 0 ? Math.round((cur.up / cur.down) * 100) / 100 : null;
        // Points bonus du site (Z sur C411), si le profil les donne
        const zenOf = (o) => {
          for (const [k, v] of Object.entries(o || {})) if (/^(zen|zens|bonus|bonus_?points|points|seedbonus|credits?)$/i.test(k) && (typeof v === 'number' || (v && typeof v === 'object' && typeof v.total === 'number'))) return typeof v === 'number' ? v : v.total;
          return null;
        };
        cur.zen = zenOf(j) ?? zenOf(j.user) ?? zenOf(j.stats) ?? zenOf(j.bonus && typeof j.bonus === 'object' ? j.bonus : null);
        auto.siteProfile[ix.id] = cur;
        if (!prev.at || prev.error) autoLog(`${ix.name} : profil lu (ratio ${cur.ratio ?? '?'}, freeleech ${cur.freeleech ? 'actif' : 'non'})`);
        if (cur.freeleech !== Boolean(prev.freeleech) && (prev.at || cur.freeleech)) {
          autoLog(cur.freeleech ? `${ix.name} : freeleech actif sur le compte (${cur.sources.join(', ') || 'événement'}) : les téléchargements ne comptent pas` : `${ix.name} : freeleech terminé`);
          notify({ title: cur.freeleech ? '🎁 Freeleech sur ' + ix.name : 'Freeleech terminé', message: cur.freeleech ? 'Les téléchargements ne comptent pas dans le ratio. Le booster de seed en profite tout de suite.' : `${ix.name} : retour à la normale.`, tags: ['gift'], click: 'lumio://auto' }).catch(() => {});
          if (cur.freeleech) {
            // Début d'un freeleech : le booster n'attend pas la semaine, et les demandes en attente repartent
            auto.boostLastRun = null;
            auto.boostRetryAt = null;
            setTimeout(() => autoBoostRun().catch(() => {}), 5000);
          }
        }
      } catch (e) {
        auto.siteProfile[ix.id] = { ...prev, error: String((e && e.message) || e).slice(0, 160), errorAt: new Date().toISOString(), freeleech: false };
        if (prev.error !== auto.siteProfile[ix.id].error) autoLog(`${ix.name} : profil illisible (${auto.siteProfile[ix.id].error})`, 'warn');
      }
    }
    autoSave();
  } finally {
    profileBusy = false;
  }
}
setTimeout(() => autoProfileTick().catch(() => {}), 45_000);
setInterval(() => autoProfileTick().catch(() => {}), 30 * 60_000);

// ——— Booster de seed : une fois par semaine, quelques torrents freeleech très demandés, pris seulement pour partager ———
// Freeleech = le téléchargement ne compte pas, l'envoi compte : le ratio ne peut que monter.
// Rangés sur un seul disque (jellyfin3 par défaut), dans un budget de place ; jamais dans Jellyfin.
// paid : prendre aussi des torrents payants très rentables (éteint par défaut), au plus paidGb par semaine
// Automatique : un passage par heure, 3 torrents au plus par passage. Payants seulement quand le ratio du site est au-dessus
// du seuil de la garde (1,20), et 30 Go par semaine au plus ; en dessous, freeleech uniquement.
// Sélection automatique arrêtée (les torrents payants ne remboursaient pas leur téléchargement) : le serveur ne prend plus
// rien tout seul. Les torrents de partage s'ajoutent à la main (Lumio Auto → qBittorrent) ; ils sont suivis et nettoyés pareil.
const autoBoostCfg = () => ({ gb: 200, disk: 'jellyfin3', perRun: 3, paidGb: 30, ...(autoCfg().boost || {}), enabled: false, paid: false, manual: true });
const BOOST_EVERY = 3600e3;
function boostPaidOk(r) {
  const ratio = r.indexerId ? autoSiteRatio(r.indexerId) : null;
  return ratio != null && ratio >= autoGuard().ratio;
}
const BOOST_CATEGORY = 'lumio-boost';
const boostActive = () => auto.boost.filter((b) => b.state !== 'removed');
const boostUsed = () => boostActive().reduce((n, b) => n + (b.size || 0), 0);
function boostDisk() {
  const want = String(autoBoostCfg().disk || '').toLowerCase().replace(/\s+/g, '');
  return disks().find((d) => d.name.toLowerCase().replace(/\s+/g, '') === want) || null;
}
function autoBoostView() {
  const cfg = autoBoostCfg();
  return {
    ...cfg,
    diskFound: Boolean(boostDisk()),
    diskFree: auto.boostDiskFree ?? null,
    used: boostUsed(),
    budget: cfg.gb * 1e9,
    lastRun: auto.boostLastRun || null,
    nextRun: auto.boostLastRun ? new Date(Date.parse(auto.boostLastRun) + BOOST_EVERY).toISOString() : null,
    paidAllowed: autoIndexers().some((x) => x.enabled !== false && boostPaidOk({ indexerId: x.id })),
    lastNote: auto.boostNote || null,
    paidWeek: boostPaidWeek(),
    torrents: boostActive().map((b) => ({ id: b.id, title: b.title, size: b.size, indexer: b.indexer, addedAt: b.addedAt, state: b.state, free: b.free !== false, progress: b.progress || 0, ratio: b.ratio || 0, uploaded: b.uploaded || 0, upSpeed: b.upSpeed || 0, leechers: b.leechers ?? null, seeders: b.seeders ?? null, qstate: b.qstate || null, dlSpeed: b.dlSpeed || 0, hoursLeft: b.state === 'seeding' ? hrLeft(b.seedTime) : null })),
  };
}
async function boostRemove(b, why) {
  await qbitFetch('/api/v2/torrents/delete', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: b.hash, deleteFiles: 'true' }) });
  b.state = 'removed';
  b.removedAt = new Date().toISOString();
  b.removedWhy = why;
  autoLog(`booster : ${b.title} retiré (${why}, ratio ${b.ratio || 0})`);
  cleanNote(b.title, why, b.ratio, b.uploaded, true);
}
/** Suivi des torrents du booster (toutes les 5 min) : avancement, envoi, personnes qui téléchargent. */
let boostBusy = false;
async function autoBoostTick() {
  const act = boostActive();
  if (boostBusy || !act.length || !(autoCfg().qbit || {}).url) return;
  boostBusy = true;
  try {
    const list = await (await qbitFetch(`/api/v2/torrents/info?hashes=${act.map((b) => b.hash).join('|')}`)).json();
    for (const b of act) {
      const t = list.find((x) => (x.hash || '').toLowerCase() === b.hash);
      if (!t) {
        if (Date.now() - Date.parse(b.addedAt) > 15 * 60e3) (b.state = 'removed'), (b.removedWhy = 'retiré de qBittorrent');
        continue;
      }
      b.progress = Math.round((Number(t.progress) || 0) * 100);
      b.size = Number(t.size || t.total_size) || b.size;
      b.ratio = Math.round((Number(t.ratio) || 0) * 100) / 100;
      b.uploaded = Number(t.uploaded) || 0;
      b.upSpeed = Number(t.upspeed) || 0;
      b.seedTime = Number(t.seeding_time) || 0;
      b.leechers = Number(t.num_incomplete) || 0;
      b.seeders = Number(t.num_complete) || 0;
      b.state = Number(t.progress) >= 1 ? 'seeding' : 'downloading';
      b.qstate = String(t.state || '');
      b.dlSpeed = Number(t.dlspeed) || 0;
      // En file d'attente dans qBittorrent (limite de téléchargements actifs) : démarrage forcé, sinon il reste à 0 %
      if (/^queued/i.test(b.qstate) || b.qstate === 'pausedDL' || b.qstate === 'stoppedDL') {
        await qbitFetch('/api/v2/torrents/setForceStart', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: b.hash, value: 'true' }) }).catch(() => {});
        if (/^(paused|stopped)DL$/.test(b.qstate)) await qbitFetch('/api/v2/torrents/start', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: b.hash }) }).catch(() => qbitFetch('/api/v2/torrents/resume', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: b.hash }) }).catch(() => {}));
      }
      // Jamais fini au bout de 3 jours (plus de source) : place rendue, rien n'a été compté (freeleech)
      if (b.state === 'downloading' && Date.now() - Date.parse(b.addedAt) > 3 * 86400e3 && b.progress < 100) await boostRemove(b, 'téléchargement bloqué').catch(() => {});
      // Plus de retrait après 72 h à ratio 1 ou moins (« on laisse tout ») : seule la place disque reste une raison
    }
    // Disque presque plein : les vrais téléchargements passent avant le booster. On rend de la place
    // (torrents pas finis d'abord, puis ceux qui ont leurs 72 h ou ratio 1), un par passage.
    const bd = boostDisk();
    const di = bd ? await diskInfo(bd).catch(() => null) : null;
    auto.boostDiskFree = di && di.free != null ? di.free : null;
    if (di && di.free != null && di.free < 20e9) {
      const left = boostActive();
      const victim = left.find((b) => b.state === 'downloading') || left.filter((b) => b.state === 'seeding' && hrSafe(b.seedTime, b.ratio)).sort((a, b) => (a.leechers || 0) - (b.leechers || 0))[0];
      if (victim) await boostRemove(victim, 'disque presque plein').catch(() => {});
    }
    // Historique court des torrents retirés
    const gone = auto.boost.filter((b) => b.state === 'removed');
    if (gone.length > 40) auto.boost = auto.boost.filter((b) => b.state !== 'removed' || gone.indexOf(b) >= gone.length - 40);
    autoSave();
  } catch {
    // qBittorrent injoignable : prochain tour
  } finally {
    boostBusy = false;
  }
}
/** Candidats du booster, classés par intérêt d'après les chiffres du site (API Torznab : partageurs, téléchargeurs, taille, freeleech).
 *  Gain estimé = ce qu'on peut espérer envoyer (taille × téléchargeurs par partageur) moins ce que le téléchargement coûte. */
let boostCands = { at: 0, list: [], seen: 0 };
async function boostCandidates(force = false) {
  if (!force && Date.now() - boostCands.at < 10 * 60e3) return boostCands;
  const known = new Set([...boostActive().map((b) => b.hash), ...auto.grabs.map((g) => g.hash)].filter(Boolean));
  const knownGuid = new Set([...boostActive().map((b) => b.guid), ...auto.grabs.map((g) => g.release && g.release.guid)].filter(Boolean));
  const all = [];
  for (const ix of autoIndexers().filter((x) => x.enabled !== false && x.type !== 'prowlarr')) {
    const video = [...new Set([...parseCats(ix.catMovie, '2000'), ...parseCats(ix.catTv, '5000'), ...parseCats(ix.catAnime, '5070')])];
    // Toutes les catégories (les petits fichiers très demandés rapportent le plus), puis films et séries : 300 sorties chacune au plus
    for (const cats of [[], video]) {
      for (let page = 0; page < 3; page++) {
        const r = await idxQuery(ix, { q: '', cats, offset: page * 100 }).catch(() => ({ items: [] }));
        const got = (r.items || []).filter((x) => !all.some((c) => c.guid === x.guid));
        all.push(...got);
        if (got.length < 50) break;
      }
    }
  }
  const list = all
    .filter((r) => r.size >= 20e6 && r.size <= 60e9 && !knownGuid.has(r.guid) && !(r.hash && known.has(r.hash)) && r.leechers != null && r.leechers >= 1)
    .map((r) => {
      // Freeleech du torrent, ou période freeleech du compte (profil C411)
      const freeleech = Boolean(r.freeleech || (r.indexerId && autoSiteFree(r.indexerId)));
      const demand = r.leechers / ((r.seeders || 0) + 1);
      // Estimation prudente : les autres partageurs arrivent en même temps, on ne compte qu'un tiers de la demande (1,5 fois la taille au plus)
      const expected = r.size * Math.min(1.5, demand / 3);
      const cost = freeleech ? 0 : r.size;
      return { ...r, freeleech, demand: Math.round(demand * 100) / 100, expected: Math.round(expected), cost, gain: Math.round(expected - cost) };
    })
    // Gratuits d'abord, puis le meilleur gain estimé
    .sort((a, b) => Number(b.freeleech) - Number(a.freeleech) || b.gain - a.gain);
  boostCands = { at: Date.now(), list, seen: all.length };
  return boostCands;
}
const boostPaidWeek = () => auto.boost.filter((b) => b.free === false && Date.now() - Date.parse(b.addedAt) < 7 * 86400e3).reduce((n, b) => n + (b.size || 0), 0);
/** Torrent payant « rentable » : au moins 5 téléchargeurs, trois fois plus de téléchargeurs que de partageurs, sorti depuis
 *  moins de 6 h (après, l'essaim est déjà servi), 15 Go au plus. Durci après les premiers essais : avec 1 à 3 téléchargeurs,
 *  le torrent ne remboursait presque jamais son téléchargement. */
const boostWorthPaying = (r) => !r.freeleech && r.leechers >= 5 && r.demand >= 3 && r.size <= 15e9 && (!r.pub || Date.now() - Date.parse(r.pub) < 6 * 3600e3);
const boostPublic = (r) => ({ guid: r.guid, title: r.title, size: r.size, seeders: r.seeders, leechers: r.leechers, grabs: r.grabs, free: Boolean(r.freeleech), demand: r.demand, expected: r.expected, gain: r.gain, indexer: r.indexer, pub: r.pub || null, worth: r.freeleech || boostWorthPaying(r) });

/** Ajoute un torrent au booster (budget et place vérifiés). Renvoie l'entrée, ou lève une erreur lisible. */
async function boostAdd(r) {
  const cfg = autoBoostCfg();
  const disk = boostDisk();
  if (!disk) throw new Error(`disque « ${cfg.disk} » introuvable`);
  if (boostUsed() + r.size > cfg.gb * 1e9) throw new Error('budget du booster plein');
  const info = await diskInfo(disk);
  if (((info && info.free) || 0) - r.size < 20e9) throw new Error('pas assez de place sur le disque (20 Go de marge)');
  const qc = autoCfg().qbit || {};
  const t = await fetchTorrent(r);
  const hash = (t.buf ? torrentHash(t.buf) : magnetHash(t.magnet)) || r.hash;
  if (!hash) throw new Error('empreinte du torrent illisible');
  if (boostActive().some((b) => b.hash === hash) || auto.grabs.some((g) => g.hash === hash)) throw new Error('déjà dans qBittorrent');
  const fd = new FormData();
  if (t.buf) fd.append('torrents', new Blob([t.buf], { type: 'application/x-bittorrent' }), `${cleanName(r.title)}.torrent`);
  else fd.append('urls', t.magnet);
  fd.append('category', BOOST_CATEGORY);
  // Un dossier par disque (réglage habituel) : /downloads/<disque>/boost ; sinon le dossier de qBittorrent
  fd.append('savepath', `${String(qc.remotePath || '/downloads').replace(/\/+$/, '')}/${qc.perDisk !== false ? `${disk.name}/` : ''}boost`);
  fd.append('ratioLimit', '-1');
  fd.append('seedingTimeLimit', '-1');
  const resp = await qbitFetch('/api/v2/torrents/add', { method: 'POST', body: fd });
  if (/fail/i.test(await resp.text())) throw new Error('refusé par qBittorrent');
  // Démarrage forcé : il ne doit pas attendre derrière les autres téléchargements de qBittorrent
  setTimeout(() => qbitFetch('/api/v2/torrents/setForceStart', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: hash, value: 'true' }) }).catch(() => {}), 3000);
  setTimeout(() => autoBoostTick().catch(() => {}), 20_000);
  const b = { id: autoId(), hash, guid: r.guid, title: r.title, size: r.size, indexer: r.indexer, indexerId: r.indexerId, addedAt: new Date().toISOString(), state: 'downloading', leechers: r.leechers, seeders: r.seeders, free: Boolean(r.freeleech) };
  auto.boost.push(b);
  // Torrent payant : compté dans le volume du jour du site, comme un téléchargement normal
  if (!b.free && r.indexerId) {
    const day = new Date().toISOString().slice(0, 10);
    const st0 = (auto.dlStats[r.indexerId] = auto.dlStats[r.indexerId] || {});
    st0[day] = (st0[day] || 0) + (r.size || 0);
  }
  boostCands.list = boostCands.list.filter((x) => x.guid !== r.guid);
  autoSave();
  return b;
}

/** Sélection de la semaine : les freeleech les plus demandés ; en option, quelques torrents payants très rentables. */
let boostRunning = false;
async function autoBoostRun(manual = false) {
  const cfg = autoBoostCfg();
  const say = (note) => {
    auto.boostNote = note;
    autoSave();
    autoLog(`booster : ${note}`);
    return { ok: true, note, boost: autoBoostView() };
  };
  if (boostRunning) return { ok: false, note: 'sélection déjà en cours', boost: autoBoostView() };
  if (!cfg.enabled && !manual) return { ok: false, note: 'booster désactivé', boost: autoBoostView() };
  if (!(autoCfg().qbit || {}).url) return say('qBittorrent n’est pas configuré : le booster attend');
  const disk = boostDisk();
  if (!disk) return say(`disque « ${cfg.disk} » introuvable (disques : ${disks().map((d) => d.name).join(', ') || 'aucun'})`);
  boostRunning = true;
  try {
    await autoBoostTick().catch(() => {});
    auto.boostLastRun = new Date().toISOString();
    auto.boostRetryAt = null;
    // Rien pris : nouvel essai le lendemain (la date de la dernière sélection reste la vraie)
    const retryTomorrow = () => {};
    const { list, seen } = await boostCandidates(true);
    const budget = cfg.gb * 1e9;
    // 1. Choix : les gratuits (meilleur gain d'abord), puis, si l'option est allumée, les payants rentables dans la limite de la semaine
    const picks = [];
    let need = 0;
    let paid = boostPaidWeek();
    for (const r of list) {
      if (picks.length >= (cfg.perRun || 3)) break;
      if (need + r.size > budget) continue;
      if (!r.freeleech) {
        if (!boostWorthPaying(r) || !boostPaidOk(r) || paid + r.size > cfg.paidGb * 1e9) continue;
        paid += r.size;
      }
      picks.push(r);
      need += r.size;
    }
    if (!picks.length) {
      retryTomorrow();
      const noProfile = autoIndexers().filter((x) => x.enabled !== false && (auto.siteProfile[x.id] || {}).error).map((x) => x.name);
      const hint = noProfile.length ? ` Pour voir les périodes freeleech du compte et ton vrai ratio, donne le droit « Profil (lecture) » à ta clé API ${noProfile.join(', ')} (page Intégrations du site).` : '';
      const worth = list.filter(boostWorthPaying).length;
      if (!seen) return say('les sites n’ont rien renvoyé : nouvel essai dans une heure');
      return say(`${seen} sorties regardées, rien qui vaille le coup pour l’instant (pas de freeleech${worth ? `, ${worth} payant(s) intéressant(s) mais ratio sous ${autoGuard().ratio} ou limite de la semaine atteinte` : ', pas de payant assez demandé'}) : nouvel essai dans une heure.${hint}`);
    }
    // 2. Place : on retire d'abord les anciens que plus personne ne télécharge, puis ce qu'il faut (toujours après 72 h ou ratio 1)
    const removable = boostActive()
      .filter((b) => b.state === 'seeding' && hrSafe(b.seedTime, b.ratio))
      .sort((a, b) => (a.leechers || 0) - (b.leechers || 0) || Date.parse(a.addedAt) - Date.parse(b.addedAt));
    for (const b of removable) {
      const over = boostUsed() + need > budget;
      const dead = (b.leechers || 0) < 2 && Date.now() - Date.parse(b.addedAt) >= 7 * 86400e3;
      if (!over && !dead) continue;
      await boostRemove(b, over ? 'place pour de nouveaux torrents' : 'plus demandé').catch(() => {});
    }
    // 3. Envoi à qBittorrent (catégorie à part, partage sans limite)
    const added = [];
    for (const r of picks) {
      try {
        added.push(await boostAdd(r));
      } catch (e) {
        autoLog(`booster : ${r.title} non ajouté (${e.message})`, 'warn');
      }
    }
    const gb = (added.reduce((n, b) => n + b.size, 0) / 1e9).toFixed(1).replace('.', ',');
    const nPaid = added.filter((b) => !b.free).length;
    if (added.length && Date.now() - (auto.boostNotifiedAt || 0) > 12 * 3600e3 && (auto.boostNotifiedAt = Date.now())) notify({ title: '🚀 Lumio Auto · booster de seed', message: `${added.length} torrent${added.length > 1 ? 's' : ''} ajouté${added.length > 1 ? 's' : ''} (${gb} Go${nPaid ? `, dont ${nPaid} payant${nPaid > 1 ? 's' : ''}` : ', freeleech'}) pour remonter le ratio`, tags: ['rocket'], click: 'lumio://auto' }).catch(() => {});
    if (!added.length) retryTomorrow();
    return say(added.length ? `${added.length} torrent(s) ajouté(s), ${gb} Go${nPaid ? ` (dont ${nPaid} payant(s))` : ' en freeleech'} · ${(boostUsed() / 1e9).toFixed(0)} / ${cfg.gb} Go utilisés` : 'torrents trouvés, mais pas de place (budget ou disque plein)');
  } catch (e) {
    return say(`sélection impossible (${e.message})`);
  } finally {
    boostRunning = false;
  }
}
setInterval(() => autoBoostTick().catch(() => {}), 5 * 60_000);
// Toutes les heures (premier passage quelques minutes après la mise à jour du serveur)
setInterval(() => {
  if (!autoBoostCfg().enabled || !autoOn()) return;
  const due = auto.boostLastRun ? Date.parse(auto.boostLastRun) + BOOST_EVERY : 0;
  if (Date.now() < due) return;
  autoBoostRun().catch(() => {});
}, 10 * 60_000);


// ——— Vérifications automatiques (toutes les 15 min) : tout ce qui peut empêcher le partage de tourner tout seul ———
// Ce qui peut l'être est réparé sur place (torrent arrêté relancé, torrent du booster cassé retiré) ; le reste est affiché
// dans l'onglet Seed, avec une notification quand un vrai problème apparaît.
let healthBusy = false;
async function autoHealthTick() {
  if (healthBusy || !autoOn()) return;
  healthBusy = true;
  const checks = [];
  const add = (id, label, level, note) => checks.push({ id, label, level, note: note || null });
  try {
    const qc = autoCfg().qbit || {};
    if (!qc.url) add('qbit', 'qBittorrent', 'bad', 'pas configuré : aucun partage possible');
    else {
      try {
        const ti = await (await qbitFetch('/api/v2/transfer/info')).json();
        add('qbit', 'qBittorrent', 'ok', 'joignable');
        const cs = String(ti.connection_status || '');
        if (cs === 'connected') add('port', 'Port de partage', 'ok', 'ouvert : les autres peuvent se connecter');
        else if (cs === 'firewalled') add('port', 'Port de partage', 'warn', 'fermé : les autres ne peuvent pas se connecter à toi, l’envoi est ralenti (ouvre le port de qBittorrent sur le VPN ou la box)');
        else add('port', 'Port de partage', 'bad', 'qBittorrent n’a pas de connexion (VPN coupé ?)');
        // Torrents suivis par Lumio : arrêtés → relancés ; en erreur → comptés (ceux du booster sont retirés)
        const mine = new Map([...auto.grabs.filter((g) => g.seeding && g.client === 'qbit' && g.hash).map((g) => [g.hash, { g }]), ...boostActive().map((b) => [b.hash, { b }])]);
        const list = mine.size ? await (await qbitFetch(`/api/v2/torrents/info?hashes=${[...mine.keys()].join('|')}`)).json() : [];
        let restarted = 0;
        let broken = 0;
        for (const t of list) {
          const who = mine.get(String(t.hash || '').toLowerCase());
          if (!who) continue;
          if (/^(paused|stopped)UP$/i.test(t.state || '')) {
            const body = new URLSearchParams({ hashes: t.hash });
            const h = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body };
            await qbitFetch('/api/v2/torrents/start', h).catch(() => qbitFetch('/api/v2/torrents/resume', { ...h, body: new URLSearchParams({ hashes: t.hash }) }).catch(() => {}));
            restarted++;
          } else if (/error|missingFiles/i.test(t.state || '')) {
            broken++;
            if (who.b) await boostRemove(who.b, `torrent cassé (${t.state})`).catch(() => {});
            else {
              // Fichier disparu (déplacé, supprimé) : le partage ne peut plus continuer, le torrent est retiré proprement
              await qbitFetch('/api/v2/torrents/delete', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ hashes: t.hash, deleteFiles: 'false' }) }).catch(() => {});
              who.g.seeding = false;
              who.g.seedEnd = `torrent cassé (${t.state})`;
              cleanNote(who.g.title, who.g.seedEnd, who.g.ratio, who.g.uploaded, false);
            }
          }
        }
        add('torrents', 'Torrents en partage', broken ? 'warn' : 'ok', `${list.length} suivis${restarted ? `, ${restarted} relancé(s)` : ''}${broken ? `, ${broken} cassé(s) retiré(s)` : ''}`);
      } catch (e) {
        add('qbit', 'qBittorrent', 'bad', `injoignable (${e.message})`);
      }
    }
    for (const ix of autoIndexers().filter((x) => x.enabled !== false && (x.type === 'c411' || /c411/i.test(x.url || '')))) {
      const prof = auto.siteProfile[ix.id] || {};
      const ratio = autoSiteRatio(ix.id);
      if (prof.error) add(`site-${ix.id}`, `Ratio ${ix.name}`, 'warn', `estimé seulement${ratio != null ? ` (${ratio.toFixed(2)})` : ''} : ${prof.error}. Donne le droit « Profil (lecture) » à la clé API pour le vrai ratio et les périodes freeleech`);
      else if (ratio == null) add(`site-${ix.id}`, `Ratio ${ix.name}`, 'warn', 'inconnu pour l’instant : la garde du ratio attend');
      else add(`site-${ix.id}`, `Ratio ${ix.name}`, 'ok', `${ratio.toFixed(2)}${prof.allowed === false ? ' · téléchargement bloqué par le site' : ''}`);
      if (prof.allowed === false) add(`site-dl-${ix.id}`, `Compte ${ix.name}`, 'bad', 'le site bloque les téléchargements (ratio trop bas)');
    }
    add('cache', 'Cache AllDebrid / TorBox', secourDebridKey() || torboxKey() ? 'ok' : 'warn', [secourDebridKey() ? 'AllDebrid' : null, torboxKey() ? 'TorBox' : null].filter(Boolean).join(' + ') || 'aucune clé : sous le seuil, tout passera par le torrent du site');
    const bd = boostDisk();
    if (autoBoostCfg().enabled) {
      if (!bd) add('boost', 'Disque du booster', 'bad', `« ${autoBoostCfg().disk} » introuvable`);
      else {
        const di = await diskInfo(bd).catch(() => null);
        const free = di && di.free != null ? di.free : null;
        add('boost', 'Disque du booster', free != null && free < 25e9 ? 'warn' : 'ok', free != null ? `${(free / 1e9).toFixed(0)} Go libres sur ${bd.name}${free < 25e9 ? ' : le booster rend de la place tout seul' : ''}` : bd.name);
      }
      const late = auto.boostLastRun && Date.now() - Date.parse(auto.boostLastRun) > 3 * BOOST_EVERY;
      add('boost-run', 'Booster de seed', late ? 'warn' : 'ok', auto.boostLastRun ? `dernier passage ${late ? 'il y a plus de 3 h' : 'il y a moins de 3 h'}` : 'premier passage à venir');
      if (late) autoBoostRun().catch(() => {});
    }
    const prevBad = new Set(((auto.health && auto.health.checks) || []).filter((c) => c.level === 'bad').map((c) => c.id));
    const newBad = checks.filter((c) => c.level === 'bad' && !prevBad.has(c.id));
    auto.health = { at: new Date().toISOString(), checks };
    autoSave();
    if (newBad.length) notify({ title: '⚠️ Lumio Auto · partage', message: newBad.map((c) => `${c.label} : ${c.note}`).join(' · ').slice(0, 300), tags: ['warning'], click: 'lumio://auto' }).catch(() => {});
  } finally {
    healthBusy = false;
  }
}
setTimeout(() => autoHealthTick().catch(() => {}), 90_000);
setInterval(() => autoHealthTick().catch(() => {}), 15 * 60_000);

/** Onglet Seed de Lumio Auto : tout ce que le serveur fait tout seul pour le ratio (aucun réglage, aucun bouton). */
function autoSeedView() {
  const g0 = autoGuard();
  const sites = autoIndexers()
    .filter((x) => x.enabled !== false && x.type !== 'prowlarr')
    .map((ix) => {
      const ratio = autoSiteRatio(ix.id);
      const free = autoSiteFree(ix.id);
      return { id: ix.id, name: ix.name, ratio: ratio != null ? Math.round(ratio * 100) / 100 : null, real: Boolean(autoSiteProfile(ix.id)), freeleech: free, low: Boolean(g0.enabled && ratio != null && ratio < g0.ratio && !free) };
    });
  const seeding = auto.grabs.filter((g) => g.seeding);
  const routes = auto.grabs
    .filter((g) => g.client === 'qbit' || g.over)
    .slice(0, 25)
    .map((g) => ({
      id: g.id,
      title: g.title,
      release: g.release.title,
      size: g.size || g.release.size || 0,
      at: g.startedAt,
      via: g.over ? g.over.via : 'torrent',
      shared: g.over ? g.over.stage === 'seeding' : true,
      note: g.over && g.over.note ? g.over.note : null,
      low: Boolean(g.route && g.route.low),
      free: Boolean(g.release.freeleech),
      state: g.state,
      seeding: Boolean(g.seeding),
      ratio: g.ratio || 0,
      uploaded: g.uploaded || 0,
      upSpeed: g.seeding ? g.upSpeed || 0 : 0,
      hoursLeft: g.seeding && !g.over ? hrLeft(g.seedTime) : null,
      seedEnd: g.seedEnd || null,
    }));
  return {
    guard: { enabled: g0.enabled, ratio: g0.ratio, sites },
    // Compte aussi les torrents « partage seul » (booster) : même total que la liste « En partage »
    seeding: { count: seeding.length + boostActive().filter((b) => b.state === 'seeding').length, upSpeed: seeding.reduce((n, g) => n + (g.upSpeed || 0), 0) + boostActive().reduce((n, b) => n + (b.upSpeed || 0), 0), uploaded: seeding.reduce((n, g) => n + (g.uploaded || 0), 0) },
    routes,
    boost: autoBoostView(),
    cleaned: auto.cleanLog.slice(0, 25),
    health: auto.health || null,
    at: new Date().toISOString(),
  };
}

async function autoRatioReport() {
  await autoRatioTick().catch(() => {});
  let qb = null;
  try {
    const main = await (await qbitFetch('/api/v2/sync/maindata?rid=0')).json();
    const ss = (main && main.server_state) || {};
    qb = { up: Number(ss.alltime_ul) || 0, down: Number(ss.alltime_dl) || 0, upSpeed: Number(ss.up_info_speed) || 0, downSpeed: Number(ss.dl_info_speed) || 0, ratio: Number(ss.global_ratio) || null };
  } catch {}
  const sites = autoIndexers().map((ix) => {
    const st = auto.siteStats[ix.id] || { up: 0, down: 0, freeDown: 0 };
    const base = auto.ratioBase[ix.id] || null;
    const cap = 0; // quota par jour retiré
    const grabs = auto.grabs.filter((g) => grabSite(g) === ix.id);
    const seeding = grabs.filter((g) => g.seeding);
    const hr = seeding
      .filter((g) => !hrSafe(g.seedTime, g.ratio))
      .map((g) => ({ title: g.title, hoursLeft: hrLeft(g.seedTime), ratio: g.ratio ?? 0 }))
      .sort((a, b) => b.hoursLeft - a.hoursLeft);
    // Estimation du ratio sur le site = chiffres saisis (profil du site) + ce que Lumio a fait depuis
    let estimate = null;
    const prof = autoSiteProfile(ix.id);
    if (prof && prof.down > 0) estimate = { up: prof.up, down: prof.down, ratio: prof.ratio, since: prof.at, real: true };
    else if (base && base.down > 0) {
      const up = base.up + Math.max(0, st.up - (base.lumioUp || 0));
      const down = base.down + Math.max(0, st.down - (base.lumioDown || 0));
      estimate = { up, down, ratio: down > 0 ? Math.round((up / down) * 100) / 100 : null, since: base.at };
    }
    const days = Object.entries(auto.dlStats[ix.id] || {}).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 7).map(([day, bytes]) => ({ day, bytes }));
    return {
      id: ix.id,
      name: ix.name,
      type: ix.type || null,
      lumio: { up: st.up, down: st.down, freeDown: st.freeDown, ratio: st.down > 0 ? Math.round((st.up / st.down) * 100) / 100 : null },
      estimate,
      base,
      today: autoDlToday(ix.id),
      cap: cap ? cap * 1e9 : 0,
      days,
      seeding: seeding.length,
      upSpeed: seeding.reduce((n, g) => n + (g.upSpeed || 0), 0),
      hr,
      rules: ix.type === 'c411' || /c411/i.test(ix.name || '') ? ['Garder chaque torrent 72 h ou jusqu’au ratio 1 (Hit & Run)', 'Ratio global au-dessus de 1', 'Le freeleech ne compte pas en téléchargement'] : [],
    };
  });
  return { qbit: qb, sites, boost: autoBoostView(), at: new Date().toISOString() };
}

// ——— Résumé du soir (21 h) : envoyé / reçu dans la journée, partages, quota des sites ———
const parisNow = () => {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
  return { day: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, hour: d.getHours() };
};
/** État public (widget) : en ligne / hors ligne, compteurs, machine, disques ; aucun titre, aucune clé. */
async function publicStatusBody() {
  if (!publicStatusCache || Date.now() - publicStatusCache.at > 30_000) {
    const s = await status().catch(() => null);
    const pick = (k, x) =>
      x && x.configured !== false ? { ok: Boolean(x.ok), queue: typeof x.queue === 'number' ? x.queue : undefined, ms: x.ms || undefined, ...uptimeSummary(k) } : undefined;
    publicStatusCache = {
      at: Date.now(),
      body: s
        ? { lumio: { ok: true, version: VERSION, ...uptimeSummary('lumio') }, jellyfin: pick('jellyfin', s.jellyfin), radarr: pick('radarr', s.radarr), sonarr: pick('sonarr', s.sonarr), qbit: pick('qbit', s.qbit), vpn: pick('vpn', s.vpn), pending: s.lumio.pending }
        : { lumio: { ok: true, version: VERSION } },
    };
  }
  // Processeur et chaleur toujours frais (mesurés toutes les 2 s), sans détail sensible
  const last = sysHistory[sysHistory.length - 1] || {};
  // Disques : place libre / totale seulement (aucun titre)
  const disks = (await diskSummary().catch(() => [])).map((d) => ({ label: d.label, free: d.free, total: d.total }));
  return { ...publicStatusCache.body, machine: { cpu: last.cpu ?? null, temp: last.temp ?? null }, disks, at: new Date().toISOString() };
}

let widgetExtraCache = null;
async function widgetExtrasCached() {
  if (!widgetExtraCache || Date.now() - widgetExtraCache.at > 30_000) widgetExtraCache = { at: Date.now(), body: await widgetExtras().catch(() => ({})) };
  return widgetExtraCache.body;
}
/** Pour le widget de l'admin : torrents en partage (nombre, vitesse, Go envoyés) et lectures en cours sur Jellyfin. */
async function widgetExtras() {
  const out = {};
  const q = autoCfg().qbit || {};
  if (q.url) {
    try {
      const [list, main] = await Promise.all([
        qbitFetch('/api/v2/torrents/info?filter=completed').then((r) => r.json()),
        qbitFetch('/api/v2/sync/maindata?rid=0').then((r) => r.json()),
      ]);
      const st = (main && main.server_state) || {};
      const seeding = list.filter((t) => /UP$|^uploading$/.test(t.state) && t.state !== 'pausedUP' && t.state !== 'stoppedUP');
      const names = new Map(auto.grabs.filter((g) => g.hash).map((g) => [g.hash, g.title]));
      const ul = Number(st.alltime_ul) || 0;
      out.seed = {
        count: seeding.length,
        active: seeding.filter((t) => t.upspeed > 0).length,
        up: Number(st.up_info_speed) || seeding.reduce((n, t) => n + (t.upspeed || 0), 0),
        total: ul,
        today: auto.daySnap && auto.daySnap.ul <= ul ? ul - auto.daySnap.ul : null,
        top: seeding
          .filter((t) => t.upspeed > 0)
          .sort((a, b) => b.upspeed - a.upspeed)
          .slice(0, 3)
          .map((t) => ({ title: names.get(t.hash) || String(t.name).replace(/[._]+/g, ' ').slice(0, 40), up: t.upspeed, ratio: Math.round((Number(t.ratio) || 0) * 100) / 100 })),
      };
    } catch {}
  }
  const token = jfAdminToken || process.env.JELLYFIN_API_KEY;
  if (token) {
    try {
      const r = await fetch(`${JELLYFIN_URL}/Sessions?ActiveWithinSeconds=120`, { headers: jfHeaders(token) });
      const list = r.ok ? await r.json() : [];
      out.watching = list
        .filter((x) => x.NowPlayingItem && x.UserName)
        .slice(0, 4)
        .map((x) => {
          const it = x.NowPlayingItem;
          const ep = it.Type === 'Episode' && it.SeriesName ? `${it.SeriesName} · S${it.ParentIndexNumber ?? '?'}E${it.IndexNumber ?? '?'}` : it.Name;
          const pos = x.PlayState && x.PlayState.PositionTicks;
          return { user: x.UserName, title: ep, progress: it.RunTimeTicks && pos ? Math.round((pos / it.RunTimeTicks) * 100) : null, paused: Boolean(x.PlayState && x.PlayState.IsPaused), device: x.DeviceName || null };
        });
    } catch {}
  }
  return out;
}

// ——— Jellyfin réservé à Lumio et Lumio TV (membres) ———
// Les autres applis (Jellyfin d'une télé, navigateur…) demandent souvent une conversion : ffmpeg à 100 % du processeur.
// Toutes les 20 s : la lecture d'un membre hors Lumio est arrêtée, un message s'affiche, et l'appareil est déconnecté.
// L'admin reste libre. Réglage : config.jfLumioOnly (vrai par défaut).
const JF_LUMIO_CLIENTS = /lumio|nuvio/i;
let jfUsersCache = { at: 0, admins: new Set() };
const jfKicked = new Map(); // DeviceId → date (évite de répéter le message)
async function jfLumioOnlyTick() {
  if (config.jfLumioOnly === false) return;
  const token = process.env.JELLYFIN_API_KEY || jfAdminToken;
  if (!token) return;
  try {
    if (Date.now() - jfUsersCache.at > 10 * 60e3) {
      const ur = await fetch(`${JELLYFIN_URL}/Users`, { headers: jfHeaders(token) });
      if (ur.ok) jfUsersCache = { at: Date.now(), admins: new Set((await ur.json()).filter((u) => u.Policy && u.Policy.IsAdministrator).map((u) => u.Id)) };
    }
    const r = await fetch(`${JELLYFIN_URL}/Sessions?ActiveWithinSeconds=300`, { headers: jfHeaders(token) });
    if (!r.ok) return;
    for (const x of await r.json()) {
      if (!x.UserId || jfUsersCache.admins.has(x.UserId)) continue;
      if (JF_LUMIO_CLIENTS.test(String(x.Client || ''))) continue;
      const id = x.Id;
      const dev = x.DeviceId;
      if (x.NowPlayingItem) await fetch(`${JELLYFIN_URL}/Sessions/${id}/Playing/Stop`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
      if (!jfKicked.has(dev) || Date.now() - jfKicked.get(dev) > 60e3) {
        await fetch(`${JELLYFIN_URL}/Sessions/${id}/Message`, {
          method: 'POST',
          headers: { ...jfHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ Header: 'Lumio', Text: 'Ce serveur se regarde avec l’appli Lumio (téléphone) ou Lumio TV (télé). Installe-la : lumio.wawanono.lol', TimeoutMs: 15000 }),
        }).catch(() => {});
      }
      // Déconnexion de l'appareil (son jeton est supprimé) — au plus une fois par minute
      if (dev && (!jfKicked.has(dev) || Date.now() - jfKicked.get(dev) > 60e3)) {
        jfKicked.set(dev, Date.now());
        setTimeout(() => fetch(`${JELLYFIN_URL}/Devices?id=${encodeURIComponent(dev)}`, { method: 'DELETE', headers: jfHeaders(token) }).catch(() => {}), 8000);
        console.log(`Jellyfin : ${x.UserName} sur « ${x.Client} » (${x.DeviceName || dev}) — pas Lumio, lecture arrêtée et appareil déconnecté`);
      }
    }
  } catch {}
}
setInterval(jfLumioOnlyTick, 20e3);

// ——— Conversion AV1 → H.265 (Lumio Auto) ———
// Beaucoup de box TV (Chromecast, anciennes Shield) n'ont pas de puce pour l'AV1 : micro-saccades. Le serveur convertit
// ces fichiers en H.265 avec la puce Intel (Quick Sync / VAAPI) : l'AV1 est décodé par le processeur, le H.265 encodé
// par la puce (~2,5× la vitesse de lecture sur l'OptiPlex). Audio, sous-titres et chapitres sont recopiés tels quels.
// Le fichier converti remplace l'original au même endroit (Jellyfin garde vu / pas vu), seulement s'il dure pareil.
// Un fichier à la fois, en priorité basse, la nuit (nouveau fichier lancé entre 3 h et 7 h, heure de Paris).
// Réglage : config.av1Convert (vrai par défaut).
const av1 = { queue: [], current: null, done: [], failed: [], at: 0 };
const AV1_DEV = '/dev/dri/renderD128';
async function av1Scan() {
  const token = process.env.JELLYFIN_API_KEY || jfAdminToken || jfIndexToken;
  if (!token) return [];
  const out = [];
  for (const t of ['Movie', 'Episode']) {
    const r = await fetch(`${JELLYFIN_URL}/Items?Recursive=true&IncludeItemTypes=${t}&Fields=MediaStreams,Path&EnableImages=false&EnableUserData=false`, { headers: jfHeaders(token) }).catch(() => null);
    if (!r || !r.ok) continue;
    for (const i of (await r.json()).Items || []) {
      const v = (i.MediaStreams || []).find((m) => m.Type === 'Video');
      if (v && v.Codec === 'av1' && i.Path) out.push({ path: i.Path, title: i.Type === 'Episode' ? `${i.SeriesName} · S${i.ParentIndexNumber}E${i.IndexNumber}` : i.Name });
    }
  }
  return out;
}
async function av1Duration(file) {
  const o = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 60_000 }).catch(() => '');
  return Number(String(o).trim()) || 0;
}
async function av1Convert(job) {
  const { spawn } = require('child_process');
  const src = job.path;
  const tmp = src.replace(/\.[^./]+$/, '') + '.lumio-h265.part.mkv';
  const len = await av1Duration(src);
  job.duration = len;
  await new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1', '-y', '-init_hw_device', `vaapi=va:${AV1_DEV}`, '-filter_hw_device', 'va', '-i', src,
      '-map', '0:v:0', '-map', '0:a?', '-map', '0:s?', '-map', '0:t?', '-map_metadata', '0', '-map_chapters', '0',
      '-c', 'copy', '-vf', 'format=nv12,hwupload', '-c:v:0', 'hevc_vaapi', '-qp', '24', '-max_muxing_queue_size', '4096', tmp];
    const c = spawn('nice', ['-n', '19', 'ffmpeg', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    job.proc = c;
    let err = '';
    c.stdout.on('data', (d) => {
      const m = String(d).match(/out_time_us=(\d+)/g);
      if (m && len) job.pct = Math.min(99, Math.round((Number(m[m.length - 1].split('=')[1]) / 1e6 / len) * 100));
    });
    c.stderr.on('data', (d) => (err += d));
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(job.cancelled ? 'Annulé' : err.trim().split('\n').pop() || `ffmpeg ${code}`))));
  }).catch(async (e) => {
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  });
  // Sécurité : le fichier converti doit durer comme l'original (à 2 s près) avant de le remplacer
  const got = await av1Duration(tmp);
  if (!got || (len && Math.abs(got - len) > 2)) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw new Error(`durée différente (${Math.round(got)} s au lieu de ${Math.round(len)} s), original gardé`);
  }
  const before = (await fs.promises.stat(src)).size;
  await fs.promises.rename(tmp, src);
  job.sizes = { before, after: (await fs.promises.stat(src)).size };
}
// Heure de Paris (le serveur tourne en UTC)
const parisHour = () => Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Paris' }).format(new Date()));
async function av1Tick(force = false) {
  if (config.av1Convert === false && !force) return;
  if (av1.current) return;
  // La nuit seulement, quand personne ne regarde : un nouveau fichier ne démarre qu'entre 3 h et 7 h (heure de Paris)
  if (!force && !av1.forced) {
    const h = parisHour();
    if (h < 3 || h >= 7) return;
  }
  if (!av1.queue.length && (force || Date.now() - av1.at > 6 * 3600e3)) {
    av1.at = Date.now();
    if (!fs.existsSync(AV1_DEV)) return;
    const seen = new Set([...av1.failed.map((x) => x.path)]);
    av1.queue = (await av1Scan().catch(() => [])).filter((x) => !seen.has(x.path));
  }
  const job = av1.queue.shift();
  if (!job) return;
  av1.current = { ...job, pct: 0, started: Date.now() };
  try {
    await av1Convert(av1.current);
    const j = av1.current;
    av1.done.unshift({ path: j.path, title: j.title, at: Date.now(), minutes: Math.round((Date.now() - j.started) / 60e3), sizes: j.sizes });
    console.log(`Conversion AV1 → H.265 : ${j.title} (${Math.round((Date.now() - j.started) / 60e3)} min)`);
    if (!av1.queue.length) notify({ title: '🎞️ Conversion H.265 terminée', message: `${av1.done.length} fichier(s) converti(s) : plus d'AV1 dans la bibliothèque`, tags: 'film_frames' }).catch(() => {});
  } catch (e) {
    const j = av1.current;
    if (!j.cancelled) av1.failed.unshift({ path: j.path, title: j.title, at: Date.now(), error: String(e.message || e) });
    console.log(`Conversion AV1 → H.265 en échec : ${j.title} — ${e.message || e}`);
  } finally {
    av1.current = null;
    av1.done = av1.done.slice(0, 50);
    av1.failed = av1.failed.slice(0, 50);
    if (!av1.queue.length) av1.forced = false;
    setTimeout(() => av1Tick().catch(() => {}), 5000);
  }
}
setTimeout(() => av1Tick().catch(() => {}), 3 * 60e3);
setInterval(() => av1Tick().catch(() => {}), 10 * 60e3);

async function autoSummaryTick() {
  const q = autoCfg().qbit || {};
  if (!q.url || !autoOn()) return;
  let st;
  try {
    st = (await (await qbitFetch('/api/v2/sync/maindata?rid=0')).json()).server_state || {};
  } catch {
    return;
  }
  const ul = Number(st.alltime_ul) || 0;
  const dl = Number(st.alltime_dl) || 0;
  const { day, hour } = parisNow();
  // Point de départ de la journée (premier passage après minuit)
  if (!auto.daySnap || auto.daySnap.day !== day) {
    auto.daySnap = { day, ul, dl };
    autoSave();
    return;
  }
  if (hour < 21 || auto.lastSummary === day || autoSeed().summary === false) return;
  auto.lastSummary = day;
  autoSave();
  const go = (b) => `${(Math.max(0, b) / 1e9).toFixed(1)} Go`;
  const seeding = auto.grabs.filter((g) => g.seeding).length;
  const quotas = []; // quota par jour retiré
  const total = Number(st.global_ratio) || null;
  notify({
    title: '📊 Lumio · ta journée',
    message: `↑ ${go(ul - auto.daySnap.ul)} envoyés · ↓ ${go(dl - auto.daySnap.dl)} reçus\n${seeding} en partage${total ? ` · ratio qBittorrent ${total}` : ''}${quotas.length ? `\nQuota : ${quotas.join(' · ')}` : ''}`,
    tags: ['bar_chart'],
    click: 'lumio://auto',
  });
}
setTimeout(() => autoSummaryTick().catch(() => {}), 60_000);
setInterval(() => autoSummaryTick().catch(() => {}), 10 * 60_000);

// ——— Port du VPN : Gluetun ouvre un port chez ProtonVPN (il change à chaque connexion) ; on le recopie dans qBittorrent ———
// (la commande de Gluetun échoue quand qBittorrent redémarre en même temps, et le port retombait à 0)
let vpnPort = { port: null, at: null, error: null, fixed: null };
const gluetunBase = () => {
  const q = autoCfg().qbit || {};
  if (q.gluetun) return String(q.gluetun).replace(/\/+$/, '');
  try {
    const u = new URL(q.url);
    return `${u.protocol}//${u.hostname}:8000`;
  } catch {
    return null;
  }
};
// Clé de l'API de Gluetun (son serveur de contrôle est protégé) : variable d'environnement, ou fichier dans le dossier
// de données de Lumio (jamais dans le code ni dans Git)
const gluetunKey = () => {
  if (process.env.GLUETUN_API_KEY) return process.env.GLUETUN_API_KEY.trim();
  try {
    return fs.readFileSync(path.join(DATA_DIR, 'gluetun-api-key'), 'utf8').trim() || null;
  } catch {
    return null;
  }
};
async function vpnPortTick() {
  const q = autoCfg().qbit || {};
  if (!q.url) return;
  const base = gluetunBase();
  if (!base) return;
  let port = null;
  vpnPort.error = null;
  for (const p2 of ['/v1/portforward', '/v1/openvpn/portforwarded']) {
    try {
      const key = gluetunKey();
      const r = await fetch(`${base}${p2}`, { headers: key ? { 'X-API-Key': key } : {}, signal: AbortSignal.timeout(5000) });
      if (r.status === 401) {
        vpnPort.error = key ? 'Gluetun refuse la clé de son API (vérifie GLUETUN_API_KEY)' : 'Gluetun demande une clé pour son API';
        continue;
      }
      if (!r.ok) continue;
      const j = await r.json();
      port = Number(j.port || (Array.isArray(j.ports) && j.ports[0])) || null;
      if (port) {
        vpnPort.error = null;
        break;
      }
    } catch (e) {
      vpnPort.error = `Gluetun injoignable (${netError(e)})`;
    }
  }
  vpnPort.at = new Date().toISOString();
  if (!port) {
    vpnPort.port = null;
    if (!vpnPort.error) vpnPort.error = 'aucun port ouvert par le VPN pour le moment';
    return;
  }
  vpnPort.port = port;
  vpnPort.error = null;
  try {
    const pref = await (await qbitFetch('/api/v2/app/preferences')).json();
    if (Number(pref.listen_port) !== port || (pref.current_network_interface && pref.current_network_interface !== 'tun0')) {
      await qbitFetch('/api/v2/app/setPreferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ json: JSON.stringify({ listen_port: port, current_network_interface: 'tun0', random_port: false, upnp: false }) }),
      });
      vpnPort.fixed = new Date().toISOString();
      autoLog(`qBittorrent : port du VPN remis à ${port} (il était à ${pref.listen_port})`);
    }
  } catch (e) {
    vpnPort.error = `qBittorrent : ${e.message}`;
  }
}
setTimeout(() => vpnPortTick().catch(() => {}), 30_000);
setInterval(() => vpnPortTick().catch(() => {}), 2 * 60_000);
setInterval(() => autoSearchTick().catch(() => {}), 5 * 60_000);
let autoRssLast = 0;
setInterval(() => {
  if (Date.now() - autoRssLast < autoProfile().rssEveryMin * 60e3) return;
  autoRssLast = Date.now();
  autoRssTick().catch(() => {});
}, 60_000);

// ——— Ajout d'un titre (demande validée, ou à la main) ———
async function autoAdd({ type, tmdbId, tvdbId, title, seasons, folderPath, future, requestId }) {
  type = type === 'tv' ? 'tv' : 'movie';
  tmdbId = Number(tmdbId);
  if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
  let item = findItem(type, tmdbId);
  if (!item) {
    // Les nouvelles saisons ne partent jamais toutes seules : on les demande (sauf « suivre la suite » activé sur la fiche)
    item = { id: autoId(), type, tmdbId, tvdbId: tvdbId || null, title: title || `#${tmdbId}`, seasons: [], future: future === true, requestIds: [], addedAt: new Date().toISOString(), nextSearch: 0 };
    auto.items.unshift(item);
  }
  if (folderPath) item.folderPath = folderPath;
  if (!item.folderPath) {
    const f = autoResolveFolder(type === 'movie' ? 'radarr' : 'sonarr', null);
    item.folderPath = f ? f.path : null;
  }
  if (type === 'tv') {
    const asked = (seasons || []).map(Number).filter((n) => n > 0);
    for (const n of asked) if (!item.seasons.includes(n)) item.seasons.push(n);
    item.seasons.sort((a, b) => a - b);
    // Saisons demandées (Télécharger / Demander) : tous leurs épisodes, même anciens — sinon une série déjà suivie
    // depuis la bibliothèque n'attendait que les épisodes diffusés après son ajout (« rien ne manque » à tort)
    if (asked.length) item.fullSeasons = [...new Set([...(item.fullSeasons || []), ...asked])];
    if (/anim/i.test(String(item.folderPath || ''))) item.anime = true;
  }
  if (requestId && !item.requestIds.includes(requestId)) item.requestIds.push(requestId);
  item.paused = false;
  item.nextSearch = 0;
  item.fails = 0;
  await autoMeta(item, true).catch((e) => (item.note = `TMDB : ${e.message}`));
  // Série demandée sans saison précise : toutes les saisons parues
  if (type === 'tv' && requestId && !(seasons || []).length && !item.seasons.length && item.meta && item.meta.seasons) {
    const all = Object.keys(item.meta.seasons).map(Number).filter((n) => n > 0);
    item.seasons = all.sort((a, b) => a - b);
    item.fullSeasons = [...new Set([...(item.fullSeasons || []), ...all])];
  }
  autoSave();
  autoLog(`${item.title} ajouté${type === 'tv' ? ` (saisons ${item.seasons.join(', ') || '—'})` : ''}`);
  autoEvent(item, 'added', requestId ? 'Demande validée : ajouté au suivi' : 'Ajouté à la main au suivi');
  setTimeout(() => autoSearchTick().catch(() => {}), 1500);
  return item;
}

/** Demande validée → Lumio Auto (à la place de Radarr / Sonarr quand il est activé). */
/** Demandes validées avant l'activation de Lumio Auto, encore chez Radarr / Sonarr. */
const autoAdoptable = () => requests.filter((r) => r.status === RequestStatus.APPROVED && r.via !== 'auto' && !(r.via === 'secour' && r.secour && ['queued', 'running'].includes(r.secour.state)));
async function autoFromRequest(r) {
  // Profil 4K H.265 choisi à la demande (ou à la validation) : le titre est suivi en 4K
  const uk = autoItemKey(r.type === 'tv' ? 'tv' : 'movie', r.tmdbId);
  if (r.uhd) auto.uhd[uk] = true;
  else if (r.uhdChoice === false) delete auto.uhd[uk]; // 1080p choisi : le titre repasse en profil normal
  await autoAdd({ type: r.type, tmdbId: r.tmdbId, tvdbId: r.tvdbId, title: r.title, seasons: r.seasons, folderPath: r.rootFolderPath, requestId: r.id });
  r.via = 'auto';
}

/** File de téléchargement (onglet Demandes → Téléchargements) quand Lumio Auto remplace Radarr / Sonarr. */
function autoQueue() {
  const fmt = (sec) => (sec > 0 ? `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}` : undefined);
  const records = auto.grabs
    .filter((g) => ['sent', 'downloading', 'importing'].includes(g.state))
    .map((g, i) => {
      const item = auto.items.find((x) => x.id === g.itemId) || {};
      const size = g.size || g.release.size || 0;
      const [sn, ep] = g.episodes.length === 1 && g.episodes[0] !== 'movie' ? g.episodes[0].split(':').map(Number) : [];
      return {
        id: i + 1,
        source: item.type === 'movie' ? 'radarr' : 'sonarr',
        title: g.release.title,
        status: g.paused ? 'paused' : g.state === 'sent' ? 'queued' : g.state === 'importing' ? 'importing' : 'downloading',
        trackedDownloadState: g.paused ? 'paused' : g.state === 'importing' ? 'importing' : g.state === 'sent' ? 'queued' : 'downloading',
        size,
        sizeleft: Math.max(0, size - (g.downloaded || Math.round((size * (g.progress || 0)) / 100))),
        timeleft: fmt(g.eta),
        downloadClient: `Lumio Auto · ${CLIENT_LABEL[g.client] || g.client}`,
        errorMessage: /bloqué|erreur|manquants/.test(g.statusText || '') ? `${CLIENT_LABEL[g.client] || g.client} : ${g.statusText}` : undefined,
        movie: item.type === 'movie' ? { title: item.title, tmdbId: item.tmdbId, year: item.year } : undefined,
        series: item.type === 'tv' ? { title: item.title, tvdbId: item.tvdbId, tmdbId: item.tmdbId } : undefined,
        episode: sn ? { seasonNumber: sn, episodeNumber: ep } : undefined,
      };
    });
  return { records, errors: [] };
}
/** « Relancer la recherche » d'une demande : Lumio Auto cherche tout de suite sur les indexeurs. */
async function autoRecheck(r) {
  if (r.via !== 'auto') {
    await autoFromRequest(r);
    saveRequests();
  }
  let item = findItem(r.type === 'movie' ? 'movie' : 'tv', r.tmdbId);
  if (!item) return { found: false, message: 'Titre introuvable dans Lumio Auto.' };
  // Les saisons de la demande sont (re)mises dans le suivi, en entier (anciens épisodes compris)
  if (item.type === 'tv') item = await autoAdd({ type: 'tv', tmdbId: r.tmdbId, tvdbId: r.tvdbId, title: r.title, seasons: r.seasons, requestId: r.id });
  if (auto.grabs.some((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state))) return { found: true, message: 'Déjà en téléchargement.' };
  item.paused = false;
  item.fails = 0;
  item.nextSearch = 0;
  item.nextUpgrade = 0;
  await autoSearchTick().catch(() => {});
  if (auto.grabs.some((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state))) return { found: true, message: 'Version trouvée, le téléchargement démarre.' };
  if (item.needsChoice) return { found: false, message: 'Aucune version ne correspond au profil : choisis-en une dans l’onglet Auto (recherche interactive).' };
  return { found: false, message: `Lumio Auto : ${item.note || 'toujours rien pour le moment'}.` };
}
/** Demande supprimée : Lumio Auto arrête de la suivre (et annule ses téléchargements en cours). */
async function autoForgetRequest(r, deleteFiles = false) {
  const item = findItem(r.type === 'movie' ? 'movie' : 'tv', r.tmdbId);
  if (!item) return null;
  item.requestIds = (item.requestIds || []).filter((x) => x !== r.id);
  if (item.requestIds.length) {
    autoSave();
    return 'Le titre reste suivi pour une autre demande.';
  }
  for (const g of auto.grabs.filter((x) => x.itemId === item.id && ['sent', 'downloading'].includes(x.state))) {
    if (['alldebrid', 'movix'].includes(g.client)) {
      const job = downloads.find((d) => d.id === g.jobId);
      if (job) job.cancelled = true;
    }
    await autoCleanup(g, null);
    g.state = 'failed';
    g.error = 'demande supprimée';
  }
  auto.items = auto.items.filter((x) => x !== item);
  autoLog(`${item.title} : demande supprimée, plus suivi`);
  let msg = 'Lumio Auto ne le suit plus, fichiers gardés.';
  if (deleteFiles) {
    // Le dossier du titre seulement (jamais la racine de la bibliothèque)
    try {
      const kind = item.type === 'movie' ? 'radarr' : 'sonarr';
      const dest = autoResolveFolder(kind, item.folderPath);
      const dir =
        item.type === 'movie'
          ? dest && path.join(dest.path, `${safeFile(`${item.title}${item.year ? ` (${item.year})` : ''}`)} [tmdbid-${item.tmdbId}]`)
          : await seriesDir(item);
      const roots = [...autoFolderChoices('radarr'), ...autoFolderChoices('sonarr')].map((f) => path.resolve(f.path));
      if (dir && fs.existsSync(dir) && !roots.includes(path.resolve(dir)) && roots.some((r0) => path.resolve(dir).startsWith(r0 + path.sep))) {
        await fs.promises.rm(dir, { recursive: true, force: true });
        msg = 'Lumio Auto ne le suit plus, fichiers supprimés.';
        library = null;
      } else msg = 'Lumio Auto ne le suit plus (aucun dossier à supprimer trouvé).';
    } catch (e) {
      msg = `Lumio Auto ne le suit plus, mais les fichiers n’ont pas pu être supprimés (${e.message}).`;
    }
  }
  delete auto.have[autoItemKey(item.type, item.tmdbId)];
  delete auto.haveCodec[autoItemKey(item.type, item.tmdbId)];
  autoSave();
  return msg;
}
/** Lumio Auto actif : les demandes validées avant son activation passent chez lui (plus de lien avec Radarr / Sonarr). */
async function autoAdoptAll() {
  if (!autoOn()) return 0;
  let n = 0;
  for (const r of autoAdoptable()) {
    try {
      await autoFromRequest(r);
      n++;
    } catch (e) {
      autoLog(`${r.title} : reprise impossible (${e.message})`, 'warn');
    }
  }
  if (n) {
    saveRequests();
    autoLog(`${n} demande(s) reprise(s) de Radarr / Sonarr`);
  }
  return n;
}
setTimeout(() => autoAdoptAll().catch(() => {}), 20_000);

/**
 * Comme Sonarr : les séries encore en cours de diffusion déjà dans Jellyfin sont suivies (nouveaux épisodes chaque semaine),
 * même sans demande dans Lumio. On suit la dernière saison présente et les suivantes ; les épisodes déjà diffusés
 * qui manquent dans ces saisons sont téléchargés aussi.
 */
let autoFollowBusy = false;
async function autoFollowLibrary() {
  if (!autoOn() || autoFollowBusy || !tmdbKey()) return { added: [] };
  autoFollowBusy = true;
  const added = [];
  try {
    const idx = await loadJfIndex();
    if (!idx) return { added, error: 'Jellyfin pas encore joignable (un admin doit ouvrir Lumio une fois)' };
    for (const [tmdbId, jf] of idx.seriesJf) {
      if (findItem('tv', tmdbId) || auto.unfollowed.includes(tmdbId)) continue;
      const tv = await tmdbGet(`/tv/${tmdbId}`).catch(() => null);
      if (!tv || !['Returning Series', 'In Production', 'Planned'].includes(tv.status)) continue;
      const have = [...(idx.series.get(tmdbId) || [])];
      const last = have.length ? Math.max(...have) : null;
      const tmdbSeasons = (tv.seasons || []).map((x) => x.season_number).filter((n) => n > 0);
      // Seulement la saison en cours (la dernière présente) ; une autre saison se demande
      const seasons = last ? [last] : tmdbSeasons.slice(-1);
      if (!seasons.length) continue;
      const folder = jf.path ? path.dirname(jf.path) : null;
      try {
        await autoAdd({ type: 'tv', tmdbId, tvdbId: (tv.external_ids && tv.external_ids.tvdb_id) || null, title: tv.name, seasons, folderPath: folder, future: false });
        const it = findItem('tv', tmdbId);
        if (it) it.since = new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 10);
        if (it) autoEvent(it, 'added', `Série en cours dans la bibliothèque : nouveaux épisodes de la saison ${seasons.join(', ')} suivis`);
        added.push(tv.name);
      } catch (e) {
        autoLog(`${tv.name} : suivi impossible (${e.message})`, 'warn');
      }
    }
    if (added.length) {
      autoLog(`${added.length} série(s) en cours de la bibliothèque maintenant suivie(s) : ${added.slice(0, 12).join(', ')}${added.length > 12 ? '…' : ''}`);
      notify({ title: '📺 Lumio Auto', message: `${added.length} série(s) en cours suivie(s) : nouveaux épisodes téléchargés chaque semaine`, tags: ['tv'], click: 'lumio://auto' });
    }
    return { added };
  } finally {
    autoFollowBusy = false;
  }
}
setTimeout(() => autoFollowLibrary().catch((e) => autoLog(`séries en cours : ${e.message}`, 'warn')), 90_000);

/**
 * « À compléter » : pour chaque série de Jellyfin, les épisodes déjà diffusés qui manquent (saison par saison).
 * Rien ne part tout seul : c'est l'admin qui lance une saison depuis l'onglet Auto. Recalculé toutes les 12 h.
 */
function autoUnhide(tmdbId) {
  auto.missingHidden = auto.missingHidden.filter((x) => x !== tmdbId);
}
let missingScan = { at: 0, busy: false, series: [] };
async function autoMissingScan() {
  if (missingScan.busy || !tmdbKey()) return missingScan;
  missingScan.busy = true;
  try {
    const idx = await loadJfIndex();
    const token = process.env.JELLYFIN_API_KEY || jfIndexToken;
    if (!idx || !token) return missingScan;
    // Tous les épisodes présents, en une requête
    const q = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Episode', IsMissing: 'false', EnableImages: 'false', EnableUserData: 'false', Fields: 'ParentId' });
    const r = await fetch(`${JELLYFIN_URL}/Items?${q}`, { headers: jfHeaders(token), signal: AbortSignal.timeout(60000) });
    const eps = r.ok ? (await r.json()).Items || [] : [];
    const haveBy = new Map(); // id Jellyfin de la série → Set("s:e")
    for (const e of eps) {
      if (e.LocationType === 'Virtual' || e.ParentIndexNumber == null || e.IndexNumber == null || !e.SeriesId) continue;
      if (!haveBy.has(e.SeriesId)) haveBy.set(e.SeriesId, new Set());
      for (let n = e.IndexNumber; n <= (e.IndexNumberEnd || e.IndexNumber); n++) haveBy.get(e.SeriesId).add(`${e.ParentIndexNumber}:${n}`);
    }
    const today = new Date().toISOString().slice(0, 10);
    const out = [];
    for (const [tmdbId, jf] of idx.seriesJf) {
      const have = new Set([...(haveBy.get(jf.id) || []), ...(auto.have[autoItemKey('tv', tmdbId)] || [])]);
      const base = await tmdbGet(`/tv/${tmdbId}`).catch(() => null);
      if (!base) continue;
      const nums = (base.seasons || []).map((x) => x.season_number).filter((n) => n > 0);
      if (!nums.length) continue;
      const seasonsData = {};
      for (let i = 0; i < nums.length; i += 20) {
        const part = nums.slice(i, i + 20);
        const d = await tmdbGet(`/tv/${tmdbId}`, { append_to_response: part.map((n) => `season/${n}`).join(',') }).catch(() => null);
        for (const n of part) seasonsData[n] = (d && d[`season/${n}`] && d[`season/${n}`].episodes) || [];
      }
      const item = findItem('tv', tmdbId);
      const busy = new Set(item ? auto.grabs.filter((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state)).flatMap((g) => g.episodes || []) : []);
      const seasons = [];
      for (const n of nums) {
        const all = seasonsData[n];
        const aired = all.filter((e) => e.air_date && e.air_date <= today);
        const missing = aired.filter((e) => !have.has(`${n}:${e.episode_number}`)).map((e) => e.episode_number);
        if (!missing.length) continue;
        seasons.push({ season: n, missing, aired: aired.length, total: all.length, have: aired.length - missing.length, busy: missing.filter((e) => busy.has(`${n}:${e}`)).length, asked: Boolean(item && item.seasons.includes(n) && (!item.since || (item.fullSeasons || []).includes(n))), askedEps: item ? missing.filter((e) => (item.extraEps || []).includes(`${n}:${e}`)) : [] });
      }
      if (!seasons.length) continue;
      out.push({ tmdbId, title: base.name, year: base.first_air_date ? Number(base.first_air_date.slice(0, 4)) : null, poster: base.poster_path ? `https://image.tmdb.org/t/p/w185${base.poster_path}` : null, status: base.status, followed: Boolean(item), seasons, missing: seasons.reduce((n, x) => n + x.missing.length, 0) });
      await new Promise((ok) => setTimeout(ok, 120)); // doux avec TMDB
    }
    out.sort((a, b) => a.title.localeCompare(b.title, 'fr'));
    missingScan = { at: Date.now(), busy: false, series: out };
    return missingScan;
  } finally {
    missingScan.busy = false;
  }
}
setTimeout(() => autoMissingScan().catch((e) => autoLog(`à compléter : ${e.message}`, 'warn')), 150_000);
setInterval(() => autoMissingScan().catch(() => {}), 12 * 3600e3);
setInterval(() => autoFollowLibrary().catch(() => {}), 12 * 3600e3);

/** Progression d'une demande passée par Lumio Auto (même forme que la file Radarr / Sonarr). */
function autoDownloadOf(r) {
  const item = findItem(r.type === 'movie' ? 'movie' : 'tv', r.tmdbId);
  if (!item) return undefined;
  const gs = auto.grabs.filter((g) => g.itemId === item.id && ['sent', 'downloading', 'importing'].includes(g.state));
  if (!gs.length)
    return {
      state: 'searching',
      via: 'auto',
      progress: null,
      title: item.needsChoice ? 'Lumio Auto · à toi de choisir une version (onglet Auto)' : `Lumio Auto · ${item.searching ? `recherche ${item.searching}` : item.note || 'recherche en cours'}`,
    };
  const g = gs[0];
  return {
    state: 'downloading',
    via: 'auto',
    progress: g.progress || 0,
    count: gs.length > 1 ? gs.length : undefined,
    title: `Lumio Auto · ${g.state === 'importing' ? 'rangement' : g.release.title}`,
  };
}

const publicIndexer = (ix) => ({ ...ix, todayGb: Math.round(autoDlToday(ix.id) / 1e8) / 10, key: undefined, hasKey: Boolean(ix.key), status: idxStatus.get(ix.id) || null, callsLastHour: (idxCalls.get(ix.id) || []).filter((t) => Date.now() - t < 3600e3).length });
function publicItem(item) {
  const gs = auto.grabs.filter((g) => g.itemId === item.id);
  return {
    id: item.id,
    type: item.type,
    tmdbId: item.tmdbId,
    title: item.title,
    year: item.year,
    anime: Boolean(item.anime),
    seasons: item.seasons,
    future: item.future === true,
    folderPath: item.folderPath,
    paused: Boolean(item.paused),
    note: item.note || null,
    available: item.meta ? item.meta.available !== false : null,
    availableFrom: item.meta ? item.meta.availableFrom || null : null,
    have: (auto.have[autoItemKey(item.type, item.tmdbId)] || []).length,
    nextSearch: item.nextSearch ? new Date(item.nextSearch).toISOString() : null,
    lastSearch: item.lastSearch || null,
    active: gs.filter((g) => ['sent', 'downloading', 'importing'].includes(g.state)).length,
    searching: item.searching || null,
    lastReport: item.lastReport || null,
    needsChoice: Boolean(item.needsChoice),
    uhd: isUhd(item),
    have4k: (auto.have4k[autoItemKey(item.type, item.tmdbId)] || []).length,
    imdbId: item.imdbId || null,
    events: (item.events || []).slice(0, 25),
    requestedBy: [...new Set(requests.filter((r) => (item.requestIds || []).includes(r.id)).map((r) => r.requestedBy && r.requestedBy.name).filter(Boolean))],
    addedAt: item.addedAt || null,
  };
}

async function autoRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/auto')) return false;
  requireAdmin(user);
  const c = autoCfg();
  if (req.method === 'GET' && p === '/api/auto/state') {
    send(res, 200, {
      enabled: autoActive(),
      debridOnly: autoDebridOnly(),
      client: ['alldebrid', 'qbit'].includes(c.client) ? c.client : 'rdt',
      qbit: { url: (c.qbit || {}).url || '', user: (c.qbit || {}).user || '', hasPass: Boolean((c.qbit || {}).pass), category: qbitCategory(), remotePath: (c.qbit || {}).remotePath || '/downloads', localRoot: (c.qbit || {}).localRoot || '', localFolder: (c.qbit || {}).localFolder || 'downloads/qbit' },
      seed: autoSeed(),
      vpnPort,
      rdt: { url: (c.rdt || {}).url || '', user: (c.rdt || {}).user || '', hasPass: Boolean((c.rdt || {}).pass), category: rdtCategory(), remotePath: (c.rdt || {}).remotePath || '/data/downloads', localRoot: (c.rdt || {}).localRoot || '', localFolder: (c.rdt || {}).localFolder || 'downloads' },
      alldebrid: Boolean(process.env.ALLDEBRID_KEY || config.alldebridKey),
      profile: autoProfile(),
      indexers: autoIndexers().map(publicIndexer),
      folders: { movie: autoFolderChoices('radarr'), tv: autoFolderChoices('sonarr'), defaults: c.folders || {} },
      disks: disks().map((d) => d.name),
      items: auto.items.map(publicItem),
      grabs: auto.grabs.slice(0, 60),
      // Torrents « partage seul » (booster, « Torrents qui peuvent rapporter ») : affichés aussi dans « En partage »
      boostTorrents: autoBoostView().torrents,
      adoptable: autoAdoptable().length,
      log: auto.log.slice(0, 80),
    });
    return true;
  }
  if (req.method === 'PUT' && p === '/api/auto/settings') {
    const b = await readBody(req);
    if (typeof b.debridOnly === 'boolean') {
      c.debridOnly = b.debridOnly;
      autoLog(b.debridOnly ? 'AllDebrid activé : seulement les versions en cache AllDebrid' : 'AllDebrid désactivé : torrents par qBittorrent');
      for (const i of auto.items) if (!i.paused) i.nextSearch = Math.min(i.nextSearch || 0, Date.now() + 60e3);
    }
    if (typeof b.enabled === 'boolean') {
      c.enabled = b.enabled;
      if (b.enabled) c.arrRemoved = true;

      if (b.enabled) setTimeout(() => autoAdoptAll().then(() => autoFollowLibrary()).catch(() => {}), 1000);
      autoLog(b.enabled ? 'activé : les demandes passent par Lumio Auto' : 'en pause : les nouvelles demandes attendent (ce qui est lancé continue et reste en partage)');
    }
    if (['rdt', 'alldebrid', 'qbit'].includes(b.client)) c.client = b.client;
    if (b.qbit && typeof b.qbit === 'object') {
      c.qbit = c.qbit || {};
      for (const k of ['url', 'user', 'category', 'remotePath', 'localRoot', 'localFolder']) if (typeof b.qbit[k] === 'string') c.qbit[k] = b.qbit[k].trim();
      if (typeof b.qbit.pass === 'string' && b.qbit.pass) c.qbit.pass = b.qbit.pass; // jamais renvoyé à l'appli
      qbitCookie = null;
    }
    if (b.seed && typeof b.seed === 'object') {
      c.seed = { ...autoSeed() };
      for (const k of ['ratio', 'days']) if (Number(b.seed[k]) >= 0) c.seed[k] = Number(b.seed[k]);
      for (const k of ['smart', 'summary']) if (typeof b.seed[k] === 'boolean') c.seed[k] = b.seed[k];
    }
    if (b.rdt && typeof b.rdt === 'object') {
      c.rdt = c.rdt || {};
      for (const k of ['url', 'user', 'category', 'remotePath', 'localRoot', 'localFolder']) if (typeof b.rdt[k] === 'string') c.rdt[k] = b.rdt[k].trim();
      if (typeof b.rdt.pass === 'string' && b.rdt.pass) c.rdt.pass = b.rdt.pass; // jamais renvoyé à l'appli
      rdtCookie = null;
    }
    if (b.profile && typeof b.profile === 'object') {
      const pf = { ...(c.profile || {}) };
      for (const [k, v] of Object.entries(b.profile)) {
        if (!(k in AUTO_PROFILE)) continue;
        if (k === 'languages' && Array.isArray(v)) pf[k] = v.map(String).filter(Boolean);
        else if (k === 'h265' && ['required', 'preferred', 'any'].includes(v)) pf[k] = v;
        else if (k === 'allowLower') pf[k] = Boolean(v);
        else if (['h265Wait', 'upgradeDays'].includes(k) && Number(v) >= 0) pf[k] = Number(v);
        else if (typeof AUTO_PROFILE[k] === 'number' && Number(v) > 0) pf[k] = Number(v);
      }
      c.profile = pf;
    }
    if (b.folders && typeof b.folders === 'object') c.folders = { movie: b.folders.movie || null, tv: b.folders.tv || null };
    if (b.guard && typeof b.guard === 'object') {
      c.guard = { ...autoGuard() };
      if (typeof b.guard.enabled === 'boolean') c.guard.enabled = b.guard.enabled;
      if (Number(b.guard.ratio) > 0) c.guard.ratio = Math.min(5, Number(b.guard.ratio));
    }
    if (b.boost && typeof b.boost === 'object') {
      c.boost = { ...autoBoostCfg() };
      if (typeof b.boost.enabled === 'boolean') c.boost.enabled = b.boost.enabled;
      if (Number(b.boost.gb) > 0) c.boost.gb = Number(b.boost.gb);
      if (typeof b.boost.disk === 'string' && b.boost.disk.trim()) c.boost.disk = b.boost.disk.trim();
      if (Number(b.boost.paidGb) > 0) c.boost.paidGb = Math.min(100, Number(b.boost.paidGb));
    }
    saveConfig();
    send(res, 200, { ok: true });
    return true;
  }
  // Indexeurs : ajout / modification (la clé reste sur le serveur)
  // Onglet « Ratio » : ratio par site, quota du jour, torrents encore sous la règle des 72 h
  if (req.method === 'GET' && p === '/api/auto/ratio') {
    send(res, 200, await autoRatioReport());
    return true;
  }
  // Chiffres du profil du site (envoyé / reçu, en octets) pour estimer le vrai ratio ; vide = effacer
  // Booster de seed : lancer la sélection de la semaine tout de suite
  // Meilleurs torrents pour le booster, d'après les chiffres du site (gratuits d'abord, puis gain estimé)
  if (req.method === 'GET' && p === '/api/auto/boost/candidates') {
    const c2 = await boostCandidates(q.get('refresh') === '1');
    send(res, 200, { at: new Date(c2.at).toISOString(), seen: c2.seen, total: c2.list.length, candidates: c2.list.slice(0, 40).map(boostPublic) });
    return true;
  }
  // Prendre un torrent précis de cette liste (choix de l'admin, gratuit ou payant)
  if (req.method === 'POST' && p === '/api/auto/boost/take') {
    const b = await readBody(req);
    const r = boostCands.list.find((x) => x.guid === b.guid);
    if (!r) throw new HttpError(404, 'Torrent plus dans la liste : actualise-la');
    try {
      const x = await boostAdd(r);
      autoLog(`booster : ${x.title} ajouté à la main (${x.free ? 'freeleech' : 'payant'})`);
      auto.boostNote = `dernier ajout à la main : ${x.title} (${x.free ? 'freeleech' : 'compté dans le ratio'})`;
      autoSave();
      send(res, 200, { ok: true, message: `${x.title} ajouté au booster` });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    return true;
  }
  // Ajout à la main d'un torrent de partage : recherche sur les sites (nom), puis « Ajouter » ; ou un lien magnet / .torrent collé
  if (req.method === 'GET' && p === '/api/auto/boost/search') {
    const text = String(q.get('q') || '').trim();
    if (text.length < 2) return send(res, 400, { error: 'Écris au moins 2 lettres' }), true;
    const known = new Set([...boostActive().map((b) => b.guid), ...auto.grabs.map((g) => g.release && g.release.guid)].filter(Boolean));
    const found = [];
    for (const ix of autoIndexers().filter((x) => x.enabled !== false && x.search !== false)) {
      const r = await idxQuery(ix, { q: text, cats: [] }).catch(() => ({ items: [] }));
      for (const x of r.items || []) if (!found.some((c) => c.guid === x.guid) && !known.has(x.guid)) found.push(x);
    }
    const list = found
      .map((r) => {
        const demand = (r.leechers || 0) / ((r.seeders || 0) + 1);
        const expected = r.size * Math.min(5, demand);
        const cost = r.freeleech ? 0 : r.size;
        return { ...r, demand: Math.round(demand * 100) / 100, expected: Math.round(expected), cost, gain: Math.round(expected - cost) };
      })
      .sort((a, b) => Number(b.freeleech) - Number(a.freeleech) || (b.leechers || 0) - (a.leechers || 0))
      .slice(0, 40);
    // Gardés en mémoire pour « Ajouter » (même liste que les candidats)
    boostCands.list = [...list, ...boostCands.list.filter((x) => !list.some((y) => y.guid === x.guid))].slice(0, 400);
    send(res, 200, { total: list.length, candidates: list.map(boostPublic) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/boost/add') {
    const b = await readBody(req);
    const link = String(b.link || '').trim();
    if (!/^magnet:\?/i.test(link) && !/^https?:\/\//i.test(link)) return send(res, 400, { error: 'Colle un lien magnet ou l’adresse d’un fichier .torrent' }), true;
    const dn = (link.match(/[?&]dn=([^&]+)/) || [])[1];
    let title = 'Torrent ajouté à la main';
    try {
      if (dn) title = decodeURIComponent(dn.replace(/\+/g, ' ')).slice(0, 200);
    } catch {}
    try {
      const x = await boostAdd({ link, title, size: 0, guid: `manuel:${crypto.createHash('sha1').update(link).digest('hex')}`, indexer: 'ajout à la main', indexerId: null, freeleech: false, leechers: null, seeders: null });
      autoLog(`partage : ${x.title} ajouté à la main (lien)`);
      send(res, 200, { ok: true, message: 'Torrent ajouté : il part dans qBittorrent, pour le partage seulement' });
    } catch (e) {
      send(res, 400, { error: e.message });
    }
    return true;
  }
  // Soins palliatifs : anciens torrents C411 repartagés depuis la bibliothèque
  // Demandes : effacer les terminées (réussies) et / ou celles en échec ou refusées. Les titres terminés de Lumio Auto sont
  // seulement masqués de la liste (une série suivie réapparaît dès qu'un nouvel épisode arrive)
  if (p === '/api/auto/demandes/clear' && req.method === 'POST') {
    const b = await readBody(req);
    const ok = b.done !== false;
    const ko = b.failed !== false;
    const before = requests.length;
    requests = requests.filter((r) => !((ok && r.status === RequestStatus.COMPLETED) || (ko && (r.status === RequestStatus.FAILED || r.status === RequestStatus.DECLINED))));
    let hidden = 0;
    const ids = new Set(Array.isArray(b.itemIds) ? b.itemIds.map(String) : []);
    if (ok) for (const i of auto.items) if (!i.cleared && ids.has(i.id)) (i.cleared = true), hidden++;
    saveRequests();
    autoSave();
    return send(res, 200, { removed: before - requests.length, hidden }), true;
  }
  if (p === '/api/auto/palli' && req.method === 'GET') return send(res, 200, palliView()), true;
  if (p === '/api/auto/palli' && req.method === 'PUT') {
    const b = await readBody(req);
    const ps = palli.settings;
    if (typeof b.enabled === 'boolean') ps.enabled = b.enabled;
    if (b.perRun != null) ps.perRun = Math.max(1, Math.min(20, Math.round(Number(b.perRun)) || 4));
    if (b.keepDays != null) ps.keepDays = Math.max(3, Math.min(120, Math.round(Number(b.keepDays)) || 30));
    if (b.maxActive != null) ps.maxActive = Math.max(1, Math.min(200, Math.round(Number(b.maxActive)) || 40));
    autoSave();
    return send(res, 200, palliView()), true;
  }
  if (p === '/api/auto/palli/run' && req.method === 'POST') {
    await palliTick(true);
    return send(res, 200, palliView()), true;
  }
  if (p.startsWith('/api/auto/palli/') && req.method === 'DELETE') {
    const it = palli.items.find((x) => x.hash === p.split('/').pop());
    if (!it) throw new HttpError(404, 'Torrent introuvable');
    await palliRemove(it, 'retiré à la main');
    autoSave();
    return send(res, 200, palliView()), true;
  }
  if (req.method === 'GET' && p === '/api/auto/seed') {
    send(res, 200, autoSeedView());
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/boost/run') {
    send(res, 200, await autoBoostRun(true));
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/ratio/base') {
    const b = await readBody(req);
    const ix = autoIndexers().find((x) => x.id === b.indexerId);
    if (!ix) throw new HttpError(404, 'Site inconnu');
    if (b.clear) delete auto.ratioBase[ix.id];
    else {
      const up = Number(b.up);
      const down = Number(b.down);
      if (!(up >= 0) || !(down > 0)) throw new HttpError(400, 'Envoyé et reçu en Go, reçu plus grand que 0');
      await autoRatioTick().catch(() => {});
      const st = auto.siteStats[ix.id] || { up: 0, down: 0 };
      auto.ratioBase[ix.id] = { up, down, at: new Date().toISOString(), lumioUp: st.up, lumioDown: st.down };
    }
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/indexers') {
    const b = await readBody(req);
    const type = ['c411', 'prowlarr', 'torznab'].includes(b.type) ? b.type : 'torznab';
    const preset = IDX_PRESETS[type];
    const url = String(b.url || preset.url || '').trim();
    if (!/^https?:\/\//.test(url)) throw new HttpError(400, 'Adresse de l’indexeur invalide (elle doit commencer par http:// ou https://)');
    const list = autoIndexers();
    let ix = b.id ? list.find((x) => x.id === b.id) : null;
    if (!ix) {
      ix = { id: autoId(), enabled: true, rss: type !== 'prowlarr', search: true, maxPerHour: preset.maxPerHour, catMovie: preset.catMovie, catTv: preset.catTv, catAnime: preset.catAnime };
      list.push(ix);
    }
    ix.type = type;
    ix.name = String(b.name || ix.name || preset.name || 'Indexeur').slice(0, 40);
    ix.url = url;
    if (typeof b.key === 'string' && b.key) ix.key = b.key.trim();
    for (const k of ['enabled', 'rss', 'search']) if (typeof b[k] === 'boolean') ix[k] = b[k];
    if (Number(b.maxPerHour) > 0) ix.maxPerHour = Math.min(500, Number(b.maxPerHour));
    if (b.maxGbPerDay != null && Number(b.maxGbPerDay) >= 0) ix.maxGbPerDay = Number(b.maxGbPerDay);
    for (const k of ['catMovie', 'catTv', 'catAnime']) if (typeof b[k] === 'string' && b[k].trim()) ix[k] = b[k].replace(/[^\d,]/g, '');
    if (ix.type === 'prowlarr') ix.rss = false;
    if (typeof b.client === 'string') ix.client = ['rdt', 'qbit', 'alldebrid'].includes(b.client) ? b.client : '';
    ix.caps = null;
    c.indexers = list;
    saveConfig();
    await idxCaps(ix, true);
    send(res, 200, { indexer: publicIndexer(ix) });
    return true;
  }
  let m = p.match(/^\/api\/auto\/indexers\/([a-f0-9]+)(\/test)?$/);
  if (m) {
    const list = autoIndexers();
    const ix = list.find((x) => x.id === m[1]);
    if (!ix) throw new HttpError(404, 'Indexeur introuvable');
    if (req.method === 'DELETE' && !m[2]) {
      c.indexers = list.filter((x) => x !== ix);
      saveConfig();
      send(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'POST' && m[2]) {
      idxCalls.set(ix.id, (idxCalls.get(ix.id) || []).filter((t) => Date.now() - t > 5000));
      const caps = await idxCaps(ix, true);
      const r = await idxQuery({ ...ix, maxPerHour: 1000 }, { q: ix.type === 'prowlarr' ? 'test' : '', cats: [...parseCats(ix.catMovie, '2000'), ...parseCats(ix.catTv, '5000')] });
      const capsTxt = caps ? `Recherche films : ${caps.movie ? caps.movie.join(', ') : 'non'} · séries : ${caps.tv ? caps.tv.join(', ') : 'non'}` : ix.type === 'prowlarr' ? 'Prowlarr' : 'capacités inconnues (t=caps sans réponse)';
      send(res, 200, r.error ? { ok: false, message: r.error, url: r.url, caps: capsTxt } : { ok: true, message: `${r.items.length} résultat(s) reçu(s)`, sample: r.items.slice(0, 5).map((x) => x.title), url: r.url, caps: capsTxt });
      return true;
    }
  }
  if (req.method === 'POST' && p === '/api/auto/test-client') {
    const tb = await readBody(req).catch(() => ({}));
    const kind = ['rdt', 'qbit', 'alldebrid'].includes(tb.client) ? tb.client : c.client === 'alldebrid' ? 'alldebrid' : c.client === 'qbit' ? 'qbit' : 'rdt';
    if (kind === 'qbit') {
      qbitCookie = null;
      try {
        const ver = await (await qbitFetch('/api/v2/app/version')).text();
        await vpnPortTick().catch(() => {});
        const pref = await (await qbitFetch('/api/v2/app/preferences')).json().catch(() => ({}));
        const list = await (await qbitFetch('/api/v2/torrents/info')).json();
        const iface = pref.current_network_interface;
        send(res, 200, {
          ok: true,
          message: `qBittorrent ${ver} répond (${list.length} torrent(s)) · port ${pref.listen_port || '?'}${iface ? ` · interface ${iface}` : ''}.\nVPN : ${vpnPort.port ? `port ouvert ${vpnPort.port}${Number(pref.listen_port) === vpnPort.port ? ' ✓' : ' (recopié dans qBittorrent)'}` : vpnPort.error || 'port inconnu'}.`,
        });
      } catch (e) {
        send(res, 200, { ok: false, message: netError(e) });
      }
      return true;
    }
    if (kind === 'alldebrid') {
      send(res, 200, process.env.ALLDEBRID_KEY || config.alldebridKey ? { ok: true, message: 'Clé AllDebrid présente sur le serveur.' } : { ok: false, message: 'Clé AllDebrid non configurée.' });
      return true;
    }
    rdtCookie = null;
    try {
      const list = await (await rdtFetch('/api/v2/torrents/info')).json();
      const probe = rdtLocalPath(null, null);
      send(res, 200, { ok: true, message: `rdt-client répond (${list.length} torrent(s)).${c.rdt && c.rdt.localRoot ? '' : ' Pense à choisir le dossier des téléchargements vu par Lumio.'}`, probe });
    } catch (e) {
      send(res, 200, { ok: false, message: e.message });
    }
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/items') {
    const b = await readBody(req);
    const item = await autoAdd({ type: b.type, tmdbId: b.tmdbId, title: b.title, seasons: b.seasons, folderPath: b.folderPath, future: b.future });
    send(res, 200, { item: publicItem(item) });
    return true;
  }
  // Conversion AV1 → H.265 : état (fichier en cours, file, faits, échecs) ; POST { start } lance tout de suite, { on } règle
  if (req.method === 'GET' && p === '/api/auto/av1') {
    const c = av1.current;
    send(res, 200, {
      on: config.av1Convert !== false,
      chip: fs.existsSync(AV1_DEV),
      hours: 'de 3 h à 7 h',
      current: c ? { title: c.title, pct: c.pct || 0, minutes: Math.round((Date.now() - c.started) / 60e3) } : null,
      queue: av1.queue.map((x) => x.title),
      done: av1.done.map(({ title, at, minutes, sizes }) => ({ title, at, minutes, sizes })),
      failed: av1.failed.map(({ title, at, error }) => ({ title, at, error })),
    });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/av1') {
    const b = await readBody(req);
    if (typeof b.on === 'boolean') {
      config.av1Convert = b.on;
      saveConfig();
    }
    if (b.retry) av1.failed = [];
    if (b.cancel && av1.current && av1.current.proc) (av1.current.cancelled = true), av1.current.proc.kill('SIGTERM');
    // « start » : lance tout de suite (et enchaîne la file), sans attendre la nuit
    if (b.start) (av1.forced = true), av1Tick(true).catch(() => {});
    send(res, 200, { ok: true, on: config.av1Convert !== false, message: b.start ? 'Conversion lancée' : 'Réglé' });
    return true;
  }
  // 4K H.265 pour un titre (admin) : { type, tmdbId, on, title?, seasons? } — un titre pas encore suivi est ajouté au suivi
  if (req.method === 'GET' && p === '/api/auto/uhd') {
    const type = q.get('type') === 'tv' ? 'tv' : 'movie';
    const key = autoItemKey(type, Number(q.get('tmdbId')));
    send(res, 200, { on: Boolean(auto.uhd[key]), have: (auto.have4k[key] || []).length });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/uhd') {
    const b = await readBody(req);
    const type = b.type === 'tv' ? 'tv' : 'movie';
    const tmdbId = Number(b.tmdbId);
    if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
    const key = autoItemKey(type, tmdbId);
    if (b.on) auto.uhd[key] = true;
    else delete auto.uhd[key];
    let item = findItem(type, tmdbId);
    if (b.on && !item) {
      // Série : toutes les saisons sorties ; film : suivi normal (le 1080p déjà là reste)
      let seasons = Array.isArray(b.seasons) ? b.seasons : [];
      if (type === 'tv' && !seasons.length) {
        const d = await tmdbGet(`/tv/${tmdbId}`).catch(() => null);
        seasons = ((d && d.seasons) || []).map((x) => x.season_number).filter((n) => n > 0);
      }
      item = await autoAdd({ type, tmdbId, title: b.title, seasons });
    }
    if (item) {
      item.nextSearch = 0;
      autoEvent(item, 'uhd', b.on ? '4K H.265 activée' : '4K H.265 coupée');
      if (b.on) setTimeout(() => autoSearchTick().catch(() => {}), 1500);
    }
    autoSave();
    send(res, 200, { on: Boolean(auto.uhd[key]), have: (auto.have4k[key] || []).length, message: b.on ? `${b.title || 'Titre'} : 4K H.265 activée, recherche lancée. Le 1080p déjà là reste.` : '4K H.265 coupée.' });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/search-all') {
    for (const i of auto.items) i.nextSearch = 0;
    autoSearchTick(true).catch(() => {});
    autoRssLast = 0;
    send(res, 200, { ok: true, message: 'Recherche lancée pour tous les titres suivis.' });
    return true;
  }
  m = p.match(/^\/api\/auto\/items\/([a-f0-9]+)(?:\/(search|releases|grab|pause))?$/);
  if (m) {
    const item = auto.items.find((i) => i.id === m[1]);
    if (!item) throw new HttpError(404, 'Titre introuvable');
    if (req.method === 'DELETE' && !m[2]) {
      auto.items = auto.items.filter((i) => i !== item);
      // Retiré à la main : ne plus le reprendre automatiquement (séries en cours de la bibliothèque)
      if (item.type === 'tv' && !auto.unfollowed.includes(item.tmdbId)) auto.unfollowed.push(item.tmdbId);
      autoSave();
      send(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'PATCH' && !m[2]) {
      const b = await readBody(req);
      if (Array.isArray(b.seasons) && item.type === 'tv') item.seasons = b.seasons.map(Number).filter((n) => n > 0).sort((a, b2) => a - b2);
      if (typeof b.future === 'boolean') item.future = b.future;
      if (typeof b.folderPath === 'string') item.folderPath = b.folderPath;
      if (typeof b.anime === 'boolean') item.anime = b.anime;
      item.nextSearch = 0;
      await autoMeta(item, true).catch(() => {});
      autoSave();
      send(res, 200, { item: publicItem(item) });
      return true;
    }
    if (req.method === 'POST' && m[2] === 'pause') {
      item.paused = !item.paused;
      autoSave();
      send(res, 200, { item: publicItem(item) });
      return true;
    }
    if (req.method === 'POST' && m[2] === 'search') {
      item.nextSearch = 0;
      item.fails = 0;
      autoSearchTick().catch(() => {});
      send(res, 200, { ok: true, message: 'Recherche lancée.' });
      return true;
    }
    // Recherche manuelle : toutes les versions trouvées, avec la raison si elles sont écartées
    if (req.method === 'GET' && m[2] === 'releases') {
      await autoMeta(item).catch(() => {});
      const wanted = await autoWanted(item);
      const season = q.get('season') ? Number(q.get('season')) : null;
      const episode = q.get('episode') ? Number(q.get('episode')) : null;
      const want =
        item.type === 'movie'
          ? { kind: 'movie' }
          : episode != null && season != null
            ? { kind: 'episode', season, episode }
            : season != null
              ? { kind: 'season', season, count: ((item.meta && item.meta.seasons[season]) || []).length, episodes: ((item.meta && item.meta.seasons[season]) || []).map((e) => e.e) }
              : wanted[0] || { kind: 'season', season: item.seasons[0] || 1, count: 1, episodes: [] };
      const { results, status } = await autoSearch(item, want, { interactive: true });
      send(res, 200, {
        want,
        wanted: wanted.slice(0, 40),
        status,
        results: results.slice(0, 100).map((r) => ({
          title: r.title,
          size: r.size,
          seeders: r.seeders,
          leechers: r.leechers ?? null,
          grabs: r.grabs ?? null,
          indexer: r.indexer,
          guid: r.guid,
          score: Math.round(r.score),
          rejected: r.rejected,
          reasons: r.reasons || [],
          ageDays: r.pub && !isNaN(Date.parse(r.pub)) ? Math.max(0, Math.round((Date.now() - Date.parse(r.pub)) / 864e5)) : null,
          quality: [r.parsed.resolution ? `${r.parsed.resolution}p` : null, r.parsed.codec ? r.parsed.codec.toUpperCase().replace('H265', 'H.265').replace('H264', 'H.264') : null, r.parsed.source ? { bluray: 'BluRay', webdl: 'WEB-DL', webrip: 'WEBRip', hdtv: 'HDTV' }[r.parsed.source] : null].filter(Boolean).join(' · '),
          languages: r.parsed.langs.map((l) => l.toUpperCase()),
          matchedBy: r.matchedBy || null,
          freeleech: Boolean(r.freeleech),
          details: r.details || null,
        })),
      });
      // Gardées 30 min pour « Prendre celle-ci »
      autoLastResults.set(item.id, { at: Date.now(), want, results });
      return true;
    }
    if (req.method === 'POST' && m[2] === 'grab') {
      const b = await readBody(req);
      const last = autoLastResults.get(item.id);
      const rel = last && Date.now() - last.at < 30 * 60e3 ? last.results.find((r) => r.guid === b.guid) : null;
      if (!rel) throw new HttpError(404, 'Résultat expiré : relance la recherche');
      const g = await autoGrab(item, rel, last.want, user.name);
      send(res, 200, { grab: g });
      return true;
    }
  }
  // Vider l'historique : retire les lignes terminées / en échec ; ce qui télécharge ou partage encore n'est jamais touché
  if (p === '/api/auto/grabs/clear-history' && req.method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const only = b && (b.filter === 'done' || b.filter === 'failed') ? b.filter : null;
    const before = auto.grabs.length;
    auto.grabs = auto.grabs.filter((g) => ['sent', 'downloading', 'importing'].includes(g.state) || g.seeding || (only && g.state !== only));
    const removed = before - auto.grabs.length;
    autoSave();
    send(res, 200, { ok: true, removed, message: removed ? `${removed} ligne(s) retirée(s) de l’historique` : 'Historique déjà vide' });
    return true;
  }
  m = p.match(/^\/api\/auto\/grabs\/([a-f0-9]+)$/);
  if (m && req.method === 'DELETE') {
    // Comme « Retirer de la file » dans Radarr : retirer du client, liste noire, chercher une autre version (au choix)
    const g = auto.grabs.find((x) => x.id === m[1]);
    if (!g) throw new HttpError(404, 'Téléchargement introuvable');
    const q = new URL(req.url, 'http://x').searchParams;
    const opt = (k, d) => (q.has(k) ? q.get(k) === '1' : d);
    const running = ['sent', 'downloading'].includes(g.state);
    const item = auto.items.find((i) => i.id === g.itemId);
    if (running) {
      if (opt('client', true)) {
        if (['alldebrid', 'movix'].includes(g.client)) {
          const job = downloads.find((d) => d.id === g.jobId);
          if (job) job.cancelled = true;
        }
        await autoCleanup(g, null);
      }
      g.state = 'failed';
      g.error = 'annulé';
      g.doneAt = new Date().toISOString();
      if (opt('blocklist', true)) autoBlock(g.release, `annulé par ${user.name}`);
      autoEvent(item, 'failed', `Téléchargement annulé par ${user.name}${opt('blocklist', true) ? ' (version en liste noire)' : ''}`);
      if (item && opt('search', true)) item.nextSearch = Date.now() + 10e3;
      else if (item) item.nextSearch = Date.now() + 6 * 3600e3;
    } else {
      // Version en partage : retirée de qBittorrent aussi (la bibliothèque garde son fichier), sauf règle C411
      if (g.seeding && opt('client', true)) {
        if (!opt('force', false) && !hrSafe(g.seedTime, g.ratio))
          throw new HttpError(409, `Règle C411 : encore ${hrLeft(g.seedTime)} h de partage (ou un ratio de 1) avant de pouvoir le retirer sans Hit & Run.`);
        await autoCleanup(g, null);
      }
      if (opt('blocklist', false)) autoBlock(g.release, `retiré par ${user.name}`);
      if (item && opt('search', false)) item.nextSearch = Date.now() + 10e3;
      auto.grabs = auto.grabs.filter((x) => x !== g);
    }
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  m = p.match(/^\/api\/auto\/grabs\/([a-f0-9]+)\/(pause|resume|retry-import)$/);
  if (m && req.method === 'POST') {
    const g = auto.grabs.find((x) => x.id === m[1]);
    if (!g) throw new HttpError(404, 'Téléchargement introuvable');
    const action = m[2];
    if (action === 'retry-import') {
      if (g.state !== 'failed' || !g.importSrc || !fs.existsSync(g.importSrc)) throw new HttpError(400, 'Les fichiers téléchargés ne sont plus là : relance une recherche.');
      g.state = 'importing';
      g.error = undefined;
      autoSave();
      try {
        const done = await autoImport(g, g.importSrc);
        g.state = 'done';
        g.progress = 100;
        g.doneAt = new Date().toISOString();
        if (g.client === 'qbit') {
          g.seeding = true;
          g.seedSince = Date.now();
        } else await autoCleanup(g, g.importSrc);
        delete g.importSrc;
        autoEvent(auto.items.find((i) => i.id === g.itemId), 'imported', `Rangé à la main par ${user.name} (${done.includes('movie') ? 'film' : done.length + ' épisode(s)'})`);
        autoCompleteRequests();
      } catch (e) {
        g.state = 'failed';
        g.error = `import : ${e.message}`;
        autoSave();
        throw new HttpError(400, `Rangement impossible : ${e.message}`);
      }
      autoSave();
      send(res, 200, { ok: true, message: 'Rangé dans la bibliothèque' });
      return true;
    }
    if (!['sent', 'downloading'].includes(g.state)) throw new HttpError(400, 'Ce téléchargement n’est plus en cours');
    if (!['rdt', 'qbit'].includes(g.client) || !g.hash) throw new HttpError(400, 'Pause possible seulement avec rdt-client ou qBittorrent');
    const hashes = new URLSearchParams({ hashes: g.hash });
    const call = async (a, b) => {
      try {
        await tcFetch(g.client, `/api/v2/torrents/${a}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: hashes });
      } catch {
        await tcFetch(g.client, `/api/v2/torrents/${b}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: hashes });
      }
    };
    try {
      if (action === 'pause') await call('pause', 'stop');
      else await call('resume', 'start');
    } catch (e) {
      throw new HttpError(502, `${CLIENT_LABEL[g.client]} n’accepte pas la ${action === 'pause' ? 'pause' : 'reprise'} : ${e.message}`);
    }
    g.paused = action === 'pause';
    g.statusText = g.paused ? 'en pause' : 'reprise…';
    g.lastMoveAt = Date.now();
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  // ——— Pastille des affiches (admin) : sources / téléchargeurs par titre ———
  // Titres en partage ou en téléchargement : chiffres de qBittorrent ; sinon, la dernière recherche de Lumio Auto
  if (req.method === 'GET' && p === '/api/auto/swarm') {
    const out = {};
    for (const it of auto.items) {
      const sw = it.lastReport && it.lastReport.swarm;
      if (sw && (sw.s != null || sw.l != null)) out[autoItemKey(it.type, it.tmdbId)] = { s: sw.s, l: sw.l, src: 'recherche' };
    }
    for (const g of [...auto.grabs].reverse()) {
      if (!(g.seeding || ['sent', 'downloading'].includes(g.state)) || g.seeders == null) continue;
      const it = auto.items.find((x) => x.id === g.itemId);
      if (!it) continue;
      const k = autoItemKey(it.type, it.tmdbId);
      const prev = out[k] && out[k].src === 'qbit' ? out[k] : { s: 0, l: 0 };
      out[k] = { s: Math.max(prev.s, g.seeders || 0), l: prev.l + (g.leechers || 0), src: 'qbit', seeding: Boolean(g.seeding) || prev.seeding };
    }
    send(res, 200, { swarm: out });
    return true;
  }
  // ——— qBittorrent depuis l'appli (admin) : liste des torrents, vitesses, actions ———
  if (req.method === 'GET' && p === '/api/auto/qbit') {
    try {
      const [list, info, alt] = await Promise.all([
        qbitFetch('/api/v2/torrents/info?sort=added_on&reverse=true').then((r) => r.json()),
        qbitFetch('/api/v2/transfer/info').then((r) => r.json()),
        qbitFetch('/api/v2/transfer/speedLimitsMode').then((r) => r.text()).catch(() => '0'),
      ]);
      const ours = new Map(auto.grabs.filter((g) => g.hash).map((g) => [g.hash, g]));
      send(res, 200, {
        ok: true,
        transfer: { dl: info.dl_info_speed || 0, up: info.up_info_speed || 0, dlLimit: info.dl_rate_limit || 0, upLimit: info.up_rate_limit || 0, alt: String(alt).trim() === '1', status: info.connection_status || null },
        vpnPort: vpnPort.port,
        torrents: list.slice(0, 300).map((t) => ({
          hash: t.hash,
          name: t.name,
          state: t.state,
          progress: Math.round((Number(t.progress) || 0) * 1000) / 10,
          size: t.size || t.total_size || 0,
          dl: t.dlspeed || 0,
          up: t.upspeed || 0,
          ratio: Math.round((Number(t.ratio) || 0) * 100) / 100,
          uploaded: t.uploaded || 0,
          eta: t.eta > 0 && t.eta < 8640000 ? t.eta : null,
          seeds: t.num_seeds,
          peers: t.num_leechs,
          category: t.category || '',
          addedOn: t.added_on ? new Date(t.added_on * 1000).toISOString() : null,
          seedTime: t.seeding_time || 0,
          hrLeftH: Number(t.progress) >= 1 && !hrSafe(t.seeding_time, t.ratio) && !(ours.get((t.hash || '').toLowerCase()) || {}).over ? hrLeft(t.seeding_time) : 0,
          swarmLeechers: t.num_incomplete ?? null,
          swarmSeeders: t.num_complete ?? null,
          tracker: (() => {
            try {
              return t.tracker ? new URL(t.tracker).hostname.replace(/^(www|tracker)\./, '') : '';
            } catch {
              return '';
            }
          })(),
          lumio: ours.has((t.hash || '').toLowerCase()) ? ours.get(t.hash.toLowerCase()).title : null,
          origin: t.category === BOOST_CATEGORY ? 'boost' : palli.items.some((x) => x.hash === (t.hash || '').toLowerCase()) ? 'palliatif' : ours.has((t.hash || '').toLowerCase()) ? (ours.get(t.hash.toLowerCase()).over ? 'cache' : 'lumio') : 'other',
        })),
      });
    } catch (e) {
      send(res, 200, { ok: false, error: e.message, torrents: [] });
    }
    return true;
  }
  // Réglages de partage de qBittorrent (file d'attente, nombre de torrents actifs, vitesses, emplacements d'envoi)
  const QB_PREFS = ['scheduler_enabled', 'schedule_from_hour', 'schedule_from_min', 'schedule_to_hour', 'schedule_to_min', 'scheduler_days', 'queueing_enabled', 'max_active_torrents', 'max_active_uploads', 'max_active_downloads', 'dont_count_slow_torrents', 'up_limit', 'dl_limit', 'max_uploads', 'max_uploads_per_torrent', 'max_connec', 'max_connec_per_torrent', 'alt_up_limit', 'alt_dl_limit'];
  if (p === '/api/auto/qbit/prefs') {
    if (req.method === 'POST') {
      const b = await readBody(req);
      const out = {};
      for (const k of QB_PREFS) {
        if (!(k in b)) continue;
        if (typeof b[k] === 'boolean') out[k] = b[k];
        else if (Number.isFinite(Number(b[k]))) out[k] = Math.max(-1, Math.round(Number(b[k])));
      }
      // « Envoi à fond la nuit » : de 1 h à 8 h, qBittorrent passe sur ses vitesses « alternatives », sans limite
      if (b.night === true) Object.assign(out, { scheduler_enabled: true, schedule_from_hour: 1, schedule_from_min: 0, schedule_to_hour: 8, schedule_to_min: 0, scheduler_days: 0, alt_up_limit: 0, alt_dl_limit: 0 });
      if (b.night === false) out.scheduler_enabled = false;
      if (!Object.keys(out).length) throw new HttpError(400, 'Rien à changer');
      await qbitFetch('/api/v2/app/setPreferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ json: JSON.stringify(out) }),
      });
      autoLog(`qBittorrent : réglages de partage changés par ${user.name} (${Object.keys(out).join(', ')})`);
    }
    const pref = await (await qbitFetch('/api/v2/app/preferences')).json();
    const prefs = {};
    for (const k of QB_PREFS) prefs[k] = pref[k];
    send(res, 200, { prefs, seed: autoSeed() });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/qbit/action') {
    const b = await readBody(req);
    const hashes = (Array.isArray(b.hashes) ? b.hashes : []).filter((h) => /^[a-f0-9]{40}$/i.test(h));
    const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
    const both = async (a1, a2, o) => {
      try {
        await qbitFetch(`/api/v2/torrents/${a1}`, form(o));
      } catch {
        await qbitFetch(`/api/v2/torrents/${a2}`, form(o));
      }
    };
    const h = hashes.join('|');
    if (b.action === 'alt') await qbitFetch('/api/v2/transfer/toggleSpeedLimitsMode', form({}));
    else if (!hashes.length) throw new HttpError(400, 'Aucun torrent choisi');
    else if (b.action === 'pause') await both('stop', 'pause', { hashes: h });
    else if (b.action === 'resume') await both('start', 'resume', { hashes: h });
    else if (b.action === 'recheck') await qbitFetch('/api/v2/torrents/recheck', form({ hashes: h }));
    else if (b.action === 'reannounce') await qbitFetch('/api/v2/torrents/reannounce', form({ hashes: h }));
    else if (b.action === 'delete' || b.action === 'deleteFiles') {
      if (!b.force) {
        const info = await (await qbitFetch(`/api/v2/torrents/info?hashes=${h}`)).json().catch(() => []);
        const fromCache = new Set(auto.grabs.filter((g) => g.over && g.hash).map((g) => g.hash));
        const risky = info.filter((t) => Number(t.progress) >= 1 && !hrSafe(t.seeding_time, t.ratio) && !fromCache.has(String(t.hash).toLowerCase()));
        if (risky.length)
          throw new HttpError(
            409,
            `Règle C411 : ${risky.length > 1 ? `${risky.length} torrents n’ont` : '« ' + risky[0].name.slice(0, 60) + ' » n’a'} pas encore 72 h de partage ni un ratio de 1 (encore ${hrLeft(Math.min(...risky.map((t) => t.seeding_time || 0)))} h). Le supprimer maintenant compte comme un Hit & Run.`
          );
      }
      await qbitFetch('/api/v2/torrents/delete', form({ hashes: h, deleteFiles: b.action === 'deleteFiles' ? 'true' : 'false' }));
      // Torrents suivis par Lumio : plus en partage (la bibliothèque garde ses fichiers : liens durs)
      for (const g of auto.grabs) if (g.hash && hashes.map((x) => x.toLowerCase()).includes(g.hash)) {
        if (['sent', 'downloading'].includes(g.state)) {
          g.state = 'failed';
          g.error = `supprimé de qBittorrent par ${user.name}`;
        }
        g.seeding = false;
        g.seedEnd = g.seedEnd || 'retiré à la main';
      }
      autoSave();
    } else throw new HttpError(400, 'Action inconnue');
    autoLog(`qBittorrent : ${b.action} (${hashes.length || 'vitesse'}) par ${user.name}`);
    send(res, 200, { ok: true });
    return true;
  }
  // « À compléter » : saisons / épisodes manquants des séries de la bibliothèque (lancés à la main)
  if (req.method === 'GET' && p === '/api/auto/missing') {
    if (q.get('refresh') === '1' || Date.now() - missingScan.at > 12 * 3600e3) {
      const run = autoMissingScan().catch(() => null);
      if (!missingScan.at) await Promise.race([run, new Promise((ok) => setTimeout(ok, 20000))]);
    }
    const hidden = new Set(auto.missingHidden);
    send(res, 200, { at: missingScan.at ? new Date(missingScan.at).toISOString() : null, busy: missingScan.busy, series: missingScan.series.filter((x) => !hidden.has(x.tmdbId)), hidden: hidden.size });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/missing/get') {
    const b = await readBody(req);
    const tmdbId = Number(b.tmdbId);
    // Soit des saisons entières, soit des épisodes précis ({ season, episodes: [4, 5] })
    const eps = Array.isArray(b.episodes) ? b.episodes.map(Number).filter((n) => n > 0) : [];
    const seasons = eps.length ? [] : (Array.isArray(b.seasons) ? b.seasons : [b.season]).map(Number).filter((n) => n > 0);
    const sr = missingScan.series.find((x) => x.tmdbId === tmdbId);
    if (!tmdbId || (!seasons.length && !(eps.length && Number(b.season) > 0))) throw new HttpError(400, 'Série, saison ou épisode manquant');
    const idx = await loadJfIndex().catch(() => null);
    const jf = idx && idx.seriesJf.get(tmdbId);
    const item = await autoAdd({ type: 'tv', tmdbId, title: (sr && sr.title) || b.title, seasons, folderPath: jf && jf.path ? path.dirname(jf.path) : null, future: false });
    // Saison demandée à la main : tous ses épisodes manquants, même anciens
    item.fullSeasons = [...new Set([...(item.fullSeasons || []), ...seasons])];
    const sn = Number(b.season);
    if (eps.length) item.extraEps = [...new Set([...(item.extraEps || []), ...eps.map((e) => `${sn}:${e}`)])];
    item.nextSearch = 0;
    autoUnhide(tmdbId);
    autoSave();
    if (sr)
      for (const x of sr.seasons) {
        if (seasons.includes(x.season)) x.asked = true;
        if (eps.length && x.season === sn) x.askedEps = [...new Set([...(x.askedEps || []), ...eps])];
      }
    const what = eps.length ? `S${autoPad(sn)} ${eps.map((e) => `E${autoPad(e)}`).join(', ')}` : `saison ${seasons.join(', ')}`;
    autoEvent(item, 'added', `${what} à compléter, lancé à la main par ${user.name}`);
    setTimeout(() => autoSearchTick().catch(() => {}), 2000);
    send(res, 200, { ok: true, message: `${item.title} : ${what} lancé${autoActive() ? '' : ' (Lumio Auto est en pause : ça partira quand tu le rallumeras)'}` });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/missing/hide') {
    const b = await readBody(req);
    const tmdbId = Number(b.tmdbId);
    if (b.show) autoUnhide(tmdbId);
    else if (tmdbId && !auto.missingHidden.includes(tmdbId)) auto.missingHidden.push(tmdbId);
    if (b.reset) auto.missingHidden = [];
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/follow-library') {
    const r = await autoFollowLibrary();
    send(res, 200, { ...r, message: r.error || (r.added.length ? `${r.added.length} série(s) en cours suivie(s) : ${r.added.join(', ')}` : 'Toutes les séries en cours sont déjà suivies.') });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/adopt') {
    if (!autoOn()) throw new HttpError(400, 'Active d’abord Lumio Auto');
    let ok = 0;
    const errors = [];
    for (const r of autoAdoptable()) {
      try {
        await autoFromRequest(r);
        ok++;
      } catch (e) {
        errors.push(`${r.title} : ${e.message}`);
      }
    }
    saveRequests();
    autoLog(`${ok} demande(s) reprise(s) de Radarr / Sonarr par ${user.name}`);
    send(res, 200, { ok, errors, message: `${ok} demande(s) reprise(s) : Lumio Auto les cherche peu à peu (C411 limite le nombre de recherches).${errors.length ? ` ${errors.length} erreur(s).` : ''}` });
    return true;
  }
  if (req.method === 'GET' && p === '/api/auto/blocklist') {
    send(res, 200, { blocked: auto.blocked.slice(0, 200).map((b) => (typeof b === 'string' ? { key: b, title: null } : b)) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/blocklist/remove') {
    const b = await readBody(req);
    auto.blocked = auto.blocked.filter((x) => blockKey(x) !== b.key);
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && p === '/api/auto/unblock') {
    auto.blocked = [];
    autoSave();
    send(res, 200, { ok: true });
    return true;
  }
  throw new HttpError(404, 'Route Lumio Auto inconnue');
}
const autoLastResults = new Map();

// ——— Profils de la famille (façon « Qui regarde ? ») ———
// Un profil = un compte Jellyfin à part (reprise, vus, « À voir » séparés), créé par l'admin depuis l'appli.
// Le mot de passe de chaque profil est inventé et gardé ici : l'appli ne le voit jamais, elle reçoit juste une session.
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');
const profileStore = readJson(PROFILES_FILE, {});
if (!profileStore.owners || typeof profileStore.owners !== 'object') profileStore.owners = {};
const saveProfiles = () => writeJson(PROFILES_FILE, profileStore);
const pinHash = (pin, salt) => crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
const ownerProfiles = (ownerId) => (profileStore.owners[ownerId] = profileStore.owners[ownerId] || []);
const publicProfile = (p) => ({ id: p.id, jfUserId: p.jfUserId, name: p.name, avatar: p.avatar || '🙂', color: p.color || '#3D8BFF', kind: p.kind === 'kid' ? 'kid' : 'adult', hasPin: Boolean(p.pin), maxAge: p.maxAge || null, libraries: p.libraries || null, linked: Boolean(p.linked) });
const jfDevice = (deviceId) => String(deviceId || 'lumio-profile').replace(/[^\w.-]/g, '').slice(0, 80) || 'lumio-profile';

async function jfAuthAs(name, password, deviceId) {
  const r = await fetch(`${JELLYFIN_URL}/Users/AuthenticateByName`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `MediaBrowser Client="Lumio", Device="Lumio", DeviceId="${jfDevice(deviceId)}", Version="${VERSION}"`,
    },
    body: JSON.stringify({ Username: name, Pw: password || '' }),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status === 401) throw new HttpError(401, 'Identifiant ou mot de passe refusé par Jellyfin');
  if (!r.ok) throw new HttpError(502, `Jellyfin a refusé la connexion (HTTP ${r.status})`);
  return r.json();
}

/** Règles Jellyfin d'un profil : pas admin ; un profil enfant ne voit que ses bibliothèques et un âge maximum. */
async function applyProfilePolicy(token, p) {
  const user = await jfJson(token, `/Users/${p.jfUserId}`);
  const pol = { ...(user.Policy || {}) };
  pol.IsAdministrator = false;
  pol.EnableContentDeletion = false;
  pol.EnableRemoteControlOfOtherUsers = false;
  pol.EnableSharedDeviceControl = false;
  if (p.kind === 'kid') {
    const libs = Array.isArray(p.libraries) ? p.libraries : [];
    pol.EnableAllFolders = !libs.length;
    pol.EnabledFolders = libs;
    pol.MaxParentalRating = p.maxAge ? Number(p.maxAge) : null;
    pol.BlockUnratedItems = p.maxAge ? ['Movie', 'Series'] : [];
  } else {
    pol.EnableAllFolders = true;
    pol.EnabledFolders = [];
    pol.MaxParentalRating = null;
    pol.BlockUnratedItems = [];
  }
  const r = await fetch(`${JELLYFIN_URL}/Users/${p.jfUserId}/Policy`, { method: 'POST', headers: { ...jfHeaders(token), 'Content-Type': 'application/json' }, body: JSON.stringify(pol) });
  if (!r.ok) throw new HttpError(502, `Jellyfin a refusé les réglages du profil (HTTP ${r.status})`);
}

function profileFields(p, b) {
  if (typeof b.name === 'string' && b.name.trim()) p.name = b.name.trim().slice(0, 24);
  if (typeof b.avatar === 'string' && b.avatar) p.avatar = b.avatar.slice(0, 8);
  if (typeof b.color === 'string' && /^#[0-9a-f]{6}$/i.test(b.color)) p.color = b.color;
  if (b.kind === 'kid' || b.kind === 'adult') p.kind = b.kind;
  if (b.maxAge === null || Number(b.maxAge) > 0) p.maxAge = b.maxAge === null ? null : Number(b.maxAge);
  if (Array.isArray(b.libraries)) p.libraries = b.libraries.map(String).filter((x) => /^[0-9a-f-]{32,36}$/i.test(x));
  if (b.pin === null || b.pin === '') delete p.pin;
  else if (typeof b.pin === 'string' && /^\d{4}$/.test(b.pin)) {
    p.pinSalt = crypto.randomBytes(8).toString('hex');
    p.pin = pinHash(b.pin, p.pinSalt);
  }
}

// ——— Lumio Trail : plan d'entraînement, partage entre frères, messages, Strava, COROS (intervals.icu), analyse IA ———
// Un état par utilisateur (profil, objectif, planning, retours), écrit par l'appli Lumio Trail.
// Les secrets (clé intervals.icu, jetons Strava) restent ici et ne sont jamais renvoyés aux autres.
//
// Variables d'environnement facultatives :
//   STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET : appli créée sur https://www.strava.com/settings/api
//   ANTHROPIC_API_KEY (+ ANTHROPIC_MODEL) : analyse des séances par IA (sinon analyse automatique simple)
const TRAIL_FILE = path.join(DATA_DIR, 'trail.json');
let trail = readJson(TRAIL_FILE, { users: {}, messages: [], secrets: {} });
if (!trail.users) trail.users = {};
if (!Array.isArray(trail.messages)) trail.messages = [];
if (!trail.secrets) trail.secrets = {};
if (!trail.kudos) trail.kudos = {};
const saveTrail = () => persist(TRAIL_FILE, () => trail);
const trailSecret = (id) => (trail.secrets[id] = trail.secrets[id] || {});
const stravaStates = new Map();
const trailCache = new Map();

function trailSummary(id, u) {
  const st = u.state || {};
  const goal = st.goal || null;
  const sessions = Array.isArray(st.sessions) ? st.sessions : [];
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const done = sessions.filter((x) => x.done && x.date >= weekAgo && x.date <= today);
  const next = sessions.filter((x) => !x.done && x.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
  return {
    id,
    name: u.name,
    updatedAt: u.updatedAt,
    level: st.profile?.level || null,
    goal: goal && { name: goal.name, date: goal.date, distance: goal.distance, dplus: goal.dplus, format: goal.format },
    doneWeek: done.length,
    lastDone: done.sort((a, b) => b.date.localeCompare(a.date))[0] || null,
    next,
    injury: st.injury && st.injury.active ? { zone: st.injury.zone, pain: st.injury.pain } : null,
    tests: Array.isArray(st.tests) ? st.tests.slice(-10) : [],
    strava: Boolean(trail.secrets[id]?.strava),
    avatar: st.profile?.avatar || null,
  };
}

// ——— Jellyfin : connexion depuis l'appli (le serveur parle à Jellyfin en interne) ———
async function trailJellyfinLogin(username, password) {
  const auth = `MediaBrowser Client="Lumio Trail", Device="iPhone", DeviceId="lumio-trail-${crypto.createHash('sha1').update(String(username)).digest('hex').slice(0, 12)}", Version="${VERSION}"`;
  const r = await fetch(`${JELLYFIN_URL}/Users/AuthenticateByName`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth, 'X-Emby-Authorization': auth },
    body: JSON.stringify({ Username: String(username || ''), Pw: String(password || '') }),
  }).catch(() => { throw new HttpError(502, 'Le serveur Lumio n’arrive pas à joindre Jellyfin'); });
  if (r.status === 401) throw new HttpError(401, 'Identifiant ou mot de passe incorrect');
  if (!r.ok) throw new HttpError(502, `Jellyfin a répondu ${r.status}`);
  const j = await r.json();
  return { token: j.AccessToken, userId: j.User?.Id, name: j.User?.Name };
}

// ——— Strava ———
const stravaOn = () => Boolean(process.env.STRAVA_CLIENT_ID && process.env.STRAVA_CLIENT_SECRET);
async function stravaToken(id) {
  const s = trail.secrets[id]?.strava;
  if (!s) return null;
  if (s.expiresAt * 1000 > Date.now() + 60_000) return s.accessToken;
  const r = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.STRAVA_CLIENT_ID, client_secret: process.env.STRAVA_CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: s.refreshToken }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  Object.assign(s, { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: j.expires_at });
  saveTrail();
  return s.accessToken;
}
async function stravaActivities(id, days = 21) {
  const key = `strava:${id}`;
  const hit = trailCache.get(key);
  if (hit && hit.until > Date.now()) return hit.data;
  const tok = await stravaToken(id);
  if (!tok) return null;
  const after = Math.floor((Date.now() - days * 864e5) / 1000);
  const r = await fetch(`https://www.strava.com/api/v3/athlete/activities?after=${after}&per_page=50`, { headers: { Authorization: `Bearer ${tok}` } });
  if (!r.ok) return null;
  const data = (await r.json()).map((a) => ({
    source: 'strava',
    id: String(a.id),
    name: a.name,
    type: a.sport_type || a.type,
    date: String(a.start_date_local || '').slice(0, 10),
    start: a.start_date_local,
    distanceKm: Math.round((a.distance || 0) / 10) / 100,
    movingMin: Math.round((a.moving_time || 0) / 60),
    elapsedMin: Math.round((a.elapsed_time || 0) / 60),
    dplus: Math.round(a.total_elevation_gain || 0),
    hrAvg: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    hrMax: a.max_heartrate ? Math.round(a.max_heartrate) : null,
    rpe: a.perceived_exertion || null,
    polyline: a.map?.summary_polyline || null,
    paceKmh: a.average_speed ? Math.round(a.average_speed * 36) / 10 : null,
    kudos: a.kudos_count || 0,
  }));
  trailCache.set(key, { data, until: Date.now() + 10 * 60_000 });
  return data;
}

// ——— intervals.icu (reçoit les activités COROS et envoie les séances au calendrier COROS) ———
function ivlAuth(id) {
  const s = trail.secrets[id]?.intervals;
  if (!s?.key) throw new HttpError(400, 'Ajoute ta clé intervals.icu dans Profil > Connexions');
  return { athlete: s.athlete || '0', headers: { Authorization: `Basic ${Buffer.from(`API_KEY:${s.key}`).toString('base64')}`, 'Content-Type': 'application/json' } };
}
async function ivl(id, p, init = {}) {
  const { athlete, headers } = ivlAuth(id);
  const r = await fetch(`https://intervals.icu/api/v1${p.replace('{a}', encodeURIComponent(athlete))}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (r.status === 401 || r.status === 403) throw new HttpError(400, 'Clé intervals.icu refusée');
  if (!r.ok) throw new HttpError(502, `intervals.icu a répondu ${r.status}`);
  return r.status === 204 ? null : r.json();
}
async function ivlActivities(id, days = 21) {
  const key = `ivl:${id}`;
  const hit = trailCache.get(key);
  if (hit && hit.until > Date.now()) return hit.data;
  const oldest = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const newest = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const list = (await ivl(id, `/athlete/{a}/activities?oldest=${oldest}&newest=${newest}`)) || [];
  const data = list.map((a) => ({
    source: 'coros',
    id: String(a.id),
    name: a.name,
    type: a.type,
    date: String(a.start_date_local || '').slice(0, 10),
    start: a.start_date_local,
    distanceKm: Math.round((a.distance || 0) / 10) / 100,
    movingMin: Math.round((a.moving_time || 0) / 60),
    elapsedMin: Math.round((a.elapsed_time || 0) / 60),
    dplus: Math.round(a.total_elevation_gain || 0),
    hrAvg: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    hrMax: a.max_heartrate ? Math.round(a.max_heartrate) : null,
    load: a.icu_training_load || null,
    calories: a.calories || null,
    paceKmh: a.average_speed ? Math.round(a.average_speed * 36) / 10 : null,
    rpe: a.perceived_exertion || a.icu_rpe || null,
    zoneTimes: Array.isArray(a.icu_hr_zone_times) ? a.icu_hr_zone_times.map((s) => Math.round(s / 60)) : null,
  }));
  trailCache.set(key, { data, until: Date.now() + 5 * 60_000 });
  return data;
}
async function ivlIntervals(id, activityId) {
  try {
    const d = await ivl(id, `/activity/${encodeURIComponent(activityId)}/intervals`);
    return (d?.icu_intervals || []).slice(0, 40).map((x) => ({
      type: x.type, label: x.label || null, min: Math.round((x.moving_time || x.elapsed_time || 0) / 6) / 10,
      km: Math.round((x.distance || 0) / 10) / 100, hrAvg: x.average_heartrate ? Math.round(x.average_heartrate) : null,
      paceKmh: x.average_speed ? Math.round(x.average_speed * 36) / 10 : null, dplus: x.total_elevation_gain ? Math.round(x.total_elevation_gain) : null,
    }));
  } catch { return []; }
}

// ——— Analyse d'une séance ———
// ——— Tours Strava (pour le débrief, comme les intervalles COROS) ———
async function stravaLaps(id, activityId) {
  try {
    const tok = await stravaToken(id);
    if (!tok) return [];
    const r = await fetch(`https://www.strava.com/api/v3/activities/${encodeURIComponent(activityId)}/laps`, { headers: { Authorization: `Bearer ${tok}` } });
    if (!r.ok) return [];
    return (await r.json()).slice(0, 60).map((x) => ({
      type: null, label: x.name || null, min: Math.round((x.moving_time || x.elapsed_time || 0) / 6) / 10,
      km: Math.round((x.distance || 0) / 10) / 100, hrAvg: x.average_heartrate ? Math.round(x.average_heartrate) : null,
      paceKmh: x.average_speed ? Math.round(x.average_speed * 36) / 10 : null, dplus: x.total_elevation_gain ? Math.round(x.total_elevation_gain) : null,
    }));
  } catch { return []; }
}

// ——— Débrief chiffré : allures et FC des répétitions comparées aux cibles de la séance ———
const fmtPace = (s) => (s ? `${Math.floor(s / 60)}'${String(Math.round(s % 60)).padStart(2, '0')}/km` : '—');
const paceSecOf = (kmh) => (kmh > 0 ? Math.round(3600 / kmh) : null);
function lapMetrics(session, act, laps, targets, profile) {
  const t = targets && typeof targets === 'object' ? targets : {};
  const work = t.work || null;
  const hrMaxP = Number(profile?.hrMax) || (profile?.age ? Math.round(208 - 0.7 * Number(profile.age)) : 0);
  const list = (Array.isArray(laps) ? laps : []).filter((l) => l && l.min > 0).map((l) => ({ ...l, paceSec: paceSecOf(l.paceKmh) }));
  // Répétitions d'effort : type WORK (COROS) sinon les tours nettement plus rapides que la médiane (Strava)
  let reps = list.filter((l) => l.type === 'WORK');
  if (!reps.length && list.length >= 3) {
    const sorted = list.map((l) => l.paceSec).filter(Boolean).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    reps = list.filter((l) => l.paceSec && l.paceSec < med * 0.93 && l.min <= 30);
  }
  const intense = !['E', 'X', 'M', 'L'].includes(String(session.code || '')) && reps.length >= 2;
  const out = { reps: [], hrMax: hrMaxP || null };
  if (intense) {
    out.reps = reps.slice(0, 20).map((l, i) => {
      const r = { n: i + 1, min: l.min, km: l.km, pace: l.paceSec, hr: l.hrAvg };
      if (work?.paceMin && work?.paceMax && l.paceSec) r.paceOk = l.paceSec < work.paceMin * 0.97 ? 'vite' : l.paceSec > work.paceMax * 1.03 ? 'lent' : 'ok';
      if (work?.hrMin && work?.hrMax && l.hrAvg) r.hrOk = l.hrAvg < work.hrMin - 3 ? 'bas' : l.hrAvg > work.hrMax + 3 ? 'haut' : 'ok';
      return r;
    });
    const paces = out.reps.map((r) => r.pace).filter(Boolean);
    if (paces.length >= 2) {
      const mean = paces.reduce((a, b) => a + b, 0) / paces.length;
      const sd = Math.sqrt(paces.reduce((a, b) => a + (b - mean) ** 2, 0) / paces.length);
      out.meanPace = Math.round(mean);
      out.cv = Math.round((sd / mean) * 1000) / 10; // % de variation
      out.fade = Math.round(((paces[paces.length - 1] - paces[0]) / paces[0]) * 1000) / 10; // + = plus lent à la fin
    }
    const hrs = out.reps.map((r) => r.hr).filter(Boolean);
    if (hrs.length) out.meanHr = Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length);
    if (Number(t.reps)) out.planned = Number(t.reps);
    out.inPace = out.reps.filter((r) => r.paceOk === 'ok').length;
    out.inHr = out.reps.filter((r) => r.hrOk === 'ok').length;
  }
  // Sortie facile : temps passé trop haut
  const easy = t.easy || null;
  if (!intense && act.zoneTimes && act.zoneTimes.length >= 3) {
    const tot = act.zoneTimes.reduce((a, b) => a + b, 0);
    if (tot) out.highPct = Math.round((act.zoneTimes.slice(2).reduce((a, b) => a + b, 0) / tot) * 100);
  }
  if (!intense && easy?.hrMax && act.hrAvg) out.easyHr = act.hrAvg > easy.hrMax + 3 ? 'haut' : 'ok';
  if (!intense && easy?.paceMin && act.paceKmh) out.easyPace = paceSecOf(act.paceKmh);
  out.intense = intense;
  const planned = Number(session.minutes) || 0;
  if (planned && act.movingMin) out.durationPct = Math.round((act.movingMin / planned) * 100);
  return out;
}
function ruleAnalysis(session, act, profile, m = {}, name = '') {
  const good = [], bad = [], tips = [];
  let pts = 5;
  const first = String(name || '').split(/[\s._-]/)[0];
  if (m.durationPct) {
    if (m.durationPct < 70) { pts -= 1.5; bad.push(`Séance plus courte que prévu (${act.movingMin} min, ${m.durationPct} % du plan).`); }
    else if (m.durationPct > 135) { pts -= 1; bad.push(`Séance nettement plus longue que prévu (${act.movingMin} min) : attention à la fatigue.`); }
    else good.push(`Durée respectée (${act.movingMin} min).`);
  }
  if (m.intense) {
    const n = m.reps.length;
    if (m.planned && n < m.planned) { pts -= 1; bad.push(`${n} répétitions repérées sur ${m.planned} prévues.`); }
    else good.push(`${n} répétitions réalisées${m.meanPace ? ` à ${fmtPace(m.meanPace)} de moyenne` : ''}${m.meanHr ? `, FC ${m.meanHr} bpm` : ''}.`);
    const fast = m.reps.filter((r) => r.paceOk === 'vite').length;
    const slow = m.reps.filter((r) => r.paceOk === 'lent').length;
    if (m.reps.some((r) => r.paceOk)) {
      if (m.inPace >= n * 0.7) good.push(`Allure cible tenue sur ${m.inPace}/${n} répétitions.`);
      if (fast > n / 3) { pts -= 1; bad.push(`${fast} répétitions trop rapides : tu pars au-dessus de l'allure cible.`); tips.push('Pars un peu plus lentement sur les premières : la séance doit se finir aussi vite qu\'elle a commencé.'); }
      if (slow > n / 3) { pts -= 1; bad.push(`${slow} répétitions plus lentes que la cible.`); tips.push('Si l\'allure ne vient pas, raccourcis la récup ou choisis un terrain plus roulant ; en côte, fie-toi plutôt à la FC et au ressenti.'); }
    }
    if (m.reps.some((r) => r.hrOk)) {
      const hi = m.reps.filter((r) => r.hrOk === 'haut').length;
      const lo = m.reps.filter((r) => r.hrOk === 'bas').length;
      if (m.inHr >= n * 0.7) good.push(`FC dans la zone visée sur ${m.inHr}/${n} répétitions.`);
      if (hi > n / 3) { pts -= 0.5; bad.push(`FC au-dessus de la cible sur ${hi} répétitions.`); }
      if (lo > n / 2) bad.push(`FC sous la cible sur ${lo} répétitions (normal sur des fractions très courtes, la FC n'a pas le temps de monter).`);
    }
    if (m.cv != null) {
      if (m.cv <= 3 && !(m.fade > 5)) good.push(`Très régulier (écart ${m.cv} % entre les répétitions).`);
      else if (m.cv > 6) { pts -= 0.5; bad.push(`Répétitions irrégulières (écart ${m.cv} %).`); }
    }
    if (m.fade != null && m.fade > 5) { pts -= 0.5; bad.push(`Tu ralentis de ${m.fade} % entre la première et la dernière.`); tips.push('Gère mieux le départ : vise l\'allure basse de la plage sur la première moitié.'); }
  } else {
    const hot = m.easyHr === 'haut' || (m.highPct != null && m.highPct > 25);
    if (hot) { pts -= 2; bad.push(`FC trop haute pour une sortie facile${act.hrAvg ? ` (${act.hrAvg} bpm de moyenne)` : ''}${m.highPct != null ? `, ${m.highPct} % du temps au-dessus de l'endurance` : ''}.`); tips.push('Ralentis, marche dans les montées : c\'est la « zone grise » qui fatigue sans faire progresser.'); }
    else if (act.hrAvg || m.highPct != null) good.push(`Intensité bien contrôlée${act.hrAvg ? ` (FC moyenne ${act.hrAvg} bpm)` : ''}.`);
  }
  pts = Math.max(1, Math.min(5, Math.round(pts)));
  const score = pts >= 4 ? 'ok' : pts >= 3 ? 'partiel' : 'trop';
  const head = pts >= 4 ? `Bravo${first ? ` ${first}` : ''} !` : pts === 3 ? `Pas mal${first ? ` ${first}` : ''}, mais…` : `On ajuste${first ? ` ${first}` : ''}.`;
  if (!tips.length) tips.push(pts >= 4 ? 'Continue comme ça, et soigne ta récupération (sommeil, glucides après la séance).' : 'Reprends la même séance la semaine prochaine avant d\'augmenter.');
  const lines = [head, ...good.map((x) => `✓ ${x}`), ...bad.map((x) => `• ${x}`), ...tips.map((x) => `→ ${x}`)];
  const verdict = { ok: 'Séance réussie', partiel: 'Séance partiellement réalisée', trop: 'Séance à revoir' }[score];
  return { verdict, score, note: pts, text: lines.join('\n'), source: 'auto' };
}

async function aiAnalysis(session, act, laps, profile, feedback, m = {}, name = '', targets = null) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const prompt = `Tu es un entraîneur de trail bienveillant et précis, qui tutoie l'athlète (${String(name || '').split(/[\s._-]/)[0] || 'champion'}). Compare la séance prévue et ce qu'il a réellement fait (données de sa montre), en t'appuyant sur les CHIFFRES : allure de chaque répétition face à la plage cible, FC face à la plage cible, régularité (écart entre répétitions, ralentissement fin de séance), temps en zone haute sur les sorties faciles, durée. Cite 2 ou 3 chiffres précis. Sur terrain vallonné, l'allure compte moins que la FC et le ressenti. Réponds en français, 6 à 10 lignes max :
1) première ligne « Verdict : réussie / partiellement réussie / à revoir — note X/5 » ;
2) une phrase d'encouragement personnalisée (« Bravo … ! ») ;
3) ce qui est bien, chiffres à l'appui ;
4) ce qui ne correspond pas au plan ;
5) 1 à 3 conseils concrets pour la prochaine fois.
Pas de diagnostic médical ; si l'athlète signale une douleur > 3/10, conseille de lever le pied et de consulter si ça persiste.

Athlète : niveau ${profile?.level || '?'}, ${profile?.age || '?'} ans, ${profile?.weight || '?'} kg, VMA ${profile?.vma || '?'} km/h.
Séance prévue : ${JSON.stringify({ titre: session.title, type: session.code, contenu: session.contenu, detail: session.detail, ressentiCible: session.re, dureeMin: session.minutes })}
Activité réalisée : ${JSON.stringify(act)}
Cibles chiffrées (allures en s/km, FC en bpm) : ${JSON.stringify(targets)}
Tours / intervalles : ${JSON.stringify(laps)}
Mesures calculées (allures en s/km, cv = % de variation entre répétitions, fade = % de ralentissement entre la 1re et la dernière) : ${JSON.stringify(m)}
Ressenti noté par l'athlète : ${JSON.stringify(feedback || null)}`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 700, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  const text = (j.content || []).map((c) => c.text || '').join('').trim();
  if (!text) return null;
  const first = text.split('\n')[0].toLowerCase();
  const score = first.includes('revoir') ? 'trop' : first.includes('partiel') ? 'partiel' : 'ok';
  const nm = first.match(/(\d)\s*\/\s*5/);
  return { verdict: text.split('\n')[0].replace(/^verdict\s*:\s*/i, '').replace(/\s*[—-]\s*note.*$/i, ''), score, note: nm ? Number(nm[1]) : null, text: text.split('\n').slice(1).join('\n').trim(), source: 'ia' };
}

// ——— Détail d'une activité (carte, profil, km par km) ———
// Les flux (position, altitude, distance, temps, FC) sont réduits pour rester légers sur le téléphone.
function activityDetailFrom({ lat, lng, alt, dist, time, hr }) {
  const n = Math.max(lat?.length || 0, dist?.length || 0);
  const step = Math.max(1, Math.ceil(n / 500));
  const points = [];
  if (lat && lng) for (let i = 0; i < lat.length; i += step) if (lat[i] != null && lng[i] != null) points.push([Math.round(lat[i] * 1e5) / 1e5, Math.round(lng[i] * 1e5) / 1e5]);
  const profile = [];
  if (alt && dist) for (let i = 0; i < alt.length; i += step) if (alt[i] != null && dist[i] != null) profile.push([Math.round(dist[i]) / 1000, Math.round(alt[i])]);
  const splits = [];
  if (dist && time) {
    let km = 1, i0 = 0;
    for (let i = 0; i < dist.length; i++) {
      if (dist[i] >= km * 1000 || i === dist.length - 1) {
        const d = (dist[i] - dist[i0]) / 1000;
        const t = time[i] - time[i0];
        if (d > 0.3 && t > 0) {
          const hrs = hr ? hr.slice(i0, i + 1).filter(Boolean) : [];
          const ups = alt ? alt.slice(i0, i + 1).reduce((acc, v, k, arr) => (k && v - arr[k - 1] > 0 ? acc + v - arr[k - 1] : acc), 0) : 0;
          splits.push({ km: splits.length + 1, dist: Math.round(d * 100) / 100, sec: Math.round(t / d), hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null, up: Math.round(ups) });
        }
        i0 = i;
        km++;
      }
    }
  }
  const best = splits.filter((x) => x.dist >= 0.95).sort((a, b) => a.sec - b.sec)[0] || null;
  return { points, profile, splits, bestKmSec: best ? best.sec : null };
}

async function activityDetail(ownerId, source, id) {
  const key = `detail:${source}:${id}`;
  const hit = trailCache.get(key);
  if (hit && hit.until > Date.now()) return hit.data;
  let data = null;
  if (source === 'coros') {
    const st = await ivl(ownerId, `/activity/${encodeURIComponent(id)}/streams?types=latlng,altitude,distance,time,heartrate`).catch(() => null);
    const get = (t) => (Array.isArray(st) ? st.find((x) => x.type === t) : null);
    const ll = get('latlng');
    data = activityDetailFrom({ lat: ll?.data, lng: ll?.data2, alt: get('altitude')?.data, dist: get('distance')?.data, time: get('time')?.data, hr: get('heartrate')?.data });
    const list = (await ivlActivities(ownerId, 60).catch(() => [])) || [];
    data.summary = list.find((a) => a.id === String(id)) || null;
  } else if (source === 'strava') {
    const tok = await stravaToken(ownerId);
    if (!tok) throw new HttpError(400, 'Strava non connecté');
    const h = { Authorization: `Bearer ${tok}` };
    const [ar, sr] = await Promise.all([
      fetch(`https://www.strava.com/api/v3/activities/${encodeURIComponent(id)}`, { headers: h }),
      fetch(`https://www.strava.com/api/v3/activities/${encodeURIComponent(id)}/streams?keys=latlng,altitude,distance,time,heartrate&key_by_type=true`, { headers: h }),
    ]);
    const a = ar.ok ? await ar.json() : {};
    const st = sr.ok ? await sr.json() : {};
    const ll = st.latlng?.data || [];
    data = activityDetailFrom({ lat: ll.map((p) => p[0]), lng: ll.map((p) => p[1]), alt: st.altitude?.data, dist: st.distance?.data, time: st.time?.data, hr: st.heartrate?.data });
    if (!data.points.length && a.map?.polyline) data.polyline = a.map.polyline;
    data.summary = { calories: a.calories || null, hrMax: a.max_heartrate || null, description: a.description || null, device: a.device_name || null };
  }
  trailCache.set(key, { data, until: Date.now() + 30 * 60_000 });
  return data;
}

// Routes publiques (sans jeton) : connexion et retour Strava
const loginTries = new Map(); // adresse → heures des derniers essais de connexion
async function trailPublicRoutes(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/trail/login') {
    // Sécurité : page publique → pas plus de 8 essais de mot de passe par quart d'heure et par adresse
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const now = Date.now();
    const tries = (loginTries.get(ip) || []).filter((t) => now - t < 15 * 60_000);
    if (tries.length >= 8) {
      send(res, 429, { error: 'Trop d’essais : réessaie dans un quart d’heure' });
      return true;
    }
    tries.push(now);
    loginTries.set(ip, tries);
    if (loginTries.size > 5000) loginTries.clear();
    const b = await readBody(req);
    try {
      send(res, 200, await trailJellyfinLogin(b.username, b.password));
    } catch (e) {
      send(res, e instanceof HttpError ? e.status : 502, { error: String(e.message || e) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/trail/strava/start') {
    const user = await whoAmI(url.searchParams.get('token'));
    if (!user || !stravaOn()) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<p style="font:18px system-ui;padding:24px">${!stravaOn() ? 'Strava n’est pas configuré sur le serveur (STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET).' : 'Session expirée, reconnecte-toi dans Lumio Trail.'}</p>`);
      return true;
    }
    const state = crypto.randomUUID();
    stravaStates.set(state, { id: user.id, until: Date.now() + 10 * 60_000 });
    const redirect = `${publicUrl() || `https://${req.headers.host}`}/trail/strava/callback`;
    const q = new URLSearchParams({ client_id: process.env.STRAVA_CLIENT_ID, response_type: 'code', redirect_uri: redirect, approval_prompt: 'auto', scope: 'read,activity:read_all', state });
    res.writeHead(302, { Location: `https://www.strava.com/oauth/mobile/authorize?${q}` });
    res.end();
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/trail/strava/callback') {
    const st = stravaStates.get(url.searchParams.get('state') || '');
    const page = (msg) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta name="viewport" content="width=device-width"><body style="background:#0c0d0d;color:#f2f3f3;font:20px system-ui;padding:32px;text-align:center"><p>${msg}</p><p style="color:#9ea3a5;font-size:16px">Tu peux revenir dans Lumio Trail.</p></body>`); };
    if (!st || st.until < Date.now() || url.searchParams.get('error')) { page('Connexion Strava annulée ou expirée.'); return true; }
    stravaStates.delete(url.searchParams.get('state'));
    const r = await fetch('https://www.strava.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: process.env.STRAVA_CLIENT_ID, client_secret: process.env.STRAVA_CLIENT_SECRET, code: url.searchParams.get('code'), grant_type: 'authorization_code' }),
    });
    if (!r.ok) { page('Strava a refusé la connexion.'); return true; }
    const j = await r.json();
    trailSecret(st.id).strava = { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: j.expires_at, athlete: j.athlete?.firstname || '' };
    trailCache.delete(`strava:${st.id}`);
    saveTrail();
    page('✅ Strava est connecté à Lumio Trail.');
    return true;
  }
  return false;
}

async function trailRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/trail/')) return false;
  if (req.method === 'GET' && p === '/api/trail/state') {
    const u = trail.users[user.id];
    const sec = trail.secrets[user.id] || {};
    send(res, 200, {
      me: { id: user.id, name: user.name },
      state: u ? u.state : null,
      updatedAt: u ? u.updatedAt : null,
      links: { strava: Boolean(sec.strava), stravaAvailable: stravaOn(), intervals: Boolean(sec.intervals?.key), ai: Boolean(process.env.ANTHROPIC_API_KEY) },
    });
    return true;
  }
  if (req.method === 'PUT' && p === '/api/trail/state') {
    const body = await readBody(req, 2 * 1024 * 1024);
    if (!body || typeof body.state !== 'object') throw new HttpError(400, 'état manquant');
    trail.users[user.id] = { name: user.name, state: body.state, updatedAt: new Date().toISOString() };
    saveTrail();
    send(res, 200, { ok: true, updatedAt: trail.users[user.id].updatedAt });
    return true;
  }
  if (req.method === 'DELETE' && p === '/api/trail/state') {
    delete trail.users[user.id];
    saveTrail();
    send(res, 204);
    return true;
  }
  if (req.method === 'GET' && p === '/api/trail/friends') {
    const list = await Promise.all(Object.entries(trail.users).filter(([id]) => id !== user.id).map(async ([id, u]) => {
      const sum = trailSummary(id, u);
      if (sum.strava) sum.activities = ((await stravaActivities(id, 14).catch(() => null)) || []).slice(0, 8);
      return sum;
    }));
    send(res, 200, { friends: list });
    return true;
  }
  // Clé intervals.icu (COROS) : gardée sur le serveur
  if (req.method === 'PUT' && p === '/api/trail/intervals') {
    const b = await readBody(req);
    const key = String(b.key || '').trim();
    if (!key) { delete trailSecret(user.id).intervals; saveTrail(); send(res, 204); return true; }
    trailSecret(user.id).intervals = { key, athlete: String(b.athlete || '0').trim() || '0' };
    trailCache.delete(`ivl:${user.id}`);
    try { await ivl(user.id, '/athlete/{a}'); } catch (e) { delete trailSecret(user.id).intervals; saveTrail(); throw e; }
    saveTrail();
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && p === '/api/trail/intervals/events') {
    const b = await readBody(req, 512 * 1024);
    const events = Array.isArray(b.events) ? b.events.slice(0, 120) : [];
    if (!events.length) { send(res, 200, { count: 0 }); return true; }
    await ivl(user.id, '/athlete/{a}/events/bulk?upsert=true', { method: 'POST', body: JSON.stringify(events) });
    send(res, 200, { count: events.length });
    return true;
  }
  if (req.method === 'DELETE' && p === '/api/trail/strava') {
    delete trailSecret(user.id).strava;
    saveTrail();
    send(res, 204);
    return true;
  }
  // Fil d'activités : Strava (et COROS) de tous les membres, avec tracé et kudos Lumio
  if (req.method === 'GET' && p === '/api/trail/feed') {
    const days = Math.min(60, Number(q.get('days')) || 14);
    const ids = new Set([user.id, ...Object.keys(trail.users)]);
    const all = [];
    const avatars = {};
    await Promise.all([...ids].map(async (id) => {
      const sec = trail.secrets[id] || {};
      const st = trail.users[id]?.state || {};
      const who = { userId: id, userName: trail.users[id]?.name || (id === user.id ? user.name : '?') };
      if (st.profile?.avatar) avatars[id] = st.profile.avatar;
      const s = sec.strava ? (await stravaActivities(id, days).catch(() => null)) || [] : [];
      const c = sec.intervals?.key ? await ivlActivities(id, days).catch(() => []) : [];
      const coros = Array.isArray(c) ? c.filter((a) => !s.some((x) => x.date === a.date && Math.abs(x.movingMin - a.movingMin) <= 3)) : [];
      for (const a of [...s, ...coros]) all.push({ ...a, ...who });
    }));
    for (const a of all) {
      const k = `${a.source}:${a.id}`;
      a.key = k;
      a.lumioKudos = (trail.kudos[k] || []).map((id) => trail.users[id]?.name || '?');
      a.kudoed = (trail.kudos[k] || []).includes(user.id);
    }
    all.sort((a, b) => String(b.start).localeCompare(String(a.start)));
    send(res, 200, { me: { id: user.id }, avatars, activities: all.slice(0, 80) });
    return true;
  }
  // Communauté : séances du plan réalisées par chaque membre, avec kudos
  if (req.method === 'GET' && p === '/api/trail/community') {
    const days = Math.min(90, Number(q.get('days')) || 30);
    const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    const today = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    const avatars = {};
    const sessions = [];
    for (const [id, u] of Object.entries(trail.users)) {
      const st = u.state || {};
      if (st.profile?.avatar) avatars[id] = st.profile.avatar;
      for (const s of Array.isArray(st.sessions) ? st.sessions : []) {
        if (!s?.done || !s.date || s.date < since || s.date > today) continue;
        const key = `session:${id}:${s.id}`.slice(0, 80);
        sessions.push({
          key, userId: id, userName: u.name || '?', date: s.date, title: s.title, code: s.code, minutes: s.minutes,
          rpe: s.feedback?.re ?? null, pain: s.feedback?.pain ?? null, note: String(s.feedback?.note || '').slice(0, 200),
          verdict: s.analysis?.verdict || null, score: s.analysis?.score || null, grade: s.analysis?.note ?? null,
          lumioKudos: (trail.kudos[key] || []).map((x) => trail.users[x]?.name || '?'), kudoed: (trail.kudos[key] || []).includes(user.id),
        });
      }
    }
    sessions.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    send(res, 200, { me: { id: user.id }, avatars, sessions: sessions.slice(0, 100) });
    return true;
  }
  if (req.method === 'GET' && p === '/api/trail/activity') {
    const owner = String(q.get('user') || user.id);
    if (!trail.users[owner] && owner !== user.id) throw new HttpError(404, 'inconnu');
    const [source, id] = String(q.get('key') || '').split(':');
    if (!['coros', 'strava'].includes(source) || !id) throw new HttpError(400, 'activité manquante');
    send(res, 200, await activityDetail(owner, source, id));
    return true;
  }
  if (req.method === 'POST' && p === '/api/trail/kudos') {
    const b = await readBody(req);
    const k = String(b.key || '').slice(0, 80);
    if (!k) throw new HttpError(400, 'activité manquante');
    const list = trail.kudos[k] || [];
    trail.kudos[k] = list.includes(user.id) ? list.filter((x) => x !== user.id) : [...list, user.id];
    saveTrail();
    send(res, 200, { kudoed: trail.kudos[k].includes(user.id), count: trail.kudos[k].length });
    return true;
  }
  // Données de forme (intervals.icu : charge, forme, sommeil, VFC, FC repos, poids) + km par semaine
  if (req.method === 'GET' && p === '/api/trail/wellness') {
    const days = Math.min(180, Number(q.get('days')) || 84);
    const oldest = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    const newest = new Date().toISOString().slice(0, 10);
    const sec = trail.secrets[user.id] || {};
    let wellness = [];
    let acts = [];
    let error = null;
    if (sec.intervals?.key) {
      try {
        const w = (await ivl(user.id, `/athlete/{a}/wellness?oldest=${oldest}&newest=${newest}`)) || [];
        wellness = w.map((x) => ({
          date: x.id, ctl: x.ctl ?? null, atl: x.atl ?? null, ramp: x.rampRate ?? null,
          restingHR: x.restingHR ?? null, hrv: x.hrv ?? x.hrvSDNN ?? null, sleepMin: x.sleepSecs ? Math.round(x.sleepSecs / 60) : null,
          sleepScore: x.sleepScore ?? null, weight: x.weight ?? null, steps: x.steps ?? null, stress: x.stress ?? null, vo2max: x.vo2max ?? null,
        }));
        acts = await ivlActivities(user.id, days);
      } catch (e) { error = e.message; }
    } else if (sec.strava) {
      acts = (await stravaActivities(user.id, days).catch(() => null)) || [];
    } else error = 'Connecte COROS (intervals.icu) ou Strava pour voir tes données';
    send(res, 200, { wellness, activities: acts.map(({ polyline, ...a }) => a), error });
    return true;
  }
  if (req.method === 'GET' && p === '/api/trail/activities') {
    const days = Math.min(60, Number(q.get('days')) || 21);
    const sec = trail.secrets[user.id] || {};
    const [c, s] = await Promise.all([
      sec.intervals?.key ? ivlActivities(user.id, days).catch((e) => ({ error: e.message })) : null,
      sec.strava ? stravaActivities(user.id, days).catch(() => null) : null,
    ]);
    const coros = Array.isArray(c) ? c : [];
    // Évite les doublons COROS / Strava (même jour, même durée à ±3 min)
    const strava = (s || []).filter((a) => !coros.some((x) => x.date === a.date && Math.abs(x.movingMin - a.movingMin) <= 3));
    send(res, 200, { activities: [...coros, ...strava].sort((a, b) => String(b.start).localeCompare(String(a.start))), error: c && c.error ? c.error : null });
    return true;
  }
  if (req.method === 'POST' && p === '/api/trail/analyze') {
    const b = await readBody(req, 256 * 1024);
    const session = b.session || {};
    const act = b.activity || {};
    const laps = act.source === 'coros' ? await ivlIntervals(user.id, act.id) : act.source === 'strava' ? await stravaLaps(user.id, act.id) : [];
    const profile = trail.users[user.id]?.state?.profile || {};
    const targets = b.targets && typeof b.targets === 'object' ? b.targets : null;
    const m = lapMetrics(session, act, laps, targets, profile);
    const rules = ruleAnalysis(session, act, profile, m, user.name);
    const ai = await aiAnalysis(session, act, laps, profile, b.feedback, m, user.name, targets).catch(() => null);
    const result = ai ? { ...ai, note: ai.note || rules.note } : rules;
    send(res, 200, { ...result, reps: m.reps, metrics: { cv: m.cv ?? null, fade: m.fade ?? null, meanPace: m.meanPace ?? null, meanHr: m.meanHr ?? null, highPct: m.highPct ?? null, durationPct: m.durationPct ?? null }, at: new Date().toISOString() });
    return true;
  }
  if (req.method === 'GET' && p === '/api/trail/messages') {
    const after = q.get('after');
    let list = trail.messages;
    if (after) {
      const idx = list.findIndex((m) => m.id === after);
      if (idx >= 0) list = list.slice(idx + 1);
    }
    send(res, 200, { me: { id: user.id, name: user.name }, messages: list.slice(-200) });
    return true;
  }
  if (req.method === 'POST' && p === '/api/trail/messages') {
    const body = await readBody(req);
    const text = String(body.text || '').trim().slice(0, MAX_TEXT);
    if (!text) throw new HttpError(400, 'message vide');
    const ref = body.ref && typeof body.ref === 'object' ? { type: String(body.ref.type || '').slice(0, 20), id: String(body.ref.id || '').slice(0, 80), label: String(body.ref.label || '').slice(0, 120) } : undefined;
    const msg = { id: crypto.randomUUID(), userId: user.id, name: user.name, text, ref, createdAt: new Date().toISOString() };
    trail.messages.push(msg);
    if (trail.messages.length > MAX_MESSAGES) trail.messages.splice(0, trail.messages.length - MAX_MESSAGES);
    saveTrail();
    send(res, 201, msg);
    return true;
  }
  const del = p.match(/^\/api\/trail\/messages\/([\w-]+)$/);
  if (req.method === 'DELETE' && del) {
    const i = trail.messages.findIndex((m) => m.id === del[1]);
    if (i < 0) throw new HttpError(404, 'introuvable');
    if (trail.messages[i].userId !== user.id && !user.admin) throw new HttpError(403, 'interdit');
    trail.messages.splice(i, 1);
    saveTrail();
    send(res, 204);
    return true;
  }
  return false;
}

async function profileRoutes(req, res, p, q, user) {
  if (!p.startsWith('/api/profiles')) return false;
  // Les profils appartiennent au compte admin qui les a créés
  if (req.method === 'GET' && p === '/api/profiles') {
    if (!user.admin) return send(res, 200, { owner: false, profiles: [] }), true;
    send(res, 200, { owner: true, profiles: ownerProfiles(user.id).map(publicProfile) });
    return true;
  }
  requireAdmin(user);
  const list = ownerProfiles(user.id);
  if (req.method === 'GET' && p === '/api/profiles/libraries') {
    const r = await fetch(`${JELLYFIN_URL}/Library/VirtualFolders`, { headers: jfHeaders(user.token) });
    if (!r.ok) throw new HttpError(502, `Jellyfin a refusé (HTTP ${r.status})`);
    send(res, 200, { libraries: (await r.json()).filter((l) => l.ItemId).map((l) => ({ id: l.ItemId, name: l.Name, type: l.CollectionType || null })) });
    return true;
  }
  // Nouveau profil : nouveau compte Jellyfin
  if (req.method === 'POST' && p === '/api/profiles') {
    const b = await readBody(req);
    const prof = { id: crypto.randomBytes(5).toString('hex'), kind: 'adult', createdAt: new Date().toISOString() };
    profileFields(prof, b);
    if (!prof.name) throw new HttpError(400, 'Choisis un prénom pour le profil');
    if (b.linkUser) {
      // Compte Jellyfin qui existe déjà (ex. celui de ta femme) : son mot de passe est vérifié puis gardé ici
      const a = await jfAuthAs(String(b.linkUser), String(b.linkPassword || ''), `lumio-check-${prof.id}`);
      prof.jfUserId = a.User.Id;
      prof.jfName = a.User.Name;
      prof.pass = String(b.linkPassword || '');
      prof.linked = true;
      if (list.some((x) => x.jfUserId === prof.jfUserId)) throw new HttpError(409, 'Ce compte est déjà un profil');
      fetch(`${JELLYFIN_URL}/Sessions/Logout`, { method: 'POST', headers: jfHeaders(a.AccessToken) }).catch(() => {});
    } else {
      const pass = crypto.randomBytes(18).toString('base64url');
      // Nom Jellyfin unique (deux « Léo » possibles côté Lumio)
      let jfName = prof.name;
      const existing = await jfJson(user.token, '/Users').catch(() => []);
      const taken = new Set((existing || []).map((u) => String(u.Name).toLowerCase()));
      for (let i = 2; taken.has(jfName.toLowerCase()); i++) jfName = `${prof.name} ${i}`;
      const r = await fetch(`${JELLYFIN_URL}/Users/New`, { method: 'POST', headers: { ...jfHeaders(user.token), 'Content-Type': 'application/json' }, body: JSON.stringify({ Name: jfName, Password: pass }) });
      if (!r.ok) throw new HttpError(502, `Jellyfin n’a pas pu créer le compte (HTTP ${r.status})`);
      const nu = await r.json();
      prof.jfUserId = nu.Id;
      prof.jfName = nu.Name;
      prof.pass = pass;
    }
    if (!prof.linked) await applyProfilePolicy(user.token, prof);
    list.push(prof);
    saveProfiles();
    console.log(`Profil « ${prof.name} » ${prof.linked ? 'relié' : 'créé'} par ${user.name}`);
    send(res, 201, { profile: publicProfile(prof) });
    return true;
  }
  const m = p.match(/^\/api\/profiles\/([a-f0-9]+)(\/switch)?$/);
  if (!m) throw new HttpError(404, 'Profil introuvable');
  const prof = list.find((x) => x.id === m[1]);
  if (!prof) throw new HttpError(404, 'Profil introuvable');
  // Passer sur ce profil : le serveur ouvre une session Jellyfin à son nom et la donne à l'appli
  if (req.method === 'POST' && m[2]) {
    const b = await readBody(req);
    if (prof.pin && pinHash(String(b.pin || ''), prof.pinSalt) !== prof.pin) throw new HttpError(403, 'Code incorrect');
    const a = await jfAuthAs(prof.jfName, prof.pass, b.deviceId);
    send(res, 200, {
      session: { token: a.AccessToken, userId: a.User.Id, userName: a.User.Name, isAdmin: Boolean(a.User.Policy && a.User.Policy.IsAdministrator), deviceId: jfDevice(b.deviceId) },
      profile: publicProfile(prof),
    });
    return true;
  }
  if (req.method === 'PATCH') {
    const b = await readBody(req);
    profileFields(prof, b);
    if (!prof.linked || b.kind || b.libraries || b.maxAge !== undefined) await applyProfilePolicy(user.token, prof);
    saveProfiles();
    send(res, 200, { profile: publicProfile(prof) });
    return true;
  }
  if (req.method === 'DELETE') {
    // Supprimer le profil ; le compte Jellyfin (et son historique) n'est effacé que si on le demande
    if (q.get('deleteAccount') === '1' && !prof.linked) {
      await fetch(`${JELLYFIN_URL}/Users/${prof.jfUserId}`, { method: 'DELETE', headers: jfHeaders(user.token) }).catch(() => {});
    }
    profileStore.owners[user.id] = list.filter((x) => x !== prof);
    saveProfiles();
    send(res, 200, { ok: true });
    return true;
  }
  throw new HttpError(405, 'Action inconnue');
}

const requireAdmin = (user) => {
  if (!user.admin) throw new HttpError(403, 'réservé aux admins Jellyfin');
};

// ——— Identifiants : l'appli TV peut n'avoir que l'IMDb (catalogues Stremio) ———
const idCache = new Map();
// Identifiants d'un titre (TMDB, TVDB, saisons). TMDB d'abord (Radarr / Sonarr ont été remplacés par Lumio Auto),
// Radarr / Sonarr seulement en secours s'ils sont encore là.
async function resolveIdsTmdb(type, tmdbId, imdbId) {
  if (!tmdbKey()) return null;
  let id = tmdbId;
  if (!id && imdbId) {
    const f = await tmdbGet(`/find/${imdbId}`, { external_source: 'imdb_id' }).catch(() => null);
    const hit = f && (type === 'movie' ? f.movie_results : f.tv_results);
    id = hit && hit[0] ? hit[0].id : 0;
  }
  if (!id) return null;
  if (type === 'movie') {
    const m = await tmdbGet(`/movie/${id}`).catch(() => null);
    if (!m) return null;
    return { tmdbId: id, title: m.title, year: m.release_date ? Number(m.release_date.slice(0, 4)) : undefined, poster: m.poster_path ? `https://image.tmdb.org/t/p/w500${m.poster_path}` : undefined };
  }
  const t = await tmdbGet(`/tv/${id}`, { append_to_response: 'external_ids' }).catch(() => null);
  if (!t) return null;
  return {
    tmdbId: id,
    tvdbId: (t.external_ids && t.external_ids.tvdb_id) || undefined,
    title: t.name,
    year: t.first_air_date ? Number(t.first_air_date.slice(0, 4)) : undefined,
    poster: t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : undefined,
    seasons: (t.seasons || []).map((x) => x.season_number).filter((n) => n > 0),
  };
}

async function resolveIds(type, b) {
  const tmdbId = Number(b.tmdbId) || 0;
  const tvdbId = Number(b.tvdbId) || 0;
  const imdbId = typeof b.imdbId === 'string' && /^tt\d+$/.test(b.imdbId) ? b.imdbId : '';
  if (type === 'movie' && tmdbId) return { tmdbId };
  if (type === 'tv' && tmdbId && tvdbId) return { tmdbId, tvdbId };
  if (!tmdbId && !imdbId) throw new HttpError(400, 'Identifiant TMDB ou IMDb manquant');
  const key = `${type}:${tmdbId || imdbId}`;
  if (!idCache.has(key)) {
    let found = await resolveIdsTmdb(type, tmdbId, imdbId).catch(() => null);
    if (!found && !arrOff()) {
      if (type === 'movie') {
        const m = await arr('radarr', `/movie/lookup/imdb?imdbId=${imdbId}`).catch(() => null);
        const x = Array.isArray(m) ? m[0] : m;
        if (x && x.tmdbId) found = { tmdbId: x.tmdbId, title: x.title, year: x.year, poster: posterOf(x) };
      } else {
        for (const term of [tmdbId ? `tmdb:${tmdbId}` : null, imdbId ? `imdb:${imdbId}` : null].filter(Boolean)) {
          const list = await arr('sonarr', `/series/lookup?term=${encodeURIComponent(term)}`).catch(() => []);
          if (list && list[0] && list[0].tvdbId) {
            const x = list[0];
            found = { tmdbId: tmdbId || x.tmdbId, tvdbId: x.tvdbId, title: x.title, year: x.year, poster: posterOf(x), seasons: (x.seasons || []).map((y) => y.seasonNumber).filter((n) => n > 0) };
            break;
          }
        }
      }
    }
    if (!found) throw new HttpError(404, type === 'movie' ? 'Film introuvable (TMDB)' : 'Série introuvable (TMDB)');
    idCache.set(key, found);
  }
  const r = idCache.get(key);
  if (!r.tmdbId) throw new HttpError(404, 'Pas d’identifiant TMDB pour ce titre');
  return r;
}
function posterOf(item) {
  const img = (item.images || []).find((i) => i.coverType === 'poster');
  const url = img && (img.remoteUrl || img.url);
  return url && /^https:\/\//.test(url) ? url : undefined;
}

/** Crée une demande (POST /api/requests), avec les mêmes règles que Seerr. */
async function createRequest(user, b, opts = {}) {
  const type = b.type === 'tv' ? 'tv' : 'movie';
  if (!autoOn() && !arrConfig(kindOf(type))) throw new HttpError(503, `${label(kindOf(type))} n'est pas configuré sur le serveur Lumio`);
  const ids = await resolveIds(type, b);
  const tmdbId = ids.tmdbId;
  b = {
    ...b,
    tmdbId,
    tvdbId: ids.tvdbId || b.tvdbId,
    title: b.title || ids.title,
    year: b.year || (ids.year ? String(ids.year) : undefined),
    poster: b.poster || ids.poster,
    seasons: Array.isArray(b.seasons) && b.seasons.length ? b.seasons : ids.seasons,
  };
  const perm = permissionsOf(user);
  const quota = quotaOf(user);
  const lib = await loadLibrary(true);
  const existing = requests.filter((r) => r.type === type && r.tmdbId === tmdbId && activeReq(r));

  let seasons = [];
  if (type === 'movie') {
    const m = lib.movies.get(tmdbId);
    if ((m && m.hasFile) || (lib.jf && lib.jf.movies.has(tmdbId))) throw new HttpError(409, 'Ce film est déjà disponible dans Jellyfin.');
    if (existing.length) throw new HttpError(409, 'Ce film a déjà été demandé.');
    if (!opts.noQuota && quota.movie.remaining === 0) throw new HttpError(429, `Quota atteint : ${quota.movie.limit} film(s) tous les ${quota.movie.days} jours, pour protéger le ratio. Réessaie plus tard ou demande à l’admin.`);
  } else {
    if (!Number(b.tvdbId) && !autoOn()) throw new HttpError(400, 'Pas d’identifiant TVDB : Sonarr ne peut pas ajouter cette série.');
    const wanted = (Array.isArray(b.seasons) ? b.seasons : []).map(Number).filter((n) => n > 0);
    if (!wanted.length) throw new HttpError(400, 'Choisis au moins une saison.');
    const st = mediaStatus(lib, 'tv', tmdbId, b.tvdbId, wanted);
    // Saisons déjà disponibles ou déjà demandées : ignorées, comme dans Seerr
    seasons = st.seasons.filter((s) => s.status === MediaStatus.UNKNOWN).map((s) => s.seasonNumber);
    if (!seasons.length) throw new HttpError(409, 'Ces saisons sont déjà disponibles ou demandées.');
    // Quota en séries : une demande = une série, quel que soit le nombre de saisons (sauf une série déjà demandée par lui)
    if (!opts.noQuota && tvBySeries() && quota.tv.remaining === 0 && !requests.some((r) => r.type === 'tv' && r.tmdbId === tmdbId && r.requestedBy.id === user.id))
      throw new HttpError(429, `Quota atteint : ${quota.tv.limit} série(s) tous les ${quota.tv.days} jours, pour protéger le ratio. Réessaie plus tard ou demande à l’admin.`);
    if (!opts.noQuota && !tvBySeries() && quota.tv.remaining != null && seasons.length > quota.tv.remaining)
      throw new HttpError(429, `Quota atteint : il te reste ${quota.tv.remaining} saison(s) sur ${quota.tv.limit} tous les ${quota.tv.days} jours.`);
  }

  const r = {
    id: `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`,
    type,
    tmdbId,
    tvdbId: type === 'tv' ? Number(b.tvdbId) : undefined,
    title: String(b.title || '').slice(0, 200),
    year: b.year ? String(b.year).slice(0, 4) : undefined,
    poster: typeof b.poster === 'string' && /^https:\/\//.test(b.poster) ? b.poster : undefined,
    backdrop: typeof b.backdrop === 'string' && /^https:\/\//.test(b.backdrop) ? b.backdrop : undefined,
    seasons: type === 'tv' ? seasons : undefined,
    status: RequestStatus.PENDING,
    requestedBy: { id: user.id, name: user.name },
    createdAt: new Date().toISOString(),
    rootFolderPath: b.rootFolderPath || undefined,
    qualityProfileId: user.admin && b.qualityProfileId ? Number(b.qualityProfileId) : undefined,
  };

  // Demande née du bouton « Lire » : streamed = le streaming a démarré ; elle attend toujours la validation de l'admin
  if (opts.noApprove) r.from = 'lire';
  if (opts.streamed) r.streamed = true;
  // Profil choisi à la demande : 4K H.265 (sinon le profil normal)
  if (b.uhd === true) r.uhd = true;
  // Profil choisi explicitement (1080p ou 4K) : il remplace le réglage 4K du titre dans Lumio Auto
  if (typeof b.uhd === 'boolean') r.uhdChoice = b.uhd;
  // 4K : fichier Wawacity choisi (film) ou version choisie par saison (série) — admin seulement
  if (r.uhd && user.admin) {
    if (b.secourPick && /^https?:\/\//.test(String(b.secourPick.link || ''))) r.uhdSecour = { pick: pick(b.secourPick, ['link', 'hoster', 'source', 'season', 'episode', 'quality', 'language', 'sizeBytes', 'name']) };
    else if (b.secourTemplates && typeof b.secourTemplates === 'object') {
      const t = {};
      for (const [k, v] of Object.entries(b.secourTemplates)) if (Number(k) > 0 && v && typeof v === 'object') t[Number(k)] = pick(v, ['quality', 'language', 'hoster']);
      if (Object.keys(t).length) r.uhdSecour = { templates: t };
    }
  }
  // Demande d'un membre de la famille : téléchargement par le cache AllDebrid / TorBox d'abord, puis partage
  if (!user.admin) r.family = true;
  if (perm.autoApprove && !opts.noApprove) {
    r.status = RequestStatus.APPROVED;
    r.modifiedBy = { id: user.id, name: user.name };
    r.modifiedAt = r.createdAt;
    try {
      await sendOrSecour(r);
    } catch (e) {
      r.status = RequestStatus.FAILED;
      r.error = String(e.message || e);
      console.log(`Demande « ${r.title} » : envoi à ${r.type === 'movie' ? 'Radarr' : 'Sonarr'} impossible — ${r.error}`);
    }
  }
  requests.unshift(r);
  saveRequests();
  library = null;

  const what = type === 'tv' ? ` (${seasons.length > 1 ? `${seasons.length} saisons` : `saison ${seasons[0]}`})` : '';
  // Plus d'annonce dans le chat : notification push pour l'admin (sauf pour ses propres demandes)
  if (!user.admin || r.status === RequestStatus.FAILED) notifyRequest(r, what);
  // Membre : si une version est déjà en cache, la demande est validée toute seule (rien de compté sur le site)
  if (r.family && r.status === RequestStatus.PENDING) familyCacheCheck(r).catch((e) => console.log(`Demande « ${r.title} » : vérification du cache impossible — ${e.message}`));
  // « Lire » lancé par l'admin lui-même : pas d'annonce à la famille tant qu'il n'a pas validé
  if (opts.noApprove && user.admin) return r;
  notifyFamily({ title: `📥 ${user.name} a demandé`, message: `${r.title}${r.year ? ` (${r.year})` : ''}${what}`, tags: ['inbox_tray'], image: r.poster, click: 'lumio://activity' });
  return r;
}

async function approveRequest(admin, r, b) {
  if (r.status !== RequestStatus.PENDING && r.status !== RequestStatus.FAILED) throw new HttpError(409, 'Cette demande n’est pas en attente.');
  if (b.rootFolderPath) r.rootFolderPath = b.rootFolderPath;
  if (b.qualityProfileId) r.qualityProfileId = Number(b.qualityProfileId);
  if (typeof b.uhd === 'boolean') (r.uhd = b.uhd), (r.uhdChoice = b.uhd);
  r.modifiedBy = { id: admin.id, name: admin.name };
  r.modifiedAt = new Date().toISOString();
  try {
    await sendOrSecour(r);
    r.status = RequestStatus.APPROVED;
    delete r.error;
  } catch (e) {
    r.status = RequestStatus.FAILED;
    r.error = String(e.message || e);
  }
  saveRequests();
  library = null;
  return r;
}

// Une erreur oubliée dans une tâche de fond ne doit jamais arrêter le serveur (Docker le relançait :
// « serveur injoignable / redémarrage » dans l'appli, et une demande en cours d'envoi pouvait être perdue).
process.on('unhandledRejection', (e) => console.log('Erreur ignorée (promesse) :', e && e.stack ? e.stack : e));
process.on('uncaughtException', (e) => console.log('Erreur ignorée :', e && e.stack ? e.stack : e));


// ——— Relais du streaming : flux AllDebrid → lecteur, sans conversion ———
const streamAgents = { 'https:': new (require('https').Agent)({ keepAlive: true, maxSockets: 32 }), 'http:': new http.Agent({ keepAlive: true, maxSockets: 32 }) };
/** Débit maximum par lecture (octets/s) : config.streamMaxMbps (40 par défaut). */
const streamRate = () => Math.max(8, Number(config.streamMaxMbps) || 40) * 125000;
/** Flux limité en débit (seau de jetons) : laisse passer une avance de 4 s d'un coup, puis lisse. */
function throttle(rate) {
  const { Transform } = require('stream');
  let tokens = rate * 4;
  let last = Date.now();
  return new Transform({
    highWaterMark: 1 << 20,
    transform(chunk, _enc, cb) {
      const now = Date.now();
      tokens = Math.min(rate * 4, tokens + ((now - last) / 1000) * rate);
      last = now;
      tokens -= chunk.length;
      if (tokens >= 0) return cb(null, chunk);
      setTimeout(() => cb(null, chunk), Math.min(2000, (-tokens / rate) * 1000));
    },
  });
}
function streamRelay(target, req, res, pathname, hops = 0) {
  let u;
  try {
    u = new URL(target);
  } catch {
    res.writeHead(502);
    return res.end();
  }
  const mod = u.protocol === 'https:' ? require('https') : http;
  const headers = { 'User-Agent': 'Lumio' };
  if (req.headers.range) headers.Range = req.headers.range;
  const up = mod.request(u, { method: req.method, headers, agent: streamAgents[u.protocol] }, (ur) => {
    if (ur.statusCode >= 300 && ur.statusCode < 400 && ur.headers.location && hops < 5) {
      ur.resume();
      return streamRelay(new URL(ur.headers.location, u).toString(), req, res, pathname, hops + 1);
    }
    const h = {};
    for (const k of ['content-type', 'content-length', 'content-range', 'last-modified', 'etag']) if (ur.headers[k]) h[k] = ur.headers[k];
    h['accept-ranges'] = 'bytes';
    if (!h['content-type'] || /octet-stream/.test(h['content-type'])) h['content-type'] = /\.mp4$|\.m4v$/i.test(pathname) ? 'video/mp4' : 'video/x-matroska';
    res.writeHead(ur.statusCode, h);
    if (req.method === 'HEAD') return (ur.resume(), res.end());
    ur.on('error', () => res.destroy());
    ur.pipe(throttle(streamRate())).on('error', () => res.destroy()).pipe(res);
  });
  up.on('error', () => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end())));
  res.on('close', () => up.destroy());
  up.end();
}



/** http://192.168.x.x:port du serveur (variable LUMIO_LAN_URL, sinon devinée), ou null. */
let lanCache;
function lanAddress() {
  if (lanCache !== undefined) return lanCache;
  if (process.env.LUMIO_LAN_URL) return (lanCache = process.env.LUMIO_LAN_URL.replace(/\/$/, ''));
  lanCache = null;
  // Même machine que Jellyfin en local (LOCAL_JELLYFIN_URL), sinon l'adresse du serveur maison (comme l'appli)
  try {
    const j = process.env.LOCAL_JELLYFIN_URL && new URL(process.env.LOCAL_JELLYFIN_URL);
    if (j && /^(192\.168\.|10\.)/.test(j.hostname)) return (lanCache = `http://${j.hostname}:${PORT}`);
  } catch {}
  try {
    for (const list of Object.values(require('os').networkInterfaces()))
      for (const a of list || [])
        if (a.family === 'IPv4' && !a.internal && /^(192\.168\.|10\.)/.test(a.address)) return (lanCache = `http://${a.address}:${PORT}`);
  } catch {}
  // Dans Docker, l'adresse de la machine n'est pas visible : adresse habituelle du serveur maison
  return (lanCache = 'http://192.168.1.71:3456');
}

// ── Serveur MCP Lumio : Claude parle directement au serveur Lumio ─────────────────────────────────────
// Connecteur personnalisé claude.ai → https://<lumio>/mcp (MCP « Streamable HTTP », réponses JSON).
// Connexion OAuth 2.1 (PKCE S256, inscription automatique du client) avec un compte Jellyfin **admin** :
// le mot de passe est tapé sur une page de ce serveur, jamais dans la conversation ; Claude ne reçoit qu'un
// jeton Lumio (le jeton Jellyfin reste ici). Les outils passent par les routes /api du serveur, avec les mêmes
// droits que l'appli ; les réponses sont nettoyées des clés et identifiants (errScrub).
const MCP_FILE = path.join(DATA_DIR, 'mcp-oauth.json');
const mcpStore = Object.assign({ clients: {}, tokens: {} }, readJson(MCP_FILE, {}));
const mcpCodes = new Map(); // code → { client, redirect, challenge, jf, user, until }
const mcpSave = () => { try { writeJson(MCP_FILE, mcpStore); } catch {} };
const mcpHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const mcpBase = (req) => publicUrl() || `https://${String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()}`;
const MCP_TOKEN_DAYS = 30;

function mcpRawBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(new HttpError(413, 'trop volumineux')); req.pause(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
function mcpParams(req, raw) {
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) { try { return JSON.parse(raw || '{}'); } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(raw));
}
function mcpJson(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...extra });
  res.end(JSON.stringify(body));
}
function mcpIssue(c) {
  const access = crypto.randomBytes(32).toString('base64url');
  const refresh = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  // Jetons rangés par empreinte : le fichier ne contient jamais un jeton utilisable
  for (const [h, t] of Object.entries(mcpStore.tokens)) if (t.until < now) delete mcpStore.tokens[h];
  mcpStore.tokens[mcpHash(access)] = { kind: 'access', jf: c.jf, user: c.user, client: c.client, until: now + MCP_TOKEN_DAYS * 864e5 };
  mcpStore.tokens[mcpHash(refresh)] = { kind: 'refresh', jf: c.jf, user: c.user, client: c.client, until: now + 90 * 864e5 };
  mcpSave();
  return { access_token: access, token_type: 'Bearer', expires_in: MCP_TOKEN_DAYS * 86400, refresh_token: refresh, scope: 'lumio' };
}

const mcpEsc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const MCP_LOGIN_PAGE = (q, error) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connecter Claude à Lumio</title><style>body{margin:0;font-family:-apple-system,system-ui,sans-serif;background:#0B0D12;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{width:100%;max-width:380px;padding:28px}h1{font-size:26px;margin:0 0 8px}p{color:#A1A1A6;line-height:1.5;font-size:15px}
input{width:100%;box-sizing:border-box;margin:6px 0;padding:14px;border-radius:12px;border:1px solid #2A2D35;background:#15171D;color:#fff;font-size:16px}
button{width:100%;margin-top:12px;padding:15px;border:0;border-radius:14px;background:#fff;color:#000;font-weight:700;font-size:16px}.e{color:#FF453A}</style></head><body><main>
<h1>Connecter Claude à Lumio</h1><p>Claude pourra lire l'état du serveur et lancer des actions (avec ta confirmation). Connecte-toi avec ton compte <b>admin</b> Lumio / Jellyfin.</p>
${error ? `<p class="e">${mcpEsc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">
${['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'response_type', 'scope', 'resource'].map((k) => `<input type="hidden" name="${k}" value="${mcpEsc(q[k] || '')}">`).join('')}
<input name="username" placeholder="Identifiant" autocomplete="username" autocapitalize="none" required>
<input name="password" type="password" placeholder="Mot de passe" autocomplete="current-password" required>
<button type="submit">Autoriser Claude</button></form></main></body></html>`;

// Journal du serveur gardé en mémoire (500 dernières lignes) pour l'outil lumio_logs
const mcpLog = [];
for (const lvl of ['log', 'warn', 'error']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => {
    try {
      mcpLog.push(`${new Date().toISOString().slice(5, 19).replace('T', ' ')} ${lvl === 'log' ? '' : lvl.toUpperCase() + ' '}${a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.stack || x.message : JSON.stringify(x))).join(' ')}`.slice(0, 2000));
      if (mcpLog.length > 500) mcpLog.splice(0, mcpLog.length - 500);
    } catch {}
    orig(...a);
  };
}

// Champs secrets : jamais montrés à Claude (« •••• réglé »), jamais acceptés depuis la conversation
const MCP_SECRET_KEY = /(key|keys|token|tokens|secret|secrets|password|passwd|passkey|pass|pwd|cookie|cookies|credential|credentials|webhook|dsn|auth|authorization)$/i;
// Réglages (IPTV, comptes de sites) : les identifiants aussi
const MCP_SECRET_STRICT = /(user|username|user_name|login|email|account|accountid)$/i;
function mcpMask(v, strict = false, depth = 0) {
  if (depth > 12 || v == null) return v;
  if (Array.isArray(v)) return v.map((x) => mcpMask(x, strict, depth + 1));
  if (typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const secret = MCP_SECRET_KEY.test(k) || (strict && MCP_SECRET_STRICT.test(k));
      o[k] = secret && x !== '' && x != null && typeof x !== 'boolean' && typeof x !== 'object' ? '•••• réglé' : mcpMask(x, strict, depth + 1);
    }
    return o;
  }
  return v;
}
function mcpHasSecret(v, depth = 0) {
  if (depth > 12 || v == null || typeof v !== 'object') return false;
  for (const [k, x] of Object.entries(v)) {
    if ((MCP_SECRET_KEY.test(k) || MCP_SECRET_STRICT.test(k)) && typeof x === 'string' && x && x !== '•••• réglé') return true;
    if (mcpHasSecret(x, depth + 1)) return true;
  }
  return false;
}

// Actions Docker par le service de la machine (host/docker-action.sh) : une à la fois
let mcpDockerChain = Promise.resolve();
function mcpDocker(action, name = '', lines = 200, waitMs = 120000) {
  const run = async () => {
    const dir = path.join(DATA_DIR, 'host-actions');
    if (!fs.existsSync(path.join(dir, '.helper-docker')))
      throw new Error('Le service de la machine doit être réinstallé une fois pour les actions Docker : sudo sh host/install-host-actions.sh (dans le dossier du serveur Lumio).');
    const id = crypto.randomBytes(6).toString('hex');
    const out = path.join(dir, 'docker-out');
    try { fs.unlinkSync(out); } catch {}
    fs.writeFileSync(path.join(dir, 'docker-req'), `${action}\n${name}\n${id}\n${lines}\n`);
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 700));
      let text;
      try { text = fs.readFileSync(out, 'utf8'); } catch { continue; }
      const nl = text.indexOf('\n');
      if (text.slice(0, nl) !== id) continue;
      try { fs.unlinkSync(out); } catch {}
      return text.slice(nl + 1);
    }
    return action === 'update' ? 'Mise à jour toujours en cours sur la machine (image longue à télécharger) : vérifie dans quelques minutes avec docker_list.' : 'La machine n’a pas répondu (service lumio-docker arrêté ?)';
  };
  const p2 = mcpDockerChain.then(run, run);
  mcpDockerChain = p2.catch(() => {});
  return p2;
}
const mcpName = { type: 'string', description: 'Nom du conteneur (voir docker_list), ex. jellyfin' };

// Terminal de Claude : toujours prêt ; chaque commande est validée par Norman dans la conversation
// (carte « Autoriser / Refuser » de claude.ai). Coupure d'urgence : fichier host-actions/shell-disabled.
const shellDir = () => path.join(DATA_DIR, 'host-actions');
function shellState() {
  return { installed: fs.existsSync(path.join(shellDir(), '.helper-shell')), on: !fs.existsSync(path.join(shellDir(), 'shell-disabled')) };
}
function shellSet(on) {
  const f = path.join(shellDir(), 'shell-disabled');
  if (on) { try { fs.unlinkSync(f); } catch {} } else { fs.mkdirSync(shellDir(), { recursive: true }); fs.writeFileSync(f, new Date().toISOString()); }
  return shellState();
}
// Sortie du terminal : clés effacées autant que possible (fichiers .env, réglages…)
const shellScrub = (t) => errScrub(String(t).replace(/(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|PWD|AUTH)[A-Z0-9_]*\b\s*[=:]\s*["']?)[^\s"']+/gi, '$1***'), 80000);
let shellChain = Promise.resolve();
function mcpShell(command, limit) {
  const run = async () => {
    const st = shellState();
    if (!st.installed) throw new Error('Terminal pas encore installé sur la machine : sudo sh host/install-host-actions.sh (dans le dossier du serveur Lumio).');
    if (!st.on) throw new Error('Terminal coupé par Norman (Réglages → « Terminal de Claude » → Rétablir).');
    const id = crypto.randomBytes(6).toString('hex');
    const out = path.join(shellDir(), 'shell-out');
    try { fs.unlinkSync(out); } catch {}
    fs.writeFileSync(path.join(shellDir(), 'shell-req'), `${id}\n${limit}\n${command}\n`);
    console.log(`MCP : terminal ${id} : ${shellScrub(command).slice(0, 300)}`);
    const end = Date.now() + (limit + 20) * 1000;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 600));
      let text;
      try { text = fs.readFileSync(out, 'utf8'); } catch { continue; }
      const nl = text.indexOf('\n');
      if (text.slice(0, nl) !== id) continue;
      try { fs.unlinkSync(out); } catch {}
      return shellScrub(text.slice(nl + 1)) || '(aucune sortie)';
    }
    return 'La machine n’a pas répondu à temps (service lumio-shell arrêté ?)';
  };
  const p2 = shellChain.then(run, run);
  shellChain = p2.catch(() => {});
  return p2;
}

// Routes cachées aux outils : réglages qui contiennent des clés ou des identifiants
const MCP_BLOCKED = /^\/api\/(config\/tmdb|admin\/settings|auto\/settings|auto\/indexers|auto\/qbit\/prefs|iptv\/accounts|secour\/settings|secour\/torbox|alldebrid|widget\/key|twitch\/account|trail|messages)/;

async function mcpApi(jf, method, apiPath, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${apiPath}`, {
    method,
    headers: { 'X-Jellyfin-Token': jf, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90000),
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new Error(`HTTP ${r.status} : ${typeof data === 'object' && data && data.error ? data.error : String(text).slice(0, 200)}`);
  return data;
}
const mcpText = (v) => errScrub(typeof v === 'string' ? v : JSON.stringify(v, null, 1), 60000);
const needConfirm = { type: 'boolean', description: 'Facultatif (l’accord de Norman est demandé par claude.ai avant chaque action)' };

const MCP_TOOLS = [
  { name: 'lumio_status', description: 'État du serveur Lumio : services (Jellyfin, moteur, VPN…), machine (processeur, mémoire, température), disques.', inputSchema: { type: 'object', properties: {} },
    run: async (jf) => ({ services: await mcpApi(jf, 'GET', '/api/status').catch((e) => e.message), machine: await mcpApi(jf, 'GET', '/api/admin/host/status').catch((e) => e.message), disques: await mcpApi(jf, 'GET', '/api/admin/storage').catch((e) => e.message) }) },
  { name: 'lumio_now_playing', description: 'Qui regarde quoi en ce moment et qui est en ligne (15 dernières minutes) sur Jellyfin.', inputSchema: { type: 'object', properties: {} },
    run: async (jf) => {
      const r = await fetch(`${JELLYFIN_URL}/Sessions?ActiveWithinSeconds=900`, { headers: jfHeaders(jf) });
      const l = r.ok ? await r.json() : [];
      return l.filter((x) => x.UserName).map((x) => ({ membre: x.UserName, appareil: [x.DeviceName, x.Client].filter(Boolean).join(' · '), regarde: x.NowPlayingItem ? [x.NowPlayingItem.SeriesName, x.NowPlayingItem.Name].filter(Boolean).join(' – ') : null, enPause: x.PlayState?.IsPaused || false, transcodage: x.TranscodingInfo ? (x.TranscodingInfo.IsVideoDirect ? 'audio seulement' : 'vidéo') : null, derniereActivite: x.LastActivityDate }));
    } },
  { name: 'lumio_errors', description: 'Rapports d’erreur de Lumio et Lumio TV (plantages, lectures en échec, images figées), regroupés, avec contexte et pile d’appels.', inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'Inclure les problèmes déjà réglés' } } },
    run: async (_jf, a) => errorList().filter((i) => a.all || i.status === 'open').slice(0, 30).map((i) => ({ ...i, events: i.events.slice(0, 3) })) },
  { name: 'lumio_downloads', description: 'Téléchargements en cours et file d’attente (Lumio Auto, AllDebrid, livres).', inputSchema: { type: 'object', properties: {} },
    run: async (jf) => ({ telechargements: await mcpApi(jf, 'GET', '/api/downloads').catch((e) => e.message), file: await mcpApi(jf, 'GET', '/api/queue').catch((e) => e.message), lumioAuto: await mcpApi(jf, 'GET', '/api/auto/state').catch((e) => e.message) }) },
  { name: 'lumio_requests', description: 'Demandes de films et séries des membres (en attente, en cours, disponibles).', inputSchema: { type: 'object', properties: {} },
    run: async (jf) => mcpApi(jf, 'GET', '/api/requests') },
  { name: 'lumio_search', description: 'Cherche un film ou une série sur TMDB (pour obtenir son tmdbId avant une demande).', inputSchema: { type: 'object', properties: { query: { type: 'string' }, type: { type: 'string', enum: ['movie', 'tv'] } }, required: ['query'] },
    run: async (jf, a) => mcpApi(jf, 'GET', `/api/tmdb/search?${new URLSearchParams({ q: a.query, type: a.type === 'tv' ? 'tv' : 'movie' })}`) },
  { name: 'lumio_library_search', description: 'Cherche dans la bibliothèque Jellyfin (ce qui est déjà sur le serveur).', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: async (jf, a) => {
      const r = await fetch(`${JELLYFIN_URL}/Items?${new URLSearchParams({ searchTerm: a.query, Recursive: 'true', IncludeItemTypes: 'Movie,Series', Limit: '20', Fields: 'ProductionYear,Path' })}`, { headers: jfHeaders(jf) });
      const j = r.ok ? await r.json() : { Items: [] };
      return (j.Items || []).map((x) => ({ titre: x.Name, annee: x.ProductionYear, type: x.Type, id: x.Id }));
    } },
  { name: 'lumio_request', description: 'Demande un film ou une série (Lumio Auto le cherche et le télécharge).', inputSchema: { type: 'object', properties: { type: { type: 'string', enum: ['movie', 'tv'] }, tmdbId: { type: 'number' }, title: { type: 'string' }, seasons: { type: 'array', items: { type: 'number' } }, confirm: needConfirm }, required: ['type', 'tmdbId'] },
    run: async (jf, a) => mcpApi(jf, 'POST', '/api/requests', { type: a.type, tmdbId: a.tmdbId, title: a.title, ...(a.type === 'tv' && a.seasons ? { seasons: a.seasons } : {}) }), write: true },
  { name: 'lumio_restart_server', description: 'Redémarre le serveur Lumio (~20 s de coupure).', inputSchema: { type: 'object', properties: { confirm: needConfirm }, required: [] },
    run: async (jf) => mcpApi(jf, 'POST', '/api/admin/server/restart', {}), write: true },
  { name: 'lumio_update_server', description: 'Met à jour le serveur Lumio vers sa dernière version (~1 min de coupure).', inputSchema: { type: 'object', properties: { confirm: needConfirm }, required: [] },
    run: async (jf) => mcpApi(jf, 'POST', '/api/admin/server/update', {}), write: true },
  { name: 'lumio_update_containers', description: 'Met à jour les conteneurs Docker de la machine (Jellyfin…).', inputSchema: { type: 'object', properties: { confirm: needConfirm }, required: [] },
    run: async (jf) => mcpApi(jf, 'POST', '/api/admin/server/containers', {}), write: true },
  { name: 'lumio_restart_jellyfin', description: 'Redémarre Jellyfin (lectures coupées ~1 min).', inputSchema: { type: 'object', properties: { confirm: needConfirm }, required: [] },
    run: async (jf) => mcpApi(jf, 'POST', '/api/admin/jellyfin/restart', {}), write: true },
  { name: 'lumio_logs', description: 'Dernières lignes du journal du serveur Lumio (erreurs, téléchargements, Lumio Auto…), avec un filtre optionnel.', inputSchema: { type: 'object', properties: { lines: { type: 'number', description: '100 par défaut, 500 max' }, filter: { type: 'string', description: 'Ne garder que les lignes qui contiennent ce texte' } } },
    run: async (_jf, a) => {
      const f = String(a.filter || '').toLowerCase();
      return mcpLog.filter((l) => !f || l.toLowerCase().includes(f)).slice(-Math.min(500, Number(a.lines) || 100)).join('\n') || '(journal vide)';
    } },
  { name: 'lumio_settings', description: 'Lit les réglages de Lumio sans les clés (masquées) : admin, auto (Lumio Auto), indexers, secour (moteur de liens), books, audio, iptv (comptes, identifiants masqués).', inputSchema: { type: 'object', properties: { section: { type: 'string', enum: ['admin', 'auto', 'indexers', 'secour', 'books', 'audio', 'iptv'] } }, required: ['section'] },
    run: async (jf, a) => {
      const route = { admin: '/api/admin/settings', auto: '/api/auto/settings', indexers: '/api/auto/indexers', secour: '/api/secour/settings', books: '/api/books/settings', audio: '/api/audio/settings', iptv: '/api/iptv/accounts' }[a.section];
      if (!route) throw new Error('Section inconnue');
      return mcpMask(await mcpApi(jf, 'GET', route), true);
    } },
  { name: 'lumio_api_call', description: 'Appelle une route d’écriture de l’API Lumio (POST, PUT, DELETE) : changer un réglage, déplacer ou supprimer un fichier, relancer un téléchargement, gérer Lumio Auto, l’IPTV… Les clés ne passent jamais par ici (Norman les tape dans l’appli).', inputSchema: { type: 'object', properties: { method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string', description: 'Chemin commençant par /api/' }, body: { type: 'object' }, confirm: needConfirm }, required: ['method', 'path'] },
    run: async (jf, a) => {
      const pth = String(a.path || '');
      if (!/^\/api\/[A-Za-z0-9/_\-.?=&%:,+]*$/.test(pth)) throw new Error('Chemin refusé : il doit commencer par /api/');
      // Claude ne peut pas allumer son propre terminal : c'est Norman qui le fait dans l'appli
      if (/^\/api\/(config\/tmdb|widget\/key|admin\/terminal)/.test(pth)) throw new Error('Route refusée');
      if (mcpHasSecret(a.body)) throw new Error('Refusé : ce contenu contient une clé ou un identifiant. Norman doit le taper lui-même dans l’appli Lumio.');
      return mcpMask(await mcpApi(jf, a.method, pth, a.body || (a.method === 'DELETE' ? undefined : {})));
    }, write: true },
  { name: 'jellyfin_api', description: 'Appelle l’API de Jellyfin en admin (bibliothèques, utilisateurs, tâches planifiées, lecture, métadonnées). GET libre ; POST / DELETE avec l’accord de Norman. Les clés d’API et mots de passe sont refusés.', inputSchema: { type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST', 'DELETE'] }, path: { type: 'string', description: 'Ex. /Library/VirtualFolders, /ScheduledTasks, /Items?searchTerm=…' }, body: { type: 'object' }, confirm: needConfirm }, required: ['method', 'path'] },
    run: async (jf, a) => {
      const pth = String(a.path || '');
      if (!/^\/[A-Za-z0-9/_\-.?=&%:,+]*$/.test(pth)) throw new Error('Chemin refusé');
      if (/^\/(Auth|Startup)|\/Password|\/Configuration\/network|ApiKey/i.test(pth)) throw new Error('Route refusée : clés, mots de passe ou réglages réseau');
      if (mcpHasSecret(a.body)) throw new Error('Refusé : ce contenu contient une clé ou un mot de passe');
      const r = await fetch(`${JELLYFIN_URL}${pth}`, { method: a.method, headers: { ...jfHeaders(jf), ...(a.body ? { 'Content-Type': 'application/json' } : {}) }, body: a.body ? JSON.stringify(a.body) : undefined, signal: AbortSignal.timeout(60000) });
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      if (!r.ok) throw new Error(`Jellyfin HTTP ${r.status} : ${String(text).slice(0, 200)}`);
      if (a.method !== 'GET') console.log(`MCP : Jellyfin ${a.method} ${pth} par Claude`);
      return mcpMask(data === '' ? { ok: true } : data);
    } },
  { name: 'docker_list', description: 'Liste les conteneurs Docker de la machine (état, image) avec leur processeur et mémoire.', inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const [ps, st] = await Promise.all([mcpDocker('ps'), mcpDocker('stats', '', 0, 60000)]);
      const use = new Map(String(st).trim().split('\n').map((l) => l.split('|')).map(([n, cpu, mem]) => [n, { cpu, mem }]));
      return String(ps).trim().split('\n').filter(Boolean).map((l) => { const [nom, image, etat, statut] = l.split('|'); return { nom, image, etat, statut, ...(use.get(nom) || {}) }; });
    } },
  { name: 'docker_logs', description: 'Journal d’un conteneur Docker (dernières lignes).', inputSchema: { type: 'object', properties: { name: mcpName, lines: { type: 'number', description: '200 par défaut, 2000 max' } }, required: ['name'] },
    run: async (_jf, a) => mcpDocker('logs', a.name, Math.min(2000, Number(a.lines) || 200)) },
  { name: 'docker_inspect', description: 'Détails d’un conteneur : image, état, santé, redémarrages, ports, volumes.', inputSchema: { type: 'object', properties: { name: mcpName }, required: ['name'] },
    run: async (_jf, a) => mcpDocker('inspect', a.name) },
  { name: 'docker_restart', description: 'Redémarre un conteneur Docker.', inputSchema: { type: 'object', properties: { name: mcpName, confirm: needConfirm }, required: ['name'] },
    run: async (_jf, a) => (console.log(`MCP : docker restart ${a.name} par Claude`), mcpDocker('restart', a.name)), write: true },
  { name: 'docker_start', description: 'Démarre un conteneur Docker arrêté.', inputSchema: { type: 'object', properties: { name: mcpName, confirm: needConfirm }, required: ['name'] },
    run: async (_jf, a) => (console.log(`MCP : docker start ${a.name} par Claude`), mcpDocker('start', a.name)), write: true },
  { name: 'docker_stop', description: 'Arrête un conteneur Docker (pas lumio lui-même).', inputSchema: { type: 'object', properties: { name: mcpName, confirm: needConfirm }, required: ['name'] },
    run: async (_jf, a) => (console.log(`MCP : docker stop ${a.name} par Claude`), mcpDocker('stop', a.name)), write: true },
  { name: 'docker_update', description: 'Met à jour un seul conteneur (dernière image, puis recréation via docker compose).', inputSchema: { type: 'object', properties: { name: mcpName, confirm: needConfirm }, required: ['name'] },
    run: async (_jf, a) => (console.log(`MCP : docker update ${a.name} par Claude`), mcpDocker('update', a.name, 0, 300000)), write: true },
  { name: 'server_shell', description: 'Terminal root sur la machine Ubuntu du serveur (Docker, fichiers, docker-compose, système, réseau). Chaque appel est validé par Norman dans la conversation : expliquer en une phrase ce que fait la commande avant de l’appeler. Ne jamais afficher de clé (pas de cat sur .env ou réglages : utiliser grep -c, ou lumio_settings).', inputSchema: { type: 'object', properties: { command: { type: 'string', description: 'Commande bash' }, timeout: { type: 'number', description: 'Secondes, 120 par défaut, 900 max' }, confirm: needConfirm }, required: ['command'] },
    run: async (_jf, a) => mcpShell(String(a.command || '').slice(0, 8000), Math.min(900, Math.max(5, Number(a.timeout) || 120))), write: true },
  { name: 'server_shell_status', description: 'Le terminal de Claude est-il installé et prêt ?', inputSchema: { type: 'object', properties: {} },
    run: async () => { const st = shellState(); return !st.installed ? 'Pas installé sur la machine (sudo sh host/install-host-actions.sh)' : st.on ? 'Prêt' : 'Coupé par Norman dans l’appli'; } },
  { name: 'lumio_api_get', description: 'Lecture libre d’une route GET de l’API Lumio (ex. /api/books/library, /api/auto/missing, /api/iptv/guide, /api/system, /api/files?path=…). Dans les réglages, clés et identifiants sont masqués.', inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Chemin commençant par /api/, paramètres compris' } }, required: ['path'] },
    run: async (jf, a) => {
      const p = String(a.path || '');
      if (!/^\/api\/[A-Za-z0-9/_\-.?=&%:,+]*$/.test(p)) throw new Error('Chemin refusé : il doit commencer par /api/');
      if (/^\/api\/(config\/tmdb|widget\/key)/.test(p)) throw new Error('Route refusée : elle sert à donner une clé');
      // Réglages avec des clés : lisibles, mais clés et identifiants masqués
      return MCP_BLOCKED.test(p) ? mcpMask(await mcpApi(jf, 'GET', p), true) : mcpMask(await mcpApi(jf, 'GET', p));
    } },
];

/** Routes OAuth et MCP. Renvoie true si la requête a été traitée. */
async function mcpRoutes(req, res, url) {
  const p = url.pathname;
  const base = mcpBase(req);
  if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') {
    mcpJson(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['lumio'], bearer_methods_supported: ['header'] });
    return true;
  }
  if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration') {
    mcpJson(res, 200, {
      issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['lumio'],
    });
    return true;
  }
  if (p === '/oauth/register' && req.method === 'POST') {
    const b = mcpParams(req, await mcpRawBody(req));
    const redirects = (Array.isArray(b.redirect_uris) ? b.redirect_uris : []).map(String).filter((u) => /^https:\/\//.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u)).slice(0, 10);
    if (!redirects.length) { mcpJson(res, 400, { error: 'invalid_redirect_uri' }); return true; }
    const id = `lumio-${crypto.randomBytes(12).toString('hex')}`;
    mcpStore.clients[id] = { name: String(b.client_name || 'Claude').slice(0, 80), redirects, at: Date.now() };
    const ids = Object.keys(mcpStore.clients);
    if (ids.length > 50) for (const old of ids.sort((a, b2) => mcpStore.clients[a].at - mcpStore.clients[b2].at).slice(0, ids.length - 50)) delete mcpStore.clients[old];
    mcpSave();
    mcpJson(res, 201, { client_id: id, client_name: mcpStore.clients[id].name, redirect_uris: redirects, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    return true;
  }
  if (p === '/oauth/authorize') {
    const q = req.method === 'POST' ? mcpParams(req, await mcpRawBody(req)) : Object.fromEntries(url.searchParams);
    const client = mcpStore.clients[q.client_id];
    const html = (status, body) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' }); res.end(body); return true; };
    if (!client || !client.redirects.includes(q.redirect_uri)) return html(400, '<p>Demande de connexion invalide (client inconnu ou adresse de retour non enregistrée).</p>');
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !q.code_challenge) return html(400, '<p>Demande de connexion invalide (PKCE S256 requis).</p>');
    if (req.method !== 'POST') return html(200, MCP_LOGIN_PAGE(q));
    // Même limite que les autres pages de connexion publiques : 8 essais par quart d'heure et par adresse
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const now = Date.now();
    const tries = (loginTries.get(`mcp:${ip}`) || []).filter((t) => now - t < 15 * 60_000);
    if (tries.length >= 8) return html(429, MCP_LOGIN_PAGE(q, 'Trop d’essais : réessaie dans un quart d’heure.'));
    tries.push(now);
    loginTries.set(`mcp:${ip}`, tries);
    let login;
    try { login = await trailJellyfinLogin(q.username, q.password); } catch (e) { return html(401, MCP_LOGIN_PAGE(q, e.message || 'Connexion impossible')); }
    const who = await whoAmI(login.token);
    if (!who || !who.admin) return html(403, MCP_LOGIN_PAGE(q, 'Ce compte n’est pas administrateur : seul l’admin peut connecter Claude au serveur.'));
    const code = crypto.randomBytes(24).toString('base64url');
    mcpCodes.set(code, { client: q.client_id, redirect: q.redirect_uri, challenge: q.code_challenge, jf: login.token, user: who.name, until: now + 5 * 60_000 });
    console.log(`MCP : Claude connecté par ${who.name}`);
    const back = new URL(q.redirect_uri);
    back.searchParams.set('code', code);
    if (q.state) back.searchParams.set('state', q.state);
    res.writeHead(302, { Location: back.toString(), 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  if (p === '/oauth/token' && req.method === 'POST') {
    const b = mcpParams(req, await mcpRawBody(req));
    if (b.grant_type === 'authorization_code') {
      const c = mcpCodes.get(String(b.code || ''));
      mcpCodes.delete(String(b.code || ''));
      const verifier = String(b.code_verifier || '');
      const ok = c && c.until > Date.now() && c.client === b.client_id && (!b.redirect_uri || b.redirect_uri === c.redirect) &&
        crypto.createHash('sha256').update(verifier).digest('base64url') === c.challenge;
      if (!ok) { mcpJson(res, 400, { error: 'invalid_grant' }); return true; }
      mcpJson(res, 200, mcpIssue(c));
      return true;
    }
    if (b.grant_type === 'refresh_token') {
      const h = mcpHash(b.refresh_token || '');
      const t = mcpStore.tokens[h];
      if (!t || t.kind !== 'refresh' || t.until < Date.now() || (b.client_id && b.client_id !== t.client)) { mcpJson(res, 400, { error: 'invalid_grant' }); return true; }
      delete mcpStore.tokens[h];
      mcpJson(res, 200, mcpIssue(t));
      return true;
    }
    mcpJson(res, 400, { error: 'unsupported_grant_type' });
    return true;
  }
  if (p !== '/mcp') return false;

  // ——— Point d'entrée MCP ———
  const unauthorized = () => mcpJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` });
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const tok = bearer && mcpStore.tokens[mcpHash(bearer)];
  if (!tok || tok.kind !== 'access' || tok.until < Date.now()) { unauthorized(); return true; }
  const who = await whoAmI(tok.jf);
  if (!who || !who.admin) { unauthorized(); return true; } // jeton Jellyfin révoqué ou plus admin : reconnecter
  if (req.method === 'GET') { mcpJson(res, 405, { error: 'Pas de flux SSE : envoie les messages en POST' }, { Allow: 'POST' }); return true; }
  if (req.method === 'DELETE') { res.writeHead(204); res.end(); return true; }
  if (req.method !== 'POST') { mcpJson(res, 405, { error: 'POST attendu' }); return true; }
  const raw = await mcpRawBody(req, 1024 * 1024);
  let msg;
  try { msg = JSON.parse(raw); } catch { mcpJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } }); return true; }
  const handle = async (m) => {
    if (!m || m.id === undefined || m.id === null) return null; // notification : pas de réponse
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'initialize':
        return reply({
          protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'lumio', title: 'Serveur Lumio', version: VERSION },
          instructions: 'Serveur Lumio de Norman (Jellyfin, Lumio Auto, IPTV, livres). Réponds en français. Les outils qui agissent (demande, redémarrage, mise à jour, Docker, terminal) sont validés par Norman dans la conversation avant de partir : dis en une phrase ce que tu vas faire avant de les appeler. Ne recopie jamais de clé ni d’identifiant.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: !t.write, destructiveHint: Boolean(t.write) } })) });
      case 'tools/call': {
        const t = MCP_TOOLS.find((x) => x.name === m.params?.name);
        if (!t) return fail(-32602, `Outil inconnu : ${m.params?.name}`);
        const args = (m.params && m.params.arguments) || {};
        try {
          if (t.write) console.log(`MCP : ${t.name} lancé par Claude (${who.name})`);
          return reply({ content: [{ type: 'text', text: mcpText(await t.run(tok.jf, args)) }] });
        } catch (e) {
          return reply({ isError: true, content: [{ type: 'text', text: errScrub(String(e.message || e), 500) }] });
        }
      }
      default:
        return fail(-32601, `Méthode non prise en charge : ${m.method}`);
    }
  };
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(handle))).filter(Boolean) : await handle(msg);
  if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202, { 'Access-Control-Allow-Origin': '*' }); res.end(); return true; }
  mcpJson(res, 200, out);
  return true;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const url = new URL(req.url, 'http://x');

  // Serveur MCP Lumio (connecteur claude.ai) et sa connexion OAuth
  if (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth') || url.pathname === '/.well-known/openid-configuration') {
    try {
      if (await mcpRoutes(req, res, url)) return;
    } catch (e) {
      console.log(`MCP : ${e.message}`);
      return send(res, e.status || 500, { error: e.message });
    }
  }

  if (url.pathname === '/health')
    return send(res, 200, {
      ok: true,
      version: VERSION,
      messages: messages.length,
      features: ['chat', 'requests', 'status', 'ideas', 'ratings', 'files', 'watchlist', 'books', ...(tmdbKey() ? ['tmdb'] : []), ...(arrOff() ? ['auto'] : [])],
      // Lumio Auto actif : il fait le travail de Radarr / Sonarr (l'appli ne demande plus leur config)
      radarr: arrOff() || Boolean(arrConfig('radarr')),
      sonarr: arrOff() || Boolean(arrConfig('sonarr')),
      // Adresse du serveur sur le réseau de la maison : les appareils à la maison lisent la Live TV en direct,
      // sans faire l'aller-retour par internet (qui partage l'envoi de la box avec les spectateurs à distance)
      lan: lanAddress(),
    });

  // État public pour le widget iOS : en ligne / hors ligne et compteurs seulement (aucun titre, aucune clé)
  // Public : en plus des services, des compteurs du partage et le nombre de lectures (jamais de titre ni de nom)
  if (url.pathname === '/status/public') {
    const x = await widgetExtrasCached();
    const seed = x.seed ? { count: x.seed.count, active: x.seed.active, up: x.seed.up, total: x.seed.total, today: x.seed.today } : undefined;
    return send(res, 200, { ...(await publicStatusBody()), seed, watchingCount: x.watching ? x.watching.length : undefined });
  }

  // Widget de l'admin : l'état public + le partage (seed) et qui regarde quoi. Protégé par la clé du widget.
  if (url.pathname === '/status/widget') {
    const k = String(url.searchParams.get('k') || '');
    const okKey = config.widgetKey && k.length === config.widgetKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(config.widgetKey));
    if (!okKey) return send(res, 401, { error: 'clé du widget invalide' });
    const x = await widgetExtrasCached();
    return send(res, 200, { ...(await publicStatusBody()), ...x, watchingCount: x.watching ? x.watching.length : undefined });
  }

  // Raccourci pour installer l'appli Android (téléphone)
  if (url.pathname === '/android' || url.pathname === '/android.apk') {
    res.writeHead(302, { Location: process.env.ANDROID_APK_URL || 'https://github.com/nono7444/lumio/releases/latest/download/lumio-android.apk' });
    return res.end();
  }

  // Page d'invitation : lien cliquable partout (WhatsApp, SMS…), qui ouvre Lumio et le configure
  if (url.pathname === '/invite') {
    const deep = `lumio://invite${url.search}`;
    const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const name = url.searchParams.get('name');
    const flare = process.env.FLARESTORE_URL || config.flarestoreUrl || '';
    const SOURCE = 'https://github.com/nono7444/lumio/releases/latest/download/altstore.json';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invitation Lumio</title><style>
body{margin:0;font-family:-apple-system,system-ui,sans-serif;background:#0B0D12;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:420px;padding:28px;text-align:center}h1{font-size:30px;margin:0 0 8px}p{color:#A1A1A6;line-height:1.5}
a.b{display:block;margin:12px 0;padding:15px;border-radius:14px;background:#fff;color:#000;text-decoration:none;font-weight:700}
a.s{background:#1C1C1E;color:#fff}ol{text-align:left;color:#A1A1A6;line-height:1.6;padding-left:20px}h2{font-size:18px;text-align:left;margin:26px 0 6px}b{color:#fff}.src{margin:8px 0;padding:10px;border-radius:10px;background:#1C1C1E;color:#fff;font-size:12px;word-break:break-all;text-align:left}ol a{color:#5AA2FF}</style></head><body><main>
<h1>Lumio</h1><p>${name ? `${esc(name)} t'invite sur son serveur.` : 'Tu es invité sur un serveur Lumio.'}</p>
<h2>📱 iPhone (avec FlareStore)</h2>
<ol><li>${flare ? `Installe <b>FlareStore</b> : <a href="${esc(flare)}">ouvrir le lien d'installation</a>.` : 'Installe <b>FlareStore</b> (demande le lien à la personne qui t\'invite).'}</li>
<li>Dans FlareStore, va dans <b>Sources</b>, touche <b>+</b> et colle cette adresse :<div class="src" id="src">${esc(SOURCE)}</div><a class="b s" href="#" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('src').textContent);this.textContent='Adresse copiée ✅';return false">Copier l'adresse de la source</a></li>
<li>Dans la source, installe <b>Lumio</b>. Les mises à jour arriveront ensuite toutes seules dans FlareStore.</li>
<li>Reviens sur cette page et touche « Ouvrir dans Lumio ».</li></ol>
<h2>🤖 Android</h2>
<ol><li>Touche « Installer sur Android », ouvre le fichier téléchargé et autorise l'installation si on te le demande.</li>
<li>Reviens sur cette page et touche « Ouvrir dans Lumio ».</li></ol>
<a class="b s" href="/android">Installer sur Android (APK)</a>
<h2>Ensuite</h2>
<p>« Ouvrir dans Lumio » règle les serveurs tout seul : il ne te reste qu'à entrer l'identifiant et le mot de passe qu'on t'a donnés.</p>
<a class="b" href="${esc(deep)}">Ouvrir dans Lumio</a>
</main></body></html>`);
  }

  // QR code de Lumio TV : ouvre l'appli Lumio du téléphone sur « Connecter la TV » avec le code
  if (url.pathname === '/tvlink') {
    const code = String(url.searchParams.get('code') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
    const deep = `lumio://connect-tv?code=${code}`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connecter la TV</title><style>body{margin:0;font-family:-apple-system,system-ui,sans-serif;background:#0B0D12;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:420px;padding:28px;text-align:center}h1{font-size:28px;margin:0 0 8px}p{color:#A1A1A6;line-height:1.5}.code{font-size:40px;font-weight:900;letter-spacing:6px;margin:18px 0}
a.b{display:block;margin:14px 0;padding:16px;border-radius:14px;background:#fff;color:#000;text-decoration:none;font-weight:700}</style></head><body><main>
<h1>📺 Connecter la TV</h1><p>Lumio va s'ouvrir pour connecter la TV à ton compte.</p><div class="code">${code.replace(/(.{3})/g, '$1 ').trim()}</div>
<a class="b" href="${deep}">Ouvrir dans Lumio</a>
<p>Si rien ne s'ouvre : dans Lumio → Profil → « Connecter une TV », tape le code ci-dessus.</p>
<script>setTimeout(function(){location.href=${JSON.stringify(deep)}},300)</script>
</main></body></html>`);
  }

  // Raccourci pour installer l'appli TV : taper « lumio.tondomaine/tv » dans Downloader → Lumio TV (32 bits, toutes les box).
  // L'ancienne appli TV (React Native) n'existe plus.
  if (url.pathname === '/tv' || url.pathname === '/tv.apk') {
    res.writeHead(302, { Location: process.env.TV_APK_URL || 'https://github.com/nono7444/lumio-tv/releases/latest/download/lumio-tv-armeabi-v7a.apk' });
    return res.end();
  }

  // Streaming AllDebrid relayé : /watch/s/<jeton>/video.mkv (jeton au hasard, 12 h), lecture par morceaux (Range)
  const streamM = url.pathname.match(/^\/watch\/s\/([a-f0-9]{36})(?:\/[^/]*)?$/);
  if (streamM && (req.method === 'GET' || req.method === 'HEAD')) {
    const st0 = streamTokens.get(streamM[1]);
    if (!st0 || Date.now() - st0.at > 12 * 3600e3) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Lien expiré : relance la lecture');
    }
    // Relais direct (https natif + connexions gardées ouvertes) et débit plafonné : le lecteur remplit sa mémoire tampon
    // à toute vitesse sinon, et le serveur (TLS + tunnel) chauffe pour rien. 40 Mb/s par défaut ≫ un film 1080p (5–15 Mb/s).
    if (st0.vod) return vodRelay(st0, req, res);
    return streamRelay(st0.url, req, res, url.pathname);
  }

  // Lumio TV (fork de NuvioTV, dépôt nono7444/lumio-tv) : /tvnuvio ou /nuviotv = 32 bits (toutes les box), …64 = 64 bits
  if (['/tvnuvio', '/tvnuvio.apk', '/tvnuvio64', '/nuviotv', '/nuviotv.apk', '/nuviotv64'].includes(url.pathname)) {
    const file = url.pathname.endsWith('64') ? 'lumio-tv-arm64-v8a.apk' : 'lumio-tv-armeabi-v7a.apk';
    res.writeHead(302, { Location: `https://github.com/nono7444/lumio-tv/releases/latest/download/${file}` });
    return res.end();
  }

  // Affiche TMDB d'un titre (Lumio TV) : redirection vers image.tmdb.org, sans jeton (ce n'est qu'une image publique).
  // /poster/movie/603 ou /poster/tv/1399 ; ?w=w342 par défaut. 404 si TMDB n'a pas d'affiche : l'appli garde alors celle de Jellyfin.
  // /poster/movie/603, /poster/tv/1399 ou /poster/find/movie?q=Titre&y=2026 ; ?kind=backdrop pour l'image de fond.
  const posterM = url.pathname.match(/^\/poster\/(movie|tv)\/(\d{1,9})$/) || url.pathname.match(/^\/poster\/find\/(movie|tv)$/);
  if (req.method === 'GET' && posterM) {
    const backdrop = url.searchParams.get('kind') === 'backdrop';
    const sizes = backdrop ? /^w(300|780|1280)$/ : /^w(92|154|185|342|500|780)$/;
    const w = sizes.test(url.searchParams.get('w') || '') ? url.searchParams.get('w') : backdrop ? 'w1280' : 'w342';
    let id = posterM[2] ? Number(posterM[2]) : null;
    if (!id) {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 200);
      const y = /^\d{4}$/.test(url.searchParams.get('y') || '') ? url.searchParams.get('y') : null;
      if (q) id = await tmdbFindId(posterM[1], q, y).catch(() => null);
    }
    const art = id ? await tmdbArt(posterM[1], id).catch(() => null) : null;
    const posterPath = art && (backdrop ? art.b : art.p);
    if (!posterPath) {
      res.writeHead(404, { 'Cache-Control': 'max-age=3600' });
      return res.end();
    }
    res.writeHead(302, { Location: `https://image.tmdb.org/t/p/${w}${posterPath}`, 'Cache-Control': 'public, max-age=604800' });
    return res.end();
  }

  // Boutons « Valider » / « Refuser » des notifications push (signés, sans jeton Jellyfin)
  const hook = url.pathname.match(/^\/hooks\/(approve|decline)$/);
  if (hook && req.method === 'POST') {
    const id = url.searchParams.get('id') || '';
    const sig = url.searchParams.get('sig') || '';
    const r = requests.find((x) => x.id === id);
    const want = r ? sign(id, hook[1]) : '';
    // Sécurité : comparaison à temps constant (on ne devine pas la signature caractère par caractère)
    if (!r || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return send(res, 403, { error: 'lien invalide' });
    try {
      const admin = { id: 'push', name: 'Admin (notification)', admin: true };
      if (hook[1] === 'approve') await approveRequest(admin, r, {});
      else if (r.status === RequestStatus.PENDING) {
        r.status = RequestStatus.DECLINED;
        r.modifiedBy = { id: admin.id, name: admin.name };
        r.modifiedAt = new Date().toISOString();
        saveRequests();
      }
      return send(res, 200, { ok: true, status: r.status });
    } catch (e) {
      return send(res, 400, { error: String((e && e.message) || e) });
    }
  }

  // Lumio TV : au premier lancement, la TV demande l'adresse publique de Jellyfin
  if (url.pathname === '/tv/setup') {
    return send(res, 200, {
      name: 'Lumio',
      jellyfinUrl: process.env.PUBLIC_JELLYFIN_URL || config.publicJellyfinUrl || null,
      // Adresse locale (réseau de la maison) : la TV lit les vidéos en direct, sans passer par le tunnel
      localJellyfinUrl: process.env.LOCAL_JELLYFIN_URL || null,
      // Adresse locale du serveur Lumio : à la maison, les rediffusions et fichiers se lisent sans le tunnel
      localLumioUrl: process.env.LOCAL_LUMIO_URL || null,
    });
  }

  // Book : lecture des livres par lien signé (sans jeton Jellyfin)
  if (url.pathname.startsWith('/api/books/f/') && (await bookFileRoutes(req, res, url.pathname, url.searchParams))) return;
  // Abonnement IPTV personnel sans VPN : liste triée par le serveur (lien signé)
  if (url.pathname.startsWith('/api/iptv/p/')) {
    try {
      if (await plistRoute(req, res, url.pathname)) return;
    } catch (e) {
      if (!res.headersSent) send(res, 502, { error: String(e?.message || e) });
      return;
    }
  }
  // Abonnement IPTV personnel d'un membre passé par le VPN du serveur (lien signé)
  if (url.pathname.startsWith('/api/iptv/v/')) {
    try {
      if (await vpnRoute(req, res, url.pathname)) return;
    } catch (e) {
      if (!res.headersSent) send(res, 502, { error: String(e?.message || e) });
      else res.end();
      return;
    }
  }
  // Live TV par le serveur : liste et flux IPTV par lien signé (les lecteurs n'envoient pas de jeton)
  if (url.pathname.startsWith('/api/iptv/r/')) {
    try {
      if (await iptvRelayRoutes(req, res, url.pathname)) return;
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof HttpError ? e.status : 502, { error: String(e?.message || e) });
      else res.end();
      return;
    }
  }

  if (url.pathname.startsWith('/trail/') && (await trailPublicRoutes(req, res, url))) return;
  if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'introuvable' });

  const user = await whoAmI(req.headers['x-jellyfin-token']);
  if (!user) return send(res, 401, { error: 'jeton Jellyfin invalide' });

  // Adresse publique de Jellyfin vue depuis l'appli (pour configurer les TV) : on garde la dernière adresse https
  const seenJf = String(req.headers['x-jellyfin-url'] || '').trim().replace(/\/+$/, '');
  if (/^https:\/\//i.test(seenJf) && !/^https:\/\/(localhost|127\.|192\.168\.|10\.)/i.test(seenJf) && config.publicJellyfinUrl !== seenJf) {
    config.publicJellyfinUrl = seenJf;
    saveConfig();
  }

  // Adresse publique du serveur (pour les boutons des notifications), vue depuis l'appli
  if (!process.env.PUBLIC_URL) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || (String(host || '').includes('localhost') ? 'http' : 'https');
    if (host && !/^(localhost|127\.|192\.168\.|10\.)/.test(String(host))) {
      const found = `${String(proto).split(',')[0]}://${String(host).split(',')[0]}`;
      if (config.publicUrl !== found) {
        config.publicUrl = found;
        saveConfig();
      }
    }
  }

  try {
    const p = url.pathname;
    const q = url.searchParams;
    // Book (livres, BD, mangas, audio)
    if (await bookRoutes(req, res, p, q, user)) return;
    if (p.startsWith('/api/books') && (await bookRoutesMore(req, res, p, q, user))) return;
    if (await audioRoutes(req, res, p, q, user)) return;
    if (await twitchRoutes(req, res, p, q, user)) return;
    if (p.startsWith('/api/iptv/') && (await iptvAdminRoutes(req, res, p, user))) return;
    if (await profileRoutes(req, res, p, q, user)) return;
    if (await trailRoutes(req, res, p, q, user)) return;
    if (await autoRoutes(req, res, p, q, user)) return;

    // ——— Moi : droits et quotas ———
    if (req.method === 'GET' && p === '/api/me') {
      return send(res, 200, { id: user.id, name: user.name, admin: user.admin, permissions: permissionsOf(user), quota: quotaOf(user) });
    }

    // ——— Chat ———
    if (req.method === 'GET' && p === '/api/messages') {
      const after = q.get('after');
      const limit = Math.min(200, Number(q.get('limit')) || 100);
      const all = chatMessages();
      let list = all;
      if (after) {
        const idx = all.findIndex((m) => m.id === after);
        list = idx >= 0 ? all.slice(idx + 1) : all;
      }
      const { token, ...me } = user;
      return send(res, 200, { me, messages: list.slice(-limit) });
    }
    if (req.method === 'GET' && p === '/api/latest') {
      const all = chatMessages();
      const last = all[all.length - 1];
      return send(res, 200, { id: last ? last.id : null, at: last ? last.createdAt : null, from: last ? last.userId : null });
    }
    if (req.method === 'POST' && p === '/api/messages') {
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, MAX_TEXT);
      const media = cleanMedia(body.media);
      if (!text && !media) return send(res, 400, { error: 'message vide' });
      return send(res, 201, postMessage(user, text, media));
    }
    const delMsg = p.match(/^\/api\/messages\/([\w-]+)$/);
    if (req.method === 'DELETE' && delMsg) {
      const idx = messages.findIndex((m) => m.id === delMsg[1]);
      if (idx < 0) return send(res, 404, { error: 'introuvable' });
      if (messages[idx].userId !== user.id && !user.admin) return send(res, 403, { error: 'interdit' });
      messages.splice(idx, 1);
      saveMessages();
      return send(res, 204);
    }

    // ——— Notes de la famille (étoiles + avis) ———
    if (req.method === 'GET' && p === '/api/ratings') {
      const key = `${q.get('type') === 'tv' ? 'tv' : 'movie'}:${Number(q.get('tmdbId'))}`;
      const entry = ratings[key];
      const votes = entry ? Object.entries(entry.votes) : [];
      const list = votes
        .map(([id, v]) => ({ name: v.name, stars: v.stars, comment: v.comment || undefined, at: v.at, mine: id === user.id }))
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
      const avg = list.length ? Math.round((list.reduce((n, v) => n + v.stars, 0) / list.length) * 10) / 10 : null;
      const mine = entry && entry.votes[user.id] ? { stars: entry.votes[user.id].stars, comment: entry.votes[user.id].comment || '' } : null;
      return send(res, 200, { avg, count: list.length, mine, list });
    }
    if (req.method === 'POST' && p === '/api/ratings') {
      const b = await readBody(req);
      const type = b.type === 'tv' ? 'tv' : 'movie';
      const tmdbId = Number(b.tmdbId);
      if (!tmdbId) throw new HttpError(400, 'tmdbId manquant');
      const key = `${type}:${tmdbId}`;
      const stars = Math.max(0, Math.min(10, Math.round(Number(b.stars) || 0)));
      const entry = ratings[key] || { type, tmdbId, title: '', poster: undefined, votes: {} };
      if (b.title) entry.title = String(b.title).slice(0, 200);
      if (typeof b.imdb === 'string' && /^tt\d+$/.test(b.imdb)) entry.imdb = b.imdb;
      if (typeof b.poster === 'string' && b.poster.startsWith('https://')) entry.poster = b.poster;
      if (!stars) delete entry.votes[user.id];
      else entry.votes[user.id] = { name: user.name, stars, comment: String(b.comment || '').trim().slice(0, 600) || undefined, at: new Date().toISOString() };
      if (Object.keys(entry.votes).length) ratings[key] = entry;
      else delete ratings[key];
      saveRatings();
      return send(res, 200, { ok: true });
    }
    // Résumé de toutes les notes (moyenne + nombre), pour les pastilles sur les affiches
    if (req.method === 'GET' && p === '/api/ratings/summary') {
      const items = {};
      for (const [key, e] of Object.entries(ratings)) {
        const v = Object.values(e.votes);
        if (!v.length) continue;
        items[key] = { avg: Math.round((v.reduce((n, x) => n + x.stars, 0) / v.length) * 10) / 10, count: v.length };
        // Lumio TV : mêmes notes, retrouvées par l'identifiant IMDb des affiches
        if (e.imdb) items[`imdb:${e.imdb}`] = items[key];
      }
      fillRatingImdb();
      return send(res, 200, { items });
    }
    // Coups de cœur : titres les mieux notés par la famille
    if (req.method === 'GET' && p === '/api/ratings/top') {
      const out = Object.values(ratings)
        .map((e) => {
          const v = Object.values(e.votes);
          return { type: e.type, tmdbId: e.tmdbId, title: e.title, poster: e.poster, count: v.length, avg: v.reduce((n, x) => n + x.stars, 0) / (v.length || 1) };
        })
        .filter((x) => x.count)
        .sort((a, b) => b.avg - a.avg || b.count - a.count)
        .slice(0, 30);
      return send(res, 200, { items: out });
    }

    // ——— Mode développeur : idées de fonctionnalités et bugs proposés par la famille ———
    if (req.method === 'GET' && p === '/api/ideas') {
      return send(res, 200, { ideas: ideas.map((i) => publicIdea(i, user)) });
    }
    if (req.method === 'POST' && p === '/api/ideas') {
      const b = await readBody(req);
      const title = String(b.title || '').trim().slice(0, 120);
      if (!title) return send(res, 400, { error: 'titre manquant' });
      const idea = {
        id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        kind: b.kind === 'bug' ? 'bug' : 'feature',
        title,
        details: String(b.details || '').trim().slice(0, 4000),
        status: 'new',
        createdBy: { id: user.id, name: user.name },
        createdAt: new Date().toISOString(),
        votes: [user.id],
      };
      // Signalement d'un problème sur un film / une série
      if (b.media && b.media.tmdbId) {
        idea.media = {
          type: b.media.type === 'tv' ? 'tv' : 'movie',
          tmdbId: Number(b.media.tmdbId),
          title: String(b.media.title || '').slice(0, 200),
          poster: typeof b.media.poster === 'string' && b.media.poster.startsWith('https://') ? b.media.poster : undefined,
        };
      }
      if (b.category) idea.category = String(b.category).slice(0, 40);
      ideas.unshift(idea);
      saveIdeas();
      if (!user.admin)
        notify({
          title: `${idea.media ? 'Problème signalé' : idea.kind === 'bug' ? 'Bug signalé' : 'Nouvelle idée'} · ${user.name}`,
          message: `${idea.title}${idea.details ? `\n${idea.details.slice(0, 200)}` : ''}`,
          tags: [idea.kind === 'bug' ? 'bug' : 'bulb'],
          click: 'lumio://ideas',
        });
      return send(res, 201, publicIdea(idea, user));
    }
    const ideaVote = p.match(/^\/api\/ideas\/([\w-]+)\/vote$/);
    if (req.method === 'POST' && ideaVote) {
      const idea = ideas.find((i) => i.id === ideaVote[1]);
      if (!idea) return send(res, 404, { error: 'introuvable' });
      idea.votes = idea.votes.includes(user.id) ? idea.votes.filter((v) => v !== user.id) : [...idea.votes, user.id];
      saveIdeas();
      return send(res, 200, publicIdea(idea, user));
    }
    const ideaOne = p.match(/^\/api\/ideas\/([\w-]+)$/);
    if (req.method === 'PUT' && ideaOne) {
      requireAdmin(user);
      const idea = ideas.find((i) => i.id === ideaOne[1]);
      if (!idea) return send(res, 404, { error: 'introuvable' });
      const b = await readBody(req);
      if (['new', 'planned', 'sent', 'done', 'rejected'].includes(b.status)) idea.status = b.status;
      if (typeof b.note === 'string') idea.note = b.note.trim().slice(0, 1000);
      idea.updatedAt = new Date().toISOString();
      saveIdeas();
      return send(res, 200, publicIdea(idea, user));
    }
    if (req.method === 'DELETE' && ideaOne) {
      const idx = ideas.findIndex((i) => i.id === ideaOne[1]);
      if (idx < 0) return send(res, 404, { error: 'introuvable' });
      if (ideas[idx].createdBy.id !== user.id && !user.admin) return send(res, 403, { error: 'interdit' });
      ideas.splice(idx, 1);
      saveIdeas();
      return send(res, 204);
    }

    // ——— Statut d'un média (fiche) ———
    if (req.method === 'GET' && p === '/api/media') {
      const type = q.get('type') === 'tv' ? 'tv' : 'movie';
      const ids = await resolveIds(type, { tmdbId: q.get('tmdbId'), tvdbId: q.get('tvdbId'), imdbId: q.get('imdbId') });
      const tmdbId = ids.tmdbId;
      let seasons = (q.get('seasons') || '').split(',').map(Number).filter((n) => n > 0);
      if (!seasons.length && ids.seasons) seasons = ids.seasons;
      let lib = await loadLibrary().catch(() => ({ movies: new Map(), seriesByTvdb: new Map(), seriesByTmdb: new Map() }));
      // Demande en cours de téléchargement : file d'attente rafraîchie toutes les 4 s pour un pourcentage en direct,
      // et bibliothèque relue (toutes les 15 s au plus) dès que le téléchargement a quitté la file, pour passer à « Disponible »
      const live = requests.find((r) => r.type === type && r.tmdbId === tmdbId && r.status === RequestStatus.APPROVED);
      if (live && lib.queue) {
        // Radarr / Sonarr ne relisent le client de téléchargement qu'une fois par minute : on les relance (toutes les 10 s au plus)
        refreshDownloads([type === 'movie' ? 'radarr' : 'sonarr']);
        if (Date.now() - (lib.queueAt || 0) > 2500) {
          lib.queue = await queueIndex().catch(() => lib.queue);
          lib.queueAt = Date.now();
        }
        if (['searching', 'partial'].includes(downloadOf(live, lib).state) && Date.now() - libraryAt > 15_000) lib = await loadLibrary(true).catch(() => lib);
      }
      // Lumio Auto : pas de file Radarr / Sonarr. Pendant un téléchargement, et juste après (le temps que Jellyfin
      // range le fichier), la bibliothèque est relue toutes les 10 s pour passer à « Disponible » au plus vite
      const recent = requests.find((r) => r.type === type && r.tmdbId === tmdbId && r.status === RequestStatus.COMPLETED && r.completedAt && Date.now() - Date.parse(r.completedAt) < 20 * 60_000);
      if ((live && !lib.queue) || recent) {
        if (Date.now() - libraryAt > 10_000) lib = await loadLibrary(true).catch(() => lib);
      }
      refreshCompleted(lib);
      const st = mediaStatus(lib, type, tmdbId, ids.tvdbId || q.get('tvdbId'), seasons);
      const reqs = requests
        .filter((r) => r.type === type && r.tmdbId === tmdbId && r.status !== RequestStatus.COMPLETED)
        .map((r) => publicRequest(r, lib));
      // Téléchargé mais pas encore vu par Jellyfin : on reste « en cours · 100 % » (les applis continuent de surveiller)
      // Série : on regarde seulement les saisons demandées (une série avec d'autres saisons absentes reste « partielle »)
      const recentDone =
        recent &&
        (st.status === MediaStatus.AVAILABLE ||
          (type === 'tv' &&
            (recent.seasons || []).length > 0 &&
            (recent.seasons || []).every((n) => (st.seasons || []).some((x) => x.seasonNumber === n && x.status === MediaStatus.AVAILABLE))));
      if (recent && !recentDone && !reqs.length)
        reqs.push({ ...publicRequest(recent, lib), status: RequestStatus.APPROVED, download: { state: 'importing', via: 'auto', progress: 100, title: 'Ajout dans la bibliothèque…' } });
      return send(res, 200, { ...st, tmdbId, tvdbId: ids.tvdbId, requests: reqs });
    }

    // ——— Statuts pour les badges des affiches ———
    if (req.method === 'GET' && p === '/api/library') {
      const lib = await loadLibrary().catch(() => ({ movies: new Map(), seriesByTvdb: new Map(), seriesByTmdb: new Map() }));
      const movies = {};
      const series = {};
      for (const [id, m] of lib.movies) movies[id] = m.hasFile ? MediaStatus.AVAILABLE : m.monitored ? MediaStatus.PROCESSING : MediaStatus.UNKNOWN;
      for (const [id] of lib.seriesByTmdb) series[id] = mediaStatus(lib, 'tv', id, null, null).status;
      if (lib.jf) {
        for (const id of lib.jf.movies) movies[id] = MediaStatus.AVAILABLE;
        for (const [id] of lib.jf.series) if (!series[id] || series[id] === MediaStatus.UNKNOWN) series[id] = mediaStatus(lib, 'tv', id, null, null).status;
      }
      for (const r of requests.filter(activeReq)) {
        const target = r.type === 'movie' ? movies : series;
        if (!target[r.tmdbId] || target[r.tmdbId] === MediaStatus.UNKNOWN)
          target[r.tmdbId] = r.status === RequestStatus.PENDING ? MediaStatus.PENDING : MediaStatus.PROCESSING;
      }
      return send(res, 200, { movies, series });
    }

    // ——— Demandes ———
    if (req.method === 'GET' && p === '/api/requests') {
      const filter = q.get('filter') || 'all';
      const take = Math.min(100, Number(q.get('take')) || 30);
      const skip = Number(q.get('skip')) || 0;
      const lib = await loadLibrary().catch(() => null);
      if (lib) refreshCompleted(lib);
      const seeAll = user.admin || settings().usersSeeAllRequests;
      let list = requests.filter((r) => (seeAll && q.get('mine') !== '1') || r.requestedBy.id === user.id);
      const by = {
        all: () => true,
        pending: (r) => r.status === RequestStatus.PENDING,
        approved: (r) => r.status === RequestStatus.APPROVED || r.status === RequestStatus.COMPLETED,
        processing: (r) => r.status === RequestStatus.APPROVED,
        available: (r) => r.status === RequestStatus.COMPLETED,
        declined: (r) => r.status === RequestStatus.DECLINED,
        failed: (r) => r.status === RequestStatus.FAILED,
      }[filter] || (() => true);
      list = list.filter(by);
      if (q.get('sort') === 'modified') list = [...list].sort((a, b) => Date.parse(b.modifiedAt || b.createdAt) - Date.parse(a.modifiedAt || a.createdAt));
      const counts = {
        pending: requests.filter((r) => r.status === RequestStatus.PENDING && (seeAll || r.requestedBy.id === user.id)).length,
      };
      return send(res, 200, { total: list.length, counts, results: list.slice(skip, skip + take).map((r) => publicRequest(r, lib)) });
    }

    if (req.method === 'POST' && p === '/api/requests') {
      const r = await createRequest(user, await readBody(req));
      return send(res, 201, publicRequest(r, await loadLibrary().catch(() => null)));
    }

    const one = p.match(/^\/api\/requests\/([\w-]+)(?:\/(approve|decline|retry|search))?$/);
    if (one) {
      const r = requests.find((x) => x.id === one[1]);
      if (!r) return send(res, 404, { error: 'demande introuvable' });
      const action = one[2];
      // « Relancer » : nouvelle recherche Radarr / Sonarr, puis on regarde si une version part en téléchargement
      if (req.method === 'POST' && action === 'search') {
        if (!user.admin && r.requestedBy.id !== user.id) return send(res, 403, { error: 'Ce n’est pas ta demande.' });
        if (r.status !== RequestStatus.APPROVED) return send(res, 409, { error: 'Cette demande n’est pas en cours.' });
        if (r.lastSearchAt && Date.now() - r.lastSearchAt < 45_000) return send(res, 429, { error: 'Recherche déjà lancée il y a moins d’une minute, patiente un peu.' });
        r.lastSearchAt = Date.now();
        return send(res, 200, await recheckRequest(r));
      }
      if (req.method === 'POST' && (action === 'approve' || action === 'retry')) {
        requireAdmin(user);
        return send(res, 200, publicRequest(await approveRequest(user, r, await readBody(req)), await loadLibrary().catch(() => null)));
      }
      if (req.method === 'POST' && action === 'decline') {
        requireAdmin(user);
        const b = await readBody(req);
        if (r.status !== RequestStatus.PENDING) return send(res, 409, { error: 'Cette demande n’est pas en attente.' });
        r.status = RequestStatus.DECLINED;
        r.reason = b.reason ? String(b.reason).slice(0, 300) : undefined;
        r.modifiedBy = { id: user.id, name: user.name };
        r.modifiedAt = new Date().toISOString();
        saveRequests();
        return send(res, 200, publicRequest(r, null));
      }
      if (req.method === 'DELETE' && !action) {
        // Comme Seerr : le demandeur peut annuler tant que c'est en attente ; l'admin peut tout supprimer
        if (!user.admin && !(r.requestedBy.id === user.id && r.status === RequestStatus.PENDING))
          return send(res, 403, { error: 'Seule une demande en attente peut être annulée.' });
        // Admin : ?arr=keep (arrêter + retirer de Radarr / Sonarr, garder les fichiers) ou ?arr=files (tout supprimer)
        const mode = q.get('arr');
        let arrMsg = null;
        if (user.admin && (mode === 'keep' || mode === 'files') && r.via === 'auto') arrMsg = await autoForgetRequest(r, mode === 'files');
        else if (user.admin && (mode === 'keep' || mode === 'files')) arrMsg = await removeFromArr(r, mode === 'files');
        requests = requests.filter((x) => x.id !== r.id);
        saveRequests();
        library = null;
        diskCache = null;
        return send(res, 200, { ok: true, message: arrMsg ? `Demande supprimée. ${arrMsg}` : 'Demande supprimée.' });
      }
    }

    // ——— Dossiers et profils (fenêtre de demande) ———
    if (req.method === 'GET' && p === '/api/arr/folders') return send(res, 200, await folders(kindOf(q.get('type'))));
    if (req.method === 'GET' && p === '/api/arr/options') {
      const kind = kindOf(q.get('type'));
      const [f, pr] = await Promise.all([folders(kind), user.admin ? profiles(kind) : null]);
      return send(res, 200, { ...f, profiles: pr ? pr.profiles : [], defaultProfile: pr ? pr.default : null, lockedProfile: pr ? pr.locked : null });
    }

    // ——— Déplacer un film / une série vers un autre dossier (admin) : Radarr / Sonarr déplacent les fichiers ———
    if (p === '/api/arr/move') {
      requireAdmin(user);
      const type = q.get('type') === 'tv' ? 'tv' : 'movie';
      const kind = kindOf(type);
      const tmdbId = Number(q.get('tmdbId'));
      if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
      const list = await arr(kind, type === 'movie' ? `/movie?tmdbId=${tmdbId}` : '/series');
      const found = (Array.isArray(list) ? list : []).find((x) => Number(x.tmdbId) === tmdbId);
      if (!found) throw new HttpError(404, `${label(kind)} ne connaît pas ce titre`);
      const current = String(found.rootFolderPath || (found.path ? found.path.replace(/\/[^/]+\/?$/, '') : '')).replace(/\/+$/, '');
      if (req.method === 'GET') {
        const f = await folders(kind);
        return send(res, 200, { current, path: found.path || null, folders: f.folders });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const target = String(b.rootFolderPath || '').trim();
        const f = await folders(kind);
        if (!f.folders.some((x) => x.path.replace(/\/+$/, '') === target.replace(/\/+$/, ''))) throw new HttpError(400, 'Dossier inconnu');
        if (target.replace(/\/+$/, '') === current) return send(res, 200, { moved: false, message: 'Déjà dans ce dossier' });
        await arr(kind, type === 'movie' ? '/movie/editor' : '/series/editor', {
          method: 'PUT',
          body: JSON.stringify({ [type === 'movie' ? 'movieIds' : 'seriesIds']: [found.id], rootFolderPath: target, moveFiles: true }),
        });
        console.log(`${user.name} déplace « ${found.title} » vers ${target}`);
        return send(res, 200, { moved: true, message: `${label(kind)} déplace les fichiers vers ${target}` });
      }
    }

    // ——— Message épinglé sur l'accueil (écrit par l'admin) ———
    if (p === '/api/announcement') {
      if (req.method === 'GET') return send(res, 200, { announcement: config.announcement || null });
      requireAdmin(user);
      if (req.method === 'DELETE') {
        config.announcement = null;
        saveConfig();
        return send(res, 200, { announcement: null });
      }
      if (req.method === 'PUT') {
        const b = await readBody(req);
        const text = String(b.text || '').trim().slice(0, 2000);
        if (!text) return send(res, 400, { error: 'Message vide' });
        config.announcement = {
          id: crypto.randomBytes(6).toString('hex'),
          title: String(b.title || '').trim().slice(0, 120) || 'Message de la maison',
          text,
          kind: ['update', 'info', 'warning'].includes(b.kind) ? b.kind : 'info',
          by: user.name,
          at: new Date().toISOString(),
        };
        saveConfig();
        if (b.notify !== false) notifyFamily({ title: `📌 ${config.announcement.title}`, message: text.slice(0, 300), tags: ['pushpin'], click: 'lumio://' });
        return send(res, 200, { announcement: config.announcement });
      }
    }

    // ——— Pastille sur l'icône de l'appli : messages non lus, et pour l'admin demandes à valider + signalements ———
    if (req.method === 'GET' && p === '/api/badge') {
      const after = String(q.get('after') || '');
      const unread = chatMessages().filter((m) => m.userId !== user.id && (!after || m.createdAt > after));
      const pending = user.admin ? requests.filter((r) => r.status === RequestStatus.PENDING).length : 0;
      const problems = user.admin ? ideas.filter((i) => i.kind === 'bug' && i.status === 'new').length : 0;
      const last = unread[unread.length - 1];
      return send(res, 200, {
        unread: unread.length,
        pending,
        problems,
        total: unread.length + pending + problems,
        last: last ? { id: last.id, from: last.userName, text: String(last.text || '').slice(0, 200), at: last.createdAt } : null,
      });
    }

    // ——— Abonnement aux notifications de la famille (ntfy) ———
    if (req.method === 'GET' && p === '/api/notify/family') {
      return send(res, 200, { server: NTFY_SERVER, topic: config.familyTopic, enabled: config.ntfyEnabled !== false, adminTopic: user.admin ? ntfyTopic() : undefined });
    }

    // ——— Collections propres (sagas TMDB des films présents dans Jellyfin) ———
    // ——— TMDB via le serveur (Lumio TV) : la clé reste ici ———
    if (req.method === 'GET' && p === '/api/tmdb/search') {
      const type = q.get('type') === 'tv' ? 'tv' : 'movie';
      const query = String(q.get('q') || '').trim().slice(0, 200);
      if (!query) return send(res, 200, { results: [] });
      // Fautes d'orthographe tolérées (« intersteler » → Interstellar)
      const found = await smartTmdbSearch(type, query, q.get('page') || '1');
      const lib = await loadLibrary().catch(() => null);
      const results = found.map((r) => {
        const st = lib ? mediaStatus(lib, type, r.id, null, null).status : MediaStatus.UNKNOWN;
        return { ...r, lumioStatus: st };
      });
      return send(res, 200, { results });
    }
    const tmdbProxy = p.match(/^\/api\/tmdb\/proxy\/((?:movie|tv|find|search|genre|collection|person|discover|trending|configuration|company|network|keyword|list)\/[\w\/.-]*)$/);
    if (req.method === 'GET' && tmdbProxy) {
      const params = {};
      for (const [k, v] of q.entries()) if (k !== 'api_key') params[k] = v;
      const data = await tmdbGet(`/${tmdbProxy[1]}`, params);
      if (data == null) return send(res, 404, { status_message: 'introuvable' });
      return send(res, 200, data);
    }

    // ——— Stockage (admin) : disques, gros titres, titres jamais / plus regardés ———
    if (req.method === 'GET' && p === '/api/admin/storage') {
      requireAdmin(user);
      return send(res, 200, await storageReport(user.token));
    }
    const delDisk = p.match(/^\/api\/admin\/storage\/disk\/([\w-]+)$/);
    if (req.method === 'DELETE' && delDisk) {
      requireAdmin(user);
      const it = diskTitles().find((x) => x.id === delDisk[1]);
      if (!it) throw new HttpError(404, 'Introuvable (liste trop ancienne, recharge)');
      const full = Buffer.from(it.id, 'base64url').toString();
      const roots = [...autoFolderChoices('radarr'), ...autoFolderChoices('sonarr')].map((f) => path.resolve(f.path));
      if (!roots.some((r0) => path.resolve(full).startsWith(r0 + path.sep)) || roots.includes(path.resolve(full))) throw new HttpError(400, 'Dossier refusé');
      await fs.promises.rm(full, { recursive: true, force: true });
      if (it.tmdbId) {
        const key = autoItemKey(it.type, it.tmdbId);
        delete auto.have[key];
        delete auto.haveCodec[key];
        auto.items = auto.items.filter((x) => !(x.type === it.type && x.tmdbId === it.tmdbId));
        autoSave();
        for (const r of requests)
          if (r.type === it.type && r.tmdbId === it.tmdbId && (r.status === RequestStatus.APPROVED || r.status === RequestStatus.COMPLETED)) {
            r.status = RequestStatus.COMPLETED;
            r.deletedAt = new Date().toISOString();
          }
        saveRequests();
      }
      diskTitlesCache = null;
      fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(user.token) }).catch(() => {});
      library = null;
      diskCache = null;
      console.log(`Stockage : « ${it.title} » supprimé par ${user.name} (${(it.size / 1e9).toFixed(1)} Go)`);
      return send(res, 200, { ok: true, message: `« ${it.title} » supprimé.` });
    }
    const delM = p.match(/^\/api\/admin\/storage\/(radarr|sonarr)\/(\d+)$/);
    if (req.method === 'DELETE' && delM) {
      requireAdmin(user);
      const [, kind, id] = delM;
      const item = await arr(kind, `/${kind === 'radarr' ? 'movie' : 'series'}/${id}`).catch(() => null);
      if (!item) throw new HttpError(404, 'Introuvable');
      await arr(kind, `/${kind === 'radarr' ? 'movie' : 'series'}/${id}?deleteFiles=true&${kind === 'radarr' ? 'addImportExclusion' : 'addImportListExclusion'}=false`, { method: 'DELETE' });
      // Demandes du titre closes, Jellyfin rescanné pour qu'il disparaisse tout de suite
      for (const r of requests)
        if (r.type === (kind === 'radarr' ? 'movie' : 'tv') && r.tmdbId === item.tmdbId && (r.status === RequestStatus.APPROVED || r.status === RequestStatus.COMPLETED)) {
          r.status = RequestStatus.COMPLETED;
          r.deletedAt = new Date().toISOString();
        }
      saveRequests();
      fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(user.token) }).catch(() => {});
      library = null;
      diskCache = null;
      console.log(`Stockage : « ${item.title} » supprimé par ${user.name} (${((item.sizeOnDisk || (item.statistics || {}).sizeOnDisk || 0) / 1e9).toFixed(1)} Go)`);
      return send(res, 200, { ok: true, message: `« ${item.title} » supprimé.` });
    }

    // ——— Numérotation des séries en parties (admin) : aperçu puis réparation ———
    if (p === '/api/admin/numbering' && (req.method === 'GET' || req.method === 'POST')) {
      requireAdmin(user);
      const sr = await seriesByTvdbOrTmdb(Number(q.get('tvdbId')) || null, Number(q.get('tmdbId')) || null);
      if (!sr) return send(res, 200, { plan: null });
      const plan = await numberingPlan(sr);
      const pub = plan && { title: plan.title, parts: plan.parts, moves: plan.moves.map(({ from, to, duplicate }) => ({ from, to, duplicate })) };
      if (req.method === 'GET') return send(res, 200, { plan: pub });
      if (!plan || !plan.moves.length) return send(res, 200, { plan: pub, moved: 0, removed: 0, message: 'Rien à réparer.' });
      const r = await applyNumbering(plan);
      return send(res, 200, { plan: pub, ...r, message: `${r.moved} épisode${r.moved > 1 ? 's' : ''} remis à leur place${r.removed ? `, ${r.removed} doublon${r.removed > 1 ? 's' : ''} supprimé${r.removed > 1 ? 's' : ''}` : ''}. Sonarr les renomme, puis Jellyfin les retrouve au prochain scan.` });
    }

    // ——— En attente dans Radarr / Sonarr (onglet Demandes) ———
    if (req.method === 'GET' && p === '/api/arr/wanted') {
      if (autoOn()) return send(res, 200, { items: [] });
      return send(res, 200, { items: await arrWanted() });
    }

    // ——— Changer le numéro d'une saison (admin) ———
    if (req.method === 'POST' && p === '/api/admin/series/renumber') {
      requireAdmin(user);
      return send(res, 200, await renumberSeason(user.token, await readBody(req)));
    }

    // ——— Saisons d'une série selon Sonarr / TheTVDB (fiches : liste des saisons et demandes) ———
    if (req.method === 'GET' && p === '/api/tv/seasons') {
      return send(res, 200, { seasons: await arrSeasons(Number(q.get('tvdbId'))) });
    }

    // ——— Récompenses de la famille ———
    if (req.method === 'GET' && p === '/api/rewards') {
      const token = user.admin ? user.token : jfAdminToken || process.env.JELLYFIN_API_KEY;
      if (!token) throw new HttpError(503, 'Un admin doit d’abord ouvrir Lumio une fois');
      const b = await rewardsBoard(token);
      return send(res, 200, { ...b, me: user.id });
    }

    // ——— Widget iOS de l'admin : clé à part (lecture seule, propre au widget), gardée dans l'App Group du téléphone ———
    if (req.method === 'GET' && p === '/api/widget/key') {
      if (!user.admin) throw new HttpError(403, 'Réservé à l’admin');
      if (!config.widgetKey) {
        config.widgetKey = crypto.randomBytes(24).toString('hex');
        writeJson(CONFIG_FILE, config);
      }
      return send(res, 200, { key: config.widgetKey });
    }

    // ——— Plateformes (Netflix, Disney+…) : logos, puis titres de la bibliothèque et dernières sorties ———
    if (req.method === 'GET' && p === '/api/platforms') {
      const list = await Promise.all(
        PLATFORMS.map(async (pf) => {
          const i = await platformInfo(pf).catch(() => ({}));
          return { id: pf.id, name: pf.name, logo: i.logo || null, icon: i.icon || null, color: pf.color };
        })
      );
      return send(res, 200, { platforms: list });
    }
    const pfMatch = p.match(/^\/api\/platforms\/([a-z]+)$/);
    if (req.method === 'GET' && pfMatch) {
      const pf = PLATFORMS.find((x) => x.id === pfMatch[1]);
      if (!pf) throw new HttpError(404, 'Plateforme inconnue');
      if (!tmdbKey()) throw new HttpError(503, 'Clé TMDB manquante sur le serveur');
      return send(res, 200, await platformPage(pf, user.token, q.get('sort') === 'asc' ? 'asc' : 'desc'));
    }

    // ——— Propositions (onglet des Réglages) : dernières sorties Netflix, Disney+… pas encore sur le serveur ———
    if (p === '/api/proposals' && req.method === 'GET') {
      if (!tmdbKey()) throw new HttpError(503, 'Clé TMDB manquante sur le serveur');
      return send(res, 200, await proposalsFor(user));
    }
    if (p === '/api/proposals/seen' && req.method === 'POST') {
      proposalsState[user.id] = { ...(proposalsState[user.id] || {}), seenAt: new Date().toISOString() };
      saveProposals();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/proposals/dismiss' && req.method === 'POST') {
      const b = await readBody(req);
      const type = b.type === 'tv' ? 'tv' : 'movie';
      const tmdbId = Number(b.tmdbId);
      if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
      const me = (proposalsState[user.id] = proposalsState[user.id] || {});
      me.dismissed = me.dismissed || {};
      if (b.undo === true) delete me.dismissed[`${type}:${tmdbId}`];
      else me.dismissed[`${type}:${tmdbId}`] = new Date().toISOString();
      // On ne garde que les 2000 derniers écartés
      const keys = Object.keys(me.dismissed);
      if (keys.length > 2000) for (const k of keys.sort((a, c) => me.dismissed[a].localeCompare(me.dismissed[c])).slice(0, keys.length - 2000)) delete me.dismissed[k];
      saveProposals();
      return send(res, 200, { ok: true });
    }

    // ——— Watch Party Lumio ———
    if (p.startsWith('/api/party/') && (await partyRoutes(req, res, p, user))) return;

    // ——— Regarder sur la TV : le téléphone dépose une lecture, Lumio TV (même compte) la récupère toutes les 4 s ———
    if (p === '/api/cast') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        const itemId = typeof b.itemId === 'string' && /^[a-f0-9-]{8,64}$/i.test(b.itemId) ? b.itemId : '';
        if (!itemId) throw new HttpError(400, 'Titre Jellyfin manquant');
        const clean = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
        castQueue.set(user.id, {
          id: crypto.randomUUID(),
          itemId,
          seriesId: typeof b.seriesId === 'string' && /^[a-f0-9-]{8,64}$/i.test(b.seriesId) ? b.seriesId : undefined,
          type: b.type === 'episode' ? 'episode' : 'movie',
          title: clean(b.title, 200) || '',
          season: Number(b.season) || undefined,
          episode: Number(b.episode) || undefined,
          positionSec: Math.max(0, Number(b.positionSec) || 0),
          fromStart: b.fromStart === true,
          at: Date.now(),
        });
        const seen = castSeen.get(user.id) || 0;
        // tv : une Lumio TV de ce compte est ouverte (elle a demandé il y a moins de 20 s)
        return send(res, 200, { ok: true, tv: Date.now() - seen < 20_000 });
      }
      // Lumio TV : récupère la lecture en attente (gardée 2 min), puis l'oublie
      castSeen.set(user.id, Date.now());
      const c = castQueue.get(user.id);
      if (!c || Date.now() - c.at > 120_000) {
        if (c) castQueue.delete(user.id);
        return send(res, 200, { cast: null });
      }
      castQueue.delete(user.id);
      return send(res, 200, { cast: c });
    }

    // ——— À voir (liste personnelle) ———
    if (p === '/api/watchlist') {
      const list = watchlists[user.id] || [];
      if (req.method === 'GET') {
        const lib = await loadLibrary().catch(() => null);
        return send(res, 200, {
          items: await Promise.all(
            list.map(async (x) => ({
              ...x,
              status: lib ? mediaStatus(lib, x.type, x.tmdbId, null, null).status : MediaStatus.UNKNOWN,
              digital: tmdbKey() ? await digitalDate(x.type, x.tmdbId).catch(() => null) : null,
              kind: tmdbKey() ? await mediaKind(x.type, x.tmdbId).catch(() => null) : null,
            }))
          ),
          removed: Object.entries(watchlistRemoved[user.id] || {}).map(([key, removedAt]) => {
            const [type, id] = key.split(':');
            return { type, tmdbId: Number(id), removedAt };
          }),
        });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const type = b.type === 'tv' ? 'tv' : 'movie';
        const tmdbId = Number(b.tmdbId);
        if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
        const clean = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
        const item = {
          type,
          tmdbId,
          title: clean(b.title, 200) || '',
          year: clean(b.year, 4),
          poster: typeof b.poster === 'string' && /^https:\/\//.test(b.poster) ? b.poster : undefined,
          backdrop: typeof b.backdrop === 'string' && /^https:\/\//.test(b.backdrop) ? b.backdrop : undefined,
          addedAt: new Date().toISOString(),
        };
        watchlists[user.id] = [item, ...list.filter((x) => !(x.type === type && x.tmdbId === tmdbId))].slice(0, 500);
        saveWatchlists();
        if (watchlistRemoved[user.id] && watchlistRemoved[user.id][`${type}:${tmdbId}`]) {
          delete watchlistRemoved[user.id][`${type}:${tmdbId}`];
          saveWatchlistRemoved();
        }
        return send(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        const type = q.get('type') === 'tv' ? 'tv' : 'movie';
        const tmdbId = Number(q.get('tmdbId'));
        watchlists[user.id] = list.filter((x) => !(x.type === type && x.tmdbId === tmdbId));
        saveWatchlists();
        if (tmdbId) {
          const gone = { ...(watchlistRemoved[user.id] || {}), [`${type}:${tmdbId}`]: Date.now() };
          // On ne garde que les 500 retraits les plus récents
          watchlistRemoved[user.id] = Object.fromEntries(Object.entries(gone).sort((x, y) => y[1] - x[1]).slice(0, 500));
          saveWatchlistRemoved();
        }
        return send(res, 200, { ok: true });
      }
    }

    // ——— Sous-titres français (lecteur) ———
    if (req.method === 'GET' && p === '/api/subtitles/search') {
      const token = user.admin ? user.token : subToken();
      if (!token) throw new HttpError(503, 'Un admin doit d’abord ouvrir Lumio une fois');
      return send(res, 200, { results: await searchFrSubtitles(token, String(q.get('itemId') || '')) });
    }
    if (req.method === 'POST' && p === '/api/subtitles/download') {
      const token = user.admin ? user.token : subToken();
      if (!token) throw new HttpError(503, 'Un admin doit d’abord ouvrir Lumio une fois');
      const b = await readBody(req);
      return send(res, 200, await downloadSubtitle(token, String(b.itemId || ''), String(b.subtitleId || '')));
    }

    // ——— Admin : actions sur le serveur (Paramètres → Serveur) ———
    // Jellyfin : redémarrage et scan via son API, avec le jeton de l'admin.
    // Machine : le conteneur ne peut pas redémarrer le PC lui-même ; il dépose une demande dans DATA_DIR/host-actions/,
    // qu'un petit service systemd de la machine surveille (voir README du serveur : lumio-host-actions).
    // Un membre tombe sur un fichier disparu du disque : Jellyfin refait le tour de la bibliothèque (au plus toutes les 10 min)
    if (req.method === 'POST' && p === '/api/library/missing') {
      const token = process.env.JELLYFIN_API_KEY || jfAdminToken || jfIndexToken;
      if (token && Date.now() - missingScanAt > 600e3) {
        missingScanAt = Date.now();
        fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(token) }).catch(() => {});
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/admin/jellyfin/scan') {
      requireAdmin(user);
      const r = await fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(user.token) });
      if (!r.ok) throw new HttpError(502, `Jellyfin a refusé le scan (HTTP ${r.status})`);
      return send(res, 200, { ok: true, message: 'Scan des bibliothèques lancé.' });
    }
    // Dossiers de chaque bibliothèque Jellyfin : l'appli trie les titres par bibliothèque d'après leur chemin
    // (Jellyfin renvoie parfois des titres d'autres bibliothèques). Rien de secret : seulement les noms et les chemins.
    if (req.method === 'GET' && p === '/api/jf/libraries') {
      const token = user.admin ? user.token : jfAdminToken || process.env.JELLYFIN_API_KEY;
      if (!token) return send(res, 200, { libraries: [] });
      const r = await fetch(`${JELLYFIN_URL}/Library/VirtualFolders`, { headers: jfHeaders(token) });
      if (!r.ok) return send(res, 200, { libraries: [] });
      const libraries = (await r.json())
        .filter((l) => l.ItemId)
        .map((l) => ({ id: l.ItemId, name: l.Name, type: l.CollectionType ?? null, locations: l.Locations ?? [] }));
      return send(res, 200, { libraries });
    }
    // Avancement de l'actualisation des bibliothèques Jellyfin (remplacement TMDB, scan) : pourcentage par bibliothèque
    if (req.method === 'GET' && p === '/api/admin/jellyfin/refresh-status') {
      requireAdmin(user);
      const r = await fetch(`${JELLYFIN_URL}/Library/VirtualFolders`, { headers: jfHeaders(user.token) });
      if (!r.ok) throw new HttpError(502, `Jellyfin a refusé (HTTP ${r.status})`);
      const libs = (await r.json())
        .filter((l) => l.ItemId)
        .map((l) => {
          const active = l.RefreshStatus === 'Active' || (l.RefreshProgress != null && l.RefreshProgress < 100);
          return { name: l.Name, active, progress: active ? Math.max(0, Math.min(100, Math.round(l.RefreshProgress || 0))) : 100 };
        });
      const running = libs.filter((l) => l.active);
      const progress = libs.length ? Math.round(libs.reduce((n, l) => n + l.progress, 0) / libs.length) : 100;
      return send(res, 200, { active: running.length > 0, progress, libraries: libs });
    }
    if (req.method === 'POST' && p === '/api/admin/jellyfin/replace-metadata') {
      requireAdmin(user);
      const names = await jellyfinReplaceAllMetadata(user.token);
      return send(res, 200, { ok: true, message: `Métadonnées et images remplacées par TMDB : ${names.join(', ')}. Jellyfin travaille en arrière-plan (de quelques minutes à une heure selon la taille).` });
    }
    if (req.method === 'POST' && p === '/api/admin/jellyfin/restart') {
      requireAdmin(user);
      // Dans Docker, Jellyfin ne sait pas toujours se relancer lui-même : on passe alors par le service de la machine
      const r = await fetch(`${JELLYFIN_URL}/System/Restart`, { method: 'POST', headers: jfHeaders(user.token) }).catch(() => null);
      if (!r || !r.ok) {
        const dir = path.join(DATA_DIR, 'host-actions');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'restart-jellyfin'), new Date().toISOString());
      }
      return send(res, 200, { ok: true, message: 'Jellyfin redémarre (environ 1 minute).' });
    }
    if (req.method === 'POST' && p === '/api/admin/host/reboot') {
      requireAdmin(user);
      const dir = path.join(DATA_DIR, 'host-actions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'reboot'), JSON.stringify({ by: user.name, at: new Date().toISOString() }));
      console.log(`Redémarrage de la machine demandé par ${user.name}`);
      // Le service de la machine efface ce fichier en le prenant : s'il est encore là après 20 s, il n'est pas installé
      return send(res, 200, { ok: true, message: 'Redémarrage demandé : le serveur sera indisponible 2 à 3 minutes.' });
    }
    // Redémarrer seulement le serveur Lumio (pas la machine) : Docker le relance tout seul (restart: unless-stopped)
    if (req.method === 'POST' && p === '/api/admin/server/restart') {
      requireAdmin(user);
      console.log(`Redémarrage du serveur Lumio demandé par ${user.name}`);
      send(res, 200, { ok: true, message: 'Redémarrage : Lumio revient dans une vingtaine de secondes.' });
      setTimeout(() => {
        try { clearTimeout(errSaveTimer); writeJson(ERRORS_FILE, errorIssues); } catch {}
        if (secourProc) secourProc.kill('SIGTERM');
        process.exit(0);
      }, 800);
      return;
    }
    if (req.method === 'POST' && p === '/api/admin/server/update') {
      requireAdmin(user);
      const dir = path.join(DATA_DIR, 'host-actions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'update'), JSON.stringify({ by: user.name, at: new Date().toISOString(), from: VERSION }));
      console.log(`Mise à jour du serveur demandée par ${user.name}`);
      return send(res, 200, { ok: true, message: 'Mise à jour lancée : Lumio sera indisponible environ 1 minute.' });
    }
    // Mise à jour des conteneurs Docker de la maison (docker compose pull + up -d), faite par la machine
    // Terminal de Claude (outil MCP) : état, allumer pour N minutes, éteindre
    if (p === '/api/admin/terminal') {
      requireAdmin(user);
      if (req.method === 'GET') return send(res, 200, shellState());
      if (req.method === 'POST') {
        const b = (await readBody(req)) || {};
        const st = shellSet(Boolean(b.on));
        console.log(`Terminal de Claude ${st.on ? 'rétabli' : 'coupé'} par ${user.name}`);
        return send(res, 200, st);
      }
    }
    if (req.method === 'POST' && p === '/api/admin/server/containers') {
      requireAdmin(user);
      const dir = path.join(DATA_DIR, 'host-actions');
      if (!fs.existsSync(path.join(dir, '.helper-containers')))
        throw new HttpError(409, 'Le service de la machine doit d’abord être réinstallé une fois (install-host-actions.sh) pour mettre à jour les conteneurs.');
      fs.writeFileSync(path.join(dir, 'update-containers'), JSON.stringify({ by: user.name, at: new Date().toISOString() }));
      console.log(`Mise à jour des conteneurs demandée par ${user.name}`);
      return send(res, 200, { ok: true, message: 'Mise à jour des conteneurs lancée : les services mis à jour redémarrent un par un (quelques minutes).' });
    }
    // Relevé immédiat, fait par Lumio lui-même (2 s) : total de la machine, part de Lumio,
    // et programmes de la machine si /proc de l'hôte est monté (« /proc:/host/proc:ro »)
    if (req.method === 'GET' && p === '/api/admin/host/live') {
      requireAdmin(user);
      const cores = require('os').cpus().length;
      const total = () => {
        const l = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
        return { idle: l[3] + (l[4] || 0), all: l.reduce((x, y) => x + y, 0) };
      };
      const hostProc = fs.existsSync('/host/proc/1/stat') ? '/host/proc' : null;
      const snap = () => {
        const m = new Map();
        if (!hostProc) return m;
        for (const d of fs.readdirSync(hostProc)) {
          if (!/^\d+$/.test(d)) continue;
          try {
            const raw = fs.readFileSync(`${hostProc}/${d}/stat`, 'utf8');
            const name = raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')'));
            const f = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
            m.set(d, { name, t: Number(f[11]) + Number(f[12]) });
          } catch {}
        }
        return m;
      };
      const t0 = total();
      const u0 = process.cpuUsage();
      const s0 = snap();
      const w0 = Date.now();
      await new Promise((r) => setTimeout(r, 2000));
      const t1 = total();
      const u1 = process.cpuUsage(u0);
      const s1 = snap();
      const sec = (Date.now() - w0) / 1000;
      const byName = new Map();
      for (const [pid, x] of s1) {
        const b = s0.get(pid);
        if (!b || b.name !== x.name) continue;
        const pct = ((x.t - b.t) / 100 / sec) * 100;
        if (pct > 0) byName.set(x.name, (byName.get(x.name) || 0) + pct);
      }
      return send(res, 200, {
        at: new Date().toISOString(),
        cores,
        cpu: Math.round((1 - (t1.idle - t0.idle) / (t1.all - t0.all || 1)) * 100),
        lumio: Math.round(((u1.user + u1.system) / 1e6 / sec) * 1000) / 10,
        host: Boolean(hostProc),
        procs: [...byName].map(([name, cpu]) => ({ name, cpu: Math.round(cpu * 10) / 10, owner: '' })).sort((x, y) => y.cpu - x.cpu).slice(0, 10),
      });
    }
    // Qui utilise le processeur ? La machine fait le relevé (docker stats + top) via le service des conteneurs
    if (p === '/api/admin/host/diag') {
      requireAdmin(user);
      const dir = path.join(DATA_DIR, 'host-actions');
      if (req.method === 'POST') {
        if (!fs.existsSync(path.join(dir, '.helper-containers'))) throw new HttpError(409, 'Le service de la machine doit d’abord être installé (install-host-actions.sh).');
        if (fs.existsSync(path.join(dir, 'update-containers'))) throw new HttpError(409, 'La machine est déjà occupée, réessaie dans un instant.');
        fs.writeFileSync(path.join(dir, 'update-containers'), JSON.stringify({ mode: 'diag', by: user.name, at: new Date().toISOString() }));
        return send(res, 200, { ok: true });
      }
      let txt = '';
      let at = null;
      try {
        txt = fs.readFileSync(path.join(dir, 'diag.log'), 'utf8');
        at = fs.statSync(path.join(dir, 'diag.log')).mtime.toISOString();
      } catch {}
      const part = (name) => ((txt.split(`== ${name}\n`)[1] || '').split('\n== ')[0].split('\nLUMIO_EXIT')[0]).split('\n').filter((l) => l.includes('|'));
      const pct = (v) => Number(String(v).replace('%', '').replace(',', '.')) || 0;
      const containers = part('CONTENEURS').map((l) => {
        const [name, cpu, mem] = l.split('|');
        return { name, cpu: pct(cpu), mem: (mem || '').split('/')[0].trim() };
      }).sort((x, y) => y.cpu - x.cpu);
      const procs = part('PROCESSUS').map((l) => {
        const [cpu, name, owner] = l.split('|');
        return { name, cpu: pct(cpu), owner };
      }).filter((x) => x.name);
      return send(res, 200, { at, pending: fs.existsSync(path.join(dir, 'update-containers')), cores: require('os').cpus().length, cpu: (sysHistory[sysHistory.length - 1] || {}).cpu ?? null, containers, procs });
    }
    if (req.method === 'GET' && p === '/api/admin/host/status') {
      requireAdmin(user);
      const dir = path.join(DATA_DIR, 'host-actions');
      const pending = fs.existsSync(path.join(dir, 'reboot'));
      // Résultat de la dernière mise à jour des conteneurs (écrit par la machine)
      let containers = null;
      try {
        const log = fs.readFileSync(path.join(dir, 'containers-last.log'), 'utf8');
        const st = fs.statSync(path.join(dir, 'containers-last.log'));
        const code = (log.match(/LUMIO_EXIT=(\d+)/) || [])[1];
        const updated = [...log.matchAll(/Container (\S+)\s+(?:Recreated|Started)/g)].map((m) => m[1]);
        containers = {
          at: st.mtime.toISOString(),
          running: code === undefined,
          ok: code === '0',
          updated: [...new Set(updated)],
          tail: log.trim().split('\n').slice(-6).join('\n').slice(-600),
        };
      } catch {
        containers = null;
      }
      // Avancement en direct (pourcentage et étape), écrit par la machine pendant la mise à jour
      let containersProgress = null;
      try {
        const raw = fs.readFileSync(path.join(dir, 'containers-progress'), 'utf8').trim();
        const m = raw.match(/^(\d+)\s*(.*)$/);
        if (m) containersProgress = { pct: Math.min(100, Number(m[1])), step: m[2] || '' };
      } catch {
        containersProgress = null;
      }
      if (containers && containersProgress && containersProgress.pct < 100) containers.running = true;
      return send(res, 200, {
        containersProgress,
        rebootPending: pending,
        updatePending: fs.existsSync(path.join(dir, 'update')),
        containersPending: fs.existsSync(path.join(dir, 'update-containers')),
        helperInstalled: fs.existsSync(path.join(dir, '.helper')),
        containersHelper: fs.existsSync(path.join(dir, '.helper-containers')),
        containers,
        version: VERSION,
      });
    }

    // ——— Admin : onglet IPTV — abonnements IPTV par compte (ajoutés par l'admin, lus seulement sur ce compte) ———
    // Vérification des chaînes (admin) : GET = état et chaînes cachées, POST = lancer tout de suite
    if (p === '/api/iptv/probe') {
      requireAdmin(user);
      if (req.method === 'POST') iptvProbeAll().catch((e) => console.log('Vérification des chaînes :', e.message));
      return send(res, 200, { ...iptvProbe, hidden: [...iptvDead.values()].map((x) => x.name).sort() });
    }
    if (p === '/api/iptv/accounts' && req.method === 'GET') {
      requireAdmin(user);
      const r = await fetch(`${JELLYFIN_URL}/Users`, { headers: jfHeaders(user.token) });
      if (!r.ok) throw new HttpError(502, `Jellyfin : HTTP ${r.status}`);
      const host = (u) => {
        try {
          return new URL(u).host;
        } catch {
          return null;
        }
      };
      const xt = (u) => iptvXtreamFrom(u);
      return send(res, 200, {
        relay: iptvCfg() ? { ...iptvStatus(), owner: config.iptvRelay.owner || null } : null,
        users: (await r.json()).map((u) => ({
          id: u.Id,
          name: u.Name,
          me: String(u.Id) === String(user.id),
          admin: Boolean(u.Policy && u.Policy.IsAdministrator),
          relay: iptvAllowedId(u.Id),
          vpn2: (config.iptvVpn2Users || []).map(String).includes(String(u.Id)),
          // Jamais le mot de passe : l'hôte et l'identifiant seulement
          sources: (liveSources[u.Id] || []).map((x) => ({
            id: x.id,
            name: x.name,
            kind: x.kind,
            vpn: !!x.vpn,
            managed: !!x.managed,
            host: host(x.url),
            login: xt(x.url)?.user || null,
          })),
        })),
      });
    }
    const iptvAcc = p.match(/^\/api\/iptv\/accounts\/([\w-]+)$/);
    if (iptvAcc && (req.method === 'PUT' || req.method === 'DELETE')) {
      requireAdmin(user);
      const uid = iptvAcc[1];
      const others = (liveSources[uid] || []).filter((x) => !x.managed);
      if (req.method === 'DELETE') {
        liveSources[uid] = others;
        saveLive();
        return send(res, 200, { ok: true });
      }
      const b = await readBody(req);
      // Seulement le choix du VPN dédié (sans toucher à l'abonnement)
      if (b.vpn2 !== undefined && !b.url && !b.server) {
        const set = new Set((config.iptvVpn2Users || []).map(String));
        b.vpn2 ? set.add(String(uid)) : set.delete(String(uid));
        config.iptvVpn2Users = [...set];
        saveConfig();
        // Catalogue à la demande relu par le nouveau VPN
        for (const k of [...vodCatalogs.keys()]) if (k.startsWith('user:')) vodCatalogs.delete(k);
        return send(res, 200, { ok: true });
      }
      let url = String(b.url || '').replace(/\s+/g, '');
      if (b.server && b.username) {
        const base = String(b.server).trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(base)) throw new HttpError(400, 'Adresse du serveur IPTV invalide (http://…)');
        url = `${base}/get.php?username=${encodeURIComponent(String(b.username).trim())}&password=${encodeURIComponent(String(b.password || ''))}&type=m3u_plus&output=ts`;
      }
      if (!/^https?:\/\//i.test(url)) throw new HttpError(400, 'Lien IPTV invalide');
      liveSources[uid] = [
        { id: 'lumio-admin-iptv', name: String(b.name || 'IPTV').trim().slice(0, 80) || 'IPTV', kind: 'm3u', url: url.slice(0, 2000), managed: true, ...(b.vpn !== false ? { vpn: true } : {}) },
        ...others,
      ];
      saveLive();
      return send(res, 200, { ok: true });
    }

    // ——— Live TV : sources IPTV / Stremio du compte (le téléphone les envoie, la TV les lit) ———
    if (p === '/api/live/sources') {
      if (req.method === 'PUT') {
        const b = await readBody(req);
        const list = Array.isArray(b.sources) ? b.sources : [];
        // Les abonnements ajoutés par l'admin pour ce compte (onglet IPTV) sont gardés : le téléphone ne les connaît pas
        const managed = (liveSources[user.id] || []).filter((x) => x.managed);
        liveSources[user.id] = list
          .filter((x) => x && !x.managed && !String(x.id || '').startsWith(IPTV_RELAY_ID) && !managed.some((m) => m.id === x.id) && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
          .slice(0, 20)
          .map((x) => ({
            id: String(x.id || '').slice(0, 60),
            name: String(x.name || 'Source').slice(0, 80),
            kind: x.kind === 'stremio' ? 'stremio' : 'm3u',
            // Lien collé avec des espaces (« http:// serveur/get.php? username=… ») : espaces retirés
            url: String(x.url).replace(/\s+/g, '').slice(0, 2000),
            ...(x.vpn === true && x.kind !== 'stremio' ? { vpn: true } : {}),
          }))
          .concat(managed);
        saveLive();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET') {
        // Sources « par le VPN du serveur » : la TV et le téléphone reçoivent le lien qui passe par le serveur
        // Abonnement Xtream sans VPN : la liste triée par le serveur (les flux restent directs)
        const mine = (liveSources[user.id] || []).map((x) =>
          x.vpn ? { ...x, url: vpnLink(reqBase(req), user.id, x.url, 'm3u') } : x.kind !== 'stremio' && iptvXtreamFrom(x.url) ? { ...x, url: plistLink(reqBase(req), user.id, x.url) } : x
        );
        return send(res, 200, { sources: [...iptvRelaySources(req, user), ...mine] });
      }
    }

    if (req.method === 'GET' && p === '/api/collections') {
      if (q.get('refresh') === '1' && user.admin) collectionsAt = 0;
      buildCollections().catch((e) => console.log('Collections :', e.message));
      return send(res, 200, { building: collectionsBuilding, collections: collectionsList || [] });
    }

    if (req.method === 'GET' && p === '/api/queue') {
      refreshDownloads();
      return send(res, 200, await queue());
    }
    if (req.method === 'GET' && p === '/api/status') return send(res, 200, await status());


    // ——— Clé TMDB partagée : l'admin la confie au serveur, la famille la reçoit automatiquement ———
    if (p === '/api/config/tmdb') {
      if (req.method === 'PUT') {
        requireAdmin(user);
        const b = await readBody(req);
        const key = String(b.key || '').trim();
        if (key && config.tmdbKey !== key) {
          config.tmdbKey = key;
          saveConfig();
        }
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET') return send(res, 200, { key: process.env.TMDB_KEY || config.tmdbKey || null });
    }



    // ——— Statistiques de visionnage (admin) : qui regarde quoi, tops films et séries ———
    if (req.method === 'GET' && p === '/api/stats/watch') {
      requireAdmin(user);
      if (watchStatsCache && Date.now() - watchStatsCache.at < 10 * 60_000 && q.get('force') !== '1') return send(res, 200, watchStatsCache.data);
      const h = jfHeaders(user.token);
      const usersR = await fetch(`${JELLYFIN_URL}/Users`, { headers: h });
      if (!usersR.ok) throw new HttpError(502, `Jellyfin : HTTP ${usersR.status}`);
      const users = await usersR.json();
      const movies = new Map();
      const series = new Map();
      const perUser = [];
      const days = {};
      const since = Date.now() - 30 * 86400_000;
      await Promise.all(
        users.map(async (u) => {
          const r = await fetch(
            `${JELLYFIN_URL}/Users/${u.Id}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&Limit=1000&EnableImages=false&Fields=ProviderIds`,
            { headers: h }
          );
          if (!r.ok) return;
          const items = (await r.json()).Items || [];
          let minutes = 0;
          let nMovies = 0;
          let nEpisodes = 0;
          const recent = [];
          for (const it of items) {
            const plays = Math.max(1, (it.UserData && it.UserData.PlayCount) || 1);
            minutes += ((it.RunTimeTicks || 0) / 600_000_000) * plays;
            const last = it.UserData && it.UserData.LastPlayedDate ? Date.parse(it.UserData.LastPlayedDate) : 0;
            if (last >= since) {
              const d = new Date(last).toISOString().slice(0, 10);
              days[d] = (days[d] || 0) + 1;
            }
            if (it.Type === 'Movie') {
              nMovies++;
              const m = movies.get(it.Id) || { id: it.Id, title: it.Name, year: it.ProductionYear, tmdbId: it.ProviderIds && it.ProviderIds.Tmdb, viewers: [], plays: 0 };
              m.viewers.push(u.Name);
              m.plays += plays;
              movies.set(it.Id, m);
            } else {
              nEpisodes++;
              const key = it.SeriesId || it.SeriesName;
              const sr = series.get(key) || { id: it.SeriesId, title: it.SeriesName, viewers: new Set(), episodes: 0 };
              sr.viewers.add(u.Name);
              sr.episodes += 1;
              series.set(key, sr);
            }
            if (recent.length < 5 && last) recent.push({ title: it.Type === 'Episode' ? `${it.SeriesName} · S${it.ParentIndexNumber}E${it.IndexNumber}` : it.Name, at: new Date(last).toISOString() });
          }
          perUser.push({ name: u.Name, minutes: Math.round(minutes), movies: nMovies, episodes: nEpisodes, recent });
        })
      );
      const data = {
        users: perUser.sort((a, b) => b.minutes - a.minutes),
        topMovies: [...movies.values()].sort((a, b) => b.viewers.length - a.viewers.length || b.plays - a.plays).slice(0, 20),
        topSeries: [...series.values()]
          .map((x) => ({ id: x.id, title: x.title, viewers: [...x.viewers], episodes: x.episodes }))
          .sort((a, b) => b.episodes - a.episodes)
          .slice(0, 20),
        days: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([day, n]) => ({ day, n })),
      };
      watchStatsCache = { at: Date.now(), data };
      return send(res, 200, data);
    }

    // ——— Supervision (admin) : services façon UptimeRobot et machine en direct ———
    if (req.method === 'GET' && p === '/api/uptime') {
      requireAdmin(user);
      const st = await status();
      const services = Object.keys(UPTIME_NAMES)
        .filter((k) => st[k] && st[k].configured !== false)
        .map((k) => {
          const e = st[k];
          return { key: k, name: UPTIME_NAMES[k], ok: Boolean(e.ok), ms: e.ms || null, version: e.version || null, error: e.error || null, ...uptimeSummary(k) };
        });
      return send(res, 200, { services });
    }
    if (req.method === 'GET' && p === '/api/system') {
      requireAdmin(user);
      const last = sysHistory[sysHistory.length - 1] || {};
      let load = null;
      let up = null;
      try {
        load = fs.readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).map(Number);
        up = Math.round(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
      } catch {}
      return send(res, 200, {
        cpu: last.cpu ?? null,
        temp: last.temp ?? null,
        cores: require('os').cpus().length,
        load,
        uptime: up,
        mem: readMem(),
        disks: await Promise.all(disks().map(diskInfo)),
        history: sysHistory.map((x) => ({ cpu: x.cpu, temp: x.temp, rx: x.rx, tx: x.tx })),
        net: { rx: last.rx ?? null, tx: last.tx ?? null, host: NET_DEV === '/host/proc/1/net/dev' },
      });
    }

    // ——— Admin : disques et téléchargements AllDebrid ———
    if (p.startsWith('/api/files') || p.startsWith('/api/downloads') || p === '/api/alldebrid') {
      requireAdmin(user);
      if (req.method === 'GET' && p === '/api/alldebrid') {
        const out = { configured: Boolean(process.env.ALLDEBRID_KEY || config.alldebridKey), fromEnv: Boolean(process.env.ALLDEBRID_KEY), disks: disks().length };
        // ?check=1 : vérifie la clé et renvoie l'état du compte (premium, date de fin)
        if (out.configured && q.get('check')) {
          try {
            const u = (await ad('/v4/user')).user || {};
            out.account = { username: u.username || null, premium: Boolean(u.isPremium), premiumUntil: u.premiumUntil ? new Date(u.premiumUntil * 1000).toISOString() : null };
          } catch (e) {
            out.error = String((e && e.message) || e);
          }
        }
        return send(res, 200, out);
      }
      if (req.method === 'PUT' && p === '/api/alldebrid') {
        const b = await readBody(req);
        config.alldebridKey = String(b.key || '').trim() || undefined;
        saveConfig();
        return send(res, 200, { configured: Boolean(config.alldebridKey) });
      }
      // Recherche d'un fichier ou dossier par son nom, dans un disque (ou tous), jusqu'à 300 résultats
      if (req.method === 'GET' && p === '/api/files/search') {
        const term = String(q.get('q') || '').trim().toLowerCase();
        if (term.length < 2) return send(res, 200, { results: [] });
        const words = term.split(/\s+/).filter(Boolean);
        const norm = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[._-]+/g, ' ');
        const wanted = words.map(norm);
        const roots = q.get('root') ? [q.get('root')] : disks().map((d) => d.name);
        const results = [];
        const started = Date.now();
        for (const rootName of roots) {
          const { full: base } = safePath(rootName, q.get('path') || '');
          const d = disks().find((x) => x.name === rootName);
          const stack = [base];
          while (stack.length && results.length < 300 && Date.now() - started < 8000) {
            const dir = stack.pop();
            let entries = [];
            try {
              entries = await fs.promises.readdir(dir, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const e of entries) {
              if (e.name.startsWith('.')) continue;
              const fullPath = path.join(dir, e.name);
              if (e.isDirectory()) stack.push(fullPath);
              const n = norm(e.name);
              if (wanted.every((w) => n.includes(w))) {
                let size = 0;
                try {
                  if (!e.isDirectory()) size = (await fs.promises.stat(fullPath)).size;
                } catch {}
                results.push({ root: rootName, path: path.relative(d.dir, fullPath), name: e.name, dir: e.isDirectory(), size });
                if (results.length >= 300) break;
              }
            }
          }
        }
        return send(res, 200, { results });
      }
      // Jaquettes des dossiers de films / séries affichés (liste ou recherche) : jusqu'à 80 à la fois, 4 en parallèle
      if (req.method === 'POST' && p === '/api/files/posters') {
        const b = await readBody(req);
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 80);
        const posters = {};
        let i = 0;
        await Promise.all(
          Array.from({ length: 4 }, async () => {
            while (i < items.length) {
              const it = items[i++];
              try {
                posters[`${it.root}:${it.path}`] = await filePoster(String(it.root), String(it.path || ''), Boolean(it.dir));
              } catch {
                posters[`${it.root}:${it.path}`] = null;
              }
            }
          })
        );
        return send(res, 200, { posters });
      }
      // « Voir dans le disque » : chemin d'un fichier Jellyfin → disque + dossier (mêmes montages que Jellyfin)
      if (req.method === 'GET' && p === '/api/files/locate') {
        const abs = path.resolve(String(q.get('path') || '/'));
        const d = disks().find((x) => abs === x.dir || abs.startsWith(x.dir + path.sep));
        if (!d) return send(res, 404, { error: 'Ce fichier n’est sur aucun disque connu du serveur Lumio' });
        const rel = path.relative(d.dir, abs);
        let isDir = false;
        try {
          isDir = (await fs.promises.stat(abs)).isDirectory();
        } catch {}
        return send(res, 200, { root: d.name, folder: isDir ? rel : path.dirname(rel) === '.' ? '' : path.dirname(rel), name: isDir ? null : path.basename(rel) });
      }
      if (req.method === 'GET' && p === '/api/files/disks') {
        return send(res, 200, { disks: await Promise.all(disks().map(diskInfo)) });
      }
      if (req.method === 'GET' && p === '/api/files') {
        return send(res, 200, { entries: await listDir(q.get('root'), q.get('path') || '') });
      }
      if (req.method === 'POST' && p === '/api/files/mkdir') {
        const b = await readBody(req);
        const { full } = safePath(b.root, b.path);
        await fs.promises.mkdir(full, { recursive: true });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/files/move') {
        // Renommer ou déplacer (y compris vers un autre disque)
        const b = await readBody(req);
        const from = safePath(b.root, b.from).full;
        const to = safePath(b.toRoot || b.root, b.to).full;
        if (fs.existsSync(to)) throw new HttpError(409, 'Un élément porte déjà ce nom');
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        try {
          await fs.promises.rename(from, to);
        } catch (e) {
          if (e.code !== 'EXDEV') throw e;
          // Autre disque : copie en arrière-plan avec pourcentage
          const job = { id: crypto.randomBytes(5).toString('hex'), name: path.basename(from), dest: b.toRoot || b.root, total: 0, done: 0, status: 'moving' };
          moveJobs.push(job);
          runMove(job, from, to, user.token);
          return send(res, 202, { ok: true, job: job.id });
        }
        if (user.token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(user.token) }).catch(() => {});
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/files/jobs') {
        return send(res, 200, { jobs: moveJobs.map(({ id, name, dest, total, done, status, error }) => ({ id, name, dest, total, done, status, error })) });
      }
      if (req.method === 'POST' && p === '/api/files/delete') {
        const b = await readBody(req);
        const { root, full } = safePath(b.root, b.path);
        if (full === root.dir) throw new HttpError(400, 'Impossible de supprimer le disque');
        await fs.promises.rm(full, { recursive: true, force: true });
        if (user.token) fetch(`${JELLYFIN_URL}/Library/Refresh`, { method: 'POST', headers: jfHeaders(user.token) }).catch(() => {});
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/downloads') {
        return send(res, 200, { downloads: downloads.map(publicJob).reverse() });
      }
      if (req.method === 'POST' && p === '/api/downloads') {
        const b = await readBody(req);
        const links = String(b.link || '').split(/\s+/).map((x) => x.trim()).filter(Boolean);
        if (!links.length) throw new HttpError(400, 'Lien manquant');
        safePath(b.root, b.folder || '');
        const created = links.map((link) => {
          const job = { id: crypto.randomBytes(5).toString('hex'), link, root: b.root, folder: b.folder || '', status: 'queued',
            name: '', size: 0, done: 0, speed: 0, token: user.token, createdAt: new Date().toISOString() };
          downloads.push(job);
          runDownload(job);
          return publicJob(job);
        });
        return send(res, 201, { downloads: created });
      }
      // Fichier .torrent (envoyé en base64 par l'appli) → AllDebrid → disque choisi
      if (req.method === 'POST' && p === '/api/downloads/torrent') {
        const b = await readBody(req, 15 * 1024 * 1024);
        safePath(b.root, b.folder || '');
        const buf = Buffer.from(String(b.data || ''), 'base64');
        if (!buf.length || buf.length > 10 * 1024 * 1024) throw new HttpError(400, 'Fichier .torrent invalide');
        const up = await uploadTorrentFile(String(b.name || 'fichier.torrent').slice(0, 200), buf);
        const job = { id: crypto.randomBytes(5).toString('hex'), link: `adid:${up.id}`, root: b.root, folder: b.folder || '', status: 'queued',
          name: up.name, size: 0, done: 0, speed: 0, token: user.token, createdAt: new Date().toISOString() };
        downloads.push(job);
        runDownload(job);
        return send(res, 201, { downloads: [publicJob(job)] });
      }
      const dl = p.match(/^\/api\/downloads\/([\w-]+)$/);
      if (req.method === 'DELETE' && dl) {
        const i = downloads.findIndex((x) => x.id === dl[1]);
        if (i < 0) return send(res, 404, { error: 'introuvable' });
        const job = downloads[i];
        if (['queued', 'debrid', 'downloading'].includes(job.status)) {
          job.cancelled = true;
          if (job.abort) job.abort();
        } else downloads.splice(i, 1);
        return send(res, 200, { ok: true });
      }
    }

    // ——— « Lire » un titre absent (admin) : lien de streaming TorBox + téléchargement en arrière-plan + reprise ———
    // Calendrier : radar amtVOD (sorties VOD)
    // Sortie d'un titre (fiche : « Télécharger » si sorti, sinon « Demander » avec la date)
    if (req.method === 'GET' && p === '/api/release') {
      const type = q.get('type') === 'tv' ? 'tv' : 'movie';
      const tmdbId = Number(q.get('tmdbId'));
      if (!tmdbId) throw new HttpError(400, 'tmdbId manquant');
      return send(res, 200, await releaseInfo(type, tmdbId));
    }
    if (req.method === 'GET' && p === '/api/radar') {
      const r = await radarLoad(q.get('refresh') === '1');
      return send(res, 200, { ...r, at: new Date(r.at).toISOString() });
    }
    if (req.method === 'GET' && p === '/api/watch/now') return send(res, 200, watchNowView(user));
    // Streaming (admin) : liste des sources pour une qualité, puis ouverture de la source choisie
    if (req.method === 'POST' && p === '/api/watch/list') return send(res, 200, await watchList(user, await readBody(req)));
    if (req.method === 'POST' && p === '/api/watch/pick') return send(res, 200, await watchPickOpen(user, { ...(await readBody(req)), _base: reqBase(req) }));
    if (req.method === 'POST' && p === '/api/watch/probe') {
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(\d+\.\d+\.\d+\.\d+|localhost)(:\d+)?$/.test(host) ? 'http' : 'https');
      return send(res, 200, await watchProbe(user, { ...(await readBody(req)), _base: host ? `${proto}://${host}` : null }));
    }
    // Préparer en avance (fiche ouverte, fin d'un épisode) : la recherche du flux part tout de suite, « Lire » la retrouve prête
    if (req.method === 'POST' && p === '/api/watch/prepare' && STREAMING_REMOVED && !(user && user.admin)) return send(res, 200, { ok: true, removed: true });
    if (req.method === 'POST' && p === '/api/watch/prepare') {
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(\d+\.\d+\.\d+\.\d+|localhost)(:\d+)?$/.test(host) ? 'http' : 'https');
      const b = await readBody(req);
      watchNow(user, { ...b, streamOnly: true, _base: host ? `${proto}://${host}` : null }).catch(() => {});
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/watch/now') {
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(\d+\.\d+\.\d+\.\d+|localhost)(:\d+)?$/.test(host) ? 'http' : 'https');
      return send(res, 200, await watchNow(user, { ...(await readBody(req)), _base: host ? `${proto}://${host}` : null }));
    }
    if (req.method === 'POST' && p === '/api/watch/progress') return send(res, 200, watchProgress(user, await readBody(req)));
    // Erreurs Lumio : les applis envoient, l'admin consulte, marque comme réglé ou vide
    if (req.method === 'POST' && p === '/api/errors') return send(res, 200, errorReport(user, (await readBody(req)) || {}));
    if (p === '/api/errors' || p.startsWith('/api/errors/')) {
      if (!user.admin) return send(res, 403, { error: 'Réservé à l’admin' });
      if (req.method === 'GET' && p === '/api/errors') return send(res, 200, { issues: errorList() });
      if (req.method === 'DELETE' && p === '/api/errors') { errorIssues = []; errSave(); return send(res, 200, { ok: true }); }
      const m = p.match(/^\/api\/errors\/([a-f0-9]{16})(\/resolve|\/reopen)?$/);
      const issue = m && errorIssues.find((i) => i.id === m[1]);
      if (!issue) return send(res, 404, { error: 'Problème introuvable' });
      if (req.method === 'POST' && m[2] === '/resolve') { issue.status = 'resolved'; errSave(); return send(res, 200, { ok: true }); }
      if (req.method === 'POST' && m[2] === '/reopen') { issue.status = 'open'; errSave(); return send(res, 200, { ok: true }); }
      if (req.method === 'DELETE' && !m[2]) { errorIssues = errorIssues.filter((i) => i.id !== issue.id); errSave(); return send(res, 200, { ok: true }); }
      if (req.method === 'GET' && !m[2]) return send(res, 200, issue);
      return send(res, 405, { error: 'Méthode non prise en charge' });
    }
    // Admin : sources du streaming, interrupteur par source (vert = allumée, rouge = éteinte)
    if (p === '/api/watch/sources' && (req.method === 'GET' || req.method === 'PUT')) {
      if (!user.admin) return send(res, 403, { error: 'Réservé à l’admin' });
      if (req.method === 'PUT') {
        const b = await readBody(req);
        const off = new Set(config.streamOff || []);
        if (b.id && STREAM_SOURCES.some(([id]) => id === b.id)) b.on ? off.delete(b.id) : off.add(b.id);
        config.streamOff = [...off];
        saveConfig();
        watchCache.clear();
      }
      return send(res, 200, { sources: STREAM_SOURCES.map(([id, name]) => ({ id, name, on: streamOn(id) })) });
    }
    // Série en streaming : le dernier épisode regardé (pour « Continuer ») et la progression de chaque épisode
    // Émissions (Star Academy…) : saisons / épisodes tels que les sites les numérotent (C411 : S14E01…), pas TMDB
    if (req.method === 'GET' && p === '/api/watch/episodes') {
      return send(res, 200, await watchIndexerEpisodes(Number(q.get('tmdbId')), String(q.get('title') || '')));
    }
    if (req.method === 'GET' && p === '/api/watch/series') {
      const tmdbId = Number(q.get('tmdbId'));
      const eps = {};
      let last = null;
      for (const e of Object.values(watchPos[user.id] || {})) {
        if (e.type !== 'tv' || e.tmdbId !== tmdbId) continue;
        eps[`${e.season}:${e.episode}`] = { pos: Math.floor(e.pos), dur: Math.floor(e.dur || 0) };
        if (!last || e.at > last.at) last = e;
      }
      return send(res, 200, { eps, last: last ? { season: last.season, episode: last.episode, pos: Math.floor(last.pos), dur: Math.floor(last.dur || 0) } : null });
    }
    if (req.method === 'GET' && p === '/api/watch/progress') {
      const type = q.get('type') === 'tv' ? 'tv' : 'movie';
      return send(res, 200, { position: (await watchResume(user, type, Number(q.get('tmdbId')), Number(q.get('season')) || null, Number(q.get('episode')) || null)).position });
    }
    // Admin : interrupteurs du streaming (la clé TorBox se règle dans Lumio Auto → Serveur)
    if (req.method === 'PUT' && p === '/api/watch/now') {
      requireAdmin(user);
      const b = await readBody(req);
      if (typeof b.enabled === 'boolean') config.watchNow = b.enabled;
      if (typeof b.download === 'boolean') config.watchNowDownload = b.download;
      if (typeof b.members === 'boolean') config.watchMembers = b.members;
      saveConfig();
      watchCache.clear();
      return send(res, 200, watchNowView(user));
    }
    // ——— Admin : Lumio Secour (liens d'hébergeurs → AllDebrid → disques) ———
    if (p === '/api/secour' || p.startsWith('/api/secour/')) {
      requireAdmin(user);
      if (req.method === 'GET' && p === '/api/secour') {
        const out = { configured: Boolean(secourUrl() && secourKey()), url: secourUrl() || null, fromEnv: Boolean(process.env.LUMIO_SECOUR_URL) || secourEmbedded(),
          embedded: secourEmbedded() || Boolean(secourInstall), install: secourInstall || undefined, alldebrid: Boolean(secourDebridKey()), torbox: Boolean(torboxKey()), service: secourService(), disks: disks().length,
          auto: secourAutoView() };
        if (secourInstall) Object.assign(out, { online: false, error: secourInstall.message });
        else if (out.configured) {
          try {
            const ping = await secour('/lumio/ping', { timeout: 8000 });
            Object.assign(out, { online: true, version: ping.version, sources: ping.sources || [], tmdb: ping.tmdb });
          } catch (e) {
            Object.assign(out, { online: false, error: e.message });
          }
        }
        return send(res, 200, out);
      }
      if (req.method === 'PUT' && p === '/api/secour') {
        const b = await readBody(req);
        if (b.url !== undefined) config.secourUrl = String(b.url || '').trim().replace(/\/+$/, '') || undefined;
        if (b.key !== undefined && String(b.key).trim()) config.secourKey = String(b.key).trim();
        if (b.url === '') delete config.secourKey;
        saveConfig();
        return send(res, 200, { configured: Boolean(secourUrl() && secourKey()) });
      }
      // Clé TorBox (relais du téléchargement direct) : gardée sur le serveur, jamais renvoyée
      if (req.method === 'PUT' && p === '/api/secour/torbox') {
        const b = await readBody(req);
        const k = String(b.key || '').trim();
        if (k) config.torboxKey = k;
        else delete config.torboxKey;
        saveConfig();
        return send(res, 200, { torbox: Boolean(torboxKey()) });
      }
      // Groupe de secours : activé ou non, dossiers de destination
      if (req.method === 'GET' && p === '/api/secour/auto') return send(res, 200, secourAutoView());
      if (req.method === 'PUT' && p === '/api/secour/auto') {
        const b = await readBody(req);
        if (typeof b.enabled === 'boolean') config.secourAuto = b.enabled;
        if (typeof b.force === 'boolean') config.secourForce = b.force;
        for (const k of ['movie', 'tv']) {
          const t = b[k];
          if (t && typeof t === 'object') {
            safePath(t.root, t.folder || '');
            config.secourTargets = { ...(config.secourTargets || {}), [k]: { root: String(t.root), folder: String(t.folder || '').replace(/^\/+|\/+$/g, '') } };
          }
        }
        saveConfig();
        return send(res, 200, secourAutoView());
      }
      // Admin : bouton « DL » d'une fiche → téléchargement direct par Lumio Secour (crée ou reprend la demande)
      if (req.method === 'POST' && p === '/api/secour/grab') {
        const b = await readBody(req);
        const type = b.type === 'tv' ? 'tv' : 'movie';
        const tmdbId = Number(b.tmdbId);
        if (!tmdbId) throw new HttpError(400, 'Identifiant TMDB manquant');
        let seasons;
        if (type === 'tv') {
          seasons = (Array.isArray(b.seasons) ? b.seasons : []).map(Number).filter((n) => n > 0);
          if (!seasons.length) {
            const t = await tmdbGet(`/tv/${tmdbId}`).catch(() => null);
            seasons = ((t && t.seasons) || []).map((x) => x.season_number).filter((n) => n > 0);
          }
          if (!seasons.length) throw new HttpError(400, 'Aucune saison à télécharger');
        }
        const open = (x) => x.type === type && x.tmdbId === tmdbId && [RequestStatus.PENDING, RequestStatus.APPROVED, RequestStatus.FAILED].includes(x.status);
        let r = requests.find((x) => open(x) && (type === 'movie' || JSON.stringify([...(x.seasons || [])].sort()) === JSON.stringify([...seasons].sort())));
        if (r && r.via === 'secour' && r.secour && ['queued', 'running'].includes(r.secour.state)) return send(res, 200, { request: r, already: true });
        const isNew = !r;
        if (!r) {
          r = {
            id: `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`,
            type,
            tmdbId,
            tvdbId: type === 'tv' && Number(b.tvdbId) ? Number(b.tvdbId) : undefined,
            title: String(b.title || '').slice(0, 200),
            year: b.year ? String(b.year).slice(0, 4) : undefined,
            poster: typeof b.poster === 'string' && /^https:\/\//.test(b.poster) ? b.poster : undefined,
            backdrop: typeof b.backdrop === 'string' && /^https:\/\//.test(b.backdrop) ? b.backdrop : undefined,
            seasons,
            status: RequestStatus.APPROVED,
            requestedBy: { id: user.id, name: user.name },
            createdAt: new Date().toISOString(),
          };
          requests.unshift(r);
        }
        r.modifiedBy = { id: user.id, name: user.name };
        r.modifiedAt = new Date().toISOString();
        try {
          startSecour(r, `téléchargement direct par ${user.name}${b.source ? ` · ${String(b.source).slice(0, 60)}` : ''}`, { source: b.source, quality: b.quality, pick: type === 'movie' && b.pick && typeof b.pick === 'object' ? b.pick : undefined });
        } catch (e) {
          if (isNew) requests.splice(requests.indexOf(r), 1); // pas de demande fantôme si Lumio Secour n'est pas prêt
          throw e;
        }
        library = null;
        return send(res, 201, { request: r });
      }
      // Admin : passer une demande par le groupe de secours à la main
      const viaSec = p.match(/^\/api\/secour\/requests\/([\w-]+)$/);
      if (req.method === 'POST' && viaSec) {
        const r = requests.find((x) => x.id === viaSec[1]);
        if (!r) throw new HttpError(404, 'Demande introuvable');
        if (r.status === RequestStatus.DECLINED || r.status === RequestStatus.COMPLETED) throw new HttpError(409, 'Cette demande est close.');
        startSecour(r, `lancé à la main par ${user.name}`);
        return send(res, 200, { request: r });
      }
      // Réglages du fork (sources, TMDB, cache…) : relayés tels quels, la clé Lumio Secour reste ici
      if (req.method === 'GET' && p === '/api/secour/settings') return send(res, 200, await secour('/lumio/settings', { timeout: 15000 }));
      if (req.method === 'PUT' && p === '/api/secour/settings') {
        const b = await readBody(req);
        return send(res, 200, await secour('/lumio/settings', { method: 'PUT', body: { updates: b.updates || {} }, timeout: 15000 }));
      }
      const secSet = p.match(/^\/api\/secour\/settings\/([A-Z0-9_]+)$/);
      if (req.method === 'DELETE' && secSet) return send(res, 200, await secour(`/lumio/settings/${secSet[1]}`, { method: 'DELETE', timeout: 15000 }));
      if (req.method === 'GET' && p === '/api/secour/health') {
        return send(res, 200, await secour(`/lumio/health${q.get('refresh') ? '?refresh=true' : ''}`, { timeout: 60000 }));
      }
      if (req.method === 'GET' && p === '/api/secour/links') {
        const type = q.get('type') === 'tv' || q.get('type') === 'series' ? 'series' : 'movie';
        let imdb = String(q.get('imdb') || '');
        if (!/^tt\d+$/.test(imdb) && q.get('tmdbId')) {
          const ext = await tmdbGet(`/${type === 'series' ? 'tv' : 'movie'}/${Number(q.get('tmdbId'))}/external_ids`).catch(() => null);
          imdb = (ext && ext.imdb_id) || '';
        }
        if (!/^tt\d+$/.test(imdb)) throw new HttpError(400, 'Identifiant IMDb introuvable pour ce titre');
        const qs = new URLSearchParams({ imdb, type });
        if (type === 'series') {
          qs.set('season', String(Number(q.get('season')) || 1));
          qs.set('episode', String(Number(q.get('episode')) || 1));
        }
        return send(res, 200, await secour(`/lumio/links?${qs}`, { timeout: 90000 }));
      }
      if (req.method === 'POST' && p === '/api/secour/download') {
        if (!secourDebridKey() && !torboxKey()) throw new HttpError(400, `Clé ${secourServiceName()} non configurée (Lumio Secour)`);
        const b = await readBody(req);
        const link = String(b.link || '').trim();
        if (!/^https?:\/\//.test(link)) throw new HttpError(400, 'Lien invalide');
        safePath(b.root, b.folder || '');
        const job = { id: crypto.randomBytes(5).toString('hex'), link, root: b.root, folder: b.folder || '', status: 'queued',
          name: String(b.name || '').slice(0, 200), size: Number(b.sizeBytes) || 0, done: 0, speed: 0, token: user.token,
          createdAt: new Date().toISOString(),
          secour: pick(b, ['link', 'hoster', 'source', 'season', 'episode', 'type']) };
        job.secour.link = link;
        downloads.push(job);
        runDownload(job);
        return send(res, 201, { download: publicJob(job) });
      }
      return send(res, 404, { error: 'introuvable' });
    }

    // ——— Admin : utilisateurs (droits, quotas) ———
    if (req.method === 'GET' && p === '/api/admin/users') {
      requireAdmin(user);
      const r = await fetch(`${JELLYFIN_URL}/Users`, { headers: jfHeaders(user.token) });
      if (!r.ok) throw new HttpError(502, `Jellyfin : HTTP ${r.status}`);
      const list = await r.json();
      return send(res, 200, {
        settings: settings(),
        users: list.map((u) => {
          const fake = { id: u.Id, name: u.Name, admin: Boolean(u.Policy && u.Policy.IsAdministrator) };
          return {
            id: u.Id,
            name: u.Name,
            admin: fake.admin,
            permissions: permissionsOf(fake),
            custom: userPrefs[u.Id] || {},
            quota: quotaOf(fake),
            requestCount: requests.filter((x) => x.requestedBy.id === u.Id).length,
          };
        }),
      });
    }
    const userEdit = p.match(/^\/api\/admin\/users\/([\w-]+)$/);
    if (req.method === 'PUT' && userEdit) {
      requireAdmin(user);
      const b = await readBody(req);
      const cur = { ...(userPrefs[userEdit[1]] || {}) };
      for (const k of ['autoApprove', 'movieQuotaLimit', 'movieQuotaDays', 'tvQuotaLimit', 'tvQuotaDays']) {
        if (b[k] === null) delete cur[k];
        else if (b[k] !== undefined) cur[k] = k === 'autoApprove' ? Boolean(b[k]) : Math.max(0, Number(b[k]) || 0);
      }
      userPrefs[userEdit[1]] = cur;
      saveUsers();
      return send(res, 200, cur);
    }
    if (req.method === 'PUT' && p === '/api/admin/settings') {
      requireAdmin(user);
      const b = await readBody(req);
      if (b.defaultAutoApprove !== undefined) config.defaultAutoApprove = Boolean(b.defaultAutoApprove);
      if (b.usersSeeAllRequests !== undefined) config.usersSeeAllRequests = Boolean(b.usersSeeAllRequests);
      if (b.ntfyEnabled !== undefined) config.ntfyEnabled = Boolean(b.ntfyEnabled);
      if (typeof b.lockedProfile === 'string') config.lockedProfile = b.lockedProfile.trim();
      if (typeof b.lockedProfileSonarr === 'string') config.lockedProfileSonarr = b.lockedProfileSonarr.trim();
      if (b.newNtfyTopic) config.ntfyTopic = `lumio-${crypto.randomBytes(8).toString('hex')}`;
      if (b.tvQuotaUnit === 'series' || b.tvQuotaUnit === 'seasons') config.tvQuotaUnit = b.tvQuotaUnit;
      for (const k of ['defaultMovieQuotaLimit', 'defaultMovieQuotaDays', 'defaultTvQuotaLimit', 'defaultTvQuotaDays'])
        if (b[k] !== undefined) config[k] = Math.max(0, Number(b[k]) || 0);
      saveConfig();
      return send(res, 200, settings());
    }

    if (req.method === 'POST' && p === '/api/admin/notify-test') {
      requireAdmin(user);
      await notify({ title: 'Lumio', message: 'Les notifications fonctionnent ✅', tags: ['white_check_mark'] });
      return send(res, 200, { ok: true, topic: ntfyTopic() });
    }

    // ——— Admin : config Radarr / Sonarr envoyée depuis l'appli ———
    if (req.method === 'POST' && p === '/api/admin/arr') {
      requireAdmin(user);
      const b = await readBody(req);
      if (b.radarr) config.radarr = pick(b.radarr, ['url', 'apiKey', 'qualityProfileId', 'rootFolderPath', 'minimumAvailability', 'searchOnAdd']);
      if (b.sonarr) config.sonarr = pick(b.sonarr, ['url', 'apiKey', 'qualityProfileId', 'languageProfileId', 'rootFolderPath', 'seasonFolder', 'searchOnAdd']);
      delete config.alldebrid;
      saveConfig();
      library = null;
      return send(res, 200, await status());
    }

    return send(res, 404, { error: 'introuvable' });
  } catch (e) {
    const code = (e && e.status) || 400;
    return send(res, code, { error: String((e && e.message) || e) });
  }
});

// ——— Ballon Libre : relais du coop en ligne (WebSocket /api/foot/ws, sans compte) ———
// L'hôte fait tourner le match sur son appareil ; le serveur ne garde rien et ne fait que transmettre, par salon de 2 à 4.
const FOOT_MAX_ROOMS = 30, FOOT_MAX_MSG = 24 * 1024, FOOT_MAX_CONN = 120;
const footRooms = new Map();
let footConns = 0;
function footFrame(data, op) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const h = b.length < 126 ? Buffer.from([0x80 | op, b.length]) : Buffer.from([0x80 | op, 126, b.length >> 8, b.length & 255]);
  return Buffer.concat([h, b]);
}
function footSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket' || footConns >= FOOT_MAX_CONN) return socket.destroy();
  footConns++;
  const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.setTimeout(0);
  const c = { room: null, id: 0, alive: true, count: 0 };
  let buf = Buffer.alloc(0), parts = [], partOp = 0, partLen = 0, closed = false;
  // Un appareil trop lent saute des images au lieu d'accumuler du retard
  c.send = (data, op = 1) => { if (!closed && (op !== 2 || socket.writableLength < 120_000)) socket.write(footFrame(data, op)); };
  c.json = (o) => c.send(JSON.stringify(o));
  const end = () => {
    if (closed) return;
    closed = true; footConns--; clearInterval(beat); clearTimeout(idle);
    const r = c.room;
    if (r) {
      if (r.host === c) { footRooms.delete(r.code); for (const p of r.peers.values()) { p.json({ t: 'fin' }); p.room = null; } }
      else if (r.peers.delete(c.id)) r.host.json({ t: 'bye', id: c.id });
      c.room = null;
    }
    socket.destroy();
  };
  const beat = setInterval(() => { if (!c.alive) return end(); c.alive = false; c.count = 0; socket.write(footFrame('', 9)); }, 20_000);
  const idle = setTimeout(() => { if (!c.room) end(); }, 15_000);
  const text = (s) => {
    const r = c.room;
    if (!r) {
      const m = JSON.parse(s);
      if (m.t === 'host') {
        if (footRooms.size >= FOOT_MAX_ROOMS) return c.json({ t: 'err', e: 'trop' });
        const abc = 'ABCDEFGHJKLMNPRSTUVWXZ'; let code;
        do code = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join(''); while (footRooms.has(code));
        c.room = { code, host: c, peers: new Map(), next: 1 }; footRooms.set(code, c.room);
        return c.json({ t: 'room', code });
      }
      if (m.t === 'join') {
        const x = footRooms.get(String(m.code || '').toUpperCase());
        if (!x) return c.json({ t: 'err', e: 'code' });
        if (x.peers.size >= 3) return c.json({ t: 'err', e: 'plein' });
        c.room = x; c.id = x.next++; x.peers.set(c.id, c);
        return c.json({ t: 'joined', code: x.code, id: c.id });
      }
      return;
    }
    if (r.host === c) {
      const one = /^@(\d{1,6}) /.exec(s);
      if (one) return r.peers.get(Number(one[1]))?.send(s.slice(one[0].length));
      for (const p of r.peers.values()) p.send(s);
    } else { JSON.parse(s); r.host.send(`{"t":"m","id":${c.id},"d":${s}}`); }
  };
  socket.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    try {
      while (buf.length >= 2) {
        const fin = buf[0] & 0x80, op = buf[0] & 15, masked = buf[1] & 0x80; let len = buf[1] & 127, o = 2;
        if (!masked || len === 127) return end();
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); o = 4; }
        if (len + partLen > FOOT_MAX_MSG) return end();
        if (buf.length < o + 4 + len) return;
        const mask = buf.subarray(o, o + 4), body = Buffer.from(buf.subarray(o + 4, o + 4 + len)); for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
        buf = buf.subarray(o + 4 + len); c.alive = true;
        if (op === 8) return end();
        if (op === 9) { socket.write(footFrame(body, 10)); continue; }
        if (op === 10) continue;
        if (++c.count > 4000) return end(); // 200 messages par seconde au plus
        if (op) partOp = op; parts.push(body); partLen += len;
        if (!fin) continue;
        const all = parts.length > 1 ? Buffer.concat(parts) : parts[0]; parts = []; partLen = 0;
        if (partOp === 1) text(all.toString('utf8'));
        else if (partOp === 2 && c.room?.host === c) for (const p of c.room.peers.values()) p.send(all, 2);
      }
    } catch { end(); }
  });
  socket.on('error', end); socket.on('close', end); socket.on('end', end);
  if (head?.length) socket.emit('data', head);
}
server.on('upgrade', (req, socket, head) => {
  if ((req.url || '').split('?')[0] === '/api/foot/ws') return footSocket(req, socket, head);
  socket.destroy();
});

server.listen(PORT, () => console.log(`Serveur Lumio ${VERSION} sur le port ${PORT} (Jellyfin : ${JELLYFIN_URL})`));

// Lumio Secour intégré (installé tout seul si l'image n'a pas Python), puis reprise des demandes interrompues
if (secourEmbedded()) startEmbeddedSecour();
installSecourEngine();
for (const r of requests)
  if (r.via === 'secour' && r.status === RequestStatus.APPROVED && r.secour && ['queued', 'running'].includes(r.secour.state)) secourQueue.push(r.id);
if (secourQueue.length) setTimeout(runSecourQueue, 20_000);

