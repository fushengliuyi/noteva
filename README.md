<p align="center"><img src="assets/logo.svg" width="88" height="88" alt="Noteva" /></p>

<h1 align="center">Noteva</h1>

<p align="center"><strong>打开即写的本地 Markdown 编辑器</strong></p>

<p align="center">
  <a href="https://github.com/fushengliuyi/noteva/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/fushengliuyi/noteva?color=E2725B" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-E2725B" /></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-202A33" />
  <img alt="Built with Tauri 2 + React" src="https://img.shields.io/badge/Tauri%202-React-202A33" />
</p>

<p align="center"><img src="assets/screenshot.png" alt="Noteva 界面截图" width="100%" /></p>

Noteva 是一个编辑器优先的本地文档工具：不用先创建工作区，启动即可开始写作；Markdown 始终以最终样式呈现，第一次保存时才选择存放位置。基于 Tauri 2、React 与 TipTap 构建，安装包约 7 MB，默认不联网。

## 特性

- **打开即写**：启动就是空白文档。`Ctrl+O` 打开任意文本文件，`Ctrl+Shift+O` 打开文件夹，也可以把文件或文件夹直接拖进窗口。
- **Markdown 所见即所得**：标题、粗体、表格、任务清单、代码高亮、提示块与 YAML Frontmatter，编辑时看不到 `#`、`**` 这类标记。
- **任意文本文件**：SQL、Python、JSON、JavaScript 等以源码方式打开，带语法高亮。
- **轻量写作界面**：单栏布局，大纲与同步按需打开，支持专注模式和打字机模式。
- **本地优先**：文件原样保存在你选择的位置，原子写入与崩溃草稿双重防丢。
- **可选 GitHub 同步**：按文件夹独立开启，默认严格零联网。

## 下载

前往 [Releases](https://github.com/fushengliuyi/noteva/releases/latest) 下载 Windows 安装包，双击安装即可。

安装包未签名，SmartScreen 提示时选择「更多信息 → 仍要运行」。

## 开发

需要 Node.js 20+ 与 pnpm：

```bash
pnpm install
pnpm dev      # 浏览器预览
pnpm test     # 单元测试
pnpm build    # 类型检查 + 生产构建
```

桌面端还需要 Rust 工具链与 C 链接器（MSVC 或 MinGW-w64）：

```bash
pnpm tauri:dev
pnpm tauri build
```

## 技术栈

Tauri 2 · React · TipTap / ProseMirror · CodeMirror 6 · Rust

## 开源协议

本项目以 [MIT License](LICENSE) 开源，欢迎提交 Issue 与 PR。