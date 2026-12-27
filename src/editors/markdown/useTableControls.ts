import {
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { isKeyRecording } from "../../core/keyRecording";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  TABLE_DRAG_THRESHOLD_PX,
  insertColumnRightTransaction,
  insertRowBelowTransaction,
  isRectangularTable,
  moveColumnTransaction,
  moveRowTransaction,
  moveTableSelectionTransaction,
  resolveColumnDropTarget,
  resolveRowDropTarget,
  tableColCount,
  tableRowCount,
} from "../../core/tableOps";
import type { EditorInstance } from "./helpers";

export interface TableRowHandle {
  /** 0-based document row index (data rows only, always >= 1). */
  index: number;
  left: number;
  top: number;
  tablePos: number;
}

export interface TableColumnHandle {
  /** 0-based column index. */
  index: number;
  left: number;
  top: number;
  tablePos: number;
  label: string;
}

export interface TableInsertPlus {
  kind: "row" | "column";
  /** Row index whose lower edge is targeted, or column index whose right edge is targeted. */
  index: number;
  left: number;
  top: number;
  tablePos: number;
}

export interface TableDragIndicator {
  kind: "row" | "column";
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TableDragState {
  kind: "row" | "column";
  fromIndex: number;
  gapIndex: number;
  toIndex: number | null;
  active: boolean;
  cancelled: boolean;
}

export interface TableControlsApi {
  instanceId: number;
  rowHandle: TableRowHandle | null;
  colHandle: TableColumnHandle | null;
  plus: TableInsertPlus | null;
  drag: TableDragState | null;
  indicator: TableDragIndicator | null;
  dragging: boolean;
  hoverVisible: boolean;
  handleHandlePointerDown: (
    kind: "row" | "column",
    index: number,
    event: React.PointerEvent<HTMLButtonElement>,
  ) => void;
  handleInsertPlus: (kind: "row" | "column", index: number) => void;
  handleTableKeyDown: (view: EditorView, event: KeyboardEvent) => boolean;
}

interface UseTableControlsOptions {
  editor: EditorInstance | null;
  editorRef: MutableRefObject<EditorInstance | null>;
  scrollWrapRef: MutableRefObject<HTMLDivElement | null>;
  visible: boolean;
  docKey: string;
  isReadOnly: boolean;
  readingMode: boolean;
  immersiveFocus: boolean;
  /** Menus, popovers, block selection or another overlay owns the pointer. */
  blocked: boolean;
}

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface TableDomInfo {
  el: HTMLTableElement;
  pos: number;
  node: PMNode;
  rowCount: number;
  colCount: number;
}

interface PointerState {
  x: number;
  y: number;
  target: EventTarget | null;
  buttons: number;
}

interface DragInternal {
  pointerId: number;
  kind: "row" | "column";
  fromIndex: number;
  tableEl: HTMLTableElement;
  tablePos: number;
  rowCount: number;
  colCount: number;
  startX: number;
  startY: number;
  pointerX: number;
  pointerY: number;
  active: boolean;
  cancelled: boolean;
  captureEl: Element | null;
  label: string;
}

interface HandleCandidate {
  kind: "row" | "column";
  state: TableRowHandle | TableColumnHandle;
  info: TableDomInfo;
  distance: number;
}

interface PlusCandidate {
  state: TableInsertPlus;
  info: TableDomInfo;
  distance: number;
}

interface DragPlacement {
  cancelled: boolean;
  gapIndex: number;
  target: number | null;
  indicator: TableDragIndicator | null;
}

const EDGE_SCROLL = 56;
const DRAG_OUTSIDE_TOLERANCE = 24;

const BLOCKING_OVERLAY_SELECTOR =
  ".floating-toolbar, .table-context-bar, .block-handle, .block-menu, .image-width-bar, .html-block-bar, .slash-menu, .wiki-menu, .editor-find-bar, .find-replace-bar, .modal-backdrop, .image-viewer";

let nextInstanceId = 1;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function rectsIntersect(a: RectLike, b: RectLike): boolean {
  return (
    a.right > b.left &&
    a.left < b.right &&
    a.bottom > b.top &&
    a.top < b.bottom
  );
}

function windowRect(): RectLike {
  return {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
    width: window.innerWidth,
    height: window.innerHeight,
  };
}

function sameRowHandle(
  a: TableRowHandle | null,
  b: TableRowHandle | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.index === b.index &&
    a.tablePos === b.tablePos &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5
  );
}

function sameColHandle(
  a: TableColumnHandle | null,
  b: TableColumnHandle | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.index === b.index &&
    a.tablePos === b.tablePos &&
    a.label === b.label &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5
  );
}

function samePlus(a: TableInsertPlus | null, b: TableInsertPlus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.index === b.index &&
    a.tablePos === b.tablePos &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5
  );
}

function sameIndicator(
  a: TableDragIndicator | null,
  b: TableDragIndicator | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

function sameDragState(
  a: TableDragState | null,
  b: TableDragState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.fromIndex === b.fromIndex &&
    a.gapIndex === b.gapIndex &&
    a.toIndex === b.toIndex &&
    a.active === b.active &&
    a.cancelled === b.cancelled
  );
}

