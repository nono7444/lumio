// Scanner un tome (admin) : le scanner du téléphone (VisionKit sur iPhone, ML Kit sur Android) détecte chaque page,
// la recadre et la redresse ; les pages partent ensuite une par une au serveur Lumio, qui en fait un CBZ rangé avec
// la série. Envoi en arrière-plan : il continue téléphone verrouillé, et le serveur assemble le tome tout seul
// dès que toutes les pages sont arrivées (l'appli n'a pas besoin de rester ouverte).
import * as FileSystem from 'expo-file-system/legacy';
import { PermissionsAndroid, Platform } from 'react-native';
import DocumentScanner, { ResponseType } from 'react-native-document-scanner-plugin';

import { serverBase, serverCall } from '@/lib/chat';
import type { Settings } from '@/lib/settings';

export type ScanStatus = { state: 'receiving' | 'building' | 'done' | 'error'; got: number; total: number; name: string; error: string | null };

/** Ouvre le scanner ; renvoie les images (chemins de fichiers) ou null si annulé */
export async function scanPages(): Promise<string[] | null> {
  // Android : l'autorisation caméra est déclarée par l'appli (photo de fond), il faut donc la demander avant le scanner
  if (Platform.OS === 'android') {
    const ok = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
    if (ok !== PermissionsAndroid.RESULTS.GRANTED) throw new Error('Autorise l’appareil photo pour scanner un tome');
  }
  const r = await DocumentScanner.scanDocument({ croppedImageQuality: 85, responseType: ResponseType.ImageFilePath });
  if (r.status !== 'success' || !r.scannedImages?.length) return null;
  return r.scannedImages.map((p) => (p.startsWith('file://') ? p : `file://${p}`));
}

/** Envoie un tome scanné ; onProgress(pages envoyées, total). Renvoie l'id du scan (pour suivre l'assemblage). */
export async function sendTome(
  s: Settings,
  o: { folder: string; series: string; tome: number; pages: string[] },
  onProgress?: (sent: number, total: number) => void
): Promise<{ id: string; name: string }> {
  const start = await serverCall<{ id: string; name: string }>(s, '/api/books/scan/start', {
    method: 'POST',
    body: JSON.stringify({ folder: o.folder, series: o.series, tome: o.tome, total: o.pages.length }),
  });
  const base = serverBase(s.chatUrl!);
  let sent = 0;
  // Toutes les pages sont confiées d'un coup au système (session d'arrière-plan) : il les envoie même écran éteint
  await Promise.all(
    o.pages.map(async (uri, i) => {
      for (let essai = 0; essai < 3; essai++) {
        const r = await FileSystem.uploadAsync(`${base}/api/books/scan/page?id=${start.id}&n=${i + 1}`, uri, {
          httpMethod: 'POST',
          uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
          sessionType: FileSystem.FileSystemSessionType.BACKGROUND,
          headers: { 'Content-Type': 'image/jpeg', 'X-Jellyfin-Token': s.jellyfin!.token },
        }).catch(() => null);
        if (r && r.status === 200) {
          sent += 1;
          onProgress?.(sent, o.pages.length);
          return;
        }
      }
      throw new Error(`La page ${i + 1} n’a pas pu être envoyée`);
    })
  );
  return start;
}

export const scanStatus = (s: Settings, id: string) => serverCall<ScanStatus>(s, `/api/books/scan/status?id=${id}`);
