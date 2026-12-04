import { Ionicons } from "@expo/vector-icons";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { FocusPressable as Pressable } from "@/components/tv";

import { Picker, Toggle } from "@/components/arr-section";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { FolderCard } from "@/components/folder-card";
import {
  Button,
  Field,
  ScreenTitle,
  Section,
  SectionCollapse,
  SectionGroup,
} from "@/components/ui";
import { ADDONS_ENABLED } from "@/constants/features";
import { C, R, TAB_SPACE } from "@/constants/theme";
import { AppVersionSection } from "@/components/app-version";
import { ConnectTvButton } from "@/components/connect-tv";
import { useAppUpdate } from "@/lib/app-update";
import { ChatSection, ThemeSection } from "@/components/extra-sections";
import {
  ServerStatusSection,
  SimpleServerDot,
} from "@/components/server-status";
import { ProfileRank } from "@/components/rank-shield";
import { DEFAULT_TV_SCALE, TV_SCALES } from "@/lib/tv-ui";
import { NotifySubscribeSection } from "@/components/notify-subscribe";
import { AutoServerScreen } from "@/components/auto-server";
import { IS_AUTO, LUMIO_AUTO_URL } from "@/lib/variant";
import * as Linking from "expo-linking";
import { HOME_BACKGROUNDS, pickHomePhoto } from "@/components/home-backdrop";
import {
  Addon,
  DEFAULT_ADDON,
  isManager,
  useSettings,
  type HomeBackground,
} from "@/lib/settings";
import { logout as logoutJellyfin, QUALITIES } from "@/lib/jellyfin";
import { useServerRequests } from "@/lib/requests";
import { tmdb as tmdbApi } from "@/lib/tmdb";
import {
  catalogKey,
  fetchManifest,
  isBrowsable,
  resolveAddon,
  type StremioManifest,
} from "@/lib/stremio";

function AddonCard({
  addon,
  onChange,
  onRemove,
}: {
  addon: Addon;
  onChange: (a: Addon) => void;
  onRemove: () => void;
}) {
  const [manifest, setManifest] = useState<StremioManifest | null>(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    fetchManifest(addon.base)
      .then(setManifest)
      .catch((e) => setErr(String(e?.message ?? e)));
  }, [addon.base]);

  const catalogs = (manifest?.catalogs ?? []).filter(isBrowsable);
  const hidden = new Set(addon.hidden ?? []);

  return (
    <View style={styles.addon}>
      <Pressable onPress={() => setOpen((o) => !o)} style={styles.addonHead}>
        <View style={{ flex: 1 }}>
          <Text style={styles.addonName}>{addon.name}</Text>
          <Text style={styles.addonUrl} numberOfLines={1}>
            {err
              ? `Erreur : ${err}`
              : [
                  catalogs.length
                    ? `${catalogs.length - [...hidden].filter((h) => catalogs.some((c) => catalogKey(c) === h)).length}/${catalogs.length} catalogues`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || "…"}
          </Text>
        </View>
        <Ionicons
          name={open ? "chevron-up" : "chevron-down"}
          size={18}
          color={C.textDim}
        />
      </Pressable>
      {open && (
        <View style={{ marginTop: 10, gap: 4 }}>
          {catalogs.map((c) => {
            const k = catalogKey(c);
            return (
              <View key={k} style={styles.catRow}>
                <Text style={styles.catName} numberOfLines={1}>
                  {c.name || c.id}{" "}
                  <Text style={styles.addonUrl}>({c.type})</Text>
                </Text>
                <Switch
                  value={!hidden.has(k)}
                  trackColor={{ true: C.success, false: C.border }}
                  onValueChange={(v) => {
                    const next = new Set(hidden);
                    if (v) next.delete(k);
                    else next.add(k);
                    onChange({ ...addon, hidden: [...next] });
                  }}
                />
              </View>
            );
          })}
          <Text style={[styles.addonUrl, { marginTop: 6 }]} selectable>
            {addon.base}
          </Text>
          <Button
            title="Retirer l'addon"
            icon="trash-outline"
            variant="danger"
            onPress={onRemove}
            style={{ marginTop: 8 }}
          />
        </View>
      )}
    </View>
  );
}

export default function SettingsTab() {
  // Lumio Auto : l'onglet « Serveur » de l'admin ; Lumio : le profil de la famille, sans outils d'admin
  return IS_AUTO ? <AutoServerScreen /> : <SettingsScreen />;
}

