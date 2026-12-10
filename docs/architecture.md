# Noteva 软件架构与产品设计方案

本文档从第一性原理出发，定义本地优先桌面文档编辑器 Noteva 的产品定位、交互流程、系统架构、数据模型、自动保存与历史版本机制、可选 GitHub 私有仓库同步方案、异常安全策略及分阶段实施路线图。

> **实现现状（2026-12-10 更新）**：产品已从“工作空间优先”调整为“编辑器优先”（参考 Sublime Text）。启动即得到未命名 Markdown 缓冲区，不需要先选择目录；`Ctrl+O` 可打开任意文本文件，`Ctrl+Shift+O` 才把文件夹作为文件树挂到侧边栏；首次 `Ctrl+S` 时才弹出保存位置。`.md` 进入所见即所得，其余文本格式进入 CodeMirror 源码编辑。安全性由会话级路径白名单（`allowed::AllowedPaths`）保证：只有用户通过系统对话框、最近文件或已打开文件树显式选择过的路径才允许读写。版本快照/本地历史时间轴已按“极致轻量”要求移除，保存只做原子落盘与崩溃草稿；下文关于“工作空间”和“历史快照”的描述保留为早期设计基线，当前实现以本节与 `CLAUDE.md` 为准。

## 1. 第一性原理与底层架构公理

### 公理一：文件系统即唯一事实来源

用户硬盘上现有的目录结构与纯文本文件（`.md`、`.txt`、`.sql`、`.py`）是唯一权威状态。软件不得锁死格式、不得擅自改造目录结构，也不得向用户工作区注入任何隐藏元数据目录（如 `.noteva/`）。全部应用配置、最近目录、历史快照与同步基线统一隔离存放在操作系统的应用数据目录（AppData）中，确保用户随时使用 VS Code、Git、Python 或任何文本工具打开该目录时，目录始终保持洁净与完全兼容。

### 公理二：存储格式与编辑呈现彻底解耦

