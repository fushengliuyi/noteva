import type { Heading1 } from "lucide-react";
import type { ImageViewerMode } from "../../core/imageViewer";

export interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  icon: typeof Heading1;
  run: () => void;
}

export interface SlashState {
  open: boolean;
  query: string;
  /** Anchored from the top when opened below the caret, else null. */
  top: number | null;
  /** Anchored from the bottom when opened above the caret, else null. */
  bottom: number | null;
  left: number;
  maxHeight: number;
  selectedIndex: number;
  /** True once the user has moved through the menu with the arrow keys. */
  navigated: boolean;
  /** Opened from the block handle `+`: Enter runs the highlighted item at once. */
  fromPlus: boolean;
}

export interface WikiState {
  open: boolean;
  /** `link` inserts `[[note]]`; `embed` inserts a standalone `![[note]]`. */
  mode: "link" | "embed";
  query: string;
  /** Document range of the `[[query` trigger being replaced on accept. */
  from: number;
  to: number;
  top: number | null;
  bottom: number | null;
  left: number;
  maxHeight: number;
  selectedIndex: number;
}

export interface BlockAnchor {
  pos: number;
  top: number;
  left: number;
  /** Set when the hovered block is a foldable top-level heading. */
  fold?: { pos: number; folded: boolean };
}

export interface BlockDropLine {
  top: number;
  left: number;
  width: number;
}

export interface BlockSelectionRect {
  index: number;
  pos: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ImageBarState {
  pos: number;
  top: number;
  left: number;
  width: string | null;
  src: string;
  alt: string;
  mdSrc: string | null;
}

export interface ImageViewerState {
  src: string;
  alt: string;
  mdSrc: string | null;
  zoom: number;
  mode: ImageViewerMode;
  naturalWidth: number | null;
  naturalHeight: number | null;
}

export interface BubbleState {
  visible: boolean;
  top: number;
  /** Viewport X of the selection centre; the toolbar is centred on it. */
  center: number;
}
