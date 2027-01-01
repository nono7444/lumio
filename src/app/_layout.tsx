// En tout premier : fetch plus robuste (requêtes coupées par iOS relancées)
import '@/lib/net';
// TV : taille de l'interface (doit passer avant les écrans)
import { TvScaleRoot } from '@/lib/tv-ui';
import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Platform, View } from 'react-native';

import '@/lib/web-dialogs';
import { ChoiceSheetHost } from '@/components/choice-sheet';
import { FolderPickerHost } from '@/components/folder-picker';
import { Toasts } from '@/components/toast';
import { UpdateBanner } from '@/components/update-banner';
import { C } from '@/constants/theme';
import { SettingsProvider, useSettings } from '@/lib/settings';
import { useSharedTmdbKey } from '@/lib/shared-config';
import { useAppBadge } from '@/lib/badge';
import { useWidgetSync } from '@/lib/widget';
import { useErrorReporter } from '@/lib/errors';

SplashScreen.preventAutoHideAsync().catch(() => {});

const theme = {
  ...DarkTheme,
  colors: { ...DarkTheme.colors, background: C.bg, card: C.bg, primary: C.accent, text: C.text, border: C.border },
};

function Root() {
  const { ready, settings } = useSettings();
  useWidgetSync();
  useAppBadge();
  useSharedTmdbKey();
  // Plantages et erreurs de lecture → serveur Lumio (Profil → Serveur → Erreurs des applis)
  useErrorReporter();
  useEffect(() => {
    // L'écran de démarrage natif laisse la place au logo animé, qui reste affiché jusqu'à ce que l'appli soit prête
    SplashScreen.hideAsync().catch(() => {});
    // Portrait partout, sauf le lecteur qui déverrouille la rotation
    if (!Platform.isTV) ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
  }, [ready]);
  if (!ready) return null;

  return (
    <TvScaleRoot value={settings.tvScale}>
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: C.bg },
      }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="login" options={{ animation: 'fade' }} />
      <Stack.Screen name="media/[type]/[id]" options={{ animation: 'fade_from_bottom' }} />
      <Stack.Screen name="jellyfin/[id]" options={{ animation: 'fade_from_bottom' }} />
      <Stack.Screen name="customize" options={{ presentation: 'modal' }} />
      <Stack.Screen name="customize-tabs" options={{ presentation: 'modal' }} />
      <Stack.Screen name="appearance" />
      <Stack.Screen name="rewards" options={{ presentation: 'modal' }} />
      <Stack.Screen name="users" options={{ presentation: 'modal' }} />
      <Stack.Screen name="ideas" options={{ presentation: 'modal' }} />
      <Stack.Screen name="lumio-auto" options={{ presentation: 'modal' }} />
      <Stack.Screen name="sessions" options={{ presentation: 'modal' }} />
      <Stack.Screen name="dns-ps5" options={{ presentation: 'modal' }} />
      <Stack.Screen name="downloads" options={{ presentation: 'modal' }} />
      <Stack.Screen name="secour" options={{ presentation: 'modal' }} />
      <Stack.Screen name="files" options={{ presentation: 'modal' }} />
      <Stack.Screen name="live-sources" options={{ presentation: 'modal' }} />
      <Stack.Screen name="iptv-watch" options={{ presentation: 'modal' }} />
      <Stack.Screen name="invite" options={{ animation: 'fade' }} />
      <Stack.Screen name="connect-tv" options={{ presentation: 'modal' }} />
      <Stack.Screen name="watch" options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="profiles" options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="profile-edit" options={{ presentation: 'modal' }} />
      <Stack.Screen name="twitch-login" options={{ presentation: 'modal' }} />
      <Stack.Screen name="series/[key]" options={{ animation: 'fade_from_bottom' }} />
      <Stack.Screen name="audio-cover" options={{ presentation: 'modal' }} />
      <Stack.Screen name="ebook-cover" options={{ presentation: 'modal' }} />
      <Stack.Screen name="ebook/[id]" options={{ animation: 'fade_from_bottom' }} />
      <Stack.Screen name="reader" options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom', gestureEnabled: false }} />
      <Stack.Screen name="audiobook/[id]" options={{ animation: 'fade_from_bottom' }} />
      <Stack.Screen name="listening" options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom' }} />
      {/* Venu de l'écran de chargement (même fond, même logo) : aucune animation, sinon la fiche réapparaît entre les deux */}
      <Stack.Screen
        name="player"
        options={({ route }) => ({
          animation: (route.params as { veil?: string } | undefined)?.veil ? 'none' : 'fade',
          presentation: 'fullScreenModal',
          gestureEnabled: false,
        })}
      />
    </Stack>
    </TvScaleRoot>
  );
}

/** Lancement : simple écran noir le temps de lire les réglages (plus d'animation). */
function LaunchOverlays() {
  const { ready } = useSettings();
  if (ready) return null;
  return <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 200, backgroundColor: '#000' }} />;
}

export default function RootLayout() {
  return (
    <ThemeProvider value={theme}>
      <SettingsProvider>
        <StatusBar style="light" />
        <Root />
        <FolderPickerHost />
      <ChoiceSheetHost />
        <UpdateBanner />
        <Toasts />
        <LaunchOverlays />
      </SettingsProvider>
    </ThemeProvider>
  );
}
