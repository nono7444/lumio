import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { FocusPressable as Pressable } from '@/components/tv';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { toast, Toasts } from '@/components/toast';
import { Button, Fade } from '@/components/ui';
import { PlayLoading } from '@/components/play-loading';
import { C } from '@/constants/theme';
import { useSettings } from '@/lib/settings';
import { resolveWatch } from '@/lib/smart-play';
import { tmdb, tmdbImg } from '@/lib/tmdb';
import { serverCall } from '@/lib/chat';
import { jf } from '@/lib/jellyfin';
import { watchNowApi } from '@/lib/watch-now';

type Params = {
  type: 'movie' | 'tv';
  tmdbId: string;
  imdb?: string;
  title: string;
  season?: string;
  episode?: string;
  /** « 1 » : épisode absent du serveur → lecture en streaming, sans téléchargement */
  stream?: string;
  /** Qualité du streaming : 720, 1080 ou 2160 */
  quality?: string;
  /** « 1 » : ne pas lire le fichier Jellyfin (il vient d'échouer) */
  nojf?: string;
};

/**
 * Écran de transition du bouton « Lire » : trouve quoi lire sur Jellyfin
 * (le film, ou le premier épisode non vu), puis ouvre le lecteur.
 */
export default function Watch() {
  const p = useLocalSearchParams<Params>();
  const { settings } = useSettings();
  const insets = useSafeAreaInsets();
  // Niveau du logo et image de fond, repris tels quels par le lecteur (transition sans coupure)
  const level = useRef(0);
  const [step, setStep] = useState('Recherche dans ta bibliothèque…');
  const [failure, setFailure] = useState<string | null>(null);
  const [backdrop, setBackdrop] = useState<string | undefined>();
  const backdropRef = useRef<string | undefined>(undefined);
  const cancelled = useRef(false);

  const tmdbId = Number(p.tmdbId);
  const type = p.type === 'tv' ? 'tv' : 'movie';

  useEffect(() => {
    cancelled.current = false;
    (async () => {
      try {
        // Streaming d'un épisode précis : on lance la recherche du flux tout de suite (l'image de fond arrive à côté)
        const direct = type === 'tv' && p.stream === '1' && Boolean(p.season && p.episode);
        const detailsP = type === 'movie' ? tmdb.movie(settings, tmdbId) : tmdb.tv(settings, tmdbId);
        detailsP
          .then((d) => {
            backdropRef.current = tmdbImg(d.backdrop_path, 'w1280') ?? undefined;
            setBackdrop(backdropRef.current);
          })
          .catch(() => {});
        const details = direct && p.imdb ? null : await detailsP;
        const imdb = p.imdb || (type === 'movie' ? (details as any)?.imdb_id : (details as any)?.external_ids?.imdb_id);

        const ask = () =>
          resolveWatch(settings, {
            type,
            tmdbId,
            imdb,
            title: p.title,
            season: p.season ? Number(p.season) : undefined,
            episode: p.episode ? Number(p.episode) : undefined,
          });
        // Liste du streaming : on ne passe pas par Jellyfin (fichiers d'avant souvent supprimés) → flux direct
        let res = direct ? ({ kind: 'none' } as unknown as Awaited<ReturnType<typeof ask>>) : await ask();
        // Titre tout juste arrivé sur le serveur : Jellyfin finit parfois de l'indexer, on réessaie quelques secondes
        for (let i = 0; i < 4 && p.stream !== '1' && res.kind !== 'jellyfin' && !cancelled.current; i++) {
          setStep('Arrivée dans ta bibliothèque…');
          jf.invalidateIndex();
          await new Promise((r) => setTimeout(r, 4000));
          res = await ask();
        }
        if (cancelled.current) return;

        // ——— Disponible sur Jellyfin (bouton « Lire ») ———
        if (res.kind === 'jellyfin' && p.nojf !== '1' && p.stream !== '1') {
          const it = res.item;
          // Commencé en streaming avant l'arrivée du fichier : on reprend à la position gardée par le serveur
          let streamPos = 0;
          if (!res.resume && settings.chatUrl) {
            const qs = new URLSearchParams({ type, tmdbId: String(tmdbId) });
            if (it.Type === 'Episode') (qs.set('season', String(it.ParentIndexNumber ?? 1)), qs.set('episode', String(it.IndexNumber ?? 1)));
            streamPos = await serverCall<{ position: number }>(settings, `/api/watch/progress?${qs}`)
              .then((r) => r.position || 0)
              .catch(() => 0);
          }
          router.replace({
            pathname: '/player',
            params: {
              veil: String(level.current),
              backdrop: backdropRef.current,
              kind: 'jellyfin',
              itemId: it.Id,
              title: it.Type === 'Episode' ? `${it.SeriesName ?? p.title} · S${it.ParentIndexNumber}E${it.IndexNumber}` : it.Name,
              subtitle: it.Type === 'Episode' ? it.Name : String(it.ProductionYear ?? ''),
              start: res.resume ? String((it.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000) : String(streamPos),
              // Lancé depuis la liste du streaming : si le fichier ne se lit pas, retour au streaming
              ...(p.stream === '1' && it.Type === 'Episode'
                ? { fallback: '1', tmdbId: String(tmdbId), imdb, series: p.title, season: String(it.ParentIndexNumber ?? 1), episode: String(it.IndexNumber ?? 1), quality: p.quality }
                : {}),
            },
          });
          return;
        }

        // ——— Série absente (ou épisode absent) : streaming, sans rien télécharger ———
        if (type === 'tv' && p.stream === '1') {
          const season = p.season ? Number(p.season) : ((res as any).season ?? 1);
          const episode = p.episode ? Number(p.episode) : ((res as any).episode ?? 1);
          setStep(`Recherche d’un flux pour S${season}E${episode}…`);
          const w = await watchNowApi.start(settings, { type: 'tv', tmdbId, season, episode, title: p.title, streamOnly: true, quality: p.quality ? Number(p.quality) : undefined });
          if (cancelled.current) return;
          toast(`Streaming : ${[w.service === 'torbox' ? 'TorBox' : 'AllDebrid', w.source, w.hoster].filter(Boolean).join(' · ')}`, 'info', 3500);
          router.replace({
            pathname: '/player',
            params: {
              veil: String(level.current),
              backdrop: backdropRef.current,
              kind: 'url',
              uri: w.url,
              hls: w.hls ? '1' : undefined,
              title: `${p.title} · S${season}E${episode}`,
              // D'où vient le flux : « TorBox · YGG » / « AllDebrid · Wawacity · 1fichier », puis qualité et langue
              subtitle: [
                [w.service === 'torbox' ? 'TorBox' : w.service === 'alldebrid' ? 'AllDebrid' : w.service, w.source, w.hoster].filter(Boolean).join(' · '),
                w.quality,
                w.language,
              ]
                .filter(Boolean)
                .join(' · ') || 'Streaming',
              start: String(w.position ?? 0),
              stream: '1',
              quality: p.quality,
              tmdbId: String(tmdbId),
              imdb,
              series: p.title,
              season: String(season),
              episode: String(episode),
            },
          });
          return;
        }

        // ——— Pas (encore) sur Jellyfin ———
        throw new Error(
          type === 'tv' && (res as any).season != null
            ? `L’épisode S${(res as any).season}E${(res as any).episode} n’est pas encore sur ton serveur. Télécharge-le ou demande-le depuis la fiche.`
            : 'Pas encore sur ton serveur. Télécharge-le ou demande-le depuis la fiche.'
        );
      } catch (e: any) {
        if (!cancelled.current) setFailure(e?.message ?? String(e));
      }
    })();
    return () => {
      cancelled.current = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <View style={styles.root}>
      {failure ? (
        <>
          {backdrop && <Image source={backdrop} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={18} />}
          <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.65)' }]} />
          <Fade height={400} />
        </>
      ) : (
        <PlayLoading backdrop={backdrop} title={p.title} label="Recherche du meilleur lien…" />
      )}

      <View style={styles.center}>
        {failure ? (
          <View style={{ alignItems: 'center', gap: 14, width: '100%', maxWidth: 420 }}>
            <Text style={styles.title} numberOfLines={2}>
              {p.title}
            </Text>
            <Ionicons name="alert-circle-outline" size={40} color={C.text} />
            <Text style={styles.msg}>{failure}</Text>
            <Button title="Fermer" variant="glass" onPress={() => router.back()} style={{ alignSelf: 'stretch' }} />
          </View>
        ) : null}
      </View>

      <Pressable onPress={() => router.back()} hitSlop={12} style={[styles.close, { top: insets.top + 8 }]}>
        <Ionicons name="close" size={24} color="#fff" />
      </Pressable>
      <Toasts />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  center: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', padding: 28, gap: 14 },
  title: { color: C.text, fontSize: 26, fontWeight: '700', textAlign: 'center', letterSpacing: -0.5, marginBottom: 8 },
  msg: { color: C.textDim, fontSize: 14, textAlign: 'center', lineHeight: 20 },
  close: {
    position: 'absolute',
    left: 14,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
