import { useCallback, useEffect } from "react";
import type { MutableRefObject } from "react";
import { ipc } from "../ipc/bridge";
import type { DocumentSession, SearchScope, SessionSnapshot } from "../types/document";
import type { FolderRoot } from "../types/workspace";
import {
  isSplitOpen,
  scrollPositionKey,
  type PaneId,
  type PaneLayout,
} from "../core/paneLayout";
import {
  SESSION_SAVE_DEBOUNCE_MS,
  untitledSeqOf,
} from "../app/appSupport";
import { buildSessionSnapshot as buildSnapshotFromState } from "../core/sessionSnapshot";

interface HotExitDeps {
  tabs: DocumentSession[];
  paneLayout: PaneLayout;
  roots: FolderRoot[];
  searchScope: SearchScope;
  sidebarOpen: boolean;
  sessionReadyRef: MutableRefObject<boolean>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  paneLayoutRef: MutableRefObject<PaneLayout>;
  activeKeyRef: MutableRefObject<string | null>;
  rootsRef: MutableRefObject<FolderRoot[]>;
  searchScopeRef: MutableRefObject<SearchScope>;
  sidebarOpenRef: MutableRefObject<boolean>;
  scrollPositionsRef: MutableRefObject<Map<string, number>>;
  scrollPersistTimerRef: MutableRefObject<number | null>;
}

export function useHotExit({
  tabs,
  paneLayout,
  roots,
  searchScope,
  sidebarOpen,
  sessionReadyRef,
  tabsRef,
  paneLayoutRef,
  activeKeyRef,
  rootsRef,
  searchScopeRef,
  sidebarOpenRef,
  scrollPositionsRef,
  scrollPersistTimerRef,
}: HotExitDeps) {
  const buildSessionSnapshot = useCallback((): SessionSnapshot => {
    const layout = paneLayoutRef.current;
    const tabId = (key: string): string => {
      const tab = tabsRef.current.find((item) => item.key === key);
      return tab ? (tab.path ?? tab.key) : key;
    };
    const scrollTopFor = (key: string): number => {
      const scroll = scrollPositionsRef.current;
      const activePane = layout.activePane;
      const order: PaneId[] =
        activePane === "right" && layout.right.keys.includes(key)
          ? ["right", "left"]
          : ["left", "right"];
      for (const pane of order) {
        const value = scroll.get(scrollPositionKey(pane, key));
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          return value;
        }
      }
      return 0;
    };
    return buildSnapshotFromState({
      roots: rootsRef.current,
      searchScope: searchScopeRef.current,
      activeTab: activeKeyRef.current,
      sidebarOpen: sidebarOpenRef.current,
      tabs: tabsRef.current.map((tab) => {
        const isOverview = tab.kind === "overview";
        return {
          path: tab.path,
          fileName: tab.fileName,
          content: isOverview
            ? ""
            : tab.path
              ? tab.isDirty
                ? tab.content
                : ""
              : tab.content,
          encoding: tab.encoding,
          eol: tab.eol,
          dirty: isOverview ? false : tab.isDirty,
          baseDiskSha256: isOverview ? "" : tab.diskSha256,
          untitledSeq:
            tab.path || isOverview ? null : untitledSeqOf(tab.key),
          pinned: tab.pinned,
          scrollTop: isOverview ? 0 : scrollTopFor(tab.key),
          modifiedMs: isOverview ? null : (tab.modifiedMs ?? null),
          createdMs: isOverview ? null : (tab.createdMs ?? null),
          ...(isOverview
            ? {
                kind: "overview" as const,
                overviewRootPath: tab.overview?.rootPath ?? "",
                overviewRelDir: tab.overview?.relDir ?? "",
              }
            : {}),
        };
      }),
      split: isSplitOpen(layout)
        ? {
            ratio: layout.ratio,
            activePane: layout.activePane,
            leftOrder: layout.left.keys.map(tabId),
            rightOrder: layout.right.keys.map(tabId),
            leftActive: layout.left.active ? tabId(layout.left.active) : null,
            rightActive: layout.right.active ? tabId(layout.right.active) : null,
          }
        : null,
    });
  }, []);

  const persistSessionNow = useCallback(async () => {
    try {
      await ipc.saveSession(buildSessionSnapshot());
    } catch {
      // Session persistence is a convenience; never surface failures.
    }
  }, [buildSessionSnapshot]);

  const scheduleScrollPersist = useCallback(() => {
    if (!sessionReadyRef.current) return;
    if (scrollPersistTimerRef.current !== null) {
      window.clearTimeout(scrollPersistTimerRef.current);
    }
    scrollPersistTimerRef.current = window.setTimeout(() => {
      scrollPersistTimerRef.current = null;
      void persistSessionNow();
    }, SESSION_SAVE_DEBOUNCE_MS);
  }, [persistSessionNow]);

  const handleScrollTopChange = useCallback(
    (paneId: PaneId, key: string, scrollTop: number) => {
      scrollPositionsRef.current.set(scrollPositionKey(paneId, key), scrollTop);
      scheduleScrollPersist();
    },
    [scheduleScrollPersist],
  );

  const migrateScrollPositions = useCallback((oldKey: string, newKey: string) => {
    if (oldKey === newKey) return;
    for (const paneId of ["left", "right"] as PaneId[]) {
      const from = scrollPositionKey(paneId, oldKey);
      const value = scrollPositionsRef.current.get(from);
      if (value === undefined) continue;
      scrollPositionsRef.current.delete(from);
      scrollPositionsRef.current.set(scrollPositionKey(paneId, newKey), value);
    }
  }, []);

  // Hot Exit: debounce a session snapshot after any tab/selection change so a
  // crash or a force-close loses at most the last few keystrokes.
  useEffect(() => {
    if (!sessionReadyRef.current) return;
    const timer = window.setTimeout(() => {
      void persistSessionNow();
    }, SESSION_SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [tabs, paneLayout, roots, searchScope, sidebarOpen, persistSessionNow, sessionReadyRef]);

  return {
    persistSessionNow,
    handleScrollTopChange,
    migrateScrollPositions,
  };
}
