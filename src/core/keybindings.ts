/**
 * Central keybinding action registry and pure helpers (#61).
 *
 * This module never touches the DOM or IPC (except reading `navigator` for the
 * OS-default display format inside `formatChord`). Runtime listeners, the
 * shortcuts panel and IPC persistence all derive their behavior from the data
 * below so there is a single source of truth. New actions must update the
 * count assertions in `keybindings.test.ts`.
 */

export type KeyScope = "global" | "markdown" | "editor" | "modal";
export type EditableScope = "global" | "markdown";
export type KeyGroup = "file" | "tabs" | "view" | "navigation" | "edit" | "writing";
export type Platform = "windows" | "macos" | "linux";

/** Canonical chord string, e.g. "Mod+Shift+S", "Mod+=", "Alt+ArrowLeft", "F8". */
export type Chord = string;

export interface KeybindingAction {
  id: string;
  group: KeyGroup;
  label: string;
  description?: string;
  keywords: string[];
  scope: EditableScope;
  defaultChord: Chord;
  extraChords?: Chord[];
  stage?: "bubble" | "capture";
  allowRepeat?: boolean;
}

export interface FixedKeybinding {
  id: string;
  label: string;
  description?: string;
  keys: Chord[];
  display: string;
  scope: KeyScope;
  reason: string;
}

export type Overrides = Readonly<Record<string, Chord | null>>;

export interface KeybindingSettings {
  v: 1;
  overrides: Record<string, Chord | null>;
}

export interface ResolvedKeymap {
  version: number;
  overrides: Record<string, Chord | null>;
  effective: Record<string, Chord | null>;
  extras: Record<string, Chord[]>;
  globalIndex: ReadonlyMap<Chord, string>;
  markdownIndex: ReadonlyMap<Chord, string>;
  ghostBlocked: ReadonlySet<Chord>;
}

export type CandidateRejection =
  | { code: "invalid" }
  | { code: "weak" }
  | { code: "system"; chord: Chord }
  | { code: "locked"; chord: Chord; fixedId: string };

export type ConflictInfo =
  | { kind: "same-scope"; otherId: string; otherScope: EditableScope }
  | { kind: "cross-scope"; otherId: string; otherScope: EditableScope };

export interface KeyboardEventLike {
  key?: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  getModifierState?: (key: string) => boolean;
}

export const ACTION_GROUPS: readonly { id: KeyGroup; label: string }[] = Object.freeze([
  { id: "file", label: "文件" },
  { id: "tabs", label: "标签页" },
  { id: "view", label: "视图" },
  { id: "navigation", label: "导航" },
  { id: "edit", label: "编辑" },
  { id: "writing", label: "写作" },
]);

function action(def: KeybindingAction): KeybindingAction {
  if (def.extraChords) Object.freeze(def.extraChords);
  return Object.freeze(def);
}

