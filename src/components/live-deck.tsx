// Live TV au même design que Lumio TV (thème « Stage » d'OwnTV, refait ici en React Native, sans reprendre de code).
// Fond presque noir avec un halo vert en haut à gauche. En haut, la scène de la chaîne sélectionnée : image 16:9
// (programme ou logo) avec le badge EN DIRECT et la chaîne, puis le titre du programme, ses horaires, la progression,
// le temps restant, le résumé et la suite (heure en vert). En dessous : « Live TV ‹ Catégorie · N chaînes », les outils
// (Catégories, Favoris, Matchs), et les lignes de chaînes (numéro, logo, nom, programme · temps restant, barre verte,
// étiquettes de qualité). Une touche sélectionne la chaîne (sa ligne passe en vert), une deuxième la lance.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { TAB_SPACE } from '@/constants/theme';
import type { ChannelVariant, MergedChannel } from '@/lib/live';

export type DeckProg = { start: number; end: number; title: string; desc?: string; img?: string };
export type DeckChoice = { id: string; label: string };
export type DeckCategory = { id: string; label: string; count: number };

const S = {
  page: '#05080A',
  text: '#F1F5F3',
  muted: '#A7B3AE',
  dim: '#6D7A75',
  item: '#D5DFDB',
  tag: '#C8D3CE',
  accent: '#8BD450',
  onAccent: '#0B2A12',
  focus: '#D4F07A',
  glass: '#121A1E',
};

