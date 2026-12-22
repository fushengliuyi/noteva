import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, type EditorState } from "@tiptap/pm/state";
import type { CopiedImagePayload } from "../ipc/commands";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";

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

/** Image node attributes relevant to clipboard copy / paste restoration. */
export interface SelectedImageInfo {
  src: string;
  mdSrc: string | null;
  alt: string;
  width: string | null;
  height: string | null;
}

export interface ImageClipboardInput {
  src?: string | null;
  mdSrc?: string | null;
  alt?: string | null;
  width?: string | null;
  height?: string | null;
}

interface NormalizedClipboardImage {
  src: string;
  mdSrc: string | null;
  alt: string;
  width: string | null;
  height: string | null;
}

function normalizeClipboardImage(
  image: ImageClipboardInput,
): NormalizedClipboardImage {
  const src = typeof image.src === "string" ? image.src.trim() : "";
  const mdSrcRaw = typeof image.mdSrc === "string" ? image.mdSrc.trim() : "";
  const alt =
    typeof image.alt === "string"
      ? image.alt
      : image.alt == null
        ? ""
        : String(image.alt);
  const width =
    typeof image.width === "string" && image.width.trim()
      ? image.width.trim()
      : null;
  const height =
    typeof image.height === "string" && image.height.trim()
      ? image.height.trim()
      : null;
  return { src, mdSrc: mdSrcRaw || null, alt, width, height };
}

function imageInfoFromNode(node: PMNode): SelectedImageInfo {
  const attrs = node.attrs as Record<string, unknown>;
  return {
    src: typeof attrs.src === "string" ? attrs.src.trim() : "",
    mdSrc:
      typeof attrs.mdSrc === "string" && attrs.mdSrc.trim()
        ? attrs.mdSrc.trim()
        : null,
    alt: typeof attrs.alt === "string" ? attrs.alt : "",
    width:
      typeof attrs.width === "string" && attrs.width.trim()
        ? attrs.width.trim()
        : null,
    height:
      typeof attrs.height === "string" && attrs.height.trim()
        ? attrs.height.trim()
        : null,
  };
}

/**
 * Recognize a copy selection that contains exactly one image and nothing else.
 * Mixed text/image selections, multiple images, tables and other multi-block
 * selections return null so the editor leaves ProseMirror's default copy alone.
 */
export function extractSingleSelectedImage(
  state: Pick<EditorState, "selection">,
): SelectedImageInfo | null {
  const { selection } = state;
  if (
    selection instanceof NodeSelection &&
    selection.node.type.name === "image"
  ) {
    return imageInfoFromNode(selection.node);
  }

  const found: SelectedImageInfo[] = [];
  let hasOtherContent = false;

  const visitInline = (node: PMNode): void => {
    if (node.isText) {
      if ((node.text ?? "").trim().length > 0) hasOtherContent = true;
      return;
    }
    if (node.type.name === "image") {
      found.push(imageInfoFromNode(node));
      return;
    }
    hasOtherContent = true;
  };

  const visitTopLevel = (node: PMNode): void => {
    if (node.isText) {
      if ((node.text ?? "").trim().length > 0) hasOtherContent = true;
      return;
    }
    if (node.type.name === "image") {
      found.push(imageInfoFromNode(node));
      return;
    }
    // A single paragraph/heading containing only one image is what a text
    // selection over the image may produce; unwrap it after checking content.
    if (node.isTextblock) {
      node.forEach((child) => visitInline(child));
      return;
    }
    hasOtherContent = true;
  };

  selection.content().content.forEach((node) => visitTopLevel(node));
  if (hasOtherContent || found.length !== 1) return null;
  return found[0];
}

export type ImageCopySource =
  | "remote"
  | "data-url"
  | "local-svg"
  | "local-raster";

const REMOTE_URL_RE = /^(?:https?:)?\/\//i;
// Tauri's convertFileSrc produces `http://asset.localhost/...` on Windows and
// `asset://localhost/...` elsewhere. Those are local authorized files, never a
// network URL, even though the Windows form starts with `http://`.
const TAURI_ASSET_URL_RE =
  /^(?:asset:\/\/|https?:\/\/asset\.localhost(?::\d+)?(?:\/|$))/i;

function isRemoteImageUrl(value: string): boolean {
  if (!value || TAURI_ASSET_URL_RE.test(value)) return false;
  return REMOTE_URL_RE.test(value);
}

