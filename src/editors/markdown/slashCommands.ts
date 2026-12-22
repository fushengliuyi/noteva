import type { Dispatch, SetStateAction } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Code2,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Info,
  Lightbulb,
  List,
  ListOrdered,
  ListTree,
  Minus,
  OctagonAlert,
  Quote,
  Sigma,
  Table as TableIcon,
  Workflow,
} from "lucide-react";
import { slashMatchScore } from "../../core/slashMatch";
import {
  parseTableSize,
  TABLE_SIZE_RE,
  type EditorInstance,
  type PinyinModule,
} from "./helpers";
import type { SlashCommandItem, SlashState } from "./types";

export function createSlashCommands(
  editor: EditorInstance,
  slashQueryRef: { current: string },
  setSlashState: Dispatch<SetStateAction<SlashState>>,
  onRequestEmbed?: () => void,
): SlashCommandItem[] {
  const deleteTrigger = () => {
    const { $from } = editor.state.selection;
    const textBefore = $from.parent.textBetween(
      0,
      $from.parentOffset,
      undefined,
      "￼",
    );
    const match = textBefore.match(/\/([a-zA-Z0-9一-龥\s×*]*)$/);
    if (match) {
      const from = $from.pos - match[0].length;
      editor.chain().focus().deleteRange({ from, to: $from.pos }).run();
    } else if (textBefore.endsWith("/")) {
      editor
        .chain()
        .focus()
        .deleteRange({ from: $from.pos - 1, to: $from.pos })
        .run();
    }
  };
  const wrap = (action: () => void) => () => {
    deleteTrigger();
    action();
    setSlashState((prev) => ({ ...prev, open: false }));
  };

  return [
    {
      id: "h1",
      label: "一级标题",
      hint: "H1",
      keywords: "h1 heading title 标题 一级",
      icon: Heading1,
      run: wrap(() => editor.chain().focus().toggleHeading({ level: 1 }).run()),
    },
    {
      id: "h2",
      label: "二级标题",
      hint: "H2",
      keywords: "h2 heading title 标题 二级",
      icon: Heading2,
      run: wrap(() => editor.chain().focus().toggleHeading({ level: 2 }).run()),
    },
    {
      id: "h3",
      label: "三级标题",
      hint: "H3",
      keywords: "h3 heading title 标题 三级",
      icon: Heading3,
      run: wrap(() => editor.chain().focus().toggleHeading({ level: 3 }).run()),
    },
    {
      id: "table",
      label: "可视化表格",
      hint: "Table",
      keywords: "table grid sheet 表格 行列",
      icon: TableIcon,
      run: wrap(() => {
        const size = parseTableSize(slashQueryRef.current);
        editor
          .chain()
          .focus()
          .insertTable({
            rows: size.rows,
            cols: size.cols,
            withHeaderRow: true,
          })
          .run();
      }),
    },
    {
      id: "bullet",
      label: "无序列表",
      hint: "List",
      keywords: "ul bullet list 列表 无序",
      icon: List,
      run: wrap(() => editor.chain().focus().toggleBulletList().run()),
    },
    {
      id: "ordered",
      label: "有序列表",
      hint: "1. 2.",
      keywords: "ol ordered number list 有序 编号",
      icon: ListOrdered,
      run: wrap(() => editor.chain().focus().toggleOrderedList().run()),
    },
    {
      id: "todo",
      label: "待办清单",
      hint: "Todo",
      keywords: "todo task check 待办 清单",
      icon: CheckSquare,
      run: wrap(() => editor.chain().focus().toggleTaskList().run()),
    },
    {
      id: "quote",
      label: "引用块",
      hint: "Quote",
      keywords: "quote blockquote 引用",
      icon: Quote,
      run: wrap(() => editor.chain().focus().toggleBlockquote().run()),
    },
    {
      id: "callout-info",
      label: "提示块",
      hint: "Info",
      keywords: "callout info note 提示 信息 高亮块",
      icon: Info,
      run: wrap(() => editor.chain().focus().setCallout("info").run()),
    },
    {
      id: "callout-tip",
      label: "想法块",
      hint: "Tip",
      keywords: "callout tip hint 想法 技巧 高亮块",
      icon: Lightbulb,
      run: wrap(() => editor.chain().focus().setCallout("tip").run()),
    },
    {
      id: "callout-success",
      label: "成功块",
      hint: "Success",
      keywords: "callout success check done 成功 完成 高亮块",
      icon: CheckCircle2,
      run: wrap(() => editor.chain().focus().setCallout("success").run()),
    },
    {
      id: "callout-warning",
      label: "注意块",
      hint: "Warning",
      keywords: "callout warning caution attention 注意 警告 高亮块",
      icon: AlertTriangle,
      run: wrap(() => editor.chain().focus().setCallout("warning").run()),
    },
    {
      id: "callout-danger",
      label: "危险块",
      hint: "Danger",
      keywords: "callout danger error bug 危险 错误 高亮块",
      icon: OctagonAlert,
      run: wrap(() => editor.chain().focus().setCallout("danger").run()),
    },
    {
      id: "code",
      label: "代码块",
      hint: "Code",
      keywords: "code block sql py 代码",
      icon: Code2,
      run: wrap(() => editor.chain().focus().toggleCodeBlock().run()),
    },
    {
      id: "divider",
      label: "分割线",
      hint: "HR",
      keywords: "hr divider line 分割线",
      icon: Minus,
      run: wrap(() => editor.chain().focus().setHorizontalRule().run()),
    },
    {
      id: "math",
      label: "数学公式",
      hint: "LaTeX",
      keywords: "math latex formula equation 公式 数学 方程",
      icon: Sigma,
      run: wrap(() =>
        editor
          .chain()
          .focus()
          .insertContent({ type: "mathBlock", attrs: { latex: "" } })
          .run(),
      ),
    },
    {
      id: "mermaid",
      label: "Mermaid 图表",
      hint: "Diagram",
      keywords: "mermaid diagram flowchart chart 图表 流程图 时序图 甘特图",
      icon: Workflow,
      run: wrap(() =>
        editor
          .chain()
          .focus()
          .insertContent({
            type: "codeBlock",
            attrs: { language: "mermaid" },
            content: [
              {
                type: "text",
                text: "graph TD\n  A[开始] --> B[结束]",
              },
            ],
          })
          .run(),
      ),
    },
    {
      id: "toc",
      label: "目录 [TOC]",
      hint: "TOC",
      keywords: "toc outline catalog contents 目录 大纲",
      icon: ListTree,
      run: wrap(() =>
        editor.chain().focus().insertContent({ type: "toc" }).run(),
      ),
    },
    {
      id: "embed",
      label: "嵌入文档",
      hint: "Embed",
      keywords:
        "embed transclude synced block page qianru 嵌入 同步块 文档 引用",
      icon: FileText,
      run: wrap(() => onRequestEmbed?.()),
    },
    {
      id: "html",
      label: "HTML 块",
      hint: "HTML",
      keywords: "html embed web page block 网页 内嵌 html块",
      icon: Code2,
      run: wrap(() =>
        editor
          .chain()
          .focus()
          .insertContent({
            type: "rawHtmlBlock",
            attrs: { source: "", kind: "fallback" },
          })
          .run(),
      ),
    },
  ];
}

export function filterSlashCommands(
  slashCommands: SlashCommandItem[],
  queryRaw: string,
  recentSlash: string[],
  slashPinyin: PinyinModule | null,
): SlashCommandItem[] {
  const query = queryRaw.trim().toLowerCase();
  const hasSizeToken = TABLE_SIZE_RE.test(query);
  // `/table 4x5` carries a size token; strip it before fuzzy matching so the
  // table command still matches, and surface it exclusively when a bare size is typed.
  const textQuery = query.replace(TABLE_SIZE_RE, "").trim();

  let base = slashCommands;
  if (hasSizeToken) {
    base = slashCommands.filter((cmd) => cmd.id === "table");
  }
  if (textQuery) {
    base = base
      .map((cmd, index) => ({
        cmd,
        index,
        score: slashMatchScore(cmd.label, cmd.keywords, textQuery, slashPinyin),
      }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.cmd);
  }

  if (query) return base;

  // Empty query: surface recently used blocks first, keep menu order otherwise.
  const rank = new Map(recentSlash.map((id, idx) => [id, idx]));
  return [...base].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  });
}
