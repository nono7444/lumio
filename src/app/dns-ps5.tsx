// Admin : DNS de la PS5 — allumé ou éteint, journal de ce qu'il bloque, liste tenue à jour toute seule.
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LoadingMark } from '@/components/loading-mark';
import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button, SegChip } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { dnsApi, type DnsState } from '@/lib/dns-ps5';
import { useSettings } from '@/lib/settings';

const STATUS: Record<DnsState['status'], { title: string; text: string; icon: keyof typeof Ionicons.glyphMap; color: string }> = {
  on: { title: 'Allumé', text: 'Les mises à jour de la console sont bloquées, le reste d’Internet passe.', icon: 'checkmark-circle', color: C.success },
  off: { title: 'Éteint', text: 'La PS5 n’a plus Internet par ce DNS. Vérifie que le serveur est allumé.', icon: 'close-circle', color: C.danger },
  problem: { title: 'Ne bloque plus', text: 'Les mises à jour de la console peuvent passer : laisse la PS5 éteinte.', icon: 'warning', color: C.danger },
  offline: { title: 'Sans Internet', text: 'Le blocage marche, mais les autres sites ne répondent pas.', icon: 'cloud-offline', color: C.warning },
  absent: { title: 'Pas installé', text: 'Le DNS n’a pas encore donné de ses nouvelles à Lumio.', icon: 'help-circle', color: C.textDim },
};

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "à l'instant";
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `il y a ${h} h`;
  return `le ${new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`;
};
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function DnsPs5() {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const [d, setD] = useState<DnsState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<'blocked' | 'allowed'>('blocked');
  const [busy, setBusy] = useState<'check' | 'revert' | null>(null);
  const [pulling, setPulling] = useState(false);
  const [showList, setShowList] = useState(false);

  const load = useCallback(
    () =>
      dnsApi
        .get(settings)
        .then((r) => {
          setD(r);
          setErr(null);
        })
        .catch((e) => setErr(e instanceof Error ? e.message : 'Serveur injoignable')),
    [settings],
  );
  useFocusEffect(
    useCallback(() => {
      load();
      const t = setInterval(load, 10000);
      return () => clearInterval(t);
    }, [load]),
  );

  const act = async (kind: 'check' | 'revert') => {
    setBusy(kind);
    try {
      const r = kind === 'check' ? await dnsApi.check(settings) : await dnsApi.revert(settings);
      setD(r);
      toast(kind === 'revert' ? 'Liste précédente remise' : r.source.error ? 'Vérification impossible' : 'Liste vérifiée');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Action impossible');
    } finally {
      setBusy(null);
    }
  };
  const revert = () =>
    Alert.alert('Remettre la liste précédente ?', 'Le DNS reprend la liste d’avant dans les 10 secondes.', [
      { text: 'Annuler', style: 'cancel' },
      { text: 'Remettre', onPress: () => act('revert') },
    ]);

  const st = d ? STATUS[d.status] : null;
  const day = d?.days[today()];
  const rows = d?.log.filter((e) => e.blocked === (view === 'blocked')).slice(0, 100) ?? [];
  const change = d?.source.change;
  const added = change ? [...change.block.added.map((x) => `Bloque ${x}`), ...change.allow.added.map((x) => `Laisse passer ${x}`)] : [];
  const removed = change ? [...change.block.removed.map((x) => `Ne bloque plus ${x}`), ...change.allow.removed.map((x) => `Ne laisse plus passer ${x}`)] : [];

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={[styles.header, { paddingTop: insets.top + 10 }]}>
        <Text style={styles.h1}>DNS PS5</Text>
        <Pressable onPress={() => router.back()} hitSlop={10} style={styles.close} accessibilityLabel="Fermer">
          <Ionicons name="close" size={20} color={C.text} />
        </Pressable>
      </View>
      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 40, gap: 24 }}
        refreshControl={
          <RefreshControl
            refreshing={pulling}
            tintColor={C.text}
            onRefresh={() => {
              setPulling(true);
              load().finally(() => setPulling(false));
            }}
          />
        }>
        {err ? <Text style={[styles.dim, { color: C.danger }]}>{err}. Mets à jour le serveur Lumio (3.278 ou plus) si ce n’est pas fait.</Text> : null}
        {!d || !st ? (
          err ? null : (
            <View style={{ paddingTop: 60, alignItems: 'center' }}>
              <LoadingMark />
            </View>
          )
        ) : (
          <>
            <View style={{ gap: 12 }}>
              <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
                <Ionicons name={st.icon} size={34} color={st.color} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.status}>{st.title}</Text>
                  <Text style={styles.dim}>{st.text}</Text>
                </View>
              </View>
              {d.status !== 'absent' ? (
                <View style={{ gap: 4 }}>
                  <Text style={styles.body}>
                    Aujourd’hui : {day?.blocked ?? 0} demandes bloquées, {day?.allowed ?? 0} autorisées
                  </Text>
                  <Text style={styles.dim}>
                    Adresse {d.ip}
                    {d.testAt ? ` · vérifié ${ago(d.testAt)}` : ''}
                    {d.lastClient ? ` · dernière demande ${ago(d.lastClient)}` : ''}
                  </Text>
                </View>
              ) : null}
            </View>

            {d.status !== 'absent' ? (
              <>
                <View style={{ gap: 10 }}>
                  <Text style={styles.h2}>Liste de NanoDNS</Text>
                  <Text style={styles.dim}>
                    Lumio la vérifie chaque jour et reprend les changements tout seul. Une liste abîmée est refusée, et les mises à jour de la console restent toujours bloquées.
                  </Text>
                  <Text style={[styles.body, d.source.error ? { color: C.warning } : null]}>
                    {d.source.error
                      ? `Dernière vérification en échec : ${d.source.error}. Ta liste actuelle reste en place.`
                      : d.source.waiting
                        ? 'Tu as remis la liste d’avant : la nouvelle attend. Touche « Vérifier » pour la reprendre.'
                        : d.source.okAt
                          ? `À jour, vérifiée ${ago(d.source.okAt)}`
                          : 'Pas encore vérifiée'}
                  </Text>
                  {d.source.changedAt && (added.length || removed.length) ? (
                    <View style={{ gap: 2 }}>
                      <Text style={styles.dim}>Dernier changement {ago(d.source.changedAt)} :</Text>
                      {[...added, ...removed].slice(0, 20).map((x) => (
                        <Text key={x} style={styles.dim}>
                          {x}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    <Button small title="Vérifier" icon="refresh" variant="secondary" loading={busy === 'check'} disabled={busy != null} onPress={() => act('check')} />
                    {d.canRevert ? <Button small title="Liste précédente" icon="arrow-undo-outline" variant="secondary" loading={busy === 'revert'} disabled={busy != null} onPress={revert} /> : null}
                    <Button small title={showList ? 'Masquer la liste' : 'Voir la liste'} icon="list-outline" variant="secondary" onPress={() => setShowList((v) => !v)} />
                  </View>
                  {showList ? (
                    <View style={styles.card}>
                      <Text style={styles.body}>Bloquées</Text>
                      {d.list.block.map((x) => (
                        <Text key={x} style={styles.dim} selectable>
                          {x}
                        </Text>
                      ))}
                      <Text style={[styles.body, { marginTop: 8 }]}>Toujours autorisées</Text>
                      {d.list.allow.map((x) => (
                        <Text key={x} style={styles.dim} selectable>
                          {x}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </View>

                <View style={{ gap: 10 }}>
                  <Text style={styles.h2}>Journal</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <SegChip label="Bloqué" on={view === 'blocked'} onPress={() => setView('blocked')} />
                    <SegChip label="Autorisé" on={view === 'allowed'} onPress={() => setView('allowed')} />
                  </View>
                  {rows.length ? (
                    <View style={styles.card}>
                      {rows.map((e, i) => (
                        <View key={e.name} style={[styles.row, i > 0 && styles.sep]}>
                          <Text style={[styles.body, { flex: 1 }]} selectable>
                            {e.name}
                          </Text>
                          <View style={{ alignItems: 'flex-end' }}>
                            <Text style={styles.body}>{e.count} fois</Text>
                            <Text style={styles.dim}>{ago(e.last)}</Text>
                          </View>
                        </View>
                      ))}
                    </View>
                  ) : (
                    <Text style={styles.dim}>Rien pour l’instant. Les demandes de la PS5 apparaîtront ici quand elle sera allumée.</Text>
                  )}
                </View>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  h1: { color: C.text, fontSize: 28, fontWeight: '700', letterSpacing: -0.6 },
  h2: { color: C.text, fontSize: 20, fontWeight: '700', letterSpacing: -0.3 },
  close: { width: 44, height: 44, borderRadius: 22, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  status: { color: C.text, fontSize: 20, fontWeight: '700' },
  body: { color: C.text, fontSize: 15, lineHeight: 20 },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: 14 },
  row: { flexDirection: 'row', gap: 12, paddingVertical: 10, alignItems: 'flex-start' },
  sep: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: C.border },
});