/** Resolve the ProseMirror table node and position owning a DOM table element. */
function tableNodeAtDom(
  view: EditorView,
  tableEl: HTMLTableElement,
): { node: PMNode; pos: number } | null {
  try {
    const raw = view.posAtDOM(tableEl, 0);
    if (raw >= 0 && raw <= view.state.doc.content.size) {
      const direct = view.state.doc.nodeAt(raw);
      if (direct && direct.type.name === "table") {
        return { node: direct, pos: raw };
      }
      const $pos = view.state.doc.resolve(raw);
      for (let depth = $pos.depth; depth >= 0; depth--) {
        if ($pos.node(depth).type.name === "table") {
          return { node: $pos.node(depth), pos: $pos.before(depth) };
        }
      }
    }
  } catch {
    // Fall through to the scan below when the DOM mapping is not available.
  }
  let found: { node: PMNode; pos: number } | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === "table") {
      let dom: Node | null = null;
      try {
        dom = view.nodeDOM(pos);
      } catch {
        dom = null;
      }
      if (
        dom === tableEl ||
        (dom instanceof HTMLElement && dom.contains(tableEl))
      ) {
        found = { node, pos };
        return false;
      }
    }
    return !found;
  });
  return found;
}

function getTableInfo(
  view: EditorView,
  tableEl: HTMLTableElement,
): TableDomInfo | null {
  if (tableEl.parentElement?.closest("table")) return null;
  const located = tableNodeAtDom(view, tableEl);
  if (!located) return null;
  const { node, pos } = located;
  if (!isRectangularTable(node)) return null;
  const rowCount = tableRowCount(node);
  const colCount = tableColCount(node);
  const rows = tableEl.rows;
  if (rows.length !== rowCount || rowCount === 0) return null;
  const firstRow = rows[0];
  const lastRow = rows[rowCount - 1];
  if (!firstRow || !lastRow) return null;
  if (firstRow.cells.length !== colCount) return null;
  if (lastRow.cells.length !== colCount) return null;
  return { el: tableEl, pos, node, rowCount, colCount };
}

function tableFromPoint(x: number, y: number): HTMLTableElement | null {
  const element = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!element) return null;
  const table = element.closest("table") as HTMLTableElement | null;
  return table;
}

/**
 * Find a table near a pointer that sits in the gutter beside or just outside
 * a table. Only a few hit tests are performed; never walks the table rows.
 */
function discoverTableNearPoint(
  view: EditorView,
  x: number,
  y: number,
): HTMLTableElement | null {
  const direct = tableFromPoint(x, y);
  if (direct && view.dom.contains(direct)) return direct;
  for (const offset of [6, 12, 18, 24, 30, 36]) {
    const right = tableFromPoint(x + offset, y);
    if (right && view.dom.contains(right)) return right;
  }
  for (const offset of [6, 12, 18, 24, 30]) {
    const down = tableFromPoint(x, y + offset);
    if (down && view.dom.contains(down)) return down;
  }
  for (const offset of [6, 12, 18]) {
    const up = tableFromPoint(x, y - offset);
    if (up && view.dom.contains(up)) return up;
  }
  return null;
}