export const ACTIONS: readonly KeybindingAction[] = Object.freeze([
  // ---- file (6) ----
  action({
    id: "file.new",
    group: "file",
    label: "新建未命名文档",
    description: "新建文档，保存时再选择位置",
    keywords: ["new", "xinjian", "新建"],
    scope: "global",
    defaultChord: "Mod+N",
  }),
  action({
    id: "file.open",
    group: "file",
    label: "打开文件…",
    description: "打开任意格式的文本文件",
    keywords: ["open", "open file", "dakai", "打开"],
    scope: "global",
    defaultChord: "Mod+O",
  }),
  action({
    id: "file.openFolder",
    group: "file",
    label: "打开文件夹…",
    description: "打开文件夹（侧边栏显示全部文件）",
    keywords: ["open folder", "folder", "dakai", "wenjianjia", "文件夹"],
    scope: "global",
    defaultChord: "Mod+Shift+O",
  }),
  action({
    id: "file.save",
    group: "file",
    label: "保存",
    description: "立即保存到磁盘（首次保存会询问位置）",
    keywords: ["save", "baocun", "保存"],
    scope: "global",
    defaultChord: "Mod+S",
  }),
  action({
    id: "file.saveAs",
    group: "file",
    label: "另存为…",
    description: "另存为新的本地文件",
    keywords: ["save as", "saveas", "lingcunwei", "另存为", "保存"],
    scope: "global",
    defaultChord: "Mod+Shift+S",
  }),
  action({
    id: "app.quit",
    group: "file",
    label: "退出 Noteva",
    description: "保存所有文档与快照后彻底退出（含托盘常驻时）",
    keywords: ["quit", "exit", "退出", "关闭应用"],
    scope: "global",
    defaultChord: "Mod+Q",
  }),
  // ---- tabs (3) ----
  action({
    id: "tabs.close",
    group: "tabs",
    label: "关闭当前标签页",
    description: "关闭当前标签页（未命名的改动会先确认）",
    keywords: ["close", "close tab", "guanbi", "关闭"],
    scope: "global",
    defaultChord: "Mod+W",
  }),
  action({
    id: "tabs.cycle",
    group: "tabs",
    label: "切换到下一个标签页",
    description: "切换到下一个标签页（加 Shift 切回上一个）",
    keywords: ["next tab", "cycle", "switch tab", "qiehuan", "标签页"],
    scope: "global",
    defaultChord: "Mod+Tab",
    extraChords: ["Mod+Shift+Tab"],
  }),
  action({
    id: "tabs.reopen",
    group: "tabs",
    label: "重新打开刚关闭的标签页",
    keywords: ["reopen", "reopen tab", "chongxin dakai", "重新打开"],
    scope: "global",
    defaultChord: "Mod+Shift+T",
  }),
  // ---- view (10) ----
  action({
    id: "view.commandPalette",
    group: "view",
    label: "打开命令面板",
    description: "中文 / 英文 / 拼音搜索全部操作",
    keywords: ["command palette", "palette", "mingling", "命令面板"],
    scope: "global",
    defaultChord: "Mod+Shift+P",
  }),
  action({
    id: "view.quickOpen",
    group: "view",
    label: "快速打开文件",
    description: "搜索标签页与最近文件，#标签 按标签筛选",
    keywords: ["quick open", "recent", "kuaishu", "快速打开"],
    scope: "global",
    defaultChord: "Mod+P",
  }),
  action({
    id: "view.fullTextSearch",
    group: "view",
    label: "文件夹全文检索（需已打开文件夹）",
    description: "在已打开的文件夹内全文检索，需已打开文件夹",
    keywords: ["full text search", "search folder", "quanwen", "全文检索"],
    scope: "global",
    defaultChord: "Mod+Shift+F",
  }),
  action({
    id: "view.toggleSource",
    group: "view",
    label: "切换 Markdown 源码视图",
    description: "切换 Markdown 源码检查视图",
    keywords: ["source", "markdown source", "yuanma", "源码"],
    scope: "global",
    defaultChord: "Mod+/",
  }),
  action({
    id: "view.toggleFocus",
    group: "view",
    label: "切换沉浸专注",
    description: "切换沉浸专注（隐藏全部界面，悬停顶部可退出）",
    keywords: ["focus", "immersive", "chenjin", "专注"],
    scope: "global",
    defaultChord: "Mod+\\",
  }),
  action({
    id: "view.toggleReading",
    group: "view",
    label: "切换阅读模式",
    description: "切换阅读模式（隐藏编辑痕迹，误按编辑键会提示）",
    keywords: ["reading", "reading mode", "yuedu", "阅读"],
    scope: "global",
    defaultChord: "Mod+Shift+R",
  }),
  action({
    id: "view.paragraphFocus",
    group: "view",
    label: "切换段落专注",
    description: "其余段落变淡，悬停恢复",
    keywords: ["paragraph focus", "duanluo", "段落专注"],
    scope: "global",
    defaultChord: "F8",
  }),
  action({
    id: "view.zoomIn",
    group: "view",
    label: "放大正文字号",
    description: "仅正文排版，界面不变",
    keywords: ["zoom in", "fangda", "放大"],
    scope: "global",
    defaultChord: "Mod+=",
    extraChords: ["Mod+Shift+="],
    allowRepeat: true,
  }),
  action({
    id: "view.zoomOut",
    group: "view",
    label: "缩小正文字号",
    description: "仅正文排版，界面不变",
    keywords: ["zoom out", "suoxiao", "缩小"],
    scope: "global",
    defaultChord: "Mod+-",
    extraChords: ["Mod+Shift+-"],
    allowRepeat: true,
  }),
  action({
    id: "view.resetZoom",
    group: "view",
    label: "重置正文字号为 100%",
    keywords: ["zoom reset", "reset zoom", "chongzhi", "字号"],
    scope: "global",
    defaultChord: "Mod+Alt+0",
  }),
  // ---- navigation (2) ----
  action({
    id: "nav.back",
    group: "navigation",
    label: "后退",
    description: "后退当前窗格的浏览记录",
    keywords: ["back", "history", "houtui", "后退"],
    scope: "global",
    defaultChord: "Alt+ArrowLeft",
    extraChords: ["Mod+["],
    stage: "capture",
  }),
  action({
    id: "nav.forward",
    group: "navigation",
    label: "前进",
    description: "前进当前窗格的浏览记录",
    keywords: ["forward", "history", "qianjin", "前进"],
    scope: "global",
    defaultChord: "Alt+ArrowRight",
    extraChords: ["Mod+]"],
    stage: "capture",
  }),
  // ---- edit (3) ----
  action({
    id: "edit.find",
    group: "edit",
    label: "当前文档查找",
    description: "回车跳到下一个",
    keywords: ["find", "search", "chazhao", "查找"],
    scope: "global",
    defaultChord: "Mod+F",
    stage: "capture",
  }),
  action({
    id: "edit.toggleVim",
    group: "edit",
    label: "切换 Vim 模式",
    description: "开启/关闭正文的 Vim 按键（Normal / Insert / Visual）",
    keywords: ["vim", "vim mode", "qiehuan vim", "Vim 模式"],
    scope: "global",
    defaultChord: "Mod+Alt+V",
  }),
  action({
    id: "edit.replace",
    group: "edit",
    label: "查找替换",
    description: "在当前文档中查找并替换",
    keywords: ["replace", "find replace", "tihuan", "替换"],
    scope: "global",
    defaultChord: "Mod+H",
    stage: "capture",
  }),
  // ---- writing (18) ----
  action({
    id: "md.heading1",
    group: "writing",
    label: "一级标题",
    description: "切换 1 级标题（再按一次恢复正文）",
    keywords: ["heading 1", "h1", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+1",
  }),
  action({
    id: "md.heading2",
    group: "writing",
    label: "二级标题",
    keywords: ["heading 2", "h2", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+2",
  }),
  action({
    id: "md.heading3",
    group: "writing",
    label: "三级标题",
    keywords: ["heading 3", "h3", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+3",
  }),
  action({
    id: "md.heading4",
    group: "writing",
    label: "四级标题",
    keywords: ["heading 4", "h4", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+4",
  }),
  action({
    id: "md.heading5",
    group: "writing",
    label: "五级标题",
    keywords: ["heading 5", "h5", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+5",
  }),
  action({
    id: "md.heading6",
    group: "writing",
    label: "六级标题",
    keywords: ["heading 6", "h6", "biaoti", "标题"],
    scope: "markdown",
    defaultChord: "Mod+6",
  }),
  action({
    id: "md.paragraph",
    group: "writing",
    label: "正文段落",
    description: "将当前块恢复为正文段落",
    keywords: ["paragraph", "zhengwen", "正文"],
    scope: "markdown",
    defaultChord: "Mod+0",
  }),
  action({
    id: "md.link",
    group: "writing",
    label: "插入 / 编辑链接",
    description: "插入或编辑超链接（光标在链接上时回填地址）",
    keywords: ["link", "hyperlink", "lianjie", "链接"],
    scope: "markdown",
    defaultChord: "Mod+K",
  }),
  action({
    id: "md.codeBlock",
    group: "writing",
    label: "切换代码块",
    description: "插入或切换代码块",
    keywords: ["code block", "codeblock", "daima", "代码块"],
    scope: "markdown",
    defaultChord: "Mod+Shift+K",
  }),
  action({
    id: "md.blockquote",
    group: "writing",
    label: "切换引用块",
    description: "插入或切换引用块",
    keywords: ["blockquote", "quote", "yinyong", "引用"],
    scope: "markdown",
    defaultChord: "Mod+Shift+Q",
    extraChords: ["Mod+Shift+B"],
  }),
  action({
    id: "md.strike",
    group: "writing",
    label: "切换删除线",
    keywords: ["strike", "strikethrough", "shanchu", "删除线"],
    scope: "markdown",
    defaultChord: "Mod+Shift+X",
  }),
  action({
    id: "md.highlight",
    group: "writing",
    label: "切换文本高亮",
    keywords: ["highlight", "gaoliang", "高亮"],
    scope: "markdown",
    defaultChord: "Mod+Shift+H",
  }),
  action({
    id: "md.copyFormat",
    group: "writing",
    label: "复制所选格式",
    description: "格式刷取格式",
    keywords: ["copy format", "format painter", "fuzhi geshi", "格式刷"],
    scope: "markdown",
    defaultChord: "Mod+Alt+Shift+C",
  }),
  action({
    id: "md.pasteFormat",
    group: "writing",
    label: "套用已复制格式",
    description: "把已复制的格式套用到当前选区",
    keywords: ["paste format", "format painter", "taoyong geshi", "格式刷"],
    scope: "markdown",
    defaultChord: "Mod+Alt+Shift+V",
  }),
  action({
    id: "md.comment",
    group: "writing",
    label: "添加 / 编辑评论",
    keywords: ["comment", "review", "pinglun", "评论"],
    scope: "markdown",
    defaultChord: "Mod+Alt+M",
  }),
  action({
    id: "md.softBreak",
    group: "writing",
    label: "软换行 / 跳出代码块·表格·引用块",
    description: "段落内软换行（不拆分段落）；位于代码块、表格或引用块时跳出到下方段落",
    keywords: ["soft break", "line break", "ruanhuanhang", "软换行"],
    scope: "markdown",
    defaultChord: "Mod+Enter",
  }),
  action({
    id: "md.moveBlockUp",
    group: "writing",
    label: "上移当前块 / 列表项",
    description: "上移当前块或列表项（可撤销）",
    keywords: ["move up", "move block", "shangyi", "上移"],
    scope: "markdown",
    defaultChord: "Alt+ArrowUp",
  }),
  action({
    id: "md.moveBlockDown",
    group: "writing",
    label: "下移当前块 / 列表项",
    description: "下移当前块或列表项（可撤销）",
    keywords: ["move down", "move block", "xiayi", "下移"],
    scope: "markdown",
    defaultChord: "Alt+ArrowDown",
  }),
  action({
    id: "md.selectNextOccurrence",
    group: "writing",
    label: "选中下一处相同词",
    description: "为当前词或选区追加下一处匹配（多光标）",
    keywords: [
      "next occurrence",
      "multi cursor",
      "add cursor",
      "duo guangbiao",
      "xiayichu",
      "多光标",
      "下一处",
    ],
    scope: "markdown",
    defaultChord: "Mod+D",
  }),
  action({
    id: "md.selectAllOccurrences",
    group: "writing",
    label: "选中全部相同词",
    description: "选中全文所有相同词或选区（多光标，最多 200 个）",
    keywords: [
      "select all occurrences",
      "multi cursor",
      "quanbu",
      "xiangtong",
      "多光标",
      "全部相同",
    ],
    scope: "markdown",
    defaultChord: "Mod+Shift+L",
  }),
  action({
    id: "md.addCursorAbove",
    group: "writing",
    label: "在上方添加光标",
    description: "在上一视觉行同列位置添加光标（多光标）",
    keywords: [
      "add cursor above",
      "multi cursor",
      "shangfang",
      "guangbiao",
      "多光标",
      "上方",
    ],
    scope: "markdown",
    defaultChord: "Mod+Alt+ArrowUp",
  }),
  action({
    id: "md.addCursorBelow",
    group: "writing",
    label: "在下方添加光标",
    description: "在下一视觉行同列位置添加光标（多光标）",
    keywords: [
      "add cursor below",
      "multi cursor",
      "xiafang",
      "guangbiao",
      "多光标",
      "下方",
    ],
    scope: "markdown",
    defaultChord: "Mod+Alt+ArrowDown",
  }),
  action({
    id: "md.splitLinesIntoCarets",
    group: "writing",
    label: "按行拆分为多光标",
    description: "把多行选区按逻辑行拆为多个行尾光标（多光标）",
    keywords: [
      "split lines",
      "multi cursor",
      "anhang",
      "chaifen",
      "多光标",
      "按行拆分",
    ],
    scope: "markdown",
    defaultChord: "Alt+Shift+I",
  }),
]);

export const FIXED_KEYBINDINGS: readonly FixedKeybinding[] = Object.freeze([
  Object.freeze({
    id: "fixed.tabs.jump",
    label: "跳转到第 1–9 个标签页",
    keys: Object.freeze([
      "Alt+1",
      "Alt+2",
      "Alt+3",
      "Alt+4",
      "Alt+5",
      "Alt+6",
      "Alt+7",
      "Alt+8",
      "Alt+9",
    ]) as Chord[],
    display: "Alt+1 … Alt+9",
    scope: "global",
    reason: "按序号的 9 键族，单 chord 无法表达；仅 Alt 组合整体保留",
  }),
  Object.freeze({
    id: "fixed.escapeMode",
    label: "退出沉浸专注 / 阅读模式",
    keys: Object.freeze(["Escape"]) as Chord[],
    display: "Esc",
    scope: "global",
    reason: "Escape 是全局取消/关闭键",
  }),
  Object.freeze({
    id: "fixed.plainPaste",
    label: "纯文本粘贴",
    keys: Object.freeze(["Mod+Shift+V"]) as Chord[],
    display: "Ctrl+Shift+V",
    scope: "markdown",
    reason: "粘贴标志位，与剪贴板语义绑定",
  }),
  Object.freeze({
    id: "fixed.hardBreak",
    label: "段落内软换行",
    keys: Object.freeze(["Shift+Enter"]) as Chord[],
    display: "Shift+Enter",
    scope: "markdown",
    reason: "基础编辑键",
  }),
  Object.freeze({
    id: "fixed.enter",
    label: "新建段落；末尾代码块二次回车跳出",
    keys: Object.freeze(["Enter"]) as Chord[],
    display: "Enter",
    scope: "markdown",
    reason: "基础编辑键",
  }),
  Object.freeze({
    id: "fixed.listIndent",
    label: "列表缩进 / 取消缩进；代码块缩进两空格",
    keys: Object.freeze(["Tab", "Shift+Tab"]) as Chord[],
    display: "Tab / Shift+Tab",
    scope: "markdown",
    reason: "基础编辑键",
  }),
  Object.freeze({
    id: "fixed.slash",
    label: "唤出块插入菜单",
    keys: Object.freeze(["/"]) as Chord[],
    display: "/",
    scope: "markdown",
    reason: "裸符号",
  }),
  Object.freeze({
    id: "fixed.escLayers",
    label: "关闭浮层菜单 / 退出格式刷 / 收回多光标",
    description:
      "WYSIWYG 多光标下先收回主选区，浮层打开时先关浮层",
    keys: Object.freeze(["Escape"]) as Chord[],
    display: "Esc",
    scope: "markdown",
    reason: "关闭键",
  }),
  Object.freeze({
    id: "fixed.linkClick",
    label: "打开相对 `.md` 链接（中键同效）",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Ctrl+点击 / 中键",
    scope: "markdown",
    reason: "鼠标组合，不可键盘录制",
  }),
  Object.freeze({
    id: "fixed.cmSearch",
    label: "源码 / 代码视图查找替换面板",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Ctrl+F / Ctrl+H",
    scope: "editor",
    reason: "CodeMirror `searchKeymap`，与 #72 同批",
  }),
  Object.freeze({
    id: "fixed.cmNextOccurrence",
    label: "选中下一处相同词 / 追加光标",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Ctrl+D",
    scope: "editor",
    reason: "#72 stage 1",
  }),
  Object.freeze({
    id: "fixed.cmSelectMatches",
    label: "选中全部相同选区",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Ctrl+Shift+L",
    scope: "editor",
    reason: "#72",
  }),
  Object.freeze({
    id: "fixed.cmAddCursor",
    label: "上方 / 下方添加光标",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Ctrl+Alt+↑ / Ctrl+Alt+↓",
    scope: "editor",
    reason: "#72",
  }),
  Object.freeze({
    id: "fixed.cmSplitLines",
    label: "多行选区按行拆为多光标",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Alt+Shift+I",
    scope: "editor",
    reason: "#72",
  }),
  Object.freeze({
    id: "fixed.cmSimplify",
    label: "多光标收回单个主选区",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Esc",
    scope: "editor",
    reason: "#72",
  }),
  Object.freeze({
    id: "fixed.cmAltClick",
    label: "增删光标 / 矩形列选区",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "Alt+点击增删光标 / Alt+拖动列选区（Shift 可加）",
    scope: "editor",
    reason: "#72",
  }),
  Object.freeze({
    id: "fixed.cmDefaults",
    label: "撤销 / 重做 / 复制 / 粘贴 / 剪切 / 全选 / 行操作 / 折叠等",
    keys: Object.freeze([]) as unknown as Chord[],
    display: "CodeMirror 默认键位",
    scope: "editor",
    reason: "CodeMirror `defaultKeymap`/`historyKeymap`/`foldKeymap`/`indentWithTab`",
  }),
]);

export const RESERVED_SYSTEM_CHORDS: readonly Chord[] = Object.freeze([
  // System / window-level (10)
  "Alt+F4",
  "Alt+Tab",
  "Alt+Space",
  "Mod+Alt+Delete",
  "F5",
  "Mod+R",
  "F12",
  "Mod+Shift+I",
  "Mod+Shift+J",
  "F11",
  // Basic text editing (19)
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+Z",
  "Mod+Y",
  "Mod+A",
  "Mod+Shift+Z",
  "Mod+Backspace",
  "Mod+Delete",
  "Mod+ArrowLeft",
  "Mod+ArrowRight",
  "Mod+ArrowUp",
  "Mod+ArrowDown",
  "Mod+Home",
  "Mod+End",
  "Mod+Shift+ArrowLeft",
  "Mod+Shift+ArrowRight",
  "Mod+Shift+ArrowUp",
  "Mod+Shift+ArrowDown",
]);

const RESERVED_SET: ReadonlySet<Chord> = new Set(RESERVED_SYSTEM_CHORDS);

const MODIFIER_NAMES = new Set(["mod", "alt", "shift"]);

const NAMED_KEYS: Readonly<Record<string, Chord>> = {
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  enter: "Enter",
  escape: "Escape",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
};

const SYMBOL_KEYS = new Set(["-", "=", "[", "]", "\\", "/", ";", "'", ",", ".", "`", "*"]);

const STANDALONE_MODIFIER_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "OS",
  "Fn",
]);

const EVENT_CODE_KEYS: Readonly<Record<string, Chord>> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Backquote: "`",
  NumpadAdd: "=",
  NumpadSubtract: "-",
  NumpadMultiply: "*",
  NumpadDivide: "/",
  NumpadDecimal: ".",
  NumpadEnter: "Enter",
};

function parseKeyToken(raw: string): Chord | null {
  if (!raw) return null;
  if (/^[a-zA-Z]$/.test(raw)) return raw.toUpperCase();
  if (/^[0-9]$/.test(raw)) return raw;
  if (SYMBOL_KEYS.has(raw)) return raw;
  const lower = raw.toLowerCase();
  const named = NAMED_KEYS[lower];
  if (named) return named;
  if (/^f([1-9]|1[0-2])$/i.test(raw)) return raw.toUpperCase();
  return null;
}

/** Loose parser that returns the canonical chord string or null. */
export function parseChord(input: string): Chord | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 48) return null;
  const tokens = trimmed.split("+");
  if (tokens.length === 0) return null;
  const keyRaw = tokens[tokens.length - 1];
  const key = parseKeyToken(keyRaw);
  if (!key) return null;
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const lower = tokens[i].toLowerCase();
    if (!MODIFIER_NAMES.has(lower) || seen.has(lower)) return null;
    seen.add(lower);
    ordered.push(lower === "mod" ? "Mod" : lower === "alt" ? "Alt" : "Shift");
  }
  const sorted = ["Mod", "Alt", "Shift"].filter((name) => seen.has(name.toLowerCase()));
  if (sorted.length !== ordered.length) return null;
  return [...sorted, key].join("+");
}

