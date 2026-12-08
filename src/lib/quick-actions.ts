// Raccourcis sur l'icône de l'appli (appui long sur Lumio) : « Reprendre » (dernier titre en cours) et « Rechercher ».
import * as QuickActions from 'expo-quick-actions';
import { router } from 'expo-router';
import { useEffect } from 'react';
import { Platform } from 'react-native';

import type { JfItem } from './jellyfin';

const ON = Platform.OS === 'ios' || (Platform.OS === 'android' && !Platform.isTV);
let lastKey = '';

/** Met à jour les raccourcis avec le titre à reprendre (appelé quand la rangée « Reprendre » se charge). */
export function setQuickActions(resume?: JfItem | null) {
  if (!ON) return;
  const key = resume?.Id ?? '-';
  if (key === lastKey) return;
  lastKey = key;
  const items: QuickActions.Action[] = [];
  if (resume && (resume.Type === 'Movie' || resume.Type === 'Episode')) {
    const ep = resume.Type === 'Episode';
    const title = ep ? `${resume.SeriesName ?? ''} · S${resume.ParentIndexNumber ?? 0}E${resume.IndexNumber ?? 0}` : resume.Name;
    const start = String(Math.round((resume.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000));
    const q = new URLSearchParams({ kind: 'jellyfin', itemId: resume.Id, title: title ?? '', subtitle: ep ? (resume.Name ?? '') : String(resume.ProductionYear ?? ''), start });
    items.push({ id: 'resume', title: 'Reprendre', subtitle: title ?? null, icon: Platform.OS === 'ios' ? 'symbol:play.fill' : null, params: { href: `/player?${q.toString()}` } });
  }
  items.push({ id: 'search', title: 'Rechercher', icon: Platform.OS === 'ios' ? 'search' : null, params: { href: '/search' } });
  QuickActions.setItems(items).catch(() => {});
}

/** Ouvre l'écran du raccourci choisi (au lancement ou appli déjà ouverte). */
export function useQuickActionsRouting() {
  useEffect(() => {
    if (!ON) return;
    const go = (a?: QuickActions.Action | null) => {
      const href = a?.params?.href;
      if (typeof href === 'string') setTimeout(() => router.push(href as never), 300);
    };
    go(QuickActions.initial);
    const sub = QuickActions.addListener((a) => go(a));
    return () => sub?.remove();
  }, []);
}
