import { describe, expect, it } from "vitest";
import {
  attachmentArchiveMessage,
  customAttachmentFolderLabel,
} from "./attachmentPath";

describe("attachmentPath", () => {
  it("stays silent for the default assets folder", () => {
    expect(customAttachmentFolderLabel("assets/img-1.png")).toBeNull();
    expect(attachmentArchiveMessage("assets/img-1.png")).toBeNull();
  });

  it("stays silent for document-scoped .assets folders", () => {
    expect(customAttachmentFolderLabel("周报.assets/img-1.png")).toBeNull();
    expect(attachmentArchiveMessage("周报.assets/img-1.png")).toBeNull();
    expect(customAttachmentFolderLabel("docs/周报.md.assets/img-1.png")).toBeNull();
    expect(customAttachmentFolderLabel("nested/attachments/img-1.png")).toBe("attachments");
  });

  it("labels vault-configured and doc-relative folders", () => {
    expect(customAttachmentFolderLabel("attachments/img-1.png")).toBe("attachments");
    expect(attachmentArchiveMessage("attachments/img-1.png")).toBe(
      "图片已归档到 attachments 文件夹",
    );
    expect(customAttachmentFolderLabel("../attachments/img-1.png")).toBe("attachments");
    expect(customAttachmentFolderLabel("files/images/img-1.png")).toBe("images");
    expect(customAttachmentFolderLabel("pics/img-1.png")).toBe("pics");
    expect(customAttachmentFolderLabel("attachments\\img-1.png")).toBe("attachments");
  });

  it("labels the document folder and its parent", () => {
    expect(customAttachmentFolderLabel("./img-1.png")).toBe("当前文件夹");
    expect(attachmentArchiveMessage("./img-1.png")).toBe("图片已归档到当前文件夹");
    expect(customAttachmentFolderLabel("../img-1.png")).toBe("上级文件夹");
    expect(attachmentArchiveMessage("../img-1.png")).toBe("图片已归档到上级文件夹");
  });
});
