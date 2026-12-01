import { ReplayEditor } from '@/components/replay-editor';
import { HomeShortcuts } from '@/components/home-shortcuts';
import { PlatformsRow } from '@/components/platforms-row';
import { ProfileRank } from '@/components/rank-shield';
import { Redirect, router, useFocusEffect } from 'expo-router';
import { AutoPerfScreen } from '@/components/auto-admin';
import { IS_AUDIO, IS_AUTO, IS_BOOKS } from '@/lib/variant';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCached } from '@/lib/cached';
import { StatusBar } from 'expo-status-bar';
import { Animated, Platform, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { BlurView } from 'expo-blur';
import { LinearGradient } from 'expo-linear-gradient';
import { AmbientReflection } from '@/components/ambient-reflection';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AnnouncementPopup } from '@/components/announcement';
import { TvHomeHeader } from '@/components/tv-backdrop';
import { UniverseSwitch } from '@/components/universe-switch';
import { tvInfoFromJf, type TvFocusInfo } from '@/lib/tv-focus';
import { Hero, heroFromTmdb, HeroTopBar, type HeroItem } from '@/components/hero';
import { HomeBackdrop, homeBackdropSource } from '@/components/home-backdrop';
import { JfRow, openJellyfin, playJellyfin } from '@/components/jf-cards';
import { isAnime, jf, jfImage, jfLogo, jfPoster, type JfItem } from '@/lib/jellyfin';
import { useSeason } from '@/lib/seasons';

import { PosterItem, Row } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { openMedia, openStremioMeta } from '@/lib/navigation';
import { orderRows, useAvailableRows } from '@/lib/home-layout';
import { nextMovieNight, type Reco } from '@/lib/recommend';
import { ratingsApi, type TopRated } from '@/lib/ratings';
import { Addon, hasTmdb, useSettings } from '@/lib/settings';
import { itemTitle, itemYear, tmdb, tmdbCall, tmdbImg, type MediaType, type TmdbItem } from '@/lib/tmdb';
import { useLibrary } from '@/lib/use-library';
import { catalogKey, fetchCatalog, metaYear, type StremioCatalog, type StremioMeta } from '@/lib/stremio';

const TYPE_LABEL: Record<string, string> = { movie: 'Films', series: 'Séries' };

