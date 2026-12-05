// Animation de lancement, façon logo Google : quatre points de couleur rebondissent en vague,
// se rassemblent au centre, et le symbole Lumio (Λ) apparaît à leur place. Pas de texte.
// Effets « After Effects » refaits en natif : mise au point (flou → net), reflet de lumière
// qui traverse le symbole, puis sortie en zoom à travers le logo.
import { reduceMotion } from '@/lib/a11y';
import { useEffect, useRef, useState } from 'react';
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';

const BG = '#0B0D12';
const DOT = 16;
const GAP = 14;
const COLORS = ['#3D8BFF', '#7B4DFF', '#5AC8FA', '#FFFFFF'];
const MARK_W = 120;
const MARK_H = Math.round((MARK_W * 442) / 480);
// Démarrage rapide : une seule vague de rebonds ; sur TV, à peine le temps de voir le logo
const MIN_MS = Platform.isTV ? 500 : 1700;
const MARK = require('@/assets/images/splash-mark-fill.png');

export function AnimatedSplash({ ready, onDone }: { ready: boolean; onDone?: () => void }) {
  const [gone, setGone] = useState(false);
  const bounce = useRef(COLORS.map(() => new Animated.Value(0))).current;
  const gather = useRef(new Animated.Value(0)).current; // 0 en ligne → 1 rassemblés au centre
  const mark = useRef(new Animated.Value(0)).current;
  const out = useRef(new Animated.Value(1)).current;
  const focus = useRef(new Animated.Value(0)).current; // 0 flou → 1 net
  const shine = useRef(new Animated.Value(0)).current; // reflet : 0 à gauche → 1 sorti à droite
  const zoom = useRef(new Animated.Value(0)).current; // sortie : 0 → 1 le logo grossit et s'efface

  useEffect(() => {
    // « Réduire les animations » : le symbole apparaît directement, sans rebonds
    if (reduceMotion()) {
      gather.setValue(1);
      mark.setValue(1);
      focus.setValue(1);
      return;
    }
    const hop = (v: Animated.Value) =>
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 150, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.timing(v, { toValue: 0, duration: 150, easing: Easing.in(Easing.quad), useNativeDriver: true }),
      ]);
    Animated.sequence([
      // Deux vagues de rebonds
      Animated.stagger(60, bounce.map(hop)),
      // Les points se rejoignent…
      Animated.timing(gather, { toValue: 1, duration: 180, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
      // … et le symbole prend leur place, en passant du flou au net
      Animated.parallel([
        Animated.spring(mark, { toValue: 1, friction: 7, tension: 60, useNativeDriver: true }),
        Animated.timing(focus, { toValue: 1, duration: 380, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      ]),
      // Reflet de lumière qui traverse le symbole
      Animated.timing(shine, { toValue: 1, duration: 520, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
    ]).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const started = useRef(Date.now());
  useEffect(() => {
    if (!ready) return;
    const wait = Math.max(0, MIN_MS - (Date.now() - started.current));
    const t = setTimeout(() => {
      const calm = reduceMotion();
      Animated.parallel([
        // Sortie : on « traverse » le logo (zoom + fondu), puis le fond s'efface
        Animated.timing(zoom, { toValue: calm ? 0 : 1, duration: 260, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(out, { toValue: 0, duration: 300, delay: calm ? 0 : 60, easing: Easing.in(Easing.quad), useNativeDriver: true }),
      ]).start(() => {
        setGone(true);
        onDone?.();
      });
    }, wait);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  if (gone) return null;
  const span = (COLORS.length - 1) * (DOT + GAP);

  return (
    <Animated.View pointerEvents="none" style={[styles.wrap, { opacity: out }]}>
      <View style={styles.stage}>
        {COLORS.map((c, i) => {
          const x0 = i * (DOT + GAP) - span / 2;
          return (
            <Animated.View
              key={c}
              style={[
                styles.dot,
                {
                  backgroundColor: c,
                  opacity: gather.interpolate({ inputRange: [0, 0.85, 1], outputRange: [1, 1, 0] }),
                  transform: [
                    { translateX: gather.interpolate({ inputRange: [0, 1], outputRange: [x0, 0] }) },
                    { translateY: bounce[i].interpolate({ inputRange: [0, 1], outputRange: [0, -26] }) },
                    { scale: gather.interpolate({ inputRange: [0, 1], outputRange: [1, 0.6] }) },
                  ],
                },
              ]}
            />
          );
        })}
        <Animated.View
          style={[
            styles.mark,
            {
              opacity: mark.interpolate({ inputRange: [0, 0.4, 1], outputRange: [0, 1, 1], extrapolate: 'clamp' }),
              transform: [
                { scale: mark.interpolate({ inputRange: [0, 1], outputRange: [0.55, 1] }) },
                { scale: zoom.interpolate({ inputRange: [0, 1], outputRange: [1, 1.9] }) },
              ],
            },
          ]}>
          {/* Version floue qui s'efface pendant que la version nette apparaît (mise au point) */}
          <Animated.Image
            source={MARK}
            resizeMode="contain"
            blurRadius={14}
            style={[styles.fill, { opacity: focus.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }]}
          />
          <Animated.Image source={MARK} resizeMode="contain" style={[styles.fill, { opacity: focus }]} />
          {/* Reflet : une bande de lumière, découpée à la forme du symbole */}
          <MaskedView style={styles.fill} maskElement={<Animated.Image source={MARK} resizeMode="contain" style={styles.fill} />}>
            <Animated.View
              style={[
                styles.shine,
                { transform: [{ translateX: shine.interpolate({ inputRange: [0, 1], outputRange: [-MARK_W * 1.1, MARK_W * 1.1] }) }, { rotate: '18deg' }] },
              ]}>
              <LinearGradient
                colors={['rgba(255,255,255,0)', 'rgba(255,255,255,0.85)', 'rgba(255,255,255,0)']}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={StyleSheet.absoluteFill}
              />
            </Animated.View>
          </MaskedView>
        </Animated.View>
      </View>
    </Animated.View>
  );
}


const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 200, backgroundColor: BG, alignItems: 'center', justifyContent: 'center' },
  stage: { width: MARK_W, height: MARK_H, alignItems: 'center', justifyContent: 'center' },
  dot: { position: 'absolute', width: DOT, height: DOT, borderRadius: DOT / 2 },
  mark: { position: 'absolute', width: MARK_W, height: MARK_H },
  fill: { position: 'absolute', top: 0, left: 0, width: MARK_W, height: MARK_H },
  shine: { position: 'absolute', top: -MARK_H * 0.3, width: MARK_W * 0.45, height: MARK_H * 1.6, left: MARK_W * 0.275 },
});
