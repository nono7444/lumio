// Lumio Livres → onglet « Bibliothèque » : « Continuer la lecture », puis tous les livres (couvertures), recherche,
// filtres (en cours, non lus, terminés), type (livres, BD / mangas, PDF) et tri.
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BookCover, ReadBar } from '@/components/ebook-ui';
import { AmbientBackdrop, CoverProgress, DoneMark, Shelf as ShelfRow, ShelfHero, SortButton } from '@/components/shelf-hero';
import { FocusPressable as Pressable } from '@/components/tv';
import { UniverseSwitch } from '@/components/universe-switch';
import { ScreenTitle, SegChip, tap } from '@/components/ui';
import { C, TAB_SPACE } from '@/constants/theme';
import { SECONDARY, T } from '@/constants/type';
import { ebookApi, fileUrl, groupSeries, loadEbooks, mo, rememberSeries, useEbooks, type Ebook, type Series } from '@/lib/ebooks';
import { useBookCategories } from '@/lib/book-categories';
import { useSettings } from '@/lib/settings';

type Sort = 'recent' | 'title' | 'author';
type Filter = 'all' | 'progress' | 'new' | 'done';
type Kind = 'manga' | 'bd';
/** Type affiché d'un livre : livre, manga, BD ou PDF */
// Univers Livres = mangas et BD seulement (pas de romans) ; jamais mélangés : un type affiché à la fois
const kindOfBook = (b: Ebook): Kind | null => (b.format === 'bd' ? (b.comic === 'bd' ? 'bd' : 'manga') : null);
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const open = (b: Ebook) => (tap(), router.push({ pathname: '/ebook/[id]', params: { id: b.id } }));
const read = (b: Ebook) => (tap(), router.push({ pathname: '/reader', params: { id: b.id } }));

/** Admin : ranger une collection (ou un tome seul) dans Mangas ou dans BD */
function askKind(settings: Parameters<typeof ebookApi.setComic>[0], name: string, titles: string[], now: Kind) {
  tap();
  const set = (k: Kind) =>
    ebookApi
      .setComic(settings, name, k, titles)
      .then(() => loadEbooks(settings))
      .catch((e) => Alert.alert('Livres', e?.message ?? String(e)));
  Alert.alert(name, `Actuellement dans ${now === 'manga' ? 'Mangas' : 'BD'}.`, [
    { text: 'Annuler', style: 'cancel' },
    { text: now === 'manga' ? 'Ranger dans BD' : 'Ranger dans Mangas', onPress: () => set(now === 'manga' ? 'bd' : 'manga') },
  ]);
}

export default function ShelfRoute() {
  return <Shelf />;
}

