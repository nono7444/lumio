import { Ionicons } from "@expo/vector-icons";
import { useReduceMotion } from '@/lib/a11y';
import { Image } from "expo-image";
import MaskedView from "@react-native-masked-view/masked-view";
import { LinearGradient } from "expo-linear-gradient";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Platform,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { FocusPressable as Pressable } from "@/components/tv";

import { Button, Fade, tap } from "@/components/ui";
import { BLUR_PAD, SEAM_DARK, setAmbient } from "@/lib/ambient";
import { C } from "@/constants/theme";
import type { LibraryEntry } from "@/lib/arr";
import { openMedia } from "@/lib/navigation";
import type { Season } from "@/lib/seasons";
import { useSettings } from "@/lib/settings";
import {
  GENRES,
  itemTitle,
  itemYear,
  tmdb,
  tmdbImg,
  type MediaType,
  type TmdbItem,
} from "@/lib/tmdb";

const AUTO_MS = 7000;

/** Élément du hero, quelle que soit sa source (Jellyfin ou TMDB). */
export type HeroItem = {
  key: string;
  title: string;
  posterUrl?: string;
  /** Logo direct (Jellyfin) ou à récupérer sur TMDB */
  logoUrl?: string;
  tmdb?: { type: MediaType; id: number };
  genres: string[];
  meta: string;
  badge?: LibraryEntry | null;
  primary: {
    label: string;
    icon: keyof typeof Ionicons.glyphMap;
    onPress: () => void;
  };
  onOpen: () => void;
};

/** Convertit un résultat TMDB en élément de hero. */
export function heroFromTmdb(
  item: TmdbItem,
  badge: LibraryEntry | null,
): HeroItem {
  const type = item.media_type as MediaType;
  return {
    key: `${type}:${item.id}`,
    title: itemTitle(item),
    posterUrl: tmdbImg(item.poster_path, "original"),
    tmdb: { type, id: item.id },
    genres: (item.genre_ids ?? [])
      .map((g) => GENRES[g])
      .filter(Boolean)
      .slice(0, 3),
    meta: [
      type === "movie" ? "Film" : "Série",
      itemYear(item),
      item.vote_average ? `★ ${item.vote_average.toFixed(1)}` : null,
    ]
      .filter(Boolean)
      .join("  •  "),
    badge,
    primary: badge
      ? {
          label: "Voir la fiche",
          icon: "information-circle",
          onPress: () => openMedia(type, item.id),
        }
      : {
          label: "Ajouter",
          icon: "add",
          onPress: () => openMedia(type, item.id),
        },
    onOpen: () => openMedia(type, item.id),
  };
}

