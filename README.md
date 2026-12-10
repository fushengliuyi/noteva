<p align="center"><img src="assets/logo.svg" width="96" height="96" alt="Noteva logo" /></p>

<p align="center">
  <a href="https://github.com/fushengliuyi/noteva"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-fushengliuyi%2Fnoteva-181717?logo=github" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-E2725B" /></a>
</p>

# Noteva

本地优先、编辑器优先（Sublime 式）的轻量文档编辑器：不用先选工作区，打开即可写作；第一次保存时才选择位置。`.md` 文件直接进入飞书式所见即所得预览，其余文本格式（SQL / Python / JSON / TXT…）以源码方式打开并带语法高亮；SQL、Python 也可以作为 Markdown 文档内的代码块存在。

完整第一性原理架构设计方案详见 [docs/architecture.md](docs/architecture.md)。

## 已实现功能覆盖（P0–P3）

- **编辑器优先的文件模型**：启动即得到未命名 Markdown 缓冲区，不选目录也能直接写；`Ctrl+O` 打开任意文本文件，`Ctrl+Shift+O` 打开文件夹后在侧边栏浏览全部文件；`Ctrl+S` 首次保存才弹出位置选择，未命名缓冲区保存后自动转为普通标签页。
- **多种打开你已有文档的方式**：把 `.md` 文件或整个文件夹直接拖进窗口；安装版注册 `.md` / `.markdown` 文件关联，可在资源管理器里「打开方式 → Noteva」或双击打开；也支持 `noteva.exe <文件路径>` 命令行启动。
- **最近文件与轻量侧边栏**：侧边栏默认只显示「最近打开」，打开文件夹后切换为文件树（任意扩展名，按类型着色），支持筛选、行内重命名与移入系统回收站，不再有工作空间/挂载目录概念。
- **任意文本格式可编辑**：`.md` 走所见即所得，SQL / Python / JS / HTML / CSS 等走 CodeMirror 源码编辑与高亮，其他文本以纯文本打开；同一份文件既能作为独立文档编辑，也能在 Markdown 文档里以高亮代码块存在。
- **飞书式纯所见即所得 Markdown（引擎 A）**：基于 TipTap / ProseMirror，默认隐藏 `#`、`**`、```` ``` ```` 源码标记；支持 `/` 斜杠块菜单（模糊匹配 + 最近使用置顶，`/table 4x5` 自定义尺寸）、**代码块语法高亮（SQL / Python / JS / JSON / Shell / YAML 等，光标在块内可切换语言）**、Obsidian 兼容高亮块（`> [!INFO]` / `[!WARNING]-` 等五种类型，可折叠且无损往返）、选区悬浮工具栏（标题/加粗/斜体/删除线/高亮/行内代码/超链接）、可视化表格（列对齐 `:---:` 无损往返、首行表头切换、行列增删）、可折叠 YAML Frontmatter 属性卡片、本地剪贴板图片归档至 `assets/`、智能 URL 粘贴、中文 IME 组合态安全刷出、DOMPurify XSS 净化及低干扰源码逃生视图（`Ctrl+/`）。
- **极简写作界面**：默认单栏写作——右侧大纲/同步收进一个按需打开的侧栏，顶栏只保留新建、搜索与侧栏开关，状态栏收敛为保存状态、字数、主题与「更多」菜单；左右两栏可拖拽调宽。
- **极致轻量的两层防丢**：400ms 崩溃恢复草稿（WAL）+ 1.5s 防抖原子落盘（临时文件 + `fsync` + Windows 锁重试 + 自写回声抑制 + 外部变更冲突拦截），不再生成任何版本快照或历史时间轴，也不在后台积累压缩副本。
- **全局定位、主题与对外交付**：`Ctrl+P` 文件速开、`Ctrl+Shift+F` 工作区全文检索、统一右侧文档大纲、暖纸白/护眼灰/夜间暗色三套主题、专注模式（`Ctrl+\`）与打字机模式、一键复制富文本（适配飞书/微信）、导出独立 HTML、打印/导出 PDF、编码（UTF-8 / UTF-8 BOM / GB18030）与换行符（LF / CRLF）切换及快捷键速查。
- **可选 GitHub 私有仓库同步**：默认严格零联网；按目录独立绑定，支持单仓库 Fine-grained PAT 与 GitHub Device Flow 授权、OS Keychain 安全存储凭证、已有 `.git` 共存提醒、首次上传透明预检与本地敏感凭证扫描拦截、纯 HTTPS GitHub Git Data API 批量原子同步、三方合并与无损冲突副本解决器。

## 当前验证状态

已完成并通过的自动化验证：

- `pnpm test`：20 个单元测试全部通过（Markdown 往返与 XSS 净化、YAML Frontmatter 保真、GFM 表格/任务列表/高亮序列化、Markdown/Python/SQL 大纲解析、敏感凭证扫描、三方合并与冲突副本命名）。
- `pnpm build`：TypeScript 严格类型检查零错误，Vite 生产构建成功并按引擎拆包（Tiptap / CodeMirror / 工具库独立 chunk）。
- 浏览器端到端实测（`pnpm dev` + 真实 Chromium）：未命名缓冲区启动与保存另存、打开文件夹后的任意格式文件树、`.md` 所见即所得渲染、`.sql` 源码编辑、`Ctrl+P` 文件速开、文件夹全文检索、行内重命名与回收站、GitHub PAT 授权 → 透明预检 → 绑定 → 模拟同步全链路，控制台零报错、无渲染崩溃。

- `cargo check --manifest-path src-tauri/Cargo.toml`：Rust 1.100.1（`x86_64-pc-windows-gnu`）+ MSYS2 MinGW-w64 gcc 16.2.0 下，全部 484 个依赖与本项目后端编译检查通过（`Finished dev profile in 2m 36s`），零编译错误。
- `cargo build`（debug）：桌面二进制 `noteva.exe` 链接成功。期间修复了 MinGW PE 导出序号上限导致的 cdylib 链接失败（`crate-type` 收敛为桌面所需的 `rlib`）。
- 桌面启动冒烟测试（`scripts/desktop-smoke.ps1`）：进程存活、窗口标题 `Noteva`、常驻内存约 34MB，并在 `%APPDATA%\dev.noteva.desktop\` 正确创建 `state.db`、`blobs/`、`crash-recovery/` 隔离目录。
- 桌面 WebView2 端到端测试（`scripts/desktop-e2e.mjs` 经 DevTools 协议驱动真实桌面窗口）：未命名缓冲区启动、`authorize_path` → `scan_folder_tree` 任意格式文件树、`read_path_document`（UTF-8/LF 探测）、`search_folder_text`、`preview_github_sync`、崩溃草稿写入/读取，以及「新建文件授权 → 原子写入 → 读回」保存往返，全部通过。

- `cargo build --release --features custom-protocol`：产出 32MB 独立桌面二进制。首次构建暴露出两个真实工程问题并已修复：MinGW PE 导出序号上限（`crate-type` 收敛为 `rlib`）与缺少 `custom-protocol` 特性导致 release 仍加载开发服务器（补齐 `[features]` 并在构建时启用）。
- 独立运行验证（无任何开发服务器）：release 二进制启动后 WebView2 页面地址为 `http://tauri.localhost/`，即从二进制内嵌的前端资源加载；窗口标题 `Noteva`，AppData 隔离目录与 SQLite 正确初始化；从干净状态完成全部 IPC 链路测试，工作区路径以标准 `F:\...` 形式持久化（已剥离 Windows verbatim `\\?\` 前缀）。

