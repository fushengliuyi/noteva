import type { DocumentSession } from "../types/document";
import {
  BROKEN_SYMLINK_MESSAGE,
  isBrokenSymlinkError,
} from "./symlinkPresentation";

export interface SaveSnapshot {
  key: string;
  path: string;
  content: string;
  encoding: DocumentSession["encoding"];
  eol: DocumentSession["eol"];
  diskSha256: string;
}

export interface SaveCompletion {
  sha256: string;
  sizeBytes: number;
  modifiedMs: number;
  createdMs: number;
}

export type SaveFailure =
  | { status: "conflict"; message: string }
  | { status: "error"; message: string };

export type SaveOutcome =
  | ({ status: "saved"; savedAt: number; request: SaveSnapshot } & SaveCompletion)
  | (SaveFailure & { request: SaveSnapshot })
  | {
      status: "skipped";
      reason: "clean" | "untitled";
      request: SaveSnapshot | null;
    };

export interface SaveCoordinatorDeps {
  execute: (
    request: SaveSnapshot,
    expectedDiskSha256: string | undefined,
  ) => Promise<SaveCompletion>;
  onStart: (request: SaveSnapshot) => void;
  onSaved: (
    request: SaveSnapshot,
    completion: SaveCompletion,
    hasPending: boolean,
  ) => void;
  onFailed: (
    request: SaveSnapshot,
    failure: SaveFailure,
    hasPending: boolean,
  ) => void;
  onSavingChange: (pathKey: string, saving: boolean) => void;
}

interface PendingSave {
  request: SaveSnapshot;
  forceOverwrite: boolean;
  waiters: Array<(outcome: SaveOutcome) => void>;
}

function pathKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

export function snapshotForSave(session: DocumentSession): SaveSnapshot {
  return {
    key: session.key,
    path: session.path ?? "",
    content: session.content,
    encoding: session.encoding,
    eol: session.eol,
    diskSha256: session.diskSha256,
  };
}

export function classifySaveError(err: unknown): SaveFailure {
  const raw = err as { code?: string; message?: string } | null;
  const message = isBrokenSymlinkError(err)
    ? BROKEN_SYMLINK_MESSAGE
    : raw?.message ?? (err instanceof Error ? err.message : "保存失败") ?? "保存失败";
  if (raw?.code === "EXTERNAL_CONFLICT") {
    return { status: "conflict", message };
  }
  return { status: "error", message: message || "保存失败" };
}

class PathSaveQueue {
  private running = false;
  private pending: PendingSave | null = null;

  constructor(
    private readonly key: string,
    private readonly deps: SaveCoordinatorDeps,
  ) {}

  enqueue(request: SaveSnapshot, forceOverwrite: boolean): Promise<SaveOutcome> {
    if (this.running) {
      if (this.pending) {
        // Coalesce every request that arrived while a save was in flight into
        // the latest snapshot; all those callers wait for that snapshot.
        this.pending.request = request;
        this.pending.forceOverwrite = forceOverwrite;
        return new Promise((resolve) => this.pending!.waiters.push(resolve));
      }
      const waiters: PendingSave["waiters"] = [];
      const promise = new Promise<SaveOutcome>((resolve) => waiters.push(resolve));
      this.pending = { request, forceOverwrite, waiters };
      return promise;
    }

    this.running = true;
    const waiters: PendingSave["waiters"] = [];
    const promise = new Promise<SaveOutcome>((resolve) => waiters.push(resolve));
    void this.run({ request, forceOverwrite, waiters });
    return promise;
  }

  private async run(initial: PendingSave): Promise<void> {
    this.deps.onSavingChange(this.key, true);
    let current: PendingSave | null = initial;
    try {
      while (current) {
        const request = current.request;
        this.deps.onStart(request);
        const expected = current.forceOverwrite
          ? undefined
          : request.diskSha256 || undefined;
        try {
          const completion = await this.deps.execute(request, expected);
          const hasPending = this.pending !== null;
          if (this.pending && !this.pending.forceOverwrite) {
            this.pending.request = {
              ...this.pending.request,
              diskSha256: completion.sha256,
            };
          }
          this.deps.onSaved(request, completion, hasPending);
          const outcome: SaveOutcome = {
            status: "saved",
            ...completion,
            savedAt: Date.now(),
            request,
          };
          for (const resolve of current.waiters) resolve(outcome);
        } catch (err) {
          const failure = classifySaveError(err);
          const hasPending = this.pending !== null;
          this.deps.onFailed(request, failure, hasPending);
          const outcome: SaveOutcome = { ...failure, request };
          for (const resolve of current.waiters) resolve(outcome);
        }

        current = this.pending;
        this.pending = null;
      }
    } finally {
      this.running = false;
      this.deps.onSavingChange(this.key, false);
    }
  }
}

export class SaveCoordinator {
  private readonly queues = new Map<string, PathSaveQueue>();

  constructor(private readonly deps: SaveCoordinatorDeps) {}

  save(
    target: DocumentSession,
    options?: { forceOverwrite?: boolean },
  ): Promise<SaveOutcome> {
    if (!target.path) {
      return Promise.resolve({
        status: "skipped",
        reason: "untitled",
        request: null,
      });
    }
    if (!target.isDirty && !options?.forceOverwrite) {
      return Promise.resolve({
        status: "skipped",
        reason: "clean",
        request: null,
      });
    }
    const key = pathKey(target.path);
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new PathSaveQueue(key, this.deps);
      this.queues.set(key, queue);
    }
    return queue.enqueue(snapshotForSave(target), options?.forceOverwrite ?? false);
  }
}
