import { AlignCenter, AlignLeft, AlignRight, Columns, Rows, Trash2 } from "lucide-react";
import type { EditorInstance } from "./helpers";

interface TableContextBarProps {
  editor: EditorInstance;
  visible: boolean;
  readOnly: boolean;
  onSetColumnAlign: (align: "left" | "center" | "right") => void;
}

export function TableContextBar({
  editor,
  visible,
  readOnly,
  onSetColumnAlign,
}: TableContextBarProps) {
  if (!visible || readOnly) return null;

  return (
    <div className="table-context-bar">
      <div className="table-align-group" role="group" aria-label="列对齐">
        <button
          type="button"
          className={
            editor.isActive("tableCell", { textAlign: null }) ||
            editor.isActive("tableHeader", { textAlign: null })
              ? "active"
              : ""
          }
          onClick={() => onSetColumnAlign("left")}
          title="本列左对齐"
        >
          <AlignLeft size={13} />
        </button>
        <button
          type="button"
          className={
            editor.isActive("tableCell", { textAlign: "center" }) ||
            editor.isActive("tableHeader", { textAlign: "center" })
              ? "active"
              : ""
          }
          onClick={() => onSetColumnAlign("center")}
          title="本列居中"
        >
          <AlignCenter size={13} />
        </button>
        <button
          type="button"
          className={
            editor.isActive("tableCell", { textAlign: "right" }) ||
            editor.isActive("tableHeader", { textAlign: "right" })
              ? "active"
              : ""
          }
          onClick={() => onSetColumnAlign("right")}
          title="本列右对齐"
        >
          <AlignRight size={13} />
        </button>
      </div>
      <span className="table-bar-divider" />
      <button
        type="button"
        onClick={() => editor.chain().focus().addRowAfter().run()}
      >
        <Rows size={13} /> 下方插行
      </button>
      <button
        type="button"
        onClick={() => editor.chain().focus().deleteRow().run()}
      >
        删行
      </button>
      <button
        type="button"
        onClick={() => editor.chain().focus().addColumnAfter().run()}
      >
        <Columns size={13} /> 右侧插列
      </button>
      <button
        type="button"
        onClick={() => editor.chain().focus().deleteColumn().run()}
      >
        删列
      </button>
      <span className="table-bar-divider" />
      <button
        type="button"
        className={editor.isActive("tableHeader") ? "active" : ""}
        onClick={() => editor.chain().focus().toggleHeaderRow().run()}
        title="切换首行表头（表头行加粗并带底色）"
      >
        表头
      </button>
      <button
        type="button"
        className="danger"
        onClick={() => editor.chain().focus().deleteTable().run()}
      >
        <Trash2 size={13} /> 删表
      </button>
    </div>
  );
}
