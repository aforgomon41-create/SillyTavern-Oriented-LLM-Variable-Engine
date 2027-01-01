# 正式交付与复现

当前正式版为 0.10.2。GitHub Release 仅发布正式版，历史预发布保留。

## 构建与打包

要求 Node.js 22 或更新版本。

```sh
npm ci
npm run check:portable
npm run build:pages
npm run package
npm run test:release
```

输出目录为 `artifacts/releases/<版本>/`，不会自动提交、上传或创建远程发布：

| 文件 | 用途 |
| --- | --- |
| SOLVE-kernel-版本.zip | 预设与脚本作者使用的内核、加载器、校验清单、许可与源码，入口说明见 [内核组件清单](kernel-components.md) |
| SOLVE-native-版本.zip | 解压 solve 文件夹到酒馆自定义扩展目录，manifest.json 位于该文件夹根部 |
| SOLVE-dynamic-版本.zip | 将 solve 全目录托管到 HTTP(S)，作者脚本导入 dynamic.js |
| SOLVE-embedded-版本.zip | 酒馆助手脚本 JSON、内嵌运行时，不携带示例定义 |
| SOLVE-source-版本.zip | 此次实际源码、锁文件、构建脚本、测试和文档 |
| release.json / SHA256SUMS.txt | 版本、文件大小和 SHA256 校验；远程发布状态不由打包命令推定 |

每种分发包内部均附带相同的 SOURCE_CODE.zip 及其校验值。项目仓库页脚只标注为“项目源码”，不再假设尚未发布的版本标签已经存在。对应源代码以随包归档为准。

三种载体共用引擎，原生和动态包共享 solve 目录布局。内嵌包只加载引擎，作者自行注册定义。运行包不包含本机验收工具、聊天、个人连接配置、node_modules 或日志。

## 检查内容

自动检查覆盖类型、全部 Node 回归、三载体构建及独立 JavaScript 上下文运行。发布检查额外核对 ZIP CRC、SHA256、版本和入口、源码一致性、目录隔离、确定性打包及无本机测试脚本泄漏。

`check.yml` 在 Linux 和 Windows 检查并打包。检查结果以 GitHub Actions 实际运行记录为准。

## 推送与在线发布（每版收尾必做）

每个版本或里程碑完成并合并到 `main` 后（除非用户明确要求暂缓推送或发布），收尾阶段必须完成以下步骤：

1. 执行 `npm run check:portable`、`npm run build:pages`、`npm run package`、`npm run test:release` 且全部通过。
2. 确认 `main` 上的最终提交已通过检查，版本号为三段数字。创建对应的新标签，如 `v0.10.2`，用 `git push --atomic origin main refs/tags/v0.10.2` 一起推送。不得覆盖版本标签。
3. GitHub Pages 使用 Actions 部署。`pages.yml` 在主分支的 package.json 变化时运行，也可手动触发。只有版本标签指向当前提交时才部署。网站和 jsDelivr 共用一份不含 .map 的构建产物。`gh-pages` 是用于保留已有下载链接的滚动标签，仓库只有 `main` 分支。
4. 确认网站部署和 jsDelivr 缓存刷新完成。回读 `kernel-v1/kernel-manifest.json` 与 `latest/version.json`，核对 sha256、bytes、shortCommit。
5. 在 GitHub 创建正式 Release，上传 5 个压缩包和 2 个校验文件，核对附件摘要与最新版本标记。

## 正式发布前

0.8.4-preview.2 的页面主流程及环境恢复已有记录，0.9.0-dev.8 也已有独立环境下的作者入口、长聊天与缓存实机记录。维护者按拟发布范围核对对应版本的证据，并确认剩余事项。提交源码后，再建立与版本一致的标签和 Release，上传安装包与校验清单，并核对源码归档和对应提交。[当前状态](implementation-status.md) · [验证记录](verification.md)

验收辅助脚本位于完整工作区，包含本机路径的维护工具不进入对外运行包或对应构建源码归档。当前测试场景和原始报告位置记录在 verification.md。

## 内核更新签名（下一版）

离线加载器使用 Ed25519。维护者保管私钥，公钥由首次安装的可信发行包固定。不要从要验证的下载站临时获取公钥。发布时预设作者应从同一个受信的正式产物取离线入口。

- SOLVE_KERNEL_PUBLIC_KEY 为 32 字节 Ed25519 公钥的标准 Base64。GitHub Actions 将它作为仓库变量传入构建。
- SOLVE_KERNEL_SIGNING_KEY 为对应的 PEM 格式 PKCS#8 私钥。仅作为机密注入签名步骤。CI 在构建后通过 node scripts/sign-kernel.mjs 签署两个 Pages 清单。密钥不匹配或只配置一项会使该发布步骤失败。两项均为空的兼容构建不会启用已签名更新。
- 本机打包时，在可信的构建环境提供公钥和私钥可生成带签名清单的安装包。仅提供公钥可以生成离线包，用于验证线上已签名的版本。不得在仓库中保存私钥，不得把密钥写入命令行、日志或安装包。更换信任根需重新分发固定新公钥的入口。
- 签名正文为 UTF-8 编码的 JSON.stringify(['SOLVE/kernel-v1', abiVersion, abiMinor, version, bytes, sha256])。镜像地址和构建时间不参与版本比较。文件必须与清单同源，并核对完整字节。签名是清单 signature 字段中的标准 Base64。
- 发布前使用独立浏览器目录运行 `node scripts/test-offline-browser.mjs "Chromium 可执行文件路径"`。测试在本机回环地址模拟普通 HTTP、临时签名镜像及后续断网。测试用密钥在进程内生成，不能用于实际发布。
