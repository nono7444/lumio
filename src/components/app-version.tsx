// Réglages → Application : version installée, dernière version publiée, bouton « Vérifier ».
import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { Linking, Platform, StyleSheet, Text, View } from "react-native";

import { toast } from "@/components/toast";
import { installUpdate, iosDirectInstall, useServerUpdate } from "@/lib/app-install";
import { useSettings } from "@/lib/settings";
import { Button, Section } from "@/components/ui";
import { C, R } from "@/constants/theme";
import {
  MAC_DMG_URL,
  APP_VERSION,
  checkForUpdate,
  cleanNotes,
  RELEASES_URL,
  useAppUpdate,
} from "@/lib/app-update";

export function AppVersionSection() {
  const update = useAppUpdate();
  const { settings } = useSettings();
  const server = useServerUpdate(settings);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState<number | null>(null);
  const notes = cleanNotes(update?.notes);
  // iPhone : version signée par le serveur Lumio → installation directe depuis l'appli
  const iosDirect = iosDirectInstall(server, update?.version);
  const canInstall = Platform.OS === "android" ? !Platform.isTV : iosDirect;
  const doInstall = async () => {
    setInstalling(0);
    try {
      const msg = await installUpdate(settings, (p) => setInstalling(p));
      if (msg) toast(msg, "info", 5000);
    } catch (e: any) {
      toast(e?.message ?? "Mise à jour impossible", "error");
    } finally {
      setInstalling(null);
    }
  };

  return (
    <Section title="Application">
      <View style={{ gap: 12 }}>
        <View style={styles.row}>
          <View
            style={[
              styles.icon,
              { backgroundColor: update ? C.accent : C.surfaceHigh },
            ]}
          >
            <Ionicons
              name={update ? "arrow-down-circle" : "checkmark-circle"}
              size={22}
              color={update ? "#fff" : C.success}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Lumio {APP_VERSION}</Text>
            <Text style={styles.dim}>
              {update
                ? `La version ${update.version} est disponible`
                : "À jour"}
            </Text>
          </View>
        </View>
        {update ? (
          <View style={styles.box}>
            {notes ? (
              <Text style={[styles.dim, { color: C.text }]}>{notes}</Text>
            ) : null}
            <Text style={styles.dim}>
              {Platform.OS === "android"
                ? "Touche « Installer la mise à jour » : Lumio la télécharge puis Android te demande de l’installer par-dessus. Tes réglages et ta connexion sont conservés."
                : Platform.OS === "web"
                ? "Clique sur « Télécharger », ouvre le fichier .dmg et glisse Lumio dans Applications (remplacer). Tes réglages et ta connexion sont conservés."
                : iosDirect
                ? "Touche « Installer la mise à jour », puis « Installer » : Lumio se ferme, se met à jour et réapparaît sur l’écran d’accueil. Tes réglages et ta connexion sont conservés."
                : "Ouvre FlareStore, onglet des mises à jour (ou la source Lumio), puis « Mettre à jour ». Tes réglages et ta connexion sont conservés."}
            </Text>
            {canInstall ? (
              <Button
                title={
                  installing != null && Platform.OS === "android"
                    ? `Téléchargement… ${Math.round(installing * 100)} %`
                    : "Installer la mise à jour"
                }
                icon="download-outline"
                loading={installing != null && Platform.OS !== "android"}
                disabled={installing != null}
                onPress={doInstall}
              />
            ) : Platform.OS === "web" ? (
              <Button title="Télécharger la mise à jour" icon="download-outline" onPress={() => Linking.openURL(MAC_DMG_URL)} />
            ) : null}
          </View>
        ) : null}
        {/* APK : bouton toujours là, qui télécharge la dernière version depuis la bonne adresse */}
        {Platform.OS === "android" && !Platform.isTV && !update ? (
          <Button
            title="Installer la dernière version"
            icon="download-outline"
            variant="secondary"
            disabled={installing != null}
            onPress={doInstall}
          />
        ) : null}
        <View style={{ flexDirection: "row", gap: 10 }}>
          <Button
            title="Vérifier"
            icon="refresh"
            variant="secondary"
            loading={checking}
            style={{ flex: 1 }}
            onPress={async () => {
              setChecking(true);
              await checkForUpdate();
              setChecking(false);
              toast("Vérification faite", "info", 2500);
            }}
          />
          <Button
            title="Nouveautés"
            icon="newspaper-outline"
            variant="secondary"
            style={{ flex: 1 }}
            onPress={() => Linking.openURL(RELEASES_URL)}
          />
        </View>
      </View>
    </Section>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  icon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  title: { color: C.text, fontSize: 16, fontWeight: "700" },
  dim: { color: C.textDim, fontSize: 13, lineHeight: 18 },
  box: {
    backgroundColor: C.surfaceHigh,
    borderRadius: R.md,
    padding: 12,
    gap: 6,
  },
});
