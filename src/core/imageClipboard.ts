export interface DecodedDataUrl {
  mime: string;
  bytes: Uint8Array;
}

export function decodeDataUrl(dataUrl: string): DecodedDataUrl {
  if (!dataUrl.startsWith("data:")) {
    throw new Error("图片数据不是有效的 data URL");
  }
  const comma = dataUrl.indexOf(",");
  if (comma < 0) {
    throw new Error("图片 data URL 缺少数据部分");
  }
  const meta = dataUrl.slice(5, comma);
  const parts = meta.split(";");
  const mime = parts[0]?.trim() || "image/png";
  const isBase64 = parts
    .slice(1)
    .some((part) => part.trim().toLowerCase() === "base64");
  const payload = dataUrl.slice(comma + 1);
  if (!isBase64) {
    return { mime, bytes: new TextEncoder().encode(decodeURIComponent(payload)) };
  }
  const binary = atob(payload.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return { mime, bytes };
}

export function blobFromDataUrl(dataUrl: string): Blob {
  const { mime, bytes } = decodeDataUrl(dataUrl);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Blob([buffer], { type: mime });
}

export interface ViewerImageRef {
  src: string;
  mdSrc: string | null;
}

export async function loadViewerImageBlob(
  image: ViewerImageRef,
  docPath: string | null,
  isDesktop: boolean,
  readImageDataUrl: (docPath: string, relPath: string) => Promise<string>,
): Promise<Blob> {
  if (image.src.startsWith("data:")) {
    return blobFromDataUrl(image.src);
  }
  if (isDesktop) {
    if (!docPath || !image.mdSrc) {
      throw new Error("缺少本地图片路径，无法读取图片");
    }
    return blobFromDataUrl(await readImageDataUrl(docPath, image.mdSrc));
  }
  const response = await fetch(image.src);
  if (!response.ok) {
    throw new Error(`读取图片失败（HTTP ${response.status}）`);
  }
  return response.blob();
}
