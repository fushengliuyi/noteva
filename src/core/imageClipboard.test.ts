import { afterEach, describe, expect, it, vi } from "vitest";
import {
  blobFromDataUrl,
  decodeDataUrl,
  loadViewerImageBlob,
} from "./imageClipboard";

afterEach(() => {
  vi.unstubAllGlobals();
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
