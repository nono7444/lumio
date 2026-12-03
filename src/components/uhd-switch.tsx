// Fiche d'une série (admin) : « 4K H.265 » en plus du 1080p. Lumio Auto cherche la 4K (H.265, pas de Dolby Vision seul)
// pour toutes les saisons, le 1080p déjà là reste. Un appui l'allume ou l'éteint.
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text } from 'react-native';

import { toast } from '@/components/toast';
import { tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { autoApi } from '@/lib/auto';
import { useSettings } from '@/lib/settings';

export function UhdSwitch({ type, tmdbId, title }: { type: 'movie' | 'tv'; tmdbId: number; title: string }) {
  const { settings } = useSettings();
  const [on, setOn] = useState<boolean | null>(null);
  const [have, setHave] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    autoApi
      .uhd(settings, type, tmdbId)
      .then((r) => (setOn(r.on), setHave(r.have)))
      .catch(() => setOn(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tmdbId]);
  if (on == null) return null;
  const press = async () => {
    tap();
    setBusy(true);
    try {
      const r = await autoApi.setUhd(settings, { type, tmdbId, on: !on, title });
      setOn(r.on);
      setHave(r.have);
      toast(r.message || (r.on ? '4K H.265 activée' : '4K H.265 coupée'));
    } catch (e: any) {
      toast(e?.message ?? String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Pressable onPress={press} disabled={busy} style={[styles.btn, on && styles.on]} accessibilityLabel={on ? 'Couper la 4K' : 'Télécharger aussi en 4K'}>
      {busy ? <ActivityIndicator size="small" color={on ? '#000' : C.text} /> : <Ionicons name="diamond-outline" size={16} color={on ? '#000' : C.text} />}
      <Text style={[styles.text, on && { color: '#000' }]}>{on ? `4K activée${have ? ` · ${have} fichier${have > 1 ? 's' : ''}` : ''}` : '4K H.265'}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  btn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, height: 44, paddingHorizontal: 16, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.1)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)' },
  on: { backgroundColor: '#FFD60A', borderColor: '#FFD60A' },
  text: { color: C.text, fontSize: 14, fontWeight: '800' },
});