function withoutQueryOrHash(value: string): string {
  const cut = value.search(/[?#]/);
  return cut < 0 ? value : value.slice(0, cut);
}

function isSvgReference(value: string): boolean {
  return /\.svg$/i.test(withoutQueryOrHash(value.trim()));
}

export function classifyImageCopySource(
  image: Pick<ImageClipboardInput, "src" | "mdSrc">,
): ImageCopySource {
  const mdSrc = typeof image.mdSrc === "string" ? image.mdSrc.trim() : "";
  const src = typeof image.src === "string" ? image.src.trim() : "";
  // `mdSrc` is the authoritative Markdown reference for document images; the
  // `src` attribute may be an asset:// display URL for the same local file.
  const primary = mdSrc || src;
  if (primary.startsWith("data:")) return "data-url";
  if (isRemoteImageUrl(primary)) return "remote";
  if (isSvgReference(primary)) return "local-svg";
  return "local-raster";
}

export interface ImageClipboardFallback {
  html: string;
  plain: string;
}

export function escapeClipboardHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Synchronous text/html + text/plain fallback written before the native bitmap
 * copy starts. If the async copy later fails, the clipboard still holds a
 * meaningful image reference instead of being emptied.
 */
export function buildImageClipboardFallback(
  image: ImageClipboardInput,
): ImageClipboardFallback {
  const input = normalizeClipboardImage(image);
  const srcValue = input.src || input.mdSrc || "";
  const attrs: string[] = [
    `src="${escapeClipboardHtmlAttribute(srcValue)}"`,
    `alt="${escapeClipboardHtmlAttribute(input.alt)}"`,
  ];
  if (input.width) {
    attrs.push(`width="${escapeClipboardHtmlAttribute(input.width)}"`);
  }
  if (input.mdSrc) {
    attrs.push(`data-md-src="${escapeClipboardHtmlAttribute(input.mdSrc)}"`);
  }
  const html = `<img ${attrs.join(" ")}>`;
  const plain =
    input.alt.trim() || input.mdSrc || input.src || "image";
  return { html, plain };
}

/**
 * Whether clipboard `text/html` came from an external application. Empty HTML
 * and Noteva's own synchronous fallback (identified by the token's mdSrc) are
 * not external. Clipboard HTML from another app means the user copied
 * something new, so the lossless token must not be reused.
 */
export function isExternalClipboardHtml(
  html: string,
  ownMdSrc?: string | null,
): boolean {
  const trimmed = html.trim();
  if (!trimmed) return false;
  const own = ownMdSrc?.trim();
  if (!own) return true;
  const escaped = escapeClipboardHtmlAttribute(own);
  return !(
    trimmed.includes(`data-md-src="${escaped}"`) ||
    trimmed.includes(`data-md-src='${escaped}'`)
  );
}

export interface CopiedImageToken {
  docPath: string;
  mdSrc: string;
  alt: string;
  width: string | null;
  height?: string | null;
  clipboardSeq: number | null;
  imageWidth: number;
  imageHeight: number;
  copiedAt: number;
}

export const COPIED_IMAGE_TOKEN_TTL_MS = 120_000;
export const REMOTE_IMAGE_COPY_MESSAGE = "远程图片仅复制链接，不发起网络下载";

let copiedImageToken: CopiedImageToken | null = null;

export function getCopiedImageToken(): CopiedImageToken | null {
  return copiedImageToken;
}

export function setCopiedImageToken(token: CopiedImageToken): void {
  copiedImageToken = token;
}

export function clearCopiedImageToken(): void {
  copiedImageToken = null;
}

export interface ClipboardTokenProbe {
  hasImage: boolean;
  hasExternalHtml: boolean;
  clipboardSeq: number | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  isWindows: boolean;
  now: number;
}

/**
 * Decide whether an internal paste still refers to the bitmap Noteva wrote.
 * Windows compares the OS clipboard sequence counter; platforms without one
 * compare decoded dimensions within a short time window.
 */
export function isCopiedImageTokenValid(
  token: CopiedImageToken | null | undefined,
  probe: ClipboardTokenProbe,
): boolean {
  if (!token || !token.docPath || !token.mdSrc) return false;
  if (!probe.hasImage || probe.hasExternalHtml) return false;
  if (probe.isWindows) {
    return (
      token.clipboardSeq !== null &&
      probe.clipboardSeq !== null &&
      probe.clipboardSeq === token.clipboardSeq
    );
  }
  const age = probe.now - token.copiedAt;
  if (age < 0 || age > COPIED_IMAGE_TOKEN_TTL_MS) return false;
  if (!(token.imageWidth > 0) || !(token.imageHeight > 0)) return false;
  return (
    probe.imageWidth === token.imageWidth &&
    probe.imageHeight === token.imageHeight
  );
}

function normalizeDocPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function parentDirOfFullPath(normalized: string): string {
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? "" : normalized.slice(0, idx);
}

/**
 * Same document or another document in the same parent folder can reuse the
 * original relative mdSrc without copying the asset again.
 */
export function canReuseCopiedImageReference(
  sourceDocPath: string,
  targetDocPath: string,
): boolean {
  const source = normalizeDocPath(sourceDocPath);
  const target = normalizeDocPath(targetDocPath);
  if (!source || !target) return false;
  if (source === target) return true;
  return parentDirOfFullPath(source) === parentDirOfFullPath(target);
}

export function isWindowsPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const platform = nav.userAgentData?.platform ?? nav.platform ?? "";
  const userAgent = nav.userAgent ?? "";
  return /win/i.test(platform) || /windows/i.test(userAgent);
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export async function measureImageDimensions(
  blob: Blob,
): Promise<ImageDimensions | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      const dims = { width: bitmap.width, height: bitmap.height };
      if (typeof bitmap.close === "function") bitmap.close();
      return dims;
    } catch {
      // Fall through to the <img> decoder below.
    }
  }
  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    const finish = (dims: ImageDimensions | null) => {
      URL.revokeObjectURL(url);
      resolve(dims);
    };
    image.onload = () =>
      finish(
        image.naturalWidth > 0 && image.naturalHeight > 0
          ? { width: image.naturalWidth, height: image.naturalHeight }
          : null,
      );
    image.onerror = () => finish(null);
    image.src = url;
  });
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return Promise.reject(new Error("当前环境不支持将图片转换为 PNG"));
  }
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("图片解码失败，无法转换为 PNG"));
    };
    image.src = url;
  });
}

