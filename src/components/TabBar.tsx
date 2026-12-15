import { useMemo } from "react";
import { FileCode2, FileText, X } from "lucide-react";
import type { DocumentSession } from "../types/document";

interface TabBarProps {
  tabs: DocumentSession[];
  activeKey: string | null;
  onSelectTab: (key: string) => void;
  onCloseTab: (key: string) => void;
}

function TabIcon({ session }: { session: DocumentSession }) {
  if (session.editorKind === "md") {
    return <FileText size={13} className="icon-md" />;
  }
  if (session.editorKind === "code") {
    return <FileCode2 size={13} className="icon-code" />;
  }
  return <FileText size={13} className="icon-txt" />;
}

function parentFolderName(path: string | null): string {
  if (!path) return "";
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

export function TabBar({
  tabs,
  activeKey,
  onSelectTab,
  onCloseTab,
}: TabBarProps) {
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tabs) {
      counts.set(t.fileName, (counts.get(t.fileName) ?? 0) + 1);
    }
    return new Set(
      Array.from(counts.entries())
        .filter(([, n]) => n > 1)
        .map(([name]) => name),
    );
  }, [tabs]);

  if (tabs.length === 0) return <div className="tab-bar-placeholder" />;

  // Quiet top bar: a single open buffer needs no tab strip. Show just the
  // document title and dirty dot; the full list returns with the second tab.
  if (tabs.length === 1) {
    const only = tabs[0];
    return (
      <div
        className="tab-bar-single"
        title={only.path ?? `${only.fileName}（未保存）`}
      >
        <TabIcon session={only} />
        <span className="tab-title">{only.fileName}</span>
        {only.isDirty && <span className="dirty-dot" title="未保存更改" />}
      </div>
    );
  }

  return (
    <div className="tab-bar" role="tablist">
      {tabs.map((tab) => {
        const isActive = tab.key === activeKey;
        const showDisambiguator =
          duplicateNames.has(tab.fileName) && tab.path !== null;

        return (
          <div
            key={tab.key}
            role="tab"
            aria-selected={isActive}
            className={`tab-item ${isActive ? "active" : ""}`}
            onClick={() => onSelectTab(tab.key)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onCloseTab(tab.key);
              }
            }}
            title={tab.path ?? `${tab.fileName}（未保存）`}
          >
            <TabIcon session={tab} />
            <span className="tab-title">{tab.fileName}</span>
            {showDisambiguator && (
              <span className="tab-root-tag">
                {parentFolderName(tab.path)}
              </span>
            )}
            {tab.isDirty && <span className="dirty-dot" title="未保存更改" />}
            <button
              type="button"
              className="tab-close-btn"
              onClick={(e) => {
                e.stopPropagation();
                onCloseTab(tab.key);
              }}
              aria-label={`关闭 ${tab.fileName}`}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}