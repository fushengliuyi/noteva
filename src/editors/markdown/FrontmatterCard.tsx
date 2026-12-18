import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileSpreadsheet,
  ListTree,
  Plus,
  X,
} from "lucide-react";
import {
  addFrontmatterField,
  addFrontmatterTag,
  normalizeTags,
  parseFrontmatterFields,
  removeFrontmatterField,
  removeFrontmatterTag,
  updateFrontmatterField,
  type FrontmatterField,
  type FrontmatterFieldType,
  type FrontmatterValue,
} from "../../core/frontmatterProps";

interface FrontmatterCardProps {
  frontmatter: string | null;
  expanded: boolean;
  readOnly: boolean;
  onToggle: () => void;
  /** Structured property edit (undoable through the card's undo toast). */
  onChange: (next: string | null) => void;
  /** Raw YAML textarea edits; applied directly without history noise. */
  onRawChange: (next: string) => void;
  /** Clicking a tag pill filters the quick-open panel by that tag. */
  onOpenTag?: (tag: string) => void;
}

type EditableType = Exclude<FrontmatterFieldType, "complex">;

const TYPE_OPTIONS: Array<{ id: EditableType; label: string }> = [
  { id: "text", label: "文本" },
  { id: "tags", label: "标签列表" },
  { id: "number", label: "数字" },
  { id: "checkbox", label: "复选框" },
  { id: "date", label: "日期" },
];

function defaultFieldValue(type: EditableType): FrontmatterValue {
  switch (type) {
    case "tags":
      return [];
    case "number":
      return 0;
    case "checkbox":
      return false;
    case "date":
      return new Date().toISOString().slice(0, 10);
    default:
      return "";
  }
}

