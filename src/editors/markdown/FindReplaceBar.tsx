import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { FindReplaceApi } from "./useFindReplace";

interface FindReplaceBarProps {
  find: FindReplaceApi;
  readOnly: boolean;
}

export function FindReplaceBar({ find, readOnly }: FindReplaceBarProps) {
  const {
    findOpen,
    findReplaceOpen,
    setFindReplaceOpen,
    findQuery,
    setFindQuery,
    findCaseSensitive,
    setFindCaseSensitive,
    findRegex,
    setFindRegex,
    findRegexError,
    replaceText,
    setReplaceText,
    findIndex,
    findTotal,
    findInputRef,
    replaceInputRef,
    runFind,
    stepFind,
    replaceCurrentMatch,
    replaceAllMatches,
    closeFind,
  } = find;

  if (!findOpen) return null;

  return (
    <div
      className="editor-find-bar"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeFind();
        }
      }}
    >
      <div className="editor-find-row">
        <Search size={14} className="editor-find-icon" />
        <input
          ref={findInputRef}
          className="editor-find-input"
          type="text"
          value={findQuery}
          placeholder="在当前文档中查找…"
          spellCheck={false}
          onChange={(e) => {
            setFindQuery(e.target.value);
            runFind(e.target.value, findCaseSensitive, findRegex, 0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            const mod = e.ctrlKey || e.metaKey;
            const key = e.key.toLowerCase();
            if (mod && key === "f" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              e.currentTarget.select();
              return;
            }
            if (mod && key === "h" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              setFindReplaceOpen(true);
              replaceInputRef.current?.focus();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              stepFind(e.shiftKey ? -1 : 1);
            }
          }}
        />
        <span className="editor-find-count">
          {findQuery
            ? findRegexError
              ? "正则无效"
              : findTotal > 0
                ? `${findIndex + 1}/${findTotal}`
                : "无结果"
            : ""}
        </span>
        <button
          type="button"
          className={`editor-find-case ${findCaseSensitive ? "active" : ""}`}
          onClick={() => {
            const next = !findCaseSensitive;
            setFindCaseSensitive(next);
            runFind(findQuery, next, findRegex, findIndex);
          }}
          title="区分大小写"
        >
          Aa
        </button>
        <button
          type="button"
          className={`editor-find-case ${findRegex ? "active" : ""}`}
          onClick={() => {
            const next = !findRegex;
            setFindRegex(next);
            runFind(findQuery, findCaseSensitive, next, findIndex);
          }}
          title="使用正则表达式（替换支持 $1、$&）"
        >
          .*
        </button>
        <button
          type="button"
          className="editor-find-btn"
          onClick={() => stepFind(-1)}
          disabled={findTotal === 0}
          title="上一个匹配（Shift+Enter）"
        >
          <ChevronUp size={14} />
        </button>
        <button
          type="button"
          className="editor-find-btn"
          onClick={() => stepFind(1)}
          disabled={findTotal === 0}
          title="下一个匹配（Enter）"
        >
          <ChevronDown size={14} />
        </button>
        <button
          type="button"
          className="editor-find-btn"
          onClick={closeFind}
          title="关闭（Esc）"
        >
          <X size={14} />
        </button>
      </div>
      {findRegexError && (
        <div className="editor-find-hint">
          正则表达式无效：检查括号是否成对、特殊字符是否转义。
        </div>
      )}
      {findReplaceOpen && (
        <div className="editor-find-row replace">
          <input
            ref={replaceInputRef}
            className="editor-find-input"
            type="text"
            value={replaceText}
            placeholder={
              findRegex ? "替换为…（支持 $1、$&）" : "替换为…"
            }
            spellCheck={false}
            onChange={(e) => setReplaceText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) replaceAllMatches();
                else replaceCurrentMatch();
              }
            }}
          />
          <button
            type="button"
            className="editor-find-action"
            onClick={replaceCurrentMatch}
            disabled={readOnly || findTotal === 0}
            title="替换当前匹配（Enter）"
          >
            替换
          </button>
          <button
            type="button"
            className="editor-find-action"
            onClick={replaceAllMatches}
            disabled={readOnly || findTotal === 0}
            title="替换全部匹配（Shift+Enter）"
          >
            全部替换
          </button>
        </div>
      )}
    </div>
  );
}
