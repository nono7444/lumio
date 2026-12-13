// Lumio Livres (admin) : changer la couverture d'un livre ou d'un tome. Propositions trouvées en ligne (Apple Books FR,
// Google Books en français, Open Library, recherche modifiable), Google Images (navigateur intégré : on touche une image,
// puis « Utiliser cette image »), lien d'une image collé, ou photo du téléphone.
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { FocusPressable as Pressable } from '@/components/tv';
import { Button, ScreenTitle, tap } from '@/components/ui';
import { C } from '@/constants/theme';
import { ebookApi, ebookById, loadEbooks } from '@/lib/ebooks';
import { useSettings } from '@/lib/settings';

export default function EbookCoverScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { settings } = useSettings();
  const { width } = useWindowDimensions();
  const book = ebookById(String(id));
  const [link, setLink] = useState('');
  const [q, setQ] = useState('');
  const [covers, setCovers] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [google, setGoogle] = useState(false);
  const size = Math.floor((Math.min(width, 700) - 32 - 2 * 12) / 3);

  const search = useCallback(
    async (query?: string) => {
      setBusy(true);
      try {
        if (!book) return;
        const r = await ebookApi.coverChoices(settings, book.token, query);
        setCovers(r.covers);
        if (!query) setQ(r.query);
      } catch (e) {
        Alert.alert('Recherche impossible', e instanceof Error ? e.message : String(e));
        setCovers([]);
      } finally {
        setBusy(false);
      }
    },
    [book?.token, settings]
  );
  useEffect(() => {
    search();
  }, [search]);
  // Lien d'image copié juste avant (Safari, Google…) : déjà collé, il reste à appuyer sur « Utiliser ce lien »
  useEffect(() => {
    Clipboard.getStringAsync()
      .then((t) => {
        const u = (t || '').trim();
        if (/^https?:\/\/\S+$/i.test(u) && u.length < 2000) setLink((cur) => cur || u);
      })
      .catch(() => {});
  }, []);

  const save = async (key: string, body: { url: string } | { data: string }) => {
    setSaving(key);
    try {
      if (!book) return;
      await ebookApi.setCover(settings, book.token, body);
      await loadEbooks(settings);
      router.back();
    } catch (e) {
      Alert.alert('Couverture non enregistrée', e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(null);
    }
  };
  const pick = async () => {
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [2, 3], quality: 0.85, base64: true });
    const a = r.canceled ? null : r.assets[0];
    if (a?.base64) save('photo', { data: a.base64 });
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top']}>
      <ScreenTitle title="Couverture" onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ paddingBottom: 60 }} keyboardShouldPersistTaps="handled">
        {book ? <Text style={styles.hint}>{book.title}</Text> : null}
        <View style={{ paddingHorizontal: 16, marginBottom: 14, gap: 10 }}>
          <Button title="Chercher sur Google Images" icon="logo-google" onPress={() => (tap(), setGoogle(true))} />
          <Button title="Choisir une image du téléphone" icon="images-outline" variant="secondary" loading={saving === 'photo'} onPress={pick} />
          <View style={styles.searchBox}>
            <Ionicons name="link" size={17} color={C.textDim} />
            <TextInput
              value={link}
              onChangeText={setLink}
              onSubmitEditing={() => /^https?:\/\//i.test(link.trim()) && save('link', { url: link.trim() })}
              placeholder="Coller le lien d’une image (https://…)"
              placeholderTextColor={C.textFaint}
              style={styles.search}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
            />
          </View>
          {link.trim() ? (
            <Image source={{ uri: link.trim() }} style={{ width: 90, height: 135, borderRadius: 8, alignSelf: 'center', backgroundColor: C.surfaceHigh }} contentFit="cover" />
          ) : null}
          {link.trim() ? (
            <Button title="Utiliser ce lien" icon="checkmark" loading={saving === 'link'} disabled={!/^https?:\/\//i.test(link.trim())} onPress={() => save('link', { url: link.trim() })} />
          ) : null}
        </View>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={17} color={C.textDim} />
          <TextInput
            value={q}
            onChangeText={setQ}
            onSubmitEditing={() => search(q.trim())}
            placeholder="Titre, auteur…"
            placeholderTextColor={C.textFaint}
            style={styles.search}
            returnKeyType="search"
            autoCorrect={false}
          />
          {busy ? <ActivityIndicator color={C.text} /> : null}
        </View>
        <Text style={styles.hint}>Touche une image pour la garder. Elle est gardée sur le serveur, même après un redémarrage.</Text>
        <View style={styles.grid}>
          {covers?.map((u) => (
            <Pressable key={u} onPress={() => (tap(), save(u, { url: u }))} disabled={!!saving} style={{ width: size, height: Math.round(size * 1.5), borderRadius: 10, overflow: 'hidden', backgroundColor: C.surfaceHigh }}>
              <Image source={{ uri: u }} style={{ width: size, height: Math.round(size * 1.5) }} contentFit="cover" transition={150} />
              {saving === u ? (
                <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: 'rgba(0,0,0,0.5)' }]}>
                  <ActivityIndicator color="#fff" />
                </View>
              ) : null}
            </Pressable>
          ))}
        </View>
        {covers && !covers.length && !busy ? <Text style={styles.hint}>Aucune image trouvée. Essaie avec juste le titre.</Text> : null}
      </ScrollView>
      <GoogleImages
        visible={google}
        query={book?.title || q}
        saving={saving === 'google'}
        onClose={() => setGoogle(false)}
        onPick={(u) => save('google', { url: u })}
      />
    </SafeAreaView>
  );
}