function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    let alive = true;
    set({ loading: true });
    fn()
      .then((data) => alive && set({ data, loading: false }))
      .catch((e) => alive && set({ error: String(e?.message ?? e), loading: false }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

function CatalogRow({ addon, catalog, nonce }: { addon: Addon; catalog: StremioCatalog; nonce: number }) {
  const { settings } = useSettings();
  const data = useCached(`cat:${addon.base}:${catalogKey(catalog)}`, () => fetchCatalog(addon.base, catalog), { nonce });
  const loading = data === undefined;
  const error = null;

  const items: PosterItem[] = (data ?? []).slice(0, 40).map((m: StremioMeta) => ({
    key: `${m.type}:${m.id}`,
    title: m.name,
    poster: m.poster,
    ids: {
      imdb: m.id.match(/^tt\d+/)?.[0] ?? m.imdb_id,
      tmdb: m.id.startsWith('tmdb:') ? Number(m.id.slice(5)) : m.moviedb_id ? Number(m.moviedb_id) : undefined,
      type: m.type === 'movie' ? 'movie' : 'tv',
    },
    subtitle: metaYear(m)?.toString(),
    onPress: () => openStremioMeta(settings, m),
  }));

  const title = catalog.name || catalog.id;
  const type = TYPE_LABEL[catalog.type] ?? catalog.type;
  return <Row title={`${title} · ${type}`} subtitle={addon.name} items={items} loading={loading} error={error} />;
}

function Trending({ nonce, part }: { nonce: number; part: 'hero' | 'row' }) {
  const { settings } = useSettings();
  const badge = useLibrary();
  const data = useCached(settings.tmdbKey ? 'trending' : null, () => tmdb.trending(settings), { nonce });
  const loading = data === undefined;
  const error = null;
  const all = (data?.results ?? []).filter((r) => (r.media_type === 'movie' || r.media_type === 'tv') && r.poster_path);

  const season = useSeason();
  if (part === 'hero')
    return loading ? (
      <View style={{ height: 420 }} />
    ) : (
      <Hero items={all.slice(0, 6).map((r) => heroFromTmdb(r, badge(r.media_type as MediaType, r.id)))} season={season} />
    );

  const items: PosterItem[] = all.slice(6).map((r) => {
    const type = r.media_type as MediaType;
    return {
      key: `${type}:${r.id}`,
      title: itemTitle(r),
      poster: tmdbImg(r.poster_path),
      backdrop: r.backdrop_path ? tmdbImg(r.backdrop_path, 'w1280') : undefined,
      ids: { tmdb: r.id, type },
      subtitle: itemYear(r),
      badge: badge(type, r.id),
      onPress: () => openMedia(type, r.id),
    };
  });
  return <Row title="Tendances de la semaine" items={items} loading={loading} error={error} />;
}

/** Hero alimenté par les derniers ajouts du serveur Jellyfin. */
function JfHero({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const season = useSeason();
  // Uniquement les sorties récentes (année en cours et suivantes), dans l'ordre d'ajout ; affichées tout de suite depuis la dernière ouverture
  const raw = useCached(settings.jellyfin ? `jfhero:${settings.jellyfin.userId}` : null, () => jf.recentReleases(settings, { kind: 'both', limit: 24 }).catch(() => [] as JfItem[]), { nonce });
  const items = useMemo((): HeroItem[] | null => {
    if (!raw) return null;
    const Items = raw;
        const withArt = Items.filter((i) => i.ImageTags?.Primary && !isAnime(i)).slice(0, 7);
        return (
          withArt.map((i) => {
            const tmdbId = i.ProviderIds?.Tmdb ? Number(i.ProviderIds.Tmdb) : undefined;
            return {
              key: i.Id,
              title: i.Name,
              // Grande image d'accueil : pleine définition de l'écran (Retina ×3), compression minimale
              posterUrl: jfImage(settings, i.Id, 'Primary', { tag: i.ImageTags?.Primary, maxHeight: 2600, quality: 97 }),
              logoUrl: jfLogo(settings, i),
              tmdb: tmdbId ? { type: i.Type === 'Movie' ? 'movie' : 'tv', id: tmdbId } : undefined,
              genres: (i.Genres ?? []).slice(0, 3),
              meta: [i.Type === 'Movie' ? 'Film' : 'Série', i.ProductionYear, i.CommunityRating ? `★ ${i.CommunityRating.toFixed(1)}` : null]
                .filter(Boolean)
                .join('  •  '),
              badge: { state: 'available', label: 'Nouveau sur ton serveur', color: C.success },
              primary: { label: 'Lire', icon: 'play', onPress: () => (i.Type === 'Movie' ? playJellyfin(i) : openJellyfin(i)) },
              onOpen: () => openJellyfin(i),
            } as HeroItem;
          })
        );
  }, [raw, settings]);

  if (items === null) return <View style={{ height: 420 }} />;
  return <Hero items={items} season={season} />;
}

/**
 * Rangée de saison (ex. Halloween) : d'abord les titres du serveur (du plus récent au plus ancien),
 * puis des propositions TMDB qu'on n'a pas encore — un appui ouvre la fiche pour les demander.
 */
function SeasonJfRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const season = useSeason();
  const badge = useLibrary();
  const [owned, setOwned] = useState<JfItem[]>([]);
  const [ideas, setIdeas] = useState<PosterItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!season) return;
    let alive = true;
    setLoading(true);
    (async () => {
      let found: JfItem[] = [];
      if (settings.jellyfin && season.jfGenre) {
        const genres = (await jf.genres(settings).catch(() => [])).map((g) => g.Name).filter((n) => season.jfGenre!.test(n));
        if (genres.length) {
          const r = await jf
            .items(settings, { types: 'Movie,Series', genres: genres.join('|'), sort: 'PremiereDate,ProductionYear,SortName', order: 'Descending', limit: 40 })
            .catch(() => ({ Items: [] as JfItem[] }));
          found = r.Items;
        }
      }
      if (settings.jellyfin && season.jfSearch) {
        const res = await Promise.all(
          season.jfSearch.map((q) => jf.items(settings, { types: 'Movie,Series', search: q, limit: 20 }).catch(() => ({ Items: [] as JfItem[] })))
        );
        const seen = new Set(found.map((i) => i.Id));
        for (const r of res) for (const i of r.Items) if (!seen.has(i.Id)) (seen.add(i.Id), found.push(i));
        found.sort((a, b) => (b.ProductionYear ?? 0) - (a.ProductionYear ?? 0));
      }
      // Propositions : films du thème sur TMDB qui ne sont pas sur le serveur
      let props: PosterItem[] = [];
      if (hasTmdb(settings) && (season.tmdbGenres?.length || season.tmdbKeyword)) {
        const have = new Set(found.map((i) => Number(i.ProviderIds?.Tmdb)).filter(Boolean));
        const pages = await Promise.all(
          [1, 2].map((page) => tmdb.discover(settings, 'movie', { genres: season.tmdbGenres, keyword: season.tmdbKeyword, page }).catch(() => ({ results: [] })))
        );
        props = pages
          .flatMap((p) => p.results)
          .filter((r) => r.poster_path && !have.has(r.id))
          .slice(0, 30)
          .map((r) => ({
            key: `movie:${r.id}`,
            title: itemTitle(r),
            poster: tmdbImg(r.poster_path),
            backdrop: r.backdrop_path ? tmdbImg(r.backdrop_path, 'w1280') : undefined,
            ids: { tmdb: r.id, type: 'movie' as const },
            subtitle: `${itemYear(r) ?? ''}${itemYear(r) ? ' · ' : ''}À demander`,
            badge: badge('movie', r.id),
            onPress: () => openMedia('movie', r.id),
          }));
      }
      if (alive) {
        setOwned(found);
        setIdeas(props);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season?.id, settings.jellyfin?.token, settings.tmdbKey, nonce]);

  if (!season) return null;
  const items: PosterItem[] = [
    ...owned.map((i) => ({
      key: `jf:${i.Id}`,
      title: i.Name,
      poster: jfPoster(settings, i),
      subtitle: `${i.ProductionYear ?? ''}${i.ProductionYear ? ' · ' : ''}Sur ton serveur`,
      badge: { label: 'Disponible', color: '#2FBF71', state: 'available' as const },
      onPress: () => openJellyfin(i),
    })),
    ...ideas,
  ];
  return (
    <Row
      title={`${season.emoji} ${season.name}`}
      subtitle={owned.length && ideas.length ? 'Sur ton serveur, puis des idées à demander' : season.tagline}
      items={items}
      loading={loading && !items.length}
      accent={season.accent}
    />
  );
}

/** Sélection de saison à découvrir (TMDB), du plus récent au plus ancien. */
/** « Films du moment » : à l'affiche en France, sorties des 4 derniers mois bien notées, et tendances de la semaine, mélangés. */
function FreshRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const badge = useLibrary();
  const { data, loading, error } = useAsync(async () => {
    const day = (d: number) => new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10);
    const empty = { results: [] as TmdbItem[] };
    const [now, rated, trend] = await Promise.all([
      tmdbCall<{ results: TmdbItem[] }>(settings, '/movie/now_playing', { region: 'FR', page: 1 }).catch(() => empty),
      tmdbCall<{ results: TmdbItem[] }>(settings, '/discover/movie', {
        sort_by: 'popularity.desc',
        'primary_release_date.gte': day(120),
        'primary_release_date.lte': day(0),
        'vote_average.gte': 6.8,
        'vote_count.gte': 80,
      }).catch(() => empty),
      tmdbCall<{ results: TmdbItem[] }>(settings, '/trending/movie/week').catch(() => empty),
    ]);
    const lists: (TmdbItem & { _cinema?: boolean })[][] = [rated.results, now.results.map((r) => ({ ...r, _cinema: true })), trend.results];
    const seen = new Set<number>();
    const out: (TmdbItem & { _cinema?: boolean })[] = [];
    for (let i = 0; i < 20; i++)
      for (const l of lists) {
        const r = l[i];
        if (r && r.poster_path && !seen.has(r.id)) {
          seen.add(r.id);
          out.push(r);
        }
      }
    return out.slice(0, 45);
  }, [settings.tmdbKey, nonce]);
  const items: PosterItem[] = (data ?? []).map((r) => ({
    key: `movie:${r.id}`,
    title: itemTitle(r),
    poster: tmdbImg(r.poster_path),
    backdrop: r.backdrop_path ? tmdbImg(r.backdrop_path, 'w1280') : undefined,
    ids: { tmdb: r.id, type: 'movie' },
    subtitle: r._cinema ? 'Au cinéma' : r.vote_average ? `★ ${r.vote_average.toLocaleString('fr-FR', { maximumFractionDigits: 1 })}` : itemYear(r),
    badge: badge('movie', r.id),
    onPress: () => openMedia('movie', r.id),
  }));
  return <Row title="🎬 Films du moment" subtitle="À l'affiche, sorties récentes et films bien notés" items={items} loading={loading} error={error} />;
}

function SeasonTmdbRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const season = useSeason();
  const badge = useLibrary();
  const { data, loading, error } = useAsync(async () => {
    if (!season) return [];
    const pages = await Promise.all(
      [1, 2].map((page) => tmdb.discover(settings, 'movie', { genres: season.tmdbGenres, keyword: season.tmdbKeyword, page }))
    );
    return pages.flatMap((p) => p.results).filter((r) => r.poster_path);
  }, [season?.id, settings.tmdbKey, nonce]);
  if (!season) return null;
  const items: PosterItem[] = (data ?? []).map((r) => ({
    key: `movie:${r.id}`,
    title: itemTitle(r),
    poster: tmdbImg(r.poster_path),
    backdrop: r.backdrop_path ? tmdbImg(r.backdrop_path, 'w1280') : undefined,
    ids: { tmdb: r.id, type: 'movie' },
    subtitle: itemYear(r),
    badge: badge('movie', r.id),
    onPress: () => openMedia('movie', r.id),
  }));
  return (
    <Row
      title={`${season.emoji} ${season.name} · À découvrir`}
      subtitle={season.tagline}
      items={items}
      loading={loading}
      error={error}
      accent={season.accent}
    />
  );
}

/** Divertissement & replay : télé-réalité et émissions françaises du moment (Star Academy, L'amour est dans le pré…). */
function ReplayRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const badge = useLibrary();
  const { data, loading, error } = useAsync(async () => {
    if (!hasTmdb(settings)) return [];
    const since = new Date(Date.now() - 120 * 86400e3).toISOString().slice(0, 10);
    // Télé-réalité (10764) et talk-shows (10767) français, en cours de diffusion d'abord, puis les plus populaires
    const q = (extra: Record<string, string | number>) =>
      tmdbCall<{ results: any[] }>(settings, '/discover/tv', {
        with_genres: '10764|10767',
        with_origin_country: 'FR',
        include_adult: 'false',
        sort_by: 'popularity.desc',
        ...extra,
      }).then((r) => r.results ?? []);
    const [airing, popular] = await Promise.all([q({ 'air_date.gte': since }), q({ 'vote_count.gte': 3 })]);
    const seen = new Set<number>();
    return [...airing, ...popular].filter((r) => r.poster_path && !seen.has(r.id) && seen.add(r.id)).slice(0, 30);
  }, [settings.tmdbKey, nonce]);
  const [edit, setEdit] = useState(false);
  const mine = settings.replayShows ?? [];
  // Émissions choisies : seules elles s'affichent (sinon la sélection automatique)
  const src: any[] = mine.length ? mine.map((m) => ({ id: m.id, name: m.name, poster_path: m.poster })) : (data ?? []);
  const items: PosterItem[] = src.map((r: any) => ({
    key: `tv:${r.id}`,
    title: r.name,
    poster: tmdbImg(r.poster_path),
    backdrop: r.backdrop_path ? tmdbImg(r.backdrop_path, 'w1280') : undefined,
    ids: { tmdb: r.id, type: 'tv' },
    badge: badge('tv', r.id),
    onPress: () => openMedia('tv', r.id),
  }));
  return (
    <>
      <Row
        title="📺 Divertissement & replay"
        subtitle={mine.length ? 'Mes émissions' : 'Star Academy, L’amour est dans le pré…'}
        items={items}
        loading={!mine.length && loading}
        error={mine.length ? null : error}
        action={{ label: 'Modifier', onPress: () => setEdit(true) }}
      />
      <ReplayEditor visible={edit} onClose={() => setEdit(false)} suggestions={(data ?? []).map((r: any) => ({ id: r.id, name: r.name, poster: r.poster_path ?? null }))} />
    </>
  );
}