/** Convert any browser-decodable image bitmapped by an offscreen canvas to PNG. */
export async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  if (typeof document === "undefined") {
    throw new Error("当前环境不支持将图片转换为 PNG");
  }
  let source: CanvasImageSource | null = null;
  let bitmap: ImageBitmap | null = null;
  let objectUrl: string | null = null;
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === "function") {
      try {
        bitmap = await createImageBitmap(blob);
        source = bitmap;
        width = bitmap.width;
        height = bitmap.height;
      } catch {
        bitmap = null;
      }
    }
    if (!source) {
      const image = await loadImageElement(blob);
      objectUrl = image.src;
      source = image;
      width = image.naturalWidth || image.width;
      height = image.naturalHeight || image.height;
    }
    if (!width || !height) throw new Error("无法读取图片尺寸");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前环境不支持 Canvas 图片转换");
    context.drawImage(source, 0, 0, width, height);
    const png = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), "image/png");
    });
    if (!png) throw new Error("图片转换为 PNG 失败");
    return png;
  } finally {
    if (bitmap && typeof bitmap.close === "function") bitmap.close();
    if (objectUrl && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export function formatImageCopyError(error: unknown): string {
  switch (errorCodeOf(error)) {
    case "ASSET_TOO_LARGE":
      return "图片过大或像素尺寸超限，无法复制（本地光栅大图上限 64 MB）";
    case "PATH_OUTSIDE_WORKSPACE":
      return "图片路径不在授权范围内，无法复制";
    case "CLIPBOARD_ERROR":
      return "写入系统剪贴板失败，请稍后重试";
    case "INVALID_PATH":
      return "图片格式不受支持或文件已损坏，无法复制";
    default: {
      const raw = rawErrorMessage(error);
      return raw && raw !== "[object Object]" ? raw : "未知错误";
    }
  }
}

export type CopyImageMethod = "native" | "clipboard-item" | "html-fallback";

export type CopyDocumentImageResult =
  | {
      status: "copied";
      method: CopyImageMethod;
      message: string;
      token: CopiedImageToken | null;
    }
  | { status: "remote"; message: string }
  | { status: "failed"; code: string; message: string };

export interface CopyDocumentImageDeps {
  docPath?: string | null;
  isDesktop: boolean;
  now?: number;
  readImageDataUrl?: (docPath: string, relPath: string) => Promise<string>;
  copyImageToClipboard?: (
    docPath: string,
    relPath: string,
  ) => Promise<CopiedImagePayload>;
  convertToPng?: (blob: Blob) => Promise<Blob>;
}

function failedCopyResult(error: unknown): CopyDocumentImageResult {
  return {
    status: "failed",
    code: errorCodeOf(error) ?? "UNKNOWN",
    message: formatImageCopyError(error),
  };
}

function assertClipboardWriteAvailable(): void {
  if (
    typeof ClipboardItem === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write
  ) {
    throw new Error("当前环境不支持写入图片到剪贴板");
  }
}

async function writeImageClipboardItem(
  png: Blob,
  fallback: ImageClipboardFallback,
): Promise<void> {
  assertClipboardWriteAvailable();
  const item = new ClipboardItem({
    "image/png": png,
    "text/html": new Blob([fallback.html], { type: "text/html" }),
    "text/plain": new Blob([fallback.plain], { type: "text/plain" }),
  });
  await navigator.clipboard.write([item]);
}

async function writeHtmlClipboardItem(
  fallback: ImageClipboardFallback,
): Promise<void> {
  assertClipboardWriteAvailable();
  const item = new ClipboardItem({
    "text/html": new Blob([fallback.html], { type: "text/html" }),
    "text/plain": new Blob([fallback.plain], { type: "text/plain" }),
  });
  await navigator.clipboard.write([item]);
}

/**
 * Unified copy channel for selected images and the image lightbox.
 *
 * Remote images never trigger a fetch. Desktop local raster images use the
 * Rust native bitmap command and record a lossless paste token; data URLs,
 * SVGs and browser preview images go through ClipboardItem with a PNG
 * representation plus HTML/plain fallbacks.
 */
export async function copyDocumentImageToClipboard(
  image: ImageClipboardInput,
  deps: CopyDocumentImageDeps,
): Promise<CopyDocumentImageResult> {
  const input = normalizeClipboardImage(image);
  const source = classifyImageCopySource(input);
  clearCopiedImageToken();

  if (source === "remote") {
    return { status: "remote", message: REMOTE_IMAGE_COPY_MESSAGE };
  }

  const fallback = buildImageClipboardFallback(input);
  const convert = deps.convertToPng ?? convertBlobToPng;

  if (source === "data-url") {
    try {
      const dataUrl = input.src.startsWith("data:")
        ? input.src
        : (input.mdSrc ?? "");
      let png = blobFromDataUrl(dataUrl);
      if (png.type !== "image/png") png = await convert(png);
      await writeImageClipboardItem(png, fallback);
      return {
        status: "copied",
        method: "clipboard-item",
        message: "已复制图片",
        token: null,
      };
    } catch (error) {
      return failedCopyResult(error);
    }
  }

  if (source === "local-svg") {
    try {
      let blob: Blob;
      if (deps.isDesktop) {
        if (!deps.docPath || !input.mdSrc) {
          throw new Error("缺少本地图片路径，无法读取图片");
        }
        if (!deps.readImageDataUrl) {
          throw new Error("缺少本地图片读取通道");
        }
        const dataUrl = await deps.readImageDataUrl(
          deps.docPath,
          input.mdSrc,
        );
        blob = blobFromDataUrl(dataUrl);
      } else {
        blob = await loadViewerImageBlob(
          { src: input.src || input.mdSrc || "", mdSrc: input.mdSrc },
          null,
          false,
          async () => {
            throw new Error("缺少本地图片路径，无法读取图片");
          },
        );
      }
      let png: Blob;
      try {
        png = await convert(blob);
      } catch {
        await writeHtmlClipboardItem(fallback);
        return {
          status: "copied",
          method: "html-fallback",
          message: "已复制图片引用（当前环境无法转换为位图）",
          token: null,
        };
      }
      await writeImageClipboardItem(png, fallback);
      return {
        status: "copied",
        method: "clipboard-item",
        message: "已复制图片",
        token: null,
      };
    } catch (error) {
      return failedCopyResult(error);
    }
  }

  // local-raster
  try {
    if (deps.isDesktop) {
      if (!deps.docPath || !input.mdSrc) {
        throw new Error("缺少本地图片路径，无法复制");
      }
      if (!deps.copyImageToClipboard) {
        throw new Error("缺少本地图片复制通道");
      }
      const payload = await deps.copyImageToClipboard(
        deps.docPath,
        input.mdSrc,
      );
      const token: CopiedImageToken = {
        docPath: deps.docPath,
        mdSrc: input.mdSrc,
        alt: input.alt,
        width: input.width,
        height: input.height,
        clipboardSeq:
          typeof payload.clipboardSeq === "number"
            ? payload.clipboardSeq
            : null,
        imageWidth: payload.width,
        imageHeight: payload.height,
        copiedAt: deps.now ?? Date.now(),
      };
      setCopiedImageToken(token);
      return {
        status: "copied",
        method: "native",
        message: "已复制图片",
        token,
      };
    }
    // Browser preview has no native bitmap IPC; read the local asset and
    // write a PNG ClipboardItem instead.
    const blob = await loadViewerImageBlob(
      { src: input.src || input.mdSrc || "", mdSrc: input.mdSrc },
      null,
      false,
      async () => {
        throw new Error("缺少本地图片路径，无法复制");
      },
    );
    const png = blob.type === "image/png" ? blob : await convert(blob);
    await writeImageClipboardItem(png, fallback);
    return {
      status: "copied",
      method: "clipboard-item",
      message: "已复制图片",
      token: null,
    };
  } catch (error) {
    return failedCopyResult(error);
  }
}
