import { isKeyRecording } from "../../core/keyRecording";
import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { TextSelection } from "@tiptap/pm/state";
import { planSiblingMove } from "../../core/blockMove";
import { tiptapJsonToMarkdown } from "../../core/markdownCodec";
import type { CalloutType } from "../extensions/Callout";
import {
  BLOCK_HANDLE_HALF,
  blockHandleLeft,
  domTopLevelBlocks,
  firstLineCenter,
  type EditorInstance,
} from "./helpers";
import type { BlockAnchor, BlockDropLine, SlashState } from "./types";
import type { BlockSelectionApi } from "./useBlockSelection";
import {
  computeHeadingFold,
  isHeadingFolded,
} from "../extensions/HeadingFold";

interface UseBlockHandlesOptions {
  editor: EditorInstance | null;
  editorRef: MutableRefObject<EditorInstance | null>;
  readOnly: boolean;
  immersiveFocus: boolean;
  /** False for hidden editor tabs: skip hover measurement entirely. */
  visible: boolean;
  setSlashState: Dispatch<SetStateAction<SlashState>>;
  focusDocEnd: () => void;
  /** Hovered top-level block, anchored to viewport coordinates for the portal. */
  blockHandle: BlockAnchor | null;
  setBlockHandle: Dispatch<SetStateAction<BlockAnchor | null>>;
  blockMenu: BlockAnchor | null;
  setBlockMenu: Dispatch<SetStateAction<BlockAnchor | null>>;
  blockDropLine: BlockDropLine | null;
  setBlockDropLine: Dispatch<SetStateAction<BlockDropLine | null>>;
  blockSelection: BlockSelectionApi;
  /** Table drag handles/plus own the pointer; keep the block handle out of the way. */
  suppressBlockHandle?: boolean;
}

