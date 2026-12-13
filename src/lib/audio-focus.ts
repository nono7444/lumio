// Un seul son à la fois : quand la musique démarre, le livre audio se met en pause (et l'inverse).
type Owner = 'music' | 'book';
const pausers = new Map<Owner, () => void>();
export const registerAudio = (owner: Owner, pause: () => void) => void pausers.set(owner, pause);
/** Met en pause les autres lecteurs. */
export function claimAudio(owner: Owner) {
  for (const [o, p] of pausers) if (o !== owner) p();
}
