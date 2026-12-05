// Réglage iOS / Android « Réduire les animations » : lu une fois puis suivi en direct.
import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

let reduced = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((v) => (reduced = v))
  .catch(() => {});
AccessibilityInfo.addEventListener('reduceMotionChanged', (v) => (reduced = v));

/** Valeur actuelle, utilisable hors composant (animations lancées à la main). */
export const reduceMotion = () => reduced;

/** Hook : true quand l'utilisateur a demandé moins d'animations. */
export function useReduceMotion() {
  const [v, setV] = useState(reduced);
  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then(setV).catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setV);
    return () => sub.remove();
  }, []);
  return v;
}