function rowIndexAtY(tableEl: HTMLTableElement, y: number): number {
  const rows = tableEl.rows;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = rows[mid].getBoundingClientRect();
    if (y < rect.top) hi = mid - 1;
    else if (y > rect.bottom) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** First row whose vertical centre is below y: 0..rowCount. */
function rowGapIndexAtY(tableEl: HTMLTableElement, y: number): number {
  const rows = tableEl.rows;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = rows[mid].getBoundingClientRect();
    const center = rect.top + rect.height / 2;
    if (center <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function columnIndexAtX(tableEl: HTMLTableElement, x: number): number {
  const firstRow = tableEl.rows[0];
  if (!firstRow) return -1;
  const cells = firstRow.cells;
  let lo = 0;
  let hi = cells.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = cells[mid].getBoundingClientRect();
    if (x < rect.left) hi = mid - 1;
    else if (x > rect.right) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** First column whose horizontal centre is below x: 0..colCount. */
function columnGapIndexAtX(tableEl: HTMLTableElement, x: number): number {
  const firstRow = tableEl.rows[0];
  if (!firstRow) return 0;
  const cells = firstRow.cells;
  let lo = 0;
  let hi = cells.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = cells[mid].getBoundingClientRect();
    const center = rect.left + rect.width / 2;
    if (center <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function columnRect(
  tableEl: HTMLTableElement,
  colIndex: number,
): DOMRect | null {
  const firstRow = tableEl.rows[0];
  const cell = firstRow?.cells[colIndex];
  return cell ? cell.getBoundingClientRect() : null;
}

function columnLabel(tableEl: HTMLTableElement, colIndex: number): string {
  const headerCell = tableEl.rows[0]?.cells[colIndex];
  const text = headerCell?.textContent?.trim();
  return text && text.length > 0 ? text : `列 ${colIndex + 1}`;
}

function nearestRowBottom(
  tableEl: HTMLTableElement,
  y: number,
): { index: number; rect: DOMRect } | null {
  const rows = tableEl.rows;
  if (rows.length === 0) return null;
  // Locate the approximate row via row centres (O(log rows)); only a handful
  // of neighbouring rows are then measured for their bottom edge.
  const centerIndex = rowGapIndexAtY(tableEl, y);
  let bestIndex = -1;
  let bestRect: DOMRect | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  const start = Math.max(0, centerIndex - 2);
  const end = Math.min(rows.length - 1, centerIndex + 1);
  for (let index = start; index <= end; index++) {
    const rect = rows[index].getBoundingClientRect();
    const distance = Math.abs(y - rect.bottom);
    if (distance < bestDistance - 0.01 || (Math.abs(distance - bestDistance) <= 0.01 && index < bestIndex)) {
      bestDistance = distance;
      bestIndex = index;
      bestRect = rect;
    }
  }
  if (!bestRect || bestDistance > 10) return null;
  return { index: bestIndex, rect: bestRect };
}

function handlePositions(
  tableEl: HTMLTableElement,
  kind: "row" | "column",
  index: number,
  scrollRect: RectLike,
): { left: number; top: number } | null {
  const tableRect = tableEl.getBoundingClientRect();
  if (kind === "row") {
    const rowRect = tableEl.rows[index]?.getBoundingClientRect();
    if (!rowRect) return null;
    const left = clamp(tableRect.left - 22, scrollRect.left + 2, scrollRect.right - 20);
    const top = clamp(
      rowRect.top + rowRect.height / 2 - 9,
      scrollRect.top + 2,
      scrollRect.bottom - 20,
    );
    return { left, top };
  }
  const cRect = columnRect(tableEl, index);
  if (!cRect) return null;
  const left = clamp(
    cRect.left + cRect.width / 2 - 9,
    scrollRect.left + 2,
    Math.max(scrollRect.left + 2, scrollRect.right - 20),
  );
  const top = clamp(tableRect.top - 22, scrollRect.top + 2, scrollRect.bottom - 20);
  return { left, top };
}

interface HoverResult {
  rowHandle: { state: TableRowHandle; info: TableDomInfo; distance: number } | null;
  colHandle: { state: TableColumnHandle; info: TableDomInfo; distance: number } | null;
  plus: { state: TableInsertPlus; info: TableDomInfo; distance: number } | null;
}

function candidateForTable(
  info: TableDomInfo,
  x: number,
  y: number,
  scrollRect: RectLike,
): HoverResult {
  const result: HoverResult = { rowHandle: null, colHandle: null, plus: null };
  const tableRect = info.el.getBoundingClientRect();
  if (tableRect.width <= 0 || tableRect.height <= 0) return result;
  if (!rectsIntersect(tableRect, scrollRect)) return result;

  // Row handle: left gutter band, data rows only (row 0 / header is fixed).
  if (
    x >= tableRect.left - 32 &&
    x <= tableRect.left + 4 &&
    y >= tableRect.top &&
    y <= tableRect.bottom
  ) {
    const rowIndex = rowIndexAtY(info.el, y);
    if (rowIndex >= 1 && rowIndex < info.rowCount) {
      const rowRect = info.el.rows[rowIndex].getBoundingClientRect();
      if (
        rowRect.height > 0 &&
        rowRect.bottom > scrollRect.top &&
        rowRect.top < scrollRect.bottom
      ) {
        const pos = handlePositions(info.el, "row", rowIndex, scrollRect);
        if (pos) {
          result.rowHandle = {
            state: {
              index: rowIndex,
              left: pos.left,
              top: pos.top,
              tablePos: info.pos,
            },
            info,
            distance: Math.abs(x - tableRect.left),
          };
        }
      }
    }
  }

  // Column handle: top gutter band above the header row (all columns).
  if (
    y >= tableRect.top - 28 &&
    y <= tableRect.top + 4 &&
    x >= tableRect.left &&
    x <= tableRect.right &&
    !result.rowHandle
  ) {
    const colIndex = columnIndexAtX(info.el, x);
    if (colIndex >= 0 && colIndex < info.colCount) {
      const cRect = columnRect(info.el, colIndex);
      if (
        cRect &&
        cRect.width > 0 &&
        cRect.right > scrollRect.left &&
        cRect.left < scrollRect.right
      ) {
        const pos = handlePositions(info.el, "column", colIndex, scrollRect);
        if (pos) {
          result.colHandle = {
            state: {
              index: colIndex,
              left: pos.left,
              top: pos.top,
              tablePos: info.pos,
              label: columnLabel(info.el, colIndex),
            },
            info,
            distance: Math.abs(y - tableRect.top),
          };
        }
      }
    }
  }

  // Edge "+" controls are suppressed whenever a drag handle is offered.
  if (!result.rowHandle && !result.colHandle) {
    if (x >= tableRect.left && x <= tableRect.right) {
      const rowBottom = nearestRowBottom(info.el, y);
      if (rowBottom) {
        const rowRect = rowBottom.rect;
        if (
          rowRect.bottom > scrollRect.top &&
          rowRect.top < scrollRect.bottom
        ) {
          const left =
            clamp(
              x,
              tableRect.left + 12,
              Math.max(tableRect.left + 12, tableRect.right - 12),
            ) - 9;
          const top = clamp(
            rowRect.bottom - 9,
            scrollRect.top + 2,
            scrollRect.bottom - 20,
          );
          result.plus = {
            state: {
              kind: "row",
              index: rowBottom.index,
              left: clamp(left, scrollRect.left + 2, scrollRect.right - 20),
              top,
              tablePos: info.pos,
            },
            info,
            distance: Math.abs(y - rowRect.bottom),
          };
        }
      }
    }
    if (
      y >= tableRect.top &&
      y <= tableRect.bottom
    ) {
      const colIndex = columnIndexAtX(info.el, x);
      if (colIndex >= 0 && colIndex < info.colCount) {
        const cRect = columnRect(info.el, colIndex);
        if (
          cRect &&
          cRect.width > 0 &&
          cRect.right > scrollRect.left &&
          cRect.left < scrollRect.right &&
          x >= cRect.right - 18 &&
          x <= cRect.right - 6
        ) {
          const left = clamp(
            cRect.right - 9,
            scrollRect.left + 2,
            scrollRect.right - 20,
          );
          const top =
            clamp(
              y,
              tableRect.top + 12,
              Math.max(tableRect.top + 12, tableRect.bottom - 12),
            ) - 9;
          const colPlus: {
            state: TableInsertPlus;
            info: TableDomInfo;
            distance: number;
          } = {
            state: {
              kind: "column",
              index: colIndex,
              left,
              top: clamp(top, scrollRect.top + 2, scrollRect.bottom - 20),
              tablePos: info.pos,
            },
            info,
            distance: Math.abs(cRect.right - x),
          };
          if (
            !result.plus ||
            colPlus.distance < result.plus.distance - 0.01
          ) {
            result.plus = colPlus;
          }
        }
      }
    }
  }

  return result;
}

function edgeScrollState(
  wrap: HTMLElement,
  pointerY: number,
): { dir: -1 | 1; t: number } | null {
  const rect = wrap.getBoundingClientRect();
  const clampedY = clamp(pointerY, rect.top, rect.bottom);
  const topDistance = clampedY - rect.top;
  const bottomDistance = rect.bottom - clampedY;
  if (topDistance <= EDGE_SCROLL) {
    return { dir: -1, t: clamp((EDGE_SCROLL - topDistance) / EDGE_SCROLL, 0, 1) };
  }
  if (bottomDistance <= EDGE_SCROLL) {
    return { dir: 1, t: clamp((EDGE_SCROLL - bottomDistance) / EDGE_SCROLL, 0, 1) };
  }
  return null;
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function selectionInsideTableCell(
  view: EditorView,
  pos: number,
): { cellDepth: number; tableDepth: number; tablePos: number } | null {
  let $pos;
  try {
    $pos = view.state.doc.resolve(pos);
  } catch {
    return null;
  }
  let cellDepth = -1;
  let tableDepth = -1;
  for (let depth = $pos.depth; depth >= 0; depth--) {
    const name = $pos.node(depth).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = depth;
    }
    if (name === "table") {
      tableDepth = depth;
      break;
    }
  }
  if (cellDepth < 0 || tableDepth < 0 || cellDepth <= tableDepth) return null;
  return { cellDepth, tableDepth, tablePos: $pos.before(tableDepth) };
}

export function useTableControls({
  editor,
  editorRef,
  scrollWrapRef,
  visible,
  docKey,
  isReadOnly,
  readingMode,
  immersiveFocus,
  blocked,
}: UseTableControlsOptions): TableControlsApi {
  const instanceIdRef = useRef(0);
  if (instanceIdRef.current === 0) instanceIdRef.current = nextInstanceId++;
  const instanceId = instanceIdRef.current;

  const [rowHandle, setRowHandleState] = useState<TableRowHandle | null>(null);
  const [colHandle, setColHandleState] = useState<TableColumnHandle | null>(null);
  const [plus, setPlusState] = useState<TableInsertPlus | null>(null);
  const [drag, setDragState] = useState<TableDragState | null>(null);
  const [indicator, setIndicatorState] = useState<TableDragIndicator | null>(null);

  const optionsRef = useRef({
    visible,
    isReadOnly,
    readingMode,
    immersiveFocus,
    blocked,
  });
  optionsRef.current = { visible, isReadOnly, readingMode, immersiveFocus, blocked };

  const pointerRef = useRef<PointerState | null>(null);
  const hoverTableRef = useRef<TableDomInfo | null>(null);
  const dragRef = useRef<DragInternal | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const autoScrollLastFrameRef = useRef(0);
  const autoScrollReducedLastRef = useRef(0);
  const tablesCacheRef = useRef<{ doc: PMNode; entries: TableDomInfo[] } | null>(null);
  const mountedRef = useRef(true);

  const isEligible = (): boolean => {
    const opts = optionsRef.current;
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed || !instance.isEditable) return false;
    if (
      !opts.visible ||
      opts.isReadOnly ||
      opts.readingMode ||
      opts.immersiveFocus ||
      opts.blocked
    ) {
      return false;
    }
    return true;
  };

  const setRowHandle = (next: TableRowHandle | null) => {
    setRowHandleState((prev) => (sameRowHandle(prev, next) ? prev : next));
  };
  const setColHandle = (next: TableColumnHandle | null) => {
    setColHandleState((prev) => (sameColHandle(prev, next) ? prev : next));
  };
  const setPlus = (next: TableInsertPlus | null) => {
    setPlusState((prev) => (samePlus(prev, next) ? prev : next));
  };
  const setIndicator = (next: TableDragIndicator | null) => {
    setIndicatorState((prev) => (sameIndicator(prev, next) ? prev : next));
  };
  const setDrag = (next: TableDragState | null) => {
    setDragState((prev) => (sameDragState(prev, next) ? prev : next));
  };

  const clearHover = () => {
    hoverTableRef.current = null;
    setRowHandle(null);
    setColHandle(null);
    setPlus(null);
  };

  const setDraggingClass = (active: boolean) => {
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    if (active) wrap.classList.add("is-table-dragging");
    else wrap.classList.remove("is-table-dragging");
  };

  const releaseDragLoop = () => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    autoScrollLastFrameRef.current = 0;
    autoScrollReducedLastRef.current = 0;
  };

  const cancelDrag = (updateState = true) => {
    const drag = dragRef.current;
    if (!drag) return;
    releaseDragLoop();
    if (drag.captureEl) {
      try {
        if (
          typeof (drag.captureEl as Element & {
            hasPointerCapture?: (id: number) => boolean;
          }).hasPointerCapture === "function" &&
          (drag.captureEl as Element & {
            hasPointerCapture: (id: number) => boolean;
          }).hasPointerCapture(drag.pointerId)
        ) {
          (drag.captureEl as Element & {
            releasePointerCapture: (id: number) => void;
          }).releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Capture may already be released by the browser.
      }
    }
    dragRef.current = null;
    setDraggingClass(false);
    if (updateState && mountedRef.current) {
      setDrag(null);
      setIndicator(null);
      clearHover();
    }
  };

  const scheduleHover = () => {
    if (hoverRafRef.current !== null) return;
    hoverRafRef.current = window.requestAnimationFrame(() => {
      hoverRafRef.current = null;
      computeHover();
    });
  };

  const collectTableEntries = (view: EditorView): TableDomInfo[] => {
    const cached = tablesCacheRef.current;
    if (cached && cached.doc === view.state.doc) return cached.entries;
    const entries: TableDomInfo[] = [];
    const tables = view.dom.querySelectorAll<HTMLTableElement>("table");
    tables.forEach((tableEl) => {
      const info = getTableInfo(view, tableEl);
      if (info) entries.push(info);
    });
    tablesCacheRef.current = { doc: view.state.doc, entries };
    return entries;
  };

  const computeHover = () => {
    if (!mountedRef.current) return;
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed || !isEligible()) {
      clearHover();
      return;
    }
    if (dragRef.current) return;
    const view = instance.view;
    const pointer = pointerRef.current;
    if (!pointer) {
      clearHover();
      return;
    }
    const target = pointer.target;
    if (target instanceof Element) {
      if (target.closest(".table-controls-layer")) {
        // Hovering our own portal controls keeps them alive.
        return;
      }
      if (target.closest(BLOCKING_OVERLAY_SELECTOR)) {
        clearHover();
        return;
      }
    }
    // While a text-selection gesture is in progress (any pointer button held
    // outside our own drag), table controls stay out of the way.
    if (pointer.buttons !== 0) {
      clearHover();
      return;
    }
    const wrap = scrollWrapRef.current;
    const scrollRect: RectLike = wrap
      ? wrap.getBoundingClientRect()
      : windowRect();
    if (
      pointer.x < scrollRect.left ||
      pointer.x > scrollRect.right ||
      pointer.y < scrollRect.top ||
      pointer.y > scrollRect.bottom
    ) {
      clearHover();
      return;
    }

    const rowHandleCandidates: HandleCandidate[] = [];
    const colHandleCandidates: HandleCandidate[] = [];
    const plusCandidates: PlusCandidate[] = [];

    const evaluate = (info: TableDomInfo) => {
      const candidates = candidateForTable(info, pointer.x, pointer.y, scrollRect);
      if (candidates.rowHandle) {
        rowHandleCandidates.push({
          kind: "row",
          state: candidates.rowHandle.state,
          info,
          distance: candidates.rowHandle.distance,
        });
      }
      if (candidates.colHandle) {
        colHandleCandidates.push({
          kind: "column",
          state: candidates.colHandle.state,
          info,
          distance: candidates.colHandle.distance,
        });
      }
      if (candidates.plus) {
        plusCandidates.push({
          state: candidates.plus.state,
          info,
          distance: candidates.plus.distance,
        });
      }
    };

    const directTable = discoverTableNearPoint(view, pointer.x, pointer.y);
    if (directTable) {
      const info = getTableInfo(view, directTable);
      if (info) evaluate(info);
    } else {
      const entries = collectTableEntries(view);
      for (const info of entries) {
        const rect = info.el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (!rectsIntersect(rect, scrollRect)) continue;
        if (
          pointer.x < rect.left - 32 ||
          pointer.x > rect.right + 4 ||
          pointer.y < rect.top - 28 ||
          pointer.y > rect.bottom + 10
        ) {
          continue;
        }
        evaluate(info);
      }
    }

    const rowHandleCand = rowHandleCandidates.reduce<HandleCandidate | null>(
      (best, cand) => (!best || cand.distance < best.distance ? cand : best),
      null,
    );
    const colHandleCand = colHandleCandidates.reduce<HandleCandidate | null>(
      (best, cand) => (!best || cand.distance < best.distance ? cand : best),
      null,
    );
    const plusCand = plusCandidates.reduce<PlusCandidate | null>(
      (best, cand) => {
        if (!best) return cand;
        if (cand.distance < best.distance - 0.01) return cand;
        if (
          Math.abs(cand.distance - best.distance) <= 0.01 &&
          cand.state.kind === "row" &&
          best.state.kind === "column"
        ) {
          return cand;
        }
        return best;
      },
      null,
    );

    let chosenHandle: HandleCandidate | null = null;
    if (rowHandleCand && colHandleCand) {
      chosenHandle =
        colHandleCand.distance < rowHandleCand.distance
          ? colHandleCand
          : rowHandleCand;
    } else {
      chosenHandle = rowHandleCand ?? colHandleCand;
    }

    if (chosenHandle) {
      hoverTableRef.current = chosenHandle.info;
      if (chosenHandle.kind === "row") {
        setRowHandle(chosenHandle.state as TableRowHandle);
        setColHandle(null);
      } else {
        setColHandle(chosenHandle.state as TableColumnHandle);
        setRowHandle(null);
      }
      setPlus(null);
      return;
    }

    if (plusCand) {
      hoverTableRef.current = plusCand.info;
      setPlus(plusCand.state);
      setRowHandle(null);
      setColHandle(null);
      return;
    }

    clearHover();
  };

  const computeDragPlacement = (
    drag: DragInternal,
  ): DragPlacement => {
    const instance = editorRef.current;
    if (
      !instance ||
      instance.isDestroyed ||
      !instance.view.dom.contains(drag.tableEl)
    ) {
      return { cancelled: true, gapIndex: -1, target: null, indicator: null };
    }
    const tableRect = drag.tableEl.getBoundingClientRect();
    const { pointerX: x, pointerY: y } = drag;
    if (
      tableRect.width <= 0 ||
      tableRect.height <= 0 ||
      x < tableRect.left - DRAG_OUTSIDE_TOLERANCE ||
      x > tableRect.right + DRAG_OUTSIDE_TOLERANCE ||
      y < tableRect.top - DRAG_OUTSIDE_TOLERANCE ||
      y > tableRect.bottom + DRAG_OUTSIDE_TOLERANCE
    ) {
      return { cancelled: true, gapIndex: -1, target: null, indicator: null };
    }

    if (drag.kind === "row") {
      const gapIndex = rowGapIndexAtY(drag.tableEl, y);
      const target = resolveRowDropTarget({
        rowCount: drag.rowCount,
        fromRow: drag.fromIndex,
        gapIndex,
      });
      if (target === null) {
        return { cancelled: false, gapIndex, target: null, indicator: null };
      }
      const targetRow = drag.tableEl.rows[target];
      if (!targetRow) {
        return { cancelled: false, gapIndex, target: null, indicator: null };
      }
      const targetRect = targetRow.getBoundingClientRect();
      const lineY =
        target < drag.fromIndex ? targetRect.top : targetRect.bottom;
      return {
        cancelled: false,
        gapIndex,
        target,
        indicator: {
          kind: "row",
          left: tableRect.left - 4,
          top: lineY - 1,
          width: Math.max(0, tableRect.width + 8),
          height: 2,
        },
      };
    }

    const gapIndex = columnGapIndexAtX(drag.tableEl, x);
    const target = resolveColumnDropTarget({
      colCount: drag.colCount,
      fromCol: drag.fromIndex,
      gapIndex,
    });
    if (target === null) {
      return { cancelled: false, gapIndex, target: null, indicator: null };
    }
    const targetRect = columnRect(drag.tableEl, target);
    if (!targetRect) {
      return { cancelled: false, gapIndex, target: null, indicator: null };
    }
    const lineX =
      target < drag.fromIndex ? targetRect.left : targetRect.right;
    return {
      cancelled: false,
      gapIndex,
      target,
      indicator: {
        kind: "column",
        left: lineX - 1,
        top: tableRect.top - 4,
        width: 2,
        height: Math.max(0, tableRect.height + 8),
      },
    };
  };

  const updateDraggingHandle = (drag: DragInternal) => {
    const wrap = scrollWrapRef.current;
    const scrollRect: RectLike = wrap
      ? wrap.getBoundingClientRect()
      : windowRect();
    const pos = handlePositions(drag.tableEl, drag.kind, drag.fromIndex, scrollRect);
    if (!pos) return;
    if (drag.kind === "row") {
      setRowHandle({
        index: drag.fromIndex,
        left: pos.left,
        top: pos.top,
        tablePos: drag.tablePos,
      });
      setColHandle(null);
    } else {
      setColHandle({
        index: drag.fromIndex,
        left: pos.left,
        top: pos.top,
        tablePos: drag.tablePos,
        label: drag.label,
      });
      setRowHandle(null);
    }
  };

  const applyDragPlacement = (drag: DragInternal, placement: DragPlacement) => {
    drag.cancelled = placement.cancelled;
    if (placement.cancelled) {
      // Keep the source handle visible but no longer active/grabbing.
      setIndicator(null);
    } else {
      setIndicator(placement.indicator);
      updateDraggingHandle(drag);
    }
    setDrag({
      kind: drag.kind,
      fromIndex: drag.fromIndex,
      gapIndex: placement.gapIndex,
      toIndex: placement.target,
      active: drag.active,
      cancelled: placement.cancelled,
    });
  };

  const dragLoop = (now: number) => {
    dragRafRef.current = null;
    const drag = dragRef.current;
    if (!drag || !drag.active || !isEligible()) {
      cancelDrag();
      return;
    }
    const wrap = scrollWrapRef.current;
    if (wrap && drag.kind === "row") {
      const edge = edgeScrollState(wrap, drag.pointerY);
      if (edge) {
        if (prefersReducedMotion()) {
          if (autoScrollReducedLastRef.current === 0) {
            autoScrollReducedLastRef.current = now;
          }
          if (now - autoScrollReducedLastRef.current >= 120) {
            wrap.scrollTop += edge.dir * 32;
            autoScrollReducedLastRef.current = now;
          }
          autoScrollLastFrameRef.current = 0;
        } else {
          const last = autoScrollLastFrameRef.current;
          const dt = last > 0 ? Math.min(64, now - last) : 16.67;
          autoScrollLastFrameRef.current = now;
          autoScrollReducedLastRef.current = 0;
          const speed = 2 + 22 * edge.t * edge.t;
          wrap.scrollTop += edge.dir * speed * (dt / 16.67);
        }
        tablesCacheRef.current = null;
      } else {
        autoScrollLastFrameRef.current = 0;
        autoScrollReducedLastRef.current = 0;
      }
    }
    const placement = computeDragPlacement(drag);
    applyDragPlacement(drag, placement);
    if (dragRef.current === drag) {
      dragRafRef.current = window.requestAnimationFrame(dragLoop);
    }
  };

  const ensureDragLoop = () => {
    if (dragRafRef.current === null) {
      dragRafRef.current = window.requestAnimationFrame(dragLoop);
    }
  };

  const commitDrag = (drag: DragInternal, placement: DragPlacement) => {
    const instance = editorRef.current;
    if (
      !instance ||
      instance.isDestroyed ||
      placement.cancelled ||
      placement.target === null ||
      placement.target === drag.fromIndex
    ) {
      return;
    }
    const state = instance.state;
    const tr = drag.kind === "row"
      ? moveRowTransaction(state, drag.tablePos, drag.fromIndex, placement.target)
      : moveColumnTransaction(state, drag.tablePos, drag.fromIndex, placement.target);
    if (!tr) return;
    instance.view.dispatch(tr);
    instance.view.focus();
  };

  const finishDrag = (pointerX?: number, pointerY?: number, commit = true) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (typeof pointerX === "number" && typeof pointerY === "number") {
      drag.pointerX = pointerX;
      drag.pointerY = pointerY;
    }
    let placement: DragPlacement | null = null;
    if (commit && drag.active) {
      placement = computeDragPlacement(drag);
    }
    releaseDragLoop();
    // Clear the internal reference before dispatching so our own transaction
    // listener does not mistake the commit for an external document change.
    dragRef.current = null;
    if (drag.captureEl) {
      try {
        const captureEl = drag.captureEl as Element & {
          hasPointerCapture?: (id: number) => boolean;
          releasePointerCapture?: (id: number) => void;
        };
        if (
          typeof captureEl.hasPointerCapture === "function" &&
          captureEl.hasPointerCapture(drag.pointerId) &&
          typeof captureEl.releasePointerCapture === "function"
        ) {
          captureEl.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Ignore capture release failures.
      }
    }
    setDraggingClass(false);
    if (mountedRef.current) {
      setDrag(null);
      setIndicator(null);
      clearHover();
    }
    if (commit && drag.active && placement) {
      commitDrag(drag, placement);
    }
  };

  const handleHandlePointerDown = (
    kind: "row" | "column",
    index: number,
    event: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (!isEligible() || dragRef.current) return;
    const info = hoverTableRef.current;
    const instance = editorRef.current;
    if (!info || !instance || !instance.view.dom.contains(info.el)) return;
    const live = instance.state.doc.nodeAt(info.pos);
    if (
      !live ||
      live.type.name !== "table" ||
      !isRectangularTable(live) ||
      tableRowCount(live) !== info.rowCount ||
      tableColCount(live) !== info.colCount
    ) {
      clearHover();
      return;
    }
    if (kind === "row") {
      if (index < 1 || index >= info.rowCount) return;
    } else if (index < 0 || index >= info.colCount) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const pointerId = event.pointerId;
    const captureEl = scrollWrapRef.current ?? event.currentTarget;
    try {
      if (
        captureEl &&
        typeof (captureEl as Element & {
          setPointerCapture?: (id: number) => void;
        }).setPointerCapture === "function"
      ) {
        (captureEl as Element & { setPointerCapture: (id: number) => void })
          .setPointerCapture(pointerId);
      }
    } catch {
      // Pointer capture is best-effort (jsdom / detached elements).
    }
    const label = kind === "column" ? columnLabel(info.el, index) : "";
    dragRef.current = {
      pointerId,
      kind,
      fromIndex: index,
      tableEl: info.el,
      tablePos: info.pos,
      rowCount: info.rowCount,
      colCount: info.colCount,
      startX: event.clientX,
      startY: event.clientY,
      pointerX: event.clientX,
      pointerY: event.clientY,
      active: false,
      cancelled: false,
      captureEl,
      label,
    };
    setPlus(null);
  };

  const handleInsertPlus = (kind: "row" | "column", index: number) => {
    if (!isEligible() || dragRef.current) return;
    const instance = editorRef.current;
    const info = hoverTableRef.current;
    if (!instance || !info) return;
    const state = instance.state;
    const tableNode = state.doc.nodeAt(info.pos);
    if (!tableNode || tableNode.type.name !== "table") {
      clearHover();
      return;
    }
    const tr = kind === "row"
      ? insertRowBelowTransaction(state, info.pos, index)
      : insertColumnRightTransaction(state, info.pos, index);
    if (!tr) {
      clearHover();
      return;
    }
    instance.view.dispatch(tr);
    instance.view.focus();
    tablesCacheRef.current = null;
    clearHover();
    if (pointerRef.current) {
      pointerRef.current = { ...pointerRef.current, target: null };
    }
    scheduleHover();
  };

  const handleTableKeyDown = (
    view: EditorView,
    event: KeyboardEvent,
  ): boolean => {
    if (event.isComposing || event.keyCode === 229) return false;
    if (
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return false;
    }
    let dir: "up" | "down" | "left" | "right" | null = null;
    if (event.key === "ArrowUp") dir = "up";
    else if (event.key === "ArrowDown") dir = "down";
    else if (event.key === "ArrowLeft") dir = "left";
    else if (event.key === "ArrowRight") dir = "right";
    if (!dir) return false;
    const instance = editorRef.current;
    const opts = optionsRef.current;
    if (
      !instance ||
      instance.isDestroyed ||
      !instance.isEditable ||
      !opts.visible ||
      opts.isReadOnly ||
      opts.readingMode
    ) {
      return false;
    }
    const state = view.state;
    const inside = selectionInsideTableCell(view, state.selection.from);
    if (!inside) return false;

    event.preventDefault();
    event.stopPropagation();

    const selection = state.selection;
    if (!(selection instanceof TextSelection)) return true;
    if (selection.from !== selection.to) {
      const toInside = selectionInsideTableCell(view, selection.to);
      if (!toInside || toInside.tablePos !== inside.tablePos) return true;
    }
    const tr = moveTableSelectionTransaction(state, dir);
    if (tr) view.dispatch(tr);
    return true;
  };

  useEffect(() => {
    if (!editor) return;
    const onTransaction = (payload: { transaction: Transaction }) => {
      if (!payload.transaction.docChanged) return;
      tablesCacheRef.current = null;
      if (dragRef.current) cancelDrag();
      clearHover();
    };
    const onBlur = () => {
      if (dragRef.current) return;
      clearHover();
    };
    editor.on("transaction", onTransaction);
    editor.on("blur", onBlur);
    return () => {
      editor.off("transaction", onTransaction);
      editor.off("blur", onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const wrap = scrollWrapRef.current;
    const onScroll = () => {
      tablesCacheRef.current = null;
      if (dragRef.current) {
        ensureDragLoop();
        return;
      }
      const pointer = pointerRef.current;
      if (
        pointer &&
        pointer.target instanceof Element &&
        pointer.target.closest(".table-controls-layer")
      ) {
        // A fixed handle sits under the pointer; scrolling moved the table
        // beneath it, so re-evaluate against the table geometry.
        pointerRef.current = { ...pointer, target: null };
      }
      scheduleHover();
    };
    wrap?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scroll", onScroll, true);
    return () => {
      wrap?.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  useEffect(() => {
    if (!visible || isReadOnly || readingMode || immersiveFocus || blocked) {
      if (dragRef.current) cancelDrag();
      clearHover();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, isReadOnly, readingMode, immersiveFocus, blocked, docKey]);

  useEffect(() => {
    mountedRef.current = true;
    const onPointerMove = (event: PointerEvent) => {
      const target = event.target;
      pointerRef.current = {
        x: event.clientX,
        y: event.clientY,
        target,
        buttons: event.buttons,
      };
      const drag = dragRef.current;
      if (drag) {
        if (event.pointerId !== drag.pointerId) return;
        drag.pointerX = event.clientX;
        drag.pointerY = event.clientY;
        if (!drag.active) {
          const distance = Math.hypot(
            event.clientX - drag.startX,
            event.clientY - drag.startY,
          );
          if (distance >= TABLE_DRAG_THRESHOLD_PX) {
            drag.active = true;
            setDraggingClass(true);
            setPlus(null);
            setDrag({
              kind: drag.kind,
              fromIndex: drag.fromIndex,
              gapIndex: -1,
              toIndex: null,
              active: true,
              cancelled: false,
            });
            ensureDragLoop();
          }
        } else {
          ensureDragLoop();
        }
        return;
      }
      scheduleHover();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (dragRef.current) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".table-controls-layer")) return;
      clearHover();
    };

    const onPointerUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      finishDrag(event.clientX, event.clientY, true);
    };

    const onPointerCancel = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      finishDrag(undefined, undefined, false);
    };

    const onLostPointerCapture = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      finishDrag(undefined, undefined, false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (!dragRef.current) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      finishDrag(undefined, undefined, false);
    };

    const onBlur = () => {
      if (dragRef.current) cancelDrag();
      clearHover();
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (dragRef.current) cancelDrag();
        clearHover();
      }
    };

    const onResize = () => {
      clearHover();
    };

    const onPointerOut = (event: PointerEvent) => {
      if (event.relatedTarget === null) clearHover();
    };

    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("lostpointercapture", onLostPointerCapture, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    window.addEventListener("pointerout", onPointerOut);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener(
        "lostpointercapture",
        onLostPointerCapture,
        true,
      );
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("visibilitychange", onVisibility);
      if (hoverRafRef.current !== null) {
        window.cancelAnimationFrame(hoverRafRef.current);
        hoverRafRef.current = null;
      }
      releaseDragLoop();
      if (dragRef.current) {
        dragRef.current = null;
        setDraggingClass(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dragging = Boolean(drag?.active);
  const hoverVisible = Boolean(
    rowHandle || colHandle || plus || (drag && drag.active),
  );

  return {
    instanceId,
    rowHandle,
    colHandle,
    plus,
    drag,
    indicator,
    dragging,
    hoverVisible,
    handleHandlePointerDown,
    handleInsertPlus,
    handleTableKeyDown,
  };
}
