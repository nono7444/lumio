// Réglages → Streaming → « Sites WAStream » : chaque site de Lumio Secour (WAStream) avec son état
// (en ligne / hors ligne), son adresse modifiable, et un interrupteur pour l'ajouter ou l'enlever.
// Enlever un site : il n'est plus cherché du tout (téléchargements et streaming).
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { toast } from '@/components/toast';
import { tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { secourAdminApi, type SecourField, type SecourHealth } from '@/lib/secour';
import { useSettings } from '@/lib/settings';
import { watchNowApi } from '@/lib/watch-now';

// id (LUMIO_SOURCES) · nom affiché par le contrôle · réglage de l'adresse · id du streaming
const SITES = [
  { id: 'wawacity', name: 'Wawacity', urlKey: 'WAWACITY_URL', stream: 'wawacity' },
  { id: 'zone-telechargement', name: 'Zone-Telechargement', label: 'Zone-Téléchargement', urlKey: 'ZONE_TELECHARGEMENT_URL', stream: 'zone-telechargement' },
  { id: 'free-telecharger', name: 'Free-Telecharger', urlKey: 'FREE_TELECHARGER_URL', stream: 'free-telecharger' },
  { id: 'movix', name: 'Movix', urlKey: 'MOVIX_URL', stream: 'movix' },
  { id: 'webshare', name: 'Webshare', urlKey: 'WEBSHARE_URL', stream: 'webshare' },
  { id: 'darki-api', name: 'Darki-API', label: 'Darki', urlKey: 'DARKI_API_URL', stream: 'darki' },
] as const;

const GREEN = '#30D158';
const RED = '#FF453A';
const GREY = 'rgba(255,255,255,0.3)';
const ORANGE = '#FF9F0A';

export function WastreamSites() {
  const { settings } = useSettings();
  const [fields, setFields] = useState<Record<string, SecourField> | null>(null);
  const [health, setHealth] = useState<SecourHealth | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ key: string; label: string; value: string } | null>(null);

  const loadFields = () =>
    secourAdminApi
      .settings(settings)
      .then((cats) => setFields(Object.fromEntries(cats.flatMap((c) => c.fields).map((f) => [f.key, f]))))
      .catch((e) => setErr(e?.message ?? String(e)));
  const check = (refresh: boolean) => {
    setChecking(true);
    return secourAdminApi
      .health(settings, refresh)
      .then(setHealth)
      .catch(() => {})
      .finally(() => setChecking(false));
  };
  useEffect(() => {
    loadFields();
    check(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (err) return <Text style={styles.err}>Lumio Secour injoignable : {err}</Text>;
  if (!fields) return <ActivityIndicator color={C.text} />;

  const used = ((fields.LUMIO_SOURCES?.value as string[] | undefined) ?? []).map((x) => String(x).toLowerCase());
  const all = used.length === 0; // liste vide = toutes les sources
  const isOn = (id: string) => all || used.includes(id);

  const save = async (updates: Record<string, unknown>, id: string) => {
    setBusy(id);
    try {
      const r = await secourAdminApi.saveSettings(settings, updates);
      const bad = Object.entries(r.results || {}).find(([, v]) => v !== 'ok');
      if (bad) toast(`Pas enregistré (${bad[1] === 'env_locked' ? 'fixé dans le docker-compose' : bad[1]})`, 'error');
      await loadFields();
      check(true);
    } catch (e: any) {
      toast(e?.message ?? String(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (site: (typeof SITES)[number]) => {
    tap();
    const on = isOn(site.id);
    const base = all ? SITES.map((x) => x.id as string) : used;
    const next = on ? base.filter((x) => x !== site.id) : [...base, site.id];
    // Allumé ici = utilisé aussi pour le streaming
    if (!on) watchNowApi.sources(settings, { id: site.stream, on: true }).catch(() => {});
    await save({ LUMIO_SOURCES: next }, site.id);
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Text style={[styles.help, { flex: 1 }]}>
          {health ? `${health.summary.online} en ligne · ${health.summary.offline} hors ligne` : 'Vérification…'}
        </Text>
        <Pressable onPress={() => (tap(), check(true))} hitSlop={10} style={styles.round} disabled={checking} accessibilityLabel="Vérifier les sites">
          {checking ? <ActivityIndicator size="small" color={C.text} /> : <Ionicons name="refresh" size={17} color={C.text} />}
        </Pressable>
      </View>
      {SITES.map((site) => {
        const on = isOn(site.id);
        const url = String(fields[site.urlKey]?.value ?? '') || '';
        const h = health?.sources.find((x) => x.name.toLowerCase() === site.name.toLowerCase());
        const st = !on ? 'off' : !url ? 'unconfigured' : (h?.status ?? 'unknown');
        const color = st === 'online' ? GREEN : st === 'offline' ? RED : st === 'unknown' ? ORANGE : GREY;
        const label =
          st === 'online'
            ? `En ligne${h?.response_time != null ? ` · ${h.response_time} ms` : ''}`
            : st === 'offline'
              ? 'Hors ligne'
              : st === 'unconfigured'
                ? 'Pas d’adresse'
                : st === 'off'
                  ? 'Retiré'
                  : 'Pas encore vérifié';
        return (
          <View key={site.id} style={[styles.row, !on && { opacity: 0.6 }]}>
            <View style={[styles.dot, { backgroundColor: color }]} />
            <Pressable
              style={{ flex: 1, gap: 2 }}
              onPress={() => (tap(), setEdit({ key: site.urlKey, label: 'label' in site ? site.label : site.name, value: url }))}
              accessibilityLabel={`Adresse de ${site.name}`}>
              <Text style={styles.name}>{'label' in site ? site.label : site.name}</Text>
              <Text style={styles.sub} numberOfLines={1}>
                {label}
                {url ? ` · ${url.replace(/^https?:\/\//, '')}` : ''}
              </Text>
            </Pressable>
            {busy === site.id ? (
              <ActivityIndicator color={C.text} />
            ) : (
              <Pressable onPress={() => toggle(site)} hitSlop={8} style={[styles.pill, { backgroundColor: on ? GREEN : RED }]} accessibilityLabel={on ? 'Enlever ce site' : 'Ajouter ce site'}>
                <Text style={styles.pillText}>{on ? 'ON' : 'OFF'}</Text>
              </Pressable>
            )}
          </View>
        );
      })}
      <Text style={styles.help}>Touche un site pour changer son adresse. OFF = le site n’est plus cherché (ni streaming, ni téléchargement).</Text>

      <Modal visible={!!edit} transparent animationType="fade" onRequestClose={() => setEdit(null)}>
        <View style={styles.back}>
          <View style={styles.sheet}>
            <Text style={styles.name}>Adresse de {edit?.label}</Text>
            <TextInput
              value={edit?.value ?? ''}
              onChangeText={(v) => setEdit((e) => (e ? { ...e, value: v } : e))}
              placeholder="https://…"
              placeholderTextColor={C.textDim}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={styles.input}
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable onPress={() => setEdit(null)} style={[styles.btn, { backgroundColor: 'rgba(255,255,255,0.08)' }]}>
                <Text style={styles.btnText}>Annuler</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  if (!edit) return;
                  const v = edit.value.trim().replace(/\/+$/, '');
                  setEdit(null);
                  save({ [edit.key]: v || null }, SITES.find((x) => x.urlKey === edit.key)?.id ?? edit.key);
                }}
                style={[styles.btn, { backgroundColor: '#fff' }]}>
                <Text style={[styles.btnText, { color: '#000' }]}>Enregistrer</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, minHeight: 58, paddingVertical: 8, borderRadius: R.md, backgroundColor: C.surfaceHigh },
  dot: { width: 10, height: 10, borderRadius: 5 },
  name: { color: C.text, fontSize: 15, fontWeight: '700' },
  sub: { color: C.textDim, fontSize: 12 },
  pill: { minWidth: 52, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  pillText: { color: '#fff', fontSize: 12, fontWeight: '900', letterSpacing: 0.5 },
  round: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  help: { color: C.textDim, fontSize: 13 },
  err: { color: C.textDim, fontSize: 13 },
  back: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 28 },
  sheet: { backgroundColor: C.surface, borderRadius: 18, padding: 18, gap: 14 },
  input: { backgroundColor: 'rgba(255,255,255,0.08)', color: C.text, borderRadius: R.md, paddingHorizontal: 12, paddingVertical: 11, fontSize: 15 },
  btn: { flex: 1, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  btnText: { color: C.text, fontSize: 15, fontWeight: '700' },
});
