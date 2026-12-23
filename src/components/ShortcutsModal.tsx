import { Keyboard, X } from "lucide-react";

interface ShortcutsModalProps {
  onClose: () => void;
}

const SHORTCUTS = [
  { keys: "Ctrl / Cmd + N", desc: "新建未命名文档，保存时再选择位置" },
  { keys: "Ctrl / Cmd + O", desc: "打开任意格式的文本文件" },
  { keys: "Ctrl / Cmd + Shift + O", desc: "打开文件夹（侧边栏显示全部文件）" },
  { keys: "Ctrl / Cmd + P", desc: "快速打开文件（单文件模式也可搜索标签页与最近文件，#标签 按标签筛选）" },
  { keys: "Ctrl / Cmd + Shift + P", desc: "打开命令面板（中文 / 英文 / 拼音搜索全部操作）" },
  { keys: "Ctrl / Cmd + Shift + F", desc: "在已打开的文件夹内全文检索" },
  { keys: "Ctrl / Cmd + F", desc: "在当前文档中查找（回车跳到下一个）" },
  { keys: "Ctrl / Cmd + H", desc: "在当前文档中查找并替换" },
  { keys: "Ctrl / Cmd + 1 … 6", desc: "切换 1~6 级标题（再按一次恢复正文）" },
  { keys: "Ctrl / Cmd + 0", desc: "将当前块恢复为正文段落" },
  { keys: "Ctrl / Cmd + K", desc: "插入或编辑超链接（光标在链接上时回填地址）" },
  { keys: "Ctrl / Cmd + Shift + K", desc: "插入或切换代码块" },
  { keys: "Ctrl / Cmd + Shift + Q", desc: "插入或切换引用块" },
  { keys: "Ctrl / Cmd + Shift + X", desc: "切换删除线" },
  { keys: "Ctrl / Cmd + Shift + H", desc: "切换文本高亮" },
  { keys: "Ctrl / Cmd + Alt + Shift + C", desc: "复制所选文字格式（macOS 为 ⌃⌘⇧C；格式刷取格式）" },
  { keys: "Ctrl / Cmd + Alt + Shift + V", desc: "把已复制的格式套用到当前选区（macOS 为 ⌃⌘⇧V）" },
  { keys: "Alt + ↑ / ↓", desc: "上移 / 下移当前块或列表项（可撤销）" },
  { keys: "Ctrl / Cmd + 点击链接", desc: "在标签页打开文档内的相对 .md 链接" },
  { keys: "Ctrl / Cmd + S", desc: "立即保存到磁盘（首次保存会询问位置）" },
  { keys: "Ctrl / Cmd + Shift + S", desc: "另存为新的本地文件" },
  { keys: "Ctrl / Cmd + W", desc: "关闭当前标签页（未命名的改动会先确认）" },
  { keys: "Ctrl / Cmd + Tab", desc: "切换到下一个标签页（加 Shift 切回上一个）" },
  { keys: "Ctrl / Cmd + Shift + T", desc: "重新打开刚刚关闭的标签页" },
  { keys: "Alt + 1 … 9", desc: "直接跳转到第 n 个标签页" },
  { keys: "Alt + ← / Ctrl + [", desc: "后退当前窗格的浏览记录（macOS 可用 ⌘[）" },
  { keys: "Alt + → / Ctrl + ]", desc: "前进当前窗格的浏览记录（macOS 可用 ⌘]）" },
  { keys: "Ctrl / Cmd + Shift + V", desc: "以纯文本粘贴（不解析 Markdown）" },
  { keys: "Ctrl / Cmd + /", desc: "切换 Markdown 源码检查视图" },
  { keys: "Ctrl / Cmd + \\", desc: "切换沉浸专注（隐藏全部界面，悬停顶部可退出）" },
  { keys: "Ctrl / Cmd + Shift + R", desc: "切换阅读模式（隐藏编辑痕迹，误按编辑键会提示）" },
  { keys: "Esc", desc: "退出沉浸专注（没有打开菜单或弹窗时）" },
  { keys: "F8", desc: "切换段落专注（其余段落变淡，悬停恢复）" },
  { keys: "Ctrl / Cmd + = / -", desc: "放大 / 缩小正文（仅正文排版，界面不变）" },
  { keys: "Ctrl / Cmd + Alt + 0", desc: "重置正文字号为 100%" },
  { keys: "Enter", desc: "新建段落；位于末尾的代码块或表格时会自动跳出" },
  { keys: "Shift + Enter", desc: "段落内软换行（不拆分段落）" },
  { keys: "Ctrl / Cmd + Enter", desc: "从代码块或表格中跳出，在其下方新建段落" },
  { keys: "/", desc: "Markdown 行内唤出飞书式块插入菜单" },
  { keys: "Esc", desc: "关闭浮层菜单或退出弹窗" },
  { keys: "Ctrl / Cmd + D", desc: "源码 / 代码视图：选中下一处相同词（连续按下追加多光标）" },
  { keys: "Alt + 点击", desc: "源码 / 代码视图：增删光标" },
  { keys: "Alt + Shift + 拖动", desc: "源码 / 代码视图：列选区（每行一个光标）" },
  { keys: "Alt + Shift + I", desc: "源码 / 代码视图：将多行选区按行拆为多光标" },
  { keys: "Ctrl / Cmd + Alt + ↑ / ↓", desc: "源码 / 代码视图：在上方 / 下方添加光标" },
  { keys: "Esc", desc: "源码 / 代码视图：把多光标收回为单个主选区" },
];

export function ShortcutsModal({ onClose }: ShortcutsModalProps) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card shortcuts-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <Keyboard size={16} />
            <h3>快捷键速查</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="shortcut-list">
          {SHORTCUTS.map((s, index) => (
            <div key={`${s.keys}-${index}`} className="shortcut-row">
              <span>{s.desc}</span>
              <kbd>{s.keys}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
