// Intro Lumio avant un film ou un épisode : la même vidéo que sur Lumio TV (logo « L », 4 s, son cinéma).
// Le film se charge derrière en pause ; vers la fin (2,55 s), il repart dessous et l'intro se fond dedans (0,9 s).
// Jamais plus de 5 s ;
// sautée si « Réduire les animations » est activé.
import { useEventListener } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet } from 'react-native';

const INTRO_MAX_MS = 5_000;
const REVEAL_AT = 2.55; // secondes : les rubans s'éteignent
const FADE_MS = 900;

export function PlayerIntro({ onDone, onReveal }: { onDone: () => void; onReveal?: () => void }) {
  const done = useRef(false);
  const revealed = useRef(false);
  const opacity = useRef(new Animated.Value(1)).current;
  const end = () => {
    if (done.current) return;
    done.current = true;
    onDone();
  };
  // Le film repart dessous, l'intro s'efface en fondu, puis disparaît
  const finish = () => {
    if (revealed.current) return;
    revealed.current = true;
    onReveal?.();
    Animated.timing(opacity, { toValue: 0, duration: FADE_MS, easing: Easing.out(Easing.quad), useNativeDriver: true }).start(end);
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
        if (r) {
          revealed.current = true;
          onReveal?.();
          end();
        }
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
  useEffect(() => {
    player.timeUpdateEventInterval = 0.1;
  }, [player]);
  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    if (currentTime >= REVEAL_AT) finish();
  });
  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'error') finish();
  });
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: '#000', opacity }]}>
      <VideoView player={player} style={StyleSheet.absoluteFill} contentFit="contain" nativeControls={false} allowsPictureInPicture={false} />
    </Animated.View>
  );
}
