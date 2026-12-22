import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Schema, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { CopiedImagePayload } from "../ipc/commands";
import {
  blobFromDataUrl,
  buildImageClipboardFallback,
  canReuseCopiedImageReference,
  classifyImageCopySource,
  clearCopiedImageToken,
  COPIED_IMAGE_TOKEN_TTL_MS,
  copyDocumentImageToClipboard,
  decodeDataUrl,
  extractSingleSelectedImage,
  formatImageCopyError,
  getCopiedImageToken,
  isCopiedImageTokenValid,
  isExternalClipboardHtml,
  isWindowsPlatform,
  loadViewerImageBlob,
  measureImageDimensions,
  REMOTE_IMAGE_COPY_MESSAGE,
  setCopiedImageToken,
  type CopiedImageToken,
} from "./imageClipboard";

beforeEach(() => {
  clearCopiedImageToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearCopiedImageToken();
});

function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function blobText(blob: Blob): Promise<string> {
  return new TextDecoder().decode(await blobBytes(blob));
}

describe("decodeDataUrl", () => {
  it("decodes base64 payloads and keeps the MIME type", () => {
    const decoded = decodeDataUrl("data:image/png;base64,iVBORw==");
    expect(decoded.mime).toBe("image/png");
    expect(Array.from(decoded.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("decodes percent-encoded non-base64 payloads", () => {
    const decoded = decodeDataUrl("data:image/svg+xml,%3Csvg%3E%3C/svg%3E");
    expect(decoded.mime).toBe("image/svg+xml");
    expect(new TextDecoder().decode(decoded.bytes)).toBe("<svg></svg>");
  });

  it("rejects strings that are not data URLs or miss the payload", () => {
    expect(() => decodeDataUrl("assets/a.png")).toThrow("data URL");
    expect(() => decodeDataUrl("data:image/png;base64")).toThrow("数据部分");
  });
});

describe("blobFromDataUrl", () => {
  it("builds an image Blob with matching type and size", async () => {
    const blob = blobFromDataUrl("data:image/png;base64,iVBORw==");
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(4);
    expect(Array.from(await blobBytes(blob))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

describe("loadViewerImageBlob", () => {
  const neverRead = async () => {
    throw new Error("readImageDataUrl should not be called");
  };

  it("uses inline data URLs without touching IPC or fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const blob = await loadViewerImageBlob(
      { src: "data:image/png;base64,iVBORw==", mdSrc: null },
      null,
      false,
      neverRead,
    );
    expect(blob.type).toBe("image/png");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads desktop images through the authorized IPC bridge", async () => {
    const reader = vi.fn(async () => "data:image/jpeg;base64,/9j/");
    const blob = await loadViewerImageBlob(
      { src: "asset://localhost/x", mdSrc: "assets/photo.jpg" },
      "C:/notes/a.md",
      true,
      reader,
    );
    expect(reader).toHaveBeenCalledWith("C:/notes/a.md", "assets/photo.jpg");
    expect(blob.type).toBe("image/jpeg");
    expect(Array.from(await blobBytes(blob))).toEqual([0xff, 0xd8, 0xff]);
  });

  it("fails clearly when desktop images lack a document or Markdown src", async () => {
    await expect(
      loadViewerImageBlob(
        { src: "asset://localhost/x", mdSrc: "assets/a.png" },
        null,
        true,
        neverRead,
      ),
    ).rejects.toThrow("缺少本地图片路径");
    await expect(
      loadViewerImageBlob(
        { src: "https://example.com/a.png", mdSrc: null },
        "C:/notes/a.md",
        true,
        neverRead,
      ),
    ).rejects.toThrow("缺少本地图片路径");
  });

  it("propagates backend read failures", async () => {
    const reader = vi.fn(async () => {
      throw "路径不在授权范围内";
    });
    await expect(
      loadViewerImageBlob(
        { src: "asset://localhost/x", mdSrc: "assets/a.png" },
        "C:/notes/a.md",
        true,
        reader,
      ),
    ).rejects.toBe("路径不在授权范围内");
  });

  it("falls back to fetch in browser preview", async () => {
    const blob = new Blob(["png"], { type: "image/png" });
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => blob,
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await loadViewerImageBlob(
      { src: "assets/a.png", mdSrc: "assets/a.png" },
      null,
      false,
      neverRead,
    );
    expect(fetchSpy).toHaveBeenCalledWith("assets/a.png");
    expect(result).toBe(blob);
  });

  it("reports browser fetch failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, blob: async () => null })),
    );
    await expect(
      loadViewerImageBlob(
        { src: "assets/missing.png", mdSrc: "assets/missing.png" },
        null,
        false,
        neverRead,
      ),
    ).rejects.toThrow("HTTP 404");
  });
});

const clipboardSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    text: { group: "inline" },
    image: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: true,
      attrs: {
        src: { default: null },
        alt: { default: "" },
        mdSrc: { default: null },
        width: { default: null },
        height: { default: null },
      },
    },
    table: { group: "block", content: "tableRow+" },
    tableRow: { content: "tableCell+" },
    tableCell: { content: "paragraph+" },
  },
});

function makeImage(attrs: Record<string, unknown> = {}): PMNode {
  return clipboardSchema.nodes.image.create({
    src: "assets/photo.png",
    alt: "图",
    mdSrc: "assets/photo.png",
    width: "320",
    ...attrs,
  });
}

function makeDoc(...blocks: PMNode[]): PMNode {
  return clipboardSchema.nodes.doc.create(null, blocks);
}

function firstImagePos(doc: PMNode): number {
  const found = { pos: -1 };
  doc.descendants((node, pos) => {
    if (found.pos < 0 && node.type.name === "image") {
      found.pos = pos;
      return false;
    }
    return true;
  });
  return found.pos;
}

describe("extractSingleSelectedImage", () => {
  it("extracts attrs from an image NodeSelection", () => {
    const doc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [makeImage()]),
    );
    const state = EditorState.create({
      doc,
      selection: NodeSelection.create(doc, firstImagePos(doc)),
    });
    expect(extractSingleSelectedImage(state)).toEqual({
      src: "assets/photo.png",
      mdSrc: "assets/photo.png",
      alt: "图",
      width: "320",
      height: null,
    });
  });

  it("accepts a text selection whose only content is one image", () => {
    const doc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [makeImage()]),
    );
    const pos = firstImagePos(doc);
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, pos, pos + 1),
    });
    const image = extractSingleSelectedImage(state);
    expect(image?.mdSrc).toBe("assets/photo.png");
  });

  it("ignores whitespace around a lone selected image", () => {
    const doc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [
        clipboardSchema.text(" "),
        makeImage(),
        clipboardSchema.text(" "),
      ]),
    );
    const paragraph = doc.firstChild!;
    const end = 1 + paragraph.content.size;
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 1, end),
    });
    expect(extractSingleSelectedImage(state)?.src).toBe("assets/photo.png");
  });

  it("passes through selections mixing text and an image", () => {
    const doc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [
        clipboardSchema.text("before "),
        makeImage(),
      ]),
    );
    const pos = firstImagePos(doc);
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 1, pos + 1),
    });
    expect(extractSingleSelectedImage(state)).toBeNull();
  });

  it("rejects selections containing multiple images", () => {
    const doc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [
        makeImage(),
        makeImage({ mdSrc: "assets/other.png", src: "assets/other.png" }),
      ]),
    );
    const pos = firstImagePos(doc);
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, pos, pos + 2),
    });
    expect(extractSingleSelectedImage(state)).toBeNull();
  });

  it("rejects tables, text-only selections and empty selections", () => {
    const tableCell = clipboardSchema.nodes.tableCell.create(null, [
      clipboardSchema.nodes.paragraph.create(null, [makeImage()]),
    ]);
    const table = clipboardSchema.nodes.table.create(null, [
      clipboardSchema.nodes.tableRow.create(null, [tableCell]),
    ]);
    const tableDoc = makeDoc(table);
    const tableState = EditorState.create({
      doc: tableDoc,
      selection: NodeSelection.create(tableDoc, 0),
    });
    expect(extractSingleSelectedImage(tableState)).toBeNull();

    const textDoc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [
        clipboardSchema.text("plain words"),
      ]),
    );
    const textState = EditorState.create({
      doc: textDoc,
      selection: TextSelection.create(textDoc, 1, 4),
    });
    expect(extractSingleSelectedImage(textState)).toBeNull();

    const imageDoc = makeDoc(
      clipboardSchema.nodes.paragraph.create(null, [makeImage()]),
    );
    const emptyState = EditorState.create({
      doc: imageDoc,
      selection: TextSelection.create(imageDoc, 1, 1),
    });
    expect(extractSingleSelectedImage(emptyState)).toBeNull();
  });
});

