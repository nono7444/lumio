import { Ionicons } from '@expo/vector-icons';
import { ExpoMpvView, type ExpoMpvViewRef, type MediaInfo, type TrackInfo } from 'expo-mpv';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { ActivityIndicator, PanResponder, ScrollView, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';
import * as Brightness from 'expo-brightness';
import { FocusPressable as Pressable, IS_TV, useTVRemote } from '@/components/tv';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { tap } from '@/components/ui';
import { C } from '@/constants/theme';

import { SkipButton } from './skip-button';
import { formatTime, INTERRUPTED, type PlayerProps, type RemoteSubtitle, type Trickplay } from './types';

const HIDE_AFTER_MS = 3500;
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
// Langues préférées : mpv choisit automatiquement la piste française si elle existe
const PREFERRED_LANGS = 'fre,fra,fr,french,vff,vfq,vf';

function trackLabel(t: TrackInfo) {
  const parts = [t.title, t.lang?.toUpperCase(), t.codec?.toUpperCase()].filter(Boolean);
  if (t.type === 'audio' && t.channelCount) parts.push(t.channelCount >= 6 ? `${t.channelCount - 1}.1` : `${t.channelCount}.0`);
  if (t.isExternal) parts.push('externe');
  return parts.join(' · ') || `Piste ${t.id}`;
}

/** Lecteur mpv avec contrôles maison (lecture, barre de progression, pistes, vitesse, zoom). */
export function MpvPlayer({ uri, headers, title, subtitle, startAt, onTime, onReady, onError, onClose, onEnded, extra, statsInfo, onPip, audioUri, subtitleFinder, segments, hold, trickplay }: PlayerProps) {
  const insets = useSafeAreaInsets();
  const ref = useRef<ExpoMpvViewRef>(null);
  const [source, setSource] = useState<string | undefined>();
  const [paused, setPaused] = useState(false);
  const [state, setState] = useState<string>('loading');
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [visible, setVisible] = useState(true);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [zoom, setZoom] = useState(false);
  // Statistiques en direct (« Stats for nerds »)
  const [stats, setStats] = useState(false);
  const [media, setMedia] = useState<MediaInfo | null>(null);
  const net = useRef({ rate: 0, ahead: 0 });
  useEffect(() => {
    if (!stats) return;
    const poll = () => ref.current?.getMediaInfo().then(setMedia).catch(() => {});
    poll();
    const t = setInterval(poll, 2000);
    return () => clearInterval(t);
  }, [stats]);
  const [sheet, setSheet] = useState<null | { audio: TrackInfo[]; subs: TrackInfo[] }>(null);
  // Recherche de sous-titres français en ligne
  const [remote, setRemote] = useState<null | { loading: boolean; list: RemoteSubtitle[]; error?: string; busy?: string; note?: string }>(null);
  async function searchRemote() {
    if (!subtitleFinder) return;
    tap();
    setRemote({ loading: true, list: [] });
    try {
      const list = await subtitleFinder.search();
      setRemote({ loading: false, list, error: list.length ? undefined : 'Aucun sous-titre français trouvé pour ce titre.' });
    } catch (e: any) {
      setRemote({ loading: false, list: [], error: e?.message ?? String(e) });
    }
  }
  async function pickRemote(id: string) {
    if (!subtitleFinder) return;
    tap();
    setRemote((r) => (r ? { ...r, busy: id, note: undefined } : r));
    try {
      const got = await subtitleFinder.pick(id);
      if (got) {
        await ref.current?.addSubtitle(got.url, 'select', got.title, 'fr');
        setRemote(null);
        openTracks();
      } else setRemote((r) => (r ? { ...r, busy: undefined, note: 'Téléchargé : Jellyfin le prépare, relance la lecture dans une minute.' } : r));
    } catch (e: any) {
      setRemote((r) => (r ? { ...r, busy: undefined, note: e?.message ?? String(e) } : r));
    }
  }
  const [scrub, setScrub] = useState<number | null>(null);
  const [barWidth, setBarWidth] = useState(1);
  // Barre : position mesurée à l'écran (le doigt peut passer sur le rond, qui fausserait la mesure locale)
  const barRef = useRef<View>(null);
  const barX = useRef(0);
  // Après un saut, on garde la position visée jusqu'à ce que le lecteur y soit (évite l'aller-retour de la barre)
  const pendingSeek = useRef<{ to: number; until: number } | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readyOnce = useRef(false);

  // Options mpv posées avant le chargement du fichier
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const mpv = ref.current;
      const set = async (k: string, v: string) => {
        try {
          await mpv?.setPropertyString(k, v);
        } catch {}
      };
      await set('alang', PREFERRED_LANGS);
      await set('slang', PREFERRED_LANGS);
      await set('cache', 'yes');
      await set('demuxer-max-bytes', '200MiB');
      await set('demuxer-readahead-secs', '60');
      if (startAt > 5) await set('start', String(Math.floor(startAt)));
      if (headers && Object.keys(headers).length) {
        const ua = headers['User-Agent'] ?? headers['user-agent'];
        if (ua) await set('user-agent', ua);
        await set(
          'http-header-fields',
          Object.entries(headers)
            .filter(([k]) => k.toLowerCase() !== 'user-agent')
            .map(([k, v]) => `${k}: ${v.replace(/,/g, '\\,')}`)
            .join(',')
        );
      }
      if (!cancelled) setSource(uri);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri]);

  // Masque les contrôles après quelques secondes de lecture
  const bump = useCallback(() => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setVisible(false), HIDE_AFTER_MS);
  }, []);

  useEffect(() => {
    if (paused || sheet) {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setVisible(true);
    } else if (state === 'playing') bump();
  }, [paused, sheet, state, bump]);

  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
  }, []);

  // ——— Gestes (téléphone) : double-tap sur un côté = ±10 s, glisser à gauche = luminosité, à droite = volume,
  // pincer = remplir l'écran. Un simple tap affiche / masque les contrôles. ———
  const { width: screenW } = useWindowDimensions();
  const [hud, setHud] = useState<null | { icon: keyof typeof Ionicons.glyphMap; text: string; side?: 'left' | 'right' | 'center' }>(null);
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = (h: NonNullable<typeof hud>) => {
    setHud(h);
    if (hudTimer.current) clearTimeout(hudTimer.current);
    hudTimer.current = setTimeout(() => setHud(null), 700);
  };
  const volume = useRef(100);
  const g = useRef({ x: 0, y: 0, mode: null as null | 'bright' | 'volume' | 'pinch', start: 0, dist: 0, lastTap: 0, lastSide: '' as string, wasVisible: true });
  const latest = useRef({ visible, position, duration, zoom, w: screenW });
  latest.current = { visible, position, duration, zoom, w: screenW };
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (e) => {
        const st = g.current;
        st.x = e.nativeEvent.pageX;
        st.y = e.nativeEvent.pageY;
        st.mode = null;
        st.dist = 0;
      },
      onPanResponderMove: (e, gs) => {
        const st = g.current;
        const touches = e.nativeEvent.touches;
        if (touches.length >= 2) {
          const d = Math.hypot(touches[0].pageX - touches[1].pageX, touches[0].pageY - touches[1].pageY);
          if (st.mode !== 'pinch') {
            st.mode = 'pinch';
            st.dist = d;
            return;
          }
          const want = d - st.dist > 50 ? true : st.dist - d > 50 ? false : null;
          if (want !== null && want !== latest.current.zoom) {
            setZoom(want);
            ref.current?.setPropertyString('panscan', want ? '1.0' : '0.0').catch(() => {});
            flash({ icon: want ? 'expand' : 'contract', text: want ? 'Plein écran' : 'Image entière', side: 'center' });
          }
          return;
        }
        if (st.mode === 'pinch') return;
        if (!st.mode) {
          if (Math.abs(gs.dy) < 14 || Math.abs(gs.dy) < Math.abs(gs.dx)) return;
          st.mode = st.x < latest.current.w / 2 ? 'bright' : 'volume';
          if (st.mode === 'bright') Brightness.getBrightnessAsync().then((b) => (st.start = b)).catch(() => (st.start = 0.5));
          else st.start = volume.current / 100;
        }
        const v = Math.min(1, Math.max(0, st.start - gs.dy / 300));
        if (st.mode === 'bright') {
          Brightness.setBrightnessAsync(v).catch(() => {});
          flash({ icon: 'sunny', text: `${Math.round(v * 100)} %`, side: 'left' });
        } else {
          volume.current = Math.round(v * 100);
          ref.current?.setVolume(volume.current).catch(() => {});
          flash({ icon: v === 0 ? 'volume-mute' : 'volume-high', text: `${volume.current} %`, side: 'right' });
        }
      },
      onPanResponderRelease: (e, gs) => {
        const st = g.current;
        if (st.mode || Math.abs(gs.dx) > 12 || Math.abs(gs.dy) > 12) return;
        // Tap : à gauche / à droite (un tiers de l'écran) un double-tap recule / avance de 10 s
        const now = Date.now();
        const side = st.x < latest.current.w / 3 ? 'left' : st.x > (latest.current.w * 2) / 3 ? 'right' : 'middle';
        if (side !== 'middle' && side === st.lastSide && now - st.lastTap < 300) {
          st.lastTap = 0;
          seekByRef.current(side === 'left' ? -10 : 10);
          if (!st.wasVisible) setVisible(false);
          flash({ icon: side === 'left' ? 'play-back' : 'play-forward', text: side === 'left' ? '− 10 s' : '+ 10 s', side });
          return;
        }
        st.lastTap = now;
        st.lastSide = side;
        st.wasVisible = latest.current.visible;
        if (latest.current.visible) setVisible(false);
        else bumpRef.current();
      },
    })
  ).current;

  const seekBy = (s: number) => {
    tap();
    // Plusieurs appuis de suite : on cumule à partir de la position déjà visée
    const from = pendingSeek.current?.to ?? position;
    const to = Math.max(0, Math.min(duration || Infinity, from + s));
    pendingSeek.current = { to, until: Date.now() + 4000 };
    setPosition(to);
    ref.current?.seekTo(to).catch(() => {});
    bump();
  };
  const seekByRef = useRef(seekBy);
  seekByRef.current = seekBy;
  const bumpRef = useRef(bump);
  bumpRef.current = bump;

  // Télécommande (Android TV) : gauche/droite = ±10 s quand les contrôles sont masqués
  useTVRemote((evt) => {
    const t = evt?.eventType;
    if (!t || t === 'focus' || t === 'blur') return;
    if (t === 'playPause') {
      setPaused((p) => !p);
      bump();
      return;
    }
    if (t === 'fastForward') return seekBy(30);
    if (t === 'rewind') return seekBy(-30);
    if (!visible && !sheet) {
      if (t === 'left') return seekBy(-10);
      if (t === 'right') return seekBy(10);
    }
    bump();
  });

  async function openTracks() {
    tap();
    try {
      const list = (await ref.current?.getTrackList()) ?? [];
      setSheet({ audio: list.filter((t) => t.type === 'audio'), subs: list.filter((t) => t.type === 'sub') });
    } catch {
      setSheet({ audio: [], subs: [] });
    }
  }

  // ——— Barre de progression (glisser pour chercher) ———
  const ratioAt = (e: GestureResponderEvent) => Math.min(1, Math.max(0, (e.nativeEvent.pageX - barX.current) / barWidth));
  const measureBar = () => barRef.current?.measureInWindow((x, _y, w) => {
    barX.current = x;
    if (w) setBarWidth(w);
  });
  const shown = scrub ?? position;

  return (
    <View style={StyleSheet.absoluteFill}>
      <ExpoMpvView
        ref={ref}
        source={source}
        paused={paused || !!hold}
        speed={SPEEDS[speedIdx]}
        style={StyleSheet.absoluteFill}
        onLoad={({ nativeEvent }) => {
          setDuration(nativeEvent.duration);
          if (!readyOnce.current) {
            readyOnce.current = true;
            // Son séparé (bande-annonce YouTube) : ajouté et sélectionné dès que la vidéo est chargée
            if (audioUri) ref.current?.addAudio(audioUri, 'select', 'Audio').catch(() => {});
            onReady(startAt > 5 ? startAt : 0);
          }
        }}
        onProgress={({ nativeEvent }) => {
          const pend = pendingSeek.current;
          if (pend) {
            if (Math.abs(nativeEvent.position - pend.to) > 3 && Date.now() < pend.until) return;
            pendingSeek.current = null;
          }
          setPosition(nativeEvent.position);
          if (nativeEvent.duration) setDuration(nativeEvent.duration);
          setBuffered(nativeEvent.bufferedPosition || 0);
          net.current = { rate: nativeEvent.bufferRate || 0, ahead: nativeEvent.bufferedDuration || 0 };
          onTime(nativeEvent.position, paused);
        }}
        onPlaybackStateChange={({ nativeEvent }) => setState(nativeEvent.state)}
        onError={({ nativeEvent }) => onError(nativeEvent.error || 'Lecture impossible')}
        onEnd={({ nativeEvent }) => {
          if (nativeEvent.reason === 'error') onError('Le fichier n’a pas pu être lu');
          else if (nativeEvent.reason === 'ended') {
            // « Fin » bien avant la fin du film : la connexion a été coupée, ce n'est pas la fin
            const { position: at, duration: len } = latest.current;
            if (len > 120 && at < len - 90) onError(INTERRUPTED);
            else onEnded();
          }
        }}
      />

      {/* Zone de tap : affiche / masque les contrôles, double-tap sur les côtés = ±10 s */}
      {IS_TV ? (
        <Pressable focusRing={false} style={StyleSheet.absoluteFill} onPress={() => (visible ? setVisible(false) : bump())} />
      ) : (
        <View style={StyleSheet.absoluteFill} {...pan.panHandlers} />
      )}
      {hud ? (
        <View
          pointerEvents="none"
          style={[styles.hud, hud.side === 'left' ? { left: '12%' } : hud.side === 'right' ? { right: '12%' } : { alignSelf: 'center', left: '50%', marginLeft: -60 }]}>
          <Ionicons name={hud.icon} size={26} color="#fff" />
          <Text style={styles.hudText}>{hud.text}</Text>
        </View>
      ) : null}

      {(state === 'loading' || state === 'buffering') && (
        <View style={styles.center} pointerEvents="none">
          <ActivityIndicator size="large" color="#fff" />
        </View>
      )}

      {stats ? (
        <View pointerEvents="none" style={[styles.stats, { top: insets.top + 64, left: insets.left + 14 }]}>
          {(statsInfo ?? []).map((l) => (
            <Text key={l} style={styles.statsText}>
              {l}
            </Text>
          ))}
          <Text style={styles.statsText}>Lecteur : mpv</Text>
          {media ? (
            <>
              <Text style={styles.statsText}>
                Vidéo : {media.videoCodec?.toUpperCase() || '?'} · {media.width}×{media.height}
                {media.fps ? ` · ${Math.round(media.fps * 100) / 100} i/s` : ''}
                {media.isHdr ? ` · ${media.hdrFormat === 'hlg' ? 'HLG' : 'HDR10 / DV'}` : ' · SDR'}
              </Text>
              <Text style={styles.statsText}>
                Débit vidéo : {media.videoBitrate ? `${(media.videoBitrate / 1e6).toFixed(1)} Mb/s` : '—'} · audio :{' '}
                {media.audioCodec?.toUpperCase() || '?'}
                {media.audioBitrate ? ` ${Math.round(media.audioBitrate / 1000)} kb/s` : ''}
              </Text>
              <Text style={styles.statsText}>
                Décodage : {media.hwdecCurrent ? `matériel (${media.hwdecCurrent})` : 'logiciel'} · {media.pixelFormat || '?'} · {media.colorspace || '?'}
              </Text>
            </>
          ) : null}
          <Text style={styles.statsText}>
            Réseau : {net.current.rate ? `${((net.current.rate * 8) / 1e6).toFixed(1)} Mb/s` : '—'} · tampon : {Math.round(net.current.ahead)} s
          </Text>
        </View>
      ) : null}

      {visible && (
        <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
          <View style={styles.scrim} pointerEvents="none" />

          {/* Haut */}
          <View style={[styles.top, { paddingTop: insets.top + 8, paddingLeft: insets.left + 14, paddingRight: insets.right + 14 }]}>
            <Pressable onPress={onClose} hitSlop={12} style={styles.iconBtn}>
              <Ionicons name="chevron-down" size={26} color="#fff" />
            </Pressable>
            <View style={{ flex: 1 }}>
              <Text style={styles.title} numberOfLines={1}>
                {title}
              </Text>
              {subtitle ? (
                <Text style={styles.subtitle} numberOfLines={1}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
            {extra}
            <Pressable
              onPress={() => {
                tap();
                setSpeedIdx((i) => (i + 1) % SPEEDS.length);
                bump();
              }}
              hitSlop={8}
              style={styles.pillBtn}>
              <Text style={styles.pillText}>{SPEEDS[speedIdx]}×</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                tap();
                const next = !zoom;
                setZoom(next);
                ref.current?.setPropertyString('panscan', next ? '1.0' : '0.0').catch(() => {});
                bump();
              }}
              hitSlop={8}
              style={styles.iconBtn}>
              <Ionicons name={zoom ? 'contract' : 'expand'} size={21} color="#fff" />
            </Pressable>
            <Pressable onPress={openTracks} hitSlop={8} style={styles.iconBtn}>
              <Ionicons name="chatbox-ellipses-outline" size={22} color="#fff" />
            </Pressable>
            {onPip && !IS_TV ? (
              <Pressable
                onPress={() => {
                  tap();
                  onPip();
                }}
                hitSlop={8}
                style={styles.iconBtn}>
                <Ionicons name="albums-outline" size={21} color="#fff" />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => {
                tap();
                setStats((v) => !v);
                bump();
              }}
              hitSlop={8}
              style={styles.iconBtn}>
              <Ionicons name={stats ? 'stats-chart' : 'stats-chart-outline'} size={20} color="#fff" />
            </Pressable>
          </View>

          {/* Centre */}
          <View style={styles.middle} pointerEvents="box-none">
            <Pressable onPress={() => seekBy(-10)} hitSlop={16} style={styles.skip}>
              <Ionicons name="play-back" size={30} color="#fff" />
              <Text style={styles.skipText}>10</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                tap();
                setPaused((p) => !p);
              }}
              hitSlop={16}
              {...(IS_TV ? ({ hasTVPreferredFocus: true } as object) : {})}
              style={styles.play}>
              <Ionicons name={paused ? 'play' : 'pause'} size={40} color="#000" style={paused ? { marginLeft: 4 } : undefined} />
            </Pressable>
            <Pressable onPress={() => seekBy(10)} hitSlop={16} style={styles.skip}>
              <Ionicons name="play-forward" size={30} color="#fff" />
              <Text style={styles.skipText}>10</Text>
            </Pressable>
          </View>

          {/* Bas : progression */}
          <View style={[styles.bottom, { paddingBottom: insets.bottom + 14, paddingLeft: insets.left + 18, paddingRight: insets.right + 18 }]}>
            <View
              ref={barRef}
              style={styles.barHit}
              onLayout={(e: LayoutChangeEvent) => {
                setBarWidth(e.nativeEvent.layout.width || 1);
                measureBar();
              }}
              onStartShouldSetResponder={() => true}
              onMoveShouldSetResponder={() => true}
              onResponderTerminationRequest={() => false}
              onResponderGrant={(e) => {
                measureBar();
                setScrub(ratioAt(e) * duration);
                if (hideTimer.current) clearTimeout(hideTimer.current);
              }}
              onResponderMove={(e) => setScrub(ratioAt(e) * duration)}
              onResponderRelease={(e) => {
                const target = ratioAt(e) * duration;
                setScrub(null);
                setPosition(target);
                pendingSeek.current = { to: target, until: Date.now() + 4000 };
                ref.current?.seekTo(target).catch(() => {});
                bump();
              }}>
              <View style={styles.barTrack}>
                <View style={[styles.barBuffered, { width: `${duration ? Math.min(100, (buffered / duration) * 100) : 0}%` }]} />
                <View style={[styles.barFill, { width: `${duration ? Math.min(100, (shown / duration) * 100) : 0}%` }]} />
              </View>
              <View style={[styles.knob, { left: `${duration ? Math.min(100, (shown / duration) * 100) : 0}%` }, scrub != null && styles.knobActive]} />
            </View>
            {/* Aperçu : la vignette du moment visé, au-dessus du doigt */}
            {scrub != null && trickplay && duration ? <TrickThumb t={trickplay} at={scrub} x={(scrub / duration) * barWidth} barWidth={barWidth} offset={insets.left + 18} /> : null}
            <View style={styles.times}>
              <Text style={styles.time}>{formatTime(shown)}</Text>
              <Text style={styles.time}>-{formatTime(Math.max(0, duration - shown))}</Text>
            </View>
          </View>
        </View>
      )}

      {/* Passer l'intro / le générique */}
      {!sheet ? <SkipButton segments={segments} position={position} onSkip={(to) => ref.current?.seekTo(to).catch(() => {})} /> : null}

      {/* Feuille des pistes audio / sous-titres */}
      {sheet && (
        <Pressable style={styles.sheetBackdrop} onPress={() => (setSheet(null), setRemote(null))}>
          <Pressable style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]} onPress={() => {}}>
            <ScrollView contentContainerStyle={{ gap: 6 }}>
              <Text style={styles.sheetTitle}>Audio</Text>
              {sheet.audio.length === 0 && <Text style={styles.sheetEmpty}>Aucune piste audio détectée</Text>}
              {sheet.audio.map((t) => (
                <Pressable
                  key={`a${t.id}`}
                  style={styles.trackRow}
                  onPress={async () => {
                    tap();
                    await ref.current?.setAudioTrack(t.id).catch(() => {});
                    openTracks();
                  }}>
                  <Ionicons name={t.selected ? 'radio-button-on' : 'radio-button-off'} size={20} color={t.selected ? C.text : C.textFaint} />
                  <Text style={styles.trackText} numberOfLines={1}>
                    {trackLabel(t)}
                  </Text>
                </Pressable>
              ))}

              <Text style={[styles.sheetTitle, { marginTop: 14 }]}>Sous-titres</Text>
              <Pressable
                style={styles.trackRow}
                onPress={async () => {
                  tap();
                  await ref.current?.setPropertyString('sid', 'no').catch(() => {});
                  openTracks();
                }}>
                <Ionicons
                  name={!sheet.subs.some((t) => t.selected) ? 'radio-button-on' : 'radio-button-off'}
                  size={20}
                  color={!sheet.subs.some((t) => t.selected) ? C.text : C.textFaint}
                />
                <Text style={styles.trackText}>Désactivés</Text>
              </Pressable>
              {sheet.subs.map((t) => (
                <Pressable
                  key={`s${t.id}`}
                  style={styles.trackRow}
                  onPress={async () => {
                    tap();
                    await ref.current?.setSubtitleTrack(t.id).catch(() => {});
                    openTracks();
                  }}>
                  <Ionicons name={t.selected ? 'radio-button-on' : 'radio-button-off'} size={20} color={t.selected ? C.text : C.textFaint} />
                  <Text style={styles.trackText} numberOfLines={1}>
                    {trackLabel(t)}
                  </Text>
                </Pressable>
              ))}
              {subtitleFinder ? (
                remote ? (
                  <View style={{ gap: 6, marginTop: 8 }}>
                    <Text style={styles.sheetTitle}>Sous-titres français en ligne</Text>
                    {remote.loading ? <ActivityIndicator color="#fff" style={{ marginVertical: 10 }} /> : null}
                    {remote.error ? <Text style={styles.sheetEmpty}>{remote.error}</Text> : null}
                    {remote.note ? <Text style={styles.sheetEmpty}>{remote.note}</Text> : null}
                    {remote.list.map((x) => (
                      <Pressable key={x.id} style={styles.trackRow} onPress={() => pickRemote(x.id)}>
                        {remote.busy === x.id ? (
                          <ActivityIndicator size="small" color="#fff" />
                        ) : (
                          <Ionicons name="cloud-download-outline" size={20} color={C.textFaint} />
                        )}
                        <View style={{ flex: 1 }}>
                          <Text style={styles.trackText} numberOfLines={1}>
                            {x.label}
                          </Text>
                          <Text style={styles.sheetEmpty} numberOfLines={1}>
                            {x.detail}
                          </Text>
                        </View>
                      </Pressable>
                    ))}
                  </View>
                ) : (
                  <Pressable style={styles.trackRow} onPress={searchRemote}>
                    <Ionicons name="search" size={20} color={C.accent} />
                    <Text style={[styles.trackText, { color: C.accent }]}>Chercher des sous-titres français</Text>
                  </Pressable>
                )
              ) : null}
            </ScrollView>
          </Pressable>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  thumb: { position: 'absolute', borderRadius: 8, overflow: 'hidden', backgroundColor: '#000', borderWidth: 2, borderColor: 'rgba(255,255,255,0.9)' },
  hud: { position: 'absolute', top: '42%', width: 120, paddingVertical: 12, borderRadius: 18, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', gap: 4 },
  hudText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  stats: {
    position: 'absolute',
    zIndex: 20,
    backgroundColor: 'rgba(0,0,0,0.72)',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 2,
    maxWidth: 460,
  },
  statsText: { color: '#E5E5EA', fontSize: 11.5, fontFamily: 'Menlo', lineHeight: 16 },
  center: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.42)' },
  top: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { color: '#fff', fontSize: 17, fontWeight: '700' },
  subtitle: { color: 'rgba(255,255,255,0.7)', fontSize: 13, marginTop: 1 },
  iconBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  pillBtn: { paddingHorizontal: 10, height: 30, borderRadius: 15, borderWidth: 1, borderColor: 'rgba(255,255,255,0.6)', justifyContent: 'center' },
  pillText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  middle: { ...StyleSheet.absoluteFill, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 56 },
  play: { width: 76, height: 76, borderRadius: 38, backgroundColor: 'rgba(255,255,255,0.95)', alignItems: 'center', justifyContent: 'center' },
  skip: { alignItems: 'center', justifyContent: 'center' },
  skipText: { color: '#fff', fontSize: 11, fontWeight: '700', marginTop: 2 },
  bottom: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  barHit: { height: 30, justifyContent: 'center' },
  barTrack: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)', overflow: 'hidden' },
  barBuffered: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: 'rgba(255,255,255,0.4)' },
  barFill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#fff' },
  knob: { position: 'absolute', width: 14, height: 14, borderRadius: 7, backgroundColor: '#fff', marginLeft: -7, top: 8 },
  knobActive: { width: 20, height: 20, borderRadius: 10, marginLeft: -10, top: 5 },
  times: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 2 },
  time: { color: 'rgba(255,255,255,0.85)', fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  sheetBackdrop: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '75%',
    backgroundColor: '#161618',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    alignSelf: 'center',
    width: '100%',
    maxWidth: 560,
  },
  sheetTitle: { color: C.text, fontSize: 17, fontWeight: '700', marginBottom: 4 },
  sheetEmpty: { color: C.textDim, fontSize: 13 },
  trackRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11 },
  trackText: { color: C.text, fontSize: 14, flex: 1 },
});

/** Vignette trickplay : on affiche une case de la planche (image de tileWidth × tileHeight vignettes) */
function TrickThumb({ t, at, x, barWidth, offset }: { t: Trickplay; at: number; x: number; barWidth: number; offset: number }) {
  const W = 168;
  const H = Math.round((W * t.height) / t.width);
  const i = Math.min(t.count - 1, Math.max(0, Math.floor((at * 1000) / t.interval)));
  const per = t.tileWidth * t.tileHeight;
  const sheet = Math.floor(i / per);
  const cell = i % per;
  const left = Math.min(Math.max(0, x - W / 2), Math.max(0, barWidth - W));
  return (
    <View pointerEvents="none" style={[styles.thumb, { width: W, height: H, left: offset + left, top: -H - 12 }]}>
      <Image
        source={{ uri: t.tile(sheet) }}
        cachePolicy="memory-disk"
        style={{ position: 'absolute', width: W * t.tileWidth, height: H * t.tileHeight, left: -(cell % t.tileWidth) * W, top: -Math.floor(cell / t.tileWidth) * H }}
        contentFit="fill"
      />
    </View>
  );
}
