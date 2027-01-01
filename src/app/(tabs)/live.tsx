// Onglet Live TV (inspiré d'IPTV Deck) : en tête les matchs en direct, puis les chaînes favorites, puis la liste.
// Les variantes d'une chaîne (4K, FHD, HD…) sont réunies en une seule ligne, avec la qualité au choix.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button, ScreenTitle, SegChip, tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { LiveDeck } from '@/components/live-deck';
import { S, StageBackground } from '@/components/stage';
import { C, R, TAB_SPACE } from '@/constants/theme';
import {
  channelStreams,
  COUNTRIES,
  countryOf,
  defaultVariant,
  FRENCH,
  loadChannels,
  mergeVariants,
  THEMES,
  themeOf,
  type Channel,
  type ChannelVariant,
  type MergedChannel,
  type Theme,
  syncLiveSources,
} from '@/lib/live';
import { cachedMatches, favSide, loadMatches, sportIcon, type Match } from '@/lib/matches';
import { serverCall } from '@/lib/chat';
import { isManager, useSettings, type LiveSource } from '@/lib/settings';

const ALL = 'Tous les groupes';
type ThemeFilter = 'all' | 'fav' | Theme;

function Logo({ uri, name, style }: { uri?: string; name: string; style: object }) {
  const [broken, setBroken] = useState(false);
  return (
    <View style={[styles.logoBox, style]}>
      {uri && !broken ? (
        <Image source={uri} style={styles.logo} contentFit="contain" transition={150} onError={() => setBroken(true)} recyclingKey={uri} />
      ) : (
        <Text style={styles.initials} numberOfLines={2}>
          {name.slice(0, 12)}
        </Text>
      )}
    </View>
  );
}

