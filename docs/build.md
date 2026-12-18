# 从源码运行拾图

普通用户请直接[下载安装包](https://github.com/Asahielio/shitu/releases/tag/v0.1.10)。以下步骤面向开发者。

## 环境与测试

本版使用 Node.js 24.22.3、Electron 45.6.0、electron-builder 26.18.0。依赖版本在 `package-lock.json` 中。项目使用 Node 内置 SQLite，无额外运行时 npm 依赖。

```sh
git clone https://github.com/Asahielio/shitu.git
cd shitu
npm ci --ignore-scripts
npm test
```

构建脚本把 `src/` 中的 TypeScript 去除类型标注，连同静态文件写入 `app/`。修改源文件后重新构建即可，勿直接改生成文件。测试使用临时库，覆盖导入、检索、分组撤销、回收站、备份、配色和图标。构建不包含 TypeScript 类型检查。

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

产物在 `dist/`。打包可能下载工具和运行时，不会自动发布。0.1.10 的 Windows 包在 Mac 交叉构建，附加参数为 `--config.win.signExecutable=false --config.compression=store`。Mac 包使用 `--config.mac.identity=null`。保留 Electron 和 Chromium 随包附带的第三方声明。

## 桌面回归

先关闭其他拾图实例，在允许窗口操作的测试环境运行下列命令，路径替换为本机可执行文件。

```sh
node scripts/viewer-smoke.mjs "/Applications/Shitu.app/Contents/MacOS/Shitu"
```

脚本会创建临时用户配置、素材库与测试图，并通过本机调试端口操作测试窗口。默认跳过剪贴板写入。只有在可覆盖剪贴板的独立测试账户中才设置 `SHITU_TEST_CLIPBOARD=1`。

## 数据目录

库内的 `library.sqlite` 保存元数据，`objects/` 保存按内容哈希存放的原件。请通过应用备份整个库。缩略图缓存和配色存储在应用用户目录，导出的副本独立于素材库。