describe("classifyImageCopySource", () => {
  it("classifies http(s) and protocol-relative URLs as remote", () => {
    expect(
      classifyImageCopySource({
        src: "https://example.com/photo.png",
        mdSrc: null,
      }),
    ).toBe("remote");
    expect(
      classifyImageCopySource({
        src: "http://example.com/photo.svg",
        mdSrc: null,
      }),
    ).toBe("remote");
    expect(
      classifyImageCopySource({
        src: "//cdn.example.com/photo.png",
        mdSrc: null,
      }),
    ).toBe("remote");
    expect(
      classifyImageCopySource({
        src: "",
        mdSrc: "https://example.com/photo.png",
      }),
    ).toBe("remote");
  });

  it("classifies data URLs as data-url", () => {
    expect(
      classifyImageCopySource({
        src: "data:image/png;base64,iVBORw==",
        mdSrc: null,
      }),
    ).toBe("data-url");
  });

  it("classifies local SVG references as local-svg", () => {
    expect(
      classifyImageCopySource({
        src: "asset://localhost/x",
        mdSrc: "assets/icon.SVG?rev=2",
      }),
    ).toBe("local-svg");
    expect(
      classifyImageCopySource({
        src: "assets/icon.svg#view",
        mdSrc: null,
      }),
    ).toBe("local-svg");
  });

  it("classifies local raster images including Tauri asset URLs", () => {
    expect(
      classifyImageCopySource({
        src: "",
        mdSrc: "assets/photo.png",
      }),
    ).toBe("local-raster");
    // Windows convertFileSrc URLs start with http:// but are local files.
    expect(
      classifyImageCopySource({
        src: "http://asset.localhost/C%3A%2Fnotes%2Fassets%2Fphoto.PNG",
        mdSrc: null,
      }),
    ).toBe("local-raster");
    expect(
      classifyImageCopySource({
        src: "http://asset.localhost/C%3A%2Fnotes%2Fassets%2Ficon.svg?x=1",
        mdSrc: null,
      }),
    ).toBe("local-svg");
  });
});