/** Pastilles de qualité : toucher une pastille lance cette version-là. */
function Qualities({ e, onPlay }: { e: MergedChannel; onPlay: (v: ChannelVariant) => void }) {
  if (e.variants.length < 2 && !e.variants[0]?.quality) return null;
  const def = defaultVariant(e);
  return (
    <View style={styles.qRow}>
      {e.variants.slice(0, 5).map((v) => (
        <Pressable
          key={v.ch.key}
          onPress={() => onPlay(v)}
          hitSlop={4}
          style={[styles.q, v === def && styles.qOn, v.quality === '4K' && styles.q4k]}
          accessibilityLabel={`Regarder en ${v.quality || 'qualité standard'}`}>
          <Text style={[styles.qText, v === def && { color: '#000' }]}>{v.quality || 'STD'}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** Programme TV du serveur Lumio (guide de la catégorie affichée). */
type Prog = { start: number; end: number; title: string; desc?: string; img?: string };
const guideKey = (n: string) =>
  n
    .toLowerCase()
    .replace(/\s*(?:[·|]|\s-)\s*(8k|4k|uhd|fhd|hd|sd|hevc|h265|raw|1080p?|720p?)\s*$/i, '')
    .replace(/^\s*fr\s*[-:|]\s*/, '')
    .replace(/[^a-z0-9+]/g, '');
const hhmm = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

/** Icône ronde d'une catégorie, d'après son nom. */
function catIcon(name: string): keyof typeof Ionicons.glyphMap {
  const n = name.toLowerCase();
  if (name === 'Favoris') return 'star';
  if (name === ALL) return 'apps';
  if (/4k|uhd/.test(n)) return 'sparkles';
  if (/sport|foot|ligue/.test(n)) return 'football';
  if (/info|news|actu/.test(n)) return 'newspaper';
  if (/cin[ée]|film/.test(n)) return 'film';
  if (/s[ée]rie/.test(n)) return 'albums';
  if (/jeunesse|enfant|kid|dessin/.test(n)) return 'happy';
  if (/doc|d[ée]couverte|nature/.test(n)) return 'leaf';
  if (/musique|music/.test(n)) return 'musical-notes';
  if (/monde|inter|world/.test(n)) return 'globe';
  return 'tv';
}

/** Rail des catégories : icône ronde, nom ; la catégorie choisie en grand avec son nombre de chaînes. */
function CategoryRail({ items, selected, onSelect }: { items: { id: string; label: string; count: number }[]; selected: string; onSelect: (id: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.rail}>
      {items.map((it) => {
        const on = it.id === selected;
        return (
          <Pressable key={it.id} onPress={() => (tap(), onSelect(it.id))} style={[styles.railItem, on && styles.railItemOn]} accessibilityLabel={it.label}>
            <View style={[styles.railIcon, on && styles.railIconOn]}>
              <Ionicons name={catIcon(it.id)} size={on ? 20 : 17} color={on ? '#000' : 'rgba(255,255,255,0.7)'} />
            </View>
            <View>
              <Text style={[styles.railLabel, on && styles.railLabelOn]} numberOfLines={1}>
                {it.label}
              </Text>
              {on ? <Text style={styles.railCount}>{it.count} chaîne{it.count > 1 ? 's' : ''}</Text> : null}
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** Téléphone : carte d'une chaîne (logo, nom, programme en cours, qualités, progression). */
function ChannelRow({ e, fav, busy, now, onPlay, onLong }: { e: MergedChannel; fav: boolean; busy: boolean; now?: Prog | null; onPlay: (v?: ChannelVariant) => void; onLong: () => void }) {
  const t = Date.now();
  const f = now ? Math.min(1, Math.max(0, (t - now.start) / Math.max(1, now.end - now.start))) : 0;
  return (
    <Pressable onPress={() => onPlay()} onLongPress={onLong} style={({ pressed }) => [styles.card, pressed && { backgroundColor: C.surfaceHigh }]}>
      <Logo uri={e.logo} name={e.name} style={styles.cardLogo} />
      <View style={{ flex: 1, gap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={[styles.rowName, { flex: 1 }]} numberOfLines={1}>
            {e.name}
          </Text>
          {busy ? <ActivityIndicator color={C.text} /> : fav ? <Ionicons name="star" size={15} color="#FF8A3D" /> : null}
        </View>
        <Text style={styles.cardProg} numberOfLines={1}>
          {now ? `${now.title} · ${hhmm(now.start)}–${hhmm(now.end)}` : 'Pas de programme annoncé'}
        </Text>
        {now ? (
          <View style={styles.cardBar}>
            <View style={{ width: `${f * 100}%`, height: '100%', backgroundColor: '#fff', borderRadius: 2 }} />
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Qualities e={e} onPlay={onPlay} />
          {now ? (
            <View style={styles.epg}>
              <Text style={styles.epgText}>EPG</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

/** Tablette / TV : tuile (logo, nom, qualités). */
function ChannelTile({ e, width, fav, busy, onPlay, onLong }: { e: MergedChannel; width: number; fav: boolean; busy: boolean; onPlay: (v?: ChannelVariant) => void; onLong: () => void }) {
  return (
    <Pressable onPress={() => onPlay()} onLongPress={onLong} style={({ pressed }) => [{ width, opacity: pressed ? 0.7 : 1 }]}>
      <View>
        <Logo uri={e.logo} name={e.name} style={{ height: Math.round(width * 0.62) }} />
        {fav ? <Ionicons name="star" size={13} color={C.warning} style={styles.star} /> : null}
        {busy ? <ActivityIndicator color="#fff" style={StyleSheet.absoluteFill} /> : null}
      </View>
      <Text style={styles.chName} numberOfLines={1}>
        {e.name}
      </Text>
      <Qualities e={e} onPlay={onPlay} />
    </Pressable>
  );
}

/** Carte d'un match en direct (rangée du haut) : score, équipes, et la chaîne qui le diffuse. */
function LiveMatchCard({ m, fav, onPress }: { m: Match; fav: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.mCard, fav && styles.mCardFav, pressed && { opacity: 0.8 }]}>
      <View style={styles.mTop}>
        <Text style={[styles.mState, m.live && { color: C.danger }]}>{m.live ? `● ${m.clock || 'DIRECT'}` : m.hour}</Text>
        <Text style={styles.mComp} numberOfLines={1}>
          {fav ? '★ ' : ''}
          {sportIcon(m.sport)} {m.comp || m.sport}
        </Text>
      </View>
      {m.home ? (
        <View style={{ gap: 4 }}>
          {[
            [m.home, m.homeLogo, m.score?.split(/\s*[-/]\s*/)[0]],
            [m.away, m.awayLogo, m.score?.split(/\s*[-/]\s*/)[1]],
          ].map(([n, logo, sc], i) => (
            <View key={i} style={styles.mTeam}>
              {logo ? <Image source={{ uri: logo }} style={styles.crest} contentFit="contain" /> : <View style={styles.crest} />}
              <Text style={styles.mName} numberOfLines={1}>
                {n}
              </Text>
              {sc != null && m.live ? <Text style={styles.mScore}>{sc}</Text> : null}
            </View>
          ))}
        </View>
      ) : (
        <Text style={[styles.mName, { flex: 0 }]} numberOfLines={2}>
          {m.title}
        </Text>
      )}
      <Text style={styles.mChan} numberOfLines={1}>
        ▶ {m.channels[0]?.name ?? 'Chaîne'}
        {m.channels.length > 1 ? ` +${m.channels.length - 1}` : ''}
      </Text>
    </Pressable>
  );
}

export default function Live() {
  const { settings, update } = useSettings();
  // Lumio TV : les sources suivent sur la TV (via le serveur Lumio)
  useEffect(() => syncLiveSources(settings), [settings.liveSources, settings.chatUrl, settings.jellyfin?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  // Source IPTV du serveur Lumio (configurée par l'admin, flux relayé par le serveur et son VPN)
  const [relay, setRelay] = useState<LiveSource | null>(null);
  useEffect(() => {
    if (!settings.chatUrl || !settings.jellyfin) return;
    serverCall<{ source: LiveSource | null }>(settings, '/api/iptv/relay/source')
      .then((r) => setRelay(r.source))
      .catch(() => {});
  }, [settings.chatUrl, settings.jellyfin?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  // Sources « par le VPN du serveur » : on lit le lien que donne le serveur (liste et chaînes passent par son VPN)
  const [vpnUrls, setVpnUrls] = useState<Record<string, string>>({});
  // Abonnement ajouté par l'admin pour ce compte (onglet IPTV de Lumio Auto)
  const [managed, setManaged] = useState<LiveSource[]>([]);
  const vpnKey = settings.liveSources.filter((s) => s.vpn).map((s) => `${s.id}:${s.url}`).join('|');
  useEffect(() => {
    if (!settings.chatUrl || !settings.jellyfin) return;
    let alive = true;
    // Laisse le temps à la synchronisation des sources d'arriver au serveur
    const t = setTimeout(() => {
      serverCall<{ sources: LiveSource[] }>(settings, '/api/live/sources')
        .then((r) => {
          if (!alive) return;
          setVpnUrls(Object.fromEntries(r.sources.filter((s) => s.vpn).map((s) => [s.id, s.url])));
          setManaged(r.sources.filter((s) => (s as LiveSource & { managed?: boolean }).managed));
        })
        .catch(() => {});
    }, 800);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [vpnKey, settings.chatUrl, settings.jellyfin?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const sources = useMemo(() => {
    const mine = settings.liveSources.flatMap((s) => (s.vpn ? (vpnUrls[s.id] ? [{ ...s, url: vpnUrls[s.id] }] : []) : [s]));
    const all = [...managed, ...mine];
    return relay ? [relay, ...all] : all;
  }, [relay, settings.liveSources, vpnUrls, managed]);
  const [sourceId, setSourceId] = useState<string | null>(sources[0]?.id ?? null);
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [group, setGroup] = useState(ALL);
  const [theme, setTheme] = useState<ThemeFilter>('all');
  const lang = settings.liveLang || 'fr';
  const setLang = (l: string) => {
    tap();
    setGroup(ALL);
    update({ liveLang: l });
  };
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  // Matchs du jour (rangée « En direct ») : seulement avec le serveur Lumio
  const [matches, setMatches] = useState<Match[] | null>(cachedMatches());
  useEffect(() => {
    if (!settings.chatUrl || !settings.jellyfin) return;
    let alive = true;
    const go = () => loadMatches(settings).then((r) => alive && setMatches(r.list)).catch(() => {});
    go();
    const t = setInterval(go, 120_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [settings.chatUrl, settings.jellyfin?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const teams = settings.liveTeams ?? [];
  // En direct (avec une chaîne), puis les prochains matchs de mes équipes ; mes équipes d'abord
  const shelf = useMemo(() => {
    const list = (matches ?? []).filter((m) => !m.done && m.channels.length && (m.live || favSide(m, teams)));
    return list.sort((a, b) => Number(!!favSide(b, teams)) - Number(!!favSide(a, teams)) || Number(b.live) - Number(a.live) || a.start - b.start).slice(0, 12);
  }, [matches, teams]);

  const source = sources.find((s) => s.id === sourceId) ?? sources[0];
  // Source du serveur Lumio : déjà triée et rangée (Matchs du jour, Généralistes, 4K, Sport…), on garde ses catégories
  const fromServer = !!source?.id.startsWith('lumio-relay');

  // Liste déjà rangée par le serveur (la sienne ou l'abonnement d'un membre) : ses catégories, dans son ordre
  const tidy = fromServer || !!channels?.some((c) => c.group === 'Généralistes');

  const load = (force = false) => {
    if (!source) return;
    setError(null);
    if (force) setChannels(null);
    loadChannels(source, force)
      .then(setChannels)
      .catch((e) => {
        setChannels([]);
        setError(e?.message ?? String(e));
      });
  };

  useEffect(() => {
    setChannels(null);
    setGroup(ALL);
    setTheme('all');
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.id, source?.url]);

  const favs = useMemo(() => new Set(settings.liveFavorites), [settings.liveFavorites]);

  // Programme TV de la catégorie affichée (source du serveur) ; les catégories lues restent en mémoire
  const [guide, setGuide] = useState<Record<string, Prog[]>>({});

  // Classement de chaque chaîne (pays / langue, thème), calculé une fois par liste
  const tagged = useMemo(
    () => (channels ?? []).map((c) => ({ c, country: tidy ? 'FR' : countryOf(c), theme: themeOf(c) })),
    [channels, tidy]
  );

  // Langues présentes : Français d'abord, puis les pays les plus fournis
  const langs = useMemo(() => {
    const n = new Map<string, number>();
    for (const t of tagged) if (t.country && !FRENCH.has(t.country)) n.set(t.country, (n.get(t.country) ?? 0) + 1);
    const hasFr = tagged.some((t) => t.country && FRENCH.has(t.country));
    return [...(hasFr ? ['fr'] : []), 'all', ...[...n.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)];
  }, [tagged]);
  const effLang = langs.includes(lang) ? lang : langs[0] ?? 'all';

  const byLang = useMemo(
    () =>
      tagged.filter((t) =>
        effLang === 'all' ? true : effLang === 'fr' ? Boolean(t.country && FRENCH.has(t.country)) : t.country === effLang
      ),
    [tagged, effLang]
  );

  // Thèmes présents dans cette langue (avec leur nombre de chaînes)
  const themeCounts = useMemo(() => {
    const n = new Map<Theme, number>();
    for (const t of byLang) n.set(t.theme, (n.get(t.theme) ?? 0) + 1);
    return n;
  }, [byLang]);
  const hasFav = byLang.some((t) => favs.has(t.c.key));

  const byTheme = useMemo(
    () => byLang.filter((t) => (theme === 'all' ? true : theme === 'fav' ? favs.has(t.c.key) : t.theme === theme)),
    [byLang, theme, favs]
  );

  // Groupes d'origine de la liste, restreints à la langue et au thème choisis
  const groups = useMemo(() => {
    const g = new Map<string, number>();
    for (const t of byTheme) if (t.c.group && !/matchs du jour/i.test(t.c.group)) g.set(t.c.group, (g.get(t.c.group) ?? 0) + 1);
    return [ALL, ...(tidy ? [...g.keys()] : [...g.keys()].sort((a, b) => a.localeCompare(b, 'fr')))];
  }, [byTheme, tidy]);
  // Liste rangée par le serveur : on ouvre sur la première catégorie (Généralistes)
  useEffect(() => {
    if (tidy && group === ALL && groups.length > 1) setGroup(groups[1]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tidy, channels]);

  useEffect(() => {
    if (!source || !settings.chatUrl) return;
    const g = group === ALL || theme === 'fav' || /4k/i.test(group) ? 'Généralistes' : group;
    let alive = true;
    serverCall<{ channels: { name: string; progs?: Prog[] }[] }>(settings, `/api/iptv/guide?group=${encodeURIComponent(g)}${fromServer ? '' : '&src=perso'}`)
      .then((r) => {
        if (!alive) return;
        const add: Record<string, Prog[]> = {};
        for (const c of r.channels ?? []) if (c.name && c.progs?.length) add[guideKey(c.name)] = c.progs;
        setGuide((o) => ({ ...o, ...add }));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.id, fromServer, group, theme]);
  const nowOf = (name: string): Prog | null => {
    const list = guide[guideKey(name)];
    if (!list) return null;
    const t = Date.now();
    return list.find((p) => p.start <= t && p.end > t) ?? null;
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergeVariants(
      byTheme
        .filter((t) => !/matchs du jour/i.test(t.c.group ?? '') && (group === ALL || t.c.group === group) && (!q || t.c.name.toLowerCase().includes(q)))
        .map((t) => t.c)
    );
  }, [byTheme, group, query]);
  const isFav = (e: MergedChannel) => e.variants.some((v) => favs.has(v.ch.key));
  // Rangée des favoris (toutes catégories), variantes réunies
  const favRail = useMemo(
    () => (favs.size ? mergeVariants(tagged.filter((t) => favs.has(t.c.key)).map((t) => t.c)) : []),
    [tagged, favs]
  );

  const grid = width >= 700 || Platform.isTV;
  const cols = width >= 1000 ? 7 : width >= 700 ? 5 : 3;
  const gap = 12;
  const tileW = Math.floor((width - 32 - gap * (cols - 1)) / cols);

  const play = async (e: MergedChannel, chosen?: ChannelVariant) => {
    tap();
    const v = chosen ?? defaultVariant(e);
    setOpening(e.key);
    try {
      const [first, ...rest] = await channelStreams(v.ch);
      // Si cette version ne marche pas, le lecteur essaie les autres qualités de la chaîne
      const others = e.variants.filter((x) => x !== v && x.ch.url).map((x) => ({ uri: x.ch.url!, headers: x.ch.headers, label: `${e.name} · ${x.quality || 'STD'}` }));
      const alts = [...rest, ...others].slice(0, 15);
      router.push({
        pathname: '/player',
        params: {
          kind: 'url',
          uri: first.uri,
          title: e.name,
          subtitle: [v.quality, first.label ?? e.group ?? 'En direct'].filter(Boolean).join(' · '),
          headers: first.headers ? JSON.stringify(first.headers) : undefined,
          alts: alts.length ? JSON.stringify(alts) : undefined,
        },
      });
    } catch (err: any) {
      toast(err?.message ?? String(err), 'error');
    } finally {
      setOpening(null);
    }
  };

  const playMatch = (m: Match) => {
    tap();
    const c = m.channels[0];
    if (!c?.url) return toast('Chaîne indisponible', 'error');
    router.push({
      pathname: '/player',
      params: {
        kind: 'url',
        uri: c.url,
        title: m.title,
        subtitle: `${c.name} · ${m.live ? 'en direct' : m.hour}`,
        alts: m.channels.length > 1 ? JSON.stringify(m.channels.slice(1, 6).map((k) => ({ uri: k.url, label: k.name }))) : undefined,
      },
    });
  };

  const toggleFav = (e: MergedChannel) => {
    tap();
    const on = isFav(e);
    const keys = new Set(e.variants.map((v) => v.ch.key));
    update({
      liveFavorites: on ? settings.liveFavorites.filter((k) => !keys.has(k)) : [...settings.liveFavorites, defaultVariant(e).ch.key],
    });
    toast(on ? `${e.name} retirée des favoris` : `${e.name} ajoutée aux favoris`, 'info', 2000);
  };

  const header = (
    <View>
      <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
      <ScreenTitle title="Live TV" />
      {sources.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {sources.map((s) => (
            <SegChip key={s.id} label={s.name} on={s.id === source?.id} onPress={() => setSourceId(s.id)} />
          ))}
        </ScrollView>
      ) : null}
      {source ? (
        <>
          <View style={styles.search}>
            <Ionicons name="search" size={17} color={C.textDim} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Chercher une chaîne"
              placeholderTextColor={C.textFaint}
              style={styles.searchInput}
              autoCorrect={false}
              clearButtonMode="while-editing"
            />
          </View>
          {/* En direct : matchs en cours (et ceux de mes équipes), touche = regarder */}
          {shelf.length && !query ? (
            <View style={{ marginBottom: 14 }}>
              <View style={styles.secHead}>
                <Text style={styles.sec}>⚡ Sport en direct</Text>
                <Pressable onPress={() => router.navigate('/matches')} hitSlop={8}>
                  <Text style={styles.secLink}>Tous les matchs</Text>
                </Pressable>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingHorizontal: 16 }}>
                {shelf.map((m) => (
                  <LiveMatchCard key={m.id} m={m} fav={!!favSide(m, teams)} onPress={() => playMatch(m)} />
                ))}
              </ScrollView>
            </View>
          ) : null}
          {/* Favoris : logos, une touche pour regarder */}
          {favRail.length && !query ? (
            <View style={{ marginBottom: 14 }}>
              <View style={styles.secHead}>
                <Text style={styles.sec}>★ Mes chaînes</Text>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingHorizontal: 16 }}>
                {favRail.map((e) => (
                  <Pressable key={e.key} onPress={() => play(e)} onLongPress={() => toggleFav(e)} style={{ width: 96 }}>
                    <Logo uri={e.logo} name={e.name} style={{ height: 60 }} />
                    <Text style={styles.chName} numberOfLines={1}>
                      {e.name}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}
          {/* Langue / pays */}
          {langs.length > 1 && !fromServer ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
              {langs.map((l) => (
                <SegChip
                  key={l}
                  label={l === 'fr' ? '🇫🇷 Français' : l === 'all' ? '🌐 Toutes les langues' : `${COUNTRIES[l]?.flag ?? ''} ${COUNTRIES[l]?.label ?? l}`}
                  on={l === effLang}
                  onPress={() => setLang(l)}
                />
              ))}
            </ScrollView>
          ) : null}
          {/* Thème : sport, info, cinéma… (pas pour la source du serveur, déjà rangée par catégorie) */}
          {fromServer ? null : (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            <SegChip label="Tout" icon="apps" on={theme === 'all'} onPress={() => { setTheme('all'); setGroup(ALL); }} />
            {hasFav ? <SegChip label="Favoris" icon="star" on={theme === 'fav'} onPress={() => { setTheme('fav'); setGroup(ALL); }} /> : null}
            {THEMES.filter((t) => themeCounts.get(t.id)).map((t) => (
              <SegChip
                key={t.id}
                label={`${t.label} · ${themeCounts.get(t.id)}`}
                icon={t.icon as keyof typeof Ionicons.glyphMap}
                on={theme === t.id}
                onPress={() => {
                  setTheme(t.id);
                  setGroup(ALL);
                }}
              />
            ))}
          </ScrollView>
          )}
          {/* Groupes d'origine de la liste (affinage) ; source du serveur : ses catégories, dans son ordre */}
          {fromServer && groups.length > 2 ? (
            <CategoryRail
              items={[
                ...(hasFav ? [{ id: 'Favoris', label: 'Favoris', count: byLang.filter((t) => favs.has(t.c.key)).length }] : []),
                ...groups.map((g) => ({ id: g, label: g === ALL ? 'Tout' : g, count: g === ALL ? byTheme.length : byTheme.filter((t) => t.c.group === g).length })),
              ]}
              selected={theme === 'fav' ? 'Favoris' : group}
              onSelect={(id) => {
                if (id === 'Favoris') {
                  setTheme('fav');
                  setGroup(ALL);
                } else {
                  setTheme('all');
                  setGroup(id);
                }
              }}
            />
          ) : groups.length > 2 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
              {fromServer && hasFav ? (
                <SegChip label="Favoris" icon="star" on={theme === 'fav'} onPress={() => { setTheme('fav'); setGroup(ALL); }} />
              ) : null}
              {groups.map((g) => (
                <SegChip
                  key={g}
                  label={g === ALL && fromServer ? 'Tout' : g}
                  on={g === group && theme !== 'fav'}
                  onPress={() => {
                    setTheme('all');
                    setGroup(g);
                  }}
                />
              ))}
            </ScrollView>
          ) : null}
        </>
      ) : null}
    </View>
  );

  if (!source)
    return (
      <View style={{ flex: 1, backgroundColor: S.page, paddingTop: insets.top }}>
        <StageBackground />
        {header}
        <View style={styles.empty}>
          <Ionicons name="tv-outline" size={44} color={C.textFaint} />
          <Text style={styles.emptyTitle}>Aucune chaîne pour l’instant</Text>
          <Text style={styles.dim}>
            Ajoute ta liste IPTV (lien M3U ou compte Xtream Codes) ou un addon Stremio de chaînes en direct.
          </Text>
          <Button title="Ajouter une source" icon="add" onPress={() => router.push('/live-sources')} />
        </View>
      </View>
    );

  // Téléphone : la même page pour tout le monde (IPTV du serveur ou abonnement d'un membre), components/live-deck.tsx
  if (!Platform.isTV)
    return (
      <LiveDeck
        all={ALL}
        categories={[
          ...(hasFav ? [{ id: 'Favoris', label: 'Favoris', count: byLang.filter((t) => favs.has(t.c.key)).length }] : []),
          ...groups.map((g) => ({ id: g, label: g === ALL ? 'Tout' : g, count: g === ALL ? byTheme.length : byTheme.filter((t) => t.c.group === g).length })),
        ]}
        selectedCategory={theme === 'fav' ? 'Favoris' : group}
        onCategory={(id) => {
          if (id === 'Favoris') {
            setTheme('fav');
            setGroup(ALL);
          } else {
            setTheme('all');
            setGroup(id);
          }
        }}
        channels={shown}
        nowOf={nowOf}
        scheduleOf={(name) => guide[guideKey(name)] ?? []}
        isFav={isFav}
        opening={opening}
        onPlay={(e, v) => play(e, v)}
        onLong={toggleFav}
        onMatches={() => router.navigate('/matches')}
        loading={channels == null}
        error={error}
        onRetry={() => load(true)}
        sources={sources.map((s) => ({ id: s.id, label: s.name }))}
        selectedSource={source.id}
        onSource={setSourceId}
        langs={
          tidy
            ? []
            : langs.map((l) => ({
                id: l,
                label: l === 'fr' ? '🇫🇷 Français' : l === 'all' ? '🌐 Toutes les langues' : `${COUNTRIES[l]?.flag ?? ''} ${COUNTRIES[l]?.label ?? l}`,
              }))
        }
        selectedLang={effLang}
        onLang={setLang}
        query={query}
        onQuery={fromServer ? undefined : setQuery}
      />
    );

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <FlatList
        key={grid ? `g${cols}` : 'rows'}
        data={shown}
        numColumns={grid ? cols : 1}
        keyExtractor={(e) => e.key}
        ListHeaderComponent={header}
        contentContainerStyle={{ paddingTop: insets.top, paddingBottom: TAB_SPACE }}
        columnWrapperStyle={grid ? { gap, paddingHorizontal: 16, marginBottom: 14 } : undefined}
        initialNumToRender={24}
        windowSize={7}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        refreshControl={Platform.isTV ? undefined : <RefreshControl refreshing={false} onRefresh={() => load(true)} tintColor={C.text} />}
        renderItem={({ item }) =>
          grid ? (
            <ChannelTile e={item} width={tileW} fav={isFav(item)} busy={opening === item.key} onPlay={(v) => play(item, v)} onLong={() => toggleFav(item)} />
          ) : (
            <ChannelRow e={item} fav={isFav(item)} busy={opening === item.key} now={fromServer ? nowOf(item.name) : null} onPlay={(v) => play(item, v)} onLong={() => toggleFav(item)} />
          )
        }
        ListEmptyComponent={
          channels == null ? (
            <ActivityIndicator color={C.text} style={{ marginTop: 40 }} />
          ) : (
            <View style={styles.empty}>
              <Text style={styles.dim}>{error ?? (query ? 'Aucune chaîne ne correspond.' : 'Aucune chaîne dans ce groupe.')}</Text>
              {error ? <Button title="Réessayer" variant="secondary" onPress={() => load(true)} /> : null}
            </View>
          )
        }
        ListFooterComponent={
          channels?.length ? (
            <Text style={[styles.dim, { textAlign: 'center', marginTop: 6 }]}>
              {shown.length.toLocaleString('fr-FR')} chaîne{shown.length > 1 ? 's' : ''} · appui long pour les favoris · touche une qualité pour la choisir
            </Text>
          ) : null
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  headerBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  chips: { gap: 8, paddingHorizontal: 16, paddingBottom: 12 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 12,
    paddingHorizontal: 12,
    borderRadius: R.md,
    backgroundColor: C.surfaceHigh,
  },
  searchInput: { flex: 1, color: C.text, fontSize: 15, paddingVertical: 10 },
  logoBox: {
    borderRadius: R.md,
    backgroundColor: C.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 10,
  },
  logo: { width: '100%', height: '100%' },
  initials: { color: C.textDim, fontSize: 13, fontWeight: '700', textAlign: 'center' },
  star: { position: 'absolute', top: 6, right: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 8 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 14, marginHorizontal: 16, marginBottom: 10, padding: 10, borderRadius: 14, backgroundColor: C.surface },
  cardLogo: { width: 84, height: 84, padding: 10, backgroundColor: '#111217', borderRadius: 10 },
  cardProg: { color: C.textDim, fontSize: 13 },
  cardBar: { height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.15)', overflow: 'hidden' },
  epg: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.18)' },
  epgText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  rail: { gap: 6, paddingHorizontal: 16, paddingBottom: 14, alignItems: 'center' },
  railItem: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingRight: 10, borderRadius: 30 },
  railItemOn: { paddingRight: 14 },
  railIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: 'rgba(255,255,255,0.1)', alignItems: 'center', justifyContent: 'center' },
  railIconOn: { width: 46, height: 46, borderRadius: 23, backgroundColor: '#fff' },
  railLabel: { color: 'rgba(255,255,255,0.6)', fontSize: 14, fontWeight: '600' },
  railLabelOn: { color: '#fff', fontSize: 16, fontWeight: '700' },
  railCount: { color: 'rgba(255,255,255,0.6)', fontSize: 12 },
  rowLogo: { width: 78, height: 48, padding: 6 },
  rowName: { color: C.text, fontSize: 15, fontWeight: '700' },
  qRow: { flexDirection: 'row', gap: 5, flexWrap: 'wrap', marginTop: 4 },
  q: { paddingHorizontal: 7, height: 20, borderRadius: 6, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  qOn: { backgroundColor: C.text },
  q4k: { borderWidth: 1, borderColor: C.warning },
  qText: { color: C.textDim, fontSize: 10, fontWeight: '700', letterSpacing: 0.3 },
  secHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 8 },
  sec: { color: C.text, fontSize: 16, fontWeight: '700' },
  secLink: { color: C.accent, fontSize: 13, fontWeight: '700' },
  mCard: { width: 220, borderRadius: R.lg, backgroundColor: C.surface, padding: 12, gap: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)' },
  mCardFav: { borderColor: C.warning },
  mTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  mState: { color: C.text, fontSize: 12, fontWeight: '700' },
  mComp: { color: C.textDim, fontSize: 11, fontWeight: '600', flexShrink: 1 },
  mTeam: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  crest: { width: 20, height: 20 },
  mName: { color: C.text, fontSize: 14, fontWeight: '700', flex: 1 },
  mScore: { color: C.text, fontSize: 15, fontWeight: '700' },
  mChan: { color: C.accent, fontSize: 12, fontWeight: '700' },
  chName: { color: C.text, fontSize: 12, fontWeight: '600', marginTop: 6 },
  empty: { alignItems: 'center', gap: 12, padding: 32 },
  emptyTitle: { color: C.text, fontSize: 18, fontWeight: '700' },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },
});
