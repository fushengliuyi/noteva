import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  BUBBLE_TOP_SAFE,
  normalizeLinkUrl,
  type EditorInstance,
} from "./helpers";
import type { BubbleState } from "./types";

export interface SelectionBubbleApi {
  linkInputOpen: boolean;
  setLinkInputOpen: Dispatch<SetStateAction<boolean>>;
  linkUrl: string;
  setLinkUrl: Dispatch<SetStateAction<string>>;
  linkInputOpenRef: MutableRefObject<boolean>;
  bubbleState: BubbleState;
  setBubbleState: Dispatch<SetStateAction<BubbleState>>;
  toolbarWidth: number;
  toolbarRef: MutableRefObject<HTMLDivElement | null>;
  openLinkPopover: () => void;
  closeLinkPopover: () => void;
  applyLink: () => void;
}

export function useSelectionBubble(
  editorRef: MutableRefObject<EditorInstance | null>,
): SelectionBubbleApi {
  const [linkInputOpen, setLinkInputOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  /**
   * True while the URL popover is open. The popover's input takes DOM focus
   * away from ProseMirror, which fires the editor's `onBlur`; without this
   * guard the bubble toolbar would unmount itself the instant it opened.
   */
  const linkInputOpenRef = useRef(false);
  linkInputOpenRef.current = linkInputOpen;
  const [bubbleState, setBubbleState] = useState<BubbleState>({
    visible: false,
    top: 0,
    center: 0,
  });
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  /**
   * Open the link URL popover (toolbar button or Ctrl+K). Anchors it at the
   * current selection even when the selection is empty, so Ctrl+K works
   * without a text selection; an existing link's URL is prefilled.
   */
  const openLinkPopover = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const { from, to } = instance.state.selection;
    setLinkUrl(String(instance.getAttributes("link").href ?? ""));
    try {
      const start = instance.view.coordsAtPos(from);
      const end = instance.view.coordsAtPos(to);
      const top = Math.max(
        BUBBLE_TOP_SAFE,
        Math.min(start.top, end.top) - 46,
      );
      const center = (start.left + end.right) / 2;
      setBubbleState({ visible: true, top, center });
    } catch {
      setBubbleState({ visible: true, top: 96, center: 240 });
    }
    setLinkInputOpen(true);
  };

  /** Close the link popover; a bare caret must not leave the toolbar behind. */
  const closeLinkPopover = () => {
    setLinkInputOpen(false);
    const instance = editorRef.current;
    if (instance?.state.selection.empty) {
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }
  };

  const applyLink = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const trimmed = linkUrl.trim();
    const { selection } = instance.state;
    if (!trimmed) {
      if (instance.isActive("link")) {
        instance.chain().focus().extendMarkRange("link").unsetLink().run();
      }
      closeLinkPopover();
      return;
    }
    const href = normalizeLinkUrl(trimmed);
    if (selection.empty && !instance.isActive("link")) {
      // Ctrl+K with a bare caret: insert the address itself as linked text.
      instance
        .chain()
        .focus()
        .insertContent({
          type: "text",
          text: trimmed,
          marks: [{ type: "link", attrs: { href } }],
        })
        .run();
    } else {
      instance.chain().focus().extendMarkRange("link").setLink({ href }).run();
    }
    closeLinkPopover();
    setLinkUrl("");
  };

  // Measure the floating toolbar's real width so narrow windows clamp it inside
  // the viewport instead of relying on a fixed guess.
  useEffect(() => {
    const el = toolbarRef.current;
    if (!bubbleState.visible || !el) return;
    const measure = () => {
      const width = el.offsetWidth;
      if (width > 0) setToolbarWidth(width);
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [bubbleState.visible, linkInputOpen]);

  return {
    linkInputOpen,
    setLinkInputOpen,
    linkUrl,
    setLinkUrl,
    linkInputOpenRef,
    bubbleState,
    setBubbleState,
    toolbarWidth,
    toolbarRef,
    openLinkPopover,
    closeLinkPopover,
    applyLink,
  };
}