export function defaultPlatform(): Platform {
  if (typeof navigator !== "undefined") {
    const nav = navigator as { platform?: string; userAgent?: string };
    const signature = `${nav.platform ?? ""} ${nav.userAgent ?? ""}`;
    if (/mac/i.test(signature)) return "macos";
    if (/linux/i.test(signature) && !/android/i.test(signature)) return "linux";
  }
  return "windows";
}

const KEY_DISPLAY: Readonly<Record<string, string>> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Escape: "Esc",
  Delete: "Del",
  PageUp: "PgUp",
  PageDown: "PgDn",
};

/** Display text for a chord on the given (or current) platform. */
export function formatChord(chord: Chord, platform: Platform = defaultPlatform()): string {
  const canonical = parseChord(chord) ?? chord;
  if (!canonical) return "";
  const tokens = canonical.split("+");
  const rawKey = tokens.pop() ?? "";
  const key = KEY_DISPLAY[rawKey] ?? rawKey;
  const mods: string[] = [];
  for (const token of tokens) {
    if (token === "Mod") {
      mods.push(platform === "macos" ? "Cmd" : "Ctrl");
    } else if (token === "Alt") {
      mods.push("Alt");
    } else if (token === "Shift") {
      mods.push("Shift");
    }
  }
  return [...mods, key].join("+");
}

