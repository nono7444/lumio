// Typographie façon Apple TV (app TV d'Apple, tvOS) : SF Pro, la police du système sur iPhone (Roboto sur Android).
// Grands titres en gras serré (SF Pro Display), titres de rangée en semi-gras, textes en poids normal,
// infos secondaires plus petites en gris « secondaryLabel » d'Apple. Tailles et espacements des styles iOS.
import type { TextStyle } from 'react-native';

/** Gris des infos secondaires d'Apple (secondaryLabel, mode sombre). */
export const SECONDARY = 'rgba(235,235,245,0.6)';
export const TERTIARY = 'rgba(235,235,245,0.3)';

export const T = {
  /** Titre de page (« Programme TV », « Matchs ») : 34 gras. */
  largeTitle: { fontSize: 34, fontWeight: '700', letterSpacing: 0.37 } as TextStyle,
  /** Grand titre d'affiche (en haut de l'accueil, d'une fiche) : 32 gras, serré. */
  display: { fontSize: 32, fontWeight: '700', letterSpacing: -0.6 } as TextStyle,
  /** Titre de rangée (« Derniers ajouts · Films ») : 20 semi-gras. */
  title2: { fontSize: 20, fontWeight: '600', letterSpacing: -0.45 } as TextStyle,
  title3: { fontSize: 22, fontWeight: '600', letterSpacing: -0.26 } as TextStyle,
  headline: { fontSize: 17, fontWeight: '600', letterSpacing: -0.41 } as TextStyle,
  body: { fontSize: 17, fontWeight: '400', letterSpacing: -0.41 } as TextStyle,
  subhead: { fontSize: 15, fontWeight: '400', letterSpacing: -0.24 } as TextStyle,
  /** Titre sous une affiche : 14 moyen. */
  posterTitle: { fontSize: 14, fontWeight: '500', letterSpacing: -0.15 } as TextStyle,
  footnote: { fontSize: 13, fontWeight: '400', letterSpacing: -0.08 } as TextStyle,
  caption: { fontSize: 12, fontWeight: '400', letterSpacing: 0 } as TextStyle,
  /** Petits titres de section en capitales (réglages) : 13 semi-gras gris. */
  sectionCaps: { fontSize: 13, fontWeight: '600', letterSpacing: 0.5, textTransform: 'uppercase' } as TextStyle,
};