Markdown 的目标体验是类似飞书文档的纯所见即所得：支持标准 Markdown 快捷语法输入，但在正常编辑界面中不暴露 `#`、`**`、```` ``` ```` 等源码标记，而是通过结构化富文本块模型、输入规则即时转化、斜杠指令菜单与选区悬浮工具条完成编辑。相对地，`.sql` 与 `.py` 属于严格依赖缩进、行号与词法结构的代码文件，不能交由富文本引擎处理。因此底层必须采用双引擎统一文档宿主架构：引擎 A（ProseMirror / TipTap）专职承载 `.md` 富文本编辑与保真往返序列化，引擎 B（CodeMirror 6）专职承载 `.sql`、`.py` 与 `.txt` 的高亮、折叠与轻量编辑。

### 公理三：默认零联网与按目录最小信任边界

默认状态下数据完全本地化，软件对用户文档内容、目录名与文件名执行零网络外发。云同步能力严格作为工作区级可选能力，仅当用户显式对某个指定目录完成授权与绑定预检后，才针对该目录的受控文件集合建立同步通道。

### 桌面端技术基座

项目采用 Tauri 2 + Rust 后端 + React + TypeScript + Vite 前端架构。Rust 核心层负责工作区白名单安全守卫、原子文件读写、OS 级文件监听、嵌入式 SQLite 存储、系统密钥链存取与原生 HTTPS GitHub 同步；前端与后端通过强类型 IPC 契约通信，解耦界面层与宿主机能力。

## 2. 产品定位

Noteva 定位为面向技术从业者、数据分析师与高频知识工作者的本地目录优先文档工作台，弥合“纯写作工具无法顺手读写同目录 `.sql`/`.py` 脚本”与“重型 IDE 写长文缺乏沉浸感”之间的体验断层。

| 维度 | 传统 Typora | 飞书文档 | Obsidian | VS Code | Noteva |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 数据归属 | 本地目录 | 云端专有存储 | 本地目录（含 `.obsidian`） | 本地目录 | 纯净本地目录，元数据隔离在 AppData |
| Markdown 体验 | 混合实时预览（光标处露源码） | 纯富文本块编辑，零源码标记 | 混合实时预览，偏双链卡片 | 源码编辑 + 分栏预览 | 飞书式纯所见即所得，默认不露标记 |
| `.sql` / `.py` 支持 | 仅纯文本或不支持 | 仅代码块片段 | 依赖第三方插件 | 完整 IDE（重型） | 原生语法高亮、折叠与可读性优化 |
| 多目录切换 | 偏慢 | 无本地目录概念 | Vault 切换偏重 | 工作区配置偏重 | 秒级切换最近目录，记忆上下文 |
| 同步机制 | 无内置同步 | 强绑定云端 | 付费同步或手配插件 | 手动 Git 命令 | 默认零联网，按目录一键绑定 GitHub 私有库 |

### 明确不做清单（Non-Goals）

为防止产品膨胀，Noteva 明确不做内置终端、代码执行器、LSP 自动补全与断点调试；不做多人实时协同编辑、评论批注与云端权限系统；不做重型知识图谱、Dataview 数据库与复杂插件市场。

## 3. 核心交互流程

界面采用极简三栏按需展开布局：左侧为目录切换器与文件树，中间为多标签主画布，右侧为按需呼出的文档大纲、本地历史时间轴与同步面板。

```text
+-----------------------------------------------------------------------+
| [目录切换器 v]   [Tab1: 需求方案.md] [Tab2: query.sql]    [大纲][历史][同步] |
+-------------------+-----------------------------------+---------------+
| 文件树 (过滤/新建) |                                   | (可折叠右栏)   |
| v docs/           |  需求架构设计方案                  | 大纲 / 符号    |
|   * 需求方案.md    |                                   | - 一、背景     |
|   - notes.txt     |  [+][::] 在此处输入正文，或键入 /   | - 二、数据流   |
| v scripts/        |          插入标题、表格、代码块...  |               |
|   - query.sql     |                                   | 或 历史时间轴  |
|   - clean.py      |  +-----------------------------+  | 或 同步状态    |
|                   |  | SQL 代码块 (高亮/复制/语言) |  |               |
| [仅本地模式]       |  +-----------------------------+  |               |
+-------------------+-----------------------------------+---------------+
| 底部状态栏: UTF-8 | LF | 字数/行数 | 已自动保存 14:22 | 源码视图开关(低干扰)  |
+-----------------------------------------------------------------------+
```

### 冷启动与最近目录切换

首次启动展示欢迎页并明确承诺默认本地零上传。选择目录后扫描文件树并持久化工作区 UI 上下文（展开节点、已开标签、激活文件、滚动位置）。通过顶部目录切换器或快捷键快速检索、置顶与秒级切换最近目录，切换前自动刷盘当前脏文档并清理旧目录监听器。

### Markdown 飞书式所见即所得交互

正文排版居中、阅读宽度舒适，全程隐藏原始 Markdown 标记符号。输入 `# `、`- `、`1. `、`[] `、`> `、`---`、```` ```lang ```` 以及行内 `**粗体**`、`*斜体*`、`` `代码` ``、`~~删除~~` 时即时消费标记并转换为结构化节点；紧随转换按下 `Backspace` 或 `Ctrl+Z` 优先撤回转换。同时提供 `/` 斜杠块菜单、块左侧拖拽手柄、可视化表格编辑与选区悬浮工具条。底部保留低干扰的“源码检查视图”逃生舱，YAML Frontmatter 以可折叠顶部属性卡片呈现，未识别语法块以透传节点无损保留。

### `.sql`、`.py` 与 `.txt` 编辑交互

`.sql` 与 `.py` 自动路由至 CodeMirror 6，提供语法高亮、行号、当前行高亮、括号匹配、语法树代码折叠、缩进参考线、SQL 方言切换与一键美化、Python 函数/类符号大纲跳转。`.txt` 复用同一纯文本引擎但启用隐藏行号的舒适散文排版模式，保持字符绝对零改写。

## 4. 功能模块划分

```text
+-----------------------------------------------------------------------------+
|                        交互呈现层 (Frontend UI / WebView)                     |
|  [工作区与目录切换]  [文件树与标签页]  [大纲/搜索/历史抽屉]  [同步引导与冲突视图]   |
+-------------------------------------+---------------------------------------+
                                      |
+-------------------------------------v---------------------------------------+
|                     统一文档宿主层 (Unified Editor Host)                      |
|  EditorAdapter 统一协议: load / serialize / isDirty / outline / find / scroll |
|  +-------------------------------+     +---------------------------------+  |
|  | 引擎 A: Markdown 富文本引擎     |     | 引擎 B: 代码与纯文本引擎          |  |
|  | (ProseMirror/TipTap + Remark) |     | (CodeMirror 6 + Lezer SQL/Py)   |  |
|  +-------------------------------+     +---------------------------------+  |
+-------------------------------------+---------------------------------------+
                              Tauri IPC 强类型命令边界
+-------------------------------------v---------------------------------------+
|                       本地核心服务层 (Tauri Rust Core)                        |
|  [工作区授权守卫]  [原子文件I/O与编码识别]  [FS Watcher与回声抑制]              |
|  [崩溃恢复WAL]    [内容寻址历史快照引擎]   [轻量多线程全文搜索]                 |
|  [OS Keychain 凭证库]                     [AppData SQLite 元数据存储]         |
+-------------------------------------+---------------------------------------+
                                      | (仅当当前目录显式启用同步时激活)
+-------------------------------------v---------------------------------------+
|                    可选云同步层 (GitHub Sync Worker)                          |
|  [GitHub App OAuth/Device授权] [忽略规则与敏感扫描] [Git Data API 增量引擎]    |
|  [三方合并器 Base/Local/Remote] [同步队列与状态机]                             |
+-----------------------------------------------------------------------------+
```