// Repère l'image ouverte en grand dans Google Images (la vraie image, pas la vignette Google) et l'envoie à l'appli
const PICK_JS = `
(function(){
  if(window.__lumioPick)return;window.__lumioPick=1;
  var last='';
  function vis(r){var vh=window.innerHeight,vw=window.innerWidth;return r.width>60&&r.bottom>0&&r.top<vh&&r.right>0&&r.left<vw;}
  function scan(){
    // 1) la vraie image ouverte en grand (site d'origine)
    var best=null,area=0,thumb=null,tArea=0,imgs=document.images;
    for(var i=0;i<imgs.length;i++){
      var im=imgs[i],src=im.currentSrc||im.src||'';
      if(!/^https?:/.test(src))continue;
      var r=im.getBoundingClientRect();if(!vis(r))continue;
      var a=r.width*r.height;
      if(/encrypted-tbn|gstatic\\.com\\/images\\?/.test(src)){if(a>tArea&&r.width>window.innerWidth*0.5){tArea=a;thumb=src;}continue;}
      if(/google\\.|gstatic\\.com|\\/favicon|logo/.test(src))continue;
      if(im.naturalWidth&&im.naturalWidth<150)continue;
      if(a>area){area=a;best=src;}
    }
    // 2) lien « imgurl= » de l'aperçu (ancienne page Google)
    if(!best){var as=document.querySelectorAll('a[href*="imgurl="]');for(var k=0;k<as.length;k++){var m=as[k].href.match(/[?&]imgurl=([^&]+)/);if(m&&vis(as[k].getBoundingClientRect())){best=decodeURIComponent(m[1]);break;}}}
    // 3) sinon la vignette Google en grand (moins nette, mais c'est la bonne image)
    var pick=best||thumb;
    if(pick&&pick!==last){last=pick;window.ReactNativeWebView.postMessage(JSON.stringify({u:pick,hd:!!best}));}
  }
  setInterval(scan,600);
  document.addEventListener('touchend',function(){setTimeout(scan,400);setTimeout(scan,1200);},true);
})();true;`;

function GoogleImages({ visible, query, saving, onClose, onPick }: { visible: boolean; query: string; saving: boolean; onClose: () => void; onPick: (url: string) => void }) {
  const insets = useSafeAreaInsets();
  const [found, setFound] = useState<{ u: string; hd: boolean } | null>(null);
  const web = useRef<WebView>(null);
  useEffect(() => {
    if (visible) setFound(null);
  }, [visible]);
  const url = `https://www.google.com/search?tbm=isch&hl=fr&q=${encodeURIComponent(query.trim())}`;
  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: C.bg }}>
        <View style={[styles.gBar, { paddingTop: 12 }]}>
          <Text style={styles.gTitle}>Google Images</Text>
          <Pressable onPress={() => (tap(), onClose())} hitSlop={10} accessibilityLabel="Fermer">
            <Ionicons name="close" size={26} color={C.text} />
          </Pressable>
        </View>
        <Text style={[styles.hint, { marginTop: 0 }]}>Touche une image pour l'ouvrir en grand, puis « Utiliser cette image ».</Text>
        {visible ? (
          <WebView
            source={{ uri: url }}
            ref={web}
            injectedJavaScript={PICK_JS}
            onLoadEnd={() => web.current?.injectJavaScript(PICK_JS)}
            onMessage={(e: WebViewMessageEvent) => {
              try {
                setFound(JSON.parse(e.nativeEvent.data));
              } catch {}
            }}
            setSupportMultipleWindows={false}
            style={{ flex: 1, backgroundColor: C.bg }}
          />
        ) : null}
        {found ? (
          <View style={[styles.gPick, { paddingBottom: insets.bottom + 12 }]}>
            <Image source={{ uri: found.u }} style={{ width: 52, height: 78, borderRadius: 6 }} contentFit="cover" />
            <View style={{ flex: 1, gap: 4 }}>
              <Button title="Utiliser cette image" icon="checkmark" loading={saving} onPress={() => (tap(), onPick(found.u))} />
              {!found.hd ? <Text style={[styles.hint, { marginVertical: 0, paddingHorizontal: 0 }]}>Aperçu Google (un peu moins net)</Text> : null}
            </View>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  hint: { color: C.textDim, fontSize: 13, paddingHorizontal: 16, marginVertical: 8 },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, paddingHorizontal: 12, height: 44, borderRadius: 12, backgroundColor: C.surfaceHigh },
  search: { flex: 1, color: C.text, fontSize: 15 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, paddingHorizontal: 16, marginTop: 6 },
  center: { alignItems: 'center', justifyContent: 'center' },
  gBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  gTitle: { color: C.text, fontSize: 20, fontWeight: '800' },
  gPick: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingTop: 12, backgroundColor: C.surfaceHigh },
});
