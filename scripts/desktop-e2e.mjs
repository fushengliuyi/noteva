// Drives the real Tauri desktop WebView through the WebView2 DevTools protocol:
// verifies the React UI rendered and exercises the path-based IPC bridge end-to-end
// (authorize → read → search → sync preview → crash draft → save round-trip).
//
// Usage: node scripts/desktop-e2e.mjs [devtoolsPort]

import os from "node:os";
import path from "node:path";

const port = Number(process.argv[2] ?? 9333);
const docsRootLiteral = JSON.stringify(path.resolve(process.cwd(), "docs"));
// Outside every session grant and outside the recent list: must be refused.
const outsideLiteral = JSON.stringify(
  path.join(os.tmpdir(), `noteva-e2e-outside-${Date.now()}.md`),
);

async function getPageTarget() {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  if (!res.ok) throw new Error(`DevTools endpoint HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("No page target found in WebView2 DevTools listing");
  return page;
}

function evaluate(wsUrl, expression, id) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("DevTools evaluate timed out"));
    }, 25000);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          },
        }),
      );
    };

    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) {
        reject(new Error(JSON.stringify(msg.error)));
        return;
      }
      if (msg.result?.exceptionDetails) {
        reject(
          new Error(
            msg.result.exceptionDetails.exception?.description ??
              msg.result.exceptionDetails.text,
          ),
        );
        return;
      }
      resolve(msg.result?.result?.value);
    };

    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error: ${err?.message ?? "unknown"}`));
    };
  });
}

const EXPRESSION = `
(async () => {
  const out = {};
  try {
    out.documentTitle = document.title;
    out.hasRoot = !!document.getElementById('root');
    out.statusBar = document.querySelector('.status-bar')?.textContent?.slice(0, 60) ?? null;
    out.sidebarHead = document.querySelector('.sidebar-head-name')?.textContent ?? null;
    out.untitledTab = document.querySelector('.tab-item .tab-title')?.textContent ?? null;

    const invoke = window.__TAURI_INTERNALS__?.invoke;
    out.hasTauriInvoke = typeof invoke === 'function';
    if (out.hasTauriInvoke) {
      out.initialRecent = (await invoke('list_recent_files')).length;

      // The app must be launched with the docs folder as an argument
      // (noteva.exe <docs>), which grants it before the UI mounts.
      const docsRoot = ${docsRootLiteral};
      const folder = await invoke('authorize_path', { path: docsRoot });
      out.folder = { isDir: folder.isDir, name: folder.name };

      // The tightened trust model: a path that is neither granted this session
      // nor a recent entry must be refused, no matter what the frontend asks.
      try {
        await invoke('authorize_path', { path: ${outsideLiteral} });
        out.outsideRefused = false;
      } catch {
        out.outsideRefused = true;
      }

      const tree = await invoke('scan_folder_tree', { rootPath: docsRoot });
      out.treeFiles = tree.length;

      const doc = await invoke('read_path_document', { path: docsRoot + '/architecture.md' });
      out.doc = {
        sha256: doc.sha256.slice(0, 12),
        encoding: doc.encoding,
        eol: doc.eol,
        sizeBytes: doc.sizeBytes,
        startsWith: doc.content.slice(0, 24),
        modifiedMsPositive: doc.modifiedMs > 0,
      };

      out.historyPanelRemoved = !Array.from(document.querySelectorAll('.drawer-tabs button')).some((b) => b.textContent === '历史');

      const search = await invoke('search_folder_text', { rootPath: docsRoot, query: 'Noteva' });
      out.searchHits = search.length;

      await invoke('write_path_crash_draft', {
        path: docsRoot + '/architecture.md',
        content: 'desktop e2e draft',
        baseDiskSha256: doc.sha256,
      });
      out.crashDrafts = (await invoke('list_path_crash_drafts')).length;
      await invoke('clear_path_crash_draft', { path: docsRoot + '/architecture.md' });

      // Save-as target: a new file inside the granted folder is writable
      // without a separate grant; new folders can only be trusted via the
      // save dialog. Write atomically, then read it back.
      const tmpPath = docsRoot + '/.noteva-e2e-tmp.md';
      const written = await invoke('write_path_document', {
        path: tmpPath,
        content: '# e2e\\n\\nroundtrip',
        eol: 'lf',
        encoding: 'utf-8',
        expectedDiskSha256: null,
      });
      const round = await invoke('read_path_document', { path: tmpPath });
      out.writeRoundTrip = {
        bytes: written.sizeBytes,
        ok: round.content === '# e2e\\n\\nroundtrip',
      };

      // External-change fingerprint: mtime/size only, and a deleted file must
      // report exists:false so the UI can keep its buffer instead of erroring.
      const fingerprint = await invoke('path_disk_fingerprint', { path: tmpPath });
      out.fingerprint = {
        exists: fingerprint.exists,
        hasModifiedMs: fingerprint.modifiedMs > 0,
        sizeBytes: fingerprint.sizeBytes,
      };
      await invoke('trash_path', { path: tmpPath });
      const afterTrash = await invoke('path_disk_fingerprint', { path: tmpPath });
      out.deletedFingerprint = afterTrash.exists === false;
    }
  } catch (err) {
    out.error = String(err?.message ?? err);
  }
  return out;
})()
`;

const target = await getPageTarget();
console.log(`[e2e] target: ${target.title} ${target.url}`);
const result = await evaluate(target.webSocketDebuggerUrl, EXPRESSION, 1);
console.log(JSON.stringify(result, null, 2));

const failed =
  !result ||
  result.error ||
  result.hasTauriInvoke !== true ||
  !String(result.documentTitle ?? "").includes("Noteva") ||
  !result.doc ||
  result.doc.sizeBytes <= 0 ||
  result.doc.modifiedMsPositive !== true ||
  result.historyPanelRemoved !== true ||
  !result.folder?.isDir ||
  result.outsideRefused !== true ||
  !(result.treeFiles > 0) ||
  !(result.crashDrafts > 0) ||
  !result.writeRoundTrip?.ok ||
  result.fingerprint?.exists !== true ||
  result.fingerprint?.hasModifiedMs !== true ||
  result.deletedFingerprint !== true;

if (failed) {
  console.error("[e2e] FAILED");
  process.exit(1);
}
console.log("[e2e] PASSED");