/** Titres les mieux notés par la famille (notes en étoiles du serveur Lumio). */
function FamilyTopRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const items: TopRated[] = useCached(settings.chatUrl && settings.jellyfin ? `familytop:${settings.jellyfin.userId}` : null, () => ratingsApi.top(settings), { nonce }) ?? [];
  if (!items.length) return null;
  const posters: PosterItem[] = items.map((r) => ({
    key: `${r.type}:${r.tmdbId}`,
    title: r.title,
    poster: r.poster,
    ids: { tmdb: r.tmdbId, type: r.type },
    subtitle: `Notes ${r.avg.toLocaleString('fr-FR', { maximumFractionDigits: 1 })}/10 · ${r.count} avis`,
    onPress: () => openMedia(r.type, r.tmdbId),
  }));
  return <Row title="⭐ Coups de cœur de la famille" items={posters} />;
}

/** « Prochaine soirée cinéma » : films pas encore vus, choisis d'après tes genres préférés (calcul local). */
function MovieNightRow({ nonce }: { nonce: number }) {
  const { settings } = useSettings();
  const [reco, setReco] = useState<Reco | null>(null);
  useEffect(() => {
    if (!settings.jellyfin) return;
    nextMovieNight(settings).then(setReco).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.jellyfin?.token, nonce]);
  if (!reco?.items.length) return null;
  return (
    <JfRow
      title={reco.because.length ? `🍿 Prochaine soirée cinéma · ${reco.because.slice(0, 2).join(', ')}` : '🍿 Prochaine soirée cinéma'}
      items={reco.items}
    />
  );
}

