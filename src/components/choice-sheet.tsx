// Android : Alert.alert n'affiche que 3 boutons, les autres disparaissent sans prévenir (tri, options d'un fichier, minuterie…).
// Dès 4 choix, la liste s'ouvre en bas de l'écran, comme le menu de l'iPhone. Rien à changer dans les écrans : Alert.alert est repris ici.
import { useEffect, useState } from 'react';
import { Alert, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, type AlertButton } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C } from '@/constants/theme';

type Choice = { title: string; message?: string; buttons: AlertButton[]; onDismiss?: () => void };

let show: ((c: Choice) => void) | null = null;

if (Platform.OS === 'android' && !Platform.isTV) {
  const system = Alert.alert;
  Alert.alert = (title, message, buttons, options) => {
    if (show && (buttons?.length ?? 0) > 3) show({ title, message, buttons: buttons!, onDismiss: options?.onDismiss });
    else system(title, message, buttons, options);
  };
}

/** À placer une seule fois, à la racine de l'appli. */
export function ChoiceSheetHost() {
  const insets = useSafeAreaInsets();
  const [choice, setChoice] = useState<Choice | null>(null);
  useEffect(() => {
    show = setChoice;
    return () => {
      show = null;
    };
  }, []);
  if (!choice) return null;

  const cancel = choice.buttons.find((b) => b.style === 'cancel');
  const list = choice.buttons.filter((b) => b !== cancel);
  const pick = (b?: AlertButton) => {
    setChoice(null);
    // Après la fermeture : le choix peut ouvrir une autre fenêtre
    if (b) setTimeout(() => b.onPress?.(), 50);
  };
  const dismiss = () => {
    pick(cancel);
    choice.onDismiss?.();
  };
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={dismiss}>
      <View style={styles.root}>
        <Pressable style={StyleSheet.absoluteFill} onPress={dismiss} accessibilityLabel="Fermer" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
          {choice.title ? (
            <Text style={styles.title} numberOfLines={2}>
              {choice.title}
            </Text>
          ) : null}
          {choice.message ? <Text style={styles.message}>{choice.message}</Text> : null}
          <ScrollView style={styles.list} bounces={false}>
            {list.map((b, i) => (
              <Pressable key={i} onPress={() => pick(b)} accessibilityRole="button" style={({ pressed }) => [styles.item, pressed && styles.pressed]}>
                <Text style={[styles.label, b.style === 'destructive' && styles.destructive]}>{b.text}</Text>
              </Pressable>
            ))}
          </ScrollView>
          <Pressable onPress={dismiss} accessibilityRole="button" style={({ pressed }) => [styles.cancel, pressed && styles.pressed]}>
            <Text style={[styles.label, styles.bold]}>{cancel?.text ?? 'Annuler'}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: { maxHeight: '80%', backgroundColor: C.surfaceHigh, borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 18, paddingHorizontal: 16 },
  title: { color: C.text, fontSize: 17, fontWeight: '700', textAlign: 'center' },
  message: { color: C.textDim, fontSize: 14, lineHeight: 20, textAlign: 'center', marginTop: 4 },
  list: { flexGrow: 0, flexShrink: 1, marginTop: 10 },
  item: { minHeight: 52, justifyContent: 'center', paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border },
  cancel: { minHeight: 52, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  pressed: { opacity: 0.6 },
  label: { color: C.text, fontSize: 16 },
  bold: { fontWeight: '700' },
  destructive: { color: '#FF453A' },
});
