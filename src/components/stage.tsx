// Thème « Stage » (le même que la Live TV, d'après OwnTV, refait en React Native) : couleurs, fond avec halos,
// outils (pastilles d'action), étiquettes et barre de progression. Utilisé par la Live TV et les Matchs.
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { tap } from '@/components/ui';

export const S = {
  page: '#05080A',
  text: '#F1F5F3',
  muted: '#A7B3AE',
  dim: '#6D7A75',
  item: '#D5DFDB',
  tag: '#C8D3CE',
  accent: '#8BD450',
  onAccent: '#0B2A12',
  focus: '#D4F07A',
  glass: '#121A1E',
  card: 'rgba(255,255,255,0.04)',
  live: '#FF4D4D',
};

/** Fond de page : presque noir, halo vert en haut à gauche et bleu en bas à droite. */
export function StageBackground() {
  return (
    <>
      <LinearGradient colors={['rgba(139,212,80,0.20)', 'rgba(139,212,80,0)']} start={{ x: 0, y: 0 }} end={{ x: 0.7, y: 0.45 }} style={StyleSheet.absoluteFill} pointerEvents="none" />
      <LinearGradient colors={['rgba(96,120,255,0)', 'rgba(96,120,255,0.12)']} start={{ x: 0.3, y: 0.5 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} pointerEvents="none" />
    </>
  );
}

/** Outil (icône + texte) : fond blanc 6 %, accent quand actif, vert plein à l'appui. */
export function StageTool({ label, icon, on, onPress }: { label: string; icon?: keyof typeof Ionicons.glyphMap; on?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={() => (tap(), onPress())} style={({ pressed }) => [styles.tool, on && styles.toolOn, pressed && { backgroundColor: S.accent }]}>
      {({ pressed }) => (
        <>
          {icon ? <Ionicons name={icon} size={16} color={pressed ? S.onAccent : on ? S.accent : S.text} /> : null}
          <Text style={[styles.toolText, { color: pressed ? S.onAccent : on ? S.accent : S.text }]}>{label}</Text>
        </>
      )}
    </Pressable>
  );
}

/** Étiquette (qualité, compétition) : 10/800 sur blanc 8 %. */
export function StageTag({ text, color }: { text: string; color?: string }) {
  return (
    <View style={[styles.tag, color ? { backgroundColor: `${color}33` } : null]}>
      <Text style={[styles.tagText, color ? { color } : null]}>{text}</Text>
    </View>
  );
}

/** Badge EN DIRECT rouge. */
export function StageLive({ text = 'EN DIRECT' }: { text?: string }) {
  return (
    <View style={styles.live}>
      <View style={styles.liveDot} />
      <Text style={styles.liveText}>{text}</Text>
    </View>
  );
}

/** Titre de page « Matchs ‹ Football · 17 matchs ». */
export function StageTitle({ title, crumb, count }: { title: string; crumb?: string; count?: string }) {
  return (
    <View style={styles.titleRow}>
      <Text style={styles.h1}>{title}</Text>
      {crumb ? (
        <>
          <Ionicons name="chevron-back" size={14} color={S.muted} style={{ marginBottom: 4 }} />
          <Text style={styles.crumb} numberOfLines={1}>
            {crumb}
          </Text>
        </>
      ) : null}
      {count ? <Text style={styles.crumbCount}>· {count}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tool: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 34, paddingHorizontal: 12, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.06)' },
  toolOn: { borderWidth: 1, borderColor: 'rgba(139,212,80,0.45)' },
  toolText: { fontSize: 13, fontWeight: '700' },
  tag: { backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  tagText: { color: S.tag, fontSize: 10, fontWeight: '800', letterSpacing: 0.5 },
  live: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4, alignSelf: 'flex-start' },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: S.live },
  liveText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 0.8 },
  titleRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginBottom: 12 },
  h1: { color: S.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.6 },
  crumb: { color: S.accent, fontSize: 14, fontWeight: '700', marginBottom: 3, flexShrink: 1 },
  crumbCount: { color: S.muted, fontSize: 14, fontWeight: '500', marginBottom: 3 },
});
