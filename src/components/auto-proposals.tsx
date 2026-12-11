// Lumio Auto : onglet « Propositions » — dernières sorties Netflix, Disney+… pas encore sur le serveur,
// pour ne rien rater. Un appui ouvre la fiche (pour télécharger) ; « Pas intéressé » l'écarte.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AutoHeader } from '@/components/auto-admin';
import { FocusPressable as Pressable } from '@/components/tv';
import { SegChip, tap } from '@/components/ui';
import { C, R, TAB_SPACE } from '@/constants/theme';
import { serverCall } from '@/lib/chat';
import { openMedia } from '@/lib/navigation';
import { useSettings } from '@/lib/settings';

type Proposal = {
  type: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  year?: string;
  date: string | null;
  poster: string | null;
  platforms: string[];
  color?: string;
  isNew?: boolean;
};
type Resp = { items: Proposal[]; newCount: number; days: number };

const DAY = 86400_000;
function fmtDate(d: string | null) {
  if (!d) return '';
  const t = new Date(d);
  return t.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}
function bucket(d: string | null) {
  const age = Date.now() - (Date.parse(d ?? '') || 0);
  if (age < 7 * DAY) return 'Cette semaine';
  if (age < 31 * DAY) return 'Ce mois-ci';
  return 'Un peu plus tôt';
}

export function AutoProposalsScreen() {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<'all' | 'movie' | 'tv'>('all');
  const [pf, setPf] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await serverCall<Resp>(settings, '/api/proposals');
      setData(r);
      setGone(new Set());
      // L'onglet a été vu : les prochaines nouveautés seront marquées « Nouveau »
      serverCall(settings, '/api/proposals/seen', { method: 'POST' }).catch(() => {});
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl, settings.jellyfin?.token]);
  useEffect(() => {
    load();
  }, [load]);

  const dismiss = (p: Proposal) => {
    tap();
    const k = `${p.type}:${p.tmdbId}`;
    setGone((g) => new Set(g).add(k));
    serverCall(settings, '/api/proposals/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: p.type, tmdbId: p.tmdbId }),
    }).catch(() => setGone((g) => { const n = new Set(g); n.delete(k); return n; }));
  };

  const platforms = useMemo(() => {
    const s = new Set<string>();
    for (const x of data?.items ?? []) x.platforms.forEach((n) => s.add(n));
    return [...s];
  }, [data]);
  const list = (data?.items ?? []).filter(
    (x) => !gone.has(`${x.type}:${x.tmdbId}`) && (kind === 'all' || x.type === kind) && (!pf || x.platforms.includes(pf)),
  );
  const groups: [string, Proposal[]][] = [];
  for (const x of list) {
    const b = bucket(x.date);
    const g = groups.find(([n]) => n === b);
    if (g) g[1].push(x);
    else groups.push([b, [x]]);
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: C.bg }}
      contentContainerStyle={{ paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: TAB_SPACE + 20, gap: 14 }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={C.text} />}>
      <AutoHeader
        title="Propositions"
        sub={
          data
            ? `${list.length} sortie${list.length > 1 ? 's' : ''} pas encore sur ton serveur${data.newCount ? ` · ${data.newCount} nouvelle${data.newCount > 1 ? 's' : ''}` : ''}`
            : null
        }
        color={data?.newCount ? C.accent : undefined}
      />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        <SegChip label="Tout" on={kind === 'all'} onPress={() => setKind('all')} />
        <SegChip label="Films" on={kind === 'movie'} onPress={() => setKind('movie')} />
        <SegChip label="Séries" on={kind === 'tv'} onPress={() => setKind('tv')} />
        {platforms.length > 1
          ? platforms.map((n) => <SegChip key={n} label={n} on={pf === n} onPress={() => setPf(pf === n ? null : n)} />)
          : null}
      </ScrollView>

      {!data ? (
        error ? (
          <Text style={[styles.sub, { color: C.danger }]}>{error}</Text>
        ) : (
          <ActivityIndicator color={C.text} style={{ marginTop: 40 }} />
        )
      ) : !list.length ? (
        <View style={styles.empty}>
          <Ionicons name="checkmark-circle-outline" size={34} color={C.success} />
          <Text style={styles.emptyTitle}>Tu n’as rien raté</Text>
          <Text style={styles.sub}>Toutes les sorties des {data.days} derniers jours sont sur ton serveur, demandées ou écartées.</Text>
        </View>
      ) : (
        groups.map(([name, items]) => (
          <View key={name} style={{ gap: 8 }}>
            <Text style={styles.h2}>{name}</Text>
            {items.map((x) => (
              <Pressable
                key={`${x.type}:${x.tmdbId}`}
                onPress={() => {
                  tap();
                  openMedia(x.type, x.tmdbId);
                }}
                style={({ pressed }) => [styles.row, pressed && { opacity: 0.7 }]}>
                <View style={styles.poster}>
                  {x.poster ? (
                    <Image source={x.poster} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="memory-disk" transition={150} />
                  ) : null}
                </View>
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Text style={styles.title} numberOfLines={2}>
                      {x.title}
                    </Text>
                    {x.isNew ? (
                      <View style={styles.newPill}>
                        <Text style={styles.newTxt}>Nouveau</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.sub} numberOfLines={1}>
                    {[x.type === 'tv' ? 'Série' : 'Film', x.platforms.join(', '), fmtDate(x.date)].filter(Boolean).join(' · ')}
                  </Text>
                  <Text style={styles.open}>Voir la fiche pour télécharger</Text>
                </View>
                <Pressable onPress={() => dismiss(x)} hitSlop={10} style={styles.dismiss} accessibilityLabel="Pas intéressé">
                  <Ionicons name="eye-off-outline" size={18} color={C.textDim} />
                </Pressable>
              </Pressable>
            ))}
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  h2: { color: C.text, fontSize: 18, fontWeight: '700', marginTop: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: C.surface, borderRadius: R.md, padding: 10 },
  poster: { width: 56, height: 84, borderRadius: 8, overflow: 'hidden', backgroundColor: C.bg },
  title: { color: C.text, fontSize: 16, fontWeight: '700', flexShrink: 1 },
  sub: { color: C.textDim, fontSize: 13 },
  open: { color: C.textFaint, fontSize: 12 },
  newPill: { backgroundColor: C.accent, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 2 },
  newTxt: { color: '#fff', fontSize: 11, fontWeight: '700' },
  dismiss: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 40 },
  emptyTitle: { color: C.text, fontSize: 18, fontWeight: '700' },
});
