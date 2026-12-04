// Fiche (admin) : bouton « Streaming » pleine largeur, visible même si le titre est sur le serveur.
// Un appui : (série) saison + épisode, puis 1080p ou 4K → le lecteur s'ouvre et cherche le flux
// (caches TorBox / AllDebrid et sites WAStream en même temps), en une seule page.
// Le lien 1080p est préparé dès l'ouverture de la fiche, pour démarrer tout de suite.
import { Ionicons } from "@expo/vector-icons";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import {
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
import { watchNowApi } from "@/lib/watch-now";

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

  const go = (q: 1080 | 2160) => {
    tap();
    setOpen(false);
    router.push({
      pathname: "/player",
      params: {
        kind: "stream",
        type,
        tmdbId: String(tmdbId),
        imdb: imdb ?? "",
        title,
        series: title,
        quality: String(q),
        backdrop: backdrop ?? undefined,
        ...(type === "tv"
          ? { season: String(se.s), episode: String(se.e) }
          : {}),
      },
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
        onRequestClose={() => setOpen(false)}
      >
        <Pressable style={styles.back} onPress={() => setOpen(false)}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            {type === "tv" && seasons.length ? (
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