function makeToken(overrides: Partial<CopiedImageToken> = {}): CopiedImageToken {
  return {
    docPath: "C:\\notes\\a.md",
    mdSrc: "assets/photo.png",
    alt: "图",
    width: "320",
    clipboardSeq: 42,
    imageWidth: 800,
    imageHeight: 600,
    copiedAt: 1000,
    ...overrides,
  };
}

describe("CopiedImageToken validation", () => {
  const baseProbe = {
    hasImage: true,
    hasExternalHtml: false,
    clipboardSeq: 42,
    imageWidth: 800,
    imageHeight: 600,
    isWindows: true,
    now: 1000,
  };

  it("requires a matching non-null sequence number on Windows", () => {
    expect(isCopiedImageTokenValid(makeToken(), baseProbe)).toBe(true);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...baseProbe,
        clipboardSeq: 43,
      }),
    ).toBe(false);
    expect(
      isCopiedImageTokenValid(makeToken({ clipboardSeq: null }), {
        ...baseProbe,
        clipboardSeq: null,
      }),
    ).toBe(false);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...baseProbe,
        clipboardSeq: null,
      }),
    ).toBe(false);
  });

  it("rejects probes without an image or with external HTML", () => {
    expect(
      isCopiedImageTokenValid(makeToken(), { ...baseProbe, hasImage: false }),
    ).toBe(false);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...baseProbe,
        hasExternalHtml: true,
      }),
    ).toBe(false);
    expect(isCopiedImageTokenValid(null, baseProbe)).toBe(false);
  });

  it("validates dimensions and the short time window off Windows", () => {
    const nonWindows = { ...baseProbe, isWindows: false };
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...nonWindows,
        now: 1000 + COPIED_IMAGE_TOKEN_TTL_MS,
      }),
    ).toBe(true);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...nonWindows,
        imageWidth: 801,
      }),
    ).toBe(false);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...nonWindows,
        now: 1001 + COPIED_IMAGE_TOKEN_TTL_MS,
      }),
    ).toBe(false);
    expect(
      isCopiedImageTokenValid(makeToken(), {
        ...nonWindows,
        imageWidth: null,
      }),
    ).toBe(false);
  });

  it("stores, exposes and clears the session token", () => {
    const token = makeToken();
    expect(getCopiedImageToken()).toBeNull();
    setCopiedImageToken(token);
    expect(getCopiedImageToken()).toEqual(token);
    clearCopiedImageToken();
    expect(getCopiedImageToken()).toBeNull();
  });
});

