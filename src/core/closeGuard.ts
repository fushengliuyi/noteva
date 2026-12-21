import type { DocumentSession } from "../types/document";
import { snapshotForSave, type SaveOutcome } from "./saveQueue";

export type UnsavedChoice =
  | "retry"
  | "overwrite"
  | "save-as"
  | "discard"
  | "cancel";

export interface SessionCloseActions {
  persist: (session: DocumentSession) => Promise<SaveOutcome>;
  forceOverwrite: (session: DocumentSession) => Promise<SaveOutcome>;
  saveAs: (session: DocumentSession) => Promise<DocumentSession | null>;
  chooseUnsavedAction: (
    session: DocumentSession,
    outcome: SaveOutcome,
  ) => Promise<UnsavedChoice>;
  confirmDiscard: (session: DocumentSession) => Promise<boolean>;
  confirmUntitled: (session: DocumentSession) => Promise<boolean>;
}

export interface WindowCloseActions
  extends Omit<SessionCloseActions, "confirmUntitled"> {
  confirmUntitledMany: (sessions: DocumentSession[]) => Promise<boolean>;
}

export interface SessionCloseResult {
  close: boolean;
  session: DocumentSession;
  saved?: boolean;
  discarded?: boolean;
  replaced?: boolean;
}

export interface WindowCloseResult {
  canClose: boolean;
  sessions: DocumentSession[];
}

function isSaveSuccess(outcome: SaveOutcome): boolean {
  return (
    outcome.status === "saved" ||
    (outcome.status === "skipped" && outcome.reason === "clean")
  );
}

export async function prepareSessionForClose(
  session: DocumentSession,
  actions: SessionCloseActions,
): Promise<SessionCloseResult> {
  if (!session.isDirty) {
    return { close: true, session };
  }
  if (!session.path) {
    const confirmed = await actions.confirmUntitled(session);
    return { close: confirmed, session, discarded: confirmed };
  }

  let outcome: SaveOutcome =
    session.saveState === "external_conflict"
      ? {
          status: "conflict",
          message: session.errorMessage ?? "文件已被外部程序修改",
          request: snapshotForSave(session),
        }
      : await actions.persist(session);

  while (true) {
    if (isSaveSuccess(outcome)) {
      return { close: true, session, saved: true };
    }
    if (outcome.status === "skipped") {
      // A named dirty buffer should never be skipped; treat an unexpected
      // skip as an error rather than silently discarding edits.
      outcome = {
        status: "error",
        message: "保存未完成",
        request: snapshotForSave(session),
      };
    }

    const choice = await actions.chooseUnsavedAction(session, outcome);
    switch (choice) {
      case "cancel":
        return { close: false, session };
      case "retry":
        outcome = await actions.persist(session);
        break;
      case "overwrite":
        outcome = await actions.forceOverwrite(session);
        break;
      case "save-as": {
        const updated = await actions.saveAs(session);
        if (!updated) return { close: false, session };
        return {
          close: true,
          session: updated,
          saved: true,
          replaced: updated.key !== session.key,
        };
      }
      case "discard": {
        const confirmed = await actions.confirmDiscard(session);
        return confirmed
          ? { close: true, session, discarded: true }
          : { close: false, session };
      }
    }
  }
}

export async function prepareWindowClose(
  sessions: DocumentSession[],
  actions: WindowCloseActions,
): Promise<WindowCloseResult> {
  const dirty = sessions.filter((session) => session.isDirty);
  if (dirty.length === 0) {
    return { canClose: true, sessions };
  }

  const untitled = dirty.filter((session) => !session.path);
  if (untitled.length > 0) {
    const confirmed = await actions.confirmUntitledMany(untitled);
    if (!confirmed) {
      return { canClose: false, sessions };
    }
  }

  const resolved: DocumentSession[] = [];
  const named = dirty.filter((session) => session.path);
  for (const session of named) {
    const result = await prepareSessionForClose(session, {
      ...actions,
      confirmUntitled: async () => false,
    });
    if (!result.close) {
      return { canClose: false, sessions: resolved };
    }
    resolved.push(result.session);
  }

  return { canClose: true, sessions: resolved };
}
