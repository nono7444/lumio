// Liseuse iPad : les pages se tournent comme dans un vrai livre (glisser ou appui sur les bords).
// En double page (iPad à l'horizontale), la feuille de droite pivote autour de la reliure et dévoile la planche suivante.
// En page simple, la page part vers la gauche en pivotant sur son bord. Sens manga : tout est mis en miroir.
import { Image } from 'expo-image';
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { Easing, interpolate, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

type Props = {
  width: number;
  height: number;
  /** Planches : une ou deux pages chacune */
  spreads: number[][];
  double: boolean;
  rtl: boolean;
  index: number;
  onIndex: (i: number) => void;
  uri: (page: number) => string | undefined;
  recycle: (page: number) => string;
  onMiddleTap: () => void;
  /** Après la dernière planche : la page de fin (tome suivant) */
  end: React.ReactNode;
  /** Ordre de tourner (boutons de la barre) : +1 / -1, avec un compteur pour relancer */
  command: { dir: 1 | -1; n: number } | null;
};

const DURATION = 420;

export function BookFlip({ width, height, spreads, double, rtl, index, onIndex, uri, recycle, onMiddleTap, end, command }: Props) {
  const half = double ? width / 2 : width;
  // Progression de la feuille : 0 → 1 en avançant, 0 → -1 en reculant
  const prog = useSharedValue(0);
  const [dir, setDir] = useState<0 | 1 | -1>(0);
  const total = spreads.length;

  useEffect(() => {
    prog.value = 0;
    setDir(0);
  }, [index, prog]);

  const commit = useCallback(
    (d: 1 | -1) => {
      const to = Math.max(0, Math.min(total, index + d));
      if (to === index) {
        // Rien avant la 1re planche : la feuille retombe
        prog.value = withTiming(0, { duration: 200 });
        setDir(0);
        return;
      }
      onIndex(to);
    },
    [index, onIndex, total, prog]
  );
  const can = useCallback((d: 1 | -1) => (d === 1 ? index < total : index > 0), [index, total]);
  // Vers la page de fin : pas de feuille à tourner, on y passe directement
  const turn = useCallback(
    (d: 1 | -1) => {
      if (!can(d)) return;
      if ((d === 1 && index >= total - 1) || (d === -1 && index >= total)) return commit(d);
      setDir(d);
      prog.value = withTiming(d, { duration: DURATION, easing: Easing.out(Easing.cubic) }, (ok) => {
        if (ok) runOnJS(commit)(d);
      });
    },
    [can, commit, index, prog, total]
  );

  useEffect(() => {
    if (command) turn(command.dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command]);

  // Glisser : vers la gauche = avancer (vers la droite en sens manga)
  const sign = rtl ? -1 : 1;
  const pan = Gesture.Pan()
    .activeOffsetX([-12, 12])
    .onStart((e) => {
      const d = (-e.translationX * sign > 0 ? 1 : -1) as 1 | -1;
      runOnJS(setDir)(d);
    })
    .onUpdate((e) => {
      const p = (-e.translationX * sign) / half;
      prog.value = Math.max(-1, Math.min(1, p));
    })
    .onEnd((e) => {
      const p = prog.value;
      const v = (-e.velocityX * sign) / half;
      const d = (p > 0 ? 1 : -1) as 1 | -1;
      const go = Math.abs(p) > 0.3 || Math.abs(v) > 1.2;
      prog.value = withTiming(go ? d : 0, { duration: 260, easing: Easing.out(Easing.cubic) }, (ok) => {
        if (ok && go) runOnJS(commit)(d);
      });
    });
  const tapG = Gesture.Tap().onEnd((e) => {
    const x = rtl ? width - e.x : e.x;
    if (x < width * 0.25) runOnJS(turn)(-1);
    else if (x > width * 0.75) runOnJS(turn)(1);
    else runOnJS(onMiddleTap)();
  });
  const gesture = Gesture.Exclusive(pan, tapG);

  // Pages d'une planche : à gauche et à droite (une seule page : couverture à droite, dernière page à gauche)
  const sides = (k: number): { left?: number; right?: number } => {
    const sp = spreads[k];
    if (!sp) return {};
    if (!double) return { right: sp[0] };
    if (sp.length === 2) return { left: sp[0], right: sp[1] };
    return k === 0 ? { right: sp[0] } : { left: sp[0] };
  };
  const cur = sides(index);
  const nxt = sides(index + 1);
  const prv = sides(index - 1);

  const page = (p: number | undefined, x: number, align: 'left' | 'right') =>
    p == null ? null : (
      <View style={[styles.abs, { left: x, width: half, height }]}>
        <Image
          source={{ uri: uri(p) }}
          style={{ width: half, height, transform: rtl ? [{ scaleX: -1 }] : undefined }}
          contentFit="contain"
          contentPosition={double ? (rtl ? (align === 'left' ? 'right' : 'left') : align === 'left' ? 'right' : 'left') : 'center'}
          cachePolicy="memory-disk"
          recyclingKey={recycle(p)}
        />
      </View>
    );

  const rightX = double ? half : 0;
  // Feuille en mouvement : en avançant, la page de droite pivote autour de la reliure (bord gauche de la feuille)
  const sheetFwd = useAnimatedStyle(() => {
    const t = Math.max(0, prog.value);
    const deg = -180 * t;
    return {
      opacity: double ? 1 : interpolate(t, [0, 0.5, 1], [1, 1, 0]),
      transform: [{ perspective: 2400 }, { translateX: -half / 2 }, { rotateY: `${double ? deg : deg / 2}deg` }, { translateX: half / 2 }],
    };
  });
  // En reculant, la page de gauche (ou la précédente en page simple) revient en pivotant
  const sheetBack = useAnimatedStyle(() => {
    const t = Math.max(0, -prog.value);
    if (double) {
      const deg = 180 * t;
      return { transform: [{ perspective: 2400 }, { translateX: half / 2 }, { rotateY: `${deg}deg` }, { translateX: -half / 2 }] };
    }
    // Page simple : la page précédente revient de la gauche, du bord vers l'écran
    return { opacity: interpolate(t, [0, 0.05, 1], [0, 1, 1]), transform: [{ perspective: 2400 }, { translateX: -half / 2 }, { rotateY: `${-90 + 90 * t}deg` }, { translateX: half / 2 }] };
  });
  // Recto / verso de la feuille : on montre la face tournée vers l'écran
  const frontFwd = useAnimatedStyle(() => ({ opacity: prog.value <= 0.5 ? 1 : 0 }));
  const backFwd = useAnimatedStyle(() => ({ opacity: prog.value > 0.5 ? 1 : 0 }));
  const frontBack = useAnimatedStyle(() => ({ opacity: -prog.value <= 0.5 ? 1 : 0 }));
  const backBack = useAnimatedStyle(() => ({ opacity: -prog.value > 0.5 ? 1 : 0 }));
  // Ombre portée sur la page dévoilée
  const shade = useAnimatedStyle(() => ({ opacity: interpolate(Math.abs(prog.value), [0, 0.5, 1], [0.35, 0.2, 0]) }));

  if (index >= total) {
    return (
      <GestureHandlerRootView style={{ width, height }}>
        <GestureDetector gesture={gesture}>
          <View style={{ width, height }}>{end}</View>
        </GestureDetector>
      </GestureHandlerRootView>
    );
  }

  return (
    <GestureHandlerRootView style={{ width, height }}>
      <GestureDetector gesture={gesture}>
        <View style={{ width, height, transform: rtl ? [{ scaleX: -1 }] : undefined }} collapsable={false}>
          {dir === 1 ? (
            <>
              {/* Dessous : page de gauche actuelle, page de droite suivante */}
              {page(cur.left, 0, 'left')}
              {index + 1 < total ? page(nxt.right, rightX, 'right') : null}
              {double && index + 1 < total ? <Animated.View pointerEvents="none" style={[styles.abs, { left: rightX, width: half, height, backgroundColor: '#000' }, shade]} /> : null}
              {/* La feuille : recto = page de droite actuelle, verso = page de gauche suivante */}
              <Animated.View style={[styles.abs, { left: rightX, width: half, height }, sheetFwd]}>
                <Animated.View style={[StyleSheet.absoluteFill, frontFwd]}>{page(cur.right, 0, 'right')}</Animated.View>
                {double ? <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scaleX: -1 }] }, backFwd]}>{page(nxt.left, 0, 'left')}</Animated.View> : null}
              </Animated.View>
            </>
          ) : dir === -1 ? (
            <>
              {/* Dessous : page de gauche précédente, page de droite actuelle */}
              {double ? page(prv.left, 0, 'left') : page(cur.right, 0, 'right')}
              {double ? page(cur.right, rightX, 'right') : null}
              {double ? (
                <Animated.View style={[styles.abs, { left: 0, width: half, height }, sheetBack]}>
                  <Animated.View style={[StyleSheet.absoluteFill, frontBack]}>{page(cur.left, 0, 'left')}</Animated.View>
                  <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scaleX: -1 }] }, backBack]}>{page(prv.right, 0, 'right')}</Animated.View>
                </Animated.View>
              ) : (
                <Animated.View style={[styles.abs, { left: 0, width: half, height, backgroundColor: '#000' }, sheetBack]}>{page(prv.right, 0, 'right')}</Animated.View>
              )}
            </>
          ) : (
            <>
              {page(cur.left, 0, 'left')}
              {page(cur.right, rightX, 'right')}
            </>
          )}
          {double ? <View pointerEvents="none" style={[styles.abs, styles.spine, { left: half - 1, height }]} /> : null}
        </View>
      </GestureDetector>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  abs: { position: 'absolute', top: 0, backgroundColor: '#000' },
  spine: { width: 2, backgroundColor: 'rgba(0,0,0,0.35)' },
});