function Shelf() {
  const { settings } = useSettings();
  const { lib, libErr, loading, reload } = useEbooks();
  const { width } = useWindowDimensions();
  const [sort, setSort] = useState<Sort>('recent');
  const [filter, setFilter] = useState<Filter>('all');
  const [kind, setKind] = useState<Kind>('manga');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<string | null>(null);
  const cats = useBookCategories();
  const cols = width > 700 ? 5 : width > 500 ? 4 : 3;
  const w = Math.floor((Math.min(width, 1100) - 32 - (cols - 1) * 14) / cols);

  const allBooks = useMemo(() => (lib?.books ?? []).filter((b) => kindOfBook(b)), [lib]);
  const books = useMemo(() => allBooks.filter((b) => kindOfBook(b) === kind), [allBooks, kind]);
  const count = (k: Kind) => allBooks.filter((b) => kindOfBook(b) === k).length;
  const going = useMemo(
    () =>
      books
        .filter((b) => b.progress && !b.progress.done)
        .sort((x, y) => (y.progress?.at ?? 0) - (x.progress?.at ?? 0))
        .slice(0, 10),
    [books]
  );
  const shown = useMemo(() => {
    let l = books.filter(
      (b) =>
        (filter === 'progress' ? b.progress && !b.progress.done : filter === 'new' ? !b.progress : filter === 'done' ? b.progress?.done : true)
    );
    if (cat) {
      // Catégorie : les tomes rangés dedans, et ceux des collections rangées dedans
      const inCat = (id: string) => (cats.map[id] ?? []).includes(cat);
      const keyOf = new Map<string, string>();
      for (const sr of groupSeries(books).series) for (const b of sr.books) keyOf.set(b.id, sr.key);
      l = l.filter((b) => inCat(b.id) || (keyOf.has(b.id) && inCat(keyOf.get(b.id)!)));
    }
    if (q.trim()) {
      const w2 = norm(q.trim());
      l = l.filter((b) => norm(`${b.title} ${b.author ?? ''} ${b.folder}`).includes(w2));
    }
    const by = (f: (b: Ebook) => string) => [...l].sort((x, y) => f(x).localeCompare(f(y), 'fr', { numeric: true }));
    if (sort === 'title') return by((b) => b.title);
    if (sort === 'author') return by((b) => `${b.author ?? '~'} ${b.title}`);
    return l;
  }, [books, filter, kind, q, sort, cat, cats]);
  // Collections : une seule carte par série, à la place de son premier tome dans la liste
  const items = useMemo(() => {
    const { series } = groupSeries(shown);
    rememberSeries(groupSeries(books).series);
    const of = new Map<string, Series>();
    for (const sr of series) for (const b of sr.books) of.set(b.id, sr);
    const out: ({ t: 'book'; b: Ebook } | { t: 'series'; s: Series })[] = [];
    const seen = new Set<string>();
    for (const b of shown) {
      const sr = of.get(b.id);
      if (!sr) out.push({ t: 'book', b });
      else if (!seen.has(sr.key)) {
        seen.add(sr.key);
        out.push({ t: 'series', s: sr });
      }
    }
    return out;
  }, [shown, books]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#14141a' }} edges={['top']}>
      <AmbientBackdrop uri={going[0] ? fileUrl(settings, going[0], 'cover') : null} />
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE }}
        refreshControl={<RefreshControl refreshing={false} onRefresh={reload} tintColor={C.text} />}>
        <UniverseSwitch style={{ marginLeft: 16, marginTop: 8 }} />
        <ScreenTitle
          title="Livres"
          right={
            lib?.admin ? (
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable onPress={() => (tap(), router.push('/book-downloads'))} hitSlop={8} accessibilityLabel="Téléchargements" style={styles.autoBtn}>
                  <Ionicons name="cloud-download-outline" size={20} color={lib.downloading ? C.info : C.text} />
                  {lib.downloading ? (
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{lib.downloading}</Text>
                    </View>
                  ) : null}
                </Pressable>
                <Pressable onPress={() => (tap(), router.push('/books-auto'))} hitSlop={8} accessibilityLabel="Séries à compléter" style={styles.autoBtn}>
                  <Ionicons name="sparkles-outline" size={20} color={C.text} />
                </Pressable>
              </View>
            ) : undefined
          }
        />
        {/* Mangas ou BD : jamais mélangés */}
        <View style={styles.switch}>
          {(['manga', 'bd'] as const).map((k) => (
            <Pressable key={k} onPress={() => (tap(), setKind(k))} style={[styles.switchBtn, kind === k ? styles.switchOn : null]}>
              <Ionicons name={k === 'manga' ? 'flash' : 'images'} size={16} color={kind === k ? '#000' : C.text} />
              <Text style={[styles.switchText, kind === k ? { color: '#000' } : null]}>
                {k === 'manga' ? 'Mangas' : 'BD'} · {count(k)}
              </Text>
            </Pressable>
          ))}
        </View>
        {!settings.chatUrl ? (
          <Empty icon="cloud-offline-outline" text="Serveur Lumio non configuré (Profil)." />
        ) : !lib && libErr ? (
          <Empty icon="alert-circle-outline" text={libErr} />
        ) : !lib ? (
          <Empty icon="hourglass-outline" text="Chargement de la bibliothèque…" />
        ) : !books.length ? (
          <Empty
            icon="library-outline"
            text={`${kind === 'manga' ? 'Aucun manga' : 'Aucune BD'} pour l'instant.${lib.admin ? ' Cherche dans Trouver, ou pioche dans le Top.' : ''}${kind === 'bd' && count('manga') ? ' (Une série mal rangée ? Ouvre-la dans Mangas et choisis « Ranger dans : BD ».)' : ''}`}
          />
        ) : (
          <>

            {going[0] ? (
              <ShelfHero
                
                cover={<BookCover book={going[0]} width={104} radius={8} />}
                kicker="À reprendre"
                title={going[0].title}
                sub={going[0].author}
                progress={going[0].progress?.pct ?? 0}
                meta={`${Math.round((going[0].progress?.pct ?? 0) * 100)} % lu`}
                action="Reprendre"
                onAction={() => read(going[0])}
                onOpen={() => open(going[0])}
              />
            ) : null}
            {going.length > 1 ? (
              <ShelfRow title="Continuer la lecture">
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}>
                  {going.slice(1).map((b) => (
                    <Pressable key={b.id} onPress={() => read(b)} onLongPress={() => open(b)} style={{ width: 112, gap: 6 }}>
                      <View>
                        <BookCover book={b} width={112} />
                        <CoverProgress value={b.progress?.pct ?? 0} />
                      </View>
                      <Text numberOfLines={1} style={styles.t}>
                        {b.title}
                      </Text>
                      <Text numberOfLines={1} style={styles.s}>
                        {Math.round((b.progress?.pct ?? 0) * 100)} %
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </ShelfRow>
            ) : null}

            <Text style={styles.h}>
              {kind === 'manga' ? 'Tous les mangas' : 'Toutes les BD'} <Text style={{ color: C.textFaint }}>· {books.length}</Text>
            </Text>
            {lib.admin ? <Text style={[styles.s, { paddingHorizontal: 16, marginTop: -6, marginBottom: 10 }]}>Appui long sur une collection pour la ranger dans {kind === 'manga' ? 'BD' : 'Mangas'}.</Text> : null}
            <View style={styles.searchBox}>
              <Ionicons name="search" size={16} color={C.textDim} />
              <TextInput
                value={q}
                onChangeText={setQ}
                placeholder="Titre, auteur, série"
                placeholderTextColor={C.textFaint}
                style={styles.search}
                returnKeyType="search"
              />
            </View>
            <View style={styles.toolRow}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={styles.chips}>
              <SegChip label="Tous" on={filter === 'all'} onPress={() => setFilter('all')} />
              <SegChip label="En cours" on={filter === 'progress'} onPress={() => setFilter('progress')} />
              <SegChip label="Non lus" on={filter === 'new'} onPress={() => setFilter('new')} />
              <SegChip label="Terminés" on={filter === 'done'} onPress={() => setFilter('done')} />
              {cats.cats.map((c) => (
                <SegChip key={c} label={c} on={cat === c} onPress={() => setCat(cat === c ? null : c)} />
              ))}
            </ScrollView>
              <SortButton value={sort} onChange={setSort} />
            </View>
            <View style={[styles.grid, { columnGap: 14, rowGap: 20 }]}>
              {items.map((it) =>
                it.t === 'series' ? (
                  <SeriesCard key={`s-${it.s.key}`} s={it.s} w={w} onLong={lib.admin ? () => askKind(settings, it.s.name, it.s.books.map((b) => b.title), kind) : undefined} />
                ) : (
                  <BookCard key={it.b.id} b={it.b} w={w} onLong={lib.admin ? () => askKind(settings, it.b.title, [it.b.title], kind) : undefined} />
                )
              )}
            </View>
            {!shown.length ? <Empty icon="filter-outline" text="Aucun livre ne correspond." /> : null}
            {lib.tidying ? (
              <Text style={[styles.s, { textAlign: 'center', marginTop: 18 }]}>Rangement des derniers téléchargements (packs, BD)… tire vers le bas dans un moment.</Text>
            ) : null}
            {lib.admin && lib.unread?.length ? (
              <View style={styles.unread}>
                <Text style={styles.t}>Fichiers que la liseuse ne sait pas ouvrir</Text>
                <Text style={styles.s}>Ils sont dans le dossier « {lib.dir?.folder} » mais ne sont ni EPUB, ni PDF, ni CBZ (archive protégée par mot de passe, format inconnu…).</Text>
                {lib.unread.map((u) => (
                  <Text key={u.name} numberOfLines={2} style={styles.s}>
                    • {u.name} · {mo(u.size)}
                  </Text>
                ))}
              </View>
            ) : null}
            {lib.downloading ? (
              <Text onPress={() => router.push('/book-downloads')} style={[styles.s, { textAlign: 'center', marginTop: 18, color: C.info }]}>
                {lib.downloading} livre{lib.downloading > 1 ? 's' : ''} en cours de téléchargement…
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function BookCard({ b, w, onLong }: { b: Ebook; w: number; onLong?: () => void }) {
  const pr = b.progress?.pct ?? 0;
  return (
    <Pressable onPress={() => open(b)} onLongPress={onLong} style={{ width: w, gap: 5 }}>
      <View>
        <BookCover book={b} width={w} />
        {b.progress?.done ? <DoneMark /> : <CoverProgress value={pr} />}
      </View>
      <Text numberOfLines={2} style={styles.t}>
        {b.title}
      </Text>
      {b.author ? (
        <Text numberOfLines={1} style={styles.s}>
          {b.author}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** Collection : couverture du 1er tome, posée sur une pile, avec le nombre de tomes. */
function SeriesCard({ s, w, onLong }: { s: Series; w: number; onLong?: () => void }) {
  const read = s.books.filter((b) => b.progress?.done).length;
  const going = s.books.some((b) => b.progress && !b.progress.done);
  const cw = w - 8;
  return (
    <Pressable onPress={() => (tap(), router.push({ pathname: '/series/[key]', params: { key: s.key } }))} onLongPress={onLong} style={{ width: w, gap: 5 }}>
      <View style={{ width: w, height: Math.round(cw * 1.5) + 8 }}>
        <View style={[styles.stack, { left: 8, top: 0, width: cw, height: Math.round(cw * 1.5) }]} />
        <View style={[styles.stack, { left: 4, top: 4, width: cw, height: Math.round(cw * 1.5), opacity: 0.8 }]} />
        <View style={{ position: 'absolute', left: 0, top: 8 }}>
          <BookCover book={s.books[0]} width={cw} />
        </View>
        <View style={styles.count}>
          <Ionicons name="albums" size={11} color="#000" />
          <Text style={styles.countText}>{s.books.length}</Text>
        </View>
      </View>
      {going || read ? <ReadBar value={read / s.books.length} /> : null}
      <Text numberOfLines={2} style={styles.t}>
        {s.name}
      </Text>
      <Text numberOfLines={1} style={styles.s}>
        {read ? `${read}/${s.books.length} lus` : `${s.books.length} tomes`}
      </Text>
    </Pressable>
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
  switch: { flexDirection: 'row', gap: 6, marginHorizontal: 16, marginBottom: 16, padding: 4, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.1)' },
  switchBtn: { flex: 1, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', paddingVertical: 10, borderRadius: 10 },
  switchOn: { backgroundColor: C.text },
  switchText: { color: C.text, fontWeight: '700', fontSize: 15 },
  badge: { position: 'absolute', top: -3, right: -3, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: C.info, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  autoBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center' },
  h: { ...T.title2, color: C.text, paddingHorizontal: 16, marginBottom: 10 },
  t: { ...T.posterTitle, color: C.text },
  s: { ...T.caption, color: SECONDARY },
  grid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16 },
  chips: { paddingLeft: 16, paddingRight: 8, gap: 8 },
  toolRow: { flexDirection: 'row', alignItems: 'center', paddingRight: 16, marginBottom: 14 },
  done: { position: 'absolute', right: 6, top: 6, width: 22, height: 22, borderRadius: 11, backgroundColor: C.success, alignItems: 'center', justifyContent: 'center' },
  unread: { margin: 16, marginTop: 20, padding: 14, borderRadius: 14, backgroundColor: C.surface, gap: 6 },
  stack: { position: 'absolute', borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.14)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.2)' },
  count: { position: 'absolute', right: 12, bottom: 6, flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 7, height: 22, borderRadius: 11, backgroundColor: '#fff' },
  countText: { color: '#000', fontWeight: '700', fontSize: 12 },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginBottom: 10, paddingHorizontal: 12, height: 40, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.12)' },
  search: { flex: 1, color: C.text, fontSize: 15 },
});
