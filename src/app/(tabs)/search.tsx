import { Ionicons } from '@expo/vector-icons';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { FocusPressable as Pressable } from '@/components/tv';

import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PosterCard, ScreenTitle, SegChip, SetupPrompt } from '@/components/ui';
import { C, R, TAB_SPACE } from '@/constants/theme';
import { openMedia } from '@/lib/navigation';
import { hasTmdb, useSettings } from '@/lib/settings';
import { itemTitle, itemYear, tmdb, tmdbImg, type MediaType, type TmdbItem } from '@/lib/tmdb';
import { smartSearch } from '@/lib/smart-search';
import { useLibrary } from '@/lib/use-library';

type Filter = 'all' | MediaType;
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'Tout' },
  { value: 'movie', label: 'Films' },
  { value: 'tv', label: 'Séries' },
];

/** Recherche rapide par thème : tous les titres du thème, du plus récent au plus ancien */
type Theme = { id: string; label: string; icon: keyof typeof Ionicons.glyphMap; genre?: number; tvGenre?: number; keyword?: string; companies?: number[]; tvCompanies?: number[] };
const THEMES: Theme[] = [
  // Disney : Walt Disney Pictures, Walt Disney Animation Studios, Pixar (les classiques comme les nouveaux)
  { id: 'disney', label: 'Disney', icon: 'sparkles-outline', companies: [2, 6125, 3], tvCompanies: [2, 3475] },
  { id: 'noel', label: 'Noël', icon: 'snow-outline', keyword: 'christmas' },
  { id: 'halloween', label: 'Halloween', icon: 'moon-outline', keyword: 'halloween' },
  { id: 'valentin', label: 'Saint-Valentin', icon: 'heart-outline', keyword: "valentine's day" },
  { id: 'action', label: 'Action', icon: 'flash-outline', genre: 28, tvGenre: 10759 },
  { id: 'comedie', label: 'Comédie', icon: 'happy-outline', genre: 35, tvGenre: 35 },
  { id: 'horreur', label: 'Horreur', icon: 'skull-outline', genre: 27, tvGenre: 9648 },
  { id: 'thriller', label: 'Thriller', icon: 'eye-outline', genre: 53, tvGenre: 80 },
  { id: 'sf', label: 'Science-fiction', icon: 'planet-outline', genre: 878, tvGenre: 10765 },
  { id: 'aventure', label: 'Aventure', icon: 'compass-outline', genre: 12, tvGenre: 10759 },
  { id: 'animation', label: 'Animation', icon: 'color-palette-outline', genre: 16, tvGenre: 16 },
  { id: 'famille', label: 'Famille', icon: 'people-outline', genre: 10751, tvGenre: 10751 },
  { id: 'romance', label: 'Romance', icon: 'rose-outline', genre: 10749, tvGenre: 18 },
  { id: 'drame', label: 'Drame', icon: 'film-outline', genre: 18, tvGenre: 18 },
  { id: 'crime', label: 'Policier', icon: 'finger-print-outline', genre: 80, tvGenre: 80 },
  { id: 'guerre', label: 'Guerre', icon: 'medal-outline', genre: 10752, tvGenre: 10768 },
  { id: 'docu', label: 'Documentaire', icon: 'videocam-outline', genre: 99, tvGenre: 99 },
  { id: 'superheros', label: 'Super-héros', icon: 'shield-half-outline', keyword: 'superhero' },
];

