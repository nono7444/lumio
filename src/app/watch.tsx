// Ancienne route du bouton « Lire » : elle ouvre maintenant directement le lecteur, qui cherche quoi lire lui-même.
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { View } from 'react-native';

export default function Watch() {
  const p = useLocalSearchParams<Record<string, string>>();
  useEffect(() => {
    router.replace({ pathname: '/player', params: { ...p, kind: 'watch' } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <View style={{ flex: 1, backgroundColor: '#000' }} />;
}