export function chordHasModifier(chord: Chord): boolean {
  const canonical = parseChord(chord) ?? chord;
  const tokens = canonical.split("+");
  tokens.pop();
  return tokens.some((token) => token === "Mod" || token === "Alt" || token === "Shift");
}

export function chordHasStrongModifier(chord: Chord): boolean {
  const canonical = parseChord(chord);
  if (!canonical) return false;
  const tokens = canonical.split("+");
  const key = tokens[tokens.length - 1];
  if (tokens.includes("Mod") || tokens.includes("Alt")) return true;
  return /^F([1-9]|1[0-2])$/.test(key);
}

export function isReservedSystemChord(chord: Chord): boolean {
  const canonical = parseChord(chord) ?? chord;
  return RESERVED_SET.has(canonical);
}

const LOCKED_FIXED_MAP = (() => {
  const map = new Map<Chord, string>();
  for (const fixed of FIXED_KEYBINDINGS.slice(0, 8)) {
    for (const key of fixed.keys) {
      if (!map.has(key)) map.set(key, fixed.id);
    }
  }
  for (const def of ACTIONS) {
    for (const extra of def.extraChords ?? []) {
      map.set(extra, `alias.${def.id}`);
    }
  }
  return map;
})();

const LOCKED_FIXED_KEYS: ReadonlySet<Chord> = new Set(
  FIXED_KEYBINDINGS.slice(0, 8).flatMap((fixed) => fixed.keys),
);