function Slide({
  item,
  width,
  height,
  season,
  active,
}: {
  item: HeroItem;
  width: number;
  height: number;
  season: Season | null;
  active?: boolean;
}) {
  const { settings } = useSettings();
  // Les affiches ont souvent le titre imprimé dessus : on prend une affiche sans texte (ou un fond sans texte)
  // et on garde un seul titre, le logo (plus lisible), sinon le nom en texte.
  const [art, setArt] = useState<{
    bg?: string;
    logo: string | null;
    textOnBg: boolean;
  } | null>(
    item.tmdb
      ? null
      : { bg: item.posterUrl, logo: item.logoUrl ?? null, textOnBg: true },
  );

  useEffect(() => {
    if (!item.tmdb) return;
    let alive = true;
    const fallback = () =>
      alive &&
      setArt(
        (a) =>
          a ?? {
            bg: item.posterUrl,
            logo: item.logoUrl ?? null,
            textOnBg: true,
          },
      );
    const t = setTimeout(fallback, 2500);
    tmdb
      .heroArt(settings, item.tmdb.type, item.tmdb.id)
      .then((r) => {
        if (!alive) return;
        const clean = r.poster
          ? tmdbImg(r.poster, "original")
          : r.backdrop
            ? tmdbImg(r.backdrop, "original")
            : undefined;
        setArt({
          bg: clean ?? item.posterUrl,
          logo:
            item.logoUrl ??
            (r.logo ? (tmdbImg(r.logo, "original") ?? null) : null),
          textOnBg: !clean,
        });
      })
      .catch(fallback);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [settings, item.logoUrl, item.tmdb, item.posterUrl]);
  // Petite version pour le flou (charge en un instant, préchargée dès que l'affiche est connue)
  const blurBg = art?.bg ? blurSource(art.bg) : undefined;
  useEffect(() => {
    if (blurBg) Image.prefetch(blurBg).catch(() => {});
  }, [blurBg]);
  // Accueil (téléphone) : l'image affichée colore aussi le reflet sous le carrousel
  useEffect(() => {
    if (active && blurBg && !Platform.isTV)
      setAmbient({
        source: { uri: blurBg },
        height,
        tint: season?.tint ?? null,
      });
  }, [active, blurBg, height, season?.tint]);
  // Affiche avec son titre imprimé et pas d'image propre : on n'ajoute rien par-dessus (un seul titre)
  const logo = art?.logo ?? null;
  const showName = art ? !art.textOnBg || !item.posterUrl : false;

  return (
    <Pressable
      onPress={() => {
        tap();
        item.onOpen();
      }}
      // TV : la grande image ne grossit pas au focus (elle débordait de l'écran) ; ce sont Lire / Infos qui se sélectionnent
      focusable={!Platform.isTV}
      focusRing={false}
      style={{ width, height, overflow: "hidden" }}
    >
      <Image
        source={art?.bg}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        transition={300}
        priority="high"
        placeholder={{ blurhash: "L03[%0IU00~q00xu00Rj00%M~qIU" }}
      />
      {/* Téléphone : le bas de la photo passe peu à peu à la même image floutée que le reflet dessous → aucune couture */}
      {!Platform.isTV && art?.bg && settings.look?.reflection !== false ? (
        <MaskedView
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          maskElement={
            <LinearGradient
              colors={["transparent", "transparent", "#000"]}
              locations={[0, 0.62, 0.97]}
              style={StyleSheet.absoluteFill}
            />
          }
        >
          <Image
            source={blurBg}
            // iPhone : une image floutée a des bords transparents → on la déborde de l'écran pour ne pas voir de cadre
            style={{
              position: "absolute",
              top: -BLUR_PAD,
              left: -BLUR_PAD,
              right: -BLUR_PAD,
              bottom: -BLUR_PAD,
            }}
            contentFit="cover"
            blurRadius={settings.look?.reflectionBlur ?? 26}
            cachePolicy="memory-disk"
          />
        </MaskedView>
      ) : null}
      {season && (
        <View
          style={[StyleSheet.absoluteFill, { backgroundColor: season.tint }]}
          pointerEvents="none"
        />
      )}
      <Fade height={height * 0.25} top />
      {Platform.isTV ? (
        <Fade height={height * 0.62} />
      ) : (
        // Téléphone : le bas s'assombrit sans aller au noir, le reflet en dessous prend le relais
        <LinearGradient
          pointerEvents="none"
          colors={[
            "rgba(0,0,0,0)",
            "rgba(0,0,0,0.42)",
            `rgba(0,0,0,${SEAM_DARK})`,
          ]}
          locations={[0, 0.6, 1]}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: height * 0.62,
          }}
        />
      )}

      <View style={styles.content}>
        {!showName ? null : logo ? (
          <Image
            source={logo}
            style={{ width: Math.min(width * 0.66, 420), height: 90 }}
            contentFit="contain"
            contentPosition="bottom"
            transition={250}
          />
        ) : (
          <Text style={styles.title} numberOfLines={2}>
            {item.title}
          </Text>
        )}
        {item.genres.length > 0 && (
          <Text style={styles.genres}>{item.genres.join("  •  ")}</Text>
        )}
        <Text style={styles.meta}>{item.meta}</Text>
        {item.badge && (
          <View style={styles.badge}>
            <View style={[styles.dot, { backgroundColor: item.badge.color }]} />
            <Text style={styles.badgeText}>{item.badge.label}</Text>
          </View>
        )}
        <View style={styles.actions}>
          <Button
            title={item.primary.label}
            icon={item.primary.icon}
            small={Platform.isTV}
            onPress={item.primary.onPress}
            style={{ flex: 1 }}
          />
          <Button
            title="Infos"
            icon="information-circle-outline"
            variant="glass"
            small={Platform.isTV}
            onPress={item.onOpen}
            style={{ flex: 1 }}
          />
        </View>
      </View>
    </Pressable>
  );
}

/** Version légère d'une image pour le flou : TMDB en w342, Jellyfin en 400 px */
function blurSource(url: string) {
  if (url.includes("/t/p/original/"))
    return url.replace("/t/p/original/", "/t/p/w342/");
  if (/[?&]maxHeight=\d+/.test(url))
    return url
      .replace(/maxHeight=\d+/, "maxHeight=400")
      .replace(/quality=\d+/, "quality=70");
  return url;
}

