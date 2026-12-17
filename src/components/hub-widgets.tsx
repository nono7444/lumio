// Réglages (page d'accueil admin) : blocs que l'admin choisit, range et retire lui-même.
// La disposition est gardée dans l'appareil. Les blocs existants (en lecture, chiffres, outils) restent par défaut.
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { toast } from '@/components/toast';
import { C } from '@/constants/theme';
import { serverCall } from '@/lib/chat';
import { errorsApi, type ErrorIssue } from '@/lib/errors';
import { type JfSession } from '@/lib/jellyfin';
import { useSettings } from '@/lib/settings';
import { useIssueImage } from '@/app/errors';

export type HubWidgetId = 'watching' | 'online' | 'errors' | 'stats' | 'tools' | 'restart' | 'update' | 'containers' | 'jellyfin' | 'terminal';

export const HUB_WIDGETS: { id: HubWidgetId; title: string; sub: string; icon: keyof typeof Ionicons.glyphMap; color: string }[] = [
  { id: 'watching', title: 'En lecture', sub: 'Qui regarde quoi en ce moment', icon: 'play-circle', color: '#0A84FF' },
  { id: 'online', title: 'Qui est en ligne', sub: 'Membres actifs ces 15 dernières minutes', icon: 'people', color: '#30D158' },
  { id: 'errors', title: 'Rapports d’erreur', sub: 'Plantages, lectures en échec, images figées', icon: 'bug', color: '#FF453A' },
  { id: 'stats', title: 'Ratio et disques', sub: 'Chiffres clés du partage et de la place', icon: 'stats-chart', color: '#BF5AF2' },
  { id: 'tools', title: 'Outils', sub: 'Demandes, téléchargements, seed, IPTV…', icon: 'grid', color: '#FF9F0A' },
  { id: 'restart', title: 'Redémarrer le serveur Lumio', sub: 'Bouton : environ 20 s de coupure', icon: 'refresh-circle', color: '#64D2FF' },
  { id: 'update', title: 'Mettre à jour le serveur Lumio', sub: 'Bouton : environ 1 min de coupure', icon: 'cloud-download', color: '#5E5CE6' },
  { id: 'containers', title: 'Mettre à jour les conteneurs', sub: 'Bouton : Jellyfin et les autres conteneurs', icon: 'cube', color: '#FFD60A' },
  { id: 'terminal', title: 'Terminal de Claude', sub: 'Allumer pour que Claude gère la machine', icon: 'terminal', color: '#8E8E93' },
  { id: 'jellyfin', title: 'Redémarrer Jellyfin', sub: 'Bouton : lectures coupées environ 1 min', icon: 'reload-circle', color: '#FF9F0A' },
];
const DEFAULT_LAYOUT: HubWidgetId[] = ['watching', 'stats', 'tools', 'terminal'];
const KEY = 'lumio.hub.layout';

/** Disposition choisie (gardée dans l'appareil). */
export function useHubLayout() {
  const [layout, setLayoutState] = useState<HubWidgetId[]>(DEFAULT_LAYOUT);
  useEffect(() => {
    AsyncStorage.getItem(KEY)
      .then((v) => {
        const l = v ? (JSON.parse(v) as string[]) : null;
        if (!Array.isArray(l)) return;
        const clean = l.filter((x): x is HubWidgetId => HUB_WIDGETS.some((w) => w.id === x));
        setLayoutState(clean);
        // Nouveau bloc « Terminal de Claude » : ajouté une fois en bas, l'admin peut le retirer
        AsyncStorage.getItem(`${KEY}.terminal`).then((done) => {
          if (done || clean.includes('terminal')) return;
          const next = [...clean, 'terminal' as HubWidgetId];
          setLayoutState(next);
          AsyncStorage.setItem(KEY, JSON.stringify(next)).catch(() => {});
          AsyncStorage.setItem(`${KEY}.terminal`, '1').catch(() => {});
        });
      })
      .catch(() => {});
  }, []);
  const setLayout = useCallback((l: HubWidgetId[]) => {
    setLayoutState(l);
    AsyncStorage.setItem(KEY, JSON.stringify(l)).catch(() => {});
  }, []);
  return [layout, setLayout] as const;
}