export function lockedFixedIdFor(chord: Chord): string | null {
  const canonical = parseChord(chord) ?? chord;
  return LOCKED_FIXED_MAP.get(canonical) ?? null;
}

const ACTIONS_BY_ID: ReadonlyMap<string, KeybindingAction> = new Map(
  ACTIONS.map((def) => [def.id, def]),
);
const FIXED_BY_ID: ReadonlyMap<string, FixedKeybinding> = new Map(
  FIXED_KEYBINDINGS.map((fixed) => [fixed.id, fixed]),
);

export function getAction(id: string): KeybindingAction | undefined {
  return ACTIONS_BY_ID.get(id);
}

export function getFixed(id: string): FixedKeybinding | undefined {
  return FIXED_BY_ID.get(id);
}

/**
 * Human-readable Chinese label for a locked fixed-binding id. Alias entries
 * (`alias.<actionId>`) map to the owning action label plus 固定别名; unknown
 * ids fall back to a Chinese placeholder and are never echoed.
 */
export function fixedBindingLabel(fixedId: string): string {
  const fixed = FIXED_BY_ID.get(fixedId);
  if (fixed) return fixed.label;
  const aliasPrefix = "alias.";
  if (fixedId.startsWith(aliasPrefix)) {
    const action = ACTIONS_BY_ID.get(fixedId.slice(aliasPrefix.length));
    if (action) return `${action.label}的固定别名`;
  }
  return "固定键位";
}

