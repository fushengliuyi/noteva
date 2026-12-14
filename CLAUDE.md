# CLAUDE.md — Noteva Engineering Guide

## Architecture & Invariants

Reference [docs/architecture.md](docs/architecture.md) for the full design specification. Preserve these core invariants across all changes:

1. **Filesystem is the Single Source of Truth**: Never write hidden config/database/sync metadata directories into the user's files or folders. All Noteva internal data (`config.json`, `state.db`, `blobs/`, `crash-recovery/`) lives strictly in OS AppData.
2. **Editor-first, Sublime-like file model**:
   - No workspace/folder is required to start. The app boots with an untitled markdown buffer; `Ctrl+N` opens more, `Ctrl+O` opens any text file, `Ctrl+Shift+O` optionally opens a folder as a file tree. Saving an untitled buffer prompts for a location (`Ctrl+Shift+S` = save as).
  - Files and folders can be dragged onto the window, and `noteva.exe <path>` / Explorer "Open with Noteva" opens a path directly (command-line paths are granted before the UI mounts). The NSIS installer registers `.md` / `.markdown` associations.
   - `.md` / `.markdown` files open in ProseMirror / TipTap pure WYSIWYG (no raw `#`, `**`, or fence markers shown in default editing mode). Other text files open in CodeMirror source mode with highlighting when a grammar exists. Never trigger serialize/write-back on read-only opens (`isDirty === false`).
   - CodeMirror 6 is the Markdown *source view* and the editor for non-markdown files; it carries no language toolbar.
3. **Zero Network by Default**: Never add silent telemetry, cloud sync, or any network call that touches user documents. The GitHub sync feature was removed from the product; do not reintroduce it without an explicit request.
4. **Session Path Allow-list**: Every Rust filesystem IPC command MUST validate target paths through `allowed::AllowedPaths::ensure` before reading or writing. Paths are granted only by explicit user action (OS open/save dialog, recent list, opened folder tree); never infer broad filesystem access.
5. **Atomic Writes**: Never truncate-overwrite user files directly; use `fs::atomic::write_file_atomic` (temp file -> `sync_all` -> rename with Windows retry).
6. **Thread-Safe AppData Store**: `AppDb` wraps `rusqlite::Connection` in a `Mutex` so `&AppDb` is `Send` and can be shared across async sync tasks. Never hold a DB guard across an `.await`; use the `*_conn` internal helpers inside a single locked scope.
7. **Light chrome by default**: the right panel starts closed; secondary document actions (encoding, EOL, export, print, typewriter, focus, shortcuts) live in the status-bar overflow menu. Avoid adding new always-visible toolbars.
8. **No TipTap DOM-Moving Widgets**: The floating selection toolbar and slash menu are custom React portals rendered to `document.body`. Do not reintroduce tippy-based widgets as siblings of `EditorContent`, because tippy moves nodes out from under React and causes `insertBefore`/`removeChild` reconciliation crashes.

## Project Commands

- `pnpm install` — install frontend dependencies
- `pnpm dev` — start Vite dev server (supports browser preview via in-memory mock bridge when outside Tauri)
- `pnpm test` — run Vitest unit tests
- `pnpm typecheck` — run `tsc --noEmit`
- `pnpm build` — build frontend bundle (`dist/`)
- `pnpm gen:icons` — regenerate Tauri RGBA app icons
- `pnpm release:notes check` — verify `CHANGELOG.md` has itemized notes for the current package version (the release workflow refuses to build without them)
- `pnpm tauri:dev` — run Tauri 2 desktop app (requires Rustup + MSVC Build Tools on Windows)
- `cargo check --manifest-path src-tauri/Cargo.toml` — typecheck Rust backend
- `cargo build --release --features custom-protocol --manifest-path src-tauri/Cargo.toml` — standalone desktop binary with embedded frontend assets (no dev server needed)
- `pnpm tauri build` — produce the NSIS installer (`src-tauri/target/release/bundle/nsis/*-setup.exe`). Needs official NSIS on PATH (`D:\Noteva-Toolchain\nsis-official\nsis-3.08`); MSYS2's `mingw-w64-x86_64-nsis` lacks the x86 stub and Tauri's own NSIS zip lacks `Include/Win/RestartManager.nsh`, so this machine uses the official zip patched with that one include. Updater artifacts are signed, so set `TAURI_SIGNING_PRIVATE_KEY` to the key file before bundling (see [docs/releasing.md](docs/releasing.md)).
- `node scripts/desktop-e2e.mjs <devtoolsPort>` — drive the real desktop WebView through WebView2 DevTools and verify the Rust IPC chain (requires launching the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>`)
- `powershell -ExecutionPolicy Bypass -File scripts\desktop-smoke.ps1` — build the standalone release binary and run an automated launch smoke test (window must stay alive for 6s)

## Release Notes

Every version bump must add an itemized section to `CHANGELOG.md` (`## [x.y.z] - YYYY-MM-DD`, grouped as 新增 / 改进 / 修复 / 移除). The release workflow extracts that section as the GitHub Release body and the updater manifest's `notes`, and fails before building when it is missing — never tag a release without it. See [docs/releasing.md](docs/releasing.md).

## Desktop Toolchain on This Machine (GNU, no admin)

This machine has no administrator rights, so Tauri's usual MSVC path is unavailable. The desktop backend builds with the GNU toolchain instead:

- Rust: `stable-x86_64-pc-windows-gnu` at `%USERPROFILE%\.cargo` (mirror: rsproxy.cn).
- C toolchain: MSYS2 MinGW-w64 gcc 16 at `D:\msys64\mingw64\bin`.
- Machine-local `.cargo/config.toml` (gitignored) points `linker`/`ar`/`CC`/`AR` at MinGW and replaces crates.io with the rsproxy sparse index.
- Before any cargo/tauri command, put both toolchains on PATH: `export PATH="$HOME/.cargo/bin:/d/msys64/mingw64/bin:$PATH"`.

## Browser E2E Hook

In `vite dev` only, `MarkdownEditor` exposes `window.__notevaEditor` (guarded by `import.meta.env.DEV`) so automated Chromium tests can drive slash commands, table insertion, and selection formatting deterministically. It is stripped from production builds.
