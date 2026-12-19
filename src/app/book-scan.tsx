// Scanner un tome (admin) : série existante (ouverte depuis sa collection) ou nouvelle série (depuis l'onglet Livres).
// Le scanner du téléphone recadre chaque page, l'envoi continue téléphone verrouillé et le serveur crée le CBZ.
import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { toast } from '@/components/toast';
import { FocusPressable as Pressable } from '@/components/tv';
import { Button, ScreenTitle, tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { scanPages, scanStatus, sendTome } from '@/lib/book-scan';
import { groupSeries, loadEbooks, tomeOf, useEbooks } from '@/lib/ebooks';
import { useSettings } from '@/lib/settings';

export default function BookScan() {
  const p = useLocalSearchParams<{ series?: string; folder?: string; tome?: string }>();
  const { lib } = useEbooks();
  const { settings } = useSettings();
  const fixed = Boolean(p.series);
  const [name, setName] = useState(p.series ?? '');
  const [kind, setKind] = useState<'manga' | 'bd'>('manga');
  const [tome, setTome] = useState(Math.max(0, Number(p.tome) || 1));
  const [msg, setMsg] = useState<string | null>(null);

  // Série déjà présente (même nom) : on range le tome avec elle, sinon dossier « Mangas » ou « BD » du serveur
  const series = useMemo(() => {
    const n = name.trim().toLowerCase();
    return n && lib ? groupSeries(lib.books).series.find((x) => x.name.toLowerCase() === n) ?? null : null;
  }, [lib, name]);
  const have = new Set((series?.books ?? []).map((b) => tomeOf(b)).filter((x): x is number => x != null));
  const topFolder = (k: 'manga' | 'bd') => {
    const b = lib?.books.find((x) => x.format === 'bd' && (x.comic ?? 'manga') === k && x.folder);
    return b ? b.folder.split('/')[0] : k === 'manga' ? 'Mangas' : 'BD';
  };
  const folder = p.folder ?? series?.books[0]?.folder ?? `${topFolder(kind)}/${name.trim()}`;

  const start = async () => {
    const title = (series?.name ?? name).trim();
    if (!title) return toast('Donne le nom de la série', 'error');
    if (have.has(tome)) return toast(`Le tome ${tome} est déjà là`, 'error');
    try {
      const pages = await scanPages();
      if (!pages) return;
      setMsg(`Envoi de ${pages.length} pages…`);
      toast('Envoi lancé : tu peux verrouiller ton téléphone, le tome se crée tout seul sur le serveur');
      const job = await sendTome(settings, { folder, series: title, tome, pages }, (n, t) => setMsg(`Envoi : ${n} / ${t} pages`));
      setMsg('Création du tome…');
      for (let i = 0; i < 60; i++) {
        const st = await scanStatus(settings, job.id).catch(() => null);
        if (st?.state === 'done') {
          toast(`${title} — tome ${tome} ajouté (${st.total} pages)`);
          await loadEbooks(settings).catch(() => {});
          router.back();
          return;
        }
        if (st?.state === 'error') throw new Error(st.error ?? 'Création du tome impossible');
        await new Promise((r) => setTimeout(r, 2000));
      }
      toast('Le tome arrive : il apparaîtra dans quelques instants');
    } catch (e) {
      toast((e as Error)?.message ?? String(e), 'error');
    } finally {
      setMsg(null);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top']}>
      <ScreenTitle title="Scanner un tome" onBack={() => router.back()} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          <Text style={styles.label}>Série</Text>
          {fixed ? (
            <Text style={styles.fixed}>{name}</Text>
          ) : (
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="Ex. One Piece"
              placeholderTextColor={C.textFaint}
              style={styles.input}
              autoCorrect={false}
              returnKeyType="done"
            />
          )}
          {!fixed && series ? <Text style={styles.hint}>Déjà dans ta bibliothèque : le tome sera rangé avec les {series.books.length} autres.</Text> : null}

          {!fixed && !series ? (
            <>
              <Text style={styles.label}>Rangé dans</Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                {(['manga', 'bd'] as const).map((k) => (
                  <Pressable key={k} onPress={() => (tap(), setKind(k))} style={[styles.chip, kind === k ? styles.chipOn : null]}>
                    <Text style={[styles.chipText, kind === k ? { color: '#000' } : null]}>{k === 'manga' ? 'Mangas' : 'BD'}</Text>
                  </Pressable>
                ))}
              </View>
            </>
          ) : null}

          <Text style={styles.label}>Tome</Text>
          <View style={styles.row}>
            <Pressable onPress={() => (tap(), setTome(Math.max(0, tome - 1)))} hitSlop={10} style={styles.stepper} accessibilityLabel="Tome précédent">
              <Ionicons name="remove" size={22} color={C.text} />
            </Pressable>
            <Text style={styles.tome}>{tome}</Text>
            <Pressable onPress={() => (tap(), setTome(tome + 1))} hitSlop={10} style={styles.stepper} accessibilityLabel="Tome suivant">
              <Ionicons name="add" size={22} color={C.text} />
            </Pressable>
          </View>
          {have.has(tome) ? <Text style={[styles.hint, { color: C.danger }]}>Ce tome est déjà sur le serveur.</Text> : null}

          <View style={{ marginTop: 18 }}>
            <Button title={msg ?? 'Scanner les pages'} icon="camera-outline" loading={Boolean(msg)} disabled={Boolean(msg) || !name.trim()} onPress={start} />
          </View>
          <Text style={styles.hint}>
            Pose le livre bien à plat. Le scanner repère et redresse chaque page tout seul : tourne la page et il enchaîne. Une fois validé, tu peux verrouiller ton téléphone pendant l’envoi.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  body: { padding: 16, gap: 10, paddingBottom: 60 },
  label: { color: C.textDim, fontSize: 13, fontWeight: '700', marginTop: 8 },
  fixed: { color: C.text, fontSize: 20, fontWeight: '700' },
  input: { color: C.text, fontSize: 17, backgroundColor: C.surfaceHigh, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  hint: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  tome: { color: C.text, fontSize: 28, fontWeight: '800', minWidth: 56, textAlign: 'center' },
  stepper: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  chip: { paddingHorizontal: 16, height: 40, borderRadius: 20, justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  chipOn: { backgroundColor: C.text },
  chipText: { color: C.text, fontSize: 15, fontWeight: '700' },
});
