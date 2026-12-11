// Lumio Auto : onglet « IPTV » (admin) — mon IPTV (celle du serveur, sur mon compte) et l'abonnement de chaque membre.
// Un abonnement ajouté ici n'est lu que sur le compte du membre : il se connecte à sa Lumio TV avec ses identifiants
// et ses chaînes sont là. Par défaut, ses chaînes passent par le VPN du serveur.
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AutoHeader } from '@/components/auto-admin';
import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button, SegChip, tap } from '@/components/ui';
import { C, R, TAB_SPACE } from '@/constants/theme';
import { serverCall } from '@/lib/chat';
import { useSettings } from '@/lib/settings';

type Src = { id: string; name: string; kind: string; vpn: boolean; managed: boolean; host: string | null; login: string | null };
type Member = { id: string; name: string; me: boolean; admin: boolean; relay: boolean; vpn2?: boolean; sources: Src[] };
type Relay = { configured: boolean; name: string | null; host: string | null; channels: number; error: string | null; playing: { name: string; viewers: number }[]; owner: string | null };
type Resp = { relay: Relay | null; users: Member[] };

export function AutoIptvScreen() {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await serverCall<Resp>(settings, '/api/iptv/accounts'));
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl, settings.jellyfin?.token]);
  useEffect(() => {
    load();
  }, [load]);

  const me = data?.users.find((u) => u.me);
  const others = (data?.users ?? []).filter((u) => !u.me);
  const relay = data?.relay;

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: C.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        contentContainerStyle={{ paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: TAB_SPACE + 20, gap: 14 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={C.text} />}>
        <AutoHeader title="IPTV" sub={data ? `${others.filter((u) => u.sources.some((s) => s.managed)).length} membre(s) avec un abonnement` : null} />
        {/* Retirés de l'écran Live TV : qui regarde et les sources sont ici */}
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title="Qui regarde" icon="people-outline" variant="glass" onPress={() => router.push('/iptv-watch')} style={{ flex: 1 }} />
          <Button title="Mes sources" icon="list-outline" variant="glass" onPress={() => router.push('/live-sources')} style={{ flex: 1 }} />
        </View>

        {!data ? (
          error ? <Text style={[styles.dim, { color: C.danger }]}>{error}</Text> : <ActivityIndicator color={C.text} style={{ marginTop: 40 }} />
        ) : (
          <>
            <Text style={styles.h2}>Mon IPTV</Text>
            <View style={styles.card}>
              {relay?.configured ? (
                <>
                  <View style={styles.row}>
                    <Ionicons name="tv" size={20} color={C.text} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.title}>
                        {relay.name || 'IPTV'} · {relay.host}
                      </Text>
                      <Text style={styles.dim}>
                        {relay.error ? `⚠︎ ${relay.error}` : `${relay.channels.toLocaleString('fr-FR')} chaînes`} · compte {me?.name ?? 'admin'} · par le VPN
                      </Text>
                      {relay.playing.length ? (
                        <Text style={styles.dim}>En cours : {relay.playing.map((x) => `${x.name} (${x.viewers})`).join(', ')}</Text>
                      ) : null}
                    </View>
                  </View>
                  <Text style={styles.faint}>Une seule chaîne à la fois avec ton abonnement : plusieurs appareils peuvent regarder la même.</Text>
                </>
              ) : (
                <Text style={styles.dim}>Pas encore d’IPTV sur le serveur.</Text>
              )}
              <Button title={relay?.configured ? 'Modifier mon IPTV' : 'Ajouter mon IPTV'} icon="create-outline" variant="secondary" onPress={() => router.push('/live-sources' as never)} />
            </View>

            <Text style={styles.h2}>Ajouter l’IPTV d’un membre</Text>
            <AddMemberCard users={others} onChanged={load} />

            <Text style={styles.h2}>Membres</Text>
            <Text style={styles.dim}>
              L’abonnement d’un membre n’est lu que sur son compte. Il se connecte à sa Lumio TV (ou à Lumio) avec ses identifiants, et ses chaînes y sont.
            </Text>
            {others.map((u) => (
              <MemberCard key={u.id} member={u} open={open === u.id} onToggle={() => setOpen(open === u.id ? null : u.id)} onChanged={load} />
            ))}
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

/** Identifiant Jellyfin du membre + identifiants de son abonnement IPTV. */
function AddMemberCard({ users, onChanged }: { users: Member[]; onChanged: () => void }) {
  const { settings } = useSettings();
  const [who, setWho] = useState('');
  const [server, setServer] = useState('');
  const [login, setLogin] = useState('');
  const [pass, setPass] = useState('');
  const [vpn, setVpn] = useState(true);
  const [busy, setBusy] = useState(false);
  const q = who.trim().toLowerCase();
  const match = users.find((u) => u.name.toLowerCase() === q);
  const hints = q && !match ? users.filter((u) => u.name.toLowerCase().includes(q)).slice(0, 4) : [];

  const save = async () => {
    if (!match) {
      Alert.alert('IPTV', who.trim() ? `Aucun compte Jellyfin « ${who.trim()} ».` : 'Entre l’identifiant Jellyfin du membre.');
      return;
    }
    if (!server.trim() || !login.trim()) {
      Alert.alert('IPTV', 'Remplis l’adresse du serveur IPTV et l’identifiant IPTV.');
      return;
    }
    setBusy(true);
    try {
      await serverCall(settings, `/api/iptv/accounts/${match.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: server.trim(), username: login.trim(), password: pass, vpn }),
      });
      toast(`IPTV ajoutée au compte de ${match.name}`);
      setWho('');
      setServer('');
      setLogin('');
      setPass('');
      onChanged();
    } catch (e: any) {
      Alert.alert('IPTV', e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.label}>Compte Jellyfin du membre</Text>
      <TextInput value={who} onChangeText={setWho} placeholder="Identifiant Jellyfin" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} />
      {match ? (
        <Text style={[styles.faint, { color: C.success }]}>✓ Compte trouvé : {match.name}</Text>
      ) : hints.length ? (
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          {hints.map((u) => (
            <SegChip key={u.id} label={u.name} on={false} onPress={() => setWho(u.name)} />
          ))}
        </View>
      ) : null}
      <Text style={styles.faint}>Son mot de passe Jellyfin n’est pas utile : en admin, l’identifiant suffit pour rattacher l’abonnement à son compte.</Text>

      <Text style={[styles.label, { marginTop: 4 }]}>Son abonnement IPTV (Xtream Codes)</Text>
      <TextInput value={server} onChangeText={setServer} placeholder="http://serveur:port" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
      <TextInput value={login} onChangeText={setLogin} placeholder="Identifiant IPTV" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} />
      <TextInput value={pass} onChangeText={setPass} placeholder="Mot de passe IPTV" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} secureTextEntry />
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <SegChip label="Par le VPN du serveur" icon="shield-checkmark-outline" on={vpn} onPress={() => setVpn(true)} />
        <SegChip label="En direct" icon="globe-outline" on={!vpn} onPress={() => setVpn(false)} />
      </View>
      <Button title="Ajouter à son compte" icon="person-add-outline" onPress={save} loading={busy} />
    </View>
  );
}

function MemberCard({ member, open, onToggle, onChanged }: { member: Member; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const { settings } = useSettings();
  const managed = member.sources.find((s) => s.managed);
  const own = member.sources.filter((s) => !s.managed);
  const [kind, setKind] = useState<'xtream' | 'm3u'>('xtream');
  const [server, setServer] = useState('');
  const [login, setLogin] = useState('');
  const [pass, setPass] = useState('');
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [vpn, setVpn] = useState(managed ? managed.vpn : true);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (kind === 'xtream' ? !server.trim() || !login.trim() : !url.trim()) {
      Alert.alert('IPTV', kind === 'xtream' ? 'Remplis l’adresse du serveur et l’identifiant.' : 'Colle le lien de la liste M3U.');
      return;
    }
    setBusy(true);
    try {
      await serverCall(settings, `/api/iptv/accounts/${member.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          kind === 'xtream'
            ? { server: server.trim(), username: login.trim(), password: pass, name: name.trim() || undefined, vpn }
            : { url: url.trim(), name: name.trim() || undefined, vpn },
        ),
      });
      toast(`IPTV de ${member.name} enregistrée`);
      setServer('');
      setLogin('');
      setPass('');
      setUrl('');
      setName('');
      onToggle();
      onChanged();
    } catch (e: any) {
      Alert.alert('IPTV', e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = () =>
    Alert.alert(`Retirer l’IPTV de ${member.name} ?`, 'Ses chaînes disparaîtront de sa Lumio TV.', [
      { text: 'Annuler', style: 'cancel' },
      {
        text: 'Retirer',
        style: 'destructive',
        onPress: async () => {
          try {
            await serverCall(settings, `/api/iptv/accounts/${member.id}`, { method: 'DELETE' });
            toast('IPTV retirée');
            onChanged();
          } catch (e: any) {
            Alert.alert('IPTV', e?.message ?? String(e));
          }
        },
      },
    ]);

  // VPN dédié (gluetun2) : pour un fournisseur qui refuse l'adresse du VPN principal
  const setVpn2 = async (on: boolean) => {
    tap();
    try {
      await serverCall(settings, `/api/iptv/accounts/${member.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vpn2: on }),
      });
      toast(on ? `${member.name} passe par le VPN dédié` : `${member.name} passe par le VPN principal`);
      onChanged();
    } catch (e: any) {
      Alert.alert('IPTV', e?.message ?? String(e));
    }
  };
  const anyVpn = member.sources.some((x) => x.vpn);

  return (
    <View style={styles.card}>
      <Pressable
        onPress={() => {
          tap();
          onToggle();
        }}
        style={styles.row}>
        <View style={styles.avatar}>
          <Text style={styles.avatarTxt}>{member.name.slice(0, 1).toUpperCase()}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>{member.name}</Text>
          <Text style={styles.dim} numberOfLines={2}>
            {managed
              ? `${managed.name} · ${managed.host ?? ''}${managed.login ? ` · ${managed.login}` : ''}${managed.vpn ? ' · par le VPN' : ''}`
              : member.relay
                ? 'A accès à ton IPTV'
                : own.length
                  ? `${own.length} source(s) ajoutée(s) par ${member.name}`
                  : 'Pas d’IPTV'}
          </Text>
        </View>
        <Ionicons name={open ? 'chevron-up' : managed ? 'create-outline' : 'add-circle-outline'} size={20} color={C.textDim} />
      </Pressable>
      {member.sources.length ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            <SegChip label="VPN principal" icon="shield-checkmark-outline" on={!member.vpn2} onPress={() => setVpn2(false)} />
            <SegChip label="VPN dédié" icon="shield-half-outline" on={!!member.vpn2} onPress={() => setVpn2(true)} />
          </View>
          {!anyVpn ? <Text style={styles.faint}>Sa source est « En direct » : le VPN ne sert que si elle passe « Par le VPN du serveur ».</Text> : null}
        </View>
      ) : null}
      {open ? (
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            <SegChip label="Xtream Codes" icon="key-outline" on={kind === 'xtream'} onPress={() => setKind('xtream')} />
            <SegChip label="Lien M3U" icon="list-outline" on={kind === 'm3u'} onPress={() => setKind('m3u')} />
          </View>
          <TextInput value={name} onChangeText={setName} placeholder="Nom (facultatif)" placeholderTextColor={C.textFaint} style={styles.input} />
          {kind === 'xtream' ? (
            <>
              <TextInput value={server} onChangeText={setServer} placeholder="http://serveur:port" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
              <TextInput value={login} onChangeText={setLogin} placeholder="Identifiant" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} />
              <TextInput value={pass} onChangeText={setPass} placeholder="Mot de passe" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} secureTextEntry />
            </>
          ) : (
            <TextInput value={url} onChangeText={setUrl} placeholder="https://…/playlist.m3u" placeholderTextColor={C.textFaint} style={styles.input} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
          )}
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            <SegChip label="Par le VPN du serveur" icon="shield-checkmark-outline" on={vpn} onPress={() => setVpn(true)} />
            <SegChip label="En direct" icon="globe-outline" on={!vpn} onPress={() => setVpn(false)} />
          </View>
          <Text style={styles.faint}>
            {managed ? 'Remplace l’abonnement actuel. ' : ''}Le mot de passe reste sur le serveur : il n’est jamais réaffiché.
          </Text>
          <Button title="Enregistrer" icon="checkmark" onPress={save} loading={busy} />
          {managed ? <Button title="Retirer son IPTV" icon="trash-outline" variant="secondary" onPress={remove} /> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  h2: { color: C.text, fontSize: 18, fontWeight: '700', marginTop: 4 },
  card: { backgroundColor: C.surface, borderRadius: R.lg, padding: 14, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { color: C.text, fontSize: 16, fontWeight: '700' },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  faint: { color: C.textFaint, fontSize: 12, lineHeight: 17 },
  label: { color: C.text, fontSize: 14, fontWeight: '700' },
  input: { backgroundColor: C.surfaceHigh, color: C.text, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  avatarTxt: { color: C.text, fontSize: 17, fontWeight: '700' },
});
