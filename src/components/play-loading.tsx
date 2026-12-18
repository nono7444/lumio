// Écran d'attente avant la lecture : l'affiche floutée, le titre, une roue de chargement et une phrase courte.
// Simple et identique partout (recherche du lien, ouverture du lecteur) : pas d'animation d'intro.
import { Image } from 'expo-image';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

export function PlayLoading({ backdrop, title, label }: { backdrop?: string | null; title?: string | null; label?: string }) {
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {backdrop ? <Image source={{ uri: backdrop }} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={18} /> : null}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.65)' }]} />
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#fff" />
        {title ? (
          <Text style={styles.title} numberOfLines={2}>
            {title}
          </Text>
        ) : null}
        {label ? <Text style={styles.label}>{label}</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 12 },
  title: { color: '#fff', fontSize: 20, fontWeight: '700', textAlign: 'center', letterSpacing: -0.3, marginTop: 6 },
  label: { color: 'rgba(255,255,255,0.7)', fontSize: 14, textAlign: 'center' },
});
