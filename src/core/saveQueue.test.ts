import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import {
  SaveCoordinator,
  type SaveCompletion,
  type SaveFailure,
  type SaveSnapshot,
} from "./saveQueue";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
    content: "",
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

function setup() {
  const calls: Array<{
    request: SaveSnapshot;
    expected: string | undefined;
    deferred: Deferred<SaveCompletion>;
  }> = [];
  const saved: Array<{
    request: SaveSnapshot;
    completion: SaveCompletion;
    hasPending: boolean;
  }> = [];
  const failed: Array<{
    request: SaveSnapshot;
    failure: SaveFailure;
    hasPending: boolean;
  }> = [];
  const saving: Array<{ pathKey: string; saving: boolean }> = [];
  const coordinator = new SaveCoordinator({
    execute: (request, expected) => {
      const next = deferred<SaveCompletion>();
      calls.push({ request, expected, deferred: next });
      return next.promise;
    },
    onStart: () => {},
    onSaved: (request, completion, hasPending) =>
      saved.push({ request, completion, hasPending }),
    onFailed: (request, failure, hasPending) =>
      failed.push({ request, failure, hasPending }),
    onSavingChange: (pathKey, isSaving) =>
      saving.push({ pathKey, saving: isSaving }),
  });
  return { coordinator, calls, saved, failed, saving };
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SaveCoordinator", () => {
  it("keeps one save in flight per path and coalesces to the latest snapshot", async () => {
    const { coordinator, calls, saved, failed, saving } = setup();

    const first = coordinator.save(session({ content: "A" }));
    const second = coordinator.save(session({ content: "B" }));
    const third = coordinator.save(session({ content: "C" }));

    expect(calls).toHaveLength(1);
    expect(calls[0].request.content).toBe("A");
    expect(calls[0].expected).toBe("base-sha");
    expect(saving).toEqual([{ pathKey: "c:/notes/a.md", saving: true }]);

    calls[0].deferred.resolve({
      sha256: "sha-A",
      sizeBytes: 1,
      modifiedMs: 10,
      createdMs: 5,
    });
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[1].request.content).toBe("C");
    expect(calls[1].expected).toBe("sha-A");
    expect(saving).toHaveLength(1);

    calls[1].deferred.resolve({
      sha256: "sha-C",
      sizeBytes: 3,
      modifiedMs: 20,
      createdMs: 15,
    });
    const [firstOutcome, secondOutcome, thirdOutcome] = await Promise.all([
      first,
      second,
      third,
    ]);

    expect(firstOutcome.status).toBe("saved");
    expect(secondOutcome.status).toBe("saved");
    expect(thirdOutcome.status).toBe("saved");
    if (firstOutcome.status === "saved") {
      expect(firstOutcome.sha256).toBe("sha-A");
    }
    if (thirdOutcome.status === "saved") {
      expect(thirdOutcome.sha256).toBe("sha-C");
    }
    expect(saved).toHaveLength(2);
    expect(saved[0].hasPending).toBe(true);
    expect(saved[1].hasPending).toBe(false);
    expect(failed).toHaveLength(0);
    expect(saving).toEqual([
      { pathKey: "c:/notes/a.md", saving: true },
      { pathKey: "c:/notes/a.md", saving: false },
    ]);
  });

  it("isolates different paths and accepts out-of-order IPC completion", async () => {
    const { coordinator, calls, saving } = setup();
    const pathA = session({ path: "C:/notes/a.md", content: "A" });
    const pathB = session({ path: "C:/notes/b.md", content: "B" });

    const first = coordinator.save(pathA);
    const second = coordinator.save(pathB);
    expect(calls).toHaveLength(2);
    expect(calls[0].request.path).toBe("C:/notes/a.md");
    expect(calls[1].request.path).toBe("C:/notes/b.md");

    calls[1].deferred.resolve({
      sha256: "sha-B",
      sizeBytes: 2,
      modifiedMs: 2,
      createdMs: 2,
    });
    await flushMicrotasks();
    calls[0].deferred.resolve({
      sha256: "sha-A",
      sizeBytes: 1,
      modifiedMs: 1,
      createdMs: 1,
    });

    const [outcomeA, outcomeB] = await Promise.all([first, second]);
    expect(outcomeA.status).toBe("saved");
    expect(outcomeB.status).toBe("saved");
    expect(saving).toEqual([
      { pathKey: "c:/notes/a.md", saving: true },
      { pathKey: "c:/notes/b.md", saving: true },
      { pathKey: "c:/notes/b.md", saving: false },
      { pathKey: "c:/notes/a.md", saving: false },
    ]);
  });

  it("reports EXTERNAL_CONFLICT and continues with a pending force overwrite", async () => {
    const { coordinator, calls, failed, saved } = setup();

    const first = coordinator.save(session({ content: "A" }));
    const overwrite = coordinator.save(session({ content: "B" }), {
      forceOverwrite: true,
    });
    calls[0].deferred.reject({
      code: "EXTERNAL_CONFLICT",
      message: "disk changed",
    });
    await flushMicrotasks();

    expect(failed).toHaveLength(1);
    expect(failed[0].failure.status).toBe("conflict");
    expect(failed[0].failure.message).toBe("disk changed");
    expect(calls).toHaveLength(2);
    expect(calls[1].request.content).toBe("B");
    expect(calls[1].expected).toBeUndefined();

    calls[1].deferred.resolve({
      sha256: "sha-B",
      sizeBytes: 2,
      modifiedMs: 2,
      createdMs: 2,
    });
    const [firstOutcome, overwriteOutcome] = await Promise.all([
      first,
      overwrite,
    ]);
    expect(firstOutcome.status).toBe("conflict");
    expect(overwriteOutcome.status).toBe("saved");
    expect(saved).toHaveLength(1);
  });

  it("reports errors without claiming a save and clears the saving marker", async () => {
    const { coordinator, calls, saved, failed, saving } = setup();
    const pending = coordinator.save(session({ content: "A" }));
    calls[0].deferred.reject(new Error("disk full"));
    const outcome = await pending;

    expect(outcome.status).toBe("error");
    if (outcome.status === "error") {
      expect(outcome.message).toBe("disk full");
    }
    expect(saved).toHaveLength(0);
    expect(failed).toHaveLength(1);
    expect(saving).toEqual([
      { pathKey: "c:/notes/a.md", saving: true },
      { pathKey: "c:/notes/a.md", saving: false },
    ]);
  });

  it("skips clean and untitled buffers without calling IPC", async () => {
    const { coordinator, calls } = setup();
    const clean = await coordinator.save(
      session({ path: "C:/notes/a.md", isDirty: false }),
    );
    const untitled = await coordinator.save(
      session({ path: null, key: "untitled:1" }),
    );

    expect(clean).toEqual({
      status: "skipped",
      reason: "clean",
      request: null,
    });
    expect(untitled).toEqual({
      status: "skipped",
      reason: "untitled",
      request: null,
    });
    expect(calls).toHaveLength(0);
  });

  it("maps a BROKEN_SYMLINK rejection to the friendly Chinese message", async () => {
    const { coordinator, calls, failed } = setup();
    const pending = coordinator.save(session({ content: "A" }));
    calls[0].deferred.reject({
      code: "BROKEN_SYMLINK",
      message: "Symlink target does not exist: C:/notes/a.md",
      diskSha256: null,
    });
    const outcome = await pending;

    expect(outcome.status).toBe("error");
    if (outcome.status === "error") {
      expect(outcome.message).toBe("链接目标已不存在");
    }
    expect(failed[0].failure).toEqual({
      status: "error",
      message: "链接目标已不存在",
    });
  });
});