export default function Search() {
  const { settings } = useSettings();
  const badge = useLibrary();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [results, setResults] = useState<TmdbItem[]>([]);
  // Titre trouvé malgré une faute d'orthographe (« Résultats pour … »)
  const [corrected, setCorrected] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);
  const [theme, setTheme] = useState<Theme | null>(null);
  const [themeOpen, setThemeOpen] = useState(false);
  const [themePage, setThemePage] = useState({ page: 1, total: 1 });
  const [moreBusy, setMoreBusy] = useState(false);

  // Thème : page suivante en arrivant en bas de la liste
  const loadMoreTheme = async () => {
    if (!theme || query.trim().length >= 2 || moreBusy || themePage.page >= themePage.total) return;
    const type: MediaType = filter === 'tv' ? 'tv' : 'movie';
    setMoreBusy(true);
    try {
      const r = await tmdb.themed(settings, type, {
        genre: type === 'tv' ? theme.tvGenre : theme.genre,
        keyword: theme.keyword,
        companies: type === 'tv' ? theme.tvCompanies : theme.companies,
        page: themePage.page + 1,
      });
      setResults((cur) => {
        const seen = new Set(cur.map((x) => x.id));
        return [...cur, ...r.results.filter((x) => !seen.has(x.id))];
      });
      setThemePage({ page: themePage.page + 1, total: r.totalPages });
    } catch {
    } finally {
      setMoreBusy(false);
    }
  };

  const cols = width > 700 ? 5 : 3;
  const gap = 12;
  const cardW = Math.floor((width - 32 - gap * (cols - 1)) / cols);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setError(null);
      // Pas de texte mais un thème choisi : tous les titres du thème, du plus récent au plus ancien
      if (theme) {
        const id = ++reqId.current;
        const type: MediaType = filter === 'tv' ? 'tv' : 'movie';
        const genre = type === 'tv' ? theme.tvGenre : theme.genre;
        const companies = type === 'tv' ? theme.tvCompanies : theme.companies;
        if (!genre && !theme.keyword && !companies?.length) {
          setResults([]);
          return;
        }
        setLoading(true);
        setThemePage({ page: 1, total: 1 });
        tmdb
          .themed(settings, type, { genre, keyword: theme.keyword, companies })
          .then((r) => {
            if (id !== reqId.current) return;
            setResults(r.results);
            setThemePage({ page: 1, total: r.totalPages });
          })
          .catch((e) => id === reqId.current && setError(e?.message ?? 'Erreur'))
          .finally(() => id === reqId.current && setLoading(false));
      } else setResults([]);
      return;
    }
    const id = ++reqId.current;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        // Fautes d'orthographe tolérées : d'autres recherches si rien de proche, puis classement par ressemblance
        const res = await smartSearch(settings, q, filter);
        if (id === reqId.current) {
          setResults(res.results);
          setCorrected(res.corrected);
          setError(null);
        }
      } catch (e: any) {
        if (id === reqId.current) setError(e?.message ?? 'Erreur');
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [query, filter, settings, theme]);

  if (!hasTmdb(settings)) return <SetupPrompt />;

  return (
    <View style={{ flex: 1, backgroundColor: C.bg, paddingTop: insets.top }}>
      <ScreenTitle title="Recherche" />
      <View style={styles.searchBar}>
        <Ionicons name="search" size={18} color={C.textDim} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Film, série…"
          placeholderTextColor={C.textFaint}
          style={styles.input}
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
        {loading && <ActivityIndicator color={C.accent} size="small" />}
      </View>
      <View style={styles.filters}>
        {FILTERS.map((f) => (
          <SegChip key={f.value} label={f.label} on={filter === f.value} onPress={() => setFilter(f.value)} />
        ))}
        {/* Menu déroulant des thèmes */}
        <SegChip
          label={theme ? theme.label : 'Thèmes'}
          icon="chevron-down"
          on={Boolean(theme)}
          onPress={() => setThemeOpen(true)}
        />
      </View>
      {theme && query.trim().length < 2 ? (
        <Text style={styles.themeHint}>
          {filter === 'tv' ? 'Toutes les séries' : 'Tous les films'} « {theme.label} », du plus récent au plus ancien
        </Text>
      ) : null}
      <Modal visible={themeOpen} transparent animationType="fade" onRequestClose={() => setThemeOpen(false)}>
        <Pressable style={styles.menuBg} onPress={() => setThemeOpen(false)}>
          <View style={styles.menu}>
            <ScrollView>
              <Pressable
                onPress={() => {
                  setTheme(null);
                  setThemeOpen(false);
                }}
                style={styles.menuItem}>
                <Text style={styles.menuText}>Aucun thème</Text>
              </Pressable>
              {THEMES.map((t) => (
                <Pressable
                  key={t.id}
                  onPress={() => {
                    setTheme(t);
                    setQuery('');
                    setThemeOpen(false);
                  }}
                  style={[styles.menuItem, theme?.id === t.id && { backgroundColor: C.accentSoft }]}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <Ionicons name={t.icon} size={18} color={theme?.id === t.id ? C.text : C.textDim} />
                    <Text style={styles.menuText}>{t.label}</Text>
                  </View>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
      {error ? <Text style={styles.msg}>Erreur : {error}</Text> : null}
      {corrected && query.trim() ? <Text style={styles.msg}>Résultats pour « {corrected} »</Text> : null}
      {!error && !loading && query.trim().length >= 2 && results.length === 0 ? (
        <Text style={styles.msg}>Aucun résultat.</Text>
      ) : null}
      <FlatList
        key={cols}
        data={results}
        numColumns={cols}
        keyExtractor={(r) => `${r.media_type}:${r.id}`}
        keyboardDismissMode="on-drag"
        onEndReached={loadMoreTheme}
        onEndReachedThreshold={0.6}
        ListFooterComponent={moreBusy ? <ActivityIndicator color={C.textDim} style={{ marginVertical: 20 }} /> : null}
        contentContainerStyle={{ padding: 16, paddingBottom: TAB_SPACE, gap: 18 }}
        columnWrapperStyle={{ gap }}
        renderItem={({ item: r }) => {
          const type = r.media_type as MediaType;
          return (
            <PosterCard
              width={cardW}
              item={{
                key: `${type}:${r.id}`,
                title: itemTitle(r),
                poster: tmdbImg(r.poster_path),
                ids: { tmdb: r.id, type },
                subtitle: `${type === 'movie' ? 'Film' : 'Série'}${itemYear(r) ? ` · ${itemYear(r)}` : ''}`,
                badge: badge(type, r.id),
                onPress: () => openMedia(type, r.id),
              }}
            />
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 16,
    paddingHorizontal: 14,
    backgroundColor: C.surfaceHigh,
    borderRadius: R.md,
  },
  input: { flex: 1, color: C.text, fontSize: 16, paddingVertical: 12 },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16, marginTop: 12 },
  filter: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999, backgroundColor: C.surfaceHigh },
  filterOn: { backgroundColor: C.text },
  filterText: { color: C.textDim, fontSize: 13, fontWeight: '700' },
  msg: { color: C.textDim, textAlign: 'center', marginTop: 24 },
  themeHint: { color: C.textDim, fontSize: 13, paddingHorizontal: 16, marginTop: 10 },
  menuBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', padding: 40 },
  menu: { backgroundColor: C.surface, borderRadius: 28, maxHeight: '75%', padding: 10 },
  // Pastilles rondes
  menuItem: { paddingVertical: 12, paddingHorizontal: 18, borderRadius: 999, backgroundColor: C.surfaceHigh, marginVertical: 4 },
  menuText: { color: C.text, fontSize: 16, fontWeight: '600' },
});
