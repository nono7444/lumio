// Intro Lumio avant un film ou un épisode : la même vidéo que sur Lumio TV (logo « L », 4 s, son cinéma).
// Le film se charge derrière en pause et démarre à la fin de l'intro. Jamais plus de 5 s ;
// sautée si « Réduire les animations » est activé.
import { useEventListener } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, StyleSheet, View } from 'react-native';

const INTRO_MAX_MS = 5_000;

export function PlayerIntro({ onDone }: { onDone: () => void }) {
  const done = useRef(false);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    onDone();
  };
  const player = useVideoPlayer(require('@/assets/videos/lumio_intro.mp4'), (pl) => {
    pl.loop = false;
    pl.volume = 0.8;
  });
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((r) => {
        if (!alive) return;
        if (r) finish();
        else player.play();
      })
      .catch(() => player.play());
    const t = setTimeout(finish, INTRO_MAX_MS);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEventListener(player, 'playToEnd', finish);
  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'error') finish();
  });
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: '#000' }]}>
      <VideoView player={player} style={StyleSheet.absoluteFill} contentFit="contain" nativeControls={false} allowsPictureInPicture={false} />
    </View>
  );
}
