// Lumio Musique : lecteur plein écran façon Finamp — fond et boutons dans la couleur de la pochette, grande pochette
// (ou les paroles synchronisées), barre de position, aléatoire / précédent / lecture / suivant / répétition, favori,
// et en bas : Paroles, Télécharger, File d'attente.
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, useWindowDimensions, View, type GestureResponderEvent } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Artwork, MUSIC_ACCENT, MUSIC_BG } from '@/components/music-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';
import { artColors, artistsOf, musicApi, musicImage, type LyricLine } from '@/lib/music';
import { downloadTracks, removeOffline, useOffline } from '@/lib/music-offline';
import { currentTrack, cycleRepeat, jumpTo, next, prev, seekTo, setShuffle, toggle, upNext, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

const clock = (s: number) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

export default function MusicPlayer() {
  const m = useMusic();
  const { settings: s } = useSettings();
  const { width, height } = useWindowDimensions();
  const [queue, setQueue] = useState(false);
  const [showLyrics, setShowLyrics] = useState(false);
  const [, bump] = useState(0);
  const off = useOffline();
  const t = currentTrack(m);
  const col = artColors(t);
  const accent = col?.accent ?? MUSIC_ACCENT;
  const art = Math.min(width - 56, height * 0.42, 460);

  if (!t) {
    return (
      <SafeAreaView style={[styles.fill, { alignItems: 'center', justifyContent: 'center' }]}>
        <Text style={{ color: SECONDARY }}>Rien en lecture.</Text>
        <Pressable onPress={() => router.back()} style={{ marginTop: 16, minHeight: 44, justifyContent: 'center' }}>
          <Text style={{ color: C.text, fontWeight: '700' }}>Fermer</Text>
        </Pressable>
      </SafeAreaView>
    );
  }
  const fav = !!t.UserData?.IsFavorite;
  const toggleFav = () =>
    musicApi.setFavorite(s, t.Id, !fav).then(() => {
      t.UserData = { ...t.UserData, IsFavorite: !fav };
      bump((n) => n + 1);
    });
  const artist = t.ArtistItems?.[0] ?? t.AlbumArtists?.[0];
  const goto = (path: '/music/album/[id]' | '/music/artist/[id]', id?: string) => {
    if (!id) return;
    router.back();
    setTimeout(() => router.push({ pathname: path, params: { id } }), 250);
  };

  return (
    <View style={styles.fill}>
      {col ? (
        <LinearGradient colors={[col.mid, col.deep, '#09090c']} locations={[0, 0.55, 1]} style={StyleSheet.absoluteFill} />
      ) : (
        <AmbientBackdrop uri={musicImage(s, t, 600)} fallback={['#3a1426', '#121522']} />
      )}
      <SafeAreaView style={{ flex: 1, paddingHorizontal: 28 }}>
        <View style={styles.top}>
          <Pressable onPress={() => (tap(), router.back())} hitSlop={10} style={styles.icon} accessibilityLabel="Fermer le lecteur">
            <Ionicons name="chevron-down" size={28} color={C.text} />
          </Pressable>
          <Text style={[T.caption, { color: SECONDARY, flex: 1, textAlign: 'center', fontWeight: '600' }]} numberOfLines={1}>
            {m.from || 'En lecture'}
          </Text>
          <Pressable onPress={() => (tap(), setQueue(true))} hitSlop={10} style={styles.icon} accessibilityLabel="File d'attente">
            <Ionicons name="list" size={24} color={C.text} />
          </Pressable>
        </View>

        {showLyrics ? (
          <Lyrics id={t.Id} pos={m.pos} accent={accent} />
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <View style={styles.shadow}>
              <Artwork s={s} item={t} size={art} radius={16} />
            </View>
          </View>
        )}

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Pressable onPress={() => goto('/music/album/[id]', t.AlbumId)} accessibilityRole="link">
              <Text style={[T.title3, { color: C.text, fontWeight: '700' }]} numberOfLines={1}>
                {t.Name}
              </Text>
            </Pressable>
            <Pressable onPress={() => goto('/music/artist/[id]', artist?.Id)} accessibilityRole="link">
              <Text style={[T.body, { color: SECONDARY }]} numberOfLines={1}>
                {artistsOf(t)}
              </Text>
            </Pressable>
          </View>
          <Pressable onPress={() => (tap(), toggleFav())} hitSlop={10} style={styles.icon} accessibilityLabel={fav ? 'Retirer des favoris' : 'Ajouter aux favoris'}>
            <Ionicons name={fav ? 'heart' : 'heart-outline'} size={26} color={fav ? accent : C.text} />
          </Pressable>
        </View>

        <Scrub pos={m.pos} dur={m.dur} accent={accent} />

        <View style={styles.controls}>
          <Pressable onPress={() => (tap(), setShuffle(!m.shuffle))} style={styles.icon} accessibilityLabel="Aléatoire" accessibilityState={{ selected: m.shuffle }}>
            <Ionicons name="shuffle" size={24} color={m.shuffle ? accent : SECONDARY} />
          </Pressable>
          <Pressable onPress={() => (tap(), prev())} style={styles.icon} accessibilityLabel="Précédent">
            <Ionicons name="play-skip-back" size={34} color={C.text} />
          </Pressable>
          <Pressable onPress={() => (tap(), toggle())} style={[styles.play, { backgroundColor: accent }]} accessibilityLabel={m.playing ? 'Pause' : 'Lecture'}>
            {m.buffering && !m.playing ? <ActivityIndicator color="#000" /> : <Ionicons name={m.playing ? 'pause' : 'play'} size={36} color="#000" style={m.playing ? undefined : { marginLeft: 4 }} />}
          </Pressable>
          <Pressable onPress={() => (tap(), next())} style={styles.icon} accessibilityLabel="Suivant">
            <Ionicons name="play-skip-forward" size={34} color={C.text} />
          </Pressable>
          <Pressable onPress={() => (tap(), cycleRepeat())} style={styles.icon} accessibilityLabel={`Répétition : ${m.repeat === 'off' ? 'non' : m.repeat === 'all' ? 'tout' : 'ce titre'}`}>
            <Ionicons name="repeat" size={24} color={m.repeat === 'off' ? SECONDARY : accent} />
            {m.repeat === 'one' ? <Text style={[styles.one, { color: accent }]}>1</Text> : null}
          </Pressable>
        </View>
        {/* Barre du bas façon Finamp : Paroles · Télécharger · File d'attente */}
        <View style={styles.bottomBar}>
          <Pressable onPress={() => (tap(), setShowLyrics((v) => !v))} style={styles.barBtn} accessibilityLabel="Paroles" accessibilityState={{ selected: showLyrics }}>
            <Ionicons name="chatbubble-ellipses-outline" size={22} color={showLyrics ? accent : C.text} />
            <Text style={[styles.barText, showLyrics && { color: accent }]}>Paroles</Text>
          </Pressable>
          <Pressable
            onPress={() => (tap(), off.files[t.Id] ? removeOffline([t.Id]) : downloadTracks(s, [t]))}
            style={styles.barBtn}
            accessibilityLabel={off.files[t.Id] ? 'Supprimer du téléphone' : 'Télécharger'}>
            {off.current === t.Id ? (
              <ActivityIndicator color={C.text} />
            ) : (
              <Ionicons name={off.files[t.Id] ? 'arrow-down-circle' : 'arrow-down-circle-outline'} size={22} color={off.files[t.Id] ? accent : C.text} />
            )}
            <Text style={styles.barText}>{off.files[t.Id] ? 'Hors ligne' : 'Télécharger'}</Text>
          </Pressable>
          <Pressable onPress={() => (tap(), setQueue(true))} style={styles.barBtn} accessibilityLabel="File d'attente">
            <Ionicons name="list" size={22} color={C.text} />
            <Text style={styles.barText}>À suivre</Text>
          </Pressable>
        </View>
      </SafeAreaView>

      <Modal visible={queue} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setQueue(false)}>
        <View style={{ flex: 1, backgroundColor: MUSIC_BG }}>
          <View style={styles.qHead}>
            <Text style={[T.title3, { color: C.text, fontWeight: '700' }]}>À suivre</Text>
            <Pressable onPress={() => (tap(), setQueue(false))} hitSlop={10} accessibilityLabel="Fermer">
              <Ionicons name="close" size={26} color={C.text} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
            {upNext(m).length ? (
              upNext(m).map((q, i) => (
                <Pressable key={`${q.Id}-${i}`} onPress={() => (tap(), jumpTo(i), setQueue(false))} style={styles.qRow} accessibilityRole="button">
                  <Artwork s={s} item={q} size={44} radius={6} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ color: C.text, fontSize: 16 }} numberOfLines={1}>
                      {q.Name}
                    </Text>
                    <Text style={{ color: SECONDARY, fontSize: 13 }} numberOfLines={1}>
                      {artistsOf(q)}
                    </Text>
                  </View>
                </Pressable>
              ))
            ) : (
              <Text style={{ color: SECONDARY, textAlign: 'center', marginTop: 40 }}>Plus rien après ce titre.</Text>
            )}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

