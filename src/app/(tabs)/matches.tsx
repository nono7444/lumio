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
import { SegChip, tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { S, StageBackground, StageLive, StageTag, StageTitle, StageTool } from '@/components/stage';
import { LinearGradient } from 'expo-linear-gradient';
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
    if (done.length) out.push({ title: '✓ Terminés', items: done });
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

  // Une équipe : écusson, nom (★ en vert si favorite) ; toucher = ajouter / retirer de mes équipes
  const teamLine = (name: string, logo: string | null | undefined, id: string | null | undefined, m: Match) => {
    const fav = isFavTeam(id, name);
    return (
      <Pressable
        onPress={() => toggleTeam({ id: id || `name:${teamKey(name)}`, name, logo: logo ?? null, sport: m.sport })}
        hitSlop={4}
        style={styles.team}
        accessibilityLabel={fav ? `Retirer ${name} de mes équipes` : `Ajouter ${name} à mes équipes`}>
        <View style={styles.crestBox}>{logo ? <Image source={{ uri: logo }} style={styles.crest} contentFit="contain" /> : <Text style={{ fontSize: 13 }}>{sportIcon(m.sport)}</Text>}</View>
        <Text style={[styles.title, fav && { color: S.accent }]} numberOfLines={1}>
          {name}
        </Text>
        {fav ? <Ionicons name="heart" size={12} color={S.accent} /> : null}
      </Pressable>
    );
  };
  // Score « 2 - 1 » → [2, 1] pour l'afficher en face de chaque équipe
  const scores = (m: Match) => {
    const g = (m.score ?? '').match(/(\d+)\D+(\d+)/);
    return g ? [g[1], g[2]] : null;
  };

  // Carte d'un match, au design de la Live TV : heure (ou EN DIRECT) à gauche, les deux équipes l'une sous l'autre
  // avec leur score, la compétition, puis les chaînes (la première en vert)
  const card = (m: Match) => {
    const fav = !!favSide(m, teams);
    const sc = scores(m);
    return (
      <View key={m.id} style={[styles.card, fav && styles.cardFav]}>
        {fav ? <LinearGradient colors={['rgba(139,212,80,0.26)', 'rgba(139,212,80,0.08)']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={[StyleSheet.absoluteFill, { borderRadius: 14 }]} /> : null}
        <View style={styles.cardTop}>
          <View style={styles.timeCol}>
            {m.live ? (
              <>
                <StageLive text="DIRECT" />
                {m.clock ? <Text style={[styles.clock, { color: S.live }]}>{m.clock}</Text> : null}
              </>
            ) : (
              <>
                <Text style={[styles.hour, m.done && { color: S.dim }]}>{m.hour}</Text>
                {m.done ? <Text style={styles.clock}>Terminé</Text> : null}
              </>
            )}
          </View>
          <View style={{ flex: 1, gap: 6 }}>
            {m.home && m.away ? (
              <>
                <View style={styles.teamRow}>
                  {teamLine(m.home, m.homeLogo, m.homeId, m)}
                  {sc ? <Text style={styles.score}>{sc[0]}</Text> : null}
                </View>
                <View style={styles.teamRow}>
                  {teamLine(m.away, m.awayLogo, m.awayId, m)}
                  {sc ? <Text style={styles.score}>{sc[1]}</Text> : null}
                </View>
              </>
            ) : (
              <Text style={styles.title} numberOfLines={2}>
                {m.title}
              </Text>
            )}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <StageTag text={`${sportIcon(m.sport)} ${(m.comp || m.sport).toUpperCase()}`} />
              {m.done ? null : m.tv?.length ? (
                <Text style={styles.dim} numberOfLines={1}>
                  {m.tv.join(' · ')}
                  {!m.channels.length ? ' — absente de ton IPTV' : ''}
                </Text>
              ) : !m.channels.length ? (
                <Text style={styles.dim}>Pas de diffusion TV connue</Text>
              ) : null}
            </View>
          </View>
        </View>
        {m.channels.length && !m.done ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingLeft: 70 }}>
            {m.channels.map((c, i) => (
              <Pressable key={c.id} onPress={() => play(m, c)} style={[styles.chan, i === 0 && styles.chanMain]} accessibilityLabel={`Regarder sur ${c.name}`}>
                {c.logo ? <Image source={{ uri: c.logo }} style={styles.logo} contentFit="contain" /> : <Ionicons name="play" size={13} color={i === 0 ? S.onAccent : S.text} />}
                <Text style={[styles.chanText, i === 0 && { color: S.onAccent }]} numberOfLines={1}>
                  {c.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
      </View>
    );
  };

  const crumb = filter === 'fav' ? 'Mes équipes' : sport ?? (filter === 'all' ? 'Tous les sports' : 'À la télé');
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: S.page }} edges={['top']}>
      <StageBackground />
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE, paddingHorizontal: 16 }}
        refreshControl={<RefreshControl refreshing={busy && !!list} onRefresh={() => load(true)} tintColor={S.text} />}>
        <View style={styles.headRow}>
          <UniverseSwitch />
          <View style={{ flex: 1 }} />
          <Pressable onPress={() => setPicker(true)} hitSlop={10} style={styles.headerBtn} accessibilityLabel="Mes équipes">
            <Ionicons name={teams.length ? 'heart' : 'heart-outline'} size={18} color={teams.length ? S.accent : S.text} />
          </Pressable>
        </View>
        <StageTitle title="Matchs" crumb={crumb} count={`${shown.length} match${shown.length > 1 ? 's' : ''}`} />
        {/* Mes équipes : leurs écussons, toucher = choisir / gérer */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingBottom: 14 }}>
          {teams.map((t) => (
            <Pressable key={t.id} onPress={() => setPicker(true)} style={styles.favTeam}>
              {t.logo ? <Image source={{ uri: t.logo }} style={{ width: 30, height: 30 }} contentFit="contain" /> : <Text style={{ fontSize: 20 }}>{sportIcon(t.sport)}</Text>}
              <Text style={styles.favName} numberOfLines={1}>
                {t.name}
              </Text>
            </Pressable>
          ))}
          <Pressable onPress={() => setPicker(true)} style={[styles.favTeam, { borderStyle: 'dashed', borderColor: 'rgba(255,255,255,0.15)' }]}>
            <Ionicons name="add" size={24} color={S.muted} />
            <Text style={styles.favName}>{teams.length ? 'Gérer' : 'Mes équipes'}</Text>
          </Pressable>
        </ScrollView>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingBottom: 8 }}>
          <StageTool label={`Mes équipes${mine.length ? ` · ${mine.length}` : ''}`} icon="heart-outline" on={filter === 'fav'} onPress={() => setFilter(filter === 'fav' ? 'tv' : 'fav')} />
          <StageTool label="À la télé" icon="tv-outline" on={filter === 'tv'} onPress={() => setFilter('tv')} />
          <StageTool label="Tous les matchs" icon="list-outline" on={filter === 'all'} onPress={() => setFilter('all')} />
        </ScrollView>
        {sports.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingBottom: 14 }}>
            <StageTool label="Tous les sports" on={!sport} onPress={() => setSport(null)} />
            {sports.map(([sp, n]) => (
              <StageTool key={sp} label={`${sportIcon(sp)} ${sp} · ${n}`} on={sport === sp} onPress={() => setSport(sport === sp ? null : sp)} />
            ))}
          </ScrollView>
        ) : null}
        <View style={{ gap: 10 }}>
          {!list && !err ? <ActivityIndicator color={S.text} style={{ marginTop: 40 }} /> : null}
          {err ? <Text style={styles.dim}>{err}</Text> : null}
          {/* Mes équipes en tête (sauf si on filtre déjà dessus) */}
          {filter !== 'fav' && mine.length && !sport ? (
            <>
              <Text style={[styles.h, { color: S.accent }]}>MES ÉQUIPES</Text>
              {mine.map(card)}
            </>
          ) : null}
          {list && !shown.length ? (
            <Text style={styles.dim}>
              {filter === 'fav'
                ? teams.length
                  ? 'Aucun match de tes équipes aujourd’hui.'
                  : 'Touche ♡ en haut (ou le nom d’une équipe dans un match) pour choisir tes équipes.'
                : 'Aucun match trouvé pour aujourd’hui. Tire vers le bas pour actualiser.'}
            </Text>
          ) : null}
          {sections.map((sec) => (
            <View key={sec.title} style={{ gap: 10 }}>
              <Text style={[styles.h, sec.title.startsWith('●') && { color: S.live }]}>{sec.title.replace(/^[^\p{L}●✓]+/u, '').toUpperCase()}</Text>
              {sec.items.filter((m) => filter === 'fav' || !(mine.includes(m) && !sport)).map(card)}
            </View>
          ))}
          {list?.length ? (
            <Text style={[styles.dim, { marginTop: 8 }]}>
              Touche le nom d’une équipe pour l’ajouter à tes équipes. Matchs : ESPN et le guide de ton IPTV · chaînes : livefoot.fr, matchendirect.fr.
              {info && typeof info.livefoot === 'string' ? `\n⚠︎ Programme TV du foot indisponible (${info.livefoot}).` : ''}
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
  headRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8, marginBottom: 12 },
  headerBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(255,255,255,0.06)', alignItems: 'center', justifyContent: 'center' },
  h: { color: S.muted, fontSize: 12, fontWeight: '800', letterSpacing: 1.2, marginTop: 10 },
  card: { backgroundColor: S.card, borderRadius: 14, padding: 12, gap: 10 },
  cardFav: { borderWidth: 1.5, borderColor: S.focus },
  cardTop: { flexDirection: 'row', gap: 12 },
  timeCol: { width: 58, gap: 4, paddingTop: 2 },
  hour: { color: S.text, fontSize: 18, fontWeight: '800', fontVariant: ['tabular-nums'], letterSpacing: -0.3 },
  clock: { color: S.muted, fontSize: 11, fontWeight: '700' },
  teamRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { color: S.text, fontSize: 15, fontWeight: '700', flexShrink: 1 },
  team: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  crestBox: { width: 26, height: 26, borderRadius: 6, backgroundColor: 'rgba(255,255,255,0.06)', alignItems: 'center', justifyContent: 'center' },
  crest: { width: 20, height: 20 },
  score: { color: S.text, fontSize: 17, fontWeight: '900', minWidth: 22, textAlign: 'right', fontVariant: ['tabular-nums'] },
  chan: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 32, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.06)' },
  chanMain: { backgroundColor: S.accent },
  logo: { width: 26, height: 16 },
  chanText: { color: S.text, fontSize: 12, fontWeight: '800', maxWidth: 160 },
  dim: { color: S.muted, fontSize: 12, lineHeight: 17, flexShrink: 1 },
  favTeam: {
    width: 72,
    height: 72,
    borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.05)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    padding: 6,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  favName: { color: S.muted, fontSize: 10, fontWeight: '700', textAlign: 'center' },
  pickHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 12 },
  pickTitle: { color: C.text, fontSize: 22, fontWeight: '900' },
  selChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 32, borderRadius: 16, backgroundColor: C.surfaceHigh },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginBottom: 10, paddingHorizontal: 12, borderRadius: R.md, backgroundColor: C.surfaceHigh },
  searchInput: { flex: 1, color: C.text, fontSize: 15, paddingVertical: 10 },
  pickRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
});