/** Mode « Modifier » : ranger (flèches), retirer (−) et ajouter (+) des blocs. */
export function HubEditor({ layout, onChange, onDone }: { layout: HubWidgetId[]; onChange: (l: HubWidgetId[]) => void; onDone: () => void }) {
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= layout.length) return;
    const l = [...layout];
    [l[i], l[j]] = [l[j], l[i]];
    onChange(l);
  };
  const hidden = HUB_WIDGETS.filter((w) => !layout.includes(w.id));
  const info = (id: HubWidgetId) => HUB_WIDGETS.find((w) => w.id === id)!;
  return (
    <View style={{ gap: 16 }}>
      <Text style={s.group}>Sur l’écran</Text>
      <View style={s.list}>
        {layout.length ? (
          layout.map((id, i) => {
            const w = info(id);
            return (
              <View key={id} style={[s.row, i < layout.length - 1 && s.line]}>
                <Pressable onPress={() => onChange(layout.filter((x) => x !== id))} hitSlop={8} accessibilityLabel={`Retirer ${w.title}`}>
                  <Ionicons name="remove-circle" size={26} color={C.danger} />
                </Pressable>
                <View style={[s.icon, { backgroundColor: w.color }]}>
                  <Ionicons name={w.icon} size={16} color="#fff" />
                </View>
                <Text style={[s.title, { flex: 1 }]} numberOfLines={1}>
                  {w.title}
                </Text>
                <Pressable onPress={() => move(i, -1)} disabled={i === 0} hitSlop={6} style={s.arrow} accessibilityLabel={`Monter ${w.title}`}>
                  <Ionicons name="chevron-up" size={20} color={i === 0 ? C.textFaint : C.text} />
                </Pressable>
                <Pressable onPress={() => move(i, 1)} disabled={i === layout.length - 1} hitSlop={6} style={s.arrow} accessibilityLabel={`Descendre ${w.title}`}>
                  <Ionicons name="chevron-down" size={20} color={i === layout.length - 1 ? C.textFaint : C.text} />
                </Pressable>
              </View>
            );
          })
        ) : (
          <Text style={[s.small, { padding: 14 }]}>Écran vide : ajoute des blocs ci-dessous.</Text>
        )}
      </View>
      {hidden.length ? (
        <>
          <Text style={s.group}>À ajouter</Text>
          <View style={s.list}>
            {hidden.map((w, i) => (
              <Pressable key={w.id} onPress={() => onChange([...layout, w.id])} style={[s.row, i < hidden.length - 1 && s.line]} accessibilityLabel={`Ajouter ${w.title}`}>
                <Ionicons name="add-circle" size={26} color={C.success} />
                <View style={[s.icon, { backgroundColor: w.color }]}>
                  <Ionicons name={w.icon} size={16} color="#fff" />
                </View>
                <View style={{ flex: 1, gap: 1 }}>
                  <Text style={s.title} numberOfLines={1}>
                    {w.title}
                  </Text>
                  <Text style={s.small} numberOfLines={1}>
                    {w.sub}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Pressable onPress={() => onChange(DEFAULT_LAYOUT)} style={[s.btn, { backgroundColor: C.surfaceHigh }]} accessibilityLabel="Disposition d'origine">
          <Text style={s.btnText}>Par défaut</Text>
        </Pressable>
        <Pressable onPress={onDone} style={[s.btn, { backgroundColor: C.text, flex: 1 }]} accessibilityLabel="Terminé">
          <Text style={[s.btnText, { color: '#000' }]}>Terminé</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Membres actifs ces 15 dernières minutes (Jellyfin), avec ce qu'ils regardent s'il y a lieu. */
export function HubOnline({ sessions }: { sessions: JfSession[] }) {
  const byUser = new Map<string, JfSession>();
  for (const x of sessions) {
    if (!x.UserName) continue;
    const prev = byUser.get(x.UserName);
    if (!prev || (x.NowPlayingItem && !prev.NowPlayingItem) || String(x.LastActivityDate) > String(prev.LastActivityDate)) byUser.set(x.UserName, x);
  }
  const list = [...byUser.values()];
  return (
    <Pressable onPress={() => router.navigate('/playing' as never)} style={s.card} accessibilityLabel="Qui est en ligne">
      <Text style={s.cardTitle}>{list.length ? `${list.length} en ligne` : 'Personne en ligne'}</Text>
      {list.map((x) => (
        <View key={x.UserName} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View style={[s.dot, { backgroundColor: x.NowPlayingItem ? C.accent : C.success }]} />
          <Text style={s.title}>{x.UserName}</Text>
          <Text style={[s.small, { flex: 1 }]} numberOfLines={1}>
            {x.NowPlayingItem ? `regarde ${x.NowPlayingItem.SeriesName || x.NowPlayingItem.Name}` : [x.DeviceName, x.Client].filter(Boolean).join(' · ')}
          </Text>
        </View>
      ))}
    </Pressable>
  );
}

function ErrorLine({ issue }: { issue: ErrorIssue }) {
  const image = useIssueImage(issue);
  const ctx = issue.events[0]?.context ?? {};
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      {image ? <Image source={image} style={s.poster} contentFit="cover" /> : <View style={[s.poster, { alignItems: 'center', justifyContent: 'center' }]}><Ionicons name="bug" size={16} color={C.textDim} /></View>}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.title} numberOfLines={1}>
          {ctx.titre ? `${ctx.titre}${ctx.episode ? ` · ${ctx.episode}` : ''}` : issue.message}
        </Text>
        <Text style={s.small} numberOfLines={1}>
          {issue.app === 'lumio-tv' ? 'Lumio TV' : 'Lumio'} · {issue.count} fois · {ctx.titre ? issue.message : issue.users.join(', ')}
        </Text>
      </View>
    </View>
  );
}

/** Rapports d'erreur : nombre à regarder et les 3 derniers, avec l'affiche du titre concerné. */
export function HubErrors() {
  const { settings } = useSettings();
  const [issues, setIssues] = useState<ErrorIssue[] | null>(null);
  const [failed, setFailed] = useState(false);
  useFocusEffect(
    useCallback(() => {
      errorsApi
        .list(settings)
        .then((l) => {
          setIssues(l.filter((i) => i.status === 'open'));
          setFailed(false);
        })
        .catch(() => setFailed(true));
    }, [settings])
  );
  return (
    <Pressable onPress={() => router.push('/errors')} style={s.card} accessibilityLabel="Rapports d'erreur">
      <View style={s.between}>
        <Text style={s.cardTitle}>{failed ? 'Rapports d’erreur' : issues == null ? 'Rapports d’erreur…' : issues.length ? `${issues.length} erreur${issues.length > 1 ? 's' : ''} à regarder` : 'Aucune erreur'}</Text>
        <Text style={s.link}>Tout voir ›</Text>
      </View>
      {failed ? <Text style={s.small}>Serveur injoignable ou pas encore en 3.240.</Text> : null}
      {issues?.slice(0, 3).map((i) => <ErrorLine key={i.id} issue={i} />)}
    </Pressable>
  );
}

/** Terminal de Claude : éteint par défaut ; allumé pour un temps limité, il s'éteint tout seul. */
export function HubTerminal() {
  const { settings } = useSettings();
  const [st, setSt] = useState<{ installed: boolean; on: boolean; until: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    serverCall<{ installed: boolean; on: boolean; until: number | null }>(settings, '/api/admin/terminal')
      .then(setSt)
      .catch(() => setSt(null));
  }, [settings]);
  useFocusEffect(load);
  useEffect(() => {
    if (!st?.on) return;
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [st?.on, load]);
  const set = (on: boolean, minutes = 60) => {
    setBusy(true);
    serverCall<{ installed: boolean; on: boolean; until: number | null }>(settings, '/api/admin/terminal', { method: 'POST', body: JSON.stringify({ on, minutes }) })
      .then((r) => {
        setSt(r);
        toast(r.on ? 'Terminal allumé : Claude peut gérer la machine (avec ton accord à chaque commande)' : 'Terminal éteint');
      })
      .catch((e) => toast(e instanceof Error ? e.message : 'Action impossible'))
      .finally(() => setBusy(false));
  };
  const until = st?.until ? new Date(st.until).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <View style={s.card}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={[s.icon, { backgroundColor: st?.on ? C.success : '#8E8E93' }]}>
          <Ionicons name="terminal" size={16} color="#fff" />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={s.title}>Terminal de Claude</Text>
          <Text style={s.small}>
            {st == null
              ? 'Serveur injoignable ou pas encore en 3.248'
              : !st.installed
                ? 'À installer une fois sur la machine (install-host-actions.sh)'
                : st.on
                  ? `Allumé jusqu’à ${until} · chaque commande attend ton accord`
                  : 'Éteint · Claude ne peut rien lancer sur la machine'}
          </Text>
        </View>
      </View>
      {st?.installed ? (
        <View style={{ flexDirection: 'row', gap: 8 }}>
          {st.on ? (
            <>
              <Pressable onPress={() => set(true, 60)} disabled={busy} style={[s.btn, { backgroundColor: C.surfaceHigh, flex: 1, height: 44 }]} accessibilityLabel="Prolonger d'une heure">
                <Text style={s.btnText}>+1 h</Text>
              </Pressable>
              <Pressable onPress={() => set(false)} disabled={busy} style={[s.btn, { backgroundColor: C.danger, flex: 2, height: 44 }]} accessibilityLabel="Éteindre le terminal">
                <Text style={s.btnText}>Éteindre</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable onPress={() => set(true, 60)} disabled={busy} style={[s.btn, { backgroundColor: C.text, flex: 2, height: 44 }]} accessibilityLabel="Allumer pour une heure">
                <Text style={[s.btnText, { color: '#000' }]}>Allumer 1 h</Text>
              </Pressable>
              <Pressable onPress={() => set(true, 240)} disabled={busy} style={[s.btn, { backgroundColor: C.surfaceHigh, flex: 1, height: 44 }]} accessibilityLabel="Allumer pour quatre heures">
                <Text style={s.btnText}>4 h</Text>
              </Pressable>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

const ACTIONS: Record<'restart' | 'update' | 'containers' | 'jellyfin', { ask: string; text: string; ok: string; path: string }> = {
  restart: { ask: 'Redémarrer le serveur Lumio ?', text: 'Seul Lumio redémarre (pas Jellyfin ni la machine). Environ 20 secondes de coupure.', ok: 'Redémarrer', path: '/api/admin/server/restart' },
  update: { ask: 'Mettre à jour le serveur Lumio ?', text: 'Le serveur télécharge sa dernière version et redémarre (environ 1 minute de coupure).', ok: 'Mettre à jour', path: '/api/admin/server/update' },
  containers: { ask: 'Mettre à jour les conteneurs ?', text: 'La machine télécharge les dernières versions de tes conteneurs (Jellyfin…) puis redémarre ceux qui ont changé.', ok: 'Mettre à jour', path: '/api/admin/server/containers' },
  jellyfin: { ask: 'Redémarrer Jellyfin ?', text: 'Les lectures en cours seront coupées environ 1 minute.', ok: 'Redémarrer', path: '/api/admin/jellyfin/restart' },
};

/** Bouton d'action serveur (avec confirmation). */
export function HubAction({ id }: { id: keyof typeof ACTIONS }) {
  const { settings } = useSettings();
  const [busy, setBusy] = useState(false);
  const w = HUB_WIDGETS.find((x) => x.id === id)!;
  const a = ACTIONS[id];
  const run = () =>
    Alert.alert(a.ask, a.text, [
      { text: 'Annuler', style: 'cancel' },
      {
        text: a.ok,
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          serverCall<{ message?: string }>(settings, a.path, { method: 'POST', body: '{}' })
            .then((r) => toast(r?.message ?? 'C’est lancé'))
            .catch((e) => toast(e instanceof Error ? e.message : 'Action impossible'))
            .finally(() => setTimeout(() => setBusy(false), 15000));
        },
      },
    ]);
  return (
    <Pressable onPress={busy ? undefined : run} style={({ pressed }) => [s.card, s.action, pressed && { opacity: 0.7 }]} accessibilityLabel={w.title}>
      <View style={[s.icon, { backgroundColor: w.color }]}>
        <Ionicons name={w.icon} size={16} color="#fff" />
      </View>
      <Text style={[s.title, { flex: 1 }]}>{busy ? 'En cours…' : w.title}</Text>
      <Ionicons name="chevron-forward" size={16} color={C.textFaint} />
    </Pressable>
  );
}

const s = StyleSheet.create({
  card: { backgroundColor: C.surface, borderRadius: 16, padding: 16, gap: 12 },
  action: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
  cardTitle: { color: C.text, fontSize: 17, fontWeight: '700' },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  link: { color: C.textDim, fontSize: 14, fontWeight: '600' },
  title: { color: C.text, fontSize: 16, fontWeight: '600' },
  small: { color: C.textDim, fontSize: 13 },
  poster: { width: 36, height: 54, borderRadius: 6, backgroundColor: C.surfaceHigh },
  dot: { width: 9, height: 9, borderRadius: 5 },
  group: { color: C.textDim, fontSize: 13, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5, marginLeft: 4, marginBottom: -8 },
  list: { backgroundColor: C.surface, borderRadius: 16, paddingLeft: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, paddingRight: 10, minHeight: 56 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(255,255,255,0.1)' },
  icon: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  arrow: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  btn: { height: 48, borderRadius: 24, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center' },
  btnText: { color: C.text, fontSize: 16, fontWeight: '700' },
});
