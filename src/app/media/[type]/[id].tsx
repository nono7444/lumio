import { Ionicons } from "@expo/vector-icons";
import { Image } from "expo-image";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { FocusPressable as Pressable } from "@/components/tv";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button, Chip, Fade, Pill, SetupPrompt, tap } from "@/components/ui";
import { C, R } from "@/constants/theme";
import {
  formatBytes,
  invalidateLibrary,
  radarr,
  sonarr,
  type RadarrMovie,
  type SonarrSeries,
} from "@/lib/arr";
import { jf, type JfItem } from "@/lib/jellyfin";
import { askFolder } from "@/components/folder-picker";
import { TvBackdropLayer } from "@/components/tv-backdrop";
import { JfEpisodes } from "@/components/jf-episodes";
import {
  DlButton,
  useCanStream,
  useStreamStatus,
} from "@/components/quality-menu";
import { StreamPick } from "@/components/stream-pick";
import { castToTv } from "@/lib/cast-tv";
import { StreamSeries } from "@/components/stream-series";
import { ReportProblemButton } from "@/components/report-problem";
import { RequestSection } from "@/components/request-section";
import { TvPill, TvRound, TV_GOLD } from "@/components/tv-actions";
import { grab, mediaFlavor } from "@/lib/grab";
import { MediaStatus, requestsApi, useServerRequests } from "@/lib/requests";
import { releaseApi, type Release } from "@/lib/release";
import { SeasonRequests } from "@/components/season-requests";
import { WatchlistButton } from "@/components/watchlist-button";
import { MoveFolder } from "@/components/move-folder";
import { arrReady, hasTmdb, isManager, useSettings } from "@/lib/settings";
import {
  pickLogo,
  tmdb,
  tmdbImg,
  trailerKey,
  upcomingRelease,
  type TmdbMovie,
  type TmdbTv,
} from "@/lib/tmdb";
import { adminUI } from "@/lib/variant";
import { autoApi } from "@/lib/auto";
import { toast } from "@/components/toast";
import { MetadataEditor } from "@/components/metadata-editor";
import { filesApi } from "@/lib/files";

type Details =
  | {
      kind: "movie";
      data: TmdbMovie;
      arr: RadarrMovie | null;
      arrError?: string;
    }
  | { kind: "tv"; data: TmdbTv; arr: SonarrSeries | null; arrError?: string };

type SeasonInfo = {
  label: string;
  color: string;
  monitored: boolean;
  have: number;
  total: number;
};

function seasonInfo(series: SonarrSeries | null, n: number): SeasonInfo | null {
  const s = series?.seasons.find((x) => x.seasonNumber === n);
  if (!s) return null;
  const have = s.statistics?.episodeFileCount ?? 0;
  const total = s.statistics?.episodeCount ?? 0;
  if (total > 0 && have >= total)
    return {
      label: "Complète",
      color: C.success,
      monitored: s.monitored,
      have,
      total,
    };
  if (have > 0)
    return {
      label: `${have}/${total}`,
      color: C.success,
      monitored: s.monitored,
      have,
      total,
    };
  if (s.monitored)
    return {
      label: "Surveillée",
      color: C.warning,
      monitored: true,
      have,
      total,
    };
  return { label: "", color: C.textFaint, monitored: false, have, total };
}

/** Attend la recherche Jellyfin 2,5 s au plus ; si elle est plus lente, la fiche s'affiche et le résultat arrive ensuite. */
function jfFirst<T>(
  p: Promise<T | null>,
  late: (v: T | null) => void,
): Promise<T | null> {
  const safe = p.catch(() => null);
  return Promise.race([
    safe,
    new Promise<T | null>((res) =>
      setTimeout(() => {
        safe.then(late);
        res(null);
      }, 2500),
    ),
  ]);
}

