// Live TV façon « IPTV deck » (d'après la maquette de Norman), version téléphone.
// Fond bleu nuit. En haut, l'image du programme en cours de la chaîne sélectionnée (« En ce moment… », titre,
// résumé, progression avec horaires) et l'heure. En dessous, à gauche les catégories (pastille ronde colorée ;
// la choisie en grand, cerclée de blanc, avec son nombre de chaînes) ; à droite les chaînes en cartes
// (la sélectionnée plus large et plus claire, barre blanche à gauche). Une touche sélectionne, une deuxième lance.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { TAB_SPACE } from '@/constants/theme';
import type { ChannelVariant, MergedChannel } from '@/lib/live';

export const DECK_BG = '#1D1E27';
export type DeckProg = { start: number; end: number; title: string; desc?: string; img?: string };
export type DeckCategory = { id: string; label: string; count: number };

const hhmm = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const PALETTE = ['#2F6FED', '#E5484D', '#2BA36B', '#F2A23C', '#8E5CF7', '#12A4B8', '#E3628F', '#5B6BF0'];
function catColor(id: string) {
  if (id === 'Favoris') return '#F2A23C';
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}
function catIcon(id: string, all: string): keyof typeof Ionicons.glyphMap {
  const n = id.toLowerCase();
  if (id === 'Favoris') return 'star';
  if (id === all) return 'apps';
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

function useClock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function LiveDeck({
  all,
  categories,
  selectedCategory,
  onCategory,
  channels,
  nowOf,
  isFav,
  opening,
  onPlay,
  onLong,
  onMatches,
  loading,
}: {
  all: string;
  categories: DeckCategory[];
  selectedCategory: string;
  onCategory: (id: string) => void;
  channels: MergedChannel[];
  nowOf: (name: string) => DeckProg | null;
  isFav: (e: MergedChannel) => boolean;
  opening: string | null;
  onPlay: (e: MergedChannel, v?: ChannelVariant) => void;
  onLong: (e: MergedChannel) => void;
  onMatches: () => void;
  loading: boolean;
}) {
  const insets = useSafeAreaInsets();
  const now = useClock();
  const [selKey, setSelKey] = useState<string | null>(null);
  const sel = useMemo(() => channels.find((c) => c.key === selKey) ?? channels[0] ?? null, [channels, selKey]);
  const prog = sel ? nowOf(sel.name) : null;
  const list = useRef<FlatList<MergedChannel>>(null);
  useEffect(() => setSelKey(null), [selectedCategory]);

  const f = prog ? Math.min(1, Math.max(0, (now - prog.start) / Math.max(1, prog.end - prog.start))) : 0;

  return (
    <View style={{ flex: 1, backgroundColor: DECK_BG }}>
      {/* Programme en cours de la chaîne sélectionnée */}
      <View style={styles.hero}>
        {prog?.img ? (
          <Image source={prog.img} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} />
        ) : sel?.logo ? (
          <Image source={sel.logo} style={styles.heroLogo} contentFit="contain" />
        ) : null}
        <View style={[StyleSheet.absoluteFill, styles.heroShade]} />
        <View style={[styles.heroTop, { paddingTop: insets.top + 6 }]}>
          <UniverseSwitch />
          <View style={{ flex: 1 }} />
          <Text style={styles.clock}>{hhmm(now)}</Text>
          <Pressable onPress={() => (tap(), onMatches())} hitSlop={8} style={styles.round} accessibilityLabel="Matchs">
            <Ionicons name="football-outline" size={19} color="#fff" />
          </Pressable>
        </View>
        <View style={styles.heroText}>
          {prog ? (
            <>
              <Text style={styles.nowLabel}>En ce moment sur {sel?.name}…</Text>
              <Text style={styles.nowTitle} numberOfLines={2}>
                {prog.title}
              </Text>
              {prog.desc ? (
                <Text style={styles.nowDesc} numberOfLines={2}>
                  {prog.desc}
                </Text>
              ) : null}
              <View style={styles.bar}>
                <View style={{ width: `${f * 100}%`, height: '100%', backgroundColor: '#fff' }} />
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={styles.time}>{hhmm(prog.start)}</Text>
                <Text style={styles.time}>{hhmm(prog.end)}</Text>
              </View>
            </>
          ) : sel ? (
            <>
              <Text style={styles.nowTitle}>{sel.name}</Text>
              <Text style={styles.nowDesc}>Pas de programme annoncé pour cette chaîne</Text>
            </>
          ) : null}
        </View>
      </View>

      <View style={{ flex: 1, flexDirection: 'row' }}>
        {/* Catégories */}
        <ScrollView style={{ width: 92, flexGrow: 0 }} contentContainerStyle={{ paddingVertical: 14, paddingBottom: TAB_SPACE, gap: 14 }} showsVerticalScrollIndicator={false}>
          {categories.map((c) => {
            const on = c.id === selectedCategory;
            return (
              <Pressable key={c.id} onPress={() => (tap(), onCategory(c.id))} style={styles.cat} accessibilityLabel={c.label}>
                <View style={[on ? styles.ring : null]}>
                  <View style={[styles.catDot, { backgroundColor: catColor(c.id) }, on && styles.catDotOn]}>
                    <Ionicons name={catIcon(c.id, all)} size={on ? 20 : 15} color="#fff" />
                  </View>
                </View>
                <Text style={[styles.catLabel, on && styles.catLabelOn]} numberOfLines={1}>
                  {c.label}
                </Text>
                {on ? <Text style={styles.catCount}>{c.count} chaîne{c.count > 1 ? 's' : ''}</Text> : null}
              </Pressable>
            );
          })}
        </ScrollView>

        {/* Chaînes */}
        <FlatList
          ref={list}
          style={{ flex: 1 }}
          data={channels}
          keyExtractor={(e) => e.key}
          contentContainerStyle={{ paddingTop: 14, paddingBottom: TAB_SPACE, paddingRight: 12, gap: 12 }}
          initialNumToRender={12}
          windowSize={7}
          ListEmptyComponent={loading ? <ActivityIndicator color="#fff" style={{ marginTop: 30 }} /> : <Text style={styles.empty}>Aucune chaîne ici.</Text>}
          renderItem={({ item }) => {
            const on = item.key === sel?.key;
            const p = nowOf(item.name);
            const quals = [...new Set(item.variants.map((v) => v.quality || 'SD'))].slice(0, 3);
            return (
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.mark, !on && { opacity: 0 }]} />
                <Pressable
                  onPress={() => {
                    tap();
                    // Première touche : sélectionne (le haut affiche son programme) ; deuxième : regarde
                    if (on) onPlay(item);
                    else setSelKey(item.key);
                  }}
                  onLongPress={() => onLong(item)}
                  style={[styles.card, on ? styles.cardOn : styles.cardOff]}>
                  <View style={[styles.logoBox, on && { width: 70 }]}>
                    {item.logo ? (
                      <Image source={item.logo} style={{ width: '100%', height: '100%' }} contentFit="contain" recyclingKey={item.logo} />
                    ) : (
                      <Text style={styles.initials}>{item.name.slice(0, 3).toUpperCase()}</Text>
                    )}
                  </View>
                  <View style={{ flex: 1, justifyContent: 'space-between' }}>
                    <View>
                      <Text style={[styles.name, on && { fontSize: 16 }]} numberOfLines={1}>
                        {item.name}
                      </Text>
                      <Text style={styles.sub} numberOfLines={1}>
                        {p?.title ?? 'Pas de programme annoncé'}
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      {quals.map((q) => (
                        <Pressable
                          key={q}
                          hitSlop={4}
                          onPress={() => onPlay(item, item.variants.find((v) => (v.quality || 'SD') === q))}
                          style={styles.badge}>
                          <Text style={styles.badgeText}>{q}</Text>
                        </Pressable>
                      ))}
                      {p ? (
                        <View style={styles.badge}>
                          <Text style={styles.badgeText}>EPG</Text>
                        </View>
                      ) : null}
                      <View style={{ flex: 1 }} />
                      {opening === item.key ? (
                        <ActivityIndicator color="#fff" size="small" />
                      ) : isFav(item) ? (
                        <Ionicons name="star" size={15} color="#FF7A2F" />
                      ) : on ? (
                        <Ionicons name="play" size={16} color="#fff" />
                      ) : null}
                    </View>
                  </View>
                </Pressable>
              </View>
            );
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { height: 300, justifyContent: 'flex-end', overflow: 'hidden' },
  heroLogo: { position: 'absolute', alignSelf: 'center', top: 90, width: 140, height: 80, opacity: 0.5 },
  heroShade: { backgroundColor: 'rgba(29,30,39,0.45)' },
  heroTop: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16 },
  clock: { color: '#fff', fontSize: 16, fontWeight: '600' },
  round: { width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(48,49,60,0.85)', alignItems: 'center', justifyContent: 'center' },
  heroText: { paddingHorizontal: 18, paddingBottom: 14, gap: 4 },
  nowLabel: { color: 'rgba(255,255,255,0.8)', fontSize: 13 },
  nowTitle: { color: '#fff', fontSize: 24, fontWeight: '800' },
  nowDesc: { color: 'rgba(255,255,255,0.75)', fontSize: 13, lineHeight: 18 },
  bar: { height: 3, backgroundColor: 'rgba(255,255,255,0.25)', marginTop: 8 },
  time: { color: '#fff', fontSize: 12, marginTop: 4 },
  cat: { alignItems: 'center', gap: 5, paddingHorizontal: 4 },
  ring: { borderWidth: 2.5, borderColor: '#fff', borderRadius: 30, padding: 3 },
  catDot: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  catDotOn: { width: 46, height: 46, borderRadius: 23 },
  catLabel: { color: 'rgba(255,255,255,0.5)', fontSize: 11, textAlign: 'center' },
  catLabelOn: { color: '#fff', fontSize: 13, fontWeight: '800' },
  catCount: { color: 'rgba(255,255,255,0.6)', fontSize: 11, marginTop: -3 },
  mark: { width: 3, height: 44, borderRadius: 2, backgroundColor: '#fff', marginRight: 6 },
  card: { flex: 1, flexDirection: 'row', gap: 10, padding: 9, borderRadius: 4 },
  cardOff: { backgroundColor: '#262732', marginLeft: 10, height: 86 },
  cardOn: { backgroundColor: '#353744', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.25)', height: 98 },
  logoBox: { width: 62, backgroundColor: '#17181F', alignItems: 'center', justifyContent: 'center', padding: 8 },
  initials: { color: '#fff', fontSize: 16, fontWeight: '900' },
  name: { color: '#fff', fontSize: 15, fontWeight: '800' },
  sub: { color: 'rgba(255,255,255,0.5)', fontSize: 12, marginTop: 2 },
  badge: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.4)', backgroundColor: 'rgba(255,255,255,0.12)', borderRadius: 3, paddingHorizontal: 4, paddingVertical: 1 },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  empty: { color: 'rgba(255,255,255,0.6)', marginTop: 30, textAlign: 'center' },
});
