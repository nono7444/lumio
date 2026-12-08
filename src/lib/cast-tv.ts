// « Regarder sur la TV » : le téléphone dépose la lecture sur le serveur Lumio ; Lumio TV (même compte, appli ouverte)
// la récupère dans les 4 secondes et la lance à la même minute (position Jellyfin).
import * as Haptics from 'expo-haptics';

import { toast } from '@/components/toast';
import { serverCall } from './chat';
import { jf, type JfItem } from './jellyfin';
import type { Settings } from './settings';

/** Lance un film ou un épisode de Jellyfin sur Lumio TV. Une série : son prochain épisode. */
export async function castToTv(s: Settings, item: JfItem, fromStart = false) {
  if (!s.chatUrl) {
    toast('Serveur Lumio non configuré : impossible d’envoyer sur la TV', 'error');
    return;
  }
  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  try {
    let target: JfItem | null = item;
    if (item.Type === 'Series') target = await jf.seriesNextUp(s, item.Id).catch(() => null);
    if (!target || (target.Type !== 'Movie' && target.Type !== 'Episode')) {
      toast('Rien à lancer sur la TV pour ce titre', 'error');
      return;
    }
    const episode = target.Type === 'Episode';
    const r = await serverCall<{ ok: boolean; tv: boolean }>(s, '/api/cast', {
      method: 'POST',
      body: JSON.stringify({
        itemId: target.Id,
        seriesId: episode ? target.SeriesId : undefined,
        type: episode ? 'episode' : 'movie',
        title: episode ? (target.SeriesName ?? target.Name) : target.Name,
        season: episode ? target.ParentIndexNumber : undefined,
        episode: episode ? target.IndexNumber : undefined,
        positionSec: fromStart ? 0 : Math.round((target.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000),
        fromStart,
      }),
    });
    const what = episode ? `S${target.ParentIndexNumber}E${target.IndexNumber}` : target.Name;
    toast(r.tv ? `📺 ${what} se lance sur Lumio TV` : `📺 ${what} envoyé : ouvre Lumio TV dans les 2 minutes pour le lancer`, r.tv ? 'ok' : 'info');
  } catch (e: any) {
    toast(e?.message ?? 'Envoi sur la TV impossible', 'error');
  }
}
