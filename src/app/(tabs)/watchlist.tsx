// Onglet « À voir » : mur d'affiches, sans texte. En haut, le dernier ajout en grand ; toucher = la fiche,
// appui long = retirer. Une petite pastille dit seulement si une sortie est à venir.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, RefreshControl, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FocusPressable as Pressable } from '@/components/tv';
import { ScreenTitle, tap } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { openMedia } from '@/lib/navigation';
import { useSettings } from '@/lib/settings';
import { watchlist, useWatchlist, type WatchItem } from '@/lib/watchlist';

type Filter = 'all' | 'movie' | 'tv';
const FILTERS: [Filter, string][] = [
  ['all', 'Tout'],
  ['movie', 'Films'],
  ['tv', 'Séries'],
];

/** « 12 déc. » si la date est à venir, sinon rien */
const soon = (d?: string | null) => {
  if (!d) return null;
  const t = Date.parse(d);
  if (!t || t < Date.now() - 86400e3) return null;
  return new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
};

export default function WatchlistScreen() {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const { width } = useWindowDimensions();
  const { items, error, reload } = useWatchlist();
  const [filter, setFilter] = useState<Filter>('all');
  const [refreshing, setRefreshing] = useState(false);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload])
  );

  const cols = width > 1000 ? 6 : width > 700 ? 5 : 3;
  const gap = 10;
  const cardW = Math.floor((width - 32 - (cols - 1) * gap) / cols);
  const list = useMemo(() => (items ?? []).filter((x) => filter === 'all' || x.type === filter), [items, filter]);
  // Le dernier ajouté, en grand (avec une image de fond)
  const hero = useMemo(() => [...list].filter((x) => x.backdrop).sort((a, b) => b.addedAt.localeCompare(a.addedAt))[0] ?? null, [list]);
  const grid = useMemo(() => list.filter((x) => x !== hero), [list, hero]);

  const remove = (x: WatchItem) => {
    tap();
    Alert.alert('Retirer de « À voir » ?', x.title, [
      { text: 'Annuler', style: 'cancel' },
      { text: 'Retirer', style: 'destructive', onPress: () => watchlist.remove(settings, x.type, x.tmdbId).catch(() => reload()) },
    ]);
  };

  const header = (
    <View style={{ paddingBottom: 14 }}>
      <ScreenTitle title="À voir" />
      <View style={styles.seg}>
        {FILTERS.map(([id, label]) => (
          <Pressable key={id} onPress={() => (tap(), setFilter(id))} style={[styles.segBtn, filter === id && styles.segOn]}>
            <Text style={[styles.segText, filter === id && { color: '#000' }]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {hero ? (
        <Pressable onPress={() => openMedia(hero.type, hero.tmdbId)} onLongPress={() => remove(hero)} style={({ pressed }) => [styles.hero, pressed && { transform: [{ scale: 0.985 }] }]}>
          <Image source={{ uri: hero.backdrop }} style={StyleSheet.absoluteFill} contentFit="cover" transition={250} />
          <LinearGradient colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.75)']} style={StyleSheet.absoluteFill} />
          {hero.poster ? <Image source={{ uri: hero.poster }} style={styles.heroPoster} contentFit="cover" /> : null}
          {soon(hero.digital) ? <Badge label={soon(hero.digital)!} style={{ top: 12, right: 12 }} /> : null}
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: C.bg, paddingTop: insets.top }}>
      {items === null ? (
        <>
          <ScreenTitle title="À voir" />
          {error ? <Text style={styles.empty}>{error}</Text> : <ActivityIndicator color={C.text} style={{ marginTop: 40 }} />}
        </>
      ) : (
        <FlatList
          data={grid}
          key={cols}
          numColumns={cols}
          keyExtractor={(x) => `${x.type}:${x.tmdbId}`}
          ListHeaderComponent={header}
          columnWrapperStyle={{ gap, paddingHorizontal: 16 }}
          contentContainerStyle={{ paddingBottom: TAB_SPACE, gap }}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              tintColor={C.text}
              onRefresh={async () => {
                setRefreshing(true);
                await reload();
                setRefreshing(false);
              }}
            />
          }
          ListEmptyComponent={
            hero ? null : (
              <View style={{ alignItems: 'center', gap: 10, marginTop: 50, paddingHorizontal: 30 }}>
                <Ionicons name="bookmark-outline" size={40} color={C.textFaint} />
                <Text style={styles.empty}>{items.length ? 'Rien dans ce filtre.' : 'Ta liste est vide. Sur la fiche d’un film ou d’une série, touche le signet.'}</Text>
              </View>
            )
          }
          ListFooterComponent={list.length ? <Text style={styles.hint}>Appui long sur une affiche pour la retirer</Text> : null}
          renderItem={({ item: x }) => (
            <Pressable
              onPress={() => openMedia(x.type, x.tmdbId)}
              onLongPress={() => remove(x)}
              accessibilityLabel={x.title}
              style={({ pressed }) => [styles.poster, { width: cardW, height: Math.round(cardW * 1.5) }, pressed && { opacity: 0.8, transform: [{ scale: 0.97 }] }]}>
              {x.poster ? (
                <Image source={{ uri: x.poster }} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} recyclingKey={x.poster} />
              ) : (
                <View style={[StyleSheet.absoluteFill, styles.noPoster]}>
                  <Ionicons name={x.type === 'tv' ? 'tv-outline' : 'film-outline'} size={26} color={C.textFaint} />
                </View>
              )}
              {soon(x.digital) ? <Badge label={soon(x.digital)!} style={{ left: 6, bottom: 6 }} /> : null}
            </Pressable>
          )}
        />
      )}
    </View>
  );
}

/** Pastille « bientôt » (date de sortie à venir), en verre dépoli */
function Badge({ label, style }: { label: string; style: object }) {
  return (
    <View style={[styles.badge, style]}>
      <Ionicons name="time-outline" size={10} color="#fff" />
      <Text style={styles.badgeText}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  seg: { flexDirection: 'row', marginHorizontal: 16, marginBottom: 16, padding: 3, borderRadius: 12, backgroundColor: C.surfaceHigh },
  segBtn: { flex: 1, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: '#fff' },
  segText: { color: C.text, fontSize: 14, fontWeight: '700' },
  hero: { marginHorizontal: 16, aspectRatio: 16 / 9, borderRadius: 22, overflow: 'hidden', backgroundColor: C.surface, justifyContent: 'flex-end' },
  heroPoster: { width: 74, height: 111, borderRadius: 10, margin: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.35)' },
  poster: { borderRadius: 14, overflow: 'hidden', backgroundColor: C.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)' },
  noPoster: { alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 7, height: 20, borderRadius: 10, backgroundColor: 'rgba(0,0,0,0.6)' },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  empty: { color: C.textDim, fontSize: 14, lineHeight: 20, textAlign: 'center', paddingHorizontal: 16 },
  hint: { color: C.textFaint, fontSize: 12, textAlign: 'center', marginTop: 18 },
});
