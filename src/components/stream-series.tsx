// Série absente (ou en partie) du serveur : « Continuer » / « Lire » en streaming, puis la liste des épisodes par saison.
// Toucher un épisode le lance (depuis le serveur s'il y est, sinon en streaming, sans rien télécharger).
// « Télécharger » reste proposé à part, pour une série qu'on veut garder.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { toast } from '@/components/toast';
import { tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { lumioPlayBase, serverBase } from '@/lib/chat';
import { useSettings } from '@/lib/settings';
import { tmdb, tmdbImg } from '@/lib/tmdb';
import { watchNowApi } from '@/lib/watch-now';

type Season = { season_number: number; episode_count: number; name?: string };
type Ep = { episode_number: number; name: string; still_path?: string | null; runtime?: number | null; air_date?: string | null; overview?: string };
type Progress = { last: { season: number; episode: number; pos: number; dur: number } | null; eps: Record<string, { pos: number; dur: number }> };

const done = (x?: { pos: number; dur: number }) => !!x && x.dur > 0 && x.pos / x.dur > 0.93;

export function StreamSeries({
  tmdbId,
  title,
  imdb,
  seasons,
  show,
  backdrop,
  aside,
  middle,
}: {
  tmdbId: number;
  title: string;
  imdb?: string;
  seasons: Season[];
  show?: boolean;
  backdrop?: string | null;
  /** À droite de « Lire » (bouton À voir) */
  aside?: React.ReactNode;
  /** Entre les boutons et les épisodes (résumé) */
  middle?: React.ReactNode;
}) {
  const [pick, setPick] = useState(false);
  // Saison repliée : 4 épisodes (à partir de celui à reprendre) ; « + » pour tout voir, « − » pour replier
  const [wide, setWide] = useState(false);
  const { settings, update } = useSettings();
  // Qualité : 720p / 1080p / 4K. La 4K : toujours pour la famille (par le serveur), à la maison seulement pour l'admin
  const [home, setHome] = useState(false);
  useEffect(() => {
    lumioPlayBase(settings)
      .then((b) => setHome(b !== serverBase(settings.chatUrl ?? '')))
      .catch(() => setHome(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.chatUrl]);
  const admin = settings.jellyfin?.isAdmin === true;
  const qualities = [720, 1080, ...(!admin || home ? [2160] : [])];
  const q = qualities.includes(settings.streamQuality ?? 1080) ? (settings.streamQuality ?? 1080) : 1080;
  // Émission (Star Academy…) : saisons et épisodes tels que les sites les numérotent (S14E01…), TMDB ne suit pas
  const [idx, setIdx] = useState<{ season: number; episodes: { episode: number; count: number }[] }[] | null>(show ? null : []);
  useEffect(() => {
    if (!show) return;
    watchNowApi
      .episodes(settings, tmdbId, title)
      .then((r) => setIdx(r.seasons ?? []))
      .catch(() => setIdx([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, tmdbId]);
  const fromIdx = !!idx && idx.length > 0;
  const list: Season[] = fromIdx
    ? idx!.map((x) => ({ season_number: x.season, episode_count: Math.max(...x.episodes.map((e) => e.episode)) }))
    : seasons.filter((s) => s.season_number > 0 && s.episode_count > 0);
  const [prog, setProg] = useState<Progress | null>(null);
  const [season, setSeason] = useState<number | null>(null);
  const [eps, setEps] = useState<Ep[] | null>(null);

  // Progression rechargée à chaque retour sur la fiche (après avoir regardé un épisode)
  useFocusEffect(
    useCallback(() => {
      watchNowApi
        .series(settings, tmdbId)
        .then(setProg)
        .catch(() => setProg({ last: null, eps: {} }));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tmdbId])
  );
  // Saison affichée : celle en cours, sinon la première
  useEffect(() => {
    if (season == null && prog && idx) setSeason(prog.last?.season && list.some((s) => s.season_number === prog.last!.season) ? prog.last.season : (list[0]?.season_number ?? 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prog, idx]);
  useEffect(() => {
    if (season == null) return;
    setEps(null);
    setWide(false);
    if (fromIdx) {
      const ss = idx!.find((x) => x.season === season);
      setEps((ss?.episodes ?? []).slice().reverse().map((e) => ({ episode_number: e.episode, name: `Épisode ${e.episode}`, overview: `${e.count} version${e.count > 1 ? 's' : ''} trouvée${e.count > 1 ? 's' : ''}` })));
      return;
    }
    tmdb
      .season(settings, tmdbId, season)
      .then((s: any) => setEps((s?.episodes ?? []) as Ep[]))
      .catch(() => setEps([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, tmdbId, fromIdx]);

  const open = (s?: number, e?: number) => {
    tap();
    // Une seule page : le lecteur s'ouvre tout de suite et cherche le flux derrière son voile
    router.push({
      pathname: '/player',
      params: {
        kind: 'stream',
        tmdbId: String(tmdbId),
        imdb: imdb ?? '',
        series: title,
        title,
        quality: String(q),
        backdrop: backdrop ?? undefined,
        season: String(s ?? next?.s ?? list[0]?.season_number ?? 1),
        episode: String(e ?? next?.e ?? 1),
      },
    });
  };

  // « Continuer » : l'épisode en cours (à sa minute), ou le suivant s'il est fini
  const last = prog?.last;
  let next: { s: number; e: number } | null = null;
  if (last) {
    if (!done(last)) next = { s: last.season, e: last.episode };
    else {
      const cur = list.find((x) => x.season_number === last.season);
      if (cur && last.episode < cur.episode_count) next = { s: last.season, e: last.episode + 1 };
      else {
        const after = list.find((x) => x.season_number > last.season);
        if (after) next = { s: after.season_number, e: 1 };
      }
    }
  }
  // Émission jamais regardée : la saison en cours (la plus récente), dès son premier épisode trouvé
  if (!next && fromIdx) next = { s: idx![0].season, e: idx![0].episodes[0]?.episode ?? 1 };
  // Fiche ouverte : l'épisode à lire est préparé tout de suite (le flux est prêt quand on touche « Lire »)
  const prepKey = prog && idx ? `${next?.s ?? 1}:${next?.e ?? 1}:${q}` : null;
  useEffect(() => {
    if (!prepKey) return;
    watchNowApi.prepare(settings, { type: 'tv', tmdbId, season: next?.s ?? 1, episode: next?.e ?? 1, title, quality: q });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prepKey]);
  const resumeMin = last && next && next.s === last.season && next.e === last.episode && last.pos > 30 ? Math.round(last.pos / 60) : 0;

  const curSeason = list.find((x) => x.season_number === season);
  const seasonName = (x: Season) => (x.name && !/^saison \d+$/i.test(x.name) ? x.name : `Saison ${x.season_number}`);
  // Qualité : un appui passe à la suivante (720p → 1080p → 4K)
  const cycleQuality = () => {
    tap();
    const i = qualities.indexOf(q);
    const nq = qualities[(i + 1) % qualities.length];
    update({ streamQuality: nq });
    toast(`Qualité du streaming : ${nq === 2160 ? '4K' : `${nq}p`}`);
  };

  // Épisodes visibles : toute la saison, ou 4 à partir de celui à reprendre
  const all = eps ?? [];
  const at = next && next.s === season ? Math.max(0, all.findIndex((x) => x.episode_number === next!.e)) : 0;
  const from = Math.max(0, Math.min(at, all.length - FOLD));
  const shown = wide || all.length <= FOLD ? all : all.slice(from, from + FOLD);

  return (
    <View style={{ gap: 16 }}>
      {/* Lire · qualité · À voir */}
      <View style={styles.actions}>
        <Pressable onPress={() => (next ? open(next.s, next.e) : open())} style={({ pressed }) => [styles.play, pressed && { opacity: 0.85 }]}>
          <Ionicons name="play" size={18} color="#000" />
          <Text style={styles.playText} numberOfLines={1}>
            {next ? `${resumeMin ? 'Continuer' : 'Lire'} S${next.s} · É${next.e}${resumeMin ? ` · ${resumeMin} min` : ''}` : 'Lire S1 · É1'}
          </Text>
        </Pressable>
        {qualities.length > 1 ? (
          <Pressable onPress={cycleQuality} style={styles.qPill} accessibilityLabel="Qualité du streaming">
            <Text style={styles.qPillText}>{q === 2160 ? '4K' : `${q}p`}</Text>
          </Pressable>
        ) : null}
        {aside}
      </View>

      {middle}

      {/* Saison ▾ (n épisodes)  ·  + / − */}
      {curSeason ? (
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Pressable onPress={() => list.length > 1 && (tap(), setPick(true))} style={[styles.seasonBtn, { flex: 1 }]} disabled={list.length < 2}>
            <Text style={styles.seasonTitle}>{seasonName(curSeason)}</Text>
            {list.length > 1 ? <Ionicons name="chevron-down" size={18} color={C.text} /> : null}
            <Text style={styles.seasonCount}>
              ({eps?.length ?? curSeason.episode_count} épisode{(eps?.length ?? curSeason.episode_count) > 1 ? 's' : ''})
            </Text>
          </Pressable>
          {(eps?.length ?? 0) > FOLD ? (
            <Pressable onPress={() => (tap(), setWide((w) => !w))} hitSlop={8} style={styles.fold} accessibilityLabel={wide ? 'Replier la saison' : 'Voir toute la saison'}>
              <Ionicons name={wide ? 'remove' : 'add'} size={20} color={C.text} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!eps ? <ActivityIndicator color={C.text} style={{ marginVertical: 20 }} /> : null}
      <View style={{ gap: 10 }}>
        {shown.map((ep) => {
          const k = `${season}:${ep.episode_number}`;
          const pr = prog?.eps[k];
          const seen = done(pr);
          const pct = pr && pr.dur > 0 ? Math.min(1, pr.pos / pr.dur) : 0;
          const isNext = next && next.s === season && next.e === ep.episode_number;
          const future = ep.air_date ? Date.parse(ep.air_date) > Date.now() : false;
          return (
            <Pressable
              key={ep.episode_number}
              disabled={future}
              onPress={() => open(season!, ep.episode_number)}
              style={({ pressed }) => [styles.ep, isNext && styles.epNext, pressed && { opacity: 0.7 }, future && { opacity: 0.45 }]}>
              <View style={styles.thumb}>
                {ep.still_path ? <Image source={{ uri: tmdbImg(ep.still_path, 'w342') }} style={StyleSheet.absoluteFill} contentFit="cover" /> : null}
                <View style={styles.playDot}>
                  <Ionicons name={seen ? 'checkmark' : 'play'} size={16} color="#000" style={seen ? undefined : { marginLeft: 2 }} />
                </View>
                {ep.runtime ? (
                  <View style={styles.dur}>
                    <Text style={styles.durText}>{ep.runtime}m</Text>
                  </View>
                ) : null}
                {pct > 0 && !seen ? (
                  <View style={styles.bar}>
                    <View style={[styles.barFill, { width: `${pct * 100}%` }]} />
                  </View>
                ) : null}
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.epTitle} numberOfLines={2}>
                  {ep.episode_number}. {ep.name}
                </Text>
                <Text style={styles.epMeta}>
                  {future && ep.air_date
                    ? `Sortie le ${new Date(ep.air_date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}`
                    : [ep.runtime ? `${ep.runtime} min` : null, seen ? 'Vu' : pct > 0 ? `${Math.round(pct * 100)} %` : null].filter(Boolean).join(' · ')}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      {!wide && all.length > FOLD ? (
        <Pressable onPress={() => (tap(), setWide(true))} style={styles.more}>
          <Ionicons name="add" size={16} color={C.text} />
          <Text style={styles.moreText}>Voir les {all.length} épisodes</Text>
        </Pressable>
      ) : null}

      {/* Choix de la saison */}
      <Modal visible={pick} transparent animationType="fade" onRequestClose={() => setPick(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setPick(false)}>
          <View style={styles.sheet}>
            <ScrollView contentContainerStyle={{ paddingVertical: 8 }}>
              {list.map((x) => (
                <Pressable
                  key={x.season_number}
                  onPress={() => (tap(), setSeason(x.season_number), setPick(false))}
                  style={({ pressed }) => [styles.sheetRow, pressed && { backgroundColor: 'rgba(255,255,255,0.06)' }]}>
                  <Text style={[styles.sheetText, season === x.season_number && { color: C.text, fontWeight: '800' }]}>{seasonName(x)}</Text>
                  <Text style={styles.seasonCount}>{x.episode_count} ép.</Text>
                  {season === x.season_number ? <Ionicons name="checkmark" size={18} color={C.text} /> : null}
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

const FOLD = 4;

const styles = StyleSheet.create({
  fold: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.1)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)' },
  more: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, alignSelf: 'center', paddingHorizontal: 16, paddingVertical: 9, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.08)' },
  moreText: { color: C.text, fontSize: 14, fontWeight: '700' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  play: { flex: 1, height: 46, borderRadius: 23, backgroundColor: '#fff', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 },
  playText: { color: '#000', fontSize: 16, fontWeight: '800' },
  qPill: { height: 46, minWidth: 74, paddingHorizontal: 16, borderRadius: 23, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.1)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)' },
  qPillText: { color: C.text, fontSize: 15, fontWeight: '800' },
  seasonBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 4 },
  seasonTitle: { color: C.text, fontSize: 19, fontWeight: '800' },
  seasonCount: { color: C.textDim, fontSize: 14, fontWeight: '600' },
  sheetBack: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 32 },
  sheet: { maxHeight: '70%', borderRadius: 18, backgroundColor: C.surface, overflow: 'hidden' },
  sheetRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 20, paddingVertical: 14 },
  sheetText: { flex: 1, color: C.textDim, fontSize: 16, fontWeight: '600' },
  dur: { position: 'absolute', left: 6, bottom: 6, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: 'rgba(0,0,0,0.7)' },
  durText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  qRow: { flexDirection: 'row', padding: 3, borderRadius: 12, backgroundColor: C.surfaceHigh },
  q: { flex: 1, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  qOn: { backgroundColor: '#fff' },
  qText: { color: C.text, fontSize: 13, fontWeight: '800' },
  ep: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 4, borderRadius: R.md },
  epNext: { backgroundColor: C.surface },
  thumb: { width: 132, aspectRatio: 16 / 9, borderRadius: 12, overflow: 'hidden', backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  playDot: { width: 34, height: 34, borderRadius: 17, backgroundColor: 'rgba(255,255,255,0.95)', alignItems: 'center', justifyContent: 'center' },
  bar: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(255,255,255,0.25)' },
  barFill: { height: 3, backgroundColor: C.accent },
  epTitle: { color: C.text, fontSize: 15, fontWeight: '800', lineHeight: 19 },
  epMeta: { color: C.textDim, fontSize: 13 },
});
