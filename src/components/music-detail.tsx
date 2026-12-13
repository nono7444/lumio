// Lumio Musique : en-tête commun d'un album, d'une playlist ou d'un artiste, façon Finamp : pochette à gauche, infos à
// droite, fond dans la couleur de la pochette (dégradé vers le noir).
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Artwork, MUSIC_BG } from '@/components/music-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';
import { artColors, musicImage, type MusicItem } from '@/lib/music';
import type { Settings } from '@/lib/settings';

export function DetailShell({ s, item, children }: { s: Settings; item: MusicItem | null; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: MUSIC_BG }}>
      {artColors(item) ? (
        <LinearGradient colors={[artColors(item)!.mid, artColors(item)!.deep, MUSIC_BG]} locations={[0, 0.35, 0.75]} style={StyleSheet.absoluteFill} />
      ) : (
        <AmbientBackdrop uri={musicImage(s, item, 600)} fallback={['#3a1426', '#121522']} />
      )}
      {children}
      <Pressable onPress={() => (tap(), router.back())} style={[styles.back, { top: insets.top + 6 }]} accessibilityLabel="Retour">
        <Ionicons name="chevron-back" size={24} color={C.text} />
      </Pressable>
    </View>
  );
}

export function DetailHead({ s, item, kicker, sub, meta, round }: { s: Settings; item: MusicItem; kicker: string; sub?: string; meta?: string; round?: boolean }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 16, paddingTop: insets.top + 60, paddingHorizontal: 16 }}>
      <View style={styles.shadow}>
        <Artwork s={s} item={item} size={150} radius={round ? 75 : 12} round={round} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 3, paddingBottom: 4 }}>
        <Text style={[T.caption, styles.kicker]}>{kicker}</Text>
        <Text style={[T.title3, { color: C.text, fontWeight: '800' }]} numberOfLines={3}>
          {item.Name}
        </Text>
        {sub ? (
          <Text style={[T.subhead, { color: C.text, opacity: 0.85 }]} numberOfLines={2}>
            {sub}
          </Text>
        ) : null}
        {meta ? (
          <Text style={[T.footnote, { color: SECONDARY }]} numberOfLines={1}>
            {meta}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  back: { position: 'absolute', left: 12, width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center', justifyContent: 'center' },
  shadow: { shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 18, shadowOffset: { width: 0, height: 10 }, elevation: 12 },
  kicker: { color: SECONDARY, textTransform: 'uppercase', letterSpacing: 1, fontWeight: '700' },
});
