import { lanRewrite } from '@/lib/lan';
import { Ionicons } from '@expo/vector-icons';
import { useKeepAwake } from 'expo-keep-awake';
import { router, useLocalSearchParams } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { ActionSheetIOS, Alert, Animated, Easing, Linking, Platform, StyleSheet, Text, View } from 'react-native';
import { FocusPressable as Pressable } from '@/components/tv';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CastIcon, CastingScreen, guessContentType, useCasting } from '@/components/players/cast';
import { MpvPlayer } from '@/components/players/mpv-player';
import { NativePlayer } from '@/components/players/native-player';
import { PlayLoading } from '@/components/play-loading';
import { WatchResolve, type WatchParams } from '@/components/watch-resolve';
import { STREAMING_REMOVED } from '@/components/quality-menu';
import { Toasts, toast } from '@/components/toast';
import { GOOGLE_COLORS, GoogleSpinner } from '@/components/google-spinner';
import { noteTwitchProgress, twitchApi } from '@/lib/twitch';
import { Button } from '@/components/ui';
import { C } from '@/constants/theme';
import { getPlayback, jf, jfImage, playback, QUALITIES, type PlaybackTarget } from '@/lib/jellyfin';
import { QualitySheet } from '@/components/players/quality';
import { INTERRUPTED, type SkipSegment, type SubtitleFinder, type Trickplay } from '@/components/players/types';
import { serverCall } from '@/lib/chat';
import { reportError } from '@/lib/errors';
import { watchNowApi } from '@/lib/watch-now';
import { tmdbNextEpisode } from '@/lib/smart-play';
import { tmdb, tmdbImg } from '@/lib/tmdb';
import { useSettings } from '@/lib/settings';

type Params = {
  kind: 'jellyfin' | 'url' | 'stream' | 'watch';
  itemId?: string;
  uri?: string;
  headers?: string;
  /** Piste audio séparée (bande-annonce YouTube), lue par mpv */
  audio?: string;
  /** Autres sources (JSON [{uri, headers, label}]) essayées une par une si la lecture échoue */
  alts?: string;
  title?: string;
  subtitle?: string;
  start?: string;
  /** « 1 » : streaming d'un titre absent du serveur → la position est gardée sur le serveur Lumio */
  stream?: string;
  /** « 1 » : flux HLS dont l'adresse ne finit pas par .m3u8 (LooStream) */
  hls?: string;
  /** Rediffusion Twitch : son id et sa durée (position gardée sur le serveur Lumio) */
  twitch?: string;
  twitchLen?: string;
  // Contexte d'une série en streaming (pour l'épisode suivant)
  tmdbId?: string;
  imdb?: string;
  series?: string;
  season?: string;
  episode?: string;
  /** « 1 » : épisode lancé depuis le streaming mais trouvé sur Jellyfin → si le fichier ne se lit pas, on repasse en streaming */
  fallback?: string;
  quality?: string;
  /** Arrivée depuis l'écran de chargement : niveau du logo (0 → 1) et image de fond, gardés jusqu'à la première image */
  veil?: string;
  backdrop?: string;
  /** Épisodes lancés tout seuls à la suite sans toucher l'écran (pour « Tu es toujours là ? ») */
  autoCount?: string;
};

/** go(auto) : auto = nombre d'épisodes enchaînés tout seuls (0 si on a appuyé sur « Lire ») */
type NextUp = { label: string; go: (auto?: number) => void };

/** Minuterie de sommeil : gardée d'un épisode à l'autre (le lecteur est remplacé à chaque épisode) */
let sleepTimer: { until?: number; endOfEpisode?: boolean } | null = null;
const STILL_WATCHING_SEC = 60;

const NEXT_DELAY = 8;

type Source = { uri: string; headers?: Record<string, string>; isHls: boolean };

/** Ouvre un lien direct dans un lecteur externe. */
function openExternal(app: 'vlc' | 'infuse', uri: string) {
  const enc = encodeURIComponent(uri);
  const url =
    app === 'vlc'
      ? Platform.OS === 'ios'
        ? `vlc-x-callback://x-callback-url/stream?url=${enc}`
        : `vlc://${uri}`
      : `infuse://x-callback-url/play?url=${enc}`;
  Linking.openURL(url).catch(() => Linking.openURL(uri).catch(() => {}));
}

// Une seule page : pour une série en streaming (kind « stream »), le lecteur cherche lui-même le flux derrière le voile
// (fond flou + logo qui se remplit), puis la vidéo prend sa place en fondu — sans écran intermédiaire.
export default function Player() {
  const raw = useLocalSearchParams<Params>();
  const [resolved, setResolved] = useState<Params | null>(raw.kind === 'stream' || raw.kind === 'watch' ? null : raw);
  // Streaming illisible (lien expiré ou mort) : on redemande une fois un lien neuf au serveur, sans afficher l'erreur
  const [fresh, setFresh] = useState(false);
  // Bouton « Lire » : le lecteur s'ouvre tout de suite et cherche lui-même quoi lire (fichier Jellyfin ou flux)
  if (!resolved && raw.kind === 'watch') return <WatchResolve p={raw as unknown as WatchParams} go={(np) => setResolved(np as unknown as Params)} />;
  if (!resolved) return <StreamResolve key={fresh ? 'fresh' : 'first'} raw={raw} fresh={fresh} onReady={setResolved} />;
  return (
    <PlayerInner
      key={resolved.uri ?? resolved.itemId}
      p={resolved}
      onStreamFail={raw.kind === 'stream' && !fresh ? () => (setFresh(true), setResolved(null)) : undefined}
    />
  );
}