const hhmm = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const minutesLeft = (p: DeckProg, now: number) => Math.ceil(Math.max(0, p.end - now) / 60_000);
const leftText = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} restantes` : `${m} min restantes`);
const progressOf = (p: DeckProg, now: number) => Math.min(1, Math.max(0, (now - p.start) / Math.max(1, p.end - p.start)));

function catIcon(id: string, all: string): keyof typeof Ionicons.glyphMap {
  const n = id.toLowerCase();
  if (id === 'Favoris') return 'heart-outline';
  if (id === all) return 'grid-outline';
  if (/4k|uhd/.test(n)) return 'sparkles-outline';
  if (/sport|foot|ligue/.test(n)) return 'trophy-outline';
  if (/info|news|actu/.test(n)) return 'information-circle-outline';
  if (/cin[ée]|film/.test(n)) return 'film-outline';
  if (/s[ée]rie/.test(n)) return 'albums-outline';
  if (/musique|music/.test(n)) return 'musical-notes-outline';
  if (/monde|inter|world/.test(n)) return 'globe-outline';
  return 'tv-outline';
}

function useMinuteClock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      setNow(Date.now());
      t = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    };
    t = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => clearTimeout(t);
  }, []);
  return now;
}

function Progress({ f, flat, style }: { f: number; flat?: boolean; style?: object }) {
  return (
    <View style={[{ height: flat ? 3 : 4, borderRadius: 3, backgroundColor: `rgba(255,255,255,${flat ? 0.1 : 0.12})`, overflow: 'hidden' }, style]}>
      {flat ? (
        <View style={{ width: `${f * 100}%`, height: '100%', backgroundColor: S.accent }} />
      ) : (
        <LinearGradient colors={[S.accent, S.focus]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={{ width: `${f * 100}%`, height: '100%' }} />
      )}
    </View>
  );
}

function Plate({ uri, w, h }: { uri?: string; w: number; h: number }) {
  return (
    <View style={{ width: w, height: h, borderRadius: 8, overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.06)', alignItems: 'center', justifyContent: 'center' }}>
      {uri ? <Image source={uri} style={{ width: '100%', height: '100%' }} contentFit="contain" recyclingKey={uri} /> : <Ionicons name="tv-outline" size={h * 0.5} color={S.dim} />}
    </View>
  );
}

function Tag({ text }: { text: string }) {
  return (
    <View style={{ backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 }}>
      <Text style={{ color: S.tag, fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>{text}</Text>
    </View>
  );
}

function Tool({ label, icon, on, onPress }: { label: string; icon: keyof typeof Ionicons.glyphMap; on?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={() => (tap(), onPress())} style={({ pressed }) => [styles.tool, pressed && { backgroundColor: S.accent }]}>
      {({ pressed }) => (
        <>
          <Ionicons name={icon} size={16} color={pressed ? S.onAccent : on ? S.accent : S.text} />
          <Text style={[styles.toolText, { color: pressed ? S.onAccent : on ? S.accent : S.text }]}>{label}</Text>
        </>
      )}
    </Pressable>
  );
}

/** Ligne de choix (abonnement, langue). */
function Choices({ list, selected, onSelect }: { list: DeckChoice[]; selected?: string; onSelect?: (id: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingBottom: 10 }}>
      {list.map((c) => {
        const on = c.id === selected;
        return (
          <Pressable key={c.id} onPress={() => (tap(), onSelect?.(c.id))} style={[styles.tool, on && { backgroundColor: 'rgba(139,212,80,0.18)' }]}>
            <Text style={[styles.toolText, { color: on ? S.accent : S.text }]}>{c.label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function LiveDeck({
  all,
  categories,
  selectedCategory,
  onCategory,
  channels,
  nowOf,
  scheduleOf,
  isFav,
  opening,
  onPlay,
  onLong,
  onMatches,
  loading,
  error,
  onRetry,
  sources = [],
  selectedSource,
  onSource,
  langs = [],
  selectedLang,
  onLang,
  query = '',
  onQuery,
}: {
  all: string;
  categories: DeckCategory[];
  selectedCategory: string;
  onCategory: (id: string) => void;
  channels: MergedChannel[];
  nowOf: (name: string) => DeckProg | null;
  scheduleOf: (name: string) => DeckProg[];
  isFav: (e: MergedChannel) => boolean;
  opening: string | null;
  onPlay: (e: MergedChannel, v?: ChannelVariant) => void;
  onLong: (e: MergedChannel) => void;
  onMatches: () => void;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Plusieurs abonnements : une pastille par source */
  sources?: DeckChoice[];
  selectedSource?: string;
  onSource?: (id: string) => void;
  /** Liste brute (non rangée par le serveur) : choix de la langue */
  langs?: DeckChoice[];
  selectedLang?: string;
  onLang?: (id: string) => void;
  /** Recherche d'une chaîne (affichée si onQuery est donné) */
  query?: string;
  onQuery?: (q: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const now = useMinuteClock();
  const [selKey, setSelKey] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  useEffect(() => setSelKey(null), [selectedCategory]);
  const selIndex = useMemo(() => Math.max(0, channels.findIndex((c) => c.key === selKey)), [channels, selKey]);
  const sel = channels[selIndex] ?? null;
  const prog = sel ? nowOf(sel.name) : null;
  const upcoming = sel ? scheduleOf(sel.name).filter((p) => p.start >= (prog?.end ?? now)) : [];
  const cat = categories.find((c) => c.id === selectedCategory);

  const stage = (
    <View style={{ paddingHorizontal: 16 }}>
      <View style={styles.headRow}>
        <UniverseSwitch />
        <View style={{ flex: 1 }} />
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={styles.clock}>{hhmm(now)}</Text>
          <Text style={styles.date}>{new Date(now).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' })}</Text>
        </View>
      </View>
      {/* La scène : image 16:9, badge EN DIRECT, chaîne en bas à gauche */}
      <View style={styles.video}>
        {prog?.img ? (
          <Image source={prog.img} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} />
        ) : sel?.logo ? (
          <Image source={sel.logo} style={{ width: '45%', height: '45%' }} contentFit="contain" />
        ) : (
          <Ionicons name="tv-outline" size={36} color={S.dim} />
        )}
        <LinearGradient colors={['transparent', 'rgba(0,0,0,0.72)']} locations={[0.58, 1]} style={StyleSheet.absoluteFill} />
        {sel ? (
          <>
            <View style={styles.live}>
              <View style={styles.liveDot} />
              <Text style={styles.liveText}>EN DIRECT</Text>
            </View>
            <View style={styles.videoChannel}>
              <Plate uri={sel.logo} w={44} h={32} />
              <View style={{ flexShrink: 1 }}>
                <Text style={styles.videoNum}>{selIndex + 1}</Text>
                <Text style={styles.videoName} numberOfLines={1}>
                  {sel.name}
                </Text>
              </View>
            </View>
          </>
        ) : null}
      </View>
      {/* Le programme */}
      {prog ? (
        <View style={{ marginTop: 16, gap: 6 }}>
          <Text style={styles.progTitle} numberOfLines={2}>
            {prog.title}
          </Text>
          <Text style={styles.progTimes}>
            {hhmm(prog.start)} – {hhmm(prog.end)}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 }}>
            <Progress f={progressOf(prog, now)} style={{ flex: 1 }} />
            <Text style={styles.left}>{leftText(minutesLeft(prog, now))}</Text>
          </View>
          {prog.desc ? (
            <Text style={styles.desc} numberOfLines={3}>
              {prog.desc}
            </Text>
          ) : null}
          {upcoming.length ? (
            <View style={{ flexDirection: 'row', gap: 16, marginTop: 4 }}>
              {upcoming.slice(0, 2).map((p, i) => (
                <Text key={p.start} style={[styles.next, { color: i ? S.muted : S.text, flexShrink: 1 }]} numberOfLines={1}>
                  <Text style={{ color: i ? S.muted : S.accent, fontWeight: '800' }}>{hhmm(p.start)}</Text> {p.title}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : sel ? (
        <View style={{ marginTop: 16, gap: 4 }}>
          <Text style={styles.progTitle}>{sel.name}</Text>
          <Text style={styles.progTimes}>Pas de programme annoncé pour cette chaîne</Text>
        </View>
      ) : null}

      {/* En-tête de la liste et outils */}
      <Pressable onPress={() => (tap(), setSheet(true))} style={styles.titleRow}>
        <Text style={styles.h1}>Live TV</Text>
        <Ionicons name="chevron-back" size={14} color={S.muted} style={{ marginBottom: 4 }} />
        <Text style={styles.crumb} numberOfLines={1}>
          {cat?.label ?? ''}
        </Text>
        <Text style={styles.crumbCount}>· {channels.length} chaîne{channels.length > 1 ? 's' : ''}</Text>
      </Pressable>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingBottom: 10 }}>
        <Tool label="Catégories" icon="list-outline" onPress={() => setSheet(true)} />
        {categories.some((c) => c.id === 'Favoris') ? (
          <Tool label="Favoris" icon="heart-outline" on={selectedCategory === 'Favoris'} onPress={() => onCategory(selectedCategory === 'Favoris' ? (categories.find((c) => c.id !== 'Favoris' && c.id !== all)?.id ?? all) : 'Favoris')} />
        ) : null}
        <Tool label="Matchs" icon="trophy-outline" onPress={onMatches} />
      </ScrollView>
      {sources.length > 1 ? <Choices list={sources} selected={selectedSource} onSelect={onSource} /> : null}
      {langs.length > 1 ? <Choices list={langs} selected={selectedLang} onSelect={onLang} /> : null}
      {onQuery ? (
        <View style={styles.search}>
          <Ionicons name="search" size={17} color={S.muted} />
          <TextInput
            value={query}
            onChangeText={onQuery}
            placeholder="Chercher une chaîne"
            placeholderTextColor={S.dim}
            style={styles.searchInput}
            autoCorrect={false}
            clearButtonMode="while-editing"
          />
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: S.page }}>
      {/* Halo vert en haut à gauche et bleu en bas à droite (fond « Stage ») */}
      <LinearGradient colors={['rgba(139,212,80,0.20)', 'rgba(139,212,80,0)']} start={{ x: 0, y: 0 }} end={{ x: 0.7, y: 0.45 }} style={StyleSheet.absoluteFill} />
      <LinearGradient colors={['rgba(96,120,255,0)', 'rgba(96,120,255,0.12)']} start={{ x: 0.3, y: 0.5 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
      <FlatList
        data={channels}
        keyExtractor={(e) => e.key}
        ListHeaderComponent={stage}
        contentContainerStyle={{ paddingTop: insets.top + 6, paddingBottom: TAB_SPACE + 10 }}
        initialNumToRender={14}
        windowSize={7}
        ListEmptyComponent={loading ? <ActivityIndicator color={S.text} style={{ marginTop: 30 }} /> : (
          <View style={{ alignItems: 'center', gap: 12 }}>
            <Text style={styles.empty}>{error ?? (query ? 'Aucune chaîne ne correspond.' : 'Aucune chaîne ici.')}</Text>
            {error && onRetry ? <Tool label="Réessayer" icon="refresh" onPress={onRetry} /> : null}
          </View>
        )}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item, index }) => {
          const on = item.key === sel?.key;
          const p = nowOf(item.name);
          const quals = [...new Set(item.variants.map((v) => v.quality || 'SD'))].slice(0, 2);
          return (
            <Pressable
              onPress={() => {
                tap();
                if (on) onPlay(item);
                else setSelKey(item.key);
              }}
              onLongPress={() => onLong(item)}
              style={[styles.row, on && styles.rowOn]}>
              {on ? <LinearGradient colors={['rgba(139,212,80,0.34)', 'rgba(139,212,80,0.14)']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={[StyleSheet.absoluteFill, { borderRadius: 12 }]} /> : null}
              <Text style={[styles.num, on && { color: '#D9E6E1' }]}>{index + 1}</Text>
              <Plate uri={item.logo} w={54} h={38} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.name} numberOfLines={1}>
                  {item.name}
                </Text>
                {p ? (
                  <>
                    <Text style={[styles.sub, on && { color: '#D9E6E1' }]} numberOfLines={1}>
                      {p.title}
                      <Text style={{ opacity: 0.6 }}> · {leftText(minutesLeft(p, now))}</Text>
                    </Text>
                    <Progress f={progressOf(p, now)} flat style={{ width: '70%', marginTop: 4 }} />
                  </>
                ) : null}
              </View>
              {opening === item.key ? (
                <ActivityIndicator color={S.text} size="small" />
              ) : (
                <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}>
                  {quals.map((q) => (
                    <Pressable key={q} hitSlop={4} onPress={() => onPlay(item, item.variants.find((v) => (v.quality || 'SD') === q))}>
                      <Tag text={q} />
                    </Pressable>
                  ))}
                  {isFav(item) ? <Ionicons name="heart" size={15} color={S.accent} /> : null}
                </View>
              )}
            </Pressable>
          );
        }}
      />

      {/* Feuille des catégories */}
      <Modal visible={sheet} transparent animationType="fade" onRequestClose={() => setSheet(false)}>
        <Pressable style={styles.scrim} onPress={() => setSheet(false)}>
          <Pressable style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]} onPress={() => {}}>
            <Text style={styles.sheetTitle}>Catégories</Text>
            <ScrollView style={{ maxHeight: 480 }}>
              {categories.map((c) => {
                const on = c.id === selectedCategory;
                return (
                  <Pressable
                    key={c.id}
                    onPress={() => {
                      tap();
                      onCategory(c.id);
                      setSheet(false);
                    }}
                    style={({ pressed }) => [styles.sheetItem, pressed && { backgroundColor: S.accent }]}>
                    {({ pressed }) => (
                      <>
                        {on && !pressed ? <View style={styles.selDot} /> : null}
                        <Ionicons name={catIcon(c.id, all)} size={19} color={pressed ? S.onAccent : on ? S.accent : S.muted} />
                        <Text style={[styles.sheetText, { color: pressed ? S.onAccent : on ? S.accent : S.item }]} numberOfLines={1}>
                          {c.label}
                        </Text>
                        <Text style={[styles.sheetCount, pressed && { color: S.onAccent }]}>{c.count}</Text>
                      </>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  headRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  clock: { color: S.accent, fontSize: 26, fontWeight: '800', fontVariant: ['tabular-nums'], letterSpacing: -0.5 },
  date: { color: S.muted, fontSize: 12, fontWeight: '500' },
  video: { aspectRatio: 16 / 9, borderRadius: 16, backgroundColor: '#000', overflow: 'hidden', alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)' },
  live: { position: 'absolute', top: 12, left: 12, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#FF4D4D' },
  liveText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 0.8 },
  videoChannel: { position: 'absolute', left: 14, bottom: 12, right: 14, flexDirection: 'row', alignItems: 'center', gap: 10 },
  videoNum: { color: '#CFD8D4', fontSize: 11, fontWeight: '600' },
  videoName: { color: '#fff', fontSize: 15, fontWeight: '700' },
  progTitle: { color: S.text, fontSize: 24, fontWeight: '800', letterSpacing: -0.3 },
  progTimes: { color: S.muted, fontSize: 14 },
  left: { color: S.muted, fontSize: 12, fontVariant: ['tabular-nums'] },
  desc: { color: '#CCD6D2', fontSize: 14, lineHeight: 21, marginTop: 6 },
  next: { fontSize: 13 },
  titleRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginTop: 22, marginBottom: 12 },
  h1: { color: S.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.6 },
  crumb: { color: S.accent, fontSize: 14, fontWeight: '700', marginBottom: 3, flexShrink: 1 },
  crumbCount: { color: S.muted, fontSize: 14, fontWeight: '500', marginBottom: 3 },
  tool: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 34, paddingHorizontal: 12, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.06)' },
  toolText: { fontSize: 13, fontWeight: '700' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 44, paddingHorizontal: 12, marginBottom: 10, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.06)' },
  searchInput: { flex: 1, color: S.text, fontSize: 15, paddingVertical: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 10, paddingHorizontal: 10, height: 66, borderRadius: 12 },
  rowOn: { borderWidth: 1.5, borderColor: S.focus, shadowColor: S.accent, shadowOpacity: 0.35, shadowRadius: 14, shadowOffset: { width: 0, height: 0 } },
  num: { width: 26, textAlign: 'right', color: S.dim, fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  name: { color: S.text, fontSize: 15, fontWeight: '700' },
  sub: { color: S.muted, fontSize: 12 },
  empty: { color: S.muted, marginTop: 30, textAlign: 'center' },
  scrim: { flex: 1, backgroundColor: 'rgba(2,5,6,0.55)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: S.glass, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 16, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.07)' },
  sheetTitle: { color: S.text, fontSize: 20, fontWeight: '800', marginLeft: 8, marginBottom: 10 },
  sheetItem: { flexDirection: 'row', alignItems: 'center', gap: 12, height: 46, paddingHorizontal: 12, borderRadius: 12 },
  sheetText: { flex: 1, fontSize: 15, fontWeight: '600' },
  sheetCount: { color: S.dim, fontSize: 13, fontWeight: '600' },
  selDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: S.accent, marginRight: -4 },
});