/** Paroles (Jellyfin 10.9+) : la ligne chantée est en couleur et reste au centre ; un appui sur une ligne y va. */
function Lyrics({ id, pos, accent }: { id: string; pos: number; accent: string }) {
  const { settings: s } = useSettings();
  const [lines, setLines] = useState<LyricLine[] | null | undefined>(undefined);
  const scroll = useRef<ScrollView>(null);
  const ys = useRef<number[]>([]);
  const [boxH, setBoxH] = useState(0);
  useEffect(() => {
    setLines(undefined);
    ys.current = [];
    musicApi.lyrics(s, id).then(setLines);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const synced = Boolean(lines?.some((l) => l.Start != null && l.Start > 0));
  const ticks = pos * 1e7;
  let cur = -1;
  if (synced && lines) for (let i = 0; i < lines.length; i++) if ((lines[i].Start ?? 0) <= ticks) cur = i;
  useEffect(() => {
    if (cur >= 0 && ys.current[cur] != null) scroll.current?.scrollTo({ y: Math.max(0, ys.current[cur] - boxH * 0.35), animated: true });
  }, [cur, boxH]);
  if (lines === undefined) return <ActivityIndicator color="#fff" style={{ flex: 1 }} />;
  if (!lines)
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <Ionicons name="chatbubble-ellipses-outline" size={34} color={SECONDARY} />
        <Text style={{ color: SECONDARY, fontSize: 15, textAlign: 'center' }}>Pas de paroles pour ce titre.</Text>
      </View>
    );
  return (
    <ScrollView ref={scroll} style={{ flex: 1, marginVertical: 12 }} onLayout={(e) => setBoxH(e.nativeEvent.layout.height)} showsVerticalScrollIndicator={false}>
      {lines.map((l, i) => (
        <Pressable
          key={i}
          disabled={!synced}
          onPress={() => l.Start != null && seekTo(l.Start / 1e7)}
          onLayout={(e) => (ys.current[i] = e.nativeEvent.layout.y)}
          accessibilityRole={synced ? 'button' : 'text'}>
          <Text style={[styles.lyric, { color: !synced ? C.text : i === cur ? accent : i < cur ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.7)' }]}>
            {l.Text || '♪'}
          </Text>
        </Pressable>
      ))}
      <View style={{ height: boxH * 0.5 }} />
    </ScrollView>
  );
}

/** Barre de position : on glisse le doigt pour avancer ou reculer. */
function Scrub({ pos, dur, accent }: { pos: number; dur: number; accent: string }) {
  const [w, setW] = useState(1);
  const [drag, setDrag] = useState<number | null>(null);
  const at = (e: GestureResponderEvent) => Math.max(0, Math.min(1, e.nativeEvent.locationX / w));
  const v = drag ?? (dur ? pos / dur : 0);
  return (
    <View style={{ marginTop: 18 }}>
      <View
        onLayout={(e) => setW(e.nativeEvent.layout.width)}
        onStartShouldSetResponder={() => dur > 0}
        onMoveShouldSetResponder={() => dur > 0}
        onResponderGrant={(e) => setDrag(at(e))}
        onResponderMove={(e) => setDrag(at(e))}
        onResponderRelease={(e) => {
          seekTo(at(e) * dur);
          setDrag(null);
        }}
        onResponderTerminate={() => setDrag(null)}
        style={{ height: 30, justifyContent: 'center' }}
        accessibilityRole="adjustable"
        accessibilityLabel="Position dans le titre">
        <View style={[styles.track, drag != null && { height: 8 }]} pointerEvents="none">
          <View style={[styles.trackFill, { width: `${v * 100}%`, backgroundColor: accent }]} />
        </View>
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={styles.time}>{clock(v * dur)}</Text>
        <Text style={styles.time}>-{clock(Math.max(0, dur - v * dur))}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: MUSIC_BG },
  top: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  icon: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  shadow: { shadowColor: '#000', shadowOpacity: 0.55, shadowRadius: 30, shadowOffset: { width: 0, height: 16 }, elevation: 14 },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginBottom: 12 },
  bottomBar: { flexDirection: 'row', justifyContent: 'space-around', marginBottom: 12 },
  barBtn: { alignItems: 'center', gap: 4, minWidth: 80, minHeight: 48, justifyContent: 'center' },
  barText: { color: SECONDARY, fontSize: 12, fontWeight: '600' },
  lyric: { fontSize: 24, fontWeight: '800', lineHeight: 32, paddingVertical: 8 },
  play: { width: 76, height: 76, borderRadius: 22, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
  one: { position: 'absolute', right: 6, top: 6, color: MUSIC_ACCENT, fontSize: 10, fontWeight: '800' },
  track: { height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.22)', overflow: 'hidden' },
  trackFill: { height: '100%', backgroundColor: C.text },
  time: { color: SECONDARY, fontSize: 12, fontVariant: ['tabular-nums'] },
  qHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, paddingTop: 20 },
  qRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, minHeight: 60 },
});
