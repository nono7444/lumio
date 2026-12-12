// Lumio → univers Twitch → Parcourir, façon appli Twitch : recherche (avec l'historique), puis
// « Catégories » (jaquettes et spectateurs) et « Chaînes live » (lives du moment, filtrés par catégorie).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { FocusPressable as Pressable } from '@/components/tv';
import { CategoryTile, Empty, LiveRow, TW_BG, TW_FALLBACK, TW_SURFACE, TwTabs } from '@/components/twitch-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { tap } from '@/components/ui';
import { TAB_SPACE } from '@/constants/theme';
import { SECONDARY } from '@/constants/type';
import { useSettings } from '@/lib/settings';
import { twitchApi, type TwitchGame, type TwitchLive } from '@/lib/twitch';
import { playTwitchLive, TWITCH_SOFT } from '@/lib/twitch-play';

const HKEY = 'lumio:twitch-recherches';
type Tab = 'cats' | 'live';

export default function TwitchBrowse() {
  const { settings } = useSettings();
  const { width } = useWindowDimensions();
  const [q, setQ] = useState('');
  const [focused, setFocused] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [tab, setTab] = useState<Tab>('cats');
  const [games, setGames] = useState<TwitchGame[] | null>(null);
  const [game, setGame] = useState<string | null>(null);
  const [frOnly, setFrOnly] = useState(true);
  const [lives, setLives] = useState<TwitchLive[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    AsyncStorage.getItem(HKEY)
      .then((v) => v && setHistory(JSON.parse(v)))
      .catch(() => {});
    twitchApi
      .games(settings)
      .then((r) => setGames(r.games))
      .catch((e) => (setErr(e instanceof Error ? e.message : String(e)), setGames([])));
  }, [settings]);
  useEffect(() => {
    if (tab !== 'live') return;
    setLives(null);
    twitchApi
      .browse(settings, { fr: frOnly, game: game ?? undefined })
      .then((r) => setLives(r.lives))
      .catch((e) => (setErr(e instanceof Error ? e.message : String(e)), setLives([])));
  }, [tab, game, frOnly, settings]);

  const remember = (term: string) => {
    const next = [term, ...history.filter((h) => h.toLowerCase() !== term.toLowerCase())].slice(0, 8);
    setHistory(next);
    AsyncStorage.setItem(HKEY, JSON.stringify(next)).catch(() => {});
  };
  const forget = (term: string) => {
    tap();
    const next = history.filter((h) => h !== term);
    setHistory(next);
    AsyncStorage.setItem(HKEY, JSON.stringify(next)).catch(() => {});
  };
  // Une recherche = le nom d'une chaîne : on lance son live
  const openChannel = async (term: string) => {
    const login = term.trim().toLowerCase().replace(/^@/, '').replace(/\s+/g, '');
    if (!login) return;
    tap();
    remember(term.trim());
    setBusy(login);
    await playTwitchLive(settings, { login, name: term.trim(), title: '' });
    setBusy(null);
  };
  const live = async (l: TwitchLive) => {
    tap();
    setBusy(l.login);
    await playTwitchLive(settings, l);
    setBusy(null);
  };

  const term = q.trim().toLowerCase();
  const matching = useMemo(() => (term ? (games ?? []).filter((g) => g.label.toLowerCase().includes(term) || g.name.toLowerCase().includes(term)) : []), [games, term]);
  const label = (name: string | null) => (name ? games?.find((g) => g.name === name)?.label ?? name : null);
  const cols = width > 700 ? 5 : 3;
  const tile = Math.floor((Math.min(width, 1100) - 32 - (cols - 1) * 12) / cols);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: TW_BG }} edges={['top']}>
      <AmbientBackdrop uri={games?.[0]?.box ?? null} fallback={TW_FALLBACK} />
      <View style={s.searchRow}>
        <Ionicons name="search" size={26} color="#fff" />
        <TextInput
          value={q}
          onChangeText={setQ}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onSubmitEditing={() => openChannel(q)}
          placeholder="Rechercher"
          placeholderTextColor="rgba(235,235,245,0.45)"
          returnKeyType="search"
          autoCapitalize="none"
          autoCorrect={false}
          style={s.input}
        />
      </View>
      <ScrollView contentContainerStyle={{ paddingBottom: TAB_SPACE }} keyboardShouldPersistTaps="handled">
        {term ? (
          <>
            <Pressable onPress={() => openChannel(q)} style={s.hist} accessibilityLabel={`Regarder la chaîne ${q.trim()}`}>
              {busy === term.replace(/\s+/g, '') ? <ActivityIndicator color="#fff" /> : <Ionicons name="play-circle-outline" size={30} color={TWITCH_SOFT} />}
              <Text style={s.histText} numberOfLines={1}>
                Regarder la chaîne « {q.trim()} »
              </Text>
            </Pressable>
            {matching.map((g) => (
              <Pressable
                key={g.name}
                onPress={() => (tap(), remember(g.label), setGame(g.name), setTab('live'), setQ(''))}
                style={s.hist}
                accessibilityLabel={`Catégorie ${g.label}`}>
                <Ionicons name="game-controller-outline" size={28} color={SECONDARY} />
                <Text style={s.histText} numberOfLines={1}>
                  {g.label}
                </Text>
              </Pressable>
            ))}
          </>
        ) : (
          history.slice(0, focused ? 8 : 3).map((h) => (
            <View key={h} style={s.hist}>
              <Pressable onPress={() => (setQ(h), openChannel(h))} style={{ flexDirection: 'row', alignItems: 'center', gap: 18, flex: 1 }} accessibilityLabel={`Rechercher ${h}`}>
                <Ionicons name="time-outline" size={30} color={SECONDARY} />
                <Text style={s.histText} numberOfLines={1}>
                  {h}
                </Text>
              </Pressable>
              <Pressable onPress={() => forget(h)} hitSlop={12} accessibilityLabel={`Effacer ${h}`}>
                <Ionicons name="close" size={22} color={SECONDARY} />
              </Pressable>
            </View>
          ))
        )}

        <View style={{ marginTop: 12 }}>
          <TwTabs
            accent
            tabs={[
              { id: 'cats', label: 'Catégories' },
              { id: 'live', label: 'Chaînes live' },
            ]}
            value={tab}
            onChange={setTab}
            right={
              <Pressable onPress={() => (tap(), setFrOnly((x) => !x))} hitSlop={10} style={{ paddingBottom: 12 }} accessibilityLabel={frOnly ? 'En français seulement. Tout afficher' : 'Toutes les langues. Français seulement'}>
                <Ionicons name="options-outline" size={28} color={frOnly ? TWITCH_SOFT : '#fff'} />
              </Pressable>
            }
          />
        </View>

        {tab === 'cats' ? (
          games === null ? (
            <ActivityIndicator color="#fff" style={{ marginTop: 50 }} />
          ) : !games.length ? (
            <Empty icon="cloud-offline-outline" text={err ?? 'Catégories indisponibles pour le moment.'} />
          ) : (
            <View style={s.grid}>
              {games.map((g) => (
                <CategoryTile key={g.name} g={g} width={tile} onPress={() => (tap(), setGame(g.name), setTab('live'))} />
              ))}
            </View>
          )
        ) : (
          <>
            {game ? (
              <View style={{ flexDirection: 'row', paddingHorizontal: 16, paddingTop: 16 }}>
                <Pressable onPress={() => (tap(), setGame(null))} style={s.filter} accessibilityLabel={`Retirer le filtre ${label(game)}`}>
                  <Text style={s.filterText}>{label(game)}</Text>
                  <Ionicons name="close" size={16} color="#000" />
                </Pressable>
              </View>
            ) : null}
            <View style={{ height: 8 }} />
            {lives === null ? (
              <ActivityIndicator color="#fff" style={{ marginTop: 50 }} />
            ) : !lives.length ? (
              <Empty icon="videocam-off-outline" text={frOnly ? 'Aucun live en français ici pour le moment.' : 'Aucun live ici pour le moment.'} />
            ) : (
              lives.map((l) => <LiveRow key={l.login} l={l} gameLabel={label(l.game)} busy={busy === l.login} onPress={() => live(l)} />)
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 10 },
  input: { flex: 1, height: 52, borderRadius: 10, backgroundColor: TW_SURFACE, paddingHorizontal: 16, color: '#fff', fontSize: 18 },
  hist: { flexDirection: 'row', alignItems: 'center', gap: 18, paddingHorizontal: 16, minHeight: 58 },
  histText: { color: '#fff', fontSize: 20, fontWeight: '600', flex: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 22, paddingHorizontal: 16, paddingTop: 20 },
  filter: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#fff', paddingHorizontal: 14, height: 34, borderRadius: 17 },
  filterText: { color: '#000', fontSize: 15, fontWeight: '700' },
});
