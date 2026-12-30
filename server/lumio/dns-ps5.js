// DNS de la PS5 (conteneur « dns-ps5 », adresse 192.168.1.72) : bloque les adresses de la liste, transmet le reste à Internet.
// Liste utilisée : /etat/liste.txt si Lumio en a posé une (et qu'elle est saine), sinon /app/liste.txt.
// Écrit /etat/etat.json toutes les 10 s : Lumio y lit s'il est allumé et ce qu'il a bloqué.
const dgram = require('dgram'), net = require('net'), fs = require('fs'), path = require('path');
const PORT = Number(process.env.PORT || 53), UP = (process.env.UPSTREAM || '1.1.1.1,9.9.9.9').split(',');
const DIR = process.env.ETAT || '/etat', OWN = path.join(__dirname, 'liste.txt'), GIVEN = path.join(DIR, 'liste.txt'), STATE = path.join(DIR, 'etat.json');
const rx = (m) => new RegExp('^' + m.toLowerCase().split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
// Mises à jour de la console : bloquées quoi qu'il arrive, même si une liste est vide, abîmée ou les autorise
const CORE = ['update.playstation.net', '*.update.playstation.net', '*.update.playstation.net.*'].map(rx);
let rules = { allow: [], block: [], from: '' }, sig = '';
const make = (file) => {
  const l = fs.readFileSync(file, 'utf8').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  const r = { allow: l.filter((x) => x[0] === '+').map((x) => rx(x.slice(1))), block: l.filter((x) => x[0] !== '+').map(rx), from: file === GIVEN ? 'lumio' : 'origine' };
  const hit = (n) => !r.allow.some((x) => x.test(n)) && r.block.some((x) => x.test(n));
  if (!r.block.length || ['example.com', 'www.google.com', 'github.com'].some(hit)) throw new Error('liste refusée');
  return r;
};
function reload() {
  let s = 'origine';
  try { const st = fs.statSync(GIVEN); s = `${st.mtimeMs}:${st.size}`; } catch {}
  if (s === sig) return;
  sig = s;
  for (const f of s === 'origine' ? [OWN] : [GIVEN, OWN]) {
    try { rules = make(f); console.log(`Liste ${rules.from} : ${rules.block.length} règles, ${rules.allow.length} exceptions`); return; } catch (e) { console.log(`${f} : ${e.message}`); }
  }
}
reload();
const blocked = (n) => CORE.some((r) => r.test(n)) || (!rules.allow.some((r) => r.test(n)) && rules.block.some((r) => r.test(n)));

// Journal : une ligne par adresse (nombre de demandes, dernière fois), gardé après un redémarrage
const started = Date.now(), log = new Map();
let days = {}, test = null, lastClient = 0;
try {
  const old = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  for (const e of old.log || []) if (e && typeof e.name === 'string') log.set(e.name, e);
  days = old.days || {}; lastClient = old.lastClient || 0;
} catch {}
const dayOf = () => new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
function note(name, b) {
  const now = Date.now(), e = log.get(name) || { name, count: 0, first: now };
  Object.assign(e, { blocked: b, last: now, count: e.count + 1 });
  log.set(name, e); lastClient = now;
  const d = (days[dayOf()] ||= { blocked: 0, allowed: 0 }); d[b ? 'blocked' : 'allowed']++;
  if (log.size > 600) for (const x of [...log.values()].sort((p, q) => p.last - q.last).slice(0, 200)) log.delete(x.name);
}
function save() {
  for (const k of Object.keys(days).sort().slice(0, -14)) delete days[k];
  const out = { at: Date.now(), started, rules: rules.block.length, exceptions: rules.allow.length, from: rules.from, test, lastClient, days, log: [...log.values()].sort((a, b) => b.last - a.last).slice(0, 400) };
  try { fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(out)); fs.renameSync(`${STATE}.tmp`, STATE); } catch (e) { if (!save.said) console.log(`État non enregistré : ${e.message}`); save.said = true; }
}

