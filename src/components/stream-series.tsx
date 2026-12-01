// Série absente (ou en partie) du serveur : « Continuer » / « Lire » en streaming, puis la liste des épisodes par saison.
// Toucher un épisode le lance (depuis le serveur s'il y est, sinon en streaming, sans rien télécharger).
// « Télécharger » reste proposé à part, pour une série qu'on veut garder.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { Button, SegChip, tap } from '@/components/ui';
import { C, R } from '@/constants/theme';
import { lumioPlayBase, serverBase } from '@/lib/chat';
import { useSettings } from '@/lib/settings';
import { tmdb, tmdbImg } from '@/lib/tmdb';
import { watchNowApi } from '@/lib/watch-now';

type Season = { season_number: number; episode_count: number; name?: string };
type Ep = { episode_number: number; name: string; still_path?: string | null; runtime?: number | null; air_date?: string | null; overview?: string };
type Progress = { last: { season: number; episode: number; pos: number; dur: number } | null; eps: Record<string, { pos: number; dur: number }> };

const done = (x?: { pos: number; dur: number }) => !!x && x.dur > 0 && x.pos / x.dur > 0.93;

export function StreamSeries({ tmdbId, title, imdb, seasons, show }: { tmdbId: number; title: string; imdb?: string; seasons: Season[]; show?: boolean }) {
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
    router.push({
      pathname: '/watch',
      params: { type: 'tv', tmdbId: String(tmdbId), imdb: imdb ?? '', title, stream: '1', quality: String(q), ...(s != null && e != null ? { season: String(s), episode: String(e) } : {}) },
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

  return (
    <View style={{ gap: 14 }}>
      {/* Qualité du streaming, gardée pour la prochaine fois */}
      <View style={styles.qRow}>
        {qualities.map((x) => (
          <Pressable key={x} onPress={() => (tap(), update({ streamQuality: x }))} style={[styles.q, q === x && styles.qOn]}>
            <Text style={[styles.qText, q === x && { color: '#000' }]}>{x === 2160 ? '4K' : `${x}p`}</Text>
          </Pressable>
        ))}
      </View>
      <Button
        title={next ? `${resumeMin ? 'Continuer' : 'Lire'} S${next.s} · É${next.e}${resumeMin ? ` · ${resumeMin} min` : ''}` : 'Lire S1 · É1'}
        icon="play"
        onPress={() => (next ? open(next.s, next.e) : open())}
      />
      {list.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {list.map((s) => (
            <SegChip key={s.season_number} label={s.name && !/^saison \d+$/i.test(s.name) ? s.name : `Saison ${s.season_number}`} on={season === s.season_number} onPress={() => setSeason(s.season_number)} />
          ))}
        </ScrollView>
      ) : null}
      {!eps ? <ActivityIndicator color={C.text} style={{ marginVertical: 20 }} /> : null}
      <View style={{ gap: 4 }}>
        {(eps ?? []).map((ep) => {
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
                  <Ionicons name={seen ? 'checkmark' : 'play'} size={14} color="#000" style={seen ? undefined : { marginLeft: 1 }} />
                </View>
                {pct > 0 && !seen ? (
                  <View style={styles.bar}>
                    <View style={[styles.barFill, { width: `${pct * 100}%` }]} />
                  </View>
                ) : null}
              </View>
              <View style={{ flex: 1, gap: 3 }}>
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
    </View>
  );
}

const styles = StyleSheet.create({
  qRow: { flexDirection: 'row', padding: 3, borderRadius: 12, backgroundColor: C.surfaceHigh },
  q: { flex: 1, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  qOn: { backgroundColor: '#fff' },
  qText: { color: C.text, fontSize: 13, fontWeight: '800' },
  ep: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 6, borderRadius: R.md },
  epNext: { backgroundColor: C.surface },
  thumb: { width: 128, aspectRatio: 16 / 9, borderRadius: 10, overflow: 'hidden', backgroundColor: C.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  playDot: { width: 28, height: 28, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.92)', alignItems: 'center', justifyContent: 'center' },
  bar: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(255,255,255,0.25)' },
  barFill: { height: 3, backgroundColor: C.accent },
  epTitle: { color: C.text, fontSize: 14, fontWeight: '700', lineHeight: 18 },
  epMeta: { color: C.textDim, fontSize: 12 },
});
