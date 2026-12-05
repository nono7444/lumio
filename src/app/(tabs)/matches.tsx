// Univers TV → onglet « Matchs » : tous les sports du jour (foot, rugby, tennis, F1, basket, UFC…), rangés par compétition,
// avec les chaînes de l'IPTV du serveur qui les diffusent. « Mes équipes » : les matchs de mes équipes favorites en tête.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { ScreenTitle, SegChip, tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { C, R, TAB_SPACE } from '@/constants/theme';
import { cachedMatches, favSide, loadMatches, loadTeams, sportIcon, teamKey, type Match, type MatchChannel, type MatchInfo, type TeamEntry } from '@/lib/matches';
import { useSettings, type FavTeam } from '@/lib/settings';

type Filter = 'tv' | 'all' | 'fav';

export default function MatchesRoute() {
  const { settings, update } = useSettings();
  const [list, setList] = useState<Match[] | null>(cachedMatches());
  const [info, setInfo] = useState<MatchInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sport, setSport] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('tv');
  const [picker, setPicker] = useState(false);
  const teams = settings.liveTeams ?? [];

  const load = (refresh = false) => {
    setBusy(true);
    setErr(null);
    loadMatches(settings, refresh)
      .then((r) => {
        setList(r.list);
        setInfo(r.info);
      })
      .catch((e) => setErr(e?.message ?? String(e)))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    load();
    // Scores rafraîchis toutes les 2 min tant que l'écran est ouvert
    const t = setInterval(() => load(), 120_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl, settings.jellyfin?.token]);

  const isFavTeam = (id?: string | null, name?: string) => teams.some((t) => (id && t.id === id) || (!!name && teamKey(t.name) === teamKey(name)));
  const toggleTeam = (t: FavTeam) => {
    tap();
    const on = isFavTeam(t.id, t.name);
    update({ liveTeams: on ? teams.filter((x) => x.id !== t.id && teamKey(x.name) !== teamKey(t.name)) : [...teams, t] });
    toast(on ? `${t.name} retirée de mes équipes` : `★ ${t.name} ajoutée à mes équipes`, 'info', 2000);
  };

  // Sports présents (dans l'ordre d'importance), avec leur nombre de matchs
  const sports = useMemo(() => {
    const n = new Map<string, number>();
    for (const m of list ?? []) n.set(m.sport, (n.get(m.sport) ?? 0) + 1);
    const order = ['Football', 'Rugby', 'Tennis', 'Basket', 'Sport auto', 'Combat', 'Hand', 'Hockey', 'Football US', 'Baseball', 'Golf', 'Cyclisme'];
    return [...n.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  }, [list]);

  const mine = useMemo(() => (list ?? []).filter((m) => favSide(m, teams)), [list, teams]);
  // Par défaut : les matchs diffusés (chaîne trouvée ou diffuseur connu) ; « Tous » montre aussi les petits matchs
  const shown = useMemo(
    () =>
      (list ?? []).filter(
        (m) =>
          (!sport || m.sport === sport) &&
          (filter === 'fav' ? !!favSide(m, teams) : filter === 'all' ? true : !m.done && (m.channels.length > 0 || (m.tv?.length ?? 0) > 0))
      ),
    [list, sport, filter, teams]
  );
  // Sections : En direct, puis par compétition (dans l'ordre des horaires)
  const sections = useMemo(() => {
    const out: { title: string; items: Match[] }[] = [];
    const live = shown.filter((m) => m.live);
    if (live.length) out.push({ title: '● En direct', items: live });
    const by = new Map<string, Match[]>();
    for (const m of shown) {
      if (m.live || m.done) continue;
      const k = `${sportIcon(m.sport)} ${m.comp || m.sport}`;
      if (!by.has(k)) by.set(k, []);
      by.get(k)!.push(m);
    }
    for (const [title, items] of by) out.push({ title, items });
    const done = shown.filter((m) => m.done);
    if (done.length) out.push({ title: 'Terminés', items: done });
    return out;
  }, [shown]);

  const play = (m: Match, c: MatchChannel) => {
    tap();
    if (!c.url) return toast('Chaîne indisponible', 'error');
    const others = m.channels.filter((k) => k !== c && k.url).slice(0, 5);
    router.push({
      pathname: '/player',
      params: {
        kind: 'url',
        uri: c.url,
        title: m.title,
        subtitle: `${c.name} · ${m.live ? 'en direct' : m.hour}`,
        alts: others.length ? JSON.stringify(others.map((k) => ({ uri: k.url, label: k.name }))) : undefined,
      },
    });
  };

  const teamLine = (name: string, logo: string | null | undefined, id: string | null | undefined, m: Match, right = false) => {
    const fav = isFavTeam(id, name);
    return (
      <Pressable
        onPress={() => toggleTeam({ id: id || `name:${teamKey(name)}`, name, logo: logo ?? null, sport: m.sport })}
        hitSlop={4}
        style={[styles.team, right && { justifyContent: 'flex-end' }]}
        accessibilityLabel={fav ? `Retirer ${name} de mes équipes` : `Ajouter ${name} à mes équipes`}>
        {!right && logo ? <Image source={{ uri: logo }} style={styles.crest} contentFit="contain" /> : null}
        {right && fav ? <Ionicons name="star" size={12} color={C.warning} /> : null}
        <Text style={[styles.title, right && { textAlign: 'right' }, fav && { color: C.warning }]} numberOfLines={1}>
          {name}
        </Text>
        {!right && fav ? <Ionicons name="star" size={12} color={C.warning} /> : null}
        {right && logo ? <Image source={{ uri: logo }} style={styles.crest} contentFit="contain" /> : null}
      </Pressable>
    );
  };

  const card = (m: Match) => (
    <View key={m.id} style={[styles.card, favSide(m, teams) && styles.cardFav]}>
      <View style={styles.row}>
        <Text style={[styles.hour, m.live && { color: C.danger }, m.done && { color: C.textDim }]}>
          {m.live ? `● DIRECT${m.clock ? ` · ${m.clock}` : ''}` : m.done ? `Terminé · ${m.hour}` : m.hour}
        </Text>
        <Text style={styles.sport} numberOfLines={1}>
          {sportIcon(m.sport)} {m.comp || m.sport}
        </Text>
      </View>
      {m.home && m.away ? (
        <View style={styles.teams}>
          {teamLine(m.home, m.homeLogo, m.homeId, m)}
          <Text style={[styles.score, m.score ? null : { color: C.textDim }]}>{m.score ?? 'vs'}</Text>
          {teamLine(m.away, m.awayLogo, m.awayId, m, true)}
        </View>
      ) : (
        <Text style={styles.title}>{m.title}</Text>
      )}
      {m.done ? null : m.tv?.length ? (
        <Text style={styles.dim}>
          <Ionicons name="tv-outline" size={12} color={C.textDim} /> {m.tv.join(' · ')}
          {!m.channels.length ? ' — absente de ton IPTV' : ''}
        </Text>
      ) : !m.channels.length ? (
        <Text style={styles.dim}>Pas de diffusion TV connue</Text>
      ) : null}
      {m.channels.length && !m.done ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {m.channels.map((c, i) => (
            <Pressable key={c.id} onPress={() => play(m, c)} style={[styles.chan, i === 0 && styles.chanMain]} accessibilityLabel={`Regarder sur ${c.name}`}>
              {c.logo ? <Image source={{ uri: c.logo }} style={styles.logo} contentFit="contain" /> : <Ionicons name="play" size={13} color={i === 0 ? '#000' : C.text} />}
              <Text style={[styles.chanText, i === 0 && { color: '#000' }]} numberOfLines={1}>
                {c.name}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top']}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE }}
        refreshControl={<RefreshControl refreshing={busy && !!list} onRefresh={() => load(true)} tintColor={C.text} />}>
        <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
        <ScreenTitle
          title="Matchs"
          right={
            <Pressable onPress={() => setPicker(true)} hitSlop={10} style={styles.headerBtn} accessibilityLabel="Mes équipes">
              <Ionicons name="star" size={18} color={teams.length ? C.warning : C.text} />
            </Pressable>
          }
        />
        {/* Mes équipes : leurs logos, toucher = choisir / gérer */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 10, paddingBottom: 14 }}>
          {teams.map((t) => (
            <Pressable key={t.id} onPress={() => setPicker(true)} style={styles.favTeam}>
              {t.logo ? <Image source={{ uri: t.logo }} style={{ width: 34, height: 34 }} contentFit="contain" /> : <Text style={{ fontSize: 22 }}>{sportIcon(t.sport)}</Text>}
              <Text style={styles.favName} numberOfLines={1}>
                {t.name}
              </Text>
            </Pressable>
          ))}
          <Pressable onPress={() => setPicker(true)} style={[styles.favTeam, { borderStyle: 'dashed' }]}>
            <Ionicons name="add" size={28} color={C.textDim} />
            <Text style={styles.favName}>{teams.length ? 'Gérer' : 'Mes équipes'}</Text>
          </Pressable>
        </ScrollView>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 8 }}>
          <SegChip label={`Mes équipes${mine.length ? ` · ${mine.length}` : ''}`} icon="star" on={filter === 'fav'} onPress={() => setFilter(filter === 'fav' ? 'tv' : 'fav')} />
          <SegChip label="À la télé" icon="tv" on={filter === 'tv'} onPress={() => setFilter('tv')} />
          <SegChip label="Tous les matchs" icon="list" on={filter === 'all'} onPress={() => setFilter('all')} />
        </ScrollView>
        {sports.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 12 }}>
            <SegChip label="Tous les sports" on={!sport} onPress={() => setSport(null)} />
            {sports.map(([s, n]) => (
              <SegChip key={s} label={`${sportIcon(s)} ${s} · ${n}`} on={sport === s} onPress={() => setSport(sport === s ? null : s)} />
            ))}
          </ScrollView>
        ) : null}
        <View style={{ paddingHorizontal: 16, gap: 12 }}>
          {!list && !err ? <ActivityIndicator color={C.text} style={{ marginTop: 40 }} /> : null}
          {err ? <Text style={styles.dim}>{err}</Text> : null}
          {/* Mes équipes en tête (sauf si on filtre déjà dessus) */}
          {filter !== 'fav' && mine.length && !sport ? (
            <>
              <Text style={styles.h}>Mes équipes</Text>
              {mine.map(card)}
            </>
          ) : null}
          {list && !shown.length ? (
            <Text style={styles.dim}>
              {filter === 'fav'
                ? teams.length
                  ? 'Aucun match de tes équipes aujourd’hui.'
                  : 'Touche ★ en haut (ou le nom d’une équipe dans un match) pour choisir tes équipes.'
                : 'Aucun match trouvé pour aujourd’hui. Tire vers le bas pour actualiser.'}
            </Text>
          ) : null}
          {sections.map((s) => (
            <View key={s.title} style={{ gap: 10 }}>
              <Text style={[styles.h, s.title.startsWith('●') && { color: C.danger }]}>{s.title}</Text>
              {s.items.filter((m) => filter === 'fav' || !(mine.includes(m) && !sport)).map(card)}
            </View>
          ))}
          {list?.length ? (
            <Text style={styles.dim}>
              Touche le nom d’une équipe pour l’ajouter à tes équipes. Matchs : ESPN et le guide de ton IPTV · chaînes : livefoot.fr, matchendirect.fr.
              {info && typeof info.livefoot === 'string' ? `\nProgramme TV du foot indisponible (${info.livefoot}).` : ''}
            </Text>
          ) : null}
        </View>
      </ScrollView>
      <TeamPicker visible={picker} onClose={() => setPicker(false)} teams={teams} onToggle={toggleTeam} isFav={(t) => isFavTeam(t.id, t.name)} />
    </SafeAreaView>
  );
}

