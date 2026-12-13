import { Keyboard, X } from "lucide-react";

interface ShortcutsModalProps {
  onClose: () => void;
}

const SHORTCUTS = [
  { keys: "Ctrl / Cmd + N", desc: "新建未命名文档，保存时再选择位置" },
  { keys: "Ctrl / Cmd + O", desc: "打开任意格式的文本文件" },
  { keys: "Ctrl / Cmd + Shift + O", desc: "打开文件夹（侧边栏显示全部文件）" },
  { keys: "Ctrl / Cmd + P", desc: "在已打开的文件夹内快速跳转文件" },
  { keys: "Ctrl / Cmd + Shift + F", desc: "在已打开的文件夹内全文检索" },
  { keys: "Ctrl / Cmd + F", desc: "在当前文档中查找（回车跳到下一个）" },
  { keys: "Ctrl / Cmd + H", desc: "在当前文档中查找并替换" },
  { keys: "Ctrl / Cmd + S", desc: "立即保存到磁盘（首次保存会询问位置）" },
  { keys: "Ctrl / Cmd + Shift + S", desc: "另存为新的本地文件" },
  { keys: "Ctrl / Cmd + W", desc: "关闭当前标签页（未命名的改动会先确认）" },
  { keys: "Ctrl / Cmd + Tab", desc: "切换到下一个标签页（加 Shift 切回上一个）" },
  { keys: "Ctrl / Cmd + Shift + T", desc: "重新打开刚刚关闭的标签页" },
  { keys: "Alt + 1 … 9", desc: "直接跳转到第 n 个标签页" },
  { keys: "Ctrl / Cmd + Shift + V", desc: "以纯文本粘贴（不解析 Markdown）" },
  { keys: "Ctrl / Cmd + /", desc: "切换 Markdown 源码检查视图" },
  { keys: "Ctrl / Cmd + \\", desc: "切换专注模式（隐藏左右边栏）" },
  { keys: "Enter", desc: "新建段落；位于末尾的代码块或表格时会自动跳出" },
  { keys: "Shift + Enter", desc: "段落内软换行（不拆分段落）" },
  { keys: "Ctrl / Cmd + Enter", desc: "从代码块或表格中跳出，在其下方新建段落" },
  { keys: "/", desc: "Markdown 行内唤出飞书式块插入菜单" },
  { keys: "Esc", desc: "关闭浮层菜单或退出弹窗" },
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
          {SHORTCUTS.map((s) => (
            <div key={s.keys} className="shortcut-row">
              <span>{s.desc}</span>
              <kbd>{s.keys}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
