// Lumio Livres : catégories perso (comme Tachimanga) — « À lire », « Favoris », « Avec les enfants »…
// Gardées sur le téléphone. Une collection (clé de série) ou un tome seul (id) peut être dans plusieurs catégories.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

type Store = { cats: string[]; map: Record<string, string[]> };
const KEY = 'lumio:livres-categories';
let store: Store = { cats: [], map: {} };
let loaded = false;
const subs = new Set<(s: Store) => void>();

function emit(next: Store) {
  store = next;
  AsyncStorage.setItem(KEY, JSON.stringify(next)).catch(() => {});
  subs.forEach((f) => f(next));
}

export function useBookCategories() {
  const [s, setS] = useState(store);
  useEffect(() => {
    subs.add(setS);
    if (!loaded) {
      loaded = true;
      AsyncStorage.getItem(KEY)
        .then((r) => r && emit({ cats: [], map: {}, ...JSON.parse(r) }))
        .catch(() => {});
    }
    return () => void subs.delete(setS);
  }, []);
  return s;
}

export const categoriesOf = (id: string) => store.map[id] ?? [];

export function addCategory(name: string) {
  const n = name.trim().slice(0, 30);
  if (!n || store.cats.some((c) => c.toLowerCase() === n.toLowerCase())) return;
  emit({ ...store, cats: [...store.cats, n] });
}

export function removeCategory(name: string) {
  const map: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(store.map)) {
    const left = v.filter((c) => c !== name);
    if (left.length) map[k] = left;
  }
  emit({ cats: store.cats.filter((c) => c !== name), map });
}

export function toggleCategory(id: string, name: string) {
  const cur = store.map[id] ?? [];
  const next = cur.includes(name) ? cur.filter((c) => c !== name) : [...cur, name];
  const map = { ...store.map };
  if (next.length) map[id] = next;
  else delete map[id];
  emit({ ...store, map });
}
