// Admin : erreurs envoyées par Lumio et Lumio TV (plantages, lectures en échec, images figées),
// regroupées en « problèmes » par le serveur Lumio — même idée que GlitchTip, sans rien envoyer ailleurs.
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LoadingMark } from '@/components/loading-mark';
import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { errorsApi, type ErrorIssue } from '@/lib/errors';
import { useSettings } from '@/lib/settings';

const KIND: Record<ErrorIssue['kind'], { label: string; icon: keyof typeof Ionicons.glyphMap; color: string }> = {
  crash: { label: 'Plantage', icon: 'flash', color: C.danger },
  error: { label: 'Erreur', icon: 'alert-circle', color: C.warning },
  player: { label: 'Lecture', icon: 'play-circle', color: C.info },
  freeze: { label: 'Image figée', icon: 'pause-circle', color: C.info },
};

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "à l'instant";
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `il y a ${h} h`;
  return new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
};

/** Texte à coller dans la conversation avec Claude (clés déjà effacées par le serveur). */
const report = (i: ErrorIssue) =>
  [
    `[${i.app === 'lumio-tv' ? 'Lumio TV' : 'Lumio'}] ${KIND[i.kind].label} · ${i.count} fois · ${i.users.join(', ')}`,
    i.message,
    ...i.events.slice(0, 3).flatMap((e) => [
      '',
      `— ${new Date(e.at).toLocaleString('fr-FR')} · ${e.user} · ${e.device} · ${e.os} · v${e.version}`,
      ...Object.entries(e.context).map(([k, v]) => `${k} : ${v}`),
    ]),
    '',
    i.events[0]?.stack ? i.events[0].stack.split('\n').slice(0, 25).join('\n') : '',
  ].join('\n');

function Issue({ issue, onChange }: { issue: ErrorIssue; onChange: () => void }) {
  const { settings } = useSettings();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const k = KIND[issue.kind];
  const resolved = issue.status === 'resolved';
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChange();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Action impossible');
    } finally {
      setBusy(false);
    }
  };
  const last = issue.events[0];
  return (
    <View style={[styles.card, resolved && { opacity: 0.55 }]}>
      <Pressable onPress={() => setOpen((o) => !o)} style={styles.head} accessibilityLabel={`${k.label} : ${issue.message}`}>
        <Ionicons name={k.icon} size={22} color={k.color} style={{ marginTop: 2 }} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={styles.msg} numberOfLines={open ? undefined : 2}>
            {issue.message}
          </Text>
          <Text style={styles.dim} numberOfLines={1}>
            {issue.app === 'lumio-tv' ? 'Lumio TV' : 'Lumio'} · {k.label} · {issue.count} fois · {ago(issue.lastSeen)}
            {resolved ? ' · réglé' : ''}
          </Text>
          {last?.context?.titre ? (
            <Text style={styles.dim} numberOfLines={1}>
              {last.context.titre}
              {last.context.episode ? ` · ${last.context.episode}` : ''}
            </Text>
          ) : null}
        </View>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={18} color={C.textDim} />
      </Pressable>
      {open ? (
        <View style={{ gap: 10 }}>
          <Text style={styles.dim}>Touché : {issue.users.join(', ')} · depuis le {new Date(issue.firstSeen).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}</Text>
          {issue.events.slice(0, 3).map((e) => (
            <View key={e.at} style={styles.event}>
              <Text style={styles.evHead}>
                {new Date(e.at).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · {e.user}
              </Text>
              <Text style={styles.dim}>
                {e.device} · {e.os} · v{e.version}
              </Text>
              {Object.entries(e.context).map(([key, v]) => (
                <Text key={key} style={styles.dim} numberOfLines={2}>
                  {key} : {v}
                </Text>
              ))}
            </View>
          ))}
          {last?.stack ? (
            <Text style={styles.stack} numberOfLines={12}>
              {last.stack}
            </Text>
          ) : null}
          <View style={styles.actions}>
            <Button
              small
              title="Copier pour Claude"
              icon="copy-outline"
              variant="secondary"
              onPress={() => Clipboard.setStringAsync(report(issue)).then(() => toast('Copié : colle-le dans la conversation'))}
            />
            <Button
              small
              title={resolved ? 'Rouvrir' : 'Réglé'}
              icon={resolved ? 'refresh' : 'checkmark'}
              variant="secondary"
              loading={busy}
              onPress={() => act(() => (resolved ? errorsApi.reopen(settings, issue.id) : errorsApi.resolve(settings, issue.id)))}
            />
            <Button small title="Supprimer" icon="trash-outline" variant="danger" onPress={() => act(() => errorsApi.remove(settings, issue.id))} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export default function Errors() {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const [issues, setIssues] = useState<ErrorIssue[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    errorsApi
      .list(settings)
      .then((l) => {
        setIssues(l);
        setErr(null);
      })
      .catch((e) => setErr(e instanceof Error ? e.message : 'Serveur injoignable'));
  }, [settings]);
  useFocusEffect(load);
  const open = issues?.filter((i) => i.status === 'open').length ?? 0;
  const clearAll = () =>
    Alert.alert('Tout effacer ?', 'La liste des erreurs sera vidée sur le serveur.', [
      { text: 'Annuler', style: 'cancel' },
      { text: 'Effacer', style: 'destructive', onPress: () => errorsApi.clear(settings).then(load).catch(() => toast('Effacement impossible')) },
    ]);

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={[styles.header, { paddingTop: insets.top + 10 }]}>
        <Text style={styles.h1}>Erreurs des applis</Text>
        <Pressable onPress={() => router.back()} hitSlop={10} style={styles.close} accessibilityLabel="Fermer">
          <Ionicons name="close" size={20} color={C.text} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 40, gap: 10 }}>
        {err ? (
          <Text style={[styles.dim, { color: C.danger }]}>{err}. Mets à jour le serveur Lumio (3.240 ou plus) si ce n'est pas fait.</Text>
        ) : issues == null ? (
          <View style={{ paddingTop: 60, alignItems: 'center' }}>
            <LoadingMark />
          </View>
        ) : issues.length === 0 ? (
          <View style={styles.empty}>
            <Ionicons name="checkmark-circle" size={44} color={C.success} />
            <Text style={styles.msg}>Aucune erreur</Text>
            <Text style={[styles.dim, { textAlign: 'center' }]}>Les plantages, lectures en échec et images figées de Lumio et Lumio TV apparaîtront ici.</Text>
          </View>
        ) : (
          <>
            <Text style={styles.dim}>
              {open ? `${open} à regarder` : 'Tout est réglé'} · touche un problème pour le détail, puis « Copier pour Claude » pour me l'envoyer.
            </Text>
            {issues.map((i) => (
              <Issue key={i.id} issue={i} onChange={load} />
            ))}
            <Button title="Tout effacer" icon="trash-outline" variant="secondary" onPress={clearAll} />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  h1: { color: C.text, fontSize: 28, fontWeight: '700', letterSpacing: -0.6 },
  close: { width: 44, height: 44, borderRadius: 22, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: 14, gap: 12 },
  head: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  msg: { color: C.text, fontSize: 16, fontWeight: '600' },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  event: { backgroundColor: C.surfaceHigh, borderRadius: R.md, padding: 10, gap: 2 },
  evHead: { color: C.text, fontSize: 14, fontWeight: '600' },
  stack: { color: C.textDim, fontSize: 11, fontFamily: 'Menlo', backgroundColor: '#0A0A0A', borderRadius: R.md, padding: 10 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  empty: { alignItems: 'center', gap: 8, paddingTop: 60, paddingHorizontal: 24 },
});
