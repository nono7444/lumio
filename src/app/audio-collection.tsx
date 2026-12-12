// Livres audio → une collection (« Le Seigneur des Anneaux ») : les tomes dans l'ordre, sur le fond de la couverture,
// avec un bouton pour reprendre (ou commencer) le bon tome.
import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { bookProgress, Cover, useAudioLibrary } from '@/components/audio-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { SECONDARY, T } from '@/constants/type';
import { playBook, useAudio } from '@/lib/audio-player';
import { audioUrl } from '@/lib/audiobooks';
import { useSettings } from '@/lib/settings';

export default function AudioCollection() {
  const { name } = useLocalSearchParams<{ name: string }>();
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const { lib } = useAudioLibrary();
  const a = useAudio();
  const books = useMemo(
    () => (lib?.books ?? []).filter((b) => b.series?.name === name).sort((x, y) => (x.series?.index ?? 0) - (y.series?.index ?? 0)),
    [lib, name]
  );
  // Tome à reprendre : celui en cours, sinon le premier pas terminé
  const next = books.find((b) => b.progress && !b.progress.done) ?? books.find((b) => !b.progress?.done) ?? books[0];
  const fin = books.filter((b) => b.progress?.done).length;
  const author = books.find((b) => b.author)?.author;

  return (
    <View style={{ flex: 1, backgroundColor: '#14141a' }}>
      <AmbientBackdrop uri={books[0] ? audioUrl(settings, books[0].cover) : null} fallback={['#3a2418', '#14202a']} />
      <ScrollView contentContainerStyle={{ paddingTop: insets.top + 8, paddingBottom: insets.bottom + 120, paddingHorizontal: 16 }}>
        <Pressable onPress={() => router.back()} hitSlop={10} style={styles.back} accessibilityLabel="Retour">
          <Ionicons name="chevron-back" size={22} color="#fff" />
        </Pressable>
        <Text style={styles.title}>{name}</Text>
        <Text style={styles.sub}>{[author, `${books.length} livres`, fin ? `${fin} écoutés` : null].filter(Boolean).join(' · ')}</Text>
        {next ? (
          <Pressable onPress={() => (tap(), playBook(settings, next))} style={styles.play} accessibilityLabel={`Écouter ${next.title}`}>
            <Ionicons name={a.book?.id === next.id && a.playing ? 'pause' : 'play'} size={18} color="#000" />
            <Text style={styles.playText}>
              {next.progress && !next.progress.done ? 'Reprendre' : 'Écouter'} le tome {next.series?.index ?? 1}
            </Text>
          </Pressable>
        ) : null}
        <View style={{ gap: 14, marginTop: 22 }}>
          {books.map((b) => {
            const pr = bookProgress(b);
            return (
              <Pressable key={b.id} onPress={() => (tap(), router.push({ pathname: '/audiobook/[id]', params: { id: b.id } }))} style={styles.row} accessibilityLabel={`Tome ${b.series?.index} : ${b.title}`}>
                <Cover book={b} size={76} radius={8} />
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={styles.kicker}>TOME {b.series?.index}</Text>
                  <Text numberOfLines={2} style={styles.rowTitle}>
                    {b.title}
                  </Text>
                  <Text style={styles.rowSub}>
                    {b.progress?.done ? 'Écouté' : pr > 0 ? `${Math.round(pr * 100)} % écouté` : b.files.length > 1 ? `${b.files.length} parties` : 'Pas commencé'}
                  </Text>
                  {pr > 0 && !b.progress?.done ? (
                    <View style={styles.bar}>
                      <View style={[styles.fill, { width: `${Math.round(pr * 100)}%` }]} />
                    </View>
                  ) : null}
                </View>
                <Pressable onPress={() => (tap(), playBook(settings, b))} hitSlop={8} style={styles.rowPlay} accessibilityLabel={`Écouter ${b.title}`}>
                  <Ionicons name={a.book?.id === b.id && a.playing ? 'pause' : 'play'} size={16} color="#fff" />
                </Pressable>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  back: { width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.12)', alignItems: 'center', justifyContent: 'center', marginBottom: 18 },
  title: { ...T.largeTitle, color: '#fff' },
  sub: { ...T.subhead, color: SECONDARY, marginTop: 4 },
  play: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 50, borderRadius: 25, backgroundColor: '#fff', marginTop: 20 },
  playText: { ...T.headline, color: '#000' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 10, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.08)' },
  kicker: { ...T.caption, color: SECONDARY, fontWeight: '600', letterSpacing: 0.6 },
  rowTitle: { ...T.headline, color: '#fff' },
  rowSub: { ...T.footnote, color: SECONDARY },
  bar: { height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.2)', overflow: 'hidden', marginTop: 4 },
  fill: { height: '100%', backgroundColor: '#fff' },
  rowPlay: { width: 36, height: 36, borderRadius: 18, backgroundColor: 'rgba(255,255,255,0.14)', alignItems: 'center', justifyContent: 'center' },
});
