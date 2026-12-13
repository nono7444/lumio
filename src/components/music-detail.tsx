// Lumio Musique : en-tête commun d'un album, d'une playlist ou d'un artiste (grande pochette sur fond flouté).
import { Ionicons } from '@expo/vector-icons';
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
import { musicImage, type MusicItem } from '@/lib/music';
import type { Settings } from '@/lib/settings';

export function DetailShell({ s, item, children }: { s: Settings; item: MusicItem | null; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: MUSIC_BG }}>
      <AmbientBackdrop uri={musicImage(s, item, 600)} fallback={['#3a1426', '#121522']} />
      {children}
      <Pressable onPress={() => (tap(), router.back())} style={[styles.back, { top: insets.top + 6 }]} accessibilityLabel="Retour">
        <Ionicons name="chevron-back" size={24} color={C.text} />
      </Pressable>
    </View>
  );
}

export function DetailHead({ s, item, kicker, sub, round }: { s: Settings; item: MusicItem; kicker: string; sub?: string; round?: boolean }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ alignItems: 'center', paddingTop: insets.top + 56, paddingHorizontal: 24, gap: 6 }}>
      <View style={styles.shadow}>
        <Artwork s={s} item={item} size={230} radius={14} round={round} />
      </View>
      <Text style={[T.caption, styles.kicker]}>{kicker}</Text>
      <Text style={[T.title3, { color: C.text, textAlign: 'center', fontWeight: '700' }]} numberOfLines={2}>
        {item.Name}
      </Text>
      {sub ? (
        <Text style={[T.subhead, { color: SECONDARY, textAlign: 'center' }]} numberOfLines={2}>
          {sub}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  back: { position: 'absolute', left: 12, width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center', justifyContent: 'center' },
  shadow: { shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: 12 }, marginBottom: 10, elevation: 12 },
  kicker: { color: SECONDARY, textTransform: 'uppercase', letterSpacing: 1, fontWeight: '600', marginTop: 4 },
});
