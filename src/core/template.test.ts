import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileNode } from "../types/workspace";
import { joinFolderPath } from "./paths";
import {
  buildTemplateFileName,
  formatTemplateDate,
  formatTemplateDateTime,
  formatTemplateTime,
  listTemplateTargets,
  MAX_TEMPLATE_TITLE_CHARS,
  renderTemplateContent,
  selectFolderTemplates,
  TEMPLATE_FOLDER_NAME,
  TEMPLATE_NAME_CONFLICT_MESSAGE,
  templateCreateErrorText,
  templateDisplayName,
  uniqueTemplateFileName,
  validateTemplateTitle,
} from "./template";

const FIXED = new Date(2026, 11, 25, 9, 5);

function file(name: string, relPath: string, extra: Partial<FileNode> = {}): FileNode {
  const dot = name.lastIndexOf(".");
  return {
    name,
    relPath,
    isDir: false,
    fileType: dot > 0 ? name.slice(dot + 1).toLowerCase() : null,
    modifiedMs: 0,
    ...extra,
  };
}

function dir(name: string, relPath: string, children: FileNode[] = []): FileNode {
  return {
    name,
    relPath,
    isDir: true,
    fileType: null,
    modifiedMs: 0,
    children,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("formatTemplateDate / Time / DateTime", () => {
  it("formats local date and time with zero padding", () => {
    expect(formatTemplateDate(FIXED)).toBe("2026-12-25");
    expect(formatTemplateTime(FIXED)).toBe("09:05");
    expect(formatTemplateDateTime(FIXED)).toBe("2026-12-25 09:05");
    const early = new Date(2026, 0, 3, 7, 4);
    expect(formatTemplateDate(early)).toBe("2026-01-03");
    expect(formatTemplateTime(early)).toBe("07:04");
    expect(formatTemplateDateTime(early)).toBe("2026-01-03 07:04");
  });
});

describe("renderTemplateContent", () => {
  it("replaces every known placeholder in one scan", () => {
    const result = renderTemplateContent("{{title}}|{{ title }}|{{date}}|{{time}}|{{datetime}}", {
      title: "第 12 周",
      now: FIXED,
    });
    expect(result.content).toBe(
      "第 12 周|第 12 周|2026-12-25|09:05|2026-12-25 09:05",
    );
    expect(result.hasCursorMarker).toBe(false);
  });

  it("tolerates surrounding spaces and tabs inside braces", () => {
    const result = renderTemplateContent("{{  title  }}|{{date }}|{{\ttime\t}}", {
      title: "A",
      now: FIXED,
    });
    expect(result.content).toBe("A|2026-12-25|09:05");
  });

  it("is single-pass: replacement values are never re-expanded", () => {
    const result = renderTemplateContent("{{title}} -- {{date}}", {
      title: "{{date}} {{time}}",
      now: FIXED,
    });
    expect(result.content).toBe("{{date}} {{time}} -- 2026-12-25");
  });

  it("keeps unknown, differently-cased and non-letter placeholders verbatim", () => {
    const source =
      "{{author}}|{{ Title }}|{{Title}}|{{DATE}}|{{title_x}}|{{中文}}|{{}}|{{ }}|{{ D A T E }}";
    const result = renderTemplateContent(source, { title: "A", now: FIXED });
    expect(result.content).toBe(source);
  });

  it("replaces all occurrences and treats blank titles as 未命名", () => {
    const many = renderTemplateContent("{{title}} {{title}} {{title}}", {
      title: "第 12 周",
      now: FIXED,
    });
    expect(many.content).toBe("第 12 周 第 12 周 第 12 周");
    expect(renderTemplateContent("{{title}}", { title: "", now: FIXED }).content).toBe("未命名");
    expect(renderTemplateContent("{{title}}", { title: "  \t ", now: FIXED }).content).toBe(
      "未命名",
    );
    expect(renderTemplateContent("{{title}}", { title: "  周报  ", now: FIXED }).content).toBe(
      "周报",
    );
  });

  it("deletes every {{cursor}} marker and reports whether one was present", () => {
    const withMarker = renderTemplateContent("# {{title}}{{cursor}}\n\n正文 {{cursor}}结束", {
      title: "A",
      now: FIXED,
    });
    expect(withMarker.content).toBe("# A\n\n正文 结束");
    expect(withMarker.hasCursorMarker).toBe(true);

    const onlyMarker = renderTemplateContent("{{cursor}}", { title: "A", now: FIXED });
    expect(onlyMarker.content).toBe("");
    expect(onlyMarker.hasCursorMarker).toBe(true);

    const without = renderTemplateContent("# {{title}}\n正文", { title: "A", now: FIXED });
    expect(without.content).toBe("# A\n正文");
    expect(without.hasCursorMarker).toBe(false);
  });

  it("strips a leading BOM and normalizes CRLF / CR to LF", () => {
    const result = renderTemplateContent("\uFEFFa\r\n{{title}}\r\nb\rc", {
      title: "第 12 周",
      now: FIXED,
    });
    expect(result.content).toBe("a\n第 12 周\nb\nc");
    expect(result.content).not.toContain("\r");
    expect(result.content.startsWith("\uFEFF")).toBe(false);
  });

  it("replaces placeholders inside fenced and inline code (E7 plain-text replacement)", () => {
    const source = "```md\n# {{title}}\n{{date}}\n```\n行内 `{{time}}` 也替换\n";
    const result = renderTemplateContent(source, { title: "A", now: FIXED });
    expect(result.content).toBe(
      "```md\n# A\n2026-12-25\n```\n行内 `09:05` 也替换\n",
    );
  });

  it("treats {{{title}}} with leftmost matching as a literal brace plus replacement", () => {
    const result = renderTemplateContent("{{{title}}}", { title: "第 12 周", now: FIXED });
    expect(result.content).toBe("{第 12 周}");
  });

  it("uses the injected clock and falls back to the current time when omitted", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 1, 13, 7));
    const result = renderTemplateContent("{{date}} {{time}} {{datetime}}", { title: "A" });
    expect(result.content).toBe("2026-06-01 13:07 2026-06-01 13:07");
  });

  it("does not mutate its source and is deterministic for the same inputs", () => {
    const source = "# {{title}}\n日期：{{date}}\n";
    const first = renderTemplateContent(source, { title: "A", now: FIXED });
    const second = renderTemplateContent(source, { title: "A", now: FIXED });
    expect(first).toEqual(second);
    expect(source).toBe("# {{title}}\n日期：{{date}}\n");
  });
});

