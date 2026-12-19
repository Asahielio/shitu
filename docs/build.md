# 从源码运行拾图

普通用户请直接[下载安装包](https://github.com/Asahielio/shitu/releases/tag/v0.1.14)。以下步骤面向开发者。

## 环境与测试

本版使用 Node.js 24.22.3、Electron 45.6.0、electron-builder 26.18.0。依赖版本在 `package-lock.json` 中。项目使用 Node 内置 SQLite，无额外运行时 npm 依赖。

```sh
git clone https://github.com/Asahielio/shitu.git
cd shitu
npm ci --ignore-scripts
npm test
```

构建脚本把 `src/` 中的 TypeScript 去除类型标注，连同静态文件写入 `app/`。修改源文件后重新构建即可，勿直接改生成文件。测试使用临时库，覆盖导入、检索、多层文件夹、待分类、迁移回滚、撤销、回收站、备份、配色和图标。构建不包含 TypeScript 类型检查。

## 开发与打包

上面的安装步骤跳过依赖生命周期脚本。本地启动前运行已锁定的 Electron 安装脚本，它会为当前平台下载运行时。

```sh
node node_modules/electron/install.js
npm start
```

| 构建环境 | 命令 | 产物 |
| --- | --- | --- |
| Windows x64 | `npm run dist:win` | 当前用户安装的 NSIS EXE |
| Apple 芯片 Mac | `npm run dist:mac` | ARM64 DMG |

产物在 `dist/`。打包可能下载工具和运行时，不会自动发布。Windows 发布包在 Windows 上构建，本地也可在 Mac 交叉构建，附加参数为 `--config.win.signExecutable=false --config.compression=store`。Mac 包使用 `--config.mac.identity=null`。保留 Electron 和 Chromium 随包附带的第三方声明。

## 桌面回归

先关闭其他拾图实例，在允许窗口操作的测试环境运行下列命令，路径替换为本机可执行文件。

```sh
node scripts/viewer-smoke.mjs "/Applications/Shitu.app/Contents/MacOS/Shitu"
```

脚本会创建临时用户配置、素材库与测试图，并通过本机调试端口操作测试窗口。默认跳过剪贴板写入。只有在可覆盖剪贴板的独立测试账户中才设置 `SHITU_TEST_CLIPBOARD=1`。

## 数据目录

库内的 `library.sqlite` 保存元数据，`objects/` 保存按内容哈希存放的原件。请通过应用备份整个库。缩略图缓存和配色存储在应用用户目录，导出的副本独立于素材库。

## 版本发布

本地打包命令仅生成本地文件。推送到原仓库 main 后，GitHub Actions 检查 package.json 和锁文件版本号。已有标签时跳过。发布新版本时递增两处版本，更新下载地址、使用说明和发布说明后一起推送。两端构建和测试通过后，自动创建对应的预发布，附带 EXE、DMG、快速入门和 SHA-256。失败时检查 Actions 日志，修复后重新推送或从 main 手动运行。不要覆盖已有版本。

Windows 安装测试先校验历史安装包，下载超时才用固定提交构建旧包。卸载后移走临时配置，再安装并验证真实窗口能从独立索引找回原图、文件夹、备注与标签。

每个版本都要保留旧库迁移、坏库恢复、原件校验、卸载重装和失败阻断测试。自动打包保留 v0.1.10 兼容基线。另用 v0.1.13（7065b4a）检出到独立目录，在其中运行 `node scripts/build.mjs`，回到本项目运行 `node scripts/compatibility.mjs 旧版目录`。变更库格式时，增加最近正式版和旧格式样本，先验证迁移前备份与回退路径。脚本 scripts/windows-install.ps1 只能在临时 Windows 托管执行器中运行。
