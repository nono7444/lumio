// Lumio Musique → Accueil : écouté récemment, ajouté récemment, les plus écoutés, playlists, et « Mix aléatoire ».
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AlbumTile, MUSIC_ACCENT, MUSIC_BG, MusicEmpty, MusicRow, TrackRow } from '@/components/music-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { FocusPressable as Pressable } from '@/components/tv';
import { ScreenTitle, tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { C, TAB_SPACE } from '@/constants/theme';
import { musicApi, musicImage, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

type Home = { recent: MusicItem[]; latest: MusicItem[]; top: MusicItem[]; playlists: MusicItem[]; hasLib: boolean };

export default function MusicHome() {
  const { settings: s } = useSettings();
  const m = useMusic();
  const [home, setHome] = useState<Home | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!s.jellyfin) return;
    setErr(null);
    Promise.all([musicApi.libraries(s), musicApi.recentTracks(s, 12), musicApi.latestAlbums(s), musicApi.mostPlayed(s, 10), musicApi.playlists(s)])
      .then(([libs, recent, latest, top, playlists]) => setHome({ hasLib: libs.length > 0, recent, latest, top, playlists }))
      .catch((e) => setErr(String(e?.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.jellyfin?.token]);
  useEffect(load, [load]);

  const hero = currentTrack(m) ?? home?.recent[0] ?? home?.latest[0];
  const shuffleAll = () => musicApi.shuffleAll(s).then((l) => playTracks(s, l, 0, { shuffle: false, from: 'Mix aléatoire' }));

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: MUSIC_BG }} edges={['top']}>
      <AmbientBackdrop uri={musicImage(s, hero, 600)} fallback={['#3a1426', '#121522']} />
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE + (currentTrack(m) ? 70 : 0) }}
        refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={C.text} />}>
        <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
        <ScreenTitle title="Musique" />
        {!s.jellyfin ? (
          <MusicEmpty icon="person-circle-outline" text="Connecte-toi à Jellyfin (Profil) pour écouter ta musique." />
        ) : err && !home ? (
          <MusicEmpty icon="alert-circle-outline" text={err} />
        ) : !home ? (
          <MusicEmpty icon="hourglass-outline" text="Chargement de ta musique…" />
        ) : !home.hasLib ? (
          <MusicEmpty icon="musical-notes-outline" text="Pas encore de bibliothèque « Musique » dans Jellyfin. Ajoute un dossier de musique dans Jellyfin (type de contenu : Musique)." />
        ) : (
          <>
            <View style={styles.quick}>
              <Pressable onPress={() => (tap(), shuffleAll())} style={[styles.quickBtn, { backgroundColor: MUSIC_ACCENT }]} accessibilityRole="button">
                <Ionicons name="shuffle" size={20} color="#fff" />
                <Text style={styles.quickText}>Mix aléatoire</Text>
              </Pressable>
              <Pressable onPress={() => (tap(), router.push({ pathname: '/mlib', params: { tab: 'favorites' } }))} style={styles.quickBtn} accessibilityRole="button">
                <Ionicons name="heart" size={20} color="#fff" />
                <Text style={styles.quickText}>Favoris</Text>
              </Pressable>
            </View>

            {home.recent.length ? (
              <MusicRow title="Écouté récemment">
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {dedupeAlbums(home.recent).map((t) => (
                    <AlbumTile key={t.Id} s={s} item={t.AlbumId ? { ...t, Id: t.AlbumId, Name: t.Album ?? t.Name, Type: 'MusicAlbum', ImageTags: t.AlbumPrimaryImageTag ? { Primary: t.AlbumPrimaryImageTag } : undefined } : t} size={140} />
                  ))}
                </ScrollView>
              </MusicRow>
            ) : null}

            {home.latest.length ? (
              <MusicRow title="Ajouté récemment" onMore={() => router.push({ pathname: '/mlib', params: { tab: 'albums' } })}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {home.latest.map((a) => (
                    <AlbumTile key={a.Id} s={s} item={a} size={140} />
                  ))}
                </ScrollView>
              </MusicRow>
            ) : null}

            {home.playlists.length ? (
              <MusicRow title="Playlists" onMore={() => router.push({ pathname: '/mlib', params: { tab: 'playlists' } })}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {home.playlists.map((p) => (
                    <AlbumTile key={p.Id} s={s} item={p} size={140} />
                  ))}
                </ScrollView>
              </MusicRow>
            ) : null}

            {home.top.length ? (
              <MusicRow title="Tes plus écoutés">
                {home.top.slice(0, 8).map((t, i) => (
                  <TrackRow key={t.Id} s={s} t={t} showArt onPress={() => playTracks(s, home.top, i, { shuffle: false, from: 'Tes plus écoutés' })} />
                ))}
              </MusicRow>
            ) : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

/** Un album une seule fois dans « Écouté récemment ». */
function dedupeAlbums(l: MusicItem[]) {
  const seen = new Set<string>();
  return l.filter((t) => {
    const k = t.AlbumId ?? t.Id;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const styles = StyleSheet.create({
  quick: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, marginTop: 8 },
  quickBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, paddingHorizontal: 14, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.12)' },
  quickText: { color: '#fff', fontWeight: '700', fontSize: 16 },
});
