import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  applyAppearanceToDocument,
  getSystemPrefersDark,
  readMirroredAppearance,
} from "../core/themeDom";
import "../styles/tokens.css";
import "./quick-note.css";
import { QuickNoteWindow } from "./QuickNoteWindow";

try {
  applyAppearanceToDocument(
    readMirroredAppearance(),
    getSystemPrefersDark(),
    document,
  );
} catch {
  // Fall back to tokens.css defaults when mirrored appearance is unavailable.
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QuickNoteWindow />
  </StrictMode>,
);