## 5. 数据模型与本地文件管理策略

### 存储隔离目录结构

```text
%APPDATA%/Noteva/  (macOS: ~/Library/Application Support/Noteva/)
├── config.json                  # 全局外观、字体、快捷键、保存间隔偏好
├── state.db                     # SQLite 主库（WAL 模式）
├── blobs/                       # 内容寻址快照体（SHA-256 分桶 + zstd 压缩）
└── crash-recovery/              # 崩溃保护临时草稿（落盘后自动清理）
```

### SQLite 核心数据表

```sql
CREATE TABLE workspaces (
    id                TEXT PRIMARY KEY,
    root_path         TEXT UNIQUE NOT NULL,
    display_name      TEXT NOT NULL,
    pinned            INTEGER DEFAULT 0,
    last_opened_at    INTEGER NOT NULL,
    ui_state_json     TEXT NOT NULL,
    sync_mode         TEXT DEFAULT 'local_only'
);

CREATE TABLE content_blobs (
    sha256            TEXT PRIMARY KEY,
    raw_size          INTEGER NOT NULL,
    compressed_size   INTEGER NOT NULL,
    encoding          TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    ref_count         INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE file_snapshots (
    id                TEXT PRIMARY KEY,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    rel_path          TEXT NOT NULL,
    blob_sha256       TEXT NOT NULL REFERENCES content_blobs(sha256),
    trigger_reason    TEXT NOT NULL,
    label             TEXT,
    pinned            INTEGER DEFAULT 0,
    created_at        INTEGER NOT NULL
);

CREATE TABLE sync_bindings (
    workspace_id      TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    provider          TEXT NOT NULL DEFAULT 'github',
    account_login     TEXT NOT NULL,
    repo_owner        TEXT NOT NULL,
    repo_name         TEXT NOT NULL,
    repo_id           INTEGER NOT NULL,
    branch            TEXT NOT NULL DEFAULT 'main',
    sub_path          TEXT NOT NULL DEFAULT '',
    last_commit_sha   TEXT,
    last_tree_sha     TEXT,
    auto_sync_enabled INTEGER DEFAULT 0,
    ignore_rules_json TEXT NOT NULL,
    last_synced_at    INTEGER
);

CREATE TABLE sync_file_states (
    workspace_id      TEXT NOT NULL,
    rel_path          TEXT NOT NULL,
    base_blob_sha256  TEXT REFERENCES content_blobs(sha256),
    remote_git_sha    TEXT NOT NULL,
    local_mtime_ms    INTEGER NOT NULL,
    local_size        INTEGER NOT NULL,
    sync_status       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, rel_path)
);
```

### 本地文件管理策略

文件树默认展示目录及 `.md`、`.markdown`、`.txt`、`.sql`、`.py` 文件，并内置忽略规则跳过 `.git`、`node_modules`、`.venv`、`venv`、`__pycache__`、`dist`、`build` 与符号链接循环。读取文件时自动检测 UTF-8 / UTF-8 BOM / GB18030 编码及 LF / CRLF 换行符，保存时保持原换行风格。Markdown 粘贴或拖入图片时归档至相对 `assets/` 目录并以标准相对路径引用，确保跨设备与同步后的可移植性。删除操作默认移动至系统回收站。

## 6. 自动保存与历史版本思路

采用三层持久化机制兼顾无感保存与绝对零丢失。

第一层为崩溃恢复草稿（WAL）：缓冲区变脏后停顿 400ms 写入 AppData 草稿区，独立于磁盘原文件，进程异常崩溃后重启可一键恢复。

第二层为防抖原子落盘：停顿 1.5s、切换标签、失焦或退出时触发。写入严格执行同目录临时文件写入、`fsync` 刷盘、原子重命名覆盖（Windows 句柄短暂锁定时指数退避重试），并结合内存 `ExpectedWrites` 哈希表抑制自身文件监听回声。若外部程序修改了文件：当前无本地脏改时静默热重载；当前有未保存脏改时暂停落盘并展示非阻塞对比操作栏。仅查看未编辑的 `.md` 文档严禁触发序列化回写。

第三层为内容寻址本地快照：在会话首次修改前、持续编辑每隔 5 分钟、主动保存打标、同步覆写前、恢复前与删除前自动生成快照。基于 SHA-256 去重与 zstd 压缩存储，执行 24h 全量、7d 按小时、30d 按天及工作区容量上限的分层淘汰策略（置顶快照豁免）。恢复任意历史版本前先保存 `pre_restore` 快照，保证恢复动作本身可逆。

