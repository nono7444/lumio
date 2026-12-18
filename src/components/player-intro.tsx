// Intro Lumio avant un film ou un épisode : la même vidéo que sur Lumio TV (logo « L », 4 s, son cinéma).
// Le film se charge derrière en pause. La vidéo finit elle-même en fondu au noir (2,55 → 3,3 s) ; dès 2,7 s le film
// repart dessous et l'intro s'efface très doucement par-dessus (0,25 s d'attente de la première image, 1,9 s de fondu
// en courbe douce) : le logo se dissout dans le film au lieu d'une coupe.
// Jamais plus de 5 s ;
// sautée si « Réduire les animations » est activé.
import { useEventListener } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet } from 'react-native';

const INTRO_MAX_MS = 5_000;
const REVEAL_AT = 2.7; // secondes : l'intro commence son fondu au noir
const FIRST_FRAME_MS = 250;
const FADE_MS = 1900;

export function PlayerIntro({ onDone, onReveal, ready = true }: { onDone: () => void; onReveal?: () => void; ready?: boolean }) {
  const done = useRef(false);
  const revealed = useRef(false);
  const fading = useRef(false);
  const [released, setReleased] = useState(false);
  const opacity = useRef(new Animated.Value(1)).current;
  const end = () => {
    if (done.current) return;
    done.current = true;
    onDone();
  };
  // Le film repart dessous ; l'intro (restée au noir) ne s'efface qu'une fois la première image du film affichée,
  // pour ne jamais laisser voir l'affiche floutée entre l'intro et le film
  const finish = () => {
    if (revealed.current) return;
    revealed.current = true;
    onReveal?.();
    setReleased(true);
  };
  const fade = () => {
    if (fading.current) return;
    fading.current = true;
    Animated.timing(opacity, { toValue: 0, duration: FADE_MS, delay: FIRST_FRAME_MS, easing: Easing.inOut(Easing.sin), useNativeDriver: true }).start(end);
  };
  useEffect(() => {
    if (!released) return;
    if (ready) return fade();
    // Film long à démarrer : au plus 6 s de noir, puis le voile de chargement reprend la main
    const t = setTimeout(fade, 6000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [released, ready]);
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
