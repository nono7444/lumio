import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useState } from 'react';
import { ActionSheetIOS, Alert, FlatList, StyleSheet, Text, View , Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { FocusPressable as Pressable } from '@/components/tv';

import { SwarmBadge, tap } from '@/components/ui';
import { setTvFocus, tvInfoFromJf } from '@/lib/tv-focus';
import { C, POSTER_W, R } from '@/constants/theme';
import { jf, jfBackdrop, jfPoster, tmdbArtFor, type JfItem } from '@/lib/jellyfin';
import { castToTv } from '@/lib/cast-tv';
import { toast } from '@/components/toast';
import type { Settings } from '@/lib/settings';
import { useSettings } from '@/lib/settings';

export function openJellyfin(item: JfItem) {
  // Un épisode à reprendre ou à suivre se lance directement
  if (item.Type === 'Episode') {
    playJellyfin(item);
    return;
  }
  // Une seule fiche : film / série connus de TMDB → la fiche complète (Lire, Streaming, DL, À voir…),
  // la fiche du serveur reste accessible depuis son bouton « … »
  const tmdbId = Number(item.ProviderIds?.Tmdb) || 0;
  if (!Platform.isTV && tmdbId && (item.Type === 'Movie' || item.Type === 'Series')) {
    router.push({ pathname: '/media/[type]/[id]', params: { type: item.Type === 'Movie' ? 'movie' : 'tv', id: String(tmdbId) } });
    return;
  }
  router.push({ pathname: '/jellyfin/[id]', params: { id: item.Id } });
}

export function playJellyfin(item: JfItem, fromStart = false) {
  const title =
    item.Type === 'Episode'
      ? `${item.SeriesName ?? ''} · S${item.ParentIndexNumber ?? 0}E${item.IndexNumber ?? 0}`
      : item.Name;
  router.push({
    pathname: '/player',
    params: {
      kind: 'jellyfin',
      itemId: item.Id,
      title,
      subtitle: item.Type === 'Episode' ? item.Name : String(item.ProductionYear ?? ''),
      start: fromStart ? '0' : String((item.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000),
    },
  });
}

/** Appui long sur une affiche : Lire, Recommencer, Sur la TV, Vu / pas vu, Fiche — sans ouvrir la fiche. */
export function jfItemMenu(settings: Settings, item: JfItem) {
  if (Platform.isTV) return;
  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  const playable = item.Type === 'Movie' || item.Type === 'Episode';
  const started = (item.UserData?.PlaybackPositionTicks ?? 0) > 0;
  const played = Boolean(item.UserData?.Played);
  const title = item.Type === 'Episode' ? `${item.SeriesName ?? ''} · S${item.ParentIndexNumber}E${item.IndexNumber}` : item.Name;
  const actions: { label: string; run: () => void; destructive?: boolean }[] = [];
  if (playable) actions.push({ label: started ? 'Reprendre' : 'Lire', run: () => playJellyfin(item) });
  if (playable && started) actions.push({ label: 'Lire depuis le début', run: () => playJellyfin(item, true) });
  if (item.Type === 'Series') {
    actions.push({
      label: 'Lire le prochain épisode',
      run: () =>
        jf.seriesNextUp(settings, item.Id)
          .then((ep) => (ep ? playJellyfin(ep) : toast('Aucun épisode à lire', 'error')))
          .catch((e) => toast(String(e?.message ?? e), 'error')),
    });
  }
  if (settings.chatUrl && (playable || item.Type === 'Series')) actions.push({ label: '📺 Regarder sur la TV', run: () => castToTv(settings, item) });
  if (playable || item.Type === 'Series') {
    actions.push({
      label: played ? 'Marquer comme pas vu' : 'Marquer comme vu',
      run: () =>
        jf.setPlayed(settings, item.Id, !played)
          .then(() => toast(played ? 'Marqué comme pas vu' : 'Marqué comme vu'))
          .catch((e) => toast(String(e?.message ?? e), 'error')),
    });
  }
  if (playable && started && !played) {
    actions.push({
      label: 'Retirer de Continuer à regarder',
      destructive: true,
      run: () =>
        jf.clearResume(settings, item.Id)
          .then(() => (jf.invalidateIndex?.(), toast('Retiré de Continuer à regarder')))
          .catch((e) => toast(String(e?.message ?? e), 'error')),
    });
  }
  if (item.Type === 'Episode' && item.SeriesId) {
    actions.push({ label: 'Voir la série', run: () => router.push({ pathname: '/jellyfin/[id]', params: { id: item.SeriesId! } }) });
  } else if (item.Type === 'Movie' || item.Type === 'Series') {
    actions.push({ label: 'Ouvrir la fiche', run: () => openJellyfin(item) });
  }
  if (!actions.length) return;
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      { title, options: [...actions.map((a) => a.label), 'Annuler'], cancelButtonIndex: actions.length, userInterfaceStyle: 'dark' },
      (i) => actions[i]?.run()
    );
  } else {
    // Android : liste complète en bas de l'écran (choice-sheet)
    const buttons = actions.map((a) => ({ text: a.label, onPress: a.run, style: a.destructive ? ('destructive' as const) : undefined }));
    Alert.alert(title ?? '', undefined, buttons.length > 2 ? [...buttons, { text: 'Annuler', style: 'cancel' as const }] : buttons, { cancelable: true });
  }
}