function JfDynamicRow({ kind, view, nonce }: { kind: 'continue' | 'nextup' | 'favorites' | 'jf-latest'; view?: JfItem; nonce: number }) {
  const { settings } = useSettings();
  const key = settings.jellyfin ? `jfrow:${settings.jellyfin.userId}:${kind}:${view?.Id ?? ''}` : null;
  const items =
    useCached(key, () =>
      kind === 'continue'
        ? jf.resume(settings)
        : kind === 'nextup'
          ? jf.nextUp(settings)
          : kind === 'favorites'
            ? jf.favorites(settings)
            : jf.recentReleases(settings, {
                parentId: view!.Id,
                kind: view?.CollectionType === 'movies' ? 'movies' : view?.CollectionType === 'tvshows' ? 'series' : 'both',
              }), { nonce }
    ) ?? [];
  const title =
    kind === 'continue' ? 'Reprendre' : kind === 'nextup' ? 'À suivre' : kind === 'favorites' ? 'Favoris' : `Derniers ajouts · ${view?.Name ?? ''}`;
  return (
    <JfRow
      title={title}
      items={items}
      wide={kind === 'continue' || kind === 'nextup'}
      onSeeAll={kind === 'jf-latest' && view ? () => router.push({ pathname: '/jellyfin/[id]', params: { id: view.Id } }) : undefined}
    />
  );
}