## 打包安装程序

NSIS 安装程序已产出：**`Noteva_0.1.0_x64-setup.exe`**（约 7.2MB，位于项目根目录；原始产物在 `src-tauri/target/release/bundle/nsis/`）。双击即可安装，安装后通过桌面/开始菜单快捷方式启动。

重新打包命令（需先准备 Rust GNU 工具链、MinGW gcc 与 NSIS，见下方“桌面端环境要求”）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop-smoke.ps1   # 构建独立二进制并冒烟测试
$env:Path = "D:\Noteva-Toolchain\nsis-official\nsis-3.08;$env:USERPROFILE\.cargo\bin;D:\msys64\mingw64\bin;" + $env:Path
pnpm tauri build    # 生成 NSIS 安装程序
```

仅剩未验证：

- 真实 GitHub 私有仓库的网络同步（浏览器预览使用内存模拟，Rust 侧已实现 Git Data API 全流程；需要用户自己的仓库与凭证授权）。

## 本地开发与校验命令

```bash
# 安装依赖
pnpm install

# 运行单元测试
pnpm test

# TypeScript 类型检查与生产构建
pnpm build

# 浏览器模式预览全部界面与双引擎交互（无需 Rust）
pnpm dev

# 生成 Tauri 应用图标
pnpm gen:icons

# 安装 Rustup 与 Visual Studio C++ Build Tools 后，校验后端并启动桌面端
cargo check --manifest-path src-tauri/Cargo.toml
pnpm tauri:dev

# 桌面端构建 + 启动冒烟测试（自动验证窗口存活后关闭）
powershell -ExecutionPolicy Bypass -File scripts\desktop-smoke.ps1
```

## 桌面端环境要求

前端构建与浏览器预览仅需 Node.js >= 20 与 pnpm。

桌面端（Tauri 2 + Rust）编译需要 Rust 工具链与 C 链接器，二选一：

1. **MSVC 方案（官方推荐）**：安装 Visual Studio C++ Build Tools（“使用 C++ 的桌面开发”工作负载）+ Rustup 稳定版（`x86_64-pc-windows-msvc`）。VS Build Tools 需要管理员权限。
2. **GNU 方案（无管理员权限可用）**：安装 Rustup 的 `x86_64-pc-windows-gnu` 工具链，并提供 MinGW-w64 的 `gcc`（例如 MSYS2 的 `mingw-w64-x86_64-gcc`）。在项目根目录创建 `.cargo/config.toml` 指向你的 gcc 路径：

```toml
[target.x86_64-pc-windows-gnu]
linker = "D:\\msys64\\mingw64\\bin\\gcc.exe"
ar = "D:\\msys64\\mingw64\\bin\\ar.exe"
```

国内网络可将 crates.io 与 rustup 切换到镜像（如 `rsproxy.cn`）。`.cargo/config.toml` 属于机器本地配置，已被 `.gitignore` 排除。

## 开源协议

本项目以 [MIT License](LICENSE) 开源，欢迎提交 Issue 与 PR。
