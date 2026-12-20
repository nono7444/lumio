// À la maison, la Live TV est lue directement sur le serveur (192.168.x.x) au lieu de passer par internet
// et le tunnel Cloudflare (partagé avec les spectateurs à distance). Le serveur donne son adresse locale
// dans /health ; on vérifie qu'elle répond (seulement possible à la maison).
// Chaînes relayées (/api/iptv/r/), abonnement perso par le VPN (/api/iptv/v/), lectures relayées (/watch/s/)
const MARKS = ['/api/iptv/', '/watch/s/'];
let cache: { pub: string; lan: string | null; at: number } | null = null;

async function getJson(url: string, ms: number): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Lien de chaîne relayée par le serveur → même lien en adresse locale si on est à la maison. */
export async function lanRewrite(url: string): Promise<string> {
  const i = MARKS.map((m) => url.indexOf(m)).find((x) => x > 0) ?? -1;
  if (i <= 0) return url;
  const pub = url.slice(0, i);
  if (/^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(pub)) return url;
  let lan: string | null;
  if (cache && cache.pub === pub && Date.now() - cache.at < 5 * 60_000) lan = cache.lan;
  else {
    const h = await getJson(`${pub}/health`, 4000);
    const adv = typeof h?.lan === 'string' && h.lan.startsWith('http://') ? h.lan.replace(/\/$/, '') : null;
    const ok = adv ? await getJson(`${adv}/health`, 1500) : null;
    lan = ok?.ok ? adv : null;
    cache = { pub, lan, at: Date.now() };
  }
  return lan ? lan + url.slice(i) : url;
}