/** Choix des équipes favorites : recherche dans l'annuaire du serveur (championnats, sélections, joueurs du jour). */
function TeamPicker({
  visible,
  onClose,
  teams,
  onToggle,
  isFav,
}: {
  visible: boolean;
  onClose: () => void;
  teams: FavTeam[];
  onToggle: (t: FavTeam) => void;
  isFav: (t: FavTeam) => boolean;
}) {
  const { settings } = useSettings();
  const [all, setAll] = useState<TeamEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [sport, setSport] = useState<string | null>(null);
  useEffect(() => {
    if (!visible || all) return;
    loadTeams(settings)
      .then(setAll)
      .catch((e) => setErr(e?.message ?? String(e)));
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps
  const sports = useMemo(() => [...new Set((all ?? []).map((t) => t.sport))], [all]);
  const shown = useMemo(() => {
    const k = teamKey(q);
    return (all ?? [])
      .filter((t) => (!sport || t.sport === sport) && (!k || teamKey(t.name).includes(k) || teamKey(t.short).includes(k)))
      .slice(0, 300);
  }, [all, q, sport]);

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: C.bg, paddingTop: 16 }}>
        <View style={styles.pickHead}>
          <Text style={styles.pickTitle}>Mes équipes</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={{ color: C.accent, fontSize: 16, fontWeight: '700' }}>OK</Text>
          </Pressable>
        </View>
        {teams.length ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 12 }}>
            {teams.map((t) => (
              <Pressable key={t.id} onPress={() => onToggle(t)} style={styles.selChip}>
                {t.logo ? <Image source={{ uri: t.logo }} style={{ width: 18, height: 18 }} contentFit="contain" /> : null}
                <Text style={{ color: C.text, fontWeight: '700' }}>{t.name}</Text>
                <Ionicons name="close" size={14} color={C.textDim} />
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        <View style={styles.search}>
          <Ionicons name="search" size={17} color={C.textDim} />
          <TextInput
            value={q}
            onChangeText={setQ}
            placeholder="PSG, Toulouse, Lakers, Sinner…"
            placeholderTextColor={C.textFaint}
            style={styles.searchInput}
            autoCorrect={false}
            clearButtonMode="while-editing"
          />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 10 }}>
          <SegChip label="Tous" on={!sport} onPress={() => setSport(null)} />
          {sports.map((s) => (
            <SegChip key={s} label={`${sportIcon(s)} ${s}`} on={sport === s} onPress={() => setSport(sport === s ? null : s)} />
          ))}
        </ScrollView>
        {err ? <Text style={[styles.dim, { padding: 16 }]}>{err}</Text> : null}
        {!all && !err ? <ActivityIndicator color={C.text} style={{ marginTop: 30 }} /> : null}
        <FlatList
          data={shown}
          keyExtractor={(t) => t.id}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: 40 }}
          renderItem={({ item }) => {
            const t: FavTeam = { id: item.id, name: item.name, logo: item.logo ?? null, sport: item.sport };
            const on = isFav(t);
            return (
              <Pressable onPress={() => onToggle(t)} style={styles.pickRow}>
                {item.logo ? <Image source={{ uri: item.logo }} style={{ width: 30, height: 30 }} contentFit="contain" /> : <Text style={{ width: 30, fontSize: 20, textAlign: 'center' }}>{sportIcon(item.sport)}</Text>}
                <View style={{ flex: 1 }}>
                  <Text style={{ color: C.text, fontSize: 15, fontWeight: '700' }}>{item.name}</Text>
                  <Text style={styles.dim}>{item.comp || item.sport}</Text>
                </View>
                <Ionicons name={on ? 'star' : 'star-outline'} size={22} color={on ? C.warning : C.textFaint} />
              </Pressable>
            );
          }}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  headerBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  h: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 6 },
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: 14, gap: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.06)' },
  cardFav: { borderColor: C.warning },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  hour: { color: C.text, fontSize: 14, fontWeight: '800' },
  sport: { color: C.textDim, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  title: { color: C.text, fontSize: 16, fontWeight: '700', lineHeight: 21, flexShrink: 1 },
  teams: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  team: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  crest: { width: 24, height: 24 },
  score: { color: C.text, fontSize: 17, fontWeight: '900', minWidth: 44, textAlign: 'center' },
  chan: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, height: 36, borderRadius: 18, backgroundColor: C.surfaceHigh },
  chanMain: { backgroundColor: C.text },
  logo: { width: 28, height: 18 },
  chanText: { color: C.text, fontSize: 13, fontWeight: '700', maxWidth: 160 },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  favTeam: {
    width: 78,
    height: 78,
    borderRadius: R.lg,
    backgroundColor: C.surface,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    padding: 6,
    borderWidth: 1,
    borderColor: C.border,
  },
  favName: { color: C.textDim, fontSize: 11, fontWeight: '700', textAlign: 'center' },
  pickHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 12 },
  pickTitle: { color: C.text, fontSize: 22, fontWeight: '900' },
  selChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 32, borderRadius: 16, backgroundColor: C.surfaceHigh },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginBottom: 10, paddingHorizontal: 12, borderRadius: R.md, backgroundColor: C.surfaceHigh },
  searchInput: { flex: 1, color: C.text, fontSize: 15, paddingVertical: 10 },
  pickRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
});