describe("validateTemplateTitle", () => {
  it("rejects empty and whitespace-only titles", () => {
    for (const raw of ["", "   ", "\t\n"]) {
      const result = validateTemplateTitle(raw);
      expect(result).toEqual({ ok: false, code: "empty", message: "请输入标题" });
    }
  });

  it("rejects forbidden characters and control characters", () => {
    for (const char of '<>:"/\\|?*') {
      const result = validateTemplateTitle(`标题${char}尾`);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid-char");
        expect(result.message).toBe('标题不能包含 \\ / : * ? " < > | 或控制字符');
      }
    }
    for (const raw of ["a\u0001b", "a\u007Fb", "a\u0000b"]) {
      const result = validateTemplateTitle(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid-char");
    }
  });

  it("rejects C1 control characters (U+0080-U+009F)", () => {
    for (const raw of ["a\u0080b", "a\u0085b", "a\u009Fb"]) {
      const result = validateTemplateTitle(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid-char");
        expect(result.message).toBe('标题不能包含 \\ / : * ? " < > | 或控制字符');
      }
    }
  });

  it("rejects Windows reserved names before the first dot", () => {
    for (const raw of [
      "CON",
      "con.txt",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "com9.md",
      "LPT1",
      "lpt9.x",
    ]) {
      const result = validateTemplateTitle(raw);
      expect(result).toEqual({
        ok: false,
        code: "reserved-name",
        message: "该名称为 Windows 保留名，请换一个标题",
      });
    }
  });

  it("rejects titles ending with a dot after trimming", () => {
    for (const raw of ["周报.", "周报 . ", "v1.2."]) {
      const result = validateTemplateTitle(raw);
      expect(result).toEqual({
        ok: false,
        code: "trailing-dot",
        message: "标题不能以句点结尾",
      });
    }
  });

  it("enforces the 120 code point limit but accepts 120 Chinese characters", () => {
    expect(validateTemplateTitle("中".repeat(MAX_TEMPLATE_TITLE_CHARS)).ok).toBe(true);
    const tooLong = validateTemplateTitle("中".repeat(MAX_TEMPLATE_TITLE_CHARS + 1));
    expect(tooLong).toEqual({
      ok: false,
      code: "too-long",
      message: "标题不能超过 120 个字符",
    });
  });

  it("trims valid titles and builds the file name", () => {
    expect(validateTemplateTitle("  周报  ")).toEqual({
      ok: true,
      title: "周报",
      fileName: "周报.md",
    });
    expect(validateTemplateTitle("v1.2 计划")).toEqual({
      ok: true,
      title: "v1.2 计划",
      fileName: "v1.2 计划.md",
    });
    expect(validateTemplateTitle("周报.md")).toEqual({
      ok: true,
      title: "周报.md",
      fileName: "周报.md",
    });
    expect(validateTemplateTitle("报告.MD")).toEqual({
      ok: true,
      title: "报告.MD",
      fileName: "报告.MD",
    });
  });
});