describe("clipboard fallbacks and reference reuse", () => {
  it("builds escaped HTML and plain-text fallbacks", () => {
    const fallback = buildImageClipboardFallback({
      src: "assets/a.png",
      alt: 'A "quote" & <pic>',
      mdSrc: "assets/a&b.png",
      width: "50%",
    });
    expect(fallback.html).toBe(
      '<img src="assets/a.png" alt="A &quot;quote&quot; &amp; &lt;pic&gt;" width="50%" data-md-src="assets/a&amp;b.png">',
    );
    expect(fallback.plain).toBe('A "quote" & <pic>');

    const noAlt = buildImageClipboardFallback({
      src: "",
      mdSrc: "assets/a.png",
    });
    expect(noAlt.html).toBe(
      '<img src="assets/a.png" alt="" data-md-src="assets/a.png">',
    );
    expect(noAlt.plain).toBe("assets/a.png");
  });

  it("distinguishes Noteva's own fallback HTML from external clipboard HTML", () => {
    const fallback = buildImageClipboardFallback({
      src: "assets/a.png",
      alt: "图",
      mdSrc: "assets/a.png",
      width: "320",
    });
    expect(isExternalClipboardHtml("", "assets/a.png")).toBe(false);
    expect(isExternalClipboardHtml(fallback.html, "assets/a.png")).toBe(false);
    expect(
      isExternalClipboardHtml(
        '<img src="https://example.com/a.png" alt="remote">',
        "assets/a.png",
      ),
    ).toBe(true);
    expect(
      isExternalClipboardHtml(fallback.html, "assets/other.png"),
    ).toBe(true);
    expect(isExternalClipboardHtml(fallback.html, null)).toBe(true);
  });

  it("reuses references only for the same document or same parent folder", () => {
    expect(
      canReuseCopiedImageReference("C:\\Notes\\a.md", "c:/notes/a.md"),
    ).toBe(true);
    expect(
      canReuseCopiedImageReference("C:\\Notes\\a.md", "C:/notes/b.md"),
    ).toBe(true);
    expect(
      canReuseCopiedImageReference("C:/notes/a.md", "C:/notes/sub/b.md"),
    ).toBe(false);
    expect(
      canReuseCopiedImageReference("C:/notes/a.md", "D:/notes/b.md"),
    ).toBe(false);
    expect(canReuseCopiedImageReference("", "C:/notes/a.md")).toBe(false);
  });

  it("detects the Windows platform from navigator", () => {
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "" });
    expect(isWindowsPlatform()).toBe(true);
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      userAgent: "Macintosh",
    });
    expect(isWindowsPlatform()).toBe(false);
  });

  it("measures dimensions through createImageBitmap", async () => {
    const close = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1200, height: 800, close })),
    );
    const dims = await measureImageDimensions(
      new Blob([], { type: "image/png" }),
    );
    expect(dims).toEqual({ width: 1200, height: 800 });
    expect(close).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("decode failed");
      }),
    );
    const unavailable = await measureImageDimensions(
      new Blob([], { type: "image/png" }),
    );
    expect(unavailable).toBeNull();
  });
});

