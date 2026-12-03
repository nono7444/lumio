// Réglages → « Sources du streaming » : une ligne par site, pastille verte = allumée, rouge = éteinte (toucher pour changer).
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { useSettings } from '@/lib/settings';
import { watchNowApi } from '@/lib/watch-now';

type Src = { id: string; name: string; on: boolean };
const GREEN = '#30D158';
const RED = '#FF453A';

export function StreamSources({ only }: { only?: string[] } = {}) {
  const { settings } = useSettings();
  const [list, setList] = useState<Src[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    watchNowApi
      .sources(settings)
      .then((r) => setList(only ? r.sources.filter((x) => only.includes(x.id)) : r.sources))
      .catch((e) => setErr(e?.message ?? String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggle = async (x: Src) => {
    tap();
    setBusy(x.id);
    try {
      const r = await watchNowApi.sources(settings, { id: x.id, on: !x.on });
      setList(only ? r.sources.filter((y) => only.includes(y.id)) : r.sources);
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setBusy(null);
    }
  };
  if (err) return <Text style={styles.err}>{err}</Text>;
  if (!list) return <ActivityIndicator color={C.text} />;
  return (
    <View style={{ gap: 8 }}>
      {list.map((x) => (
        <Pressable key={x.id} onPress={() => toggle(x)} style={({ pressed }) => [styles.row, pressed && { opacity: 0.7 }]}>
          <View style={[styles.dot, { backgroundColor: x.on ? GREEN : RED }]} />
          <Text style={styles.name}>{x.name}</Text>
          {busy === x.id ? (
            <ActivityIndicator color={C.text} />
          ) : (
            <View style={[styles.pill, { backgroundColor: x.on ? GREEN : RED }]}>
              <Text style={styles.pillText}>{x.on ? 'ON' : 'OFF'}</Text>
            </View>
          )}
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, height: 50, borderRadius: R.md, backgroundColor: C.surfaceHigh },
  dot: { width: 10, height: 10, borderRadius: 5 },
  name: { flex: 1, color: C.text, fontSize: 15, fontWeight: '700' },
  pill: { minWidth: 52, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  pillText: { color: '#fff', fontSize: 12, fontWeight: '900', letterSpacing: 0.5 },
  err: { color: C.textDim, fontSize: 13 },
});
