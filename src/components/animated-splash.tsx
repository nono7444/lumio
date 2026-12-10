// Animation de lancement façon « intro de plateforme » : le symbole Lumio (Λ) s'allume au centre,
// puis fonce vers l'écran pendant qu'un éventail de rubans de lumière (bleus, violets, cyan)
// s'ouvre derrière lui, avant de laisser place à l'appli. « Réduire les animations » : simple fondu.
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Dimensions, Easing, Platform, StyleSheet, View } from 'react-native';

const BG = '#000000';
const MARK_W = 120;
const MARK_H = Math.round((MARK_W * 442) / 480);
// Le logo reste visible au moins ce temps avant de partir (TV : très court)
const MIN_MS = Platform.isTV ? 600 : 1150;
const RIBBONS = ['#1E5BFF', '#3D8BFF', '#7B4DFF', '#5AC8FA', '#2A6CFF', '#9A6BFF', '#3D8BFF', '#5AC8FA', '#1E5BFF', '#7B4DFF', '#4FA3FF', '#2A6CFF'];

export function AnimatedSplash({ ready, onDone }: { ready: boolean; onDone?: () => void }) {
  const [gone, setGone] = useState(false);
  const enter = useRef(new Animated.Value(0)).current; // 0 → 1 : le symbole s'allume
  const zoom = useRef(new Animated.Value(0)).current; // 0 → 1 : plongée dans le logo + rubans
  const out = useRef(new Animated.Value(1)).current;
  const reduce = useRef(false);
  const started = useRef(Date.now());
  const { width: W } = Dimensions.get('window');

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then((r) => (reduce.current = r)).catch(() => {});
    Animated.timing(enter, { toValue: 1, duration: 520, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!ready) return;
    const wait = Math.max(0, MIN_MS - (Date.now() - started.current));
    const t = setTimeout(() => {
      const finish = () => {
        setGone(true);
        onDone?.();
      };
      if (reduce.current) {
        Animated.timing(out, { toValue: 0, duration: 250, useNativeDriver: true }).start(finish);
        return;
      }
      Animated.parallel([
        Animated.timing(zoom, { toValue: 1, duration: 720, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(out, { toValue: 0, duration: 260, delay: 560, easing: Easing.in(Easing.quad), useNativeDriver: true }),
      ]).start(finish);
    }, wait);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  if (gone) return null;

  const n = RIBBONS.length;
  const ribbonW = (W * 1.3) / n;

  return (
    <Animated.View pointerEvents="none" style={[styles.wrap, { opacity: out }]}>
      {/* Rubans de lumière : serrés derrière le logo, ils s'ouvrent en éventail pendant la plongée */}
      {RIBBONS.map((c, i) => {
        const x = (i - (n - 1) / 2) * ribbonW;
        return (
          <Animated.View
            key={i}
            style={[
              styles.ribbon,
              {
                width: ribbonW * 0.82,
                backgroundColor: c,
                opacity: zoom.interpolate({ inputRange: [0, 0.25, 0.75, 1], outputRange: [0, 0.9, 0.7, 0] }),
                transform: [
                  { translateX: zoom.interpolate({ inputRange: [0, 1], outputRange: [x * 0.05, x * 1.6] }) },
                  { scaleX: zoom.interpolate({ inputRange: [0, 1], outputRange: [0.15, 1.4] }) },
                  { scaleY: zoom.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.2, 1, 1.2] }) },
                ],
              },
            ]}
          />
        );
      })}
      <View style={styles.stage}>
        {/* Halo doux derrière le symbole */}
        <Animated.Image
          source={require('@/assets/images/splash-mark-fill.png')}
          resizeMode="contain"
          blurRadius={18}
          style={[
            styles.mark,
            {
              opacity: Animated.multiply(enter, zoom.interpolate({ inputRange: [0, 1], outputRange: [0.55, 0] })),
              transform: [{ scale: 1.25 }],
            },
          ]}
        />
        <Animated.Image
          source={require('@/assets/images/splash-mark-fill.png')}
          resizeMode="contain"
          style={[
            styles.mark,
            {
              opacity: Animated.multiply(enter, zoom.interpolate({ inputRange: [0, 0.7, 1], outputRange: [1, 0.9, 0] })),
              transform: [
                { scale: enter.interpolate({ inputRange: [0, 1], outputRange: [0.82, 1] }) },
                { scale: zoom.interpolate({ inputRange: [0, 1], outputRange: [1, 11] }) },
              ],
            },
          ]}
        />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 200, backgroundColor: BG, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  ribbon: { position: 'absolute', top: 0, bottom: 0, borderRadius: 6 },
  stage: { width: MARK_W, height: MARK_H, alignItems: 'center', justifyContent: 'center' },
  mark: { position: 'absolute', width: MARK_W, height: MARK_H },
});