export function useBlockHandles({
  editor,
  editorRef,
  readOnly,
  immersiveFocus,
  visible,
  setSlashState,
  focusDocEnd,
  blockHandle,
  setBlockHandle,
  blockMenu,
  setBlockMenu,
  blockDropLine,
  setBlockDropLine,
  blockSelection,
  suppressBlockHandle = false,
}: UseBlockHandlesOptions) {
  /** Range of the block being dragged by its handle (before-coordinates). */
  const blockDragRef = useRef<{ from: number; to: number } | null>(null);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  const topLevelBlocks = () => domTopLevelBlocks(editorRef.current);

  const blockAtPoint = (clientX: number, clientY: number) => {
    const instance = editorRef.current;
    if (!instance) return null;
    const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    if (!hit || !instance.view.dom.contains(hit)) return null;
    let el: HTMLElement | null = hit;
    while (el && el.parentElement !== instance.view.dom) el = el.parentElement;
    if (!el) return null;
    return topLevelBlocks().find((block) => block.el === el) ?? null;
  };

  /**
   * Horizontal hover band left of / across the sheet: lets the pointer travel
   * through the left gutter to the portal handle without dropping it.
   */
  const blockFromBridge = (clientX: number, clientY: number) => {
    const instance = editorRef.current;
    if (!instance) return null;
    const sheet = instance.view.dom.closest(".md-editor-sheet") ?? instance.view.dom;
    const sheetRect = sheet.getBoundingClientRect();
    if (clientX < sheetRect.left - 56 || clientX > sheetRect.right) return null;
    for (const block of topLevelBlocks()) {
      const rect = block.el.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) return block;
    }
    return null;
  };

  const evaluateBlockHandleAt = (clientX: number, clientY: number) => {
    if (!visible || immersiveFocus || blockMenu) return;
    const instance = editorRef.current;
    if (!instance) return;
    const doc = instance.state.doc;
    // A pristine document with a single empty paragraph shows no handle.
    if (
      doc.childCount === 1 &&
      doc.firstChild?.type.name === "paragraph" &&
      doc.firstChild.content.size === 0
    ) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const block =
      blockAtPoint(clientX, clientY) ??
      blockFromBridge(clientX, clientY);
    if (!block) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const foldable = computeHeadingFold(doc, block.pos);
    // Read-only / reading mode keeps only the fold arrow; other blocks show
    // no hover handle at all.
    if (readOnly && !foldable) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const rect = block.el.getBoundingClientRect();
    const fold = foldable
      ? { pos: foldable.pos, folded: isHeadingFolded(instance.state, foldable.pos) }
      : undefined;
    const next: BlockAnchor = {
      pos: block.pos,
      top: Math.max(4, firstLineCenter(block.el) - BLOCK_HANDLE_HALF),
      left: blockHandleLeft(rect.left, foldable !== null),
      ...(fold ? { fold } : {}),
    };
    setBlockHandle((prev) =>
      prev &&
      prev.pos === next.pos &&
      Math.abs(prev.top - next.top) < 1 &&
      Math.abs(prev.left - next.left) < 1 &&
      prev.fold?.pos === next.fold?.pos &&
      prev.fold?.folded === next.fold?.folded
        ? prev
        : next,
    );
  };

  const handleBlockMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    lastPointRef.current = { x: e.clientX, y: e.clientY };
    if (suppressBlockHandle) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    evaluateBlockHandleAt(e.clientX, e.clientY);
  };

  // Table handles/plus take priority in the gutter; hide the block handle as
  // soon as they appear and restore it when the pointer leaves their hot zone.
  useEffect(() => {
    if (suppressBlockHandle) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const last = lastPointRef.current;
    if (last) evaluateBlockHandleAt(last.x, last.y);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suppressBlockHandle]);

  /** Keep the handle while the pointer moves into the portal; hide otherwise. */
  const handleBlockHandleLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    if (blockMenu) return;
    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (related?.closest(".md-editor-scroll, .block-menu, .fold-anchor")) return;
    setBlockHandle(null);
  };

  /** Leaving the scroll container into the handle/menu portals keeps it alive. */
  const handleScrollMouseLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (
      related?.closest(
        ".block-handle, .block-menu, .fold-anchor, .table-controls-layer, .table-drag-indicator",
      )
    ) {
      return;
    }
    setBlockHandle(null);
  };

  /**
   * Blank canvas click: focus the editor at the document end (appending a
   * paragraph after non-text blocks). Clicks on controls or inside the prose
   * keep their own behavior.
   */
  const handleScrollMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (blockSelection.isGutterGestureActive()) return;
    if (readOnly || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (!target) return;
    // Portal events bubble through React; clicks in body-level block UI are
    // not blank-canvas clicks.
    if (
      target.closest(
        ".block-menu, .block-handle, .fold-anchor, .table-controls-layer, .table-drag-indicator",
      )
    ) {
      return;
    }
    if (
      target.closest(
        ".noteva-prose, .frontmatter-card, .editor-find-bar, .table-context-bar, button, a, input, textarea, select",
      )
    ) {
      return;
    }
    e.preventDefault();
    focusDocEnd();
  };

  const openBlockMenu = () => {
    const anchor = blockHandle;
    if (!anchor) return;
    const instance = editorRef.current;
    if (instance) {
      let clickedIndex = -1;
      instance.state.doc.forEach((_node, offset, index) => {
        if (offset === anchor.pos) clickedIndex = index;
      });
      const range = blockSelection.selectionRef.current;
      if (
        range &&
        (clickedIndex < 0 ||
          clickedIndex < range.fromIndex ||
          clickedIndex > range.toIndex)
      ) {
        // Clicking a handle outside the range drops it and opens the normal
        // single-block menu for the clicked block.
        blockSelection.clear();
      }
    }
    setBlockMenu({
      pos: anchor.pos,
      top: Math.max(8, Math.min(anchor.top, window.innerHeight - 420)),
      left: Math.max(
        8,
        Math.min(anchor.left + 50, window.innerWidth - 200),
      ),
    });
  };

  const insertParagraphBelow = () => {
    const instance = editorRef.current;
    const target = blockMenu ?? blockHandle;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const pos = target.pos + node.nodeSize;
    const { tr } = instance.state;
    tr.insert(pos, instance.state.schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    instance.commands.focus(pos + 1);
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /**
   * Block handle `+`: open the slash insert menu right away — reuse the
   * current block when it is already an empty paragraph, otherwise insert a
   * fresh paragraph below first.
   */
  const handlePlusClick = () => {
    const instance = editorRef.current;
    const target = blockHandle;
    if (!instance || !target || readOnly) return;
    blockSelection.clear();
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const paragraph = instance.state.schema.nodes.paragraph;
    const isEmptyParagraph =
      node.type.name === "paragraph" && node.content.size === 0;
    const { tr } = instance.state;
    let slashPos: number;
    if (isEmptyParagraph) {
      slashPos = target.pos + 1;
    } else {
      const insertPos = target.pos + node.nodeSize;
      tr.insert(insertPos, paragraph.create());
      slashPos = insertPos + 1;
    }
    tr.insertText("/", slashPos);
    tr.setSelection(TextSelection.create(tr.doc, slashPos + 1));
    instance.view.dispatch(tr.scrollIntoView());
    instance.commands.focus();
    // Opened from `+`: Enter should run the highlighted item immediately.
    setSlashState((prev) => ({
      ...prev,
      open: true,
      query: "",
      selectedIndex: 0,
      navigated: false,
      fromPlus: true,
    }));
    setBlockHandle(null);
  };

  const convertBlock = (kind: string) => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const { schema } = instance.state;

    if (!node.isTextblock) {
      // Tables, images, dividers… can only become plain text blocks; reuse the
      // node's text so nothing visible is lost.
      const text = node.textContent;
      const textNode = text ? schema.text(text) : null;
      let replacement: typeof node | null = null;
      if (
        kind === "paragraph" ||
        kind === "h1" ||
        kind === "h2" ||
        kind === "h3"
      ) {
        const type =
          kind === "paragraph" ? schema.nodes.paragraph : schema.nodes.heading;
        const attrs =
          kind === "paragraph" ? undefined : { level: Number(kind[1]) };
        replacement = type.create(attrs, textNode);
      } else if (kind === "quote") {
        replacement = schema.nodes.blockquote.create(
          null,
          schema.nodes.paragraph.create(null, textNode),
        );
      } else if (kind === "code") {
        replacement = schema.nodes.codeBlock.create(null, textNode);
      } else if (kind.startsWith("callout-")) {
        const callout = kind.slice("callout-".length) as CalloutType;
        replacement = schema.nodes.blockquote.create(
          { callout, calloutCollapsed: false },
          schema.nodes.paragraph.create(null, textNode),
        );
      }
      if (replacement) {
        const tr = instance.state.tr.replaceWith(
          target.pos,
          target.pos + node.nodeSize,
          replacement,
        );
        tr.setSelection(TextSelection.near(tr.doc.resolve(target.pos + 1)));
        instance.view.dispatch(tr.scrollIntoView());
      }
      setBlockMenu(null);
      setBlockHandle(null);
      return;
    }

    // Textblocks (paragraphs/headings) cannot be a NodeSelection; place a text
    // selection inside the block so list/heading/quote commands apply.
    instance.view.dispatch(
      instance.state.tr.setSelection(
        TextSelection.near(doc.resolve(target.pos + 1)),
      ),
    );
    const chain = instance.chain().focus();
    switch (kind) {
      case "paragraph":
        chain.setParagraph().run();
        break;
      case "h1":
      case "h2":
      case "h3":
        chain.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 }).run();
        break;
      case "bullet":
        chain.toggleBulletList().run();
        break;
      case "ordered":
        chain.toggleOrderedList().run();
        break;
      case "task":
        chain.toggleTaskList().run();
        break;
      case "quote":
        chain.toggleBlockquote().run();
        break;
      case "code":
        chain.toggleCodeBlock().run();
        break;
      case "callout-info":
      case "callout-tip":
      case "callout-success":
      case "callout-warning":
      case "callout-danger": {
        const callout = kind.slice("callout-".length) as CalloutType;
        chain.setCallout(callout).run();
        break;
      }
      default:
        break;
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Duplicate the menu's block right below itself in one undoable transaction. */
  const duplicateBlock = () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const insertPos = target.pos + node.nodeSize;
    const { tr } = instance.state;
    tr.insert(insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Move the menu's block one sibling up or down in a single transaction. */
  const moveBlockByMenu = (delta: -1 | 1) => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    let index = -1;
    doc.forEach((_child, offset, i) => {
      if (offset === target.pos) index = i;
    });
    if (index < 0) return;
    const prev = index > 0 ? doc.child(index - 1) : null;
    const next = index < doc.childCount - 1 ? doc.child(index + 1) : null;
    const plan = planSiblingMove({
      index,
      count: doc.childCount,
      delta,
      nodeStart: target.pos,
      nodeSize: node.nodeSize,
      offsetInNode: 1,
      prevSize: prev?.nodeSize,
      nextSize: next?.nodeSize,
    });
    if (!plan) return;
    const { tr } = instance.state;
    tr.delete(plan.from, plan.to);
    tr.insert(plan.insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(plan.caret)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Insert a table or divider at the menu's block (replacing an empty paragraph). */
  const insertBlockFromMenu = (kind: "table" | "divider") => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const isEmptyParagraph =
      node.type.name === "paragraph" && node.content.size === 0;
    const { tr } = instance.state;
    if (isEmptyParagraph) {
      tr.setSelection(TextSelection.create(doc, target.pos + 1));
    } else {
      const insertPos = target.pos + node.nodeSize;
      tr.insert(insertPos, instance.state.schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
    }
    instance.view.dispatch(tr);
    const chain = instance.chain().focus();
    if (kind === "table") {
      chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    } else {
      chain.setHorizontalRule().run();
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const copyBlockMarkdown = async () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [node.toJSON()],
    });
    try {
      await navigator.clipboard.writeText(md);
    } catch {
      // Clipboard permission denied: leave the document untouched.
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const deleteBlock = () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const { tr } = instance.state;
    tr.delete(target.pos, target.pos + node.nodeSize);
    if (tr.doc.childCount === 0) {
      tr.insert(0, instance.state.schema.nodes.paragraph.create());
    }
    instance.view.dispatch(tr);
    instance.commands.focus();
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const startBlockDrag = (e: React.DragEvent<HTMLButtonElement>) => {
    const instance = editorRef.current;
    const target = blockHandle ?? blockMenu;
    if (!instance || !target) return;
    blockSelection.clear();
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    blockDragRef.current = {
      from: target.pos,
      to: target.pos + node.nodeSize,
    };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(target.pos));
  };

  const dragBoundaryAt = (clientY: number) => {
    const blocks = topLevelBlocks();
    if (blocks.length === 0) return null;
    for (const block of blocks) {
      const rect = block.el.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return {
          pos: block.pos,
          top: rect.top,
          left: rect.left,
          width: rect.width,
        };
      }
    }
    const last = blocks[blocks.length - 1];
    const rect = last.el.getBoundingClientRect();
    return {
      pos: last.pos + last.nodeSize,
      top: rect.bottom,
      left: rect.left,
      width: rect.width,
    };
  };

  const handleEditorDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!blockDragRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setBlockDropLine(dragBoundaryAt(e.clientY));
  };

  const handleEditorDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const drag = blockDragRef.current;
    blockDragRef.current = null;
    setBlockDropLine(null);
    if (!drag) return;
    e.preventDefault();
    const instance = editorRef.current;
    const boundary = dragBoundaryAt(e.clientY);
    if (!instance || !boundary) return;
    if (boundary.pos === drag.from || boundary.pos === drag.to) return;
    const node = instance.state.doc.nodeAt(drag.from);
    if (!node) return;
    const { tr } = instance.state;
    tr.delete(drag.from, drag.to);
    let insertPos = boundary.pos;
    if (insertPos > drag.from) insertPos -= node.nodeSize;
    insertPos = Math.max(0, Math.min(insertPos, tr.doc.content.size));
    tr.insert(insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockHandle(null);
  };

  const endBlockDrag = () => {
    blockDragRef.current = null;
    setBlockDropLine(null);
  };

  // Dismiss the block menu like any other overlay.
  useEffect(() => {
    if (!blockMenu) return;
    const onPointerDown = (e: Event) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest(".block-menu, .block-handle, .fold-anchor")) return;
      setBlockMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.key !== "Escape") return;
      const hadSelection = blockSelection.selectionRef.current !== null;
      setBlockMenu(null);
      if (hadSelection) {
        // Batch menu: return focus to the editor so a second Escape clears the
        // selection through the normal block-selection key path.
        editorRef.current?.view.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [blockMenu]);

  // Editing aids disappear entirely in immersive focus or read-only.
  useEffect(() => {
    if (!immersiveFocus && !readOnly) return;
    setBlockHandle(null);
    setBlockMenu(null);
  }, [immersiveFocus, readOnly]);

  // A block handle belongs to text that was just edited; drop it on any update.
  useEffect(() => {
    if (!editor) return;
    const hide = () => setBlockHandle(null);
    editor.on("update", hide);
    return () => {
      editor.off("update", hide);
    };
  }, [editor]);

  let menuBlockIndex = -1;
  if (blockMenu && editor) {
    editor.state.doc.forEach((_node, offset, index) => {
      if (offset === blockMenu.pos) menuBlockIndex = index;
    });
  }
  let handleBlockIndex = -1;
  if (blockHandle && editor) {
    editor.state.doc.forEach((_node, offset, index) => {
      if (offset === blockHandle.pos) handleBlockIndex = index;
    });
  }
  const menuBlockCount = editor?.state.doc.childCount ?? 0;
  const menuBlockIsTextblock =
    blockMenu && editor
      ? Boolean(editor.state.doc.nodeAt(blockMenu.pos)?.isTextblock)
      : true;
  const activeRange = blockSelection.selection;
  const inActiveRange = (index: number) =>
    Boolean(
      activeRange &&
        index >= activeRange.fromIndex &&
        index <= activeRange.toIndex,
    );
  const menuIsBatch =
    Boolean(blockMenu && activeRange) && inActiveRange(menuBlockIndex);
  const handleRangeSelected =
    Boolean(activeRange) &&
    ((Boolean(blockHandle) && inActiveRange(handleBlockIndex)) ||
      (Boolean(blockMenu) && inActiveRange(menuBlockIndex)));
  const selectionCount = activeRange
    ? activeRange.toIndex - activeRange.fromIndex + 1
    : 0;

  return {
    blockHandle,
    setBlockHandle,
    blockMenu,
    blockDropLine,
    handleBlockMouseMove,
    handleBlockHandleLeave,
    handleScrollMouseLeave,
    handleScrollMouseDown,
    openBlockMenu,
    insertParagraphBelow,
    handlePlusClick,
    convertBlock,
    duplicateBlock,
    moveBlockByMenu,
    insertBlockFromMenu,
    copyBlockMarkdown,
    deleteBlock,
    startBlockDrag,
    handleEditorDragOver,
    handleEditorDrop,
    endBlockDrag,
    menuBlockIndex,
    handleBlockIndex,
    menuBlockCount,
    menuBlockIsTextblock,
    menuIsBatch,
    handleRangeSelected,
    selectionCount,
  };
}
