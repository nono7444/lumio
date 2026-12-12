// Lumio → univers Twitch : briques d'écran façon appli Twitch (fond quasi noir, violet, onglets soulignés,
// pastille rouge des spectateurs). Code écrit pour Lumio.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { FocusPressable as Pressable } from '@/components/tv';
import { tap } from '@/components/ui';
import { SECONDARY } from '@/constants/type';
import { fmtDay, type TwitchGame, type TwitchLive, type TwitchVod } from '@/lib/twitch';
import { fmtClock, fmtViewers, TWITCH, TWITCH_SOFT } from '@/lib/twitch-play';

export const TW_BG = '#15111F';
/** Surfaces en verre clair : elles laissent passer le fond violet */
export const TW_SURFACE = 'rgba(255,255,255,0.09)';
/** Fond des écrans Twitch : le live le plus regardé, très flouté, sur un dégradé violet nuit (plus de noir uni). */
export const TW_FALLBACK: [string, string] = ['#3B1F6E', '#12162A'];

/** Onglets texte soulignés (« Suivis · Live », « Catégories · Chaînes live »). */
export function TwTabs<T extends string>({ tabs, value, onChange, accent = false, right }: { tabs: { id: T; label: string }[]; value: T; onChange: (t: T) => void; accent?: boolean; right?: React.ReactNode }) {
  return (
    <View style={s.tabs}>
      {tabs.map((t) => {
        const on = t.id === value;
        return (
          <Pressable key={t.id} onPress={() => (tap(), onChange(t.id))} style={s.tab} accessibilityRole="tab" accessibilityState={{ selected: on }}>
            <Text style={[s.tabText, on && { color: accent ? TWITCH_SOFT : '#fff' }, !on && { color: 'rgba(255,255,255,0.75)' }]}>{t.label}</Text>
            <View style={[s.tabLine, on && { backgroundColor: accent ? TWITCH_SOFT : '#fff' }]} />
          </Pressable>
        );
      })}
      <View style={{ flex: 1 }} />
      {right}
    </View>
  );
}

/** Pastille rouge + nombre de spectateurs. */
export function Viewers({ n, size = 15 }: { n: number; size?: number }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <View style={[s.dot, { width: size * 0.6, height: size * 0.6, borderRadius: size }]} />
      <Text style={{ color: SECONDARY, fontSize: size }}>{fmtViewers(n)}</Text>
    </View>
  );
}

export function Tag({ label }: { label: string }) {
  return (
    <View style={s.tag}>
      <Text style={s.tagText}>{label}</Text>
    </View>
  );
}

/** Ligne « Live maintenant ! » : vignette à gauche, chaîne, titre, jeu, étiquettes. */
export function LiveRow({ l, gameLabel, busy, onPress, highlight }: { l: TwitchLive; gameLabel?: string | null; busy?: boolean; onPress: () => void; highlight?: boolean }) {
  return (
    <Pressable onPress={onPress} style={[s.row, highlight && s.rowOn]} accessibilityLabel={`${l.name} en direct : ${l.title}`}>
      {highlight ? <View style={s.rowBar} /> : null}
      <View style={s.rowThumb}>
        {l.thumb ? <Image source={l.thumb} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} /> : null}
        <View style={s.thumbViewers}>
          <View style={s.dot} />
          <Text style={s.thumbViewersText}>{fmtViewers(l.viewers)}</Text>
        </View>
        {busy ? (
          <View style={s.busy}>
            <ActivityIndicator color="#fff" />
          </View>
        ) : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {l.avatar ? <Image source={l.avatar} style={s.avatarSm} /> : null}
          <Text numberOfLines={1} style={s.name}>
            {l.name}
          </Text>
        </View>
        <Text numberOfLines={1} style={s.title}>
          {l.title}
        </Text>
        {gameLabel || l.game ? (
          <Text numberOfLines={1} style={s.sub}>
            {gameLabel || l.game}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/** Ligne « Regarder la suite » : vignette avec durée et barre d'avancement. */
export function VodRow({ v, channel, avatar, busy, onPress }: { v: TwitchVod; channel: string; avatar?: string | null; busy?: boolean; onPress: () => void }) {
  const pct = v.progress && v.length ? Math.min(1, v.progress.pos / v.length) : 0;
  const game = v.chapters[0]?.game;
  return (
    <Pressable onPress={onPress} style={s.row} accessibilityLabel={`Reprendre ${v.title}`}>
      <View style={s.rowThumb}>
        {v.thumb ? <Image source={v.thumb} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} /> : null}
        <View style={s.length}>
          <Text style={s.lengthText}>{fmtClock(v.length)}</Text>
        </View>
        {pct > 0 ? (
          <View style={s.progress}>
            <View style={[s.progressFill, { width: `${Math.round(pct * 100)}%` }]} />
          </View>
        ) : null}
        {busy ? (
          <View style={s.busy}>
            <ActivityIndicator color="#fff" />
          </View>
        ) : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {avatar ? <Image source={avatar} style={s.avatarSm} /> : null}
          <Text numberOfLines={1} style={s.name}>
            {channel}
          </Text>
        </View>
        <Text numberOfLines={1} style={s.title}>
          {v.title}
        </Text>
        <Text numberOfLines={1} style={s.sub}>
          {[fmtDay(v.createdAt), game].filter(Boolean).join(' · ')}
        </Text>
      </View>
    </Pressable>
  );
}

/** Grande carte de l'onglet « Live » : vignette pleine largeur, badge Live, spectateurs, chaîne et titre. */
export function LiveCard({ l, width, busy, onPress, gameLabel }: { l: TwitchLive; width: number; busy?: boolean; onPress: () => void; gameLabel?: string | null }) {
  return (
    <Pressable onPress={onPress} style={{ width, marginBottom: 22 }} accessibilityLabel={`${l.name} en direct : ${l.title}`}>
      <View style={{ width, height: Math.round((width * 9) / 16), backgroundColor: TW_SURFACE }}>
        {l.thumb ? <Image source={l.thumb} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} /> : null}
        <View style={s.livePill}>
          <View style={s.dot} />
          <Text style={s.livePillText}>Live</Text>
        </View>
        <View style={s.spect}>
          <Text style={s.spectText}>{fmtViewers(l.viewers)} spectateurs</Text>
        </View>
        {busy ? (
          <View style={s.busy}>
            <ActivityIndicator color="#fff" size="large" />
          </View>
        ) : null}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingTop: 12 }}>
        {l.avatar ? <Image source={l.avatar} style={s.avatarLg} /> : <View style={[s.avatarLg, { backgroundColor: TW_SURFACE }]} />}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
          <Text numberOfLines={1} style={[s.name, { fontSize: 22 }]}>
            {l.name}
          </Text>
        </View>
      </View>
      <Text numberOfLines={2} style={[s.title, { paddingHorizontal: 16, marginTop: 8, fontSize: 17 }]}>
        {l.title}
      </Text>
      {gameLabel || l.game ? (
        <View style={{ flexDirection: 'row', paddingHorizontal: 16, marginTop: 10 }}>
          <Tag label={gameLabel || l.game || ''} />
        </View>
      ) : null}
    </Pressable>
  );
}

/** Tuile de catégorie (jaquette 3:4, nom, spectateurs). */
export function CategoryTile({ g, width, onPress }: { g: TwitchGame; width: number; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={{ width, gap: 4 }} accessibilityLabel={`${g.label}, ${fmtViewers(g.viewers)} spectateurs`}>
      <View style={{ width, height: Math.round((width * 4) / 3), backgroundColor: TW_SURFACE }}>
        {g.box ? <Image source={g.box} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} cachePolicy="memory-disk" /> : null}
      </View>
      <Text numberOfLines={2} style={[s.name, { fontSize: 16, marginTop: 4 }]}>
        {g.label}
      </Text>
      <Viewers n={g.viewers} size={14} />
    </Pressable>
  );
}

