// Lumio Musique : pochettes, tuiles d'album, lignes de titre, artistes, mini-lecteur. Mise en page inspirée de Jellify (MIT).
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { ActivityIndicator, ActionSheetIOS, Alert, Platform, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';
import { artistsOf, fmtDur, musicApi, musicImage, type MusicItem } from '@/lib/music';
import { currentTrack, enqueue, musicState, next, playTracks, toggle, useMusic } from '@/lib/music-player';
import { downloadTracks, isOffline as musicStateOffline, removeOffline, useOffline } from '@/lib/music-offline';
import type { Settings } from '@/lib/settings';

export const MUSIC_BG = '#0f0f13';
export const MUSIC_ACCENT = '#FF5C7A';

export function Artwork({ s, item, size, radius = 8, round }: { s: Settings; item?: MusicItem | null; size: number; radius?: number; round?: boolean }) {
  const uri = musicImage(s, item ?? null, size * 3);
  return (
    <View style={{ width: size, height: size, borderRadius: round ? size / 2 : radius, backgroundColor: 'rgba(255,255,255,0.08)', overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}>
      {uri ? (
        <Image source={{ uri }} style={{ width: size, height: size }} contentFit="cover" cachePolicy="memory-disk" transition={200} />
      ) : (
        <Ionicons name={item?.Type === 'MusicArtist' ? 'person' : 'musical-notes'} size={size * 0.38} color="rgba(255,255,255,0.35)" />
      )}
    </View>
  );
}

/** Rangée horizontale avec titre (« Ajouté récemment »). */
export function MusicRow({ title, onMore, children }: { title: string; onMore?: () => void; children: ReactNode }) {
  return (
    <View style={{ marginTop: 22 }}>
      <View style={styles.rowHead}>
        <Text style={[T.title2, { color: C.text }]}>{title}</Text>
        {onMore ? (
          <Pressable onPress={() => (tap(), onMore())} hitSlop={10} accessibilityRole="button">
            <Text style={{ color: SECONDARY, fontSize: 15 }}>Tout voir</Text>
          </Pressable>
        ) : null}
      </View>
      {children}
    </View>
  );
}

export function AlbumTile({ s, item, size }: { s: Settings; item: MusicItem; size: number }) {
  const sub = item.Type === 'Playlist' ? `${item.ChildCount ?? 0} titres` : [artistsOf(item), item.ProductionYear].filter(Boolean).join(' · ');
  return (
    <Pressable onPress={() => (tap(), openItem(item))} style={{ width: size, gap: 6 }} accessibilityRole="button" accessibilityLabel={item.Name}>
      <Artwork s={s} item={item} size={size} radius={10} />
      <View>
        <Text numberOfLines={1} style={[T.posterTitle, { color: C.text }]}>
          {item.Name}
        </Text>
        {sub ? (
          <Text numberOfLines={1} style={[T.caption, { color: SECONDARY, marginTop: 1 }]}>
            {sub}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function ArtistTile({ s, item, size, fallback }: { s: Settings; item: MusicItem; size: number; fallback?: MusicItem }) {
  return (
    <Pressable onPress={() => (tap(), openItem(item))} style={{ width: size, gap: 8, alignItems: 'center' }} accessibilityRole="button" accessibilityLabel={item.Name}>
      <Artwork s={s} item={fallback ?? { ...item, Type: 'MusicArtist' }} size={size} round />
      <Text numberOfLines={1} style={[T.posterTitle, { color: C.text, textAlign: 'center' }]}>
        {item.Name}
      </Text>
    </Pressable>
  );
}

export function openItem(it: MusicItem) {
  if (it.Type === 'MusicAlbum') router.push({ pathname: '/music/album/[id]', params: { id: it.Id } });
  else if (it.Type === 'MusicArtist') router.push({ pathname: '/music/artist/[id]', params: { id: it.Id } });
  else if (it.Type === 'Playlist') router.push({ pathname: '/music/playlist/[id]', params: { id: it.Id } });
}

/** Menu d'un titre : Lire ensuite, Ajouter à la file, Favori, Radio, Album, Artiste. */
export function trackMenu(s: Settings, t: MusicItem, onChange?: () => void) {
  const fav = t.UserData?.IsFavorite;
  const artist = t.ArtistItems?.[0] ?? t.AlbumArtists?.[0];
  const hasQueue = musicState().queue.length > 0;
  const acts: { label: string; run: () => void; destructive?: boolean }[] = [
    ...(hasQueue
      ? [
          { label: 'Lire ensuite', run: () => enqueue([t], true) },
          { label: 'Ajouter à la file', run: () => enqueue([t]) },
        ]
      : []),
    {
      label: fav ? 'Retirer des favoris' : 'Ajouter aux favoris',
      run: () => musicApi.setFavorite(s, t.Id, !fav).then(() => {
        t.UserData = { ...t.UserData, IsFavorite: !fav };
        onChange?.();
      }),
    },
    musicStateOffline(t.Id)
      ? { label: 'Supprimer du téléphone', run: () => void removeOffline([t.Id]) }
      : { label: 'Télécharger (hors ligne)', run: () => void downloadTracks(s, [t]) },
    { label: 'Radio de ce titre', run: () => musicApi.instantMix(s, t.Id).then((l) => playTracks(s, [t, ...l.filter((x) => x.Id !== t.Id)], 0, { shuffle: false, from: `Radio · ${t.Name}` })) },
    ...(t.AlbumId ? [{ label: "Voir l'album", run: () => router.push({ pathname: '/music/album/[id]', params: { id: t.AlbumId! } }) }] : []),
    ...(artist ? [{ label: "Voir l'artiste", run: () => router.push({ pathname: '/music/artist/[id]', params: { id: artist.Id } }) }] : []),
  ];
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      { title: t.Name, message: artistsOf(t) || undefined, options: [...acts.map((a) => a.label), 'Annuler'], cancelButtonIndex: acts.length, userInterfaceStyle: 'dark' },
      (i) => acts[i]?.run()
    );
  } else {
    Alert.alert(t.Name, artistsOf(t) || undefined, [...acts.map((a) => ({ text: a.label, onPress: a.run })), { text: 'Annuler', style: 'cancel' as const }]);
  }
}

/** Ligne de titre : numéro (album) ou pochette, titre, artiste, durée, menu. Le titre en cours est en couleur. */
export function TrackRow({
  s,
  t,
  index,
  showArt,
  onPress,
  onChange,
}: {
  s: Settings;
  t: MusicItem;
  index?: number;
  showArt?: boolean;
  onPress: () => void;
  onChange?: () => void;
}) {
  const m = useMusic();
  const off = useOffline();
  const cur = currentTrack(m)?.Id === t.Id;
  const saved = Boolean(off.files[t.Id]);
  const loading = off.current === t.Id;
  return (
    <Pressable onPress={() => (tap(), onPress())} onLongPress={() => (tap(), trackMenu(s, t, onChange))} style={styles.track} accessibilityRole="button" accessibilityLabel={`${t.Name}, ${artistsOf(t)}`}>
      {showArt ? (
        <Artwork s={s} item={t} size={46} radius={6} />
      ) : (
        <View style={{ width: 26, alignItems: 'center' }}>
          {cur && m.playing ? <Ionicons name="volume-medium" size={16} color={MUSIC_ACCENT} /> : <Text style={{ color: SECONDARY, fontSize: 15 }}>{index ?? t.IndexNumber ?? ''}</Text>}
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={[T.body, { color: cur ? MUSIC_ACCENT : C.text, fontSize: 16 }]}>
          {t.Name}
        </Text>
        <Text numberOfLines={1} style={[T.footnote, { color: SECONDARY, marginTop: 1 }]}>
          {t.UserData?.IsFavorite ? '♥ ' : ''}
          {artistsOf(t)}
        </Text>
      </View>
      {loading ? <ActivityIndicator size="small" color={SECONDARY} /> : saved ? <Ionicons name="arrow-down-circle" size={16} color={MUSIC_ACCENT} accessibilityLabel="Téléchargé" /> : null}
      <Text style={{ color: SECONDARY, fontSize: 13 }}>{fmtDur(t.RunTimeTicks)}</Text>
      <Pressable onPress={() => (tap(), trackMenu(s, t, onChange))} hitSlop={10} accessibilityLabel={`Options de ${t.Name}`} style={{ paddingLeft: 4, minHeight: 44, justifyContent: 'center' }}>
        <Ionicons name="ellipsis-horizontal" size={18} color={SECONDARY} />
      </Pressable>
    </Pressable>
  );
}

/** Boutons façon Finamp : Lecture (couleur de la pochette), Aléatoire, et Télécharger tout (hors ligne). */
export function PlayButtons({
  onPlay,
  onShuffle,
  playLabel = 'Lecture',
  playIcon = 'play',
  accent = MUSIC_ACCENT,
  s,
  tracks,
}: {
  onPlay: () => void;
  onShuffle: () => void;
  playLabel?: string;
  playIcon?: keyof typeof Ionicons.glyphMap;
  accent?: string;
  s?: Settings;
  tracks?: MusicItem[] | null;
}) {
  const off = useOffline();
  const all = tracks?.length ? tracks.every((t) => off.files[t.Id]) : false;
  const busy = tracks?.some((t) => off.current === t.Id || off.queue.includes(t.Id));
  const done = tracks?.filter((t) => off.files[t.Id]).length ?? 0;
  const dl = () => {
    if (!s || !tracks?.length) return;
    if (all)
      Alert.alert('Supprimer du téléphone ?', `${tracks.length} titres ne seront plus disponibles hors ligne.`, [
        { text: 'Annuler', style: 'cancel' },
        { text: 'Supprimer', style: 'destructive', onPress: () => void removeOffline(tracks.map((t) => t.Id)) },
      ]);
    else downloadTracks(s, tracks);
  };
  return (
    <View style={{ flexDirection: 'row', gap: 10, paddingHorizontal: 16, marginTop: 16 }}>
      <Pressable onPress={() => (tap(), onPlay())} style={[styles.bigBtn, { backgroundColor: accent }]} accessibilityRole="button">
        <Ionicons name={playIcon} size={18} color="#000" />
        <Text style={[styles.bigBtnText, { color: '#000' }]}>{playLabel}</Text>
      </Pressable>
      <Pressable onPress={() => (tap(), onShuffle())} style={[styles.bigBtn, { backgroundColor: 'rgba(255,255,255,0.12)' }]} accessibilityRole="button">
        <Ionicons name="shuffle" size={18} color="#fff" />
        <Text style={styles.bigBtnText}>Aléatoire</Text>
      </Pressable>
      {s && tracks?.length ? (
        <Pressable
          onPress={() => (tap(), dl())}
          style={[styles.roundBtn, all && { backgroundColor: accent }]}
          accessibilityRole="button"
          accessibilityLabel={all ? 'Supprimer du téléphone' : 'Télécharger pour écouter hors ligne'}>
          {busy ? (
            <Text style={{ color: '#fff', fontSize: 11, fontWeight: '700' }}>{done}/{tracks.length}</Text>
          ) : (
            <Ionicons name={all ? 'checkmark' : 'arrow-down'} size={20} color={all ? '#000' : '#fff'} />
          )}
        </Pressable>
      ) : null}
    </View>
  );
}

/** Mini-lecteur de musique au-dessus de la barre d'onglets ; un appui ouvre le lecteur plein écran. */
export function MusicMini({ s }: { s: Settings }) {
  const m = useMusic();
  const insets = useSafeAreaInsets();
  const t = currentTrack(m);
  if (!t) return null;
  return (
    <View pointerEvents="box-none" style={[styles.miniWrap, { bottom: Math.max(insets.bottom - 6, 10) + 74 }]}>
      <Pressable onPress={() => (tap(), router.push('/music/player'))} style={styles.mini} accessibilityRole="button" accessibilityLabel={`En cours : ${t.Name}`}>
        <Artwork s={s} item={t} size={44} radius={8} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={styles.miniTitle}>
            {t.Name}
          </Text>
          <Text numberOfLines={1} style={styles.miniSub}>
            {artistsOf(t)}
          </Text>
        </View>
        <Pressable hitSlop={8} onPress={() => (tap(), toggle())} style={styles.miniPlay} accessibilityLabel={m.playing ? 'Pause' : 'Lecture'}>
          {m.buffering && !m.playing ? <ActivityIndicator color="#000" /> : <Ionicons name={m.playing ? 'pause' : 'play'} size={22} color="#000" />}
        </Pressable>
        <Pressable hitSlop={8} onPress={() => (tap(), next())} accessibilityLabel="Titre suivant" style={{ minHeight: 44, justifyContent: 'center' }}>
          <Ionicons name="play-forward" size={22} color={C.text} />
        </Pressable>
        <View style={[styles.miniBar, { width: `${m.dur ? Math.min(100, (m.pos / m.dur) * 100) : 0}%` }]} />
      </Pressable>
    </View>
  );
}

export function MusicEmpty({ icon, text }: { icon: keyof typeof Ionicons.glyphMap; text: string }) {
  return (
    <View style={{ alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 32 }}>
      <Ionicons name={icon} size={40} color={SECONDARY} />
      <Text style={{ color: SECONDARY, fontSize: 15, textAlign: 'center' }}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  rowHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 10 },
  track: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, minHeight: 58 },
  bigBtn: { flex: 1, flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center', minHeight: 46, borderRadius: 12 },
  bigBtnText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  roundBtn: { width: 46, height: 46, borderRadius: 23, backgroundColor: 'rgba(255,255,255,0.12)', alignItems: 'center', justifyContent: 'center' },
  miniWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', paddingHorizontal: 14 },
  mini: {
    width: '100%',
    maxWidth: 560,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 8,
    paddingRight: 14,
    borderRadius: 18,
    backgroundColor: 'rgba(36,36,40,0.97)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.18)',
    overflow: 'hidden',
  },
  miniTitle: { color: C.text, fontWeight: '700', fontSize: 14 },
  miniSub: { color: C.textDim, fontSize: 12, marginTop: 1 },
  miniPlay: { width: 38, height: 38, borderRadius: 19, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
  miniBar: { position: 'absolute', left: 0, bottom: 0, height: 2, backgroundColor: MUSIC_ACCENT },
});