/** Static candidate checks in PRD order: invalid -> system -> locked -> weak. */
export function classifyStatic(
  actionId: string,
  chord: Chord,
): CandidateRejection | null {
  void actionId;
  const canonical = parseChord(chord);
  if (!canonical) return { code: "invalid" };
  if (RESERVED_SET.has(canonical)) return { code: "system", chord: canonical };
  const fixedId = LOCKED_FIXED_MAP.get(canonical);
  if (fixedId) return { code: "locked", chord: canonical, fixedId };
  if (!chordHasStrongModifier(canonical)) return { code: "weak" };
  return null;
}

function actionUsesChord(
  keymap: ResolvedKeymap,
  id: string,
  chord: Chord,
): boolean {
  if (keymap.effective[id] === chord) return true;
  return (keymap.extras[id] ?? []).includes(chord);
}

export function findConflict(
  keymap: ResolvedKeymap,
  actionId: string,
  chord: Chord,
): ConflictInfo | null {
  const def = getAction(actionId);
  if (!def) return null;
  const canonical = parseChord(chord) ?? chord;
  for (const other of ACTIONS) {
    if (other.id === actionId) continue;
    if (other.scope !== def.scope) continue;
    if (actionUsesChord(keymap, other.id, canonical)) {
      return { kind: "same-scope", otherId: other.id, otherScope: other.scope };
    }
  }
  for (const other of ACTIONS) {
    if (other.id === actionId) continue;
    if (other.scope === def.scope) continue;
    if (actionUsesChord(keymap, other.id, canonical)) {
      return { kind: "cross-scope", otherId: other.id, otherScope: other.scope };
    }
  }
  return null;
}