function SettingsScreen() {
  const { settings, update } = useSettings();
  // Sections repliées : « Tout ouvrir » / « Tout fermer » en haut
  const [allOpen, setAllOpen] = useState<boolean | null>(null);
  const [collapseVersion, setCollapseVersion] = useState(0);
  const insets = useSafeAreaInsets();
  const manager = isManager(settings);
  const serverReq = useServerRequests();
  const appUpdate = useAppUpdate();

  // Radarr / Sonarr sont configurés uniquement sur le serveur Lumio (docker-compose) :
  // on efface les anciennes clés qui seraient restées sur le téléphone
  useEffect(() => {
    if (settings.radarr.apiKey || settings.sonarr.apiKey)
      update({
        radarr: { ...settings.radarr, url: "", apiKey: "" },
        sonarr: { ...settings.sonarr, url: "", apiKey: "" },
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [tmdb, setTmdb] = useState(settings.tmdbKey);
  const [testing, setTesting] = useState(false);
  const [addonUrl, setAddonUrl] = useState("");
  const [adding, setAdding] = useState(false);

  async function saveTmdb() {
    const key = tmdb.trim();
    setTesting(true);
    try {
      await tmdbApi.trending({ ...settings, tmdbKey: key });
      await update({ tmdbKey: key });
      Alert.alert("TMDB OK ✅", "La clé fonctionne.");
    } catch (e: any) {
      Alert.alert("Clé TMDB refusée", e?.message ?? String(e));
    } finally {
      setTesting(false);
    }
  }

  async function addAddon() {
    if (!addonUrl.trim()) return;
    setAdding(true);
    try {
      const { base, manifest: m } = await resolveAddon(addonUrl);
      if (settings.addons.some((a) => a.base === base)) {
        Alert.alert("Déjà ajouté", "Cet addon est déjà dans ta liste.");
        return;
      }
      const browsable = (m.catalogs ?? []).filter(isBrowsable);
      // Lumio n'utilise que les catalogues des addons (listes de titres) ; la lecture et les téléchargements passent par Jellyfin / Radarr / Sonarr
      if (browsable.length === 0) {
        Alert.alert(
          "Addon non pris en charge",
          `« ${m.name} » ne propose pas de catalogue. Lumio n'utilise que les catalogues des addons, pas leurs flux.`,
        );
        return;
      }
      await update({ addons: [...settings.addons, { base, name: m.name }] });
      setAddonUrl("");
      Alert.alert(
        "Addon ajouté",
        [
          browsable.length
            ? `${browsable.length} catalogue(s) sur l'accueil`
            : null,
          null,
        ]
          .filter(Boolean)
          .join(" · "),
      );
    } catch (e: any) {
      Alert.alert(
        "Addon introuvable",
        `Impossible de lire le manifest (${e?.message ?? e}).`,
      );
    } finally {
      setAdding(false);
    }
  }

  function moveAddon(i: number, dir: -1 | 1) {
    const list = [...settings.addons];
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    update({ addons: list });
  }

  // Famille (pas admin) : Profil réduit à l'essentiel — le rang, l'état des serveurs (info seulement) et se déconnecter
  if (
    settings.jellyfin &&
    settings.jellyfin.isAdmin === false &&
    !Platform.isTV
  ) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: C.bg }}
        contentContainerStyle={{
          paddingTop: insets.top,
          paddingHorizontal: 16,
          paddingBottom: TAB_SPACE,
          gap: 16,
        }}
      >
        <View style={{ marginHorizontal: -16 }}>
          <ScreenTitle title="Profil" />
        </View>
        {appUpdate ? <AppVersionSection /> : null}
        <View style={styles.memberCard}>
          <ProfileRank />
          <Button
            title="Mon rang et mes récompenses"
            icon="trophy-outline"
            variant="secondary"
            onPress={() => router.push("/rewards")}
          />
        </View>
        <ServerStatusSection />
        <Button
          title="Se déconnecter"
          icon="log-out-outline"
          variant="danger"
          onPress={async () => {
            await logoutJellyfin(settings);
            if (
              settings.household?.owner &&
              settings.household.owner.token !== settings.jellyfin?.token
            )
              await logoutJellyfin({
                ...settings,
                jellyfin: settings.household.owner,
              });
            await update({
              jellyfin: null,
              household: null,
              skipJellyfin: false,
            });
            router.replace("/login");
          }}
        />
      </ScrollView>
    );
  }

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <SectionCollapse.Provider
        value={{
          enabled: !Platform.isTV,
          all: allOpen,
          version: collapseVersion,
        }}
      >
        <ScrollView
          style={{ flex: 1, backgroundColor: C.bg }}
          contentContainerStyle={{
            paddingTop: insets.top,
            paddingHorizontal: 16,
            paddingBottom: TAB_SPACE,
          }}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ marginHorizontal: -16 }}>
            <ScreenTitle
              title="Profil"
              right={
                Platform.isTV ? undefined : (
                  <Pressable
                    onPress={() => {
                      const next = !(allOpen ?? false);
                      setAllOpen(next);
                      setCollapseVersion((v) => v + 1);
                    }}
                    hitSlop={8}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: 16,
                      backgroundColor: C.surface,
                    }}
                  >
                    <Ionicons
                      name={allOpen ? "contract-outline" : "expand-outline"}
                      size={15}
                      color={C.text}
                    />
                    <Text
                      style={{ color: C.text, fontSize: 13, fontWeight: "700" }}
                    >
                      {allOpen ? "Tout fermer" : "Tout ouvrir"}
                    </Text>
                  </Pressable>
                )
              }
            />
          </View>
          {appUpdate ? <AppVersionSection /> : null}
          {Platform.isTV ? null : <SimpleServerDot />}
          {/* Admin : tous les outils sont dans l'appli Lumio Auto */}
          {settings.jellyfin?.isAdmin && !Platform.isTV ? (
            <Section title="Administration" id="admin-lumio-auto">
              <Text style={styles.help}>
                Serveur, Lumio Auto, torrents, ratio, demandes à valider,
                utilisateurs et mises à jour sont dans l’appli Lumio Auto.
              </Text>
              <Button
                title="Ouvrir Lumio Auto"
                icon="flash-outline"
                variant="secondary"
                onPress={() =>
                  Linking.openURL(LUMIO_AUTO_URL).catch(() =>
                    Alert.alert(
                      "Lumio Auto",
                      "Installe Lumio Auto depuis FlareStore (même source que Lumio) ou avec l’APK lumio-auto-android.apk.",
                    ),
                  )
                }
              />
            </Section>
          ) : null}
          {/* Admin : disque des livres audio et des livres (univers Livres audio et Livres) */}
          {settings.jellyfin?.isAdmin && !Platform.isTV && !IS_AUTO ? (
            <Section title="Livres et livres audio" id="admin-livres">
              <View style={{ gap: 18 }}>
                <FolderCard
                  kind="audio"
                  title="Livres audio sur le serveur"
                  flat
                />
                <FolderCard kind="books" title="Livres sur le serveur" flat />
              </View>
            </Section>
          ) : null}
          {/* TV : profil épuré (serveur, demandes, idées, clés et options téléphone masqués) */}
          <SectionGroup title="Compte et serveur" id="grp-serveur">
            <Section title="Jellyfin">
              {settings.jellyfin ? (
                <View style={{ gap: 12 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <View
                      style={[
                        styles.avatar,
                        settings.jellyfin.profile && {
                          backgroundColor: settings.jellyfin.profile.color,
                        },
                      ]}
                    >
                      <Text style={styles.avatarText}>
                        {settings.jellyfin.profile?.avatar ??
                          settings.jellyfin.userName.slice(0, 1).toUpperCase()}
                      </Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.addonName}>
                        {settings.jellyfin.userName}
                      </Text>
                      <Text style={styles.addonUrl} numberOfLines={1}>
                        {settings.jellyfin.isAdmin === false
                          ? "Utilisateur"
                          : "Administrateur"}
                        {settings.jellyfin.serverName
                          ? ` · ${settings.jellyfin.serverName}`
                          : ""}
                      </Text>
                    </View>
                  </View>
                  {settings.household || settings.jellyfin.isAdmin ? (
                    <Button
                      title={
                        settings.household?.count
                          ? "Changer de profil"
                          : "Profils de la famille"
                      }
                      icon="people-circle-outline"
                      variant="secondary"
                      onPress={() => router.push("/profiles")}
                    />
                  ) : null}
                  <ConnectTvButton />
                  <Button
                    title="Se déconnecter"
                    icon="log-out-outline"
                    variant="danger"
                    onPress={async () => {
                      await logoutJellyfin(settings);
                      if (
                        settings.household?.owner &&
                        settings.household.owner.token !==
                          settings.jellyfin?.token
                      )
                        await logoutJellyfin({
                          ...settings,
                          jellyfin: settings.household.owner,
                        });
                      await update({
                        jellyfin: null,
                        household: null,
                        skipJellyfin: false,
                      });
                      router.replace("/login");
                    }}
                  />
                </View>
              ) : (
                <Button
                  title="Se connecter à Jellyfin"
                  icon="log-in-outline"
                  onPress={() => router.push("/login")}
                />
              )}
            </Section>

            {Platform.isTV || settings.jellyfin?.isAdmin === false ? null : (
              <ChatSection />
            )}

            {serverReq && !Platform.isTV ? (
              <Section title="Idées & signalements">
                <Text style={styles.help}>
                  Propose une idée ou signale un bug. L’admin la reçoit en
                  notification.
                </Text>
                <Button
                  title="Idées & signalements"
                  icon="bulb-outline"
                  variant="secondary"
                  onPress={() => router.push("/ideas")}
                />
              </Section>
            ) : null}
          </SectionGroup>

          {serverReq && !Platform.isTV ? <NotifySubscribeSection /> : null}

          <ThemeSection />

          {Platform.isTV ? (
            <Section title="Télévision">
              <Picker
                label="Taille de l’interface"
                options={TV_SCALES.map((o) => ({
                  value: o.value,
                  label: o.label,
                }))}
                value={settings.tvScale ?? DEFAULT_TV_SCALE}
                onChange={(v) => update({ tvScale: v })}
              />
            </Section>
          ) : null}

          {settings.chatUrl && settings.jellyfin && !Platform.isTV ? (
            <Section title="Récompenses">
              <Text
                style={{
                  color: C.textDim,
                  fontSize: 13,
                  lineHeight: 19,
                  marginBottom: 10,
                }}
              >
                Ton grade, tes badges et le classement de la famille (heures
                regardées, notes, J’aime, demandes…).
              </Text>
              <Button
                title="Voir mes récompenses"
                icon="trophy-outline"
                variant="secondary"
                onPress={() => router.push("/rewards")}
              />
            </Section>
          ) : null}

          <Section title="Personnalisation">
            <Button
              title="Accueil et onglets"
              icon="options-outline"
              variant="secondary"
              onPress={() => router.push("/customize")}
            />
            {Platform.isTV ? null : (
              <Button
                title="Apparence (couleurs, formes, reflet)"
                icon="color-palette-outline"
                variant="secondary"
                onPress={() => router.push("/appearance")}
                style={{ marginTop: 10 }}
              />
            )}
            {Platform.isTV ? null : (
              <View style={{ marginTop: 12, gap: 10 }}>
                <Picker
                  label="Fond de l'accueil"
                  options={HOME_BACKGROUNDS}
                  value={settings.homeBackground ?? "titles"}
                  onChange={async (v) => {
                    if (v === "photo" && !settings.homeBackgroundPhoto) {
                      try {
                        const uri = await pickHomePhoto();
                        if (uri)
                          update({
                            homeBackground: "photo",
                            homeBackgroundPhoto: uri,
                          });
                      } catch (e: any) {
                        Alert.alert("Photo", e?.message ?? String(e));
                      }
                      return;
                    }
                    update({ homeBackground: v as HomeBackground });
                  }}
                />
                {settings.homeBackground === "photo" ? (
                  <Button
                    title="Changer de photo"
                    icon="image-outline"
                    variant="secondary"
                    small
                    onPress={async () => {
                      try {
                        const uri = await pickHomePhoto();
                        if (uri)
                          update({
                            homeBackground: "photo",
                            homeBackgroundPhoto: uri,
                          });
                      } catch (e: any) {
                        Alert.alert("Photo", e?.message ?? String(e));
                      }
                    }}
                  />
                ) : null}
              </View>
            )}
          </Section>

          {ADDONS_ENABLED && !Platform.isTV ? (
            <Section title="Addons Stremio">
              <Text style={styles.help}>
                Colle l'URL du manifest d'un addon de catalogue (stremio://… ou
                https://…/manifest.json). Ses catalogues apparaissent en lignes
                sur l'accueil ; un titre absent du serveur se demande comme
                d'habitude.
              </Text>
              <Field
                label="URL de l'addon"
                value={addonUrl}
                onChangeText={setAddonUrl}
                placeholder="https://…/manifest.json"
                keyboardType="url"
              />
              <Button
                title="Ajouter"
                icon="add"
                onPress={addAddon}
                loading={adding}
                disabled={!addonUrl.trim()}
              />

              <View style={{ marginTop: 16, gap: 10 }}>
                {settings.addons.map((a, i) => (
                  <View key={a.base} style={{ flexDirection: "row", gap: 8 }}>
                    <View style={styles.order}>
                      <Pressable onPress={() => moveAddon(i, -1)} hitSlop={6}>
                        <Ionicons
                          name="chevron-up"
                          size={18}
                          color={i === 0 ? C.border : C.textDim}
                        />
                      </Pressable>
                      <Pressable onPress={() => moveAddon(i, 1)} hitSlop={6}>
                        <Ionicons
                          name="chevron-down"
                          size={18}
                          color={
                            i === settings.addons.length - 1
                              ? C.border
                              : C.textDim
                          }
                        />
                      </Pressable>
                    </View>
                    <View style={{ flex: 1 }}>
                      <AddonCard
                        addon={a}
                        onChange={(next) =>
                          update({
                            addons: settings.addons.map((x) =>
                              x.base === a.base ? next : x,
                            ),
                          })
                        }
                        onRemove={() =>
                          update({
                            addons: settings.addons.filter(
                              (x) => x.base !== a.base,
                            ),
                          })
                        }
                      />
                    </View>
                  </View>
                ))}
                {!settings.addons.some(
                  (a) => a.base === DEFAULT_ADDON.base,
                ) && (
                  <Button
                    title="Ajouter Cinemeta (catalogue officiel)"
                    variant="secondary"
                    icon="sparkles-outline"
                    onPress={() =>
                      update({ addons: [...settings.addons, DEFAULT_ADDON] })
                    }
                  />
                )}
              </View>
            </Section>
          ) : null}

          <SectionGroup title="Application" id="grp-appli">
            <Section title="Accueil">
              <View style={styles.catRow}>
                <Text style={styles.catName}>Ligne « Tendances » TMDB</Text>
                <Switch
                  value={settings.showTrending}
                  trackColor={{ true: C.success, false: C.border }}
                  onValueChange={(v) => update({ showTrending: v })}
                />
              </View>
            </Section>

            {/* Clé TMDB : partagée par le serveur Lumio (réglée dans Lumio Auto) ; ici seulement sans serveur */}
            {Platform.isTV || settings.chatUrl ? null : (
              <Section title="TMDB">
                <Field
                  label="Clé API"
                  value={tmdb}
                  onChangeText={setTmdb}
                  placeholder="Clé v3 ou jeton de lecture v4"
                  secureTextEntry
                  hint="Gratuite sur themoviedb.org → Paramètres → API. Sert à la recherche, aux fiches et à relier les catalogues Stremio."
                />
                <Button
                  title="Enregistrer et tester"
                  icon="flash-outline"
                  onPress={saveTmdb}
                  loading={testing}
                  disabled={!tmdb.trim()}
                />
              </Section>
            )}

            <Section title="Lecture">
              {Platform.isTV ? null : (
                <Picker
                  label="Lecteur vidéo"
                  options={[
                    {
                      value: "mpv",
                      label: "mpv (recommandé)",
                      hint: "lit tout, MKV inclus",
                    },
                    { value: "native", label: "Natif", hint: "AirPlay" },
                  ]}
                  value={settings.player}
                  onChange={(v) => update({ player: v as "mpv" | "native" })}
                />
              )}
              <Toggle
                label="Enchaîner l'épisode suivant"
                value={settings.autoNext}
                onChange={(v) => update({ autoNext: v })}
              />
              {Platform.isTV ? null : (
                <Toggle
                  label="Vibrations au toucher"
                  value={settings.haptics === true}
                  onChange={(v) => update({ haptics: v })}
                />
              )}
            </Section>

            {!appUpdate ? <AppVersionSection /> : null}
          </SectionGroup>
        </ScrollView>
      </SectionCollapse.Provider>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  memberCard: {
    gap: 14,
    padding: 16,
    borderRadius: 20,
    backgroundColor: C.surface,
  },
  help: { color: C.textDim, fontSize: 13, lineHeight: 19, marginBottom: 12 },
  addon: { backgroundColor: C.surfaceHigh, borderRadius: R.md, padding: 14 },
  addonHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  addonName: { color: C.text, fontSize: 15, fontWeight: "700" },
  addonUrl: { color: C.textFaint, fontSize: 12, marginTop: 2 },
  catRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingVertical: 4,
  },
  catName: { color: C.text, fontSize: 14, flex: 1 },
  order: { justifyContent: "center", gap: 6 },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: C.text,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#000", fontSize: 18, fontWeight: "800" },
});
