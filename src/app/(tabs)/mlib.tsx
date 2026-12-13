// Lumio Musique → Bibliothèque : Albums, Artistes, Playlists, Favoris (onglets en haut), tri des albums, filtre.
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, RefreshControl, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AlbumTile, ArtistTile, MUSIC_BG, MusicEmpty, TrackRow } from '@/components/music-ui';
import { ScreenTitle, SegChip } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { SECONDARY } from '@/constants/type';
import { musicApi, type MusicItem } from '@/lib/music';
import { currentTrack, playTracks, useMusic } from '@/lib/music-player';
import { offlineSize, offlineTracks, useOffline } from '@/lib/music-offline';
import { useSettings } from '@/lib/settings';

type Tab = 'albums' | 'artists' | 'playlists' | 'favorites' | 'offline';
type Sort = 'SortName' | 'DateCreated' | 'ProductionYear';
const norm = (v: string) => v.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

export default function MusicLibrary() {
  const { settings: s } = useSettings();
  const m = useMusic();
  const params = useLocalSearchParams<{ tab?: Tab }>();
  const [tab, setTab] = useState<Tab>(params.tab ?? 'albums');
  const [sort, setSort] = useState<Sort>('SortName');
  const [q, setQ] = useState('');
  const [data, setData] = useState<Partial<Record<Tab, MusicItem[]>>>({});
  const [err, setErr] = useState<string | null>(null);
  const [, bump] = useState(0);
  const off = useOffline();
  const { width } = useWindowDimensions();
  const cols = width > 700 ? 5 : width > 500 ? 4 : 2;
  const size = Math.floor((Math.min(width, 1100) - 32 - (cols - 1) * 14) / cols);

  useEffect(() => {
    if (params.tab) setTab(params.tab);
  }, [params.tab]);

  const load = (t: Tab, force = false) => {
    if (t === 'offline' || !s.jellyfin || (!force && data[t] && t !== 'albums')) return;
    setErr(null);
    const p = t === 'albums' ? musicApi.albums(s, sort) : t === 'artists' ? musicApi.artists(s) : t === 'playlists' ? musicApi.playlists(s) : musicApi.favorites(s);
    p.then((l) => setData((d) => ({ ...d, [t]: l }))).catch((e) => setErr(String(e?.message ?? e)));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => load(tab), [tab, sort, s.jellyfin?.token]);
  // Les albums servent aussi de photo aux artistes qui n'en ont pas
  useEffect(() => {
    if (tab === 'artists' && !data.albums && s.jellyfin) musicApi.albums(s).then((l) => setData((d) => ({ ...d, albums: d.albums ?? l }))).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Artistes : « Orelsan & SDM » est rangé avec Orelsan quand Orelsan a sa propre fiche ; sans photo, la pochette d'un de ses albums
  const artistCover = useMemo(() => {
    const m = new Map<string, MusicItem>();
    for (const a of data.albums ?? []) {
      const k = (a.AlbumArtist ?? '').toLowerCase();
      if (k && !m.has(k) && a.ImageTags?.Primary) m.set(k, a);
    }
    return m;
  }, [data.albums]);
  const list = useMemo(() => {
    let l = tab === 'offline' ? offlineTracks() : (data[tab] ?? []);
    if (tab === 'artists') {
      const names = new Set(l.map((a) => a.Name.toLowerCase()));
      l = l.filter((a) => {
        const parts = a.Name.split(/\s+(?:&|et|x|feat\.?|ft\.?)\s+|\s*,\s*/i).map((x) => x.trim().toLowerCase()).filter(Boolean);
        return parts.length < 2 || !parts.some((x) => names.has(x));
      });
    }
    if (!q.trim()) return l;
    const w = norm(q.trim());
    return l.filter((x) => norm(`${x.Name} ${x.AlbumArtist ?? ''} ${x.Artists?.join(' ') ?? ''}`).includes(w));
    // off : la liste des titres téléchargés change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, tab, q, off.files]);

  const header = (
    <View>
      <ScreenTitle title="Bibliothèque" />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}>
        <SegChip label="Albums" on={tab === 'albums'} onPress={() => setTab('albums')} />
        <SegChip label="Artistes" on={tab === 'artists'} onPress={() => setTab('artists')} />
        <SegChip label="Playlists" on={tab === 'playlists'} onPress={() => setTab('playlists')} />
        <SegChip label="Favoris" icon="heart" on={tab === 'favorites'} onPress={() => setTab('favorites')} />
        <SegChip label="Téléchargés" icon="arrow-down-circle" on={tab === 'offline'} onPress={() => setTab('offline')} />
      </ScrollView>
      <View style={styles.searchRow}>
        <TextInput
          value={q}
          onChangeText={setQ}
          placeholder="Filtrer"
          placeholderTextColor={C.textFaint}
          style={styles.search}
          clearButtonMode="while-editing"
          autoCorrect={false}
        />
      </View>
      {tab === 'albums' ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 16, paddingBottom: 12 }}>
          <SegChip label="A → Z" on={sort === 'SortName'} onPress={() => setSort('SortName')} />
          <SegChip label="Récents" on={sort === 'DateCreated'} onPress={() => setSort('DateCreated')} />
          <SegChip label="Année" on={sort === 'ProductionYear'} onPress={() => setSort('ProductionYear')} />
        </ScrollView>
      ) : (
        <View style={{ height: 12 }} />
      )}
    </View>
  );

  const bottom = TAB_SPACE + (currentTrack(m) ? 70 : 0);
  const empty = tab === 'offline' ? (
    <MusicEmpty icon="arrow-down-circle-outline" text="Rien de téléchargé. Sur un album ou une playlist, appuie sur ⬇︎ pour l'écouter hors ligne." />
  ) : err ? (
    <MusicEmpty icon="alert-circle-outline" text={err} />
  ) : !data[tab] ? (
    <MusicEmpty icon="hourglass-outline" text="Chargement…" />
  ) : (
    <MusicEmpty icon="musical-notes-outline" text={tab === 'favorites' ? "Aucun favori. Appui long sur un titre → « Ajouter aux favoris »." : 'Rien ici pour l’instant.'} />
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: MUSIC_BG }} edges={['top']}>
      {tab === 'favorites' || tab === 'offline' ? (
        <FlatList
          key="tracks"
          data={list}
          keyExtractor={(t) => t.Id}
          ListHeaderComponent={
            <>
              {header}
              {tab === 'offline' && list.length ? (
                <Text style={{ color: SECONDARY, paddingHorizontal: 16, marginBottom: 8 }}>
                  {list.length} titres sur le téléphone · {Math.round(offlineSize() / 1e6)} Mo
                </Text>
              ) : null}
            </>
          }
          ListEmptyComponent={empty}
          contentContainerStyle={{ paddingBottom: bottom }}
          refreshControl={<RefreshControl refreshing={false} onRefresh={() => load(tab, true)} tintColor={C.text} />}
          renderItem={({ item, index }) => (
            <TrackRow s={s} t={item} showArt onChange={() => bump((n) => n + 1)} onPress={() => playTracks(s, list, index, { shuffle: false, from: tab === 'offline' ? 'Téléchargés' : 'Favoris' })} />
          )}
        />
      ) : (
        <FlatList
          key={`grid-${cols}`}
          data={list}
          numColumns={cols}
          keyExtractor={(t) => t.Id}
          ListHeaderComponent={header}
          ListEmptyComponent={empty}
          columnWrapperStyle={{ gap: 14, paddingHorizontal: 16 }}
          contentContainerStyle={{ paddingBottom: bottom, gap: 18 }}
          refreshControl={<RefreshControl refreshing={false} onRefresh={() => load(tab, true)} tintColor={C.text} />}
          renderItem={({ item }) =>
            tab === 'artists' ? (
              <ArtistTile s={s} item={{ ...item, Type: 'MusicArtist' }} size={size} fallback={item.ImageTags?.Primary ? undefined : artistCover.get(item.Name.toLowerCase())} />
            ) : (
              <AlbumTile s={s} item={item} size={size} />
            )
          }
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  searchRow: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 10 },
  search: { backgroundColor: 'rgba(255,255,255,0.1)', color: C.text, borderRadius: 12, paddingHorizontal: 14, minHeight: 44, fontSize: 16 },
});