export function applyOverride(
  overrides: Overrides,
  actionId: string,
  chord: Chord | null,
): Overrides {
  const def = getAction(actionId);
  if (!def) return overrides;
  if (chord === null) {
    return { ...overrides, [actionId]: null };
  }
  const canonical = parseChord(chord) ?? chord;
  const next: Record<string, Chord | null> = { ...overrides };
  if (canonical === def.defaultChord) {
    delete next[actionId];
  } else {
    next[actionId] = canonical;
  }
  return next;
}

export function restoreAction(overrides: Overrides, actionId: string): Overrides {
  const next: Record<string, Chord | null> = { ...overrides };
  delete next[actionId];
  return next;
}

export function restoreAll(): Overrides {
  return {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Two-phase sanitizer (PRD §5.5): default placeholders, then overrides in registry order. */
export function sanitizeOverrides(raw: unknown): Record<string, Chord | null> {
  if (!isPlainObject(raw)) return {};
  if (raw.v !== 1) return {};
  if (!isPlainObject(raw.overrides)) return {};
  const source = raw.overrides;

  const used: Record<EditableScope, Map<Chord, string>> = {
    global: new Map(),
    markdown: new Map(),
  };
  for (const def of ACTIONS) {
    used[def.scope].set(def.defaultChord, def.id);
  }

  const out: Record<string, Chord | null> = {};
  // Apply clears first so an atomic contention-resolution pair
  // ({ other: null, action: chord }) can take over the other action's default.
  for (const def of ACTIONS) {
    if (!Object.prototype.hasOwnProperty.call(source, def.id)) continue;
    if (source[def.id] !== null) continue;
    used[def.scope].delete(def.defaultChord);
    out[def.id] = null;
  }
  for (const def of ACTIONS) {
    if (!Object.prototype.hasOwnProperty.call(source, def.id)) continue;
    const value = source[def.id];
    if (value === null || typeof value !== "string") continue;
    const parsed = parseChord(value);
    if (!parsed) continue;
    if (parsed === def.defaultChord) continue;
    if (def.extraChords?.includes(parsed)) continue;
    if (classifyStatic(def.id, parsed) !== null) continue;
    if (used[def.scope].has(parsed)) continue;
    used[def.scope].delete(def.defaultChord);
    used[def.scope].set(parsed, def.id);
    out[def.id] = parsed;
  }
  return out;
}

export function parseOverridesJson(
  raw: string | null | undefined,
): Record<string, Chord | null> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeOverrides(parsed);
  } catch {
    return {};
  }
}

function hashVersion(text: string): number {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash || 1;
}

export function buildResolvedKeymap(
  overrides: Overrides,
  version?: number,
): ResolvedKeymap {
  const clean = sanitizeOverrides({ v: 1, overrides });
  const serialized = serializeOverrides(clean);
  const resolvedVersion = version ?? hashVersion(serialized);

  const effective: Record<string, Chord | null> = {};
  const extras: Record<string, Chord[]> = {};
  for (const def of ACTIONS) {
    const override = Object.prototype.hasOwnProperty.call(clean, def.id)
      ? clean[def.id]
      : undefined;
    if (override === null) {
      effective[def.id] = null;
      extras[def.id] = [];
    } else {
      effective[def.id] = override ?? def.defaultChord;
      extras[def.id] = def.extraChords ? [...def.extraChords] : [];
    }
  }

  const globalIndex = new Map<Chord, string>();
  const markdownIndex = new Map<Chord, string>();
  for (const def of ACTIONS) {
    const index = def.scope === "global" ? globalIndex : markdownIndex;
    const main = effective[def.id];
    if (main !== null) index.set(main, def.id);
    for (const extra of extras[def.id]) index.set(extra, def.id);
  }

  const allDefaultChords = new Set<Chord>();
  const occupied = new Set<Chord>();
  for (const def of ACTIONS) {
    allDefaultChords.add(def.defaultChord);
    for (const extra of def.extraChords ?? []) allDefaultChords.add(extra);
    const main = effective[def.id];
    if (main !== null) occupied.add(main);
    for (const extra of extras[def.id]) occupied.add(extra);
  }
  for (const fixedKey of LOCKED_FIXED_KEYS) allDefaultChords.delete(fixedKey);
  const ghostBlocked = new Set<Chord>();
  for (const chord of allDefaultChords) {
    if (!occupied.has(chord)) ghostBlocked.add(chord);
  }

  return Object.freeze({
    version: resolvedVersion,
    overrides: Object.freeze({ ...clean }) as Record<string, Chord | null>,
    effective: Object.freeze(effective),
    extras: Object.freeze(extras),
    globalIndex,
    markdownIndex,
    ghostBlocked,
  });
}

