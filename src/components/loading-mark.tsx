// Chargement façon Lumio : le symbole Λ se remplit de bas en haut (dégradé bleu-violet), avec un halo qui respire.
// Pas de texte : la progression est donnée par le remplissage (rapide au début, puis de plus en plus lent).
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef } from 'react';
import { Animated, Easing, Image, StyleSheet, View } from 'react-native';

const W = 110;
const H = Math.round((W * 442) / 480);
const MARK = require('@/assets/images/splash-mark-fill.png');

export function LoadingMark({
  done = false,
  label,
  from = 0,
  levelRef,
}: {
  done?: boolean;
  label?: string;
  /** Niveau de départ (0 → 1) : le lecteur reprend là où l'écran précédent s'est arrêté */
  from?: number;
  /** Niveau actuel, lu par l'écran pour le passer au suivant */
  levelRef?: { current: number };
}) {
  const fill = useRef(new Animated.Value(from)).current;
  const glow = useRef(new Animated.Value(0)).current;
  const shine = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const id = fill.addListener(({ value }) => {
      if (levelRef) levelRef.current = value;
    });
    // Un tiers tout de suite, puis on approche lentement de la fin sans jamais l'atteindre tant que rien n'est prêt
    const top = Math.max(0.92, from + 0.06);
    Animated.sequence([
      ...(from < 0.35 ? [Animated.timing(fill, { toValue: 0.35, duration: 900, easing: Easing.out(Easing.cubic), useNativeDriver: false })] : []),
      Animated.timing(fill, { toValue: Math.min(top, 0.97), duration: from > 0.35 ? 8000 : 20000, easing: Easing.out(Easing.quad), useNativeDriver: false }),
    ]).start();
    Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(glow, { toValue: 0, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ])
    ).start();
    Animated.loop(Animated.timing(shine, { toValue: 1, duration: 1600, easing: Easing.linear, useNativeDriver: true })).start();
    return () => fill.removeListener(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (done) Animated.timing(fill, { toValue: 1, duration: 250, easing: Easing.out(Easing.quad), useNativeDriver: false }).start();
  }, [done, fill]);

  const level = fill.interpolate({ inputRange: [0, 1], outputRange: [0, H] });

  return (
    <View style={styles.wrap} accessibilityRole="progressbar" accessibilityLabel={label ?? 'Chargement'}>
      {/* Halo qui respire derrière le symbole */}
      <Animated.Image
        source={require('@/assets/images/logo-glow.png')}
        resizeMode="contain"
        style={[
          styles.glow,
          {
            opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [0.25, 0.6] }),
            transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1.06] }) }],
          },
        ]}
      />
      <MaskedView style={{ width: W, height: H }} maskElement={<Image source={MARK} style={{ width: W, height: H }} resizeMode="contain" />}>
        {/* Symbole vide */}
        <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(255,255,255,0.14)' }]} />
        {/* Remplissage qui monte */}
        <Animated.View style={[styles.fill, { height: level }]}>
          <LinearGradient colors={['#5AC8FA', '#3D8BFF', '#7B4DFF']} start={{ x: 0.5, y: 0 }} end={{ x: 0.5, y: 1 }} style={{ width: W, height: H, position: 'absolute', bottom: 0 }} />
          {/* Reflet qui traverse le niveau de remplissage */}
          <Animated.View
            style={[
              styles.shine,
              { transform: [{ translateX: shine.interpolate({ inputRange: [0, 1], outputRange: [-W, W] }) }, { rotate: '20deg' }] },
            ]}
          >
            <LinearGradient colors={['transparent', 'rgba(255,255,255,0.45)', 'transparent']} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }} style={StyleSheet.absoluteFill} />
          </Animated.View>
        </Animated.View>
      </MaskedView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: W * 2.2, height: W * 2.2, alignItems: 'center', justifyContent: 'center' },
  glow: { position: 'absolute', width: W * 2.2, height: W * 2.2 },
  fill: { position: 'absolute', left: 0, right: 0, bottom: 0, overflow: 'hidden' },
  shine: { position: 'absolute', top: -H, bottom: -H, width: W * 0.35 },
});