export default function HomeTab() {
  // Lumio Auto : onglet « Performance » (le serveur)
  if (IS_AUTO) return <AutoPerfScreen />;
  // Lumio Audio : pas d'accueil, on va à la bibliothèque
  if (IS_AUDIO) return <Redirect href="/listen" />;
  if (IS_BOOKS) return <Redirect href="/shelf" />;
  return <Home />;
}

function Home() {
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const [nonce, setNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  // Défilement : la barre du haut (fixe) prend un fond flouté dès qu'on descend
  const scrollY = useRef(new Animated.Value(0)).current;
  const { rows } = useAvailableRows(nonce);
  const ordered = orderRows(rows, settings.homeLayout).filter((r) => !r.hidden);
  const withHero = ordered[0]?.kind === 'hero';
  const season = useSeason();

  // ——— TV : accueil façon Nuvio — fond plein écran du titre sélectionné, infos en haut à gauche, rangées dessous ———
  const { height: screenH } = useWindowDimensions();
  const [tvInitial, setTvInitial] = useState<TvFocusInfo | null>(null);
  useEffect(() => {
    if (!Platform.isTV || !settings.jellyfin) return;
    jf.recentReleases(settings, { kind: 'both', limit: 8 })
      .then((items) => {
        const first = items.find((i) => !isAnime(i));
        if (first) setTvInitial(tvInfoFromJf(settings, first));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.jellyfin?.token, nonce]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    setNonce((n) => n + 1);
    setTimeout(() => setRefreshing(false), 800);
  }, []);

  if (Platform.isTV)
    return (
      <View style={{ flex: 1, backgroundColor: C.bg }}>
        {/* Fond uni : bandeau d'infos du titre sélectionné, puis les rangées */}
        <TvHomeHeader initial={tvInitial} height={Math.round(screenH * 0.27)} />
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 4, paddingBottom: 80 }} showsVerticalScrollIndicator={false}>
          {ordered
            .filter((r) => r.kind !== 'hero')
            .map((r) => {
              let el: React.ReactNode = null;
              switch (r.kind) {
                case 'season-jf':
                  el = <SeasonJfRow nonce={nonce} />;
                  break;
                case 'season-tmdb':
                  el = <SeasonTmdbRow nonce={nonce} />;
                  break;
                case 'fresh':
                  el = <FreshRow nonce={nonce} />;
                  break;
                case 'trending':
                  el = <Trending part="row" nonce={nonce} />;
                  break;
                case 'family-top':
                  el = <FamilyTopRow nonce={nonce} />;
                  break;
                case 'jf-reco':
                  el = <MovieNightRow nonce={nonce} />;
                  break;
                case 'catalog':
                  el = r.addon && r.catalog ? <CatalogRow addon={r.addon} catalog={r.catalog} nonce={nonce} /> : null;
                  break;
                default:
                  el = <JfDynamicRow kind={r.kind as 'continue' | 'nextup' | 'favorites' | 'jf-latest'} view={r.view} nonce={nonce} />;
              }
              return <View key={r.id}>{el}</View>;
            })}
        </ScrollView>
        <AnnouncementPopup />
      </View>
    );

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <StatusBar style="light" />
      <Animated.ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: withHero ? 0 : insets.top + (IS_AUTO || Platform.isTV ? 60 : 100), paddingBottom: TAB_SPACE }}
        scrollEventThrottle={16}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: true })}
        refreshControl={Platform.isTV ? undefined :
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={C.text} progressViewOffset={insets.top} />
        }>
        {/* Reflet de l'image du haut : ses couleurs coulent sous les rangées au lieu d'un noir brutal */}
        {withHero ? <AmbientReflection /> : null}
        {ordered.map((r, idx) => {
          const spacer = idx === 1 && withHero ? <View key="sp" style={{ height: 20 }} /> : null;
          // Plateformes (Netflix, Disney+…) : juste après le carrousel du haut
          const platforms = (withHero ? idx === 1 : idx === 0) ? (
            <View key="pf">
              <PlatformsRow />
              {/* Divertissement & replay : juste après les plateformes */}
              {!IS_AUTO ? <ReplayRow nonce={nonce} /> : null}
            </View>
          ) : null;
          let el: React.ReactNode = null;
          switch (r.kind) {
            case 'hero': {
              // Fond choisi (Halloween, Noël, photo) à la place du carrousel des titres
              const bg = homeBackdropSource(settings, season);
              el = bg ? <HomeBackdrop source={bg} /> : settings.jellyfin ? <JfHero nonce={nonce} /> : <Trending part="hero" nonce={nonce} />;
              break;
            }
            case 'season-jf':
              el = <SeasonJfRow nonce={nonce} />;
              break;
            case 'season-tmdb':
              el = <SeasonTmdbRow nonce={nonce} />;
              break;
            case 'fresh':
              el = <FreshRow nonce={nonce} />;
              break;
            case 'trending':
              el = <Trending part="row" nonce={nonce} />;
              break;
            case 'family-top':
              el = <FamilyTopRow nonce={nonce} />;
              break;
            case 'jf-reco':
              el = <MovieNightRow nonce={nonce} />;
              break;
            case 'catalog':
              el = r.addon && r.catalog ? <CatalogRow addon={r.addon} catalog={r.catalog} nonce={nonce} /> : null;
              break;
            default:
              el = <JfDynamicRow kind={r.kind as 'continue' | 'nextup' | 'favorites' | 'jf-latest'} view={r.view} nonce={nonce} />;
          }
          return (
            <View key={r.id}>
              {spacer}
              {platforms}
              {el}
            </View>
          );
        })}
        {settings.addons.length === 0 && !hasTmdb(settings) && !settings.jellyfin && (
          <View style={{ padding: 24 }}>
            <Text style={{ color: C.textDim, textAlign: 'center' }}>
              Ajoute un addon Stremio ou ta clé TMDB dans Profil pour remplir l'accueil.
            </Text>
          </View>
        )}
      </Animated.ScrollView>

      {/* Barre du haut fixe : transparente sur l'image, puis fond flouté dès qu'on fait défiler */}
      <View style={[styles.top, { paddingTop: insets.top + 6 }]} pointerEvents="box-none">
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { opacity: scrollY.interpolate({ inputRange: [40, 160], outputRange: [0, 1], extrapolate: 'clamp' }) }]}>
          <BlurView intensity={45} tint="dark" style={StyleSheet.absoluteFill} />
          <LinearGradient colors={['rgba(0,0,0,0.55)', 'rgba(0,0,0,0.35)']} style={StyleSheet.absoluteFill} />
          <View style={styles.topLine} />
        </Animated.View>
        <HeroTopBar
          title="Lumio"
          season={season}
          // Nom du profil avec son rang à la place de « Lumio » ; un appui ouvre les stats et les bonus de rang
          lead={settings.chatUrl && settings.jellyfin ? <ProfileRank nonce={nonce} /> : undefined}
          right={<HomeShortcuts onCustomize={() => router.push('/customize')} />}
        />
        {/* Univers : Films & séries (ici), Livres audio, Livres */}
        <UniverseSwitch style={{ marginLeft: 16, marginTop: 6 }} />
      </View>
      {/* Message épinglé par l'admin, tant qu'il n'a pas été lu */}
      <AnnouncementPopup />
    </View>
  );
}

const styles = StyleSheet.create({
  top: { position: 'absolute', top: 0, left: 0, right: 0, paddingBottom: 10 },
  topLine: { position: 'absolute', left: 0, right: 0, bottom: 0, height: StyleSheet.hairlineWidth, backgroundColor: 'rgba(255,255,255,0.12)' },
});
