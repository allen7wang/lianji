import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { id } from './types';

export async function saveCardImage(image: string, day: string) {
  if (!await Sharing.isAvailableAsync()) throw new Error('此设备无法打开系统分享面板。');
  const prefix = 'data:image/png;base64,';
  if (!image.startsWith(prefix)) throw new Error('无法读取 PNG 图片，请重试。');
  const file = new File(Paths.cache, `练迹-${day}-${id()}.png`);
  file.create();
  try {
    file.write(image.slice(prefix.length), { encoding: 'base64' });
    await Sharing.shareAsync(file.uri, { mimeType: 'image/png', UTI: 'public.png', dialogTitle: '保存或分享训练卡' });
  } catch (error) {
    if (file.exists) file.delete();
    throw error;
  }
}
