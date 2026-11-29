export interface PreviewThumbnailHandle {
  readonly url: string;
  readonly release: () => void;
}

export async function previewThumbnail(bytes: Uint8Array, mime: string, width = 768): Promise<PreviewThumbnailHandle | undefined> {
  if (!mime.startsWith('image/') || mime === 'image/svg+xml' ||
      typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return undefined;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
    const scale = Math.min(1, width / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
    const context = canvas.getContext('2d');
    if (context === null) return undefined;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const thumbnail = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
    const url = URL.createObjectURL(thumbnail);
    let released = false;
    return {
      url,
      release: () => {
        if (released) return;
        released = true;
        URL.revokeObjectURL(url);
      },
    };
  } catch {
    return undefined;
  } finally {
    bitmap?.close();
  }
}
