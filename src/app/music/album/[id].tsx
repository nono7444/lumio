// Lumio Musique → Album : pochette, Lecture / Aléatoire, titres par disque.
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';

import { DetailHead, DetailShell } from '@/components/music-detail';
import { MusicEmpty, PlayButtons, TrackRow } from '@/components/music-ui';
import { SECONDARY } from '@/constants/type';
import { artColors, artistsOf, fmtDur, musicApi, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

export default function Album() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { settings: s } = useSettings();
  const m = useMusic();
  const [album, setAlbum] = useState<MusicItem | null>(null);
  const [tracks, setTracks] = useState<MusicItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [, bump] = useState(0);

  useEffect(() => {
    Promise.all([musicApi.item(s, id), musicApi.albumTracks(s, id)])
      .then(([a, t]) => (setAlbum(a), setTracks(t)))
      .catch((e) => setErr(String(e?.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const from = `Album · ${album?.Name ?? ''}`;
  const total = tracks?.reduce((n, t) => n + (t.RunTimeTicks ?? 0), 0);
  const discs = new Set(tracks?.map((t) => t.ParentIndexNumber ?? 1)).size;

  return (
    <DetailShell s={s} item={album}>
      <ScrollView contentContainerStyle={{ paddingBottom: currentTrack(m) ? 120 : 40 }}>
        {err ? (
          <MusicEmpty icon="alert-circle-outline" text={err} />
        ) : !album || !tracks ? (
          <ActivityIndicator color="#fff" style={{ marginTop: 160 }} />
        ) : (
          <>
            <DetailHead
              s={s}
              item={album}
              kicker="Album"
              sub={artistsOf(album)}
              meta={[album.ProductionYear, `${tracks.length} titres`, total ? fmtDur(total) : null].filter(Boolean).join(' · ')}
            />
            <PlayButtons
              s={s}
              tracks={tracks}
              accent={artColors(album)?.accent}
              onPlay={() => playTracks(s, tracks, 0, { shuffle: false, from })}
              onShuffle={() => playTracks(s, tracks, 0, { shuffle: true, from })}
            />
            <View style={{ marginTop: 14 }}>
              {tracks.map((t, i) => {
                const disc = t.ParentIndexNumber ?? 1;
                const newDisc = discs > 1 && (i === 0 || (tracks[i - 1].ParentIndexNumber ?? 1) !== disc);
                return (
                  <View key={t.Id}>
                    {newDisc ? <Text style={{ color: SECONDARY, fontWeight: '700', paddingHorizontal: 16, marginTop: 12, marginBottom: 4 }}>Disque {disc}</Text> : null}
                    <TrackRow s={s} t={t} onChange={() => bump((n) => n + 1)} onPress={() => playTracks(s, tracks, i, { shuffle: false, from })} />
                  </View>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>
    </DetailShell>
  );
}
