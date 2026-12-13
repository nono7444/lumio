// Catégories perso d'une collection : puces à cocher, « + Catégorie » pour en créer une, appui long pour la supprimer.
import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { addCategory, removeCategory, toggleCategory, useBookCategories } from '@/lib/book-categories';

export function CategoryPicker({ id }: { id: string }) {
  const { cats, map } = useBookCategories();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const mine = map[id] ?? [];
  const save = () => {
    const n = name.trim();
    if (n) {
      addCategory(n);
      if (!mine.includes(n)) toggleCategory(id, n);
    }
    setName('');
    setAdding(false);
  };
  return (
    <View style={{ gap: 8 }}>
      <Text style={styles.label}>Catégories</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, alignItems: 'center' }}>
        {cats.map((c) => {
          const on = mine.includes(c);
          return (
            <Pressable
              key={c}
              onPress={() => (tap(), toggleCategory(id, c))}
              onLongPress={() =>
                Alert.alert(c, 'Supprimer cette catégorie ? Les livres restent dans ta bibliothèque.', [
                  { text: 'Annuler', style: 'cancel' },
                  { text: 'Supprimer', style: 'destructive', onPress: () => removeCategory(c) },
                ])
              }
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on }}
              style={[styles.chip, on ? styles.chipOn : null]}>
              {on ? <Ionicons name="checkmark" size={14} color="#000" /> : null}
              <Text style={[styles.chipText, on ? { color: '#000' } : null]}>{c}</Text>
            </Pressable>
          );
        })}
        {adding ? (
          <TextInput
            autoFocus
            value={name}
            onChangeText={setName}
            onSubmitEditing={save}
            onBlur={save}
            placeholder="Nom"
            placeholderTextColor={C.textFaint}
            returnKeyType="done"
            maxLength={30}
            style={[styles.chip, styles.input]}
          />
        ) : (
          <Pressable onPress={() => (tap(), setAdding(true))} style={styles.chip} accessibilityLabel="Nouvelle catégorie">
            <Ionicons name="add" size={16} color={C.text} />
            <Text style={styles.chipText}>Catégorie</Text>
          </Pressable>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { color: C.textDim, fontSize: 13 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, minHeight: 36, borderRadius: 18, backgroundColor: C.surface },
  chipOn: { backgroundColor: C.text },
  chipText: { color: C.text, fontWeight: '700', fontSize: 14 },
  input: { minWidth: 120, color: C.text, fontSize: 14 },
});