export default function MediaScreen() {
  const { type, id } = useLocalSearchParams<{ type: string; id: string }>();
  const { settings } = useSettings();
  const { width, height: screenH } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [details, setDetails] = useState<Details | null>(null);
  const [fullOverview, setFullOverview] = useState(false);
  // Statut sur le serveur Lumio (disponible, partiel…) : le bouton « DL » ne s'affiche que si le titre manque
  const [mediaStatus, setMediaStatus] = useState<number | null>(null);
  // Série demandée sur le disque (une demande existe) : choix « Streaming / Sur le serveur » ; sinon streaming seulement
  const [requested, setRequested] = useState(false);
  const [serverMode, setServerMode] = useState(false);
  // Sortie du titre (calendrier puis TMDB, côté serveur) : « Télécharger » s'il est sorti, sinon « Demander » avec la date
  // undefined = en cours de chargement, null = inconnue (pas de serveur Lumio)
  const [release, setRelease] = useState<Release | null | undefined>(
    settings.chatUrl ? undefined : null,
  );
  useEffect(() => {
    if (!settings.chatUrl) return setRelease(null);
    let done = false;
    // Serveur lent : on n'attend pas plus de 4 s, la date de TMDB prend le relais
    const t = setTimeout(() => !done && setRelease(null), 4000);
    releaseApi
      .get(settings, type === "tv" ? "tv" : "movie", Number(id))
      .then((r) => setRelease(r))
      .catch(() => setRelease(null))
      .finally(() => {
        done = true;
        clearTimeout(t);
      });
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl, id, type]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [jfItem, setJfItem] = useState<JfItem | null>(null);
  // La recherche dans Jellyfin est faite avant d'afficher la fiche : pas de « Streaming » qui devient « Lire »
  const [jfChecked, setJfChecked] = useState(false);
  const [jfEpCount, setJfEpCount] = useState<number | null>(null);
  const [showRate, setShowRate] = useState(false);
  // Série dans Jellyfin : nombre d'épisodes vraiment présents (une série supprimée garde parfois sa fiche vide)
  useEffect(() => {
    setJfEpCount(null);
    if (!jfItem || jfItem.Type !== "Series") return;
    jf.allEpisodes(settings, jfItem.Id)
      .then((eps) =>
        setJfEpCount(
          eps.filter((e: any) => e.LocationType !== "Virtual" && !e.IsMissing)
            .length,
        ),
      )
      .catch(() => setJfEpCount(0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jfItem?.Id]);
  // Statut de chaque saison (serveur Lumio) et demande d'une saison en cours d'envoi
  // Une saison demandée depuis la liste : le bloc de demande se recharge (et inversement)
  const [mediaKey, setMediaKey] = useState(0);
  // Retour sur la fiche : statut rechargé (ex. titre supprimé dans Jellyfin → « Demander » réapparaît)
  const focusedOnce = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedOnce.current) setMediaKey((k) => k + 1);
      focusedOnce.current = true;
    }, []),
  );

  const tmdbId = Number(id);
  // Bande-annonce YouTube (en français si possible)
  const [trailer, setTrailer] = useState<string | null>(null);
  useEffect(() => {
    if (Platform.isTV || !tmdbId) return;
    trailerKey(settings, type === "tv" ? "tv" : "movie", tmdbId).then(setTrailer).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tmdbId, type]);
  const isTv = type === "tv";
  const service = isTv ? settings.sonarr : settings.radarr;
  const serviceName = isTv ? "Sonarr" : "Radarr";
  const manager = isManager(settings);
  // Serveur Lumio : demandes façon Seerr pour tout le monde (admin compris)
  const serverReq = useServerRequests();
  const canStream = useCanStream(settings);
  const streamSt = useStreamStatus(settings);
  const streamOk = streamSt.ok;
  useEffect(() => {
    if (!settings.chatUrl) return;
    // Dossiers de téléchargement préchargés : le choix automatique est prêt avant l'appui
    requestsApi.warmOptions(settings, isTv ? "tv" : "movie");
    requestsApi
      .media(settings, isTv ? "tv" : "movie", Number(id))
      .then(
        (m) => (
          setMediaStatus(m.status),
          setRequested((m.requests ?? []).length > 0)
        ),
      )
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl, id, mediaKey]);
  const configured =
    manager && serverReq === false && Boolean(service.url && service.apiKey);
  const ready = arrReady(service);

  const load = useCallback(async () => {
    try {
      setError(null);
      if (isTv) {
        const data = await tmdb.tv(settings, tmdbId);
        let arrItem: SonarrSeries | null = null;
        let arrError: string | undefined;
        const tvdb = data.external_ids?.tvdb_id;
        if (configured) {
          if (!tvdb)
            arrError =
              "Pas d’identifiant TVDB sur TMDB : Sonarr ne peut pas l’ajouter.";
          else
            arrItem = await sonarr
              .byTvdb(settings.sonarr, tvdb)
              .catch((e) => ((arrError = e.message), null));
        }
        const found = await jfFirst(
          jf.findByTmdb(
            settings,
            "tv",
            tmdbId,
            data.name,
            data.external_ids?.imdb_id,
          ),
          setJfItem,
        );
        setJfItem(found);
        setJfChecked(true);
        setDetails({ kind: "tv", data, arr: arrItem, arrError });
      } else {
        const data = await tmdb.movie(settings, tmdbId);
        let arrError: string | undefined;
        const arrItem = configured
          ? await radarr
              .byTmdb(settings.radarr, tmdbId)
              .catch((e) => ((arrError = e.message), null))
          : null;
        const found = await jfFirst(
          jf.findByTmdb(settings, "movie", tmdbId, data.title, data.imdb_id),
          setJfItem,
        );
        setJfItem(found);
        setJfChecked(true);
        setDetails({ kind: "movie", data, arr: arrItem, arrError });
      }
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  }, [isTv, tmdbId, settings, configured]);

  useEffect(() => {
    if (hasTmdb(settings)) load();
  }, [load, settings]);

  // « … » : actions directes sur le titre du serveur (avant : ouvrait une 2e fiche presque identique)
  const [editing, setEditing] = useState(false);
  const openMore = (item: JfItem) => {
    tap();
    const fav = Boolean(item.UserData?.IsFavorite);
    const seen = Boolean(item.UserData?.Played);
    const isAdmin = adminUI(settings);
    const series = item.Type === "Series";
    const set = (patch: Partial<NonNullable<JfItem["UserData"]>>) =>
      setJfItem((x) => (x ? { ...x, UserData: { ...(x.UserData ?? {}), ...patch } as JfItem["UserData"] } : x));
    const actions: { text: string; style?: "destructive" | "cancel"; onPress?: () => void }[] = [
      {
        text: fav ? "Retirer des favoris" : "Ajouter aux favoris",
        onPress: () => jf.setFavorite(settings, item.Id, !fav).then(() => (set({ IsFavorite: !fav }), toast(fav ? "Retiré des favoris" : "Ajouté aux favoris"))).catch((e) => toast(e?.message ?? String(e), "error")),
      },
      {
        text: seen ? "Marquer comme non vu" : series ? "Marquer la série comme vue" : "Marquer comme vu",
        onPress: () => jf.setPlayed(settings, item.Id, !seen).then(() => (set({ Played: !seen }), toast(seen ? "Marqué non vu" : "Marqué vu"))).catch((e) => toast(e?.message ?? String(e), "error")),
      },
    ];
    if (isAdmin) {
      actions.push({
        text: "Voir dans le disque",
        onPress: () =>
          item.Path
            ? filesApi
                .locate(settings, item.Path)
                .then((loc) => router.push({ pathname: "/files", params: { root: loc.root, folder: loc.folder, highlight: loc.name ?? "" } }))
                .catch((e) => toast(e?.message ?? String(e), "error"))
            : toast("Chemin du fichier inconnu", "error"),
      });
      actions.push({ text: "Corriger les infos", onPress: () => setEditing(true) });
      actions.push({
        text: "Supprimer du serveur",
        style: "destructive",
        onPress: () =>
          Alert.alert(`Supprimer « ${item.Name} » ?`, series ? "La série, toutes ses saisons et leurs fichiers seront supprimés du disque." : "Le film et son fichier seront supprimés du disque.", [
            { text: "Annuler", style: "cancel" },
            {
              text: "Supprimer",
              style: "destructive",
              onPress: () =>
                jf
                  .deleteItem(settings, item.Id)
                  .then(() => (toast(`« ${item.Name} » supprimé`), setJfItem(null)))
                  .catch((e) => toast(e?.message ?? String(e), "error")),
            },
          ]),
      });
    }
    actions.push({ text: "Annuler", style: "cancel" });
    Alert.alert(item.Name, undefined, actions);
  };

  // Téléchargement terminé : on recherche le titre dans Jellyfin pour que « Lire » apparaisse
  const refreshJf = useCallback(() => {
    if (!details) return;
    jf.invalidateIndex();
    const name =
      details.kind === "movie" ? details.data.title : details.data.name;
    const imdb =
      details.kind === "movie"
        ? details.data.imdb_id
        : details.data.external_ids?.imdb_id;
    jf.findByTmdb(settings, details.kind, tmdbId, name, imdb)
      .then((i) => i && setJfItem(i))
      .catch(() => {});
  }, [details, settings, tmdbId]);

  // Saisons qu'on peut encore demander : pas encore surveillées et incomplètes
  const requestable = useMemo(() => {
    if (details?.kind !== "tv") return [];
    return details.data.seasons
      .filter((s) => s.season_number > 0)
      .filter((s) => {
        const info = seasonInfo(details.arr, s.season_number);
        return (
          !info ||
          (!info.monitored && (info.total === 0 || info.have < info.total))
        );
      })
      .map((s) => s.season_number);
  }, [details]);

  if (!hasTmdb(settings)) return <SetupPrompt />;
  if (error)
    return (
      <View style={styles.center}>
        <Text style={styles.dim}>Erreur : {error}</Text>
        <Button
          title="Réessayer"
          onPress={load}
          variant="secondary"
          style={{ marginTop: 14 }}
        />
      </View>
    );
  if (!details)
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.accent} size="large" />
      </View>
    );

  const d = details.data;
  const imdbId =
    details.kind === "movie"
      ? details.data.imdb_id
      : details.data.external_ids?.imdb_id;
  const title =
    details.kind === "movie" ? details.data.title : details.data.name;
  const date =
    details.kind === "movie"
      ? details.data.release_date
      : details.data.first_air_date;
  // « Disponible le … » si le titre n'est pas encore sorti (et pas déjà sur le serveur)
  // Déjà sur le serveur (Jellyfin l'a, ou le serveur Lumio le dit disponible pendant que la recherche Jellyfin se termine)
  // Séries : le streaming d'abord ; ce qui est sur le disque ne compte que si la série a été demandée et que « Sur le serveur » est choisi
  const canPickServer =
    details.kind === "tv" &&
    requested &&
    Boolean(jfItem) &&
    (jfEpCount ?? 0) > 0;
  const tvServer =
    details.kind === "tv" &&
    (!canStream || Platform.isTV || (canPickServer && serverMode));
  const onServer =
    details.kind === "tv"
      ? Boolean(jfItem) && (jfEpCount ?? 1) > 0 && tvServer
      : Boolean(jfItem) || mediaStatus === MediaStatus.AVAILABLE;
  const tmdbUpcoming = upcomingRelease(details.kind, details.data);
  const notOut = release ? release.state === "upcoming" : Boolean(tmdbUpcoming);
  const upcoming = onServer ? null : release ? release.label : tmdbUpcoming;
  const play = () =>
    router.push({
      pathname: "/player",
      params: {
        kind: "watch",
        type: details.kind,
        tmdbId: String(tmdbId),
        imdb: imdbId ?? "",
        title,
      },
    });
  const streamSeries =
    details.kind === "tv" &&
    canStream &&
    !Platform.isTV &&
    jfChecked &&
    !tvServer;
  // Résumé (sous « Lire » ; pour une série en streaming, entre les boutons et les épisodes)
  const overview =
    d.overview && !Platform.isTV ? (
      <Pressable onPress={() => setFullOverview((x) => !x)} focusable={false}>
        <Text
          style={styles.overview}
          numberOfLines={fullOverview ? undefined : 3}
        >
          {d.overview}
        </Text>
        {d.overview.length > 160 ? (
          <Text
            style={[
              styles.dim,
              { color: C.accent, fontWeight: "700", marginTop: 4 },
            ]}
          >
            {fullOverview ? "Moins" : "Plus"}
          </Text>
        ) : null}
      </Pressable>
    ) : null;
  const seasonsList =
    details.kind === "tv"
      ? details.data.seasons.filter((s) => s.season_number > 0)
      : [];

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      const res = await action();
      // grab() renvoie null quand on a annulé le choix du dossier
      if (res === null) return;
      invalidateLibrary();
      Alert.alert("C’est parti 🚀", typeof res === "string" ? res : success);
      setSelected(new Set());
      await load();
    } catch (e: any) {
      Alert.alert(`${serviceName} a refusé`, e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  function addMovie() {
    run(
      () =>
        grab(settings, { type: "movie", tmdbId }, { chooseFolder: askFolder }),
      `« ${title} » ajouté à Radarr${settings.radarr.searchOnAdd ? ", recherche lancée." : "."}`,
    );
  }

  function searchMovie() {
    if (details?.kind !== "movie" || !details.arr?.id) return;
    const movieId = details.arr.id;
    run(
      () => radarr.search(settings.radarr, movieId),
      `Recherche relancée pour « ${title} ».`,
    );
  }

  function requestSeasons(all: boolean) {
    if (details?.kind !== "tv") return;
    const seasons = all ? requestable : [...selected].sort((a, b) => a - b);
    if (!seasons.length) return;
    const tvdb = details.data.external_ids?.tvdb_id;
    const existing = details.arr;
    run(
      () =>
        existing
          ? sonarr.monitorSeasons(settings.sonarr, existing, seasons)
          : tvdb
            ? grab(
                settings,
                { type: "tv", tmdbId, seasons },
                { chooseFolder: askFolder },
              )
            : Promise.reject(new Error("Pas d’identifiant TVDB")),
      `${seasons.length} saison(s) de « ${title} » envoyée(s) à Sonarr.`,
    );
  }

  const movieFile =
    details.kind === "movie" ? details.arr?.movieFile : undefined;
  // Liste « À voir » (signet)
  const wlItem = {
    type: details.kind,
    tmdbId,
    title,
    year: date?.slice(0, 4),
    poster: tmdbImg(d.poster_path, "w342"),
    backdrop: tmdbImg(d.backdrop_path, "w780"),
  };
  const logo = pickLogo(settings, d.images);
  // Sur TV (paysage), le hero ne dépasse pas l'écran
  // Téléphone : l'affiche entière (son titre fait partie de l'image, on n'en rajoute pas par-dessus)
  const heroH = Platform.isTV
    ? Math.round(screenH * 0.94)
    : Math.round(width * 1.5);
  const cast = (d.credits?.cast ?? []).slice(0, 15);
  const crew: { job?: string; name: string }[] = (d.credits as any)?.crew ?? [];
  const director =
    details.kind === "tv"
      ? ((details.data as any).created_by ?? [])
          .slice(0, 2)
          .map((p: { name: string }) => p.name)
          .join(", ")
      : crew
          .filter((p) => p.job === "Director")
          .slice(0, 2)
          .map((p) => p.name)
          .join(", ");
  const tvTarget = {
    type: details.kind,
    tmdbId,
    tvdbId:
      details.kind === "tv" ? details.data.external_ids?.tvdb_id : undefined,
    title,
    year: date?.slice(0, 4),
    poster: tmdbImg(d.poster_path, "w342"),
    backdrop: tmdbImg(d.backdrop_path, "w780"),
    seasons: details.kind === "tv" ? details.data.seasons : [],
    flavor: mediaFlavor(details.data),
  };
  const runtime =
    details.kind === "movie"
      ? details.data.runtime
      : details.data.episode_run_time?.[0];

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      {/* TV, comme Nuvio : fond fixe en plein écran, la page défile par-dessus */}
      {Platform.isTV ? (
        <TvBackdropLayer
          info={{
            key: String(tmdbId),
            title,
            backdrop: tmdbImg(d.backdrop_path ?? d.poster_path, "w1280"),
          }}
        />
      ) : null}
      <ScrollView
        contentContainerStyle={{
          paddingBottom: insets.bottom + (Platform.isTV ? 120 : 40),
        }}
      >
        {/* ——— Hero ——— */}
        <View style={{ height: heroH }}>
          {Platform.isTV ? null : (
            <>
              <Image
                source={tmdbImg(d.poster_path ?? d.backdrop_path, "original")}
                style={StyleSheet.absoluteFill}
                contentFit="cover"
                contentPosition="center"
                transition={250}
              />
              <Fade height={heroH * 0.3} top />
              <Fade height={heroH * 0.7} />
            </>
          )}
          {Platform.isTV ? (
            // TV, comme Nuvio : logo, boutons (Regarder ou Demander, ovale) + ronds, puis réalisateur, résumé, infos
            <View style={styles.heroContentTv}>
              {logo ? (
                <Image
                  source={tmdbImg(logo, "w500")}
                  style={{ width: 340, height: 120 }}
                  contentFit="contain"
                  contentPosition="left bottom"
                />
              ) : (
                <Text style={[styles.title, { textAlign: "left" }]}>
                  {title}
                </Text>
              )}
              <View
                style={{
                  flexDirection: "row",
                  gap: 12,
                  alignItems: "flex-start",
                  marginTop: 4,
                  marginBottom: 6,
                }}
              >
                {jfItem ? (
                  <TvPill
                    hasTVPreferredFocus
                    icon="play"
                    label="Regarder"
                    onPress={() =>
                      router.push({
                        pathname: "/player",
                        params: {
                          kind: "watch",
                          type: details.kind,
                          tmdbId: String(tmdbId),
                          imdb: imdbId ?? "",
                          title,
                        },
                      })
                    }
                  />
                ) : serverReq ? (
                  <RequestSection
                    inJellyfin={false}
                    onAvailable={refreshJf}
                    reloadKey={mediaKey}
                    target={tvTarget}
                  />
                ) : null}
                {serverReq ? (
                  <TvRound
                    icon="star-outline"
                    iconOn="star"
                    on={showRate}
                    color={TV_GOLD}
                    label="Noter"
                    onPress={() => setShowRate((v) => !v)}
                  />
                ) : null}
              </View>
              {upcoming ? (
                <View style={styles.upcoming}>
                  <Ionicons name="calendar-outline" size={15} color="#FFC93C" />
                  <Text style={styles.upcomingText}>{upcoming}</Text>
                </View>
              ) : null}
              {director ? (
                <Text style={styles.tvLine}>
                  {details.kind === "tv" ? "Créée par" : "Réalisateur"} :{" "}
                  {director}
                </Text>
              ) : null}
              {d.overview ? (
                <Text style={styles.overviewTv} numberOfLines={3}>
                  {d.overview}
                </Text>
              ) : null}
              <Text style={styles.tvLine}>
                {[
                  d.genres
                    ?.slice(0, 2)
                    .map((g) => g.name)
                    .join(" • "),
                  date
                    ? new Date(date).toLocaleDateString("fr-FR", {
                        day: "numeric",
                        month: "long",
                        year: "numeric",
                      })
                    : null,
                  d.vote_average ? `TMDB ${d.vote_average.toFixed(1)}` : null,
                ]
                  .filter(Boolean)
                  .join("   •   ")}
              </Text>
              <Text style={styles.tvLine}>
                {[
                  runtime
                    ? `${Math.floor(runtime / 60) ? `${Math.floor(runtime / 60)}h ` : ""}${runtime % 60}m`
                    : null,
                  details.kind === "tv"
                    ? `${seasonsList.length} saison${seasonsList.length > 1 ? "s" : ""}`
                    : null,
                ]
                  .filter(Boolean)
                  .join("   •   ")}
              </Text>
            </View>
          ) : (
            <View style={styles.heroContent}>
              {!Platform.isTV ? null : logo ? (
                <Image
                  source={tmdbImg(logo, "w500")}
                  style={
                    Platform.isTV
                      ? { width: 320, height: 120 }
                      : { width: Math.min(width * 0.7, 460), height: 100 }
                  }
                  contentFit="contain"
                  contentPosition={Platform.isTV ? "left bottom" : "bottom"}
                  transition={250}
                />
              ) : (
                <Text
                  style={[styles.title, Platform.isTV && { textAlign: "left" }]}
                >
                  {title}
                </Text>
              )}
              <View
                style={[
                  styles.pills,
                  Platform.isTV && { justifyContent: "flex-start" },
                ]}
              >
                {date ? <Pill>{date.slice(0, 4)}</Pill> : null}
                {runtime ? (
                  <Pill icon="time-outline">{`${runtime} min`}</Pill>
                ) : null}
                {details.kind === "tv" ? (
                  <Pill>{`${seasonsList.length} saison${seasonsList.length > 1 ? "s" : ""}`}</Pill>
                ) : null}
                {d.vote_average ? (
                  <Pill icon="star">{d.vote_average.toFixed(1)}</Pill>
                ) : null}
                {d.genres?.[0] ? <Pill>{d.genres[0].name}</Pill> : null}
                {trailer && !Platform.isTV ? (
                  <Pressable
                    onPress={() => (tap(), Linking.openURL(`https://www.youtube.com/watch?v=${trailer}`).catch(() => {}))}
                    hitSlop={8}
                    accessibilityLabel="Voir la bande-annonce"
                  >
                    <Pill icon="play-circle-outline">Bande-annonce</Pill>
                  </Pressable>
                ) : null}
              </View>
              {upcoming ? (
                <View style={styles.upcoming}>
                  <Ionicons name="calendar-outline" size={15} color="#FFC93C" />
                  <Text style={styles.upcomingText}>{upcoming}</Text>
                </View>
              ) : null}
            </View>
          )}
        </View>

        <View
          style={[
            { paddingHorizontal: 16, gap: 20, marginTop: 4 },
            Platform.isTV && {
              width: "100%",
              maxWidth: 1100,
              alignSelf: "flex-start",
              paddingLeft: 48,
            },
          ]}
        >
          {/* ——— Barre d'actions : « Lire » si le titre est sur le serveur ; sinon « Télécharger » ou « Demander » (en dessous) ——— */}
          {!Platform.isTV && !(jfChecked && release !== undefined) ? (
            <View style={[styles.actionBar, { height: 46 }]} />
          ) : null}
          {canPickServer && canStream && !Platform.isTV ? (
            <View style={styles.modePick}>
              {[
                {
                  on: false,
                  label: "Streaming",
                  icon: "cloud-outline" as const,
                },
                {
                  on: true,
                  label: "Sur le serveur",
                  icon: "server-outline" as const,
                },
              ].map((m) => (
                <Pressable
                  key={m.label}
                  onPress={() => setServerMode(m.on)}
                  style={[styles.modeBtn, serverMode === m.on && styles.modeOn]}
                >
                  <Ionicons
                    name={m.icon}
                    size={15}
                    color={serverMode === m.on ? "#000" : C.text}
                  />
                  <Text
                    style={[
                      styles.modeTxt,
                      serverMode === m.on && { color: "#000" },
                    ]}
                  >
                    {m.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {!Platform.isTV &&
          jfChecked &&
          release !== undefined &&
          onServer &&
          !streamSeries ? (
            <View style={styles.actionBar}>
              <Button
                title="Lire"
                icon="play"
                small
                onPress={play}
                onLongPress={jfItem ? () => castToTv(settings, jfItem) : undefined}
                style={{ flex: 1 }}
              />
              {/* Admin : « DL » → qualité (4K / 1080p), puis fichiers Wawacity téléchargés par le serveur (AllDebrid) */}
              {settings.chatUrl && settings.jellyfin?.isAdmin === true ? (
                <DlButton
                  type={details.kind}
                  tmdbId={tmdbId}
                  title={title}
                  imdb={imdbId ?? undefined}
                />
              ) : null}
              {/* Déplacer (admin) : titre rangé dans le mauvais dossier → Radarr / Sonarr le déplacent */}
              {settings.chatUrl && adminUI(settings) && jfItem?.Path ? (
                <MoveButton path={jfItem!.Path!} title={title} />
              ) : null}
              {/* Lancer sur Lumio TV (aussi : appui long sur « Lire ») */}
              {settings.chatUrl && jfItem ? (
                <Pressable
                  onPress={() => castToTv(settings, jfItem)}
                  style={styles.move}
                  accessibilityLabel="Regarder sur la TV"
                >
                  <Ionicons name="tv-outline" size={20} color="#fff" />
                </Pressable>
              ) : null}
              {/* Fiche du serveur : favori, vu / pas vu, et pour l'admin fichier, métadonnées, suppression */}
              {jfItem ? (
                <Pressable
                  onPress={() => openMore(jfItem)}
                  style={styles.move}
                  accessibilityLabel="Plus d'options"
                >
                  <Ionicons name="ellipsis-horizontal" size={20} color="#fff" />
                </Pressable>
              ) : null}
              {jfItem ? <MetadataEditor item={jfItem} visible={editing} onClose={() => setEditing(false)} onDone={refreshJf} /> : null}
            </View>
          ) : null}

          {/* ——— Demande façon Seerr (serveur Lumio) ——— */}
          {/* Film absent avec « Lire » en streaming : un seul bouton, pas de « Demander » (le suivi revient dès que le téléchargement est lancé) */}
          {/* Titre absent : un seul bouton, « Lire » (streaming ou demande) ; la section des demandes ne reste que pour une série déjà en partie sur le serveur (saisons manquantes) */}
          {/* Série : « Continuer » en streaming et les épisodes ; « Télécharger » reste en dessous */}
          {streamSeries && details.kind === "tv" ? (
            <StreamSeries
              tmdbId={tmdbId}
              title={title}
              imdb={imdbId ?? undefined}
              seasons={details.data.seasons}
              show={(d.genres ?? []).some(
                (g: any) => g.id === 10764 || g.id === 10767,
              )}
              backdrop={tmdbImg(d.backdrop_path, "w1280")}
              aside={
                wlItem ? (
                  <WatchlistButton item={wlItem} variant="round" />
                ) : null
              }
              middle={overview}
            />
          ) : null}
          {serverReq && !Platform.isTV && jfChecked && release !== undefined ? (
            <RequestSection
              soft={streamSeries}
              hideStatus={streamSeries && !requested}
              inJellyfin={onServer}
              notOut={notOut}
              extra={
                <>
                  {settings.chatUrl && settings.jellyfin?.isAdmin === true ? (
                    <DlButton
                      type={details.kind}
                      tmdbId={tmdbId}
                      title={title}
                      imdb={imdbId ?? undefined}
                    />
                  ) : null}
                </>
              }
              onAvailable={refreshJf}
              onChange={() => setMediaKey((k) => k + 1)}
              reloadKey={mediaKey}
              target={{
                type: details.kind,
                tmdbId,
                tvdbId:
                  details.kind === "tv"
                    ? details.data.external_ids?.tvdb_id
                    : undefined,
                title,
                year: date?.slice(0, 4),
                poster: tmdbImg(d.poster_path, "w342"),
                backdrop: tmdbImg(d.backdrop_path, "w780"),
                seasons: details.kind === "tv" ? details.data.seasons : [],
                flavor: mediaFlavor(details.data),
              }}
            />
          ) : null}
          {/* Admin : « Streaming » (caches TorBox / AllDebrid, puis Wawacity), lien en direct, lecture en une page */}
          {settings.chatUrl &&
          (settings.jellyfin?.isAdmin === true || streamSt.can) &&
          !Platform.isTV &&
          jfChecked &&
          !upcoming ? (
            <View style={{ flexDirection: "row" }}>
              <StreamPick
                type={details.kind}
                tmdbId={tmdbId}
                title={title}
                imdb={imdbId ?? undefined}
                ok={streamOk}
                backdrop={tmdbImg(d.backdrop_path, "w1280")}
              />
            </View>
          ) : null}

          {!streamSeries ? overview : null}

          {/* ——— Série dans Jellyfin : choix de la saison et de l'épisode ——— */}
          {jfItem && details.kind === "tv" && !streamSeries ? (
            <JfEpisodes seriesId={jfItem.Id} />
          ) : null}

          {/* ——— Sans serveur Lumio : demande Seerr pour les non-admins ——— */}

          {/* ——— Action principale (admin) ——— */}
          {!manager || serverReq !== false ? null : !configured ? (
            <Notice
              icon="information-circle-outline"
              text={`Connecte ${serviceName} dans les réglages pour l'ajouter.`}
            />
          ) : details.arrError ? (
            <Notice
              icon="warning-outline"
              color={C.danger}
              text={`${serviceName} : ${details.arrError}`}
            />
          ) : !ready && !details.arr ? (
            <Notice
              icon="options-outline"
              color={C.warning}
              text={`Choisis un profil de qualité et un dossier racine pour ${serviceName}.`}
            />
          ) : null}

          {details.kind === "movie" && configured && !details.arrError && (
            <>
              {!details.arr && ready && (
                <Button
                  title="Ajouter à Radarr"
                  icon="add"
                  onPress={addMovie}
                  loading={busy}
                />
              )}
              {details.arr && !details.arr.hasFile && (
                <Button
                  title="Relancer la recherche"
                  icon="refresh"
                  variant="glass"
                  onPress={searchMovie}
                  loading={busy}
                />
              )}
              {details.arr?.hasFile && (
                <Notice
                  icon="checkmark-circle"
                  color={C.success}
                  text={[
                    "Dans ta bibliothèque",
                    movieFile?.quality?.quality?.name,
                    movieFile?.languages?.map((l) => l.name).join(", "),
                    details.arr.sizeOnDisk
                      ? formatBytes(details.arr.sizeOnDisk)
                      : null,
                  ]
                    .filter(Boolean)
                    .join("  •  ")}
                />
              )}
            </>
          )}

          {details.kind === "tv" &&
            configured &&
            !details.arrError &&
            (ready || details.arr) &&
            requestable.length > 0 && (
              <Button
                title={
                  selected.size
                    ? `Envoyer ${selected.size} saison${selected.size > 1 ? "s" : ""} à Sonarr`
                    : `Tout envoyer à Sonarr (${requestable.length})`
                }
                icon="add"
                loading={busy}
                onPress={() => requestSeasons(selected.size === 0)}
              />
            )}

          {/* ——— Saisons ——— */}
          {/* ——— Saisons (serveur Lumio) : statut de chaque saison + « Demander » à côté de celles qui manquent ——— */}
          {/* Série en streaming jamais demandée : pas de statut du serveur (restes d'anciens fichiers) */}
          {details.kind === "tv" &&
          serverReq &&
          !(streamSeries && !requested) ? (
            <SeasonRequests
              tmdbId={tmdbId}
              show={details.data}
              reloadKey={mediaKey}
              onChange={() => setMediaKey((k) => k + 1)}
            />
          ) : null}

          {details.kind === "tv" && !serverReq && (
            <View>
              <Text style={styles.sectionTitle}>Saisons</Text>
              <View style={styles.card}>
                {seasonsList.map((s, idx) => {
                  const info = seasonInfo(details.arr, s.season_number);
                  const can =
                    requestable.includes(s.season_number) &&
                    configured &&
                    !details.arrError &&
                    (ready || !!details.arr);
                  const on = selected.has(s.season_number);
                  return (
                    <Pressable
                      key={s.id}
                      disabled={!can}
                      onPress={() => {
                        tap();
                        const next = new Set(selected);
                        if (on) next.delete(s.season_number);
                        else next.add(s.season_number);
                        setSelected(next);
                      }}
                      style={[
                        styles.seasonRow,
                        idx === seasonsList.length - 1 && {
                          borderBottomWidth: 0,
                        },
                      ]}
                    >
                      <Ionicons
                        name={
                          can
                            ? on
                              ? "checkmark-circle"
                              : "ellipse-outline"
                            : info?.label
                              ? "checkmark-circle"
                              : "remove-circle-outline"
                        }
                        size={24}
                        color={
                          can
                            ? on
                              ? C.text
                              : C.textFaint
                            : (info?.color ?? C.textFaint)
                        }
                      />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.seasonName}>
                          {s.name || `Saison ${s.season_number}`}
                        </Text>
                        <Text style={styles.dim}>
                          {s.episode_count} épisodes
                          {s.air_date ? `  •  ${s.air_date.slice(0, 4)}` : ""}
                        </Text>
                      </View>
                      {info?.label ? (
                        <Chip label={info.label} color={info.color} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
              {configured &&
              !details.arrError &&
              (ready || details.arr) &&
              requestable.length === 0 ? (
                <Text style={[styles.dim, { marginTop: 10 }]}>
                  Toutes les saisons sont déjà surveillées ou complètes.
                </Text>
              ) : null}
            </View>
          )}

          {/* ——— Signalement d'un problème (titre sur le serveur) ——— */}
          {serverReq && !Platform.isTV && jfItem ? (
            <ReportProblemButton
              type={details.kind}
              tmdbId={tmdbId}
              title={title}
              poster={tmdbImg(d.poster_path, "w342")}
            />
          ) : null}

          {/* ——— Casting ——— */}
          {cast.length > 0 && (
            <View>
              <Text style={styles.sectionTitle}>Casting</Text>
              <FlatList
                horizontal
                data={cast}
                keyExtractor={(c) => String(c.id)}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 14 }}
                style={{ marginHorizontal: -16 }}
                ListHeaderComponent={<View style={{ width: 2 }} />}
                ListFooterComponent={<View style={{ width: 2 }} />}
                renderItem={({ item: c }) => (
                  <Pressable
                    focusable={Platform.isTV}
                    tvFocus="card"
                    onPress={() => {}}
                    style={styles.castItem}
                  >
                    <View style={styles.castPhoto}>
                      {c.profile_path ? (
                        <Image
                          source={tmdbImg(c.profile_path, "w185")}
                          style={StyleSheet.absoluteFill}
                          contentFit="cover"
                        />
                      ) : (
                        <Ionicons name="person" size={28} color={C.textFaint} />
                      )}
                    </View>
                    <Text style={styles.castName} numberOfLines={2}>
                      {c.name}
                    </Text>
                    {c.character ? (
                      <Text style={styles.castRole} numberOfLines={1}>
                        {c.character}
                      </Text>
                    ) : null}
                  </Pressable>
                )}
              />
            </View>
          )}
        </View>
      </ScrollView>

      {/* Bouton retour flottant */}
      <Pressable
        onPress={() => router.back()}
        style={[styles.back, { top: insets.top + 8 }]}
        hitSlop={10}
      >
        <Ionicons name="chevron-back" size={24} color={C.text} />
      </Pressable>
      {/* « À voir » : en haut à droite, toujours visible */}
      {!Platform.isTV && wlItem && !streamSeries ? (
        <View style={{ position: "absolute", right: 16, top: insets.top + 8 }}>
          <WatchlistButton item={wlItem} variant="float" />
        </View>
      ) : null}
    </View>
  );
}

function Notice({
  icon,
  text,
  color = C.textDim,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  text: string;
  color?: string;
}) {
  return (
    <View style={styles.notice}>
      <Ionicons name={icon} size={20} color={color} />
      <Text
        style={[
          styles.dim,
          { flex: 1, color: color === C.textDim ? C.textDim : C.text },
        ]}
      >
        {text}
      </Text>
    </View>
  );
}

/** Bouton « Déplacer » : choisir un autre dossier (Films, Kids, Animés…) ; Radarr / Sonarr déplacent les fichiers. */
function MoveButton({ path, title }: { path: string; title: string }) {
  return (
    <MoveFolder path={path} title={title}>
      {(open, busy) => (
        <Pressable
          onPress={open}
          disabled={busy}
          style={styles.move}
          accessibilityLabel="Déplacer dans un autre dossier"
        >
          {busy ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Ionicons name="move-outline" size={20} color="#fff" />
          )}
        </Pressable>
      )}
    </MoveFolder>
  );
}

const styles = StyleSheet.create({
  modePick: {
    flexDirection: "row",
    gap: 6,
    padding: 4,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,0.08)",
    alignSelf: "flex-start",
  },
  modeBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  modeOn: { backgroundColor: "#fff" },
  modeTxt: { color: C.text, fontSize: 13, fontWeight: "700" },
  move: {
    width: 46,
    height: 40,
    borderRadius: 20,
    backgroundColor: "rgba(255,255,255,0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  actionBar: { flexDirection: "row", alignItems: "center", gap: 10 },
  heroContentTv: {
    position: "absolute",
    left: 48,
    bottom: 36,
    width: "48%",
    alignItems: "flex-start",
    gap: 10,
  },
  tvLine: { color: "rgba(255,255,255,0.85)", fontSize: 15, fontWeight: "600" },
  overviewTv: { color: "rgba(255,255,255,0.78)", fontSize: 15, lineHeight: 22 },
  upcoming: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(255,201,60,0.14)",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 7,
    marginTop: 4,
  },
  upcomingText: { color: "#FFC93C", fontSize: 13, fontWeight: "700" },
  center: {
    flex: 1,
    backgroundColor: C.bg,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  heroContent: {
    position: "absolute",
    left: 20,
    right: 20,
    bottom: 12,
    alignItems: "center",
    gap: 10,
  },
  title: {
    color: C.text,
    fontSize: 34,
    fontWeight: "700",
    textAlign: "center",
    letterSpacing: -0.8,
  },
  pills: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 6,
  },
  genres: { color: C.text, fontSize: 13, fontWeight: "600", opacity: 0.85 },
  dim: { color: C.textDim, fontSize: 13 },
  overview: { color: C.text, fontSize: 15, lineHeight: 23, opacity: 0.88 },
  notice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: C.surface,
    borderRadius: R.md,
    padding: 14,
  },
  sectionTitle: {
    color: C.text,
    fontSize: 20,
    fontWeight: "700",
    marginBottom: 12,
    letterSpacing: -0.3,
  },
  card: {
    backgroundColor: C.surface,
    borderRadius: R.lg,
    paddingHorizontal: 14,
  },
  seasonRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: C.border,
  },
  seasonName: { color: C.text, fontSize: 15, fontWeight: "700" },
  castItem: { width: Platform.isTV ? 130 : 84, alignItems: "center" },
  castPhoto: {
    width: Platform.isTV ? 112 : 76,
    height: Platform.isTV ? 112 : 76,
    borderRadius: Platform.isTV ? 56 : 38,
    overflow: "hidden",
    backgroundColor: C.surfaceHigh,
    alignItems: "center",
    justifyContent: "center",
  },
  castName: {
    color: C.text,
    fontSize: Platform.isTV ? 15 : 12,
    fontWeight: "700",
    textAlign: "center",
    marginTop: 8,
  },
  castRole: {
    color: C.textDim,
    fontSize: Platform.isTV ? 13 : 11,
    textAlign: "center",
    marginTop: 2,
  },
  back: {
    position: "absolute",
    left: 14,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "rgba(0,0,0,0.5)",
    alignItems: "center",
    justifyContent: "center",
  },
});
