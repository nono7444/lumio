// Administration → Mise à jour iPhone : le certificat de signature (.p12 + .mobileprovision) est envoyé au serveur
// Lumio, qui signe chaque nouvelle version. Les membres l'installent ensuite depuis Lumio, sans FlareStore.
// Le certificat et son mot de passe restent sur le serveur : l'appli ne les garde pas.
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { useCallback, useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button, Field, ScreenTitle, tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { refreshServerUpdate } from '@/lib/app-install';
import { serverCall } from '@/lib/chat';
import { useSettings } from '@/lib/settings';

type Status = {
  configured: boolean;
  zsign: boolean;
  state: 'idle' | 'downloading' | 'signing' | 'ready' | 'error';
  progress: number | null;
  error: string | null;
  version: string | null;
  signedAt: string | null;
  profile: { name: string | null; team: string | null; expires: string | null; wildcard: boolean } | null;
};

type Picked = { name: string; uri: string } | null;

const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) : '';

export default function IosSigning() {
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<Status | null>(null);
  const [p12, setP12] = useState<Picked>(null);
  const [prov, setProv] = useState<Picked>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await serverCall<Status>(settings, '/api/app/signing'));
    } catch (e: any) {
      toast(e?.message ?? 'Serveur injoignable', 'error');
    }
  }, [settings]);

  useEffect(() => {
    load();
  }, [load]);

  // Pendant la préparation (téléchargement + signature), on suit l'avancement
  useEffect(() => {
    if (status?.state !== 'downloading' && status?.state !== 'signing') return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [status?.state, load]);

  const pick = async (set: (p: Picked) => void, ext: string) => {
    tap();
    const r = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
    if (r.canceled || !r.assets?.[0]) return;
    const a = r.assets[0];
    if (!a.name.toLowerCase().endsWith(ext)) {
      toast(`Choisis un fichier ${ext}`, 'error');
      return;
    }
    set({ name: a.name, uri: a.uri });
  };

  const send = async () => {
    if (!p12 || !prov) return;
    setBusy(true);
    try {
      const [p12b, provb] = await Promise.all([
        FileSystem.readAsStringAsync(p12.uri, { encoding: FileSystem.EncodingType.Base64 }),
        FileSystem.readAsStringAsync(prov.uri, { encoding: FileSystem.EncodingType.Base64 }),
      ]);
      const st = await serverCall<Status>(settings, '/api/app/signing', {
        method: 'POST',
        body: JSON.stringify({ p12: p12b, mobileprovision: provb, password }),
      });
      setStatus(st);
      setP12(null);
      setProv(null);
      setPassword('');
      toast('Certificat envoyé : le serveur prépare la version signée', 'ok');
    } catch (e: any) {
      toast(e?.message ?? 'Envoi impossible', 'error');
    } finally {
      setBusy(false);
      // Nettoyage des copies locales des fichiers
      [p12, prov].forEach((f) => f && FileSystem.deleteAsync(f.uri, { idempotent: true }).catch(() => {}));
    }
  };

  const resign = async () => {
    setBusy(true);
    try {
      setStatus(await serverCall<Status>(settings, '/api/app/signing', { method: 'POST', body: JSON.stringify({ action: 'resign' }) }));
    } catch (e: any) {
      toast(e?.message ?? 'Impossible', 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = () =>
    Alert.alert('Retirer le certificat ?', 'Le serveur ne signera plus Lumio : les mises à jour repasseront par FlareStore.', [
      { text: 'Annuler', style: 'cancel' },
      {
        text: 'Retirer',
        style: 'destructive',
        onPress: async () => {
          try {
            setStatus(await serverCall<Status>(settings, '/api/app/signing', { method: 'DELETE' }));
            refreshServerUpdate(settings, true);
          } catch (e: any) {
            toast(e?.message ?? 'Impossible', 'error');
          }
        },
      },
    ]);

  const working = status?.state === 'downloading' || status?.state === 'signing';
  const expires = status?.profile?.expires ? Date.parse(status.profile.expires) : null;
  const soon = expires != null && expires - Date.now() < 30 * 86400_000;

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, backgroundColor: C.bg }}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingTop: insets.top + 8, paddingBottom: insets.bottom + 40, gap: 16 }}>
        <ScreenTitle title="Mise à jour iPhone" />
        <Text style={styles.dim}>
          Le serveur signe chaque nouvelle version de Lumio avec ton certificat. Tu l’installes ensuite depuis Lumio
          (Profil → Application), sans passer par FlareStore. Réservé à ton compte : les autres membres gardent FlareStore.
          Le certificat et son mot de passe restent sur le serveur.
        </Text>

        {status ? (
          <View style={styles.card}>
            <View style={styles.row}>
              <View style={[styles.icon, { backgroundColor: status.configured ? (status.state === 'error' ? C.danger : C.success) : C.surfaceHigh }]}>
                <Ionicons
                  name={!status.configured ? 'lock-open-outline' : status.state === 'error' ? 'alert' : working ? 'hourglass-outline' : 'checkmark'}
                  size={20}
                  color="#fff"
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.title}>
                  {!status.configured
                    ? 'Aucun certificat'
                    : status.state === 'downloading'
                      ? `Téléchargement de la version${status.progress != null ? ` · ${status.progress} %` : '…'}`
                      : status.state === 'signing'
                        ? 'Signature en cours…'
                        : status.state === 'error'
                          ? 'Signature impossible'
                          : status.version
                            ? `Lumio ${status.version} prête à installer`
                            : 'Certificat enregistré'}
                </Text>
                {status.profile ? (
                  <Text style={styles.dim}>
                    {[status.profile.team, status.profile.name].filter(Boolean).join(' · ')}
                    {status.profile.expires ? ` · expire le ${fmtDate(status.profile.expires)}` : ''}
                  </Text>
                ) : null}
              </View>
            </View>
            {status.state === 'error' && status.error ? <Text style={[styles.dim, { color: C.danger }]}>{status.error}</Text> : null}
            {soon ? (
              <Text style={[styles.dim, { color: C.warning }]}>Le certificat expire bientôt : pense à envoyer le nouveau.</Text>
            ) : null}
            {!status.zsign ? (
              <Text style={[styles.dim, { color: C.warning }]}>
                L’outil de signature n’est pas encore sur le serveur : mets le serveur à jour (Profil → Serveur → Mettre à jour).
              </Text>
            ) : null}
            {status.configured ? (
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Button title="Signer à nouveau" icon="refresh" variant="secondary" style={{ flex: 1 }} loading={busy || working} onPress={resign} />
                <Button title="Retirer" icon="trash-outline" variant="secondary" style={{ flex: 1 }} onPress={remove} />
              </View>
            ) : null}
          </View>
        ) : null}

        <View style={styles.card}>
          <Text style={styles.title}>{status?.configured ? 'Remplacer le certificat' : 'Envoyer le certificat'}</Text>
          <Text style={styles.dim}>Les deux fichiers fournis avec ton certificat FlareStore, et son mot de passe.</Text>
          <FilePick label="Certificat (.p12)" picked={p12} onPress={() => pick(setP12, '.p12')} />
          <FilePick label="Profil (.mobileprovision)" picked={prov} onPress={() => pick(setProv, '.mobileprovision')} />
          <Field
            label="Mot de passe du .p12"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="vide s’il n’y en a pas"
          />
          <Button title="Envoyer au serveur" icon="cloud-upload-outline" disabled={!p12 || !prov} loading={busy} onPress={send} />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function FilePick({ label, picked, onPress }: { label: string; picked: Picked; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={styles.file}>
      <Ionicons name={picked ? 'document-text' : 'document-outline'} size={20} color={picked ? C.accent : C.textDim} />
      <View style={{ flex: 1 }}>
        <Text style={styles.fileLabel}>{label}</Text>
        <Text style={styles.dim} numberOfLines={1}>
          {picked ? picked.name : 'Choisir le fichier'}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={18} color={C.textFaint} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: 14, gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  title: { color: C.text, fontSize: 16, fontWeight: '700' },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  file: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: R.md, backgroundColor: C.surfaceHigh, minHeight: 56 },
  fileLabel: { color: C.text, fontSize: 15, fontWeight: '600' },
});
