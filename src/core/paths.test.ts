import { describe, expect, it } from "vitest";
import {
  docPathKey,
  isRelativeMarkdownLink,
  parentDirOf,
  resolveDocumentLink,
} from "./paths";

describe("resolveDocumentLink", () => {
  const doc = "F:/notes/day/today.md";

  it("resolves a sibling link", () => {
    expect(resolveDocumentLink(doc, "./other.md")).toBe("F:/notes/day/other.md");
  });

  it("resolves a nested relative path", () => {
    expect(resolveDocumentLink(doc, "docs/spec.md")).toBe(
      "F:/notes/day/docs/spec.md",
    );
  });

  it("strips the anchor before resolving", () => {
    expect(resolveDocumentLink(doc, "../archive/old.md#top")).toBe(
      "F:/notes/archive/old.md",
    );
  });

  it("url-decodes the link target", () => {
    expect(resolveDocumentLink(doc, "%E8%AE%BE%E8%AE%A1.md")).toBe(
      "F:/notes/day/设计.md",
    );
  });

  it("accepts backslash separators and any extension case", () => {
    expect(resolveDocumentLink(doc, "..\\assets\\a.MD")).toBe(
      "F:/notes/assets/a.MD",
    );
  });

  it("refuses to climb above the drive root", () => {
    expect(resolveDocumentLink(doc, "../../../../outside.md")).toBeNull();
  });

  it("ignores absolute and scheme links", () => {
    expect(resolveDocumentLink(doc, "C:/elsewhere/a.md")).toBeNull();
    expect(resolveDocumentLink(doc, "/root/a.md")).toBeNull();
    expect(resolveDocumentLink(doc, "https://example.com/a.md")).toBeNull();
    expect(resolveDocumentLink(doc, "#local-anchor")).toBeNull();
  });
});

describe("isRelativeMarkdownLink", () => {
  it("accepts relative Markdown targets", () => {
    expect(isRelativeMarkdownLink("./other.md")).toBe(true);
    expect(isRelativeMarkdownLink("docs/spec.markdown#intro")).toBe(true);
    expect(isRelativeMarkdownLink("a.MD")).toBe(true);
  });

  it("rejects everything else", () => {
    expect(isRelativeMarkdownLink("https://example.com/a.md")).toBe(false);
    expect(isRelativeMarkdownLink("mailto:me@example.com")).toBe(false);
    expect(isRelativeMarkdownLink("#anchor")).toBe(false);
    expect(isRelativeMarkdownLink("./notes.txt")).toBe(false);
    expect(isRelativeMarkdownLink("C:/abs/a.md")).toBe(false);
    expect(isRelativeMarkdownLink("")).toBe(false);
  });
});

describe("parentDirOf", () => {
  it("returns the containing folder with forward slashes", () => {
    expect(parentDirOf("F:\\notes\\a.md")).toBe("F:/notes");
    expect(parentDirOf("a.md")).toBe("");
  });
});

describe("docPathKey", () => {
  it("normalizes separators, trailing slashes and case", () => {
    expect(docPathKey("F:\\Notes\\Doc.MD")).toBe("f:/notes/doc.md");
    expect(docPathKey("f:/notes/doc.md/")).toBe("f:/notes/doc.md");
    expect(docPathKey("F:/Notes")).toBe(docPathKey("f:/notes/"));
  });

  it("strips the Windows verbatim prefix for drive paths", () => {
    expect(docPathKey("\\\\?\\F:\\Notes\\Doc.md")).toBe("f:/notes/doc.md");
    expect(docPathKey("//?/F:/Notes/Doc.md")).toBe("f:/notes/doc.md");
  });

  it("folds verbatim UNC paths to the plain UNC key", () => {
    expect(docPathKey("\\\\?\\UNC\\Server\\Share\\Doc.md")).toBe("//server/share/doc.md");
    expect(docPathKey("//?/UNC/Server/Share/Doc.md/")).toBe(
      docPathKey("//server/share/doc.md"),
    );
    expect(docPathKey("\\\\Server\\Share\\Doc.md")).toBe("//server/share/doc.md");
  });
});