describe("buildTemplateFileName", () => {
  it("keeps .md / .markdown suffixes (any case) and appends .md otherwise", () => {
    expect(buildTemplateFileName("周报")).toBe("周报.md");
    expect(buildTemplateFileName("周报.md")).toBe("周报.md");
    expect(buildTemplateFileName("报告.MD")).toBe("报告.MD");
    expect(buildTemplateFileName("计划.markdown")).toBe("计划.markdown");
    expect(buildTemplateFileName("计划.MarkDown")).toBe("计划.MarkDown");
    expect(buildTemplateFileName("v1.2 计划")).toBe("v1.2 计划.md");
    expect(buildTemplateFileName("x.mdx")).toBe("x.mdx.md");
    expect(buildTemplateFileName("v1.2 计划.mdX")).toBe("v1.2 计划.mdX.md");
  });
});

describe("uniqueTemplateFileName", () => {
  it("returns the original name when it does not collide", () => {
    expect(uniqueTemplateFileName("周报.md", [])).toBe("周报.md");
    expect(uniqueTemplateFileName("周报.md", ["日报.md", "周报 (2).md"])).toBe("周报.md");
  });

  it("appends ' (2)', ' (3)' and compares names case-insensitively", () => {
    expect(uniqueTemplateFileName("周报.md", ["周报.md"])).toBe("周报 (2).md");
    expect(uniqueTemplateFileName("周报.md", ["周报.md", "周报 (2).md"])).toBe("周报 (3).md");
    expect(uniqueTemplateFileName("report.md", ["REPORT.md"])).toBe("report (2).md");
    expect(uniqueTemplateFileName("周报.md", ["周报.MD"])).toBe("周报 (2).md");
  });

  it("inserts the suffix before the extension and preserves extension case", () => {
    expect(uniqueTemplateFileName("报告.MD", ["报告.md"])).toBe("报告 (2).MD");
    expect(uniqueTemplateFileName("v1.2 计划.md", ["v1.2 计划.md"])).toBe("v1.2 计划 (2).md");
  });

  it("returns null once 2..=9999 candidates are all taken", () => {
    function* exhausted(): Generator<string> {
      yield "周报.md";
      for (let index = 2; index <= 9999; index += 1) {
        yield `周报 (${index}).md`;
      }
    }
    expect(uniqueTemplateFileName("周报.md", exhausted())).toBeNull();
  });
});

describe("templateDisplayName", () => {
  it("strips one trailing .md regardless of case", () => {
    expect(templateDisplayName("周报模板.md")).toBe("周报模板");
    expect(templateDisplayName("周报模板.MD")).toBe("周报模板");
    expect(templateDisplayName("a.md.md")).toBe("a.md");
    expect(templateDisplayName("notes.txt")).toBe("notes.txt");
  });
});

