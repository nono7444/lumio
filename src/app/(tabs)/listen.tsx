// Lumio Audio → onglet « Bibliothèque » : « Continuer l'écoute » puis tous les livres (couvertures), tri et filtre.
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { DiscoverRow } from '@/components/discover-row';
import { FocusPressable as Pressable } from '@/components/tv';
import { SafeAreaView } from 'react-native-safe-area-context';

import { bookProgress, Cover, useAudioLibrary } from '@/components/audio-ui';
import { AmbientBackdrop, CoverProgress, DoneMark, Shelf as ShelfRow, ShelfHero, SortButton } from '@/components/shelf-hero';
import { UniverseSwitch } from '@/components/universe-switch';
import { ScreenTitle, SegChip, tap } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';
import { playBook, useAudio } from '@/lib/audio-player';
import { audioUrl, type AudioBook } from '@/lib/audiobooks';
import { useSettings } from '@/lib/settings';

type Sort = 'recent' | 'title' | 'author';
type Filter = 'all' | 'progress' | 'new' | 'done';

const where = (x: AudioBook) => (x.files.length > 1 ? `Chapitre ${(x.progress?.file ?? 0) + 1}/${x.files.length}` : `${Math.round(bookProgress(x) * 100)} %`);
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

export default function ListenRoute() {
  return <Listen />;
}

