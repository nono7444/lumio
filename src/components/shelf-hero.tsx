// Lumio Livres / Livres audio : « À reprendre » façon lecteur de livres audio natif iOS —
// grande couverture sur un fond flouté tiré de la couverture, progression et bouton Reprendre.
// Code écrit pour Lumio (aucun code repris d'une autre appli).
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { type ReactNode } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';

type Props = {
  /** Image de fond (la couverture) : floutée et assombrie */
  backdrop?: string | null;
  cover: ReactNode;
  kicker: string;
  title: string;
  sub?: string | null;
  progress: number;
  meta: string;
  action: string;
  playing?: boolean;
  onAction: () => void;
  onOpen: () => void;
};

export function ShelfHero({ backdrop, cover, kicker, title, sub, progress, meta, action, playing, onAction, onOpen }: Props) {
  const pct = Math.round(Math.min(1, Math.max(0, progress)) * 100);
  return (
    <Pressable onPress={onOpen} style={styles.card} accessibilityLabel={`${kicker} : ${title}`}>
      {backdrop ? <Image source={{ uri: backdrop }} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={40} cachePolicy="memory-disk" /> : null}
      {backdrop ? <LinearGradient colors={['rgba(0,0,0,0.25)', 'rgba(0,0,0,0.7)']} style={StyleSheet.absoluteFill} /> : null}
      <View style={styles.row}>
        <View style={styles.shadow}>{cover}</View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={styles.kicker}>{kicker}</Text>
          <Text numberOfLines={3} style={styles.title}>
            {title}
          </Text>
          {sub ? (
            <Text numberOfLines={1} style={styles.sub}>
              {sub}
            </Text>
          ) : null}
          <View style={{ flex: 1 }} />
          <View style={styles.bar}>
            <View style={[styles.fill, { width: `${pct}%` }]} />
          </View>
          <Text style={styles.meta}>{meta}</Text>
          <Pressable onPress={() => (tap(), onAction())} style={styles.btn} accessibilityLabel={`${action} ${title}`}>
            <Ionicons name={playing ? 'pause' : 'play'} size={16} color="#000" />
            <Text style={styles.btnText}>{action}</Text>
          </Pressable>
        </View>
      </View>
    </Pressable>
  );
}

/** Fond de page : la couverture du livre en cours, très floutée, colore tout l'écran (plus de noir uni).
 *  Sans livre en cours : dégradé coloré doux. */
export function AmbientBackdrop({ uri, fallback = ['#2a1f3d', '#13202b'] }: { uri?: string | null; fallback?: [string, string] }) {
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <LinearGradient colors={fallback} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
      {uri ? <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={60} cachePolicy="memory-disk" transition={400} /> : null}
      <LinearGradient colors={['rgba(10,10,14,0.15)', 'rgba(10,10,14,0.45)', 'rgba(10,10,14,0.7)']} locations={[0, 0.45, 1]} style={StyleSheet.absoluteFill} />
    </View>
  );
}

/** Une étagère horizontale avec titre (et « Tout voir » éventuel). */
export function Shelf({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ marginBottom: 22 }}>
      <Text style={styles.h}>{title}</Text>
      {children}
    </View>
  );
}

/** Barre fine posée en bas d'une couverture. */
export function CoverProgress({ value }: { value: number }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  if (pct <= 0 || pct >= 100) return null;
  return (
    <View style={styles.coverBar}>
      <View style={[styles.fill, { width: `${pct}%` }]} />
    </View>
  );
}

/** Pastille « Lu » en coin de couverture. */
export function DoneMark() {
  return (
    <View style={styles.done}>
      <Ionicons name="checkmark" size={12} color="#000" />
    </View>
  );
}

export type SortKey = 'recent' | 'title' | 'author';
const SORT_LABEL: Record<SortKey, string> = { recent: 'Récents', title: 'Titre', author: 'Auteur' };

/** Bouton de tri unique : ouvre le choix au lieu de trois puces. */
export function SortButton({ value, onChange }: { value: SortKey; onChange: (s: SortKey) => void }) {
  return (
    <Pressable
      onPress={() => {
        tap();
        Alert.alert('Trier par', undefined, [
          ...(Object.keys(SORT_LABEL) as SortKey[]).map((k) => ({ text: `${k === value ? '✓ ' : ''}${SORT_LABEL[k]}`, onPress: () => onChange(k) })),
          { text: 'Annuler', style: 'cancel' as const },
        ]);
      }}
      style={styles.sort}
      accessibilityLabel={`Trier : ${SORT_LABEL[value]}`}>
      <Ionicons name="swap-vertical" size={15} color={C.text} />
      <Text style={styles.sortText}>{SORT_LABEL[value]}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 16, marginBottom: 22, borderRadius: 16, overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.1)' },
  row: { flexDirection: 'row', gap: 16, padding: 16 },
  shadow: { shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 8 },
  kicker: { ...T.footnote, color: SECONDARY, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.6 },
  title: { ...T.title3, color: '#fff' },
  sub: { ...T.subhead, color: SECONDARY },
  meta: { ...T.footnote, color: SECONDARY, marginTop: 2 },
  bar: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.2)', overflow: 'hidden', marginTop: 8 },
  fill: { height: '100%', backgroundColor: '#fff', borderRadius: 2 },
  btn: { flexDirection: 'row', alignSelf: 'flex-start', alignItems: 'center', gap: 6, marginTop: 10, paddingHorizontal: 18, height: 40, borderRadius: 20, backgroundColor: '#fff' },
  btnText: { ...T.headline, fontSize: 15, color: '#000' },
  h: { ...T.title2, color: C.text, paddingHorizontal: 16, marginBottom: 10 },
  coverBar: { position: 'absolute', left: 6, right: 6, bottom: 6, height: 3, borderRadius: 2, backgroundColor: 'rgba(0,0,0,0.45)', overflow: 'hidden' },
  done: { position: 'absolute', right: 6, top: 6, width: 20, height: 20, borderRadius: 10, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  sort: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, height: 34, borderRadius: 17, backgroundColor: 'rgba(255,255,255,0.12)' },
  sortText: { ...T.subhead, fontSize: 14, color: C.text, fontWeight: '600' },
});