function tagTone(tag: string): number {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

interface TagEditorProps {
  field: FrontmatterField;
  frontmatter: string;
  readOnly: boolean;
  onOpenTag?: (tag: string) => void;
  onCommit: (next: string) => void;
}

function TagEditor({
  field,
  frontmatter,
  readOnly,
  onOpenTag,
  onCommit,
}: TagEditorProps) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const tags = normalizeTags((field.value as string[] | null) ?? []);

  const commitDraft = () => {
    const parts = draft
      .split(/[,，]/)
      .map((part) => part.trim().replace(/^#+/, ""))
      .filter(Boolean);
    setDraft("");
    if (parts.length === 0) return;
    let next = frontmatter;
    for (const tag of parts) {
      next = addFrontmatterTag(next, field.key, tag);
    }
    if (next !== frontmatter) onCommit(next);
  };

  return (
    <div className="fm-tags">
      {tags.map((tag) => (
        <span
          key={tag}
          className={`fm-tag fm-tag-tone-${tagTone(tag)}`}
        >
          <button
            type="button"
            className="fm-tag-label"
            title={onOpenTag ? `查看标签 #${tag}` : `#${tag}`}
            onClick={() => onOpenTag?.(tag)}
            disabled={!onOpenTag}
          >
            #{tag}
          </button>
          {!readOnly && (
            <button
              type="button"
              className="fm-tag-remove"
              aria-label={`移除标签 ${tag}`}
              onClick={() => {
                const next = removeFrontmatterTag(frontmatter, field.key, tag);
                if (next !== frontmatter) onCommit(next);
              }}
            >
              <X size={11} />
            </button>
          )}
        </span>
      ))}
      {!readOnly && (
        <input
          ref={inputRef}
          type="text"
          className="fm-tag-input"
          value={draft}
          placeholder={tags.length === 0 ? "添加标签，回车或逗号确认" : "添加标签…"}
          onChange={(e) => {
            const value = e.target.value;
            if (/[,，]$/.test(value)) {
              setDraft(value);
              // Commit via the next tick so the trailing separator is included.
              const parts = value
                .split(/[,，]/)
                .map((part) => part.trim().replace(/^#+/, ""))
                .filter(Boolean);
              setDraft("");
              if (parts.length > 0) {
                let next = frontmatter;
                for (const tag of parts) {
                  next = addFrontmatterTag(next, field.key, tag);
                }
                if (next !== frontmatter) onCommit(next);
              }
              return;
            }
            setDraft(value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitDraft();
            } else if (e.key === "Backspace" && draft === "" && tags.length > 0) {
              const next = removeFrontmatterTag(
                frontmatter,
                field.key,
                tags[tags.length - 1],
              );
              if (next !== frontmatter) onCommit(next);
            }
          }}
          onBlur={commitDraft}
        />
      )}
    </div>
  );
}

export function FrontmatterCard({
  frontmatter,
  expanded,
  readOnly,
  onToggle,
  onChange,
  onRawChange,
  onOpenTag,
}: FrontmatterCardProps) {
  const [rawMode, setRawMode] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newType, setNewType] = useState<EditableType>("text");
  const [addError, setAddError] = useState("");

  useEffect(() => {
    if (frontmatter === null) {
      setRawMode(false);
      setAdding(false);
      setNewKey("");
      setAddError("");
    }
  }, [frontmatter]);

  if (frontmatter === null) return null;
  const fields = parseFrontmatterFields(frontmatter);

  const commitField = (field: FrontmatterField, value: FrontmatterValue) => {
    const next = updateFrontmatterField(frontmatter, field.key, value);
    if (next !== frontmatter) onChange(next);
  };

  const commitRemove = (key: string) => {
    const next = removeFrontmatterField(frontmatter, key);
    onChange(next === "" ? null : next);
  };

  const commitAdd = () => {
    const key = newKey.trim();
    if (!key) {
      setAddError("请输入属性名");
      return;
    }
    if (/[:#\n]/.test(key)) {
      setAddError("属性名不能包含冒号或 #");
      return;
    }
    if (fields.some((field) => field.key === key)) {
      setAddError("已存在同名属性");
      return;
    }
    const next = addFrontmatterField(
      frontmatter,
      key,
      newType,
      defaultFieldValue(newType),
    );
    setAdding(false);
    setNewKey("");
    setNewType("text");
    setAddError("");
    if (next !== frontmatter) onChange(next);
  };

  const renderControl = (field: FrontmatterField) => {
    if (field.type === "complex") {
      return (
        <pre className="fm-complex" title="复杂 YAML 请在源码模式中编辑">
          {field.rawLines.slice(1).map((line) => line.replace(/^\s{0,2}/, "")).join("\n") ||
            String(field.value ?? "")}
        </pre>
      );
    }
    switch (field.type) {
      case "tags":
        return (
          <TagEditor
            field={field}
            frontmatter={frontmatter}
            readOnly={readOnly}
            onOpenTag={onOpenTag}
            onCommit={(next) => onChange(next === "" ? null : next)}
          />
        );
      case "number":
        return (
          <input
            type="number"
            className="fm-input fm-input-number"
            value={String(field.value ?? "")}
            disabled={readOnly}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === "") return;
              const parsed = Number(raw);
              if (Number.isFinite(parsed)) commitField(field, parsed);
            }}
          />
        );
      case "checkbox":
        return (
          <label className="fm-checkbox">
            <input
              type="checkbox"
              checked={field.value === true}
              disabled={readOnly}
              onChange={(e) => commitField(field, e.target.checked)}
            />
            <span className="fm-checkbox-box" aria-hidden="true">
              {field.value === true && <Check size={11} strokeWidth={3} />}
            </span>
            <span className="fm-checkbox-text">
              {field.value === true ? "是" : "否"}
            </span>
          </label>
        );
      case "date":
        return (
          <input
            type="date"
            className="fm-input fm-input-date"
            value={String(field.value ?? "")}
            disabled={readOnly}
            onChange={(e) => {
              const raw = e.target.value;
              commitField(field, raw);
            }}
          />
        );
      default:
        return (
          <input
            type="text"
            className="fm-input"
            value={String(field.value ?? "")}
            disabled={readOnly}
            onChange={(e) => commitField(field, e.target.value)}
          />
        );
    }
  };

  return (
    <div className="frontmatter-card">
      <div className="frontmatter-head">
        <button
          type="button"
          className="frontmatter-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <FileSpreadsheet size={13} />
          <span>文档属性</span>
          {fields.length > 0 && (
            <span className="frontmatter-count">{fields.length}</span>
          )}
        </button>
        {expanded && (
          <div className="frontmatter-actions">
            <button
              type="button"
              className={`frontmatter-mode-btn ${rawMode ? "active" : ""}`}
              onClick={() => setRawMode((v) => !v)}
              title={rawMode ? "切换到可视化属性编辑" : "切换到 YAML 源码编辑"}
            >
              {rawMode ? <ListTree size={12} /> : <Code2 size={12} />}
              <span>{rawMode ? "可视化" : "YAML 源码"}</span>
            </button>
          </div>
        )}
      </div>
      {expanded && rawMode && (
        <textarea
          className="frontmatter-editor"
          value={frontmatter}
          readOnly={readOnly}
          rows={Math.max(3, frontmatter.split("\n").length)}
          onChange={(e) => onRawChange(e.target.value)}
        />
      )}
      {expanded && !rawMode && (
        <div className="frontmatter-props">
          {fields.length === 0 && (
            <div className="fm-empty">暂无属性，点击下方按钮添加。</div>
          )}
          {fields.map((field) => (
            <div
              key={field.key}
              className={`fm-row ${field.type === "complex" ? "is-complex" : ""}`}
            >
              <span className="fm-key" title={field.key}>
                {field.key}
              </span>
              <div className="fm-control">{renderControl(field)}</div>
              {!readOnly && (
                <button
                  type="button"
                  className="fm-remove"
                  title={`删除属性 ${field.key}`}
                  aria-label={`删除属性 ${field.key}`}
                  onClick={() => commitRemove(field.key)}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          ))}
          {!readOnly &&
            (adding ? (
              <div className="fm-add-row">
                <input
                  type="text"
                  className="fm-input fm-add-key"
                  autoFocus
                  placeholder="属性名"
                  value={newKey}
                  onChange={(e) => {
                    setNewKey(e.target.value);
                    setAddError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitAdd();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setAdding(false);
                      setNewKey("");
                      setAddError("");
                    }
                  }}
                />
                <select
                  className="fm-select"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as EditableType)}
                >
                  {TYPE_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="fm-add-confirm"
                  onClick={commitAdd}
                >
                  添加
                </button>
                <button
                  type="button"
                  className="fm-add-cancel"
                  onClick={() => {
                    setAdding(false);
                    setNewKey("");
                    setAddError("");
                  }}
                >
                  取消
                </button>
                {addError && <div className="fm-add-error">{addError}</div>}
              </div>
            ) : (
              <button
                type="button"
                className="fm-add-btn"
                onClick={() => setAdding(true)}
              >
                <Plus size={13} />
                <span>添加属性</span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