function question(m) {
  if (m.length < 17 || (m[2] & 0x80) || m.readUInt16BE(4) !== 1) return null;
  let i = 12; const parts = [];
  while (m[i]) { const n = m[i]; if (n > 63 || i + 1 + n >= m.length) return null; parts.push(m.toString('latin1', i + 1, i + 1 + n)); i += n + 1; }
  if (i + 5 > m.length) return null;
  return { name: parts.join('.').toLowerCase(), type: m.readUInt16BE(i + 1), end: i + 5 };
}
function reply(m, q, rcode) {
  const h = Buffer.from(m.subarray(0, q ? q.end : 12)), a = !rcode && q.type === 1;
  h[2] = 0x80 | (m[2] & 0x79); h[3] = 0x80 | (rcode || 0);
  h.writeUInt16BE(q ? 1 : 0, 4); h.writeUInt16BE(a ? 1 : 0, 6); h.writeUInt32BE(0, 8);
  return a ? Buffer.concat([h, Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 0, 0, 0, 0])]) : h; // 0.0.0.0
}
const askUdp = (m, ip, port = 53) => new Promise((ok, no) => {
  const s = dgram.createSocket('udp4'), t = setTimeout(() => end(new Error('délai')), 2500);
  const end = (e, r) => { clearTimeout(t); try { s.close(); } catch {} e ? no(e) : ok(r); };
  s.on('error', end); s.on('message', (r) => r.length > 11 && r.readUInt16BE(0) === m.readUInt16BE(0) && end(null, r));
  s.connect(port, ip, () => s.send(m, (e) => e && end(e)));
});
const frame = (m) => { const l = Buffer.alloc(2); l.writeUInt16BE(m.length); return Buffer.concat([l, m]); };
const askTcp = (m, ip) => new Promise((ok, no) => {
  const s = net.connect(53, ip); let b = Buffer.alloc(0); s.setTimeout(4000, () => s.destroy(new Error('délai'))); s.on('error', no); s.on('close', () => no(new Error('fermé')));
  s.on('connect', () => s.write(frame(m))); s.on('data', (d) => { b = Buffer.concat([b, d]); if (b.length > 1 && b.length >= 2 + b.readUInt16BE(0)) { ok(b.subarray(2, 2 + b.readUInt16BE(0))); s.destroy(); } });
});
async function answer(m, ask, from) {
  if (m.length < 12) return null;
  const q = question(m); if (!q) return m[2] & 0x80 ? null : reply(m, null, 1);
  const b = blocked(q.name);
  if (!/^(::ffff:)?127\./.test(from || '')) note(q.name, b); // ses propres vérifications ne comptent pas
  if (b) return reply(m, q);
  for (const ip of UP) { try { return await ask(m, ip); } catch {} }
  return reply(m, q, 2);
}

// Vérification réelle, chaque minute : le blocage répond 0.0.0.0 et un site normal répond une vraie adresse
async function lookup(name) {
  const m = Buffer.concat([Buffer.from([Math.random() * 256, Math.random() * 256, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...name.split('.').map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])), Buffer.from([0, 0, 1, 0, 1])]);
  const r = await askUdp(m, '127.0.0.1', PORT);
  if ((r[3] & 15) || !r.readUInt16BE(6)) return null;
  return [...r.subarray(-4)].join('.');
}
async function check() {
  const t = { at: Date.now(), block: false, internet: false };
  try { t.block = (await lookup('ps5.update.playstation.net')) === '0.0.0.0'; } catch {}
  for (const n of ['example.com', 'github.com']) if (!t.internet) try { const a = await lookup(n); t.internet = !!a && a !== '0.0.0.0'; } catch {}
  test = t; save();
}

const udp = dgram.createSocket('udp4');
udp.on('message', (m, c) => answer(m, askUdp, c.address).then((r) => r && udp.send(r, c.port, c.address, () => {})).catch(() => {}));
udp.on('error', (e) => { console.log(e.message); process.exit(1); });
udp.bind(PORT, '0.0.0.0', () => { console.log('DNS PS5 prêt'); check(); });
net.createServer((s) => {
  const from = s.remoteAddress; let b = Buffer.alloc(0); s.setTimeout(10000, () => s.destroy()); s.on('error', () => {});
  s.on('data', (d) => { b = Buffer.concat([b, d]); if (b.length > 8192) return s.destroy(); while (b.length > 1 && b.length >= 2 + b.readUInt16BE(0)) { const n = b.readUInt16BE(0), m = b.subarray(2, 2 + n); b = b.subarray(2 + n); answer(m, askTcp, from).then((r) => r && s.write(frame(r))).catch(() => {}); } });
}).listen(PORT, '0.0.0.0');
setInterval(() => { reload(); save(); }, 10e3);
setInterval(check, 60e3);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { save(); process.exit(0); });