export function Hero({
  items,
  season,
}: {
  items: HeroItem[];
  season?: Season | null;
}) {
  const { width, height: screenH } = useWindowDimensions();
  const height = Platform.isTV
    ? Math.round(screenH * 0.62)
    : Math.min(Math.round(width * 1.45), Math.round(screenH * 0.72));
  const [index, setIndex] = useState(0);
  const list = useRef<FlatList<HeroItem>>(null);
  const touching = useRef(false);

  // Défilement automatique, suspendu pendant que l'utilisateur touche (et coupé si « Réduire les animations »)
  const calm = useReduceMotion();
  useEffect(() => {
    if (items.length < 2 || calm) return;
    const t = setInterval(() => {
      if (touching.current) return;
      const next = (index + 1) % items.length;
      list.current?.scrollToOffset({ offset: next * width, animated: true });
      setIndex(next);
    }, AUTO_MS);
    return () => clearInterval(t);
  }, [index, items.length, width, calm]);

  if (!items.length) return <View style={{ height: height * 0.6 }} />;

  return (
    <View style={{ height }}>
      <FlatList
        ref={list}
        data={items}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        keyExtractor={(i) => i.key}
        getItemLayout={(_, i) => ({
          length: width,
          offset: width * i,
          index: i,
        })}
        // Toujours aligné sur une image entière : pas de défilement auto tant que l'image glisse encore,
        // et recalage si elle s'est arrêtée entre deux (sinon une bande et une couture apparaissaient)
        snapToInterval={width}
        snapToAlignment="start"
        decelerationRate="fast"
        disableIntervalMomentum
        onScrollBeginDrag={() => (touching.current = true)}
        onScrollEndDrag={() =>
          setTimeout(() => (touching.current = false), 900)
        }
        scrollEventThrottle={32}
        // Le flou et le reflet suivent l'image dès la moitié du glissement (plus d'ancienne image en dessous)
        onScroll={(e) => {
          const i = Math.max(
            0,
            Math.min(
              items.length - 1,
              Math.round(e.nativeEvent.contentOffset.x / width),
            ),
          );
          if (i !== index) setIndex(i);
        }}
        onMomentumScrollEnd={(e) => {
          touching.current = false;
          const x = e.nativeEvent.contentOffset.x;
          const i = Math.max(
            0,
            Math.min(items.length - 1, Math.round(x / width)),
          );
          if (Math.abs(x - i * width) > 1)
            list.current?.scrollToOffset({ offset: i * width, animated: true });
          setIndex(i);
        }}
        renderItem={({ item, index: i }) => (
          <Slide
            item={item}
            width={width}
            height={height}
            season={season ?? null}
            active={i === index}
          />
        )}
        extraData={index}
      />
      <View style={styles.dots} pointerEvents="none">
        {items.map((_, i) => (
          <View
            key={i}
            style={[
              styles.pageDot,
              i === index && {
                width: 18,
                backgroundColor: season?.accent ?? C.text,
              },
            ]}
          />
        ))}
      </View>
    </View>
  );
}

export function HeroTopBar({
  title,
  onCustomize,
  season,
  right,
  badge,
  lead,
}: {
  title: string;
  onCustomize?: () => void;
  season?: Season | null;
  right?: ReactNode;
  /** Sous le nom (ex. pastille du rang) */
  badge?: ReactNode;
  /** Remplace le nom à gauche (ex. nom du profil + rang) ; il rétrécit sans passer sous les boutons */
  lead?: ReactNode;
}) {
  return (
    <View pointerEvents="box-none">
      <View style={styles.topBar} pointerEvents="box-none">
        {lead ? (
          <View style={styles.lead} pointerEvents="box-none">
            {lead}
          </View>
        ) : (
          <Text style={styles.brand} numberOfLines={1}>
            {title}
            {season ? (
              <Text style={{ fontSize: 22 }}> {season.emoji}</Text>
            ) : null}
          </Text>
        )}
        {/* Les boutons de droite ne rétrécissent jamais : rien ne passe dessous */}
        <View style={styles.right} pointerEvents="box-none">
          {right ??
            (onCustomize ? (
              <Pressable
                onPress={() => {
                  tap();
                  onCustomize();
                }}
                hitSlop={10}
                accessibilityLabel="Personnaliser l'accueil"
                style={styles.topBtn}
              >
                <Ionicons name="options-outline" size={20} color={C.text} />
              </Pressable>
            ) : null)}
        </View>
      </View>
      {/* Pastille (ex. rang) sous le nom, pour ne plus chevaucher les boutons */}
      {badge ? (
        <View style={styles.badgeRow} pointerEvents="box-none">
          {badge}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    position: "absolute",
    left: 20,
    right: 20,
    bottom: 30,
    alignItems: "center",
    gap: 8,
  },
  title: {
    color: C.text,
    fontSize: 34,
    fontWeight: "900",
    textAlign: "center",
    letterSpacing: -0.8,
  },
  genres: {
    color: C.text,
    fontSize: 13,
    fontWeight: "600",
    opacity: 0.9,
    marginTop: 6,
  },
  meta: { color: C.textDim, fontSize: 12, fontWeight: "600" },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: C.glass,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  badgeText: { color: C.text, fontSize: 12, fontWeight: "700" },
  actions: {
    flexDirection: "row",
    gap: 12,
    alignSelf: Platform.isTV ? "center" : "stretch",
    width: Platform.isTV ? 420 : undefined,
    marginTop: 8,
  },
  dots: {
    position: "absolute",
    bottom: 10,
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "center",
    gap: 6,
  },
  pageDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "rgba(255,255,255,0.3)",
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 20,
  },
  topBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: "rgba(255,255,255,0.12)",
    alignItems: "center",
    justifyContent: "center",
  },
  brand: {
    color: C.text,
    fontSize: 26,
    fontWeight: "900",
    letterSpacing: -0.6,
    flexShrink: 1,
    marginRight: 10,
  },
  right: { flexShrink: 0 },
  lead: { flexShrink: 1, marginRight: 10 },
  badgeRow: { flexDirection: "row", paddingHorizontal: 20, marginTop: 6 },
});