describe("formatImageCopyError", () => {
  it("maps distinct backend error codes to explicit Chinese messages", () => {
    const assetTooLarge = formatImageCopyError({
      code: "ASSET_TOO_LARGE",
      message: "too large",
    });
    const outside = formatImageCopyError({
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "outside",
    });
    const clipboard = formatImageCopyError({
      code: "CLIPBOARD_ERROR",
      message: "clipboard busy",
    });
    const invalid = formatImageCopyError({
      code: "INVALID_PATH",
      message: "bad image",
    });
    expect(assetTooLarge).toMatch(/64 MB|过大/);
    expect(outside).toMatch(/授权/);
    expect(clipboard).toMatch(/剪贴板/);
    expect(invalid).toMatch(/格式|损坏/);
    expect(new Set([assetTooLarge, outside, clipboard, invalid]).size).toBe(4);
    expect(formatImageCopyError(new Error("plain failure"))).toBe(
      "plain failure",
    );
  });
});

interface FakeClipboardItem {
  data: Record<string, Blob | string | PromiseLike<Blob | string>>;
}

class FakeClipboardItemImpl implements FakeClipboardItem {
  constructor(
    public readonly data: Record<
      string,
      Blob | string | PromiseLike<Blob | string>
    >,
  ) {}
}

function stubClipboard(
  writeImpl?: (items: FakeClipboardItem[]) => Promise<void>,
): {
  write: ReturnType<typeof vi.fn>;
  items: FakeClipboardItem[];
} {
  const items: FakeClipboardItem[] = [];
  const write = vi.fn(async (clipboardItems: FakeClipboardItem[]) => {
    items.push(...clipboardItems);
    if (writeImpl) await writeImpl(clipboardItems);
  });
  vi.stubGlobal("ClipboardItem", FakeClipboardItemImpl);
  vi.stubGlobal("navigator", { clipboard: { write } });
  return { write, items };
}

function pngBytesBlob(): Blob {
  return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
    type: "image/png",
  });
}

