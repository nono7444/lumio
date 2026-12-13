// Lumio Musique → Artiste : photo ronde, Radio / Aléatoire, titres populaires, albums.
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, useWindowDimensions, View } from 'react-native';

import { DetailHead, DetailShell } from '@/components/music-detail';
import { AlbumTile, MusicEmpty, MusicRow, PlayButtons, TrackRow } from '@/components/music-ui';
import { artColors, musicApi, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

export default function Artist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { settings: s } = useSettings();
  const m = useMusic();
  const { width } = useWindowDimensions();
  const [artist, setArtist] = useState<MusicItem | null>(null);
  const [albums, setAlbums] = useState<MusicItem[] | null>(null);
  const [top, setTop] = useState<MusicItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const cols = width > 700 ? 5 : width > 500 ? 4 : 2;
  const size = Math.floor((Math.min(width, 1100) - 32 - (cols - 1) * 14) / cols);

  useEffect(() => {
    Promise.all([musicApi.item(s, id), musicApi.artistAlbums(s, id), musicApi.artistTopTracks(s, id)])
      .then(([a, al, t]) => (setArtist(a), setAlbums(al), setTop(t)))
      .catch((e) => setErr(String(e?.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const from = artist?.Name ?? '';
  const radio = () => musicApi.instantMix(s, id).then((l) => playTracks(s, l, 0, { shuffle: false, from: `Radio · ${from}` }));
  const shuffleAll = async () => {
    const tracks = (await Promise.all((albums ?? []).map((a) => musicApi.albumTracks(s, a.Id)))).flat();
    playTracks(s, tracks, 0, { shuffle: true, from });
  };

  return (
    <DetailShell s={s} item={artist}>
      <ScrollView contentContainerStyle={{ paddingBottom: currentTrack(m) ? 120 : 40 }}>
        {err ? (
          <MusicEmpty icon="alert-circle-outline" text={err} />
        ) : !artist || !albums ? (
          <ActivityIndicator color="#fff" style={{ marginTop: 160 }} />
        ) : (
          <>
            <DetailHead s={s} item={{ ...artist, Type: 'MusicArtist' }} kicker="Artiste" meta={`${albums.length} album${albums.length > 1 ? 's' : ''}`} round />
            <PlayButtons onPlay={radio} onShuffle={shuffleAll} playLabel="Radio" playIcon="radio" accent={artColors(artist)?.accent} />
            {top.length ? (
              <MusicRow title="Titres populaires">
                {top.slice(0, 5).map((t, i) => (
                  <TrackRow key={t.Id} s={s} t={t} showArt onPress={() => playTracks(s, top, i, { shuffle: false, from })} />
                ))}
              </MusicRow>
            ) : null}
            {albums.length ? (
              <MusicRow title="Albums">
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 14, paddingHorizontal: 16 }}>
                  {albums.map((a) => (
                    <AlbumTile key={a.Id} s={s} item={a} size={size} />
                  ))}
                </View>
              </MusicRow>
            ) : null}
          </>
        )}
      </ScrollView>
    </DetailShell>
  );
}
