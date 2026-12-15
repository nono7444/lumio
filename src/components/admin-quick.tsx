// Réglages (admin) : en haut de l'écran, les rapports d'erreur et le redémarrage du serveur Lumio.
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert } from 'react-native';

import { toast } from '@/components/toast';
import { ListGroup, ListItem } from '@/components/ui';
import { serverCall } from '@/lib/chat';
import { errorsApi } from '@/lib/errors';
import { useSettings } from '@/lib/settings';

export function AdminQuickActions() {
  const { settings } = useSettings();
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // Nombre de problèmes à regarder, relu à chaque retour sur l'écran
  useFocusEffect(
    useCallback(() => {
      errorsApi
        .list(settings)
        .then((l) => setOpen(l.filter((i) => i.status === 'open').length))
        .catch(() => setOpen(null));
    }, [settings])
  );
  const restart = () =>
    Alert.alert('Redémarrer le serveur Lumio ?', 'Seul Lumio redémarre (pas Jellyfin ni la machine). Coupure d’environ 20 secondes.', [
      { text: 'Annuler', style: 'cancel' },
      {
        text: 'Redémarrer',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          serverCall<{ message?: string }>(settings, '/api/admin/server/restart', { method: 'POST', body: '{}' })
            .then((r) => toast(r?.message ?? 'Redémarrage lancé'))
            .catch((e) => toast(e instanceof Error && !/404/.test(e.message) ? e.message : 'Mets d’abord le serveur à jour (3.240)'))
            .finally(() => setTimeout(() => setBusy(false), 20000));
        },
      },
    ]);
  return (
    <ListGroup title="Serveur Lumio">
      <ListItem
        icon="bug-outline"
        label="Rapports d’erreur"
        value={open == null ? null : open ? `${open} à regarder` : 'Aucun'}
        onPress={() => router.push('/errors')}
      />
      <ListItem icon="refresh-circle-outline" label={busy ? 'Redémarrage en cours…' : 'Redémarrer le serveur Lumio'} onPress={busy ? undefined : restart} />
    </ListGroup>
  );
}
