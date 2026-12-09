// Fiche (admin) : bouton « Streaming » pleine largeur, visible même si le titre est sur le serveur.
// Un appui : (série) saison + épisode, puis 1080p ou 4K → liste des liens (comme WAStream dans Stremio) :
// qualité, format, langue et d'où vient le lien (TorBox / AllDebrid). Un appui sur un lien lance la lecture.
// Le lien 1080p est préparé dès l'ouverture de la fiche, pour démarrer tout de suite.
import { Ionicons } from "@expo/vector-icons";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { tap } from "@/components/ui";
import { C } from "@/constants/theme";
import { useSettings } from "@/lib/settings";
import { tmdb } from "@/lib/tmdb";
import { watchNowApi, type StreamSource } from "@/lib/watch-now";

type Props = {
  type: "movie" | "tv";
  tmdbId: number;
  title: string;
  imdb?: string;
  ok?: boolean | null;
  backdrop?: string | null;
  season?: number;
  episode?: number;
};

export function StreamPick({
  type,
  tmdbId,
  title,
  imdb,
  ok,
  backdrop,
  season,
  episode,
}: Props) {
  const { settings } = useSettings();
  const [open, setOpen] = useState(false);
  const [se, setSe] = useState({ s: season ?? 1, e: episode ?? 1 });
  const [seasons, setSeasons] = useState<{ n: number; count: number }[]>([]);
  useEffect(
    () => setSe({ s: season ?? 1, e: episode ?? 1 }),
    [season, episode],
  );

  // Lien 1080p préparé tout de suite (film, ou épisode proposé) : « Streaming » démarre sans attendre
  useEffect(() => {
    watchNowApi.prepare(
      settings,
      type === "movie"
        ? { type, tmdbId, title, quality: 1080 }
        : {
            type,
            tmdbId,
            title,
            season: season ?? 1,
            episode: episode ?? 1,
            quality: 1080,
          },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, tmdbId, season, episode]);

  useEffect(() => {
    if (!open || type !== "tv" || seasons.length) return;
    tmdb
      .tv(settings, tmdbId)
      .then((t) =>
        setSeasons(
          (t.seasons ?? [])
            .filter((x) => x.season_number > 0 && x.episode_count > 0)
            .map((x) => ({ n: x.season_number, count: x.episode_count })),
        ),
      )
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const epCount = seasons.find((x) => x.n === se.s)?.count ?? 0;

  // Étape 2 : la liste des liens pour la qualité choisie
  const [quality, setQuality] = useState<1080 | 2160 | null>(null);
  const [sources, setSources] = useState<StreamSource[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const close = () => {
    setOpen(false);
    setQuality(null);
    setSources(null);
    setError(null);
    setOpening(null);
  };

  const go = (q: 1080 | 2160) => {
    tap();
    setQuality(q);
    setSources(null);
    setError(null);
    watchNowApi
      .list(settings, {
        type,
        tmdbId,
        title,
        quality: q,
        ...(type === "tv" ? { season: se.s, episode: se.e } : {}),
      })
      .then((r) => {
        setSources(r.sources);
        // Trouvé dans l'abonnement IPTV : lancé directement, sans choisir
        const auto = r.autoplay ? r.sources.find((x) => x.id === r.autoplay) : null;
        if (auto) {
          play(auto);
          return;
        }
        if (!r.sources.length)
          setError(
            r.tried?.length
              ? r.tried.join(" ; ")
              : `Aucun lien en ${q === 2160 ? "4K" : "1080p"} pour l'instant. Essaie l'autre qualité.`,
          );
      })
      .catch((e: any) => setError(e?.message ?? String(e)));
  };

  const play = (src: StreamSource) => {
    tap();
    setOpening(src.id);
    watchNowApi
      .pick(settings, src.id)
      .then((w) => {
        close();
        const from = [src.via, src.site].filter(Boolean).join(" · ");
        router.push({
          pathname: "/player",
          params: {
            kind: "url",
            uri: w.url,
            type,
            tmdbId: String(tmdbId),
            imdb: imdb ?? "",
            title: type === "tv" ? `${title} · S${se.s}E${se.e}` : title,
            subtitle: [src.res, src.lang, from].filter(Boolean).join(" · "),
            stream: "1",
            backdrop: backdrop ?? undefined,
            ...(type === "tv"
              ? { series: title, season: String(se.s), episode: String(se.e) }
              : {}),
          },
        });
      })
      .catch((e: any) => {
        setOpening(null);
        setError(e?.message ?? String(e));
      });
  };

  return (
    <>
      <Pressable
        onPress={() => (tap(), setOpen(true))}
        style={({ pressed }) => [styles.btn, pressed && { opacity: 0.8 }]}
        accessibilityLabel="Streaming"
      >
        <Ionicons name="cloud-outline" size={19} color={C.text} />
        <Text style={styles.btnText}>Streaming</Text>
        {ok != null ? (
          <View
            style={[
              styles.dot,
              { backgroundColor: ok ? "#30D158" : "#FF453A" },
            ]}
          />
        ) : null}
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={close}
      >
        <Pressable style={styles.back} onPress={close}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            <View style={styles.head}>
              {quality ? (
                <Pressable
                  onPress={() => (tap(), setQuality(null), setError(null))}
                  hitSlop={12}
                  accessibilityLabel="Retour au choix de la qualité"
                >
                  <Ionicons name="chevron-back" size={22} color={C.text} />
                </Pressable>
              ) : null}
              <Text style={[styles.title, { flex: 1 }]} numberOfLines={1}>
                {type === "tv" && quality ? `${title} · S${se.s}E${se.e}` : title}
              </Text>
            </View>
            {quality ? (
              <View style={{ gap: 8 }}>
                <Text style={styles.label}>
                  Liens {quality === 2160 ? "4K" : "1080p"}
                </Text>
                {sources == null && !error ? (
                  <View style={styles.wait}>
                    <ActivityIndicator color={C.text} />
                    <Text style={styles.waitText}>
                      Recherche dans TorBox, AllDebrid et sur les sites…
                    </Text>
                  </View>
                ) : null}
                {error ? <Text style={styles.waitText}>{error}</Text> : null}
                {sources?.length ? (
                  <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: 8 }}>
                    {sources.map((src) => (
                      <Pressable
                        key={src.id}
                        disabled={!!opening}
                        onPress={() => play(src)}
                        style={({ pressed }) => [styles.row, pressed && { opacity: 0.7 }]}
                        accessibilityLabel={[src.res, src.lang, src.via].filter(Boolean).join(", ")}
                      >
                        <Text style={styles.res}>{src.res ?? "?"}</Text>
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text style={styles.lang}>{src.lang ?? "Langue ?"}</Text>
                          {src.format ? (
                            <Text style={styles.fmt} numberOfLines={1}>
                              {src.format}
                            </Text>
                          ) : null}
                        </View>
                        <View style={{ alignItems: "flex-end", gap: 2 }}>
                          {opening === src.id ? (
                            <ActivityIndicator color={C.text} />
                          ) : (
                            <Text style={styles.via}>{src.via}</Text>
                          )}
                          {src.site ? (
                            <Text style={styles.fmt} numberOfLines={1}>
                              {src.site}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                    ))}
                  </ScrollView>
                ) : null}
              </View>
            ) : null}
            {!quality && type === "tv" && seasons.length ? (
              <View style={{ gap: 8 }}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 6 }}
                >
                  {seasons.map((x) => (
                    <Pressable
                      key={x.n}
                      onPress={() => (tap(), setSe({ s: x.n, e: 1 }))}
                      style={[styles.chip, se.s === x.n && styles.chipOn]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          se.s === x.n && styles.chipTextOn,
                        ]}
                      >
                        Saison {x.n}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 6 }}
                >
                  {Array.from({ length: epCount }, (_, i) => i + 1).map((n) => (
                    <Pressable
                      key={n}
                      onPress={() => (tap(), setSe((o) => ({ ...o, e: n })))}
                      style={[
                        styles.chip,
                        styles.ep,
                        se.e === n && styles.chipOn,
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          se.e === n && styles.chipTextOn,
                        ]}
                      >
                        É{n}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            ) : null}
            {!quality ? (
            <View style={{ flexDirection: "row", gap: 10 }}>
              {(
                [
                  [1080, "1080p", "rapide"],
                  [2160, "4K", "plus lourd"],
                ] as const
              ).map(([q, label, sub]) => (
                <Pressable
                  key={q}
                  onPress={() => go(q)}
                  style={({ pressed }) => [
                    styles.q,
                    q === 1080 && styles.qMain,
                    pressed && { opacity: 0.85 },
                  ]}
                >
                  <Text style={[styles.qText, q === 1080 && { color: "#000" }]}>
                    {label}
                  </Text>
                  <Text style={[styles.qSub, q === 1080 && { color: "#444" }]}>
                    {sub}
                  </Text>
                </Pressable>
              ))}
            </View>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  btn: {
    flex: 1,
    height: 50,
    borderRadius: 25,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "rgba(255,255,255,0.1)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.18)",
  },
  btnText: { color: C.text, fontSize: 16, fontWeight: "800" },
  dot: { width: 8, height: 8, borderRadius: 4, marginLeft: 2 },
  back: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "flex-end",
  },
  sheet: {
    backgroundColor: C.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 40,
    gap: 16,
  },
  title: { color: C.text, fontSize: 18, fontWeight: "800" },
  head: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32 },
  label: { color: C.textDim, fontSize: 13, fontWeight: "700" },
  wait: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12 },
  waitText: { color: C.textDim, fontSize: 14, lineHeight: 20 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 60,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    backgroundColor: "rgba(255,255,255,0.07)",
  },
  res: { color: C.text, fontSize: 18, fontWeight: "900", width: 62 },
  lang: { color: C.text, fontSize: 16, fontWeight: "700" },
  fmt: { color: C.textDim, fontSize: 12, fontWeight: "600" },
  via: { color: C.text, fontSize: 14, fontWeight: "800" },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  ep: { minWidth: 46, alignItems: "center" },
  chipOn: { backgroundColor: "#fff" },
  chipText: { color: C.text, fontSize: 14, fontWeight: "700" },
  chipTextOn: { color: "#000" },
  q: {
    flex: 1,
    height: 66,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.1)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.18)",
  },
  qMain: { backgroundColor: "#fff", borderColor: "#fff" },
  qText: { color: C.text, fontSize: 18, fontWeight: "900" },
  qSub: { color: C.textDim, fontSize: 12, fontWeight: "600", marginTop: 2 },
});
