import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import {
  prepareSessionForClose,
  prepareWindowClose,
  type SessionCloseActions,
  type UnsavedChoice,
  type WindowCloseActions,
} from "./closeGuard";
import type { SaveOutcome } from "./saveQueue";

function session(
  overrides: Partial<DocumentSession> = {},
): DocumentSession {
  const path = overrides.path === undefined ? "C:/notes/a.md" : overrides.path;
  return {
    key: overrides.key ?? path ?? "untitled:1",
    path,
    fileName: "a.md",
    extension: "md",
    editorKind: "md",
    content: "draft",
    diskSha256: "base-sha",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: true,
    pinned: false,
    reloadVersion: 0,
    saveState: "dirty",
    lastSavedAt: null,
    ...overrides,
  };
}

function savedOutcome(target: DocumentSession): SaveOutcome {
  return {
    status: "saved",
    sha256: "next-sha",
    sizeBytes: 5,
    modifiedMs: 10,
    createdMs: 5,
    savedAt: 20,
    request: {
      key: target.key,
      path: target.path ?? "",
      content: target.content,
      encoding: target.encoding,
      eol: target.eol,
      diskSha256: target.diskSha256,
    },
  };
}

function conflictOutcome(target: DocumentSession): SaveOutcome {
  return {
    status: "conflict",
    message: "disk changed",
    request: {
      key: target.key,
      path: target.path ?? "",
      content: target.content,
      encoding: target.encoding,
      eol: target.eol,
      diskSha256: target.diskSha256,
    },
  };
}

function actions(
  overrides: Partial<SessionCloseActions> = {},
): SessionCloseActions {
  return {
    persist: async (target) => savedOutcome(target),
    forceOverwrite: async (target) => savedOutcome(target),
    saveAs: async () => null,
    chooseUnsavedAction: async () => "cancel",
    confirmDiscard: async () => false,
    confirmUntitled: async () => false,
    ...overrides,
  };
}

describe("prepareSessionForClose", () => {
  it("closes clean or successfully saved named documents", async () => {
    const clean = await prepareSessionForClose(
      session({ isDirty: false }),
      actions(),
    );
    expect(clean.close).toBe(true);

    let persisted = 0;
    const dirty = await prepareSessionForClose(
      session(),
      actions({
        persist: async (target) => {
          persisted += 1;
          return savedOutcome(target);
        },
      }),
    );
    expect(dirty.close).toBe(true);
    expect(dirty.saved).toBe(true);
    expect(persisted).toBe(1);
  });

  it("does not silently close an external conflict without a choice", async () => {
    let persisted = 0;
    const target = session({ saveState: "external_conflict" });
    const cancelled = await prepareSessionForClose(
      target,
      actions({
        persist: async () => {
          persisted += 1;
          return savedOutcome(target);
        },
        chooseUnsavedAction: async () => "cancel",
      }),
    );
    expect(cancelled.close).toBe(false);
    expect(persisted).toBe(0);

    const overwritten = await prepareSessionForClose(
      target,
      actions({
        chooseUnsavedAction: async () => "overwrite",
      }),
    );
    expect(overwritten.close).toBe(true);
    expect(overwritten.saved).toBe(true);
  });

  it("retries a failed save and closes only after it succeeds", async () => {
    let attempts = 0;
    const target = session();
    const result = await prepareSessionForClose(
      target,
      actions({
        persist: async (current) => {
          attempts += 1;
          if (attempts === 1) {
            return {
              status: "error",
              message: "disk full",
              request: {
                key: current.key,
                path: current.path ?? "",
                content: current.content,
                encoding: current.encoding,
                eol: current.eol,
                diskSha256: current.diskSha256,
              },
            };
          }
          return savedOutcome(current);
        },
        chooseUnsavedAction: async () => "retry",
      }),
    );
    expect(result.close).toBe(true);
    expect(attempts).toBe(2);
  });

  it("requires explicit confirmation before discarding edits", async () => {
    const target = session();
    const error: SaveOutcome = {
      status: "error",
      message: "permission denied",
      request: {
        key: target.key,
        path: target.path ?? "",
        content: target.content,
        encoding: target.encoding,
        eol: target.eol,
        diskSha256: target.diskSha256,
      },
    };
    const kept = await prepareSessionForClose(
      target,
      actions({
        persist: async () => error,
        chooseUnsavedAction: async () => "discard",
        confirmDiscard: async () => false,
      }),
    );
    expect(kept.close).toBe(false);

    const discarded = await prepareSessionForClose(
      target,
      actions({
        persist: async () => error,
        chooseUnsavedAction: async () => "discard",
        confirmDiscard: async () => true,
      }),
    );
    expect(discarded.close).toBe(true);
    expect(discarded.discarded).toBe(true);
  });

  it("closes the replacement tab after Save As", async () => {
    const target = session();
    const replacement = session({
      key: "C:/notes/saved-as.md",
      path: "C:/notes/saved-as.md",
      fileName: "saved-as.md",
      isDirty: false,
      saveState: "saved",
    });
    const result = await prepareSessionForClose(
      target,
      actions({
        persist: async (current) => conflictOutcome(current),
        chooseUnsavedAction: async () => "save-as",
        saveAs: async () => replacement,
      }),
    );
    expect(result.close).toBe(true);
    expect(result.replaced).toBe(true);
    expect(result.session.key).toBe("C:/notes/saved-as.md");
  });

  it("asks before closing an untitled dirty buffer", async () => {
    const target = session({ key: "untitled:1", path: null });
    const cancelled = await prepareSessionForClose(
      target,
      actions({ confirmUntitled: async () => false }),
    );
    expect(cancelled.close).toBe(false);

    const confirmed = await prepareSessionForClose(
      target,
      actions({ confirmUntitled: async () => true }),
    );
    expect(confirmed.close).toBe(true);
    expect(confirmed.discarded).toBe(true);
  });
});

describe("prepareWindowClose", () => {
  function windowActions(
    overrides: Partial<WindowCloseActions> = {},
  ): WindowCloseActions {
    const { confirmUntitled: _confirmUntitled, ...base } = actions();
    return {
      ...base,
      confirmUntitledMany: async () => false,
      ...overrides,
    };
  }

  it("keeps the window open when untitled confirmation is cancelled", async () => {
    let persisted = 0;
    const result = await prepareWindowClose(
      [
        session({ key: "untitled:1", path: null, fileName: "未命名-1.md" }),
        session({ key: "C:/notes/a.md" }),
      ],
      windowActions({
        confirmUntitledMany: async () => false,
        persist: async (target) => {
          persisted += 1;
          return savedOutcome(target);
        },
      }),
    );
    expect(result.canClose).toBe(false);
    expect(persisted).toBe(0);
  });

  it("keeps the window open when a named save cannot be resolved", async () => {
    const result = await prepareWindowClose(
      [session({ saveState: "external_conflict" })],
      windowActions({
        chooseUnsavedAction: async (): Promise<UnsavedChoice> => "cancel",
      }),
    );
    expect(result.canClose).toBe(false);
  });

  it("allows closing after untitled confirmation and named saves succeed", async () => {
    const saved: string[] = [];
    const result = await prepareWindowClose(
      [
        session({ key: "untitled:1", path: null, fileName: "未命名-1.md" }),
        session({ key: "C:/notes/a.md" }),
      ],
      windowActions({
        confirmUntitledMany: async () => true,
        persist: async (target) => {
          saved.push(target.key);
          return savedOutcome(target);
        },
      }),
    );
    expect(result.canClose).toBe(true);
    expect(saved).toEqual(["C:/notes/a.md"]);
  });
});
