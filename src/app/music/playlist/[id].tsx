// Lumio Musique → Playlist : Lecture / Aléatoire, titres avec pochette.
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';

import { DetailHead, DetailShell } from '@/components/music-detail';
import { MusicEmpty, PlayButtons, TrackRow } from '@/components/music-ui';
import { artColors, fmtDur, musicApi, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

export default function Playlist() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { settings: s } = useSettings();
  const m = useMusic();
  const [pl, setPl] = useState<MusicItem | null>(null);
  const [tracks, setTracks] = useState<MusicItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [, bump] = useState(0);

  useEffect(() => {
    Promise.all([musicApi.item(s, id), musicApi.playlistTracks(s, id)])
      .then(([p, t]) => (setPl(p), setTracks(t)))
      .catch((e) => setErr(String(e?.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const from = `Playlist · ${pl?.Name ?? ''}`;
  const total = tracks?.reduce((n, t) => n + (t.RunTimeTicks ?? 0), 0);

  return (
    <DetailShell s={s} item={pl}>
      <ScrollView contentContainerStyle={{ paddingBottom: currentTrack(m) ? 120 : 40 }}>
        {err ? (
          <MusicEmpty icon="alert-circle-outline" text={err} />
        ) : !pl || !tracks ? (
          <ActivityIndicator color="#fff" style={{ marginTop: 160 }} />
        ) : (
          <>
            <DetailHead s={s} item={pl} kicker="Playlist" meta={`${tracks.length} titres${total ? ` · ${fmtDur(total)}` : ''}`} />
            <PlayButtons
              s={s}
              tracks={tracks}
              accent={artColors(pl)?.accent}
              onPlay={() => playTracks(s, tracks, 0, { shuffle: false, from })}
              onShuffle={() => playTracks(s, tracks, 0, { shuffle: true, from })}
            />
            <View style={{ marginTop: 14 }}>
              {tracks.map((t, i) => (
                <TrackRow key={`${t.Id}-${i}`} s={s} t={t} showArt onChange={() => bump((n) => n + 1)} onPress={() => playTracks(s, tracks, i, { shuffle: false, from })} />
              ))}
            </View>
          </>
        )}
      </ScrollView>
    </DetailShell>
  );
}
