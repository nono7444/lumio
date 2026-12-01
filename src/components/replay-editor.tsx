// Accueil « Divertissement & replay » : choisir ses émissions (Star Academy seule, par exemple).
// Liste vide = choix automatique (télé-réalité et talk-shows français du moment).
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { useSettings } from '@/lib/settings';
import { tmdbCall, tmdbImg } from '@/lib/tmdb';

type Show = { id: number; name: string; poster: string | null };

export function ReplayEditor({ visible, onClose, suggestions }: { visible: boolean; onClose: () => void; suggestions: Show[] }) {
  const { settings, update } = useSettings();
  const picked = settings.replayShows ?? [];
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Show[] | null>(null);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return setFound(null);
    const t = setTimeout(() => {
      tmdbCall<{ results: any[] }>(settings, '/search/tv', { query: q, include_adult: 'false' })
        .then((r) => setFound((r.results ?? []).slice(0, 12).map((x) => ({ id: x.id, name: x.name, poster: x.poster_path ?? null }))))
        .catch(() => setFound([]));
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const has = (id: number) => picked.some((p) => p.id === id);
  const toggle = (s: Show) => {
    tap();
    update({ replayShows: has(s.id) ? picked.filter((p) => p.id !== s.id) : [...picked, s] });
  };

  const line = (s: Show) => (
    <Pressable key={s.id} onPress={() => toggle(s)} style={styles.line}>
      <View style={styles.poster}>{s.poster ? <Image source={{ uri: tmdbImg(s.poster, 'w185') }} style={StyleSheet.absoluteFill} contentFit="cover" /> : null}</View>
      <Text style={styles.name} numberOfLines={1}>
        {s.name}
      </Text>
      <Ionicons name={has(s.id) ? 'checkmark-circle' : 'add-circle-outline'} size={24} color={has(s.id) ? '#30d158' : C.textDim} />
    </Pressable>
  );

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={styles.wrap}>
        <View style={styles.head}>
          <Text style={styles.title}>Divertissement & replay</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.ok}>OK</Text>
          </Pressable>
        </View>
        <Text style={styles.hint}>{picked.length ? 'Seules tes émissions s’affichent sur l’accueil.' : 'Aucune émission choisie : l’accueil montre la sélection automatique.'}</Text>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Ajouter une émission (Star Academy…)"
          placeholderTextColor={C.textDim}
          style={styles.input}
          autoCorrect={false}
          returnKeyType="search"
        />
        <ScrollView contentContainerStyle={{ gap: 6, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
          {query.trim().length >= 2 ? (
            found ? (
              found.length ? found.map(line) : <Text style={styles.hint}>Rien trouvé.</Text>
            ) : (
              <ActivityIndicator color={C.text} style={{ marginVertical: 16 }} />
            )
          ) : (
            <>
              {picked.length ? <Text style={styles.section}>Mes émissions</Text> : null}
              {picked.map(line)}
              {picked.length ? (
                <Pressable onPress={() => (tap(), update({ replayShows: [] }))} style={styles.reset}>
                  <Text style={{ color: '#ff453a', fontWeight: '700' }}>Revenir à la sélection automatique</Text>
                </Pressable>
              ) : null}
              <Text style={styles.section}>Suggestions</Text>
              {suggestions.filter((s) => !has(s.id)).slice(0, 20).map(line)}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: C.bg, padding: 16, gap: 10 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 6 },
  title: { color: C.text, fontSize: 20, fontWeight: '800' },
  ok: { color: C.text, fontSize: 16, fontWeight: '700' },
  hint: { color: C.textDim, fontSize: 13 },
  section: { color: C.text, fontSize: 15, fontWeight: '700', marginTop: 10 },
  input: { backgroundColor: 'rgba(255,255,255,0.08)', color: C.text, borderRadius: R.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
  poster: { width: 40, height: 60, borderRadius: 6, overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.06)' },
  name: { flex: 1, color: C.text, fontSize: 15, fontWeight: '600' },
  reset: { paddingVertical: 10 },
});
