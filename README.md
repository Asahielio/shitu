<p align="center">
  <img src="docs/images/logo.png" width="84" alt="拾图">
</p>
<h1 align="center">拾图 · Shitu</h1>
<p align="center">把散落在电脑里的参考图收进一个库。先收进待分类，再拖到多层文件夹。按标签找图，裁好直接复制。</p>
<p align="center">
  <a href="https://github.com/Asahielio/shitu/releases/download/v0.1.14/Shitu-0.1.14-win-x64.exe"><b>下载 Windows 版</b></a>　·　
  <a href="https://github.com/Asahielio/shitu/releases/download/v0.1.14/Shitu-0.1.14-mac-arm64.dmg"><b>下载 Mac 版</b></a>　·　
  <a href="docs/guide.md">使用说明</a>
</p>

## 下载与安装

**v0.1.14 试用版** · 简体中文 · 无需注册 · 可离线使用

| 电脑 | 安装包 | 下载后怎么做 |
| --- | --- | --- |
| Windows 64 位，Intel 或 AMD 处理器 | [EXE](https://github.com/Asahielio/shitu/releases/download/v0.1.14/Shitu-0.1.14-win-x64.exe) | 运行安装包，在开始菜单打开「拾图」 |
| Mac，Apple 芯片（M 系列） | [DMG](https://github.com/Asahielio/shitu/releases/download/v0.1.14/Shitu-0.1.14-mac-arm64.dmg) | 打开磁盘映像，将 Shitu 拖到「应用程序」再打开 |

只需下载对应系统的一个安装包。发布页的 **Source code** 是开发用源码。暂未提供 Intel Mac、Linux 或手机安装包。

> 当前安装包未签名，Mac 版未公证，系统可能拦截。请从[项目发布页](https://github.com/Asahielio/shitu/releases/tag/v0.1.14)下载并[核对文件](docs/guide.md#verify)。建议先用几张副本试用。可在[自动测试记录](https://github.com/Asahielio/shitu/actions)查看安装、升级、恢复和桌面测试结果。

## 先保护好图片

**从旧版升级**　先用旧版在另一块盘创建整库备份，再退出旧版。首次打开会额外复制一份原件并升级图库，请留足空间。原有分组会变成顶层文件夹，未归档图片会出现在「待分类」。升级后旧版本无法直接打开新库。

把另一块硬盘接上，在「素材库 → 自动备份位置」选择目录。重装系统丢失索引时会自动扫描，也能点「扫描本地硬盘」找回图库或备份。

图库请放在安装目录外。重装后用同一系统账户启动，拾图会自动找回上次登记的图库。多个库可在「素材库 → 查找本机图库」中切换。点击「素材库 → 位置与安全检查」查看路径、恢复点并校验原件。可连续撤销 20 次整理，也可把历史版本恢复到新目录。**同盘副本无法防止硬盘故障，升级前请在另一块盘创建备份。** [查看恢复步骤与自定义安装位置](docs/safety.md)

## 谁会用得上

- **设计师、插画师**　把同一张图放进「包装」「配色」两个文件夹，用标签记录风格和项目。
- **做内容、写文章的人**　给封面、配图加备注，找到后裁出需要的部分，直接粘贴到文档。
- **习惯在本地存图的人**　把几个文件夹一起拖进来，跳过内容相同的文件，按名称、日期或格式筛选。

拾图适合个人在一台电脑上整理素材。素材库保存在你选的文件夹里。当前没有云端同步或多人协作。

## 从第一张图开始

1. 点 **新建库**，选择本地磁盘上的空文件夹。导入会复制原件并尝试建立本地恢复点，请预留两倍以上空间。
2. 把图片拖进 **待分类**。点「文件夹」旁的 **＋** 新建「品牌」，右键它新建「包装」子文件夹。把图片拖进「包装」，或选中后点 **加入文件夹** 搜索路径。
3. 右键图片，点 **编辑详情**，添加标签 `蓝色，海边`。下次搜索 `海边 蓝色` 就能找回来。
4. 双击预览。鼠标移到下方图标可看功能名。点 **裁剪**，框选后复制，或另存为 PNG 副本。

![拾图预览窗口，鼠标悬停在铅笔图标时显示“编辑”](docs/images/toolbar.png)

**格式范围**　JPEG 和 PNG 支持预览、缩放、旋转、翻转、裁剪与调整尺寸。其他普通文件可以入库、分类和导出。编辑保留原图。

[文件夹、快捷键、备份与常见问题](docs/guide.md) · [版本说明](CHANGELOG.md) · [反馈问题](https://github.com/Asahielio/shitu/issues/new/choose) · [从源码构建](docs/build.md)

分享给朋友时，发送 [拾图主页](https://github.com/Asahielio/shitu) 即可。请勿将自己的素材库一起发送。
