// Lumio Musique → Recherche : artistes, albums et titres de la bibliothèque Jellyfin.
// Admin : « Télécharger » cherche l'album sur les sites et le range dans le dossier Musique (Jellyfin l'ajoute ensuite).
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AlbumTile, ArtistTile, MUSIC_BG, MusicEmpty, MusicRow, TrackRow } from '@/components/music-ui';
import { FocusPressable as Pressable } from '@/components/tv';
import { ScreenTitle, SegChip, tap } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { SECONDARY } from '@/constants/type';
import type { AudioJob, AudioResult } from '@/lib/audiobooks';
import { musicApi, musicDl, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { useSettings } from '@/lib/settings';

type Res = { artists: MusicItem[]; albums: MusicItem[]; tracks: MusicItem[] };

export default function MusicSearch() {
  const { settings: s } = useSettings();
  const m = useMusic();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<Res | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || !s.jellyfin) {
      setRes(null);
      return;
    }
    setBusy(true);
    const t = setTimeout(() => {
      musicApi
        .search(s, term)
        .then((r) => (setRes(r), setErr(null)))
        .catch((e) => setErr(String(e?.message ?? e)))
        .finally(() => setBusy(false));
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, s.jellyfin?.token]);

  const nothing = res && !res.artists.length && !res.albums.length && !res.tracks.length;
  const admin = s.jellyfin?.isAdmin === true;
  const [mode, setMode] = useState<'lib' | 'dl'>('lib');

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: MUSIC_BG }} edges={['top']}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: TAB_SPACE + (currentTrack(m) ? 70 : 0) }}>
        <ScreenTitle title="Recherche" />
        {admin ? (
          <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, marginBottom: 10 }}>
            <SegChip label="Ma musique" on={mode === 'lib'} onPress={() => setMode('lib')} />
            <SegChip label="Télécharger" icon="cloud-download-outline" on={mode === 'dl'} onPress={() => setMode('dl')} />
          </View>
        ) : null}
        {mode === 'dl' && admin ? (
          <Download q={q} setQ={setQ} />
        ) : (
          <>
        <View style={{ paddingHorizontal: 16 }}>
          <TextInput
            value={q}
            onChangeText={setQ}
            placeholder="Artiste, album, titre"
            placeholderTextColor={C.textFaint}
            style={styles.search}
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
        </View>
        {err ? (
          <MusicEmpty icon="alert-circle-outline" text={err} />
        ) : !res ? (
          <Text style={styles.hint}>{busy ? 'Recherche…' : 'Tape au moins 2 lettres.'}</Text>
        ) : nothing ? (
          <MusicEmpty icon="search-outline" text={`Rien pour « ${q.trim()} » dans ta musique.`} />
        ) : (
          <>
            {res.artists.length ? (
              <MusicRow title="Artistes">
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {res.artists.map((a) => (
                    <ArtistTile key={a.Id} s={s} item={{ ...a, Type: 'MusicArtist' }} size={100} />
                  ))}
                </ScrollView>
              </MusicRow>
            ) : null}
            {res.albums.length ? (
              <MusicRow title="Albums">
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {res.albums.map((a) => (
                    <AlbumTile key={a.Id} s={s} item={a} size={140} />
                  ))}
                </ScrollView>
              </MusicRow>
            ) : null}
            {res.tracks.length ? (
              <MusicRow title="Titres">
                {res.tracks.map((t, i) => (
                  <TrackRow key={t.Id} s={s} t={t} showArt onPress={() => playTracks(s, res.tracks, i, { shuffle: false, from: `Recherche · ${q.trim()}` })} />
                ))}
              </MusicRow>
            ) : null}
          </>
        )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const mo = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} Go` : b ? `${Math.round(b / 1e6)} Mo` : '');

/** Admin : recherche sur les sites (C411, Tr4ker), téléchargement dans le dossier Musique, et suivi. */
function Download({ q, setQ }: { q: string; setQ: (v: string) => void }) {
  const { settings: s } = useSettings();
  const [results, setResults] = useState<AudioResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [jobs, setJobs] = useState<AudioJob[]>([]);
  const [started, setStarted] = useState<Set<string>>(new Set());

  const refreshJobs = () => musicDl.jobs(s).then((r) => setJobs(r.jobs)).catch(() => {});
  useEffect(() => {
    refreshJobs();
    const t = setInterval(refreshJobs, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const search = () => {
    const term = q.trim();
    if (term.length < 2) return;
    setBusy(true);
    setMsg(null);
    musicDl
      .search(s, term)
      .then((r) => {
        setResults(r.results);
        const down = r.sources.filter((x) => x.state !== 'ok').map((x) => `${x.label} : ${x.message ?? (x.state === 'nokey' ? 'pas de clé' : x.state)}`);
        if (down.length) setMsg(down.join(' · '));
      })
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };
  const get = (r: AudioResult) =>
    musicDl
      .download(s, r.id)
      .then((x) => {
        setStarted((st) => new Set(st).add(r.id));
        refreshJobs();
        Alert.alert('Téléchargement', x.message);
      })
      .catch((e) => Alert.alert('Téléchargement impossible', String(e?.message ?? e)));

  const active = jobs.filter((j) => !['done', 'error', 'cancelled'].includes(j.status));
  return (
    <View>
      <View style={{ paddingHorizontal: 16, flexDirection: 'row', gap: 8 }}>
        <TextInput
          value={q}
          onChangeText={setQ}
          onSubmitEditing={search}
          placeholder="Artiste et album"
          placeholderTextColor={C.textFaint}
          style={[styles.search, { flex: 1 }]}
          autoCorrect={false}
          returnKeyType="search"
        />
        <Pressable onPress={() => (tap(), search())} style={styles.go} accessibilityLabel="Chercher">
          {busy ? <ActivityIndicator color="#000" /> : <Ionicons name="search" size={20} color="#000" />}
        </Pressable>
      </View>
      {msg ? <Text style={[styles.hint, { marginTop: 10, fontSize: 13 }]}>{msg}</Text> : null}
      {active.length ? (
        <MusicRow title="En cours">
          {active.map((j) => (
            <View key={j.id} style={styles.res}>
              <Ionicons name="cloud-download-outline" size={20} color={SECONDARY} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: C.text, fontSize: 15 }}>{j.name}</Text>
                <Text style={{ color: SECONDARY, fontSize: 12 }}>
                  {j.status === 'qbit' ? 'qBittorrent (partage)' : j.size ? `${Math.round((j.done / j.size) * 100)} %` : 'Préparation…'}
                </Text>
              </View>
            </View>
          ))}
        </MusicRow>
      ) : null}
      {results ? (
        results.length ? (
          <MusicRow title="Résultats">
            {results.slice(0, 40).map((r) => (
              <View key={r.id} style={styles.res}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={2} style={{ color: r.close ? C.text : SECONDARY, fontSize: 15 }}>{r.title}</Text>
                  <Text style={{ color: SECONDARY, fontSize: 12, marginTop: 2 }}>
                    {[r.format, mo(r.size), r.seeders != null ? `${r.seeders} sources` : null, r.source].filter(Boolean).join(' · ')}
                  </Text>
                </View>
                <Pressable onPress={() => (tap(), get(r))} disabled={started.has(r.id)} style={[styles.dl, started.has(r.id) && { opacity: 0.4 }]} accessibilityLabel={`Télécharger ${r.title}`}>
                  <Ionicons name={started.has(r.id) ? 'checkmark' : 'download-outline'} size={20} color="#000" />
                </Pressable>
              </View>
            ))}
          </MusicRow>
        ) : (
          <MusicEmpty icon="search-outline" text="Aucun résultat sur les sites." />
        )
      ) : (
        <Text style={styles.hint}>Cherche un artiste et un album, puis appuie sur ⬇︎ : il arrive dans ta musique une fois téléchargé.</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  search: { backgroundColor: 'rgba(255,255,255,0.1)', color: C.text, borderRadius: 12, paddingHorizontal: 14, minHeight: 46, fontSize: 17, marginTop: 4 },
  hint: { color: SECONDARY, textAlign: 'center', marginTop: 40, fontSize: 15, paddingHorizontal: 24 },
  go: { width: 46, height: 46, borderRadius: 12, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  res: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  dl: { width: 44, height: 44, borderRadius: 22, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
});