export function Empty({ icon, text }: { icon: React.ComponentProps<typeof Ionicons>['name']; text: string }) {
  return (
    <View style={{ alignItems: 'center', gap: 10, paddingVertical: 40, paddingHorizontal: 30 }}>
      <Ionicons name={icon} size={34} color={SECONDARY} />
      <Text style={{ color: SECONDARY, fontSize: 15, textAlign: 'center' }}>{text}</Text>
    </View>
  );
}

export const twStyles = StyleSheet.create({
  h: { color: '#fff', fontSize: 24, fontWeight: '700', paddingHorizontal: 16, marginTop: 20, marginBottom: 10 },
});

const s = StyleSheet.create({
  tabs: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 16, gap: 26 },
  tab: { paddingTop: 6 },
  tabText: { fontSize: 20, fontWeight: '600', paddingBottom: 8 },
  tabLine: { height: 3, borderRadius: 2, backgroundColor: 'transparent' },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: '#EB0400' },
  tag: { paddingHorizontal: 12, height: 28, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.12)', justifyContent: 'center' },
  tagText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  row: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingVertical: 8, alignItems: 'center' },
  rowOn: { backgroundColor: TW_SURFACE },
  rowBar: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, backgroundColor: TWITCH },
  rowThumb: { width: 150, height: 84, borderRadius: 6, overflow: 'hidden', backgroundColor: TW_SURFACE },
  thumbViewers: { position: 'absolute', left: 6, bottom: 5, flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(0,0,0,0.55)', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 },
  thumbViewersText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  length: { position: 'absolute', right: 6, bottom: 7, backgroundColor: 'rgba(0,0,0,0.7)', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 },
  lengthText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  progress: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(255,255,255,0.25)' },
  progressFill: { height: '100%', backgroundColor: '#fff' },
  busy: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center' },
  avatarSm: { width: 20, height: 20, borderRadius: 10, backgroundColor: TW_SURFACE },
  avatarLg: { width: 44, height: 44, borderRadius: 22 },
  name: { color: '#fff', fontSize: 16, fontWeight: '700', flexShrink: 1 },
  title: { color: 'rgba(255,255,255,0.85)', fontSize: 14 },
  sub: { color: SECONDARY, fontSize: 14 },
  livePill: { position: 'absolute', right: 12, top: 12, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 10, height: 28, borderRadius: 14 },
  livePillText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  spect: { position: 'absolute', left: 10, bottom: 10, backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 8, height: 26, borderRadius: 6, justifyContent: 'center' },
  spectText: { color: '#fff', fontSize: 14, fontWeight: '600' },
});