describe("copyDocumentImageToClipboard", () => {
  it("never fetches remote images and clears any previous token", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const copyIpc = vi.fn();
    const read = vi.fn();
    const { write } = stubClipboard();
    setCopiedImageToken(makeToken());
    const result = await copyDocumentImageToClipboard(
      { src: "https://example.com/photo.png", alt: "remote" },
      {
        isDesktop: true,
        docPath: "C:/notes/a.md",
        copyImageToClipboard: copyIpc,
        readImageDataUrl: read,
      },
    );
    expect(result).toEqual({
      status: "remote",
      message: REMOTE_IMAGE_COPY_MESSAGE,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(copyIpc).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(getCopiedImageToken()).toBeNull();
  });

  it("writes a PNG data URL through ClipboardItem without IPC", async () => {
    const { write, items } = stubClipboard();
    const copyIpc = vi.fn();
    const result = await copyDocumentImageToClipboard(
      { src: "data:image/png;base64,iVBORw==", alt: "pasted" },
      { isDesktop: true, docPath: "C:/notes/a.md", copyImageToClipboard: copyIpc },
    );
    expect(result.status).toBe("copied");
    if (result.status === "copied") {
      expect(result.method).toBe("clipboard-item");
      expect(result.message).toBe("已复制图片");
    }
    expect(copyIpc).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(items[0].data["image/png"]).toBeInstanceOf(Blob);
    const png = items[0].data["image/png"] as Blob;
    expect(png.type).toBe("image/png");
    expect(Array.from(await blobBytes(png))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(await blobText(items[0].data["text/html"] as Blob)).toContain(
      "<img ",
    );
    expect(await blobText(items[0].data["text/plain"] as Blob)).toBe("pasted");
  });

  it("converts non-PNG data URLs to image/png before writing", async () => {
    const { items } = stubClipboard();
    const png = pngBytesBlob();
    const convert = vi.fn(async (_blob: Blob) => png);
    const result = await copyDocumentImageToClipboard(
      { src: "data:image/jpeg;base64,/9j/", alt: "jpeg" },
      { isDesktop: false, convertToPng: convert },
    );
    expect(result.status).toBe("copied");
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert.mock.calls[0][0].type).toBe("image/jpeg");
    expect(items[0].data["image/png"]).toBe(png);
  });

  it("reports invalid data URLs as failures without writing", async () => {
    const { write } = stubClipboard();
    const result = await copyDocumentImageToClipboard(
      { src: "data:image/png;base64", alt: "" },
      { isDesktop: false },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.message).toContain("数据部分");
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("maps ClipboardItem write failures through the error mapping", async () => {
    const { write } = stubClipboard(async () => {
      throw { code: "CLIPBOARD_ERROR", message: "denied" };
    });
    const result = await copyDocumentImageToClipboard(
      { src: "data:image/png;base64,iVBORw==", alt: "pasted" },
      { isDesktop: false },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.code).toBe("CLIPBOARD_ERROR");
      expect(result.message).toMatch(/剪贴板/);
    }
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("copies desktop SVG images through the 20 MB data-URL channel", async () => {
    const { items } = stubClipboard();
    const png = pngBytesBlob();
    const read = vi.fn(async () => "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=");
    const convert = vi.fn(async (blob: Blob) => {
      expect(blob.type).toBe("image/svg+xml");
      return png;
    });
    const copyIpc = vi.fn();
    const result = await copyDocumentImageToClipboard(
      {
        src: "asset://localhost/x",
        mdSrc: "assets/icon.svg",
        alt: "图标",
      },
      {
        isDesktop: true,
        docPath: "C:/notes/a.md",
        readImageDataUrl: read,
        convertToPng: convert,
        copyImageToClipboard: copyIpc,
      },
    );
    expect(read).toHaveBeenCalledWith("C:/notes/a.md", "assets/icon.svg");
    expect(copyIpc).not.toHaveBeenCalled();
    expect(convert).toHaveBeenCalledTimes(1);
    expect(items[0].data["image/png"]).toBe(png);
    expect(await blobText(items[0].data["text/html"] as Blob)).toContain(
      'data-md-src="assets/icon.svg"',
    );
    expect(result.status).toBe("copied");
  });

  it("falls back to HTML/plain when SVG conversion is unavailable", async () => {
    const { items } = stubClipboard();
    const read = vi.fn(async () => "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=");
    const convert = vi.fn(async () => {
      throw new Error("当前环境不支持将图片转换为 PNG");
    });
    const result = await copyDocumentImageToClipboard(
      { src: "asset://localhost/x", mdSrc: "assets/icon.svg", alt: "图标" },
      {
        isDesktop: true,
        docPath: "C:/notes/a.md",
        readImageDataUrl: read,
        convertToPng: convert,
      },
    );
    expect(result.status).toBe("copied");
    if (result.status === "copied") {
      expect(result.method).toBe("html-fallback");
      expect(result.message).toContain("引用");
    }
    expect(items[0].data["image/png"]).toBeUndefined();
    const html = items[0].data["text/html"] as Blob;
    expect(html.type).toBe("text/html");
    expect(await blobText(html)).toContain('data-md-src="assets/icon.svg"');
    expect(await blobText(items[0].data["text/plain"] as Blob)).toBe("图标");
  });

  it("surfaces SVG read-channel errors such as ASSET_TOO_LARGE", async () => {
    const { write } = stubClipboard();
    const convert = vi.fn();
    const result = await copyDocumentImageToClipboard(
      { src: "asset://localhost/x", mdSrc: "assets/icon.svg", alt: "图标" },
      {
        isDesktop: true,
        docPath: "C:/notes/a.md",
        readImageDataUrl: async () => {
          throw { code: "ASSET_TOO_LARGE", message: "svg > 20 MB" };
        },
        convertToPng: convert,
      },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.code).toBe("ASSET_TOO_LARGE");
      expect(result.message).toMatch(/64 MB|过大/);
    }
    expect(convert).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("copies desktop local raster images natively and records a token", async () => {
    const payload: CopiedImagePayload = {
      width: 1200,
      height: 800,
      byteLength: 2048,
      mime: "image/png",
      clipboardSeq: 77,
    };
    const copyIpc = vi.fn(async () => payload);
    const result = await copyDocumentImageToClipboard(
      {
        src: "http://asset.localhost/C%3A%2Fnotes%2Fassets%2Fphoto.png",
        mdSrc: "assets/photo.png",
        alt: "照片",
        width: "50%",
      },
      {
        isDesktop: true,
        docPath: "C:/notes/a.md",
        now: 5000,
        copyImageToClipboard: copyIpc,
      },
    );
    expect(copyIpc).toHaveBeenCalledWith("C:/notes/a.md", "assets/photo.png");
    expect(result.status).toBe("copied");
    if (result.status === "copied") {
      expect(result.method).toBe("native");
      expect(result.message).toBe("已复制图片");
      expect(result.token).toMatchObject({
        docPath: "C:/notes/a.md",
        mdSrc: "assets/photo.png",
        alt: "照片",
        width: "50%",
        clipboardSeq: 77,
        imageWidth: 1200,
        imageHeight: 800,
        copiedAt: 5000,
      });
    }
    expect(getCopiedImageToken()).toMatchObject({
      docPath: "C:/notes/a.md",
      mdSrc: "assets/photo.png",
      clipboardSeq: 77,
    });
  });

  const nativeErrorCases: Array<[string, RegExp]> = [
    ["ASSET_TOO_LARGE", /64 MB|过大/],
    ["PATH_OUTSIDE_WORKSPACE", /授权/],
    ["CLIPBOARD_ERROR", /剪贴板/],
    ["INVALID_PATH", /格式|损坏/],
  ];

  it.each(nativeErrorCases)(
    "maps native %s failures and clears the previous token",
    async (code, messagePattern) => {
      setCopiedImageToken(makeToken());
      const result = await copyDocumentImageToClipboard(
        {
          src: "http://asset.localhost/C%3A%2Fnotes%2Fassets%2Fphoto.png",
          mdSrc: "assets/photo.png",
          alt: "照片",
        },
        {
          isDesktop: true,
          docPath: "C:/notes/a.md",
          copyImageToClipboard: async () => {
            throw { code, message: "backend detail" };
          },
        },
      );
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.code).toBe(code);
        expect(result.message).toMatch(messagePattern);
      }
      expect(getCopiedImageToken()).toBeNull();
    },
  );

  it("uses ClipboardItem in browser preview for local raster images", async () => {
    const png = pngBytesBlob();
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => png,
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const { write, items } = stubClipboard();
    const result = await copyDocumentImageToClipboard(
      {
        src: "assets/photo.png",
        mdSrc: "assets/photo.png",
        alt: "浏览器预览",
      },
      { isDesktop: false },
    );
    expect(fetchSpy).toHaveBeenCalledWith("assets/photo.png");
    expect(write).toHaveBeenCalledTimes(1);
    expect(items[0].data["image/png"]).toBe(png);
    expect(result.status).toBe("copied");
    if (result.status === "copied") {
      expect(result.method).toBe("clipboard-item");
    }
  });
});
