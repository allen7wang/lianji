import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

export async function saveTextFile(text: string, filename: string, mimeType: string, title: string, options: { temporary?: boolean } = {}) {
  if (Platform.OS === 'web') {
    const url = URL.createObjectURL(new Blob([text], { type: mimeType }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return;
  }
  if (!await Sharing.isAvailableAsync()) throw new Error('当前设备不支持系统分享。');
  const file = new File(Paths.cache, options.temporary ? Date.now() + '-' + filename : filename);
  file.create({ overwrite: true, intermediates: true });
  try {
    file.write(text);
    await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: title });
  } finally {
    if (options.temporary && file.exists) file.delete();
  }
}