function Listen() {
  const { settings } = useSettings();
  const { lib, libErr, loading, reload } = useAudioLibrary();
  const a = useAudio();
  const { width } = useWindowDimensions();
  const [sort, setSort] = useState<Sort>('recent');
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const cols = width > 700 ? 5 : width > 500 ? 4 : 3;
  const size = Math.floor((Math.min(width, 1100) - 32 - (cols - 1) * 14) / cols);

  const books = lib?.books ?? [];
  const going = useMemo(
    () =>
      books
        .filter((b) => b.progress && !b.progress.done)
        .sort((x, y) => (y.progress?.at ?? 0) - (x.progress?.at ?? 0))
        .slice(0, 10),
    // a.file / a.playing : la position change pendant l'écoute
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [books, a.book?.id, a.file, a.playing]
  );
  const shown = useMemo(() => {
    let l = books.filter((b) =>
      filter === 'progress' ? b.progress && !b.progress.done : filter === 'new' ? !b.progress : filter === 'done' ? b.progress?.done : true
    );
    if (q.trim()) {
      const w = norm(q.trim());
      l = l.filter((b) => norm(`${b.title} ${b.author ?? ''} ${b.narrator ?? ''}`).includes(w));
    }
    const by = (f: (b: AudioBook) => string) => [...l].sort((x, y) => f(x).localeCompare(f(y), 'fr', { numeric: true }));
    if (sort === 'title') return by((b) => b.title);
    if (sort === 'author') return by((b) => `${b.author ?? '~'} ${b.title}`);
    return [...l].sort((x, y) => y.added.localeCompare(x.added));
  }, [books, filter, q, sort]);
  // Collections : les tomes d'une même série (2 ou plus) réunis en une seule tuile, à la place du plus récent
  const items = useMemo(() => {
    const count = new Map<string, AudioBook[]>();
    for (const b of shown) if (b.series) count.set(b.series.name, [...(count.get(b.series.name) ?? []), b]);
    const done = new Set<string>();
    const out: ({ k: 'b'; b: AudioBook } | { k: 's'; name: string; books: AudioBook[] })[] = [];
    for (const b of shown) {
      const grp = b.series ? count.get(b.series.name) : null;
      if (grp && grp.length >= 2) {
        if (done.has(b.series!.name)) continue;
        done.add(b.series!.name);
        out.push({ k: 's', name: b.series!.name, books: [...grp].sort((x, y) => (x.series!.index ?? 0) - (y.series!.index ?? 0)) });
      } else out.push({ k: 'b', b });
    }
    return out;
  }, [shown]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#14141a' }} edges={['top']}>
      <AmbientBackdrop uri={going[0] ? audioUrl(settings, going[0].cover) : null} fallback={['#3a2418', '#14202a']} />
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE + (a.book ? 70 : 0) }}
        refreshControl={<RefreshControl refreshing={loading && !!lib} onRefresh={() => reload(true)} tintColor={C.text} />}>
        <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
        <ScreenTitle title="Livres audio" />
        {!settings.chatUrl ? (
          <Empty icon="cloud-offline-outline" text="Serveur Lumio non configuré (Profil)." />
        ) : !lib && libErr ? (
          <Empty icon="alert-circle-outline" text={libErr} />
        ) : !lib ? (
          <Empty icon="hourglass-outline" text="Chargement de la bibliothèque…" />
        ) : !books.length ? (
          <Empty
            icon="headset-outline"
            text={
              lib.admin
                ? `Aucun livre audio pour l'instant. Cherche-en dans l'onglet Trouver${lib.dir ? ` (dossier « ${lib.dir.folder} »)` : ''}.`
                : "Aucun livre audio pour l'instant."
            }
          />
        ) : (
          <>
            {going[0] ? (
              <ShelfHero
                
                cover={<Cover book={going[0]} size={120} radius={10} />}
                kicker="À reprendre"
                title={going[0].title}
                sub={[going[0].author, going[0].narrator ? `lu par ${going[0].narrator}` : null].filter(Boolean).join(' · ')}
                progress={bookProgress(going[0])}
                meta={`${where(going[0])} · ${Math.round(bookProgress(going[0]) * 100)} %`}
                action={a.book?.id === going[0].id && a.playing ? 'Pause' : 'Reprendre'}
                playing={a.book?.id === going[0].id && a.playing}
                onAction={() => playBook(settings, going[0])}
                onOpen={() => (tap(), router.push({ pathname: '/audiobook/[id]', params: { id: going[0].id } }))}
              />
            ) : null}
            {going.length > 1 ? (
              <ShelfRow title="Continuer l'écoute">
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {going.slice(1).map((b) => (
                    <Pressable
                      key={b.id}
                      onPress={() => (tap(), router.push({ pathname: '/audiobook/[id]', params: { id: b.id } }))}
                      style={{ width: 140, gap: 6 }}>
                      <View>
                        <Cover book={b} size={140} />
                        <CoverProgress value={bookProgress(b)} />
                        <Pressable
                          onPress={() => (tap(), playBook(settings, b))}
                          style={styles.playOver}
                          accessibilityLabel={`Reprendre ${b.title}`}>
                          <Ionicons name={a.book?.id === b.id && a.playing ? 'pause' : 'play'} size={16} color="#000" />
                        </Pressable>
                      </View>
                      <Text numberOfLines={1} style={styles.t}>
                        {b.title}
                      </Text>
                      <Text numberOfLines={1} style={styles.s}>
                        {where(b)}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </ShelfRow>
            ) : null}

            <DiscoverRow kind="audio" title="Top livres audio" admin={Boolean(lib.admin)} />
            <Text style={styles.h}>
              Tous les livres <Text style={{ color: C.textFaint }}>· {books.length}</Text>
            </Text>
            <View style={styles.searchBox}>
              <Ionicons name="search" size={16} color={C.textDim} />
              <TextInput
                value={q}
                onChangeText={setQ}
                placeholder="Titre, auteur, narrateur"
                placeholderTextColor={C.textFaint}
                style={styles.search}
                returnKeyType="search"
              />
            </View>
            <View style={styles.toolRow}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={{ paddingLeft: 16, paddingRight: 8, gap: 8 }}>
              <SegChip label="Tous" on={filter === 'all'} onPress={() => setFilter('all')} />
              <SegChip label="En cours" on={filter === 'progress'} onPress={() => setFilter('progress')} />
              <SegChip label="Pas commencés" on={filter === 'new'} onPress={() => setFilter('new')} />
              <SegChip label="Terminés" on={filter === 'done'} onPress={() => setFilter('done')} />
            </ScrollView>
              <SortButton value={sort} onChange={setSort} />
            </View>
            <View style={[styles.grid, { columnGap: 14, rowGap: 20 }]}>
              {items.map((it) => {
                if (it.k === 's') {
                  const fin = it.books.filter((b) => b.progress?.done).length;
                  const cw = size - 8;
                  return (
                    <Pressable
                      key={`s-${it.name}`}
                      onPress={() => (tap(), router.push({ pathname: '/audio-collection', params: { name: it.name } }))}
                      style={{ width: size, gap: 5 }}
                      accessibilityLabel={`Collection ${it.name}, ${it.books.length} livres`}>
                      <View style={{ width: size, height: cw + 8 }}>
                        <View style={[styles.stack, { left: 8, top: 0, width: cw, height: cw }]} />
                        <View style={[styles.stack, { left: 4, top: 4, width: cw, height: cw, opacity: 0.8 }]} />
                        <View style={{ position: 'absolute', left: 0, top: 8 }}>
                          <Cover book={it.books[0]} size={cw} />
                        </View>
                        <View style={styles.count}>
                          <Ionicons name="albums" size={11} color="#000" />
                          <Text style={styles.countText}>{it.books.length}</Text>
                        </View>
                      </View>
                      <Text numberOfLines={2} style={styles.t}>
                        {it.name}
                      </Text>
                      <Text numberOfLines={1} style={styles.s}>
                        {fin ? `${fin}/${it.books.length} écoutés` : `${it.books.length} livres`}
                        {it.books[0].author ? ` · ${it.books[0].author}` : ''}
                      </Text>
                    </Pressable>
                  );
                }
                const b = it.b;
                const pr = bookProgress(b);
                return (
                  <Pressable
                    key={b.id}
                    onPress={() => (tap(), router.push({ pathname: '/audiobook/[id]', params: { id: b.id } }))}
                    style={{ width: size, gap: 5 }}>
                    <View>
                      <Cover book={b} size={size} />
                      {b.progress?.done ? <DoneMark /> : <CoverProgress value={pr} />}
                    </View>
                    <Text numberOfLines={2} style={styles.t}>
                      {b.title}
                    </Text>
                    <Text numberOfLines={1} style={styles.s}>
                      {[b.author, b.files.length > 1 ? `${b.files.length} parties` : null].filter(Boolean).join(' · ') || ' '}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {!shown.length ? <Empty icon="filter-outline" text="Aucun livre ne correspond." /> : null}
            {lib.downloading ? (
              <Text style={[styles.s, { textAlign: 'center', marginTop: 18 }]}>
                {lib.downloading} livre{lib.downloading > 1 ? 's' : ''} en cours de téléchargement…
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function Empty({ icon, text }: { icon: keyof typeof Ionicons.glyphMap; text: string }) {
  return (
    <View style={{ alignItems: 'center', padding: 40, gap: 12 }}>
      <Ionicons name={icon} size={40} color={C.textFaint} />
      <Text style={{ color: C.textDim, textAlign: 'center', fontSize: 15 }}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  h: { ...T.title2, color: C.text, paddingHorizontal: 16, marginBottom: 10 },
  t: { ...T.posterTitle, color: C.text },
  s: { ...T.caption, color: SECONDARY },
  toolRow: { flexDirection: 'row', alignItems: 'center', paddingRight: 16, marginBottom: 14 },
  stack: { position: 'absolute', borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.18)' },
  count: { position: 'absolute', right: 14, bottom: 6, flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#fff', paddingHorizontal: 8, height: 22, borderRadius: 11 },
  countText: { color: '#000', fontSize: 12, fontWeight: '700' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16 },
  playOver: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: C.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  done: { position: 'absolute', right: 6, top: 6, width: 22, height: 22, borderRadius: 11, backgroundColor: C.success, alignItems: 'center', justifyContent: 'center' },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 12,
    height: 40,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  search: { flex: 1, color: C.text, fontSize: 15 },
});