const progressOf = (i: JfItem) => Math.min(1, Math.max(0, (i.UserData?.PlayedPercentage ?? 0) / 100));

export function JfPosterCard({ item, width = POSTER_W }: { item: JfItem; width?: number }) {
  const { settings } = useSettings();
  const pct = progressOf(item);
  const [failed, setFailed] = useState(false);
  // Affiche de Jellyfin ; si elle ne se charge pas, celle de TMDB (via le serveur Lumio)
  const poster = failed ? tmdbArtFor(settings, item, 'poster') : jfPoster(settings, item);
  return (
    <Pressable
      onPress={() => {
        tap();
        openJellyfin(item);
      }}
      onLongPress={() => jfItemMenu(settings, item)}
      delayLongPress={400}
      tvFocus="card"
      // TV : l'accueil affiche en fond le titre sélectionné
      onFocus={() => setTvFocus(tvInfoFromJf(settings, item))}
      style={({ pressed }) => [{ width, transform: [{ scale: pressed ? 0.96 : 1 }] }]}>
      <View style={[styles.poster, { width, height: Math.round(width * 1.5) }]}>
        {poster ? (
          <Image
            source={poster}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            transition={Platform.isTV ? 0 : 200}
            cachePolicy="memory-disk"
            priority="high"
            recyclingKey={item.Id}
            onError={() => !failed && setFailed(true)}
          />
        ) : (
          <Text style={styles.fallback} numberOfLines={3}>
            {item.Name}
          </Text>
        )}
        {item.UserData?.Played && (
          <View style={styles.played}>
            <Ionicons name="checkmark" size={13} color="#fff" />
          </View>
        )}
        {pct > 0 && pct < 1 ? (
          <View style={styles.barTrack}>
            <View style={[styles.barFill, { width: `${pct * 100}%` }]} />
          </View>
        ) : item.Type === 'Movie' || item.Type === 'Series' ? (
          <>
            <SwarmBadge type={item.Type === 'Movie' ? 'movie' : 'tv'} tmdbId={item.ProviderIds?.Tmdb ? Number(item.ProviderIds.Tmdb) : undefined} />
          </>
        ) : null}
      </View>
      <Text style={styles.title} numberOfLines={1}>
        {item.Type === 'Episode' ? item.SeriesName : item.Name}
      </Text>
      <Text style={styles.sub} numberOfLines={1}>
        {item.Type === 'Episode' ? `S${item.ParentIndexNumber}E${item.IndexNumber} · ${item.Name}` : (item.ProductionYear ?? '')}
      </Text>
    </Pressable>
  );
}