export const DEFAULT_KEYMAP: ResolvedKeymap = buildResolvedKeymap({}, 0);

export function countCustomizations(keymap: ResolvedKeymap): number {
  return Object.keys(keymap.overrides).length;
}

export function lookupAction(
  keymap: ResolvedKeymap,
  event: KeyboardEventLike,
  scope: EditableScope,
  opts?: { stage?: "bubble" | "capture"; platform?: Platform },
): { actionId: string; allowRepeat: boolean } | { ghost: true } | null {
  const chord = chordFromEvent(event, opts?.platform);
  if (!chord) return null;
  const index = scope === "global" ? keymap.globalIndex : keymap.markdownIndex;
  const actionId = index.get(chord);
  if (actionId) {
    if (scope === "global" && opts?.stage) {
      const def = getAction(actionId);
      const stage = def?.stage ?? "bubble";
      if (stage !== opts.stage) return null;
    }
    return { actionId, allowRepeat: getAction(actionId)?.allowRepeat ?? false };
  }
  if (keymap.ghostBlocked.has(chord)) return { ghost: true };
  return null;
}

function keyTokenFromCode(code: string): { token: Chord } | { invalid: true } | null {
  let match = /^Key([A-Z])$/.exec(code);
  if (match) return { token: match[1] };
  match = /^Digit([0-9])$/.exec(code);
  if (match) return { token: match[1] };
  match = /^Numpad([0-9])$/.exec(code);
  if (match) return { token: match[1] };
  if (code in EVENT_CODE_KEYS) return { token: EVENT_CODE_KEYS[code] };
  const named = NAMED_KEYS[code.toLowerCase()];
  if (named) return { token: named };
  const fn = /^F([0-9]+)$/.exec(code);
  if (fn) {
    const n = Number(fn[1]);
    if (n >= 1 && n <= 12) return { token: `F${n}` };
    return { invalid: true };
  }
  return null;
}

function keyTokenFromKey(key: string): Chord | null {
  if (key === " ") return "Space";
  const named = NAMED_KEYS[key.toLowerCase()];
  if (named) return named;
  return parseKeyToken(key);
}

/**
 * Normalize a keyboard event to a canonical chord. Prefers `event.code`
 * (layout-independent, CapsLock-independent) and falls back to `event.key` for
 * synthetic events without a code.
 */
export function chordFromEvent(
  event: KeyboardEventLike,
  platform: Platform = defaultPlatform(),
): Chord | null {
  if (event.isComposing === true || event.keyCode === 229) return null;
  const key = event.key;
  if (
    key === "" ||
    key === "Process" ||
    key === "Dead" ||
    key === "Unidentified"
  ) {
    return null;
  }
  if (key !== undefined && STANDALONE_MODIFIER_KEYS.has(key)) return null;
  if (event.getModifierState?.("AltGraph") === true) return null;
  if (platform !== "macos" && event.metaKey === true) return null;

  let token: Chord | null = null;
  const code = event.code;
  if (typeof code === "string" && code !== "") {
    const fromCode = keyTokenFromCode(code);
    if (fromCode && "invalid" in fromCode) return null;
    if (fromCode) token = fromCode.token;
  }
  if (!token) {
    if (typeof key !== "string" || key === "") return null;
    token = keyTokenFromKey(key);
    if (!token) return null;
  }

  const mod = platform === "macos"
    ? event.metaKey === true && event.ctrlKey !== true
    : event.ctrlKey === true && event.metaKey !== true;
  const mods: string[] = [];
  if (mod) mods.push("Mod");
  if (event.altKey === true) mods.push("Alt");
  if (event.shiftKey === true) mods.push("Shift");
  return [...mods, token].join("+");
}

export function matchesChord(
  chord: Chord,
  event: KeyboardEventLike,
  platform?: Platform,
): boolean {
  const parsed = parseChord(chord);
  if (!parsed) return false;
  return chordFromEvent(event, platform) === parsed;
}

export function serializeOverrides(
  overrides: Record<string, Chord | null>,
): string {
  const keys = Object.keys(overrides).sort();
  const next: Record<string, Chord | null> = {};
  for (const id of keys) {
    const def = getAction(id);
    if (!def) continue;
    const value = overrides[id];
    if (value === null) {
      next[id] = null;
      continue;
    }
    if (typeof value !== "string") continue;
    const parsed = parseChord(value);
    if (!parsed) continue;
    if (parsed === def.defaultChord) continue;
    if (def.extraChords?.includes(parsed)) continue;
    next[id] = parsed;
  }
  return JSON.stringify({ v: 1, overrides: next });
}
