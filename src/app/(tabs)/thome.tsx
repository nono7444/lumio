// Lumio → univers Twitch → Accueil, façon appli Twitch :
// « Suivis » = tes chaînes en direct (Live maintenant !) et les rediffusions commencées (Regarder la suite) ;
// « Live » = les lives en français du moment, filtrables par catégorie, en grandes cartes.
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { CategoryChips } from '@/components/twitch-chips';
import { Empty, LiveCard, LiveRow, TW_BG, TW_FALLBACK, TwTabs, twStyles, VodRow } from '@/components/twitch-ui';
import { AmbientBackdrop } from '@/components/shelf-hero';
import { tap } from '@/components/ui';
import { UniverseSwitch } from '@/components/universe-switch';
import { TAB_SPACE } from '@/constants/theme';
import { useSettings } from '@/lib/settings';
import { twitchApi, useTwitch, type TwitchGame, type TwitchLive } from '@/lib/twitch';
import { liveThumb, playTwitchLive, playTwitchVod } from '@/lib/twitch-play';

type Tab = 'follow' | 'live';

export default function TwitchHome() {
  const { settings } = useSettings();
  const { data, err, loading, reload } = useTwitch();
  const { width } = useWindowDimensions();
  const [tab, setTab] = useState<Tab>('follow');
  const [busy, setBusy] = useState<string | null>(null);
  const [games, setGames] = useState<TwitchGame[] | null>(null);
  const [game, setGame] = useState<string | null>(null);
  const [lives, setLives] = useState<TwitchLive[] | null>(null);
  const [liveErr, setLiveErr] = useState<string | null>(null);

  useEffect(() => {
    twitchApi
      .games(settings)
      .then((r) => setGames(r.games))
      .catch(() => setGames([]));
  }, [settings]);
  const label = (name: string | null) => (name ? games?.find((g) => g.name === name)?.label ?? name : null);

  useEffect(() => {
    if (tab !== 'live') return;
    setLives(null);
    setLiveErr(null);
    twitchApi
      .browse(settings, { fr: true, game: game ?? undefined })
      .then((r) => setLives(r.lives))
      .catch((e) => (setLiveErr(e instanceof Error ? e.message : String(e)), setLives([])));
  }, [tab, game, settings]);

  // Tes chaînes en direct, la plus regardée d'abord
  const onAir: TwitchLive[] = useMemo(
    () =>
      (data ?? [])
        .filter((c) => c.live)
        .map((c) => ({ login: c.login, name: c.name, avatar: c.avatar ?? null, title: c.live!.title, viewers: c.live!.viewers, game: c.live!.game, thumb: liveThumb(c.login) }))
        .sort((a, b) => b.viewers - a.viewers),
    [data]
  );
  // Rediffusions commencées, toutes chaînes confondues, la plus récente d'abord
  const resume = useMemo(
    () =>
      (data ?? [])
        .flatMap((c) => c.vods.filter((v) => v.progress && !v.progress.done && v.progress.pos > 60).map((v) => ({ v, c })))
        .sort((a, b) => (b.v.progress?.at ?? 0) - (a.v.progress?.at ?? 0))
        .slice(0, 12),
    [data]
  );

  const live = async (l: TwitchLive) => {
    tap();
    setBusy(l.login);
    await playTwitchLive(settings, l);
    setBusy(null);
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: TW_BG }} edges={['top']}>
      <AmbientBackdrop uri={onAir[0]?.thumb ?? (lives && lives[0]?.thumb) ?? null} fallback={TW_FALLBACK} />
      <ScrollView
        contentContainerStyle={{ paddingBottom: TAB_SPACE }}
        refreshControl={<RefreshControl refreshing={loading && !!data} onRefresh={reload} tintColor="#fff" />}>
        <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 18 }}>
          <UniverseSwitch />
        </View>
        <TwTabs
          tabs={[
            { id: 'follow', label: 'Suivis' },
            { id: 'live', label: 'Live' },
          ]}
          value={tab}
          onChange={setTab}
        />

        {tab === 'follow' ? (
          !data && loading ? (
            <ActivityIndicator color="#fff" style={{ marginTop: 60 }} />
          ) : err && !data ? (
            <Empty icon="cloud-offline-outline" text={err} />
          ) : (
            <>
              <Text style={twStyles.h}>Live maintenant !</Text>
              {onAir.length ? (
                onAir.map((l, i) => <LiveRow key={l.login} l={l} gameLabel={label(l.game)} highlight={i === 0} busy={busy === l.login} onPress={() => live(l)} />)
              ) : (
                <Text style={{ color: 'rgba(235,235,245,0.6)', fontSize: 15, paddingHorizontal: 16 }}>Aucune de tes chaînes n'est en direct pour le moment.</Text>
              )}
              {resume.length ? (
                <>
                  <Text style={[twStyles.h, { marginTop: 28 }]}>Regarder la suite</Text>
                  {resume.map(({ v, c }) => (
                    <VodRow
                      key={v.id}
                      v={v}
                      channel={c.name}
                      avatar={c.avatar}
                      busy={busy === v.id}
                      onPress={async () => {
                        tap();
                        setBusy(v.id);
                        await playTwitchVod(settings, v, c.name);
                        setBusy(null);
                      }}
                    />
                  ))}
                </>
              ) : null}
            </>
          )
        ) : (
          <>
            <CategoryChips games={games} value={game} onChange={setGame} />
            {lives === null ? (
              <ActivityIndicator color="#fff" style={{ marginTop: 60 }} />
            ) : liveErr ? (
              <Empty icon="cloud-offline-outline" text={liveErr} />
            ) : !lives.length ? (
              <Empty icon="videocam-off-outline" text="Aucun live en français dans cette catégorie pour le moment." />
            ) : (
              lives.map((l) => <LiveCard key={l.login} l={l} width={width} gameLabel={label(l.game)} busy={busy === l.login} onPress={() => live(l)} />)
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
