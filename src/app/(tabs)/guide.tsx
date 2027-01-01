// Univers TV → onglet « Programme » (inspiré de france.tv/chaines) : pour chaque chaîne, le programme en cours en grande
// carte (image, progression, « À suivre »), ou la soirée (« Ce soir »). Toucher une carte lance la chaîne.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Platform, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { S, StageBackground } from '@/components/stage';
import { ScreenTitle, SegChip, tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { C, R, TAB_SPACE } from '@/constants/theme';
import { serverCall } from '@/lib/chat';
import { useSettings } from '@/lib/settings';

type Prog = { start: number; end: number; title: string; desc?: string; img?: string | null };
type GuideChannel = { id: string; name: string; logo: string | null; url: string; progs: Prog[]; prime: Prog | null };
type Mode = 'now' | 'tonight';

const memo = new Map<string, { at: number; groups: string[]; channels: GuideChannel[] }>();
const hm = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const mins = (ms: number) => Math.max(1, Math.round(ms / 60000));

export default function GuideRoute() {
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [group, setGroup] = useState('Généralistes');
  const [mode, setMode] = useState<Mode>('now');
  const [data, setData] = useState(memo.get('Généralistes') ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = (g = group, force = false) => {
    const m = memo.get(g);
    if (m && !force && Date.now() - m.at < 5 * 60e3) return setData(m);
    setBusy(true);
    setErr(null);
    serverCall<{ groups: string[]; channels: GuideChannel[] }>(settings, `/api/iptv/guide?group=${encodeURIComponent(g)}`)
      .then((r) => {
        const v = { at: Date.now(), groups: r.groups ?? [], channels: r.channels ?? [] };
        memo.set(g, v);
        setData(v);
      })
      .catch((e) => setErr(e?.message ?? String(e)))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    load(group);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group, settings.chatUrl]);
  // La barre de progression avance toute seule ; le programme se recharge quand une émission se termine
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const cols = width >= 1000 ? 3 : width >= 700 ? 2 : 1;
  const gap = 14;
  const cardW = Math.floor((width - 32 - gap * (cols - 1)) / cols);

  const play = (c: GuideChannel) => {
    tap();
    if (!c.url) return toast('Chaîne indisponible', 'error');
    const cur = c.progs.find((p) => p.start <= now && p.end > now);
    router.push({ pathname: '/player', params: { kind: 'url', uri: c.url, title: c.name, subtitle: cur ? cur.title : 'En direct' } });
  };

  const items = useMemo(() => (data?.channels ?? []).filter((c) => (mode === 'now' ? c.progs.length : c.prime)), [data, mode]);

  const card = ({ item: c }: { item: GuideChannel }) => {
    const cur = mode === 'now' ? c.progs.find((p) => p.start <= now && p.end > now) ?? c.progs[0] : c.prime!;
    const next = mode === 'now' ? c.progs.find((p) => p.start >= (cur?.end ?? 0) - 60e3 && p !== cur) : null;
    const live = !!cur && cur.start <= now && cur.end > now;
    const pct = live ? Math.min(1, (now - cur.start) / Math.max(1, cur.end - cur.start)) : 0;
    return (
      <Pressable onPress={() => play(c)} style={({ pressed }) => [styles.card, { width: cardW }, pressed && { transform: [{ scale: 0.985 }] }]}>
        <View style={styles.hero}>
          {cur?.img ? (
            <Image source={{ uri: cur.img }} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} />
          ) : (
            <View style={[StyleSheet.absoluteFill, styles.heroEmpty]}>
              {c.logo ? <Image source={{ uri: c.logo }} style={styles.heroLogo} contentFit="contain" /> : null}
            </View>
          )}
          <LinearGradient colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.25)', 'rgba(0,0,0,0.88)']} style={StyleSheet.absoluteFill} />
          {/* Logo de la chaîne en pastille blanche, et l'état (direct / heure) */}
          <View style={styles.topRow}>
            {/* Logo et nom de la chaîne (« TF1 », « TF1 Séries Films »… même logo, chaînes différentes) */}
            <View style={styles.logoPill}>
              {c.logo ? <Image source={{ uri: c.logo }} style={styles.pillLogo} contentFit="contain" /> : null}
              <Text style={styles.pillText} numberOfLines={1}>
                {c.name}
              </Text>
            </View>
            {live ? (
              <View style={styles.liveBadge}>
                <View style={styles.dot} />
                <Text style={styles.liveText}>DIRECT</Text>
              </View>
            ) : cur ? (
              <View style={[styles.liveBadge, { backgroundColor: 'rgba(255,255,255,0.18)' }]}>
                <Text style={styles.liveText}>{hm(cur.start)}</Text>
              </View>
            ) : null}
          </View>
          <View style={styles.heroText}>
            <Text style={styles.progTitle} numberOfLines={2}>
              {cur?.title ?? 'Programme indisponible'}
            </Text>
            {cur ? (
              <Text style={styles.progTime}>
                {hm(cur.start)} – {hm(cur.end)}
                {live ? ` · encore ${mins(cur.end - now)} min` : ` · ${mins(cur.end - cur.start)} min`}
              </Text>
            ) : null}
            {live ? (
              <View style={styles.bar}>
                <View style={[styles.barFill, { width: `${pct * 100}%` }]} />
              </View>
            ) : null}
          </View>
          <View style={styles.playBtn}>
            <Ionicons name="play" size={18} color="#000" style={{ marginLeft: 2 }} />
          </View>
        </View>
        {/* À suivre (maintenant) ou le résumé (ce soir) */}
        {mode === 'now' ? (
          next ? (
            <View style={styles.next}>
              <Text style={styles.nextHour}>{hm(next.start)}</Text>
              <Text style={styles.nextTitle} numberOfLines={1}>
                {next.title}
              </Text>
              <Text style={styles.nextLabel}>À suivre</Text>
            </View>
          ) : null
        ) : cur?.desc ? (
          <Text style={styles.desc} numberOfLines={3}>
            {cur.desc}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const header = (
    <View>
      <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
      <ScreenTitle title="Programme TV" />
      {/* Maintenant / Ce soir, en segment façon iOS */}
      <View style={styles.seg}>
        {(
          [
            ['now', 'Maintenant'],
            ['tonight', 'Ce soir'],
          ] as const
        ).map(([k, l]) => (
          <Pressable key={k} onPress={() => (tap(), setMode(k))} style={[styles.segBtn, mode === k && styles.segOn]}>
            <Text style={[styles.segText, mode === k && { color: '#000' }]}>{l}</Text>
          </Pressable>
        ))}
      </View>
      {data?.groups.length ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingBottom: 14 }}>
          {data.groups.map((g) => (
            <SegChip key={g} label={g} on={group === g} onPress={() => setGroup(g)} />
          ))}
        </ScrollView>
      ) : null}
      {err ? <Text style={[styles.dim, { paddingHorizontal: 16 }]}>{err}</Text> : null}
      {!data && !err ? <ActivityIndicator color={C.text} style={{ marginTop: 40 }} /> : null}
      {data && !items.length && !busy ? (
        <Text style={[styles.dim, { paddingHorizontal: 16 }]}>{mode === 'tonight' ? 'Pas de programme de soirée pour cette catégorie.' : 'Pas de programme pour cette catégorie.'}</Text>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: S.page }}>
      <StageBackground />
      <FlatList
        key={cols}
        data={items}
        numColumns={cols}
        keyExtractor={(c) => c.id}
        renderItem={card}
        ListHeaderComponent={header}
        contentContainerStyle={{ paddingTop: insets.top, paddingBottom: TAB_SPACE }}
        columnWrapperStyle={cols > 1 ? { gap, paddingHorizontal: 16 } : undefined}
        ItemSeparatorComponent={() => <View style={{ height: gap }} />}
        initialNumToRender={6}
        refreshControl={Platform.isTV ? undefined : <RefreshControl refreshing={busy && !!data} onRefresh={() => load(group, true)} tintColor={C.text} />}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: 'center', marginHorizontal: 0, borderRadius: R.lg + 6, backgroundColor: C.surface, overflow: 'hidden' },
  hero: { aspectRatio: 16 / 9, justifyContent: 'space-between' },
  heroEmpty: { backgroundColor: '#1B1D26', alignItems: 'center', justifyContent: 'center' },
  heroLogo: { width: '40%', height: '40%', opacity: 0.9 },
  topRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 12 },
  logoPill: { height: 32, minWidth: 54, maxWidth: '62%', paddingHorizontal: 10, gap: 8, flexDirection: 'row', borderRadius: 10, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  pillLogo: { width: 44, height: 22 },
  pillText: { color: '#000', fontWeight: '700', fontSize: 12, flexShrink: 1 },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 26, paddingHorizontal: 10, borderRadius: 13, backgroundColor: '#E5281F' },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#fff' },
  liveText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  heroText: { padding: 14, paddingRight: 64, gap: 4 },
  progTitle: { color: '#fff', fontSize: 20, fontWeight: '700', letterSpacing: -0.3, lineHeight: 24 },
  progTime: { color: 'rgba(255,255,255,0.78)', fontSize: 13, fontWeight: '600' },
  bar: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)', marginTop: 6, overflow: 'hidden' },
  barFill: { height: 4, borderRadius: 2, backgroundColor: '#fff' },
  playBtn: { position: 'absolute', right: 14, bottom: 14, width: 40, height: 40, borderRadius: 20, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  next: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  nextHour: { color: C.text, fontSize: 14, fontWeight: '700', fontVariant: ['tabular-nums'] },
  nextTitle: { color: C.textDim, fontSize: 14, fontWeight: '600', flex: 1 },
  nextLabel: { color: C.textFaint, fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  desc: { color: C.textDim, fontSize: 13, lineHeight: 18, padding: 14 },
  seg: { flexDirection: 'row', marginHorizontal: 16, marginBottom: 12, padding: 3, borderRadius: 12, backgroundColor: C.surfaceHigh },
  segBtn: { flex: 1, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: '#fff' },
  segText: { color: C.text, fontSize: 14, fontWeight: '700' },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18, marginTop: 8 },
});
