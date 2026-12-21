# 发布与自动更新

Noteva 使用 Tauri 官方 updater。每次 GitHub Release 会附带签名的 NSIS 安装包、对应的 `.sig` 文件，以及供客户端检查版本的 `latest.json`。已安装的桌面版启动后（默认约 4 秒）读取：

```
https://github.com/fushengliuyi/noteva/releases/latest/download/latest.json
```

启动时的自动检查在后台静默进行，不会打断编辑：发现新版本时，状态栏 `…` 按钮上会出现提示点，菜单的「应用」区显示「发现新版本」，点开即可下载；下载经签名校验后交给 NSIS 安装，安装完成会自动重启 Noteva。状态栏 `… → 应用` 里也可以手动检查，并可以关闭“启动时自动检查更新”。检查只请求这一份版本清单，不发送任何文档或用户数据。

## 一次性准备

签名密钥已在本机生成：

- 私钥：`%USERPROFILE%\.tauri\noteva.key`（不要提交，不要外传）
- 公钥：`%USERPROFILE%\.tauri\noteva.key.pub`（内容已写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`）

把私钥写入仓库的 Actions Secrets 只需一次：

```powershell
Get-Content "$env:USERPROFILE\.tauri\noteva.key" -Raw | gh secret set TAURI_SIGNING_PRIVATE_KEY -R fushengliuyi/noteva
```

当前私钥没有密码，因此不需要 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。如果以后给密钥加了密码，再添加同名 secret。

请把 `noteva.key` 备份到安全的位置。密钥一旦丢失，已经安装的旧版本将无法验证后续更新，只能让用户手动重装。

## 发布新版本

每个版本都必须带有逐条更新说明，唯一来源是仓库根目录的 [CHANGELOG.md](../CHANGELOG.md)。发布工作流在构建前校验，缺失时直接失败，不会产出安装包。

1. 同步四处版本号：
   - `package.json` 的 `version`
   - `src-tauri/tauri.conf.json` 的 `version`
   - `src-tauri/Cargo.toml` 的 `version`
   - `src-tauri/Cargo.lock` 中 `name = "noteva"` 条目的 `version`
2. 更新 `CHANGELOG.md`：把 `## [Unreleased]` 下累积的条目移到新的 `## [x.y.z] - YYYY-MM-DD` 小节，并在顶部留下一个空的 Unreleased。条目按「新增 / 改进 / 修复 / 移除」分类，逐条写清用户能感知的变化（新增了什么、哪里变了、修好了什么问题），不要写版本号或笼统描述。
3. 本地校验：

   ```powershell
   pnpm release:versions
   pnpm release:notes check
   ```

   `release:versions` 核对四处版本号一致；`release:notes` 默认读取 `package.json` 的版本号，确认 `CHANGELOG.md` 中每个版本小节格式正确、没有重复、按版本号从新到旧排列，且当前版本小节至少有一条条目。发布工作流在构建前执行同样的检查。
4. 提交并推送 `main`。
5. 打 tag 并推送（tag 必须与版本号一致）：

   ```powershell
   git tag v0.2.10
   git push origin v0.2.10
   ```

6. `.github/workflows/release.yml` 会在构建前再次执行校验，并把当前版本小节原样作为 GitHub Release 正文；同一正文会写入 `latest.json` 的 `notes`，应用内更新提示也会显示。随后工作流在 Windows runner 上构建 NSIS 安装包、签名并创建 Release，自动上传安装包、`.sig` 与 `latest.json`。工作流最后会把清单里的 GitHub API 资源链接改写为直链（`releases/download/...`），否则未登录的客户端下载会因 API 限流报 403。
7. 旧版本用户下次启动时就会收到更新提示。

需要记录的信息（缺一不可）：

- 版本号与日期：与 `package.json` 一致，格式 `## [x.y.z] - YYYY-MM-DD`。
- 用户可见的新增功能：入口在哪、能做什么。
- 行为或界面变化：旧行为如何改变。
- 修复：修好了什么、之前的表现。
- 移除或破坏性变更：删掉了什么、升级需要注意什么。

记录位置只有 `CHANGELOG.md`；GitHub Release 正文与应用内更新说明都由它自动生成，不要另建一份发布说明。

v0.1.0 及更早的安装包不含 updater，无法自动升级；这些用户需要手动安装一次带有 updater 的版本，此后即可自动更新。

## 本地构建

因为启用了 `bundle.createUpdaterArtifacts`，`pnpm tauri build` 需要签名私钥：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "$env:USERPROFILE\.tauri\noteva.key"
pnpm tauri build
```

未设置该变量时，Tauri 会在打包 updater 签名阶段报错。`cargo build` 和 `scripts\desktop-smoke.ps1` 不经过 NSIS 打包，不受影响。