export function JfWideCard({ item }: { item: JfItem }) {
  const { settings } = useSettings();
  const pct = progressOf(item);
  const w = Platform.isTV ? 320 : 250;
  return (
    <Pressable
      onPress={() => {
        tap();
        if (item.Type === 'Movie' || item.Type === 'Episode') playJellyfin(item);
        else openJellyfin(item);
      }}
      onLongPress={() => jfItemMenu(settings, item)}
      delayLongPress={400}
      style={({ pressed }) => [{ width: w, transform: [{ scale: pressed ? 0.97 : 1 }] }]}>
      <View style={[styles.poster, { width: w, height: Math.round(w * 0.5625) }]}>
        <Image source={jfBackdrop(settings, item, 600)} style={StyleSheet.absoluteFill} contentFit="cover" transition={Platform.isTV ? 0 : 200} cachePolicy="memory-disk" recyclingKey={item.Id} />
        <View style={styles.playBadge}>
          <Ionicons name="play" size={16} color="#000" />
        </View>
        {pct > 0 && (
          <View style={styles.barTrack}>
            <View style={[styles.barFill, { width: `${pct * 100}%` }]} />
          </View>
        )}
      </View>
      <Text style={styles.title} numberOfLines={1}>
        {item.Type === 'Episode' ? item.SeriesName : item.Name}
      </Text>
      <Text style={styles.sub} numberOfLines={1}>
        {item.Type === 'Episode' ? `S${item.ParentIndexNumber}E${item.IndexNumber} · ${item.Name}` : (item.ProductionYear ?? '')}
      </Text>
    </Pressable>
  );
}

export function JfRow({
  title,
  items,
  wide,
  onSeeAll,
  accent,
}: {
  title: string;
  items: JfItem[];
  wide?: boolean;
  onSeeAll?: () => void;
  accent?: string;
}) {
  if (!items.length) return null;
  return (
    <View style={{ marginBottom: 28 }}>
      {/* TV : le titre de rangée n'est pas une étape de navigation (on passe direct d'une rangée d'affiches à l'autre) */}
      <Pressable style={styles.rowHead} onPress={onSeeAll} disabled={!onSeeAll || Platform.isTV} focusable={!Platform.isTV && Boolean(onSeeAll)}>
        <Text style={[styles.rowTitle, accent ? { color: accent } : null]} numberOfLines={1}>
          {title}
        </Text>
        {onSeeAll && (
          <View style={styles.rowMore}>
            <Ionicons name="chevron-forward" size={15} color={C.textDim} />
          </View>
        )}
      </Pressable>
      <FlatList
        horizontal
        data={items}
        keyExtractor={(i) => i.Id}
        renderItem={({ item }) => (wide ? <JfWideCard item={item} /> : <JfPosterCard item={item} />)}
        showsHorizontalScrollIndicator={false}
        initialNumToRender={Platform.isTV ? 8 : 6}
        maxToRenderPerBatch={8}
        windowSize={Platform.isTV ? 7 : 5}
        removeClippedSubviews={!Platform.isTV}
        // TV : marge autour des affiches, sinon l'agrandissement au focus est rogné
          contentContainerStyle={Platform.isTV ? { paddingHorizontal: 24, paddingVertical: 12, gap: 14 } : { paddingHorizontal: 16, gap: 12 }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  poster: {
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: C.surfaceHigh,
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.10)',
  },
  fallback: { color: C.textDim, fontSize: 13, fontWeight: '700', textAlign: 'center', padding: 10 },
  title: { color: C.text, fontSize: 14, fontWeight: '500', marginTop: 8 },
  sub: { color: C.textDim, fontSize: 12, marginTop: 3, letterSpacing: 0.3 },
  barTrack: { position: 'absolute', left: 8, right: 8, bottom: 8, height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)' },
  barFill: { height: 4, borderRadius: 2, backgroundColor: C.text },
  played: {
    position: 'absolute',
    top: 7,
    right: 7,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.9)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  count: {
    position: 'absolute',
    top: 7,
    right: 7,
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 6,
    backgroundColor: C.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  countText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  playBadge: {
    position: 'absolute',
    left: 10,
    bottom: 18,
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.9)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingLeft: 2,
  },
  rowHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 12 },
  rowTitle: { color: C.text, fontSize: 19, fontWeight: '700', letterSpacing: -0.2 },
  rowMore: { width: 30, height: 30, borderRadius: 15, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
});