describe("selectFolderTemplates", () => {
  it("lists only direct, visible, regular .md children of the top-level 模板 folder", () => {
    const nested = dir("子目录", `${TEMPLATE_FOLDER_NAME}/子目录`, [
      file("a.md", `${TEMPLATE_FOLDER_NAME}/子目录/a.md`),
    ]);
    const tree: FileNode[] = [
      dir(TEMPLATE_FOLDER_NAME, TEMPLATE_FOLDER_NAME, [
        file("周报模板.md", `${TEMPLATE_FOLDER_NAME}/周报模板.md`),
        file("WEEK.MD", `${TEMPLATE_FOLDER_NAME}/WEEK.MD`),
        file("notes.txt", `${TEMPLATE_FOLDER_NAME}/notes.txt`),
        file("x.markdown", `${TEMPLATE_FOLDER_NAME}/x.markdown`),
        file(".hidden.md", `${TEMPLATE_FOLDER_NAME}/.hidden.md`),
        file("link.md", `${TEMPLATE_FOLDER_NAME}/link.md`, { isSymlink: true }),
        file("broken.md", `${TEMPLATE_FOLDER_NAME}/broken.md`, { linkBroken: true }),
        nested,
      ]),
      dir("notes", "notes", []),
    ];

    const templates = selectFolderTemplates(tree, "F:/Notes");
    // zh-Hans-CN collation puts the Han name before the Latin one.
    expect(templates.map((item) => item.name)).toEqual(["周报模板", "WEEK"]);
    expect(templates.map((item) => item.fileName)).toEqual(["周报模板.md", "WEEK.MD"]);
    for (const item of templates) {
      expect(item.id).toBe(`folder:${item.relPath}`);
      expect(item.relPath).toBe(`${TEMPLATE_FOLDER_NAME}/${item.fileName}`);
      expect(item.absPath).toBe(joinFolderPath("F:/Notes", item.relPath));
    }
    expect(templates[0].absPath).toBe("F:/Notes/模板/周报模板.md");
  });

  it("returns [] when no root is open, the folder is missing, a file, or nested", () => {
    const withTemplates = dir(TEMPLATE_FOLDER_NAME, TEMPLATE_FOLDER_NAME, [
      file("周报模板.md", `${TEMPLATE_FOLDER_NAME}/周报模板.md`),
    ]);
    expect(selectFolderTemplates([withTemplates], null)).toEqual([]);
    expect(selectFolderTemplates([], "F:/Notes")).toEqual([]);
    expect(
      selectFolderTemplates(
        [file(TEMPLATE_FOLDER_NAME, TEMPLATE_FOLDER_NAME)],
        "F:/Notes",
      ),
    ).toEqual([]);
    expect(
      selectFolderTemplates(
        [
          dir("sub", "sub", [
            dir(TEMPLATE_FOLDER_NAME, `sub/${TEMPLATE_FOLDER_NAME}`, [
              file("x.md", `sub/${TEMPLATE_FOLDER_NAME}/x.md`),
            ]),
          ]),
        ],
        "F:/Notes",
      ),
    ).toEqual([]);
    expect(
      selectFolderTemplates(
        [{ name: TEMPLATE_FOLDER_NAME, relPath: TEMPLATE_FOLDER_NAME, isDir: true, fileType: null, modifiedMs: 0, children: null }],
        "F:/Notes",
      ),
    ).toEqual([]);
  });
});

describe("listTemplateTargets", () => {
  it("lists directories depth-first and excludes the top-level 模板 subtree", () => {
    const tree: FileNode[] = [
      file("draft.md", "draft.md"),
      dir(TEMPLATE_FOLDER_NAME, TEMPLATE_FOLDER_NAME, [
        dir("sub", `${TEMPLATE_FOLDER_NAME}/sub`, []),
        file("t.md", `${TEMPLATE_FOLDER_NAME}/t.md`),
      ]),
      dir("notes", "notes", [
        file("a.md", "notes/a.md"),
        dir("archive", "notes/archive", [
          dir("old", "notes/archive/old", []),
        ]),
      ]),
      dir("docs", "docs", []),
    ];

    expect(listTemplateTargets(tree)).toEqual([
      { relPath: "notes", label: "notes", depth: 0 },
      { relPath: "notes/archive", label: "\u3000notes/archive", depth: 1 },
      { relPath: "notes/archive/old", label: "\u3000\u3000notes/archive/old", depth: 2 },
      { relPath: "docs", label: "docs", depth: 0 },
    ]);
  });
});

