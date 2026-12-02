export async function saveCardImage(image: string, day: string) {
  const link = document.createElement('a');
  link.download = `练迹-训练卡-${day}.png`;
  link.href = image;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