## 7. GitHub 私有仓库快捷授权与同步方案

### 隐私边界

默认完全离线零联网；同步严格按目录独立绑定；首次同步前展示包含文件清单、体积、忽略项与仓库私有性校验的透明预检；随时可一键断连而不删除本地或远端文件。

### 快捷授权与最小权限

采用官方 GitHub App（User-to-Server OAuth + 单仓库细粒度选择），通过系统浏览器一键授权或 Device Flow 完成认证，仅请求单个选定私有仓库的 Contents 读写权限与 Metadata 只读权限，绝不索取全局 `repo` 权限。Token 由 Rust 后端直接存入系统密钥链（Windows Credential Manager / macOS Keychain / Linux Secret Service），前端 WebView 永不接触明文凭证。同时为高级用户提供单仓库 Fine-grained PAT 备选接入。

### 基于 GitHub Git Data API 的增量原子同步

同步引擎通过纯 HTTPS 调用 GitHub Git Data API（Trees / Blobs / Commits / Refs），不依赖本机安装 Git，不在用户工作区注入 `.git` 目录，且单次同步多文件合并为一次原子 Commit。绑定前若检测到目录已存在 `.git`，主动告警提示避免与用户原有 Git 工作流冲突。上传前强制过滤 `.env*`、`*.pem`、`*.key`、`*id_rsa*` 及超大文件，并对变更文本执行本地轻量正则敏感凭证扫描，命中则拦截确认。

### 冲突处理策略

通过 `base_blob_sha256`（上次同步基线）、本地当前文件与远端文件三方比对：单边修改自动上传或安全拉取；双方修改且不重叠时执行 `diff3` 自动合并并在双边落盘前留存快照；同一段落重叠冲突时，绝不向 Markdown 正文注入破坏所见即所得排版的 `<<<<<<<` 标记，而是保留本地版本并将远端版本保存为同级 `原文件名.conflict-YYYYMMDD-HHmm.md`，在同步抽屉高亮引导可视化三方解决；修改与删除冲突一律遵循“保留修改优先于删除”。

## 8. 异常与安全考虑

文件系统侧重点防范 Windows 文件锁重试、长路径 `\\?\` 支持、符号链接死循环、误识别二进制文件（扫描前 8KB 空字节）以及超大文件（>5MB 降级只读纯文本防卡死）。编辑器侧重点防范中文 IME Composition 组合态误触发输入规则，并对 Markdown 渲染 HTML/SVG 执行严格白名单净化与 WebView CSP 隔离。安全边界上，Rust 后端对所有文件 IPC 命令实施严格的路径规范化与已授权工作区根目录前缀校验，彻底阻断路径穿越越权访问。

## 9. 必要但不过度复杂的功能建议

在保持轻量克制的前提下纳入六项高杠杆能力：`Ctrl/Cmd + P` 文件速开与 Rust 多线程全文检索；统一的右侧大纲（Markdown 标题树、Python 函数/类、SQL 分节锚点）；一键复制富文本与干净导出 PDF/HTML；内置 2–3 套明暗护眼主题与专注模式；剪贴板智能粘贴（选中贴链接、网页/表格清洗、截图归档）；底部轻量字数/行数统计。

## 10. 分阶段实施优先级

| 阶段 | 定位 | 核心范围 | 验收标准 |
| :--- | :--- | :--- | :--- |
| P0 | 核心底座与可用 MVP | Tauri 2 安全壳、目录与最近目录切换、文件树基础操作、双引擎（TipTap 无标记 MD + CodeMirror 6 SQL/Py/Txt）、崩溃恢复 + 防抖原子落盘 + 外部修改保护 | 跑通日常读写，中文 IME 与 MD 往返保真验证通过，零数据丢失 |
| P1 | 手感打磨与本地历史 | 可视化表格、块拖拽、本地图片归档、SQL 格式化、Python 符号大纲与折叠、全文搜索、内容寻址本地历史与 Diff 恢复、明暗主题 | 达到主力日常写作与轻量代码阅读水准 |
| P2 | 可选 GitHub 私有库同步 | GitHub App 单仓库授权、OS Keychain 存储、Git Data API 增量同步、敏感信息预扫、三方合并与冲突副本解决器 | 严守默认零联网，非技术用户快速完成同步且冲突零丢失 |
| P3 | 对外交付与体验打磨 | 导出 PDF/HTML、复制富文本适配飞书/微信、多窗口并行、编码转换（GBK ↔ UTF-8）、大文件与性能调优 | 完整写作到交付闭环，保持轻量快启动气质 |