function StreamResolve({ raw, onReady, fresh }: { raw: Params; onReady: (p: Params) => void; fresh?: boolean }) {
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const level = useRef(Number(raw.veil) || 0);
  const [backdrop, setBackdrop] = useState(raw.backdrop);
  const backdropRef = useRef(raw.backdrop);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const tmdbId = Number(raw.tmdbId);
    const isMovie = (raw as any).type === 'movie';
    const season = Number(raw.season ?? 1);
    const episode = Number(raw.episode ?? 1);
    if (!raw.backdrop)
      (isMovie ? tmdb.movie(settings, tmdbId) : tmdb.tv(settings, tmdbId))
        .then((d) => {
          backdropRef.current = tmdbImg(d.backdrop_path, 'w1280') ?? undefined;
          if (alive) setBackdrop(backdropRef.current);
        })
        .catch(() => {});
    watchNowApi
      .start(settings, isMovie ? { type: 'movie', tmdbId, title: raw.title, streamOnly: true, fresh, quality: raw.quality ? Number(raw.quality) : undefined } : { type: 'tv', tmdbId, season, episode, title: raw.series ?? raw.title, streamOnly: true, fresh, quality: raw.quality ? Number(raw.quality) : undefined })
      .then((w) => {
        if (!alive) return;
        const from = [w.service === 'torbox' ? 'TorBox' : w.service === 'alldebrid' ? 'AllDebrid' : w.service, w.source, w.hoster].filter(Boolean).join(' · ');
        toast(`Streaming : ${from}`, 'info', 3500);
        onReady({
          ...raw,
          kind: 'url',
          uri: w.url,
          hls: w.hls ? '1' : undefined,
          title: isMovie ? (raw.title ?? '') : `${raw.series ?? raw.title} · S${season}E${episode}`,
          subtitle: [from, w.quality, w.language].filter(Boolean).join(' · ') || 'Streaming',
          start: String(w.position ?? 0),
          stream: '1',
          ...(isMovie ? {} : { series: raw.series ?? raw.title, season: String(season), episode: String(episode) }),
          veil: String(level.current),
          backdrop: backdropRef.current,
        });
      })
      .catch((e: any) => alive && setFailure(e?.message ?? String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <View style={{ flex: 1, backgroundColor: '#000' }}>
      {!failure ? <PlayLoading backdrop={backdrop} title={raw.series ?? raw.title} label="Recherche du meilleur lien…" /> : null}
      {failure && backdrop ? <Image source={{ uri: backdrop }} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={18} /> : null}
      {failure ? <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.65)' }]} /> : null}
      <View style={styles.center}>
        {failure ? (
          <View style={{ alignItems: 'center', gap: 14, width: '100%', maxWidth: 420, paddingHorizontal: 24 }}>
            <Ionicons name="alert-circle-outline" size={40} color="#fff" />
            <Text style={{ color: '#fff', fontSize: 15, textAlign: 'center', lineHeight: 21 }}>{failure}</Text>
          </View>
        ) : null}
      </View>
      {!Platform.isTV ? (
        <Pressable onPress={() => router.back()} hitSlop={12} style={[styles.veilClose, { top: insets.top + 8 }]}>
          <Ionicons name="close" size={24} color="#fff" />
        </Pressable>
      ) : null}
      <Toasts />
    </View>
  );
}

function PlayerInner({ p, onStreamFail }: { p: Params; onStreamFail?: () => void }) {
  useKeepAwake();
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const [engine, setEngine] = useState<'mpv' | 'native'>(
    // TV (Shield…) : le lecteur Android natif décode l'image en matériel ; mpv y donnait le son sans l'image
    // Mac (version web) : pas de mpv, le lecteur du navigateur lit le flux
    Platform.isTV || Platform.OS === 'web' ? 'native' : (settings.player ?? 'mpv')
  );
  // Toujours la qualité d'origine : la conversion par le serveur prenait trop de processeur
  const [quality, setQuality] = useState('original');
  const [qualityOpen, setQualityOpen] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Live TV par le serveur : la réserve anti-coupure se remplit avant d'ouvrir le lecteur (animation + progression)
  const iptv = p.kind === 'url' && /\/api\/iptv\/r\/[^/]+\/c\/[0-9a-f]{12}\.ts$/.test(p.uri ?? '');
  const [warm, setWarm] = useState<{ buffered: number; want: number; ready: boolean } | null>(iptv ? { buffered: 0, want: 15, ready: false } : null);
  useEffect(() => {
    if (!iptv || !p.uri) return;
    let alive = true;
    const pub = p.uri;
    (async () => {
      try {
        // À la maison : lien local du serveur (pas d'aller-retour par internet)
        const local = await lanRewrite(pub);
        if (!alive) return;
        if (local !== pub) {
          if (sources.current?.[0]?.uri === pub) sources.current[0] = { ...sources.current[0], uri: local };
          setSource((s) => (s && s.uri === pub ? { ...s, uri: local } : s));
        }
        const base = local.replace(/\.ts$/, '');
        const w = await fetch(`${base}/warm`);
        if (!w.ok) throw new Error(((await w.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${w.status}`);
        const t0 = Date.now();
        while (alive) {
          const st = (await (await fetch(`${base}/state`)).json()) as { buffered: number; want: number; ready: boolean; open: boolean; error: string | null };
          if (!alive) return;
          if (st.error) throw new Error(st.error);
          setWarm({ buffered: st.buffered, want: st.want, ready: st.ready });
          if (st.ready || (!st.open && Date.now() - t0 > 3000) || Date.now() - t0 > 60000) break;
          await new Promise((r) => setTimeout(r, 400));
        }
        if (alive) setWarm((w2) => (w2 ? { ...w2, ready: true } : w2));
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iptv, p.uri]);
  // Liste des sources directes : la principale puis les alternatives
  const [altIdx, setAltIdx] = useState(0);
  // Image dans l'image demandée depuis mpv : le lecteur natif démarre directement en PiP
  const pipRequested = useRef(false);
  const sources = useRef<{ uri: string; headers?: Record<string, string>; label?: string }[] | null>(null);
  if (sources.current == null && p.uri) {
    let main: Record<string, string> | undefined;
    try {
      main = p.headers ? JSON.parse(p.headers) : undefined;
    } catch {}
    let alts: { uri: string; headers?: Record<string, string>; label?: string }[] = [];
    try {
      alts = p.alts ? JSON.parse(p.alts) : [];
    } catch {}
    sources.current = [{ uri: p.uri, headers: main }, ...alts];
  }
  const sourceCount = sources.current?.length ?? 0;
  const [nextUp, setNextUp] = useState<NextUp | null>(null);
  const [countdown, setCountdown] = useState(NEXT_DELAY);
  const [still, setStill] = useState<NextUp | null>(null);
  const [stillLeft, setStillLeft] = useState(STILL_WATCHING_SEC);
  // Écran touché pendant cet épisode → quelqu'un regarde : le compteur « Tu es toujours là ? » repart de zéro
  const touched = useRef(false);
  const chain = () => (touched.current ? 0 : Number(p.autoCount) || 0);

  const target = useRef<PlaybackTarget | null>(null);
  const position = useRef(0);
  const lastReport = useRef(0);
  const startAt = Number(p.start ?? 0) || 0;
  const { client: castClient, deviceName } = useCasting();
  const casting = Boolean(castClient);

  // Rotation libre dans le lecteur, retour en portrait à la sortie
  useEffect(() => {
    if (Platform.isTV) return;
    ScreenOrientation.unlockAsync().catch(() => {});
    return () => {
      ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
    };
  }, []);

  // Prépare la source (le profil Jellyfin dépend du moteur choisi)
  useEffect(() => {
    let cancelled = false;
    setSource(null);
    setError(null);
    (async () => {
      try {
        if (p.kind === 'jellyfin' && p.itemId) {
          // Changement de qualité ou de lecteur : l'ancienne lecture (et sa conversion) est arrêtée d'abord
          if (target.current) {
            playback.stop(settings, { target: target.current, positionSeconds: position.current });
            target.current = null;
          }
          const t = await getPlayback(
            settings,
            p.itemId,
            Math.max(position.current, startAt),
            engine,
            QUALITIES.find((x) => x.id === quality)
          );
          if (cancelled) return;
          target.current = t;
          setSource({ uri: t.uri, isHls: t.isHls });
        } else if (sources.current?.length) {
          const cur = sources.current[Math.min(altIdx, sources.current.length - 1)];
          setSource({ uri: cur.uri, headers: cur.headers, isHls: (p.hls === '1' && cur.uri === p.uri) || /\.m3u8(\?|$)|\/proxy\/manifest\?/i.test(cur.uri) });
        } else {
          throw new Error('Aucune source à lire');
        }
      } catch (e: any) {
        if (!cancelled && !streamInstead(e?.message ?? String(e))) setError(e?.message ?? String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, attempt, quality, altIdx]);

  // Fichier Jellyfin illisible (série retirée du disque mais encore listée par Jellyfin) : l'épisode repart en streaming
  const fellBack = useRef(false);
  function streamInstead(msg: string) {
    if (STREAMING_REMOVED) return false;
    if (p.kind !== 'jellyfin' || !p.itemId || fellBack.current || !settings.chatUrl) return false;
    fellBack.current = true;
    (async () => {
      // Le fichier est bien là (souci de format…) : on garde l'écran d'erreur et ses solutions
      if (await jf.fileExists(settings, p.itemId!)) throw new Error('fichier présent');
      toast('Fichier absent du serveur : lecture en streaming', 'info', 3000);
      serverCall(settings, '/api/library/missing', { method: 'POST' }).catch(() => {});
      let tmdbId = p.fallback === '1' ? p.tmdbId : undefined;
      let season = p.season;
      let episode = p.episode;
      let series = p.series;
      if (!tmdbId) {
        const ep = await jf.item(settings, p.itemId!);
        if (ep.Type !== 'Episode' || !ep.SeriesId) throw new Error('pas un épisode');
        const sh = await jf.item(settings, ep.SeriesId);
        tmdbId = sh.ProviderIds?.Tmdb;
        season = String(ep.ParentIndexNumber ?? 1);
        episode = String(ep.IndexNumber ?? 1);
        series = sh.Name;
      }
      if (!tmdbId) throw new Error('série inconnue');
      router.replace({
        pathname: '/player',
        params: { kind: 'stream', veil: '0.3', tmdbId, imdb: p.imdb ?? '', series: series ?? p.title ?? '', title: series ?? p.title ?? '', season: season ?? '1', episode: episode ?? '1', quality: p.quality, backdrop: p.backdrop },
      });
    })().catch(() => setError(msg));
    return true;
  }

  // Erreur de lecture : on passe à la source suivante s'il y en a une, sinon on affiche l'erreur
  const reconnects = useRef(0);
  const onPlayError = (msg: string) => {
    reportError('player', msg, {
      titre: p.title,
      type: p.kind,
      streaming: p.stream === '1' ? 'oui' : 'non',
      ...(p.tmdbId ? { tmdbId: p.tmdbId } : {}),
      ...(p.season ? { episode: `S${p.season}E${p.episode}` } : {}),
      ...(p.tmdbId ? { media: p.season ? 'tv' : 'movie' } : {}),
      ...(p.backdrop && /^https?:\/\/[^?]+$/.test(p.backdrop) ? { image: p.backdrop } : {}),
    });
    // Connexion coupée en cours de lecture : on se reconnecte au même endroit (3 fois au plus), sans fermer le lecteur
    if (msg === INTERRUPTED && reconnects.current < 3) {
      reconnects.current += 1;
      toast('Connexion coupée : reprise…', 'info', 2500);
      setAttempt((a) => a + 1);
      return;
    }
    if (p.kind !== 'jellyfin' && altIdx < sourceCount - 1) {
      setAltIdx((i) => i + 1);
      return;
    }
    if (streamInstead(msg)) return;
    if (onStreamFail) {
      onStreamFail();
      return;
    }
    setError(msg);
  };

  // Streaming d'un titre absent : position envoyée au serveur Lumio (reprise, puis recopie dans Jellyfin)
  const reportStream = (pos: number) => {
    if (p.stream !== '1' || !p.tmdbId || pos < 5) return;
    watchNowApi.progress(settings, {
      type: p.season ? 'tv' : 'movie',
      tmdbId: Number(p.tmdbId),
      season: p.season ? Number(p.season) : undefined,
      episode: p.episode ? Number(p.episode) : undefined,
      position: pos,
      title: p.series ?? p.title,
    });
  };

  // Fin de lecture signalée à Jellyfin à la fermeture
  useEffect(() => {
    return () => {
      if (target.current) playback.stop(settings, { target: target.current, positionSeconds: position.current });
      reportStream(position.current);
      reportTwitch(position.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reportTwitch = (pos: number) => {
    if (!p.twitch || pos < 5) return;
    const len = Number(p.twitchLen) || 0;
    noteTwitchProgress(p.twitch, pos, len);
    twitchApi.progress(settings, p.twitch, pos, len).catch(() => {});
  };
  const nextPrepared = useRef(false);
  const onTime = (pos: number, paused: boolean) => {
    // Le voile part quand la lecture avance vraiment (première image affichée), pas au simple « prêt »
    if (!shown) {
      if (firstPos.current == null) firstPos.current = pos;
      else if (pos - firstPos.current > 0.25 && !paused) setShown(true);
    }
    position.current = pos;
    const now = Date.now();
    if (p.twitch && now - lastReport.current >= 20_000) {
      lastReport.current = now;
      reportTwitch(pos);
      return;
    }
    if (p.stream === '1' && now - lastReport.current >= 20_000) {
      lastReport.current = now;
      reportStream(pos);
      // Après 3 min d'un épisode en streaming : l'épisode suivant est préparé, il démarrera tout de suite
      if (pos > 180 && !nextPrepared.current && p.tmdbId && p.season && p.episode) {
        nextPrepared.current = true;
        tmdbNextEpisode(settings, Number(p.tmdbId), Number(p.season), Number(p.episode))
          .then((n) => n && watchNowApi.prepare(settings, { type: 'tv', tmdbId: Number(p.tmdbId), season: n.season, episode: n.episode, title: p.series ?? p.title, quality: (p as any).quality ? Number((p as any).quality) : undefined }))
          .catch(() => {});
      }
      return;
    }
    if (!target.current || now - lastReport.current < 10_000) return;
    lastReport.current = now;
    playback.progress(settings, { target: target.current, positionSeconds: pos, isPaused: paused });
  };

  // Chaîne en direct avec plusieurs sources : si rien ne démarre en 20 s, on essaie la suivante
  const ready = useRef(false);
  useEffect(() => {
    ready.current = false;
    if (!source || p.kind === 'jellyfin' || altIdx >= sourceCount - 1) return;
    const t = setTimeout(() => {
      if (!ready.current) setAltIdx((i) => i + 1);
    }, 20000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  // Intro Lumio (comme sur Lumio TV) avant un film ou un épisode — pas pour l'IPTV, Twitch, les bandes-annonces
  // ni l'épisode suivant enchaîné tout seul. La vidéo se charge derrière en pause et démarre à la fin.
  // Plus d'intro animée : la vidéo démarre dès qu'elle est prête
  const intro = false;
  // Voile de chargement (fond flouté) qui s'efface en fondu quand la vidéo démarre
  const [shown, setShown] = useState(false);
  const veil = useRef(new Animated.Value(1)).current;
  const [veilGone, setVeilGone] = useState(false);
  useEffect(() => {
    // Jamais de voile coincé sur une vidéo qui tourne : au plus 30 s
    const t = setTimeout(() => setShown(true), 30_000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!shown) return;
    const t = setTimeout(
      () => Animated.timing(veil, { toValue: 0, duration: 500, easing: Easing.out(Easing.quad), useNativeDriver: true }).start(() => setVeilGone(true)),
      280
    );
    return () => clearTimeout(t);
  }, [shown, veil]);

  const firstPos = useRef<number | null>(null);
  const onReady = (pos: number) => {
    ready.current = true;
    position.current = pos;
    if (target.current) playback.start(settings, { target: target.current, positionSeconds: pos });
  };

  // ——— Épisode suivant ———
  async function findNext(): Promise<NextUp | null> {
    if (!settings.autoNext) return null;
    if (p.kind === 'jellyfin' && p.itemId) {
      const cur = await jf.item(settings, p.itemId).catch(() => null);
      if (cur?.Type !== 'Episode') return null;
      const nxt = await jf.nextEpisode(settings, cur).catch(() => null);
      if (!nxt) return null;
      return {
        label: `S${nxt.ParentIndexNumber}E${nxt.IndexNumber} · ${nxt.Name}`,
        go: (auto = 0) =>
          router.replace({
            pathname: '/player',
            params: {
              kind: 'jellyfin',
              itemId: nxt.Id,
              title: `${nxt.SeriesName ?? ''} · S${nxt.ParentIndexNumber}E${nxt.IndexNumber}`,
              subtitle: nxt.Name,
              start: '0',
              autoCount: String(auto),
            },
          }),
      };
    }
    if (p.tmdbId && p.season && p.episode) {
      const nxt = await tmdbNextEpisode(settings, Number(p.tmdbId), Number(p.season), Number(p.episode)).catch(() => null);
      if (!nxt) return null;
      return {
        label: `S${nxt.season}E${nxt.episode}`,
        go: (auto = 0) =>
          p.stream === '1'
            ? // Streaming : l'épisode suivant s'ouvre dans le lecteur même (voile + logo, sans écran intermédiaire)
              router.replace({
                pathname: '/player',
                params: { kind: 'stream', veil: '0.01', tmdbId: p.tmdbId!, imdb: p.imdb, series: p.series ?? p.title ?? '', title: p.series ?? p.title ?? '', season: String(nxt.season), episode: String(nxt.episode), quality: p.quality, backdrop: p.backdrop, autoCount: String(auto) },
              })
            : router.replace({
                pathname: '/player',
                params: { kind: 'watch', type: 'tv', tmdbId: p.tmdbId!, imdb: p.imdb, title: p.series ?? p.title ?? '', season: String(nxt.season), episode: String(nxt.episode), quality: p.quality, autoCount: String(auto) },
              }),
      };
    }
    return null;
  }

  const onEnded = async () => {
    // Streaming terminé : épisode marqué « vu » sur le serveur (position = durée)
    if (p.stream === '1' && p.tmdbId && position.current > 60)
      watchNowApi.progress(settings, {
        type: p.season ? 'tv' : 'movie',
        tmdbId: Number(p.tmdbId),
        season: p.season ? Number(p.season) : undefined,
        episode: p.episode ? Number(p.episode) : undefined,
        position: position.current,
        duration: position.current,
        title: p.series ?? p.title,
      });
    // Minuterie « fin de l'épisode » : on s'arrête là
    if (sleepTimer?.endOfEpisode) {
      sleepTimer = null;
      toast('🌙 Bonne nuit');
      router.back();
      return;
    }
    const n = await findNext();
    if (!n) return router.back();
    // Personne n'a touché l'écran depuis que cet épisode s'est lancé tout seul : « Tu es toujours là ? »
    if (chain() >= 1) {
      setStillLeft(STILL_WATCHING_SEC);
      setStill(n);
      return;
    }
    setCountdown(NEXT_DELAY);
    setNextUp(n);
  };

  useEffect(() => {
    if (!nextUp) return;
    if (countdown <= 0) {
      nextUp.go(chain() + 1);
      return;
    }
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextUp, countdown]);

  // « Tu es toujours là ? » : sans réponse en 60 s, la lecture s'arrête
  useEffect(() => {
    if (!still) return;
    if (stillLeft <= 0) {
      router.back();
      return;
    }
    const t = setTimeout(() => setStillLeft((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [still, stillLeft]);

  // Minuterie de sommeil (15 / 30 / 60 min) : vérifiée toutes les 10 s
  useEffect(() => {
    const t = setInterval(() => {
      if (sleepTimer?.until && Date.now() >= sleepTimer.until) {
        sleepTimer = null;
        toast('🌙 Bonne nuit');
        router.back();
      }
    }, 10_000);
    return () => clearInterval(t);
  }, []);
  const [sleepLabel, setSleepLabel] = useState(sleepTimer ? (sleepTimer.endOfEpisode ? 'fin' : 'on') : null);
  const pickSleep = () => {
    const opts: { label: string; run: () => void }[] = [
      ...[15, 30, 60].map((m) => ({ label: `Dans ${m} min`, run: () => ((sleepTimer = { until: Date.now() + m * 60_000 }), setSleepLabel(`${m}`), toast(`🌙 Arrêt dans ${m} min`)) })),
      { label: 'À la fin de l’épisode', run: () => ((sleepTimer = { endOfEpisode: true }), setSleepLabel('fin'), toast('🌙 Arrêt à la fin de l’épisode')) },
    ];
    if (sleepTimer) opts.push({ label: 'Désactiver la minuterie', run: () => ((sleepTimer = null), setSleepLabel(null), toast('Minuterie désactivée')) });
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        { title: 'Minuterie de sommeil', options: [...opts.map((o) => o.label), 'Annuler'], cancelButtonIndex: opts.length, userInterfaceStyle: 'dark' },
        (i) => opts[i]?.run()
      );
    } else {
      Alert.alert('Minuterie de sommeil', undefined, [...opts.map((o) => ({ text: o.label, onPress: o.run })), { text: 'Annuler', style: 'cancel' as const }], { cancelable: true });
    }
  };

  const resumeFrom = Math.max(position.current, startAt);
  const other = engine === 'mpv' ? 'native' : 'mpv';

  // Média à envoyer au Chromecast : Jellyfin avec un profil compatible (transcodage si besoin), sinon le lien direct
  const castMedia = async () => {
    if (p.kind === 'jellyfin' && p.itemId) {
      const t = await getPlayback(settings, p.itemId, position.current, 'cast');
      if (target.current) playback.stop(settings, { target: target.current, positionSeconds: position.current });
      target.current = t;
      playback.start(settings, { target: t, positionSeconds: position.current });
      return {
        uri: t.uri,
        contentType: guessContentType(t.uri, t.isHls),
        title: p.title,
        subtitle: p.subtitle,
        image: jfImage(settings, p.itemId, 'Primary', { maxWidth: 600 }),
      };
    }
    if (!source) throw new Error('Aucune source');
    return { uri: source.uri, contentType: guessContentType(source.uri, source.isHls), title: p.title, subtitle: p.subtitle };
  };
  const qualityLabel = QUALITIES.find((x) => x.id === quality)?.label.split(' ')[0] ?? 'Auto';
  // Statistiques : méthode de lecture côté serveur et qualité demandée
  const METHOD: Record<string, string> = {
    DirectPlay: 'Lecture directe (fichier d’origine)',
    DirectStream: 'Flux direct (remuxé par le serveur)',
    Transcode: 'Conversion par le serveur',
  };
  // Vignettes d'aperçu pendant qu'on fait glisser la barre (fichiers du serveur, si Jellyfin les a générées)
  const [trickplay, setTrickplay] = useState<Trickplay | null>(null);
  useEffect(() => {
    if (p.kind !== 'jellyfin' || !p.itemId) return;
    jf.trickplay(settings, p.itemId).then(setTrickplay).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.itemId]);
  // Intro / résumé / générique à passer : repères Jellyfin (Intro Skipper), sinon repères partagés (IntroDB, SkipDB)
  // demandés au serveur Lumio — aussi pour le streaming
  const [segments, setSegments] = useState<SkipSegment[]>([]);
  useEffect(() => {
    const shared = (q: Record<string, string>) =>
      settings.chatUrl
        ? serverCall<{ segments: SkipSegment[] }>(settings, `/api/segments?${new URLSearchParams(q)}`).then((r) => r.segments ?? []).catch(() => [])
        : Promise.resolve([] as SkipSegment[]);
    if (p.kind === 'jellyfin' && p.itemId) {
      jf.mediaSegments(settings, p.itemId)
        .then((list) => (list.length ? list : shared({ item: p.itemId! })))
        .then(setSegments)
        .catch(() => {});
    } else if (p.tmdbId) {
      shared({ type: p.season ? 'tv' : 'movie', tmdbId: String(p.tmdbId), ...(p.season ? { season: String(p.season), episode: String(p.episode ?? 1) } : {}) }).then(setSegments);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.itemId, p.tmdbId, p.season, p.episode]);

  // Sous-titres français à télécharger (Jellyfin + plugin Open Subtitles, via le serveur Lumio)
  const subtitleFinder: SubtitleFinder | undefined =
    p.kind === 'jellyfin' && p.itemId && settings.chatUrl && settings.jellyfin
      ? {
          search: async () => {
            const r = await serverCall<{ results: { id: string; name: string; provider: string; format: string; downloads: number; hearingImpaired: boolean; perfect: boolean }[] }>(
              settings,
              `/api/subtitles/search?itemId=${encodeURIComponent(p.itemId!)}`
            );
            return r.results.map((x) => ({
              id: x.id,
              label: x.name,
              detail: [x.perfect ? 'correspond au fichier' : null, x.provider, x.format?.toUpperCase(), x.downloads ? `${x.downloads} téléchargements` : null, x.hearingImpaired ? 'sourds et malentendants' : null]
                .filter(Boolean)
                .join(' · '),
            }));
          },
          pick: async (id) => {
            const r = await serverCall<{ mediaSourceId: string | null; index: number | null; title?: string }>(settings, '/api/subtitles/download', {
              method: 'POST',
              body: JSON.stringify({ itemId: p.itemId, subtitleId: id }),
            });
            if (r.index == null || !r.mediaSourceId || !settings.jellyfin) return null;
            const url = `${settings.jellyfin.url}/Videos/${p.itemId}/${r.mediaSourceId}/Subtitles/${r.index}/0/Stream.srt?api_key=${settings.jellyfin.token}`;
            return { url, title: r.title ?? 'Français' };
          },
        }
      : undefined;
  const statsInfo = [
    p.kind === 'jellyfin'
      ? `Méthode : ${METHOD[target.current?.playMethod ?? ''] ?? '…'}`
      : `Source : lien direct${sourceCount > 1 ? ` (${altIdx + 1}/${sourceCount})` : ''}`,
    ...(p.kind === 'jellyfin' ? [`Qualité demandée : ${QUALITIES.find((x) => x.id === quality)?.label ?? 'Original'}`] : []),
  ];
  const castBtn = (
    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
      {Platform.isTV || p.audio ? null : (
        <Pressable onPress={pickSleep} hitSlop={8} style={styles.sleepBtn} accessibilityLabel="Minuterie de sommeil">
          <Ionicons name={sleepLabel ? 'moon' : 'moon-outline'} size={17} color={sleepLabel ? '#FFC93C' : '#fff'} />
          {sleepLabel && sleepLabel !== 'on' ? <Text style={styles.sleepText}>{sleepLabel === 'fin' ? 'fin' : `${sleepLabel}′`}</Text> : null}
        </Pressable>
      )}
      {Platform.isTV ? null : <CastIcon />}
    </View>
  );

  return (
    <View style={styles.root} onTouchStart={() => (touched.current = true)}>
      <StatusBar hidden />

      {casting && (source || p.kind === 'jellyfin') ? (
        <CastingScreen
          media={castMedia}
          startAt={resumeFrom}
          deviceName={deviceName}
          onPosition={onTime}
          onEnded={onEnded}
          onClose={() => router.back()}
        />
      ) : warm && !warm.ready && !error ? (
        <View style={styles.center}>
          <GoogleSpinner size={72} stroke={6} />
          {p.title ? <Text style={styles.loadingTitle}>{p.title}</Text> : null}
          <Text style={styles.warmText}>
            Mise en réserve contre les coupures… {Math.floor(warm.buffered)} / {warm.want} s
          </Text>
          <View style={styles.warmBar}>
            {GOOGLE_COLORS.map((c, i) => {
              // Barre en quatre couleurs Google qui se remplit avec la réserve
              const part = Math.min(1, Math.max(0, (warm.buffered / Math.max(1, warm.want)) * 4 - i));
              return (
                <View key={c} style={styles.warmSeg}>
                  <View style={{ width: `${part * 100}%`, height: '100%', backgroundColor: c, borderRadius: 3 }} />
                </View>
              );
            })}
          </View>
          <Pressable onPress={() => router.back()} style={styles.warmCancel}>
            <Text style={{ color: '#fff', fontWeight: '700' }}>Annuler</Text>
          </Pressable>
        </View>
      ) : source && !error ? (
        engine === 'mpv' || p.audio ? (
          <MpvPlayer
            key={`mpv-${attempt}`}
            uri={source.uri}
            audioUri={p.audio}
            headers={source.headers}
            isHls={source.isHls}
            title={p.title}
            subtitle={p.subtitle}
            startAt={resumeFrom}
            onTime={onTime}
            onReady={onReady}
            onError={onPlayError}
            onClose={() => router.back()}
            onEnded={onEnded}
            extra={castBtn}
            statsInfo={statsInfo}
            subtitleFinder={subtitleFinder}
            segments={segments}
            trickplay={trickplay ?? undefined}
            hold={intro}
            onPip={
              (Platform.OS === 'ios' || (Platform.OS === 'android' && !Platform.isTV)) && !p.audio
                ? () => {
                    pipRequested.current = true;
                    setEngine('native');
                  }
                : undefined
            }
          />
        ) : (
          <NativePlayer
            key={`native-${attempt}`}
            segments={segments}
            hold={intro}
            uri={source.uri}
            headers={source.headers}
            isHls={source.isHls}
            title={p.title}
            subtitle={p.subtitle}
            startAt={resumeFrom}
            onTime={onTime}
            onReady={onReady}
            onError={onPlayError}
            onClose={() => router.back()}
            onEnded={onEnded}
            extra={castBtn}
            statsInfo={statsInfo}
            autoPip={pipRequested.current}
          />
        )
      ) : null}

      {!error && !veilGone && !casting ? (
        <Animated.View pointerEvents={shown ? 'none' : 'box-none'} style={[StyleSheet.absoluteFill, { opacity: veil, backgroundColor: '#000' }]}>
          <PlayLoading backdrop={p.backdrop} title={p.title} label="Chargement de la vidéo…" />
          {!Platform.isTV ? (
            <Pressable onPress={() => router.back()} hitSlop={12} style={[styles.veilClose, { top: insets.top + 8 }]}>
              <Ionicons name="close" size={24} color="#fff" />
            </Pressable>
          ) : null}
        </Animated.View>
      ) : null}


      {error && (
        <View style={[styles.center, { backgroundColor: 'rgba(0,0,0,0.9)', padding: 28 }]}>
          <Ionicons name="alert-circle-outline" size={42} color={C.text} />
          <Text style={styles.errorTitle}>Lecture impossible</Text>
          <Text style={styles.errorText}>{error}</Text>
          {sourceCount > 1 ? (
            <Text style={styles.errorText}>
              {sourceCount} sources essayées, aucune ne fonctionne pour le moment.
            </Text>
          ) : null}
          <View style={{ gap: 10, alignSelf: 'stretch', marginTop: 16, maxWidth: 420, width: '100%', alignItems: 'stretch' }}>
            <Button
              title={`Essayer avec le lecteur ${other === 'mpv' ? 'mpv' : 'natif'}`}
              icon="swap-horizontal"
              onPress={() => {
                setError(null);
                setEngine(other);
              }}
            />
            <Button
              title="Réessayer"
              icon="refresh"
              variant="glass"
              onPress={() => {
                setAltIdx(0);
                setAttempt((a) => a + 1);
              }}
            />
            {source?.uri ? (
              <>
                <Button title="Ouvrir dans VLC" icon="open-outline" variant="glass" onPress={() => openExternal('vlc', source.uri)} />
                {Platform.OS === 'ios' && (
                  <Button title="Ouvrir dans Infuse" icon="open-outline" variant="glass" onPress={() => openExternal('infuse', source.uri)} />
                )}
              </>
            ) : null}
          </View>
        </View>
      )}

      {nextUp && (
        <View style={styles.nextWrap}>
          <View style={styles.next}>
            <Text style={styles.nextLabel}>Épisode suivant dans {countdown} s</Text>
            <Text style={styles.nextTitle} numberOfLines={2}>
              {nextUp.label}
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
              <Button title="Lire" icon="play" onPress={() => nextUp.go(0)} style={{ flex: 1 }} />
              <Button title="Fermer" variant="glass" onPress={() => router.back()} style={{ flex: 1 }} />
            </View>
          </View>
        </View>
      )}

      {still && (
        <View style={styles.nextWrap}>
          <View style={styles.next}>
            <Text style={[styles.nextTitle, { marginTop: 0 }]}>Tu es toujours là ? 😴</Text>
            <Text style={styles.nextLabel}>
              Prochain : {still.label} · arrêt dans {stillLeft} s
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
              <Button title="Continuer" icon="play" onPress={() => still.go(0)} style={{ flex: 1 }} />
              <Button title="Arrêter" variant="glass" onPress={() => router.back()} style={{ flex: 1 }} />
            </View>
          </View>
        </View>
      )}

      {/* TV : pas de bouton fermer pendant le chargement (il prenait le focus et l'appui « OK » refermait le lecteur) ; le bouton Retour suffit */}
      {(!source || error) && (!Platform.isTV || error) && (
        <Pressable onPress={() => router.back()} hitSlop={12} style={[styles.close, { top: insets.top + 8, left: insets.left + 12 }]}>
          <Ionicons name="close" size={24} color="#fff" />
        </Pressable>
      )}
      <QualitySheet
        visible={qualityOpen}
        current={quality}
        onClose={() => setQualityOpen(false)}
        onPick={(id) => {
          setQualityOpen(false);
          if (id !== quality) setQuality(id);
        }}
      />
      <Toasts />
    </View>
  );
}

const styles = StyleSheet.create({
  veilClose: { position: 'absolute', left: 14, width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' },
  root: { flex: 1, backgroundColor: '#000' },
  qualityBtn: { paddingHorizontal: 10, height: 32, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.14)', alignItems: 'center', justifyContent: 'center' },
  qualityText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  sleepBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, height: 34, borderRadius: 17, backgroundColor: 'rgba(255,255,255,0.14)' },
  sleepText: { color: '#FFC93C', fontSize: 12, fontWeight: '700' },
  center: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', gap: 12 },
  loadingTitle: { color: '#fff', fontSize: 15, fontWeight: '700', marginTop: 6 },
  warmText: { color: 'rgba(255,255,255,0.75)', fontSize: 14, fontWeight: '600' },
  warmBar: { flexDirection: 'row', gap: 4, width: 220, height: 6, marginTop: 4 },
  warmSeg: { flex: 1, backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: 3, overflow: 'hidden' },
  warmCancel: { marginTop: 14, paddingHorizontal: 22, paddingVertical: 10, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.14)' },
  errorTitle: { color: C.text, fontSize: 20, fontWeight: '700' },
  errorText: { color: C.textDim, fontSize: 14, textAlign: 'center', lineHeight: 20 },
  nextWrap: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.7)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  next: { backgroundColor: '#161618', borderRadius: 20, padding: 20, width: '100%', maxWidth: 420 },
  nextLabel: { color: C.textDim, fontSize: 13, fontWeight: '600' },
  nextTitle: { color: C.text, fontSize: 18, fontWeight: '700', marginTop: 4 },
  close: {
    position: 'absolute',
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
