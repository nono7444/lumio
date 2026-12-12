// Lumio → univers Twitch : rangée de catégories en pilules (« Tout », « Discussions », « Grand Theft Auto VI »…).
import { ScrollView, StyleSheet, Text } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import type { TwitchGame } from '@/lib/twitch';

export function CategoryChips({ games, value, onChange }: { games: TwitchGame[] | null; value: string | null; onChange: (g: string | null) => void }) {
  const list = [{ name: null as string | null, label: 'Tout' }, ...(games ?? []).slice(0, 15).map((g) => ({ name: g.name as string | null, label: g.label }))];
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row} style={{ flexGrow: 0 }}>
      {list.map((g) => {
        const on = g.name === value;
        return (
          <Pressable key={g.name ?? 'all'} onPress={() => (tap(), onChange(g.name))} style={[s.chip, on && s.on]} accessibilityState={{ selected: on }}>
            <Text style={[s.text, on && { color: '#000' }]}>{g.label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  row: { paddingHorizontal: 16, gap: 10, paddingVertical: 16 },
  chip: { height: 46, paddingHorizontal: 20, borderRadius: 23, backgroundColor: 'rgba(255,255,255,0.12)', justifyContent: 'center' },
  on: { backgroundColor: '#fff' },
  text: { color: '#fff', fontSize: 17, fontWeight: '700' },
});