describe("templateCreateErrorText", () => {
  const invalidPath = (message: string) =>
    templateCreateErrorText({ code: "INVALID_PATH", message });

  it("maps NAME_CONFLICT and PATH_OUTSIDE_WORKSPACE to Chinese", () => {
    expect(templateCreateErrorText({ code: "NAME_CONFLICT" })).toBe(
      TEMPLATE_NAME_CONFLICT_MESSAGE,
    );
    expect(templateCreateErrorText({ code: "NAME_CONFLICT", message: "whatever" })).toBe(
      "目标位置同名项目过多，无法自动重命名",
    );
    expect(templateCreateErrorText({ code: "PATH_OUTSIDE_WORKSPACE" })).toBe(
      "目标位置不可用，请重新打开文件夹",
    );
  });

  it("maps a non-folder INVALID_PATH target to the location hint without the raw path", () => {
    expect(invalidPath("Not a folder: \\\\?\\C:\\Notes\\gone.txt")).toBe(
      "目标位置不可用，请重新打开文件夹",
    );
  });

  it("maps INVALID_PATH empty title to Chinese", () => {
    expect(invalidPath("Name cannot be empty")).toBe("标题无效：标题不能为空");
  });

  it("maps INVALID_PATH too-long title to Chinese", () => {
    expect(invalidPath("Name is too long")).toBe("标题无效：标题过长");
  });

  it("maps INVALID_PATH disallowed dot names to Chinese", () => {
    expect(invalidPath("Name is not allowed: 周报.")).toBe(
      "标题无效：不能为 . 或 ..，且不能以 . 结尾",
    );
  });

  it("maps INVALID_PATH forbidden characters to Chinese", () => {
    expect(invalidPath("Name contains characters that are not allowed: a/b")).toBe(
      "标题无效：包含不允许的字符",
    );
  });

  it("maps INVALID_PATH Windows reserved names to Chinese", () => {
    expect(invalidPath("Name is reserved by Windows: CON")).toBe(
      "标题无效：使用了 Windows 保留名称",
    );
  });

  it("keeps the raw detail behind the title prefix for unlisted INVALID_PATH messages", () => {
    expect(invalidPath("Something unexpected")).toBe("标题无效：Something unexpected");
  });

  it("strips the Rust Invalid path: wrapper before mapping known details", () => {
    expect(invalidPath("Invalid path: Not a folder: \\\\?\\C:\\Notes\\gone.txt")).toBe(
      "目标位置不可用，请重新打开文件夹",
    );
    expect(invalidPath("Invalid path: Name cannot be empty")).toBe("标题无效：标题不能为空");
    expect(invalidPath("Invalid path: Name is too long")).toBe("标题无效：标题过长");
    expect(invalidPath("Invalid path: Name is not allowed: .")).toBe(
      "标题无效：不能为 . 或 ..，且不能以 . 结尾",
    );
    expect(invalidPath("Invalid path: Name contains characters that are not allowed: a/b")).toBe(
      "标题无效：包含不允许的字符",
    );
    expect(invalidPath("Invalid path: Name is reserved by Windows: CON")).toBe(
      "标题无效：使用了 Windows 保留名称",
    );
    expect(invalidPath("Invalid path: Something unexpected")).toBe(
      "标题无效：Invalid path: Something unexpected",
    );
  });

  it("falls back to the raw message for other errors", () => {
    expect(templateCreateErrorText(new Error("disk full"))).toBe("disk full");
    expect(templateCreateErrorText({ code: "IO_ERROR", message: "磁盘已满" })).toBe("磁盘已满");
    expect(templateCreateErrorText({ code: "IO_ERROR" })).toBe("IO_ERROR");
  });
});
