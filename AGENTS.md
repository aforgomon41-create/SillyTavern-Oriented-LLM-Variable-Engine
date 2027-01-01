# Agent 协作约定

仓库只保留 `main` 分支。开始前先同步最新的 `main`。并行工作使用各自的本地目录。保留其他 Agent 和用户的改动，解决冲突并完成验证后再推送。禁止强推主分支或改写其他人的提交历史。

完成用户交代的改动和相关检查后提交。用户要求合并、推送或发布时再推送到 `main`。日常任务无需建立 Issue、任务分支、PR 或等待另一位 Agent 审阅。开发与验证要求见[协作指南](CONTRIBUTING.md)。

# SOLVE 正式发布

仅在用户要求发布或批准版本收尾时发布正式版，不创建开发版或预发布 Release。保留已发布的历史版本及其标签。详见[交付指南](docs/release-guide.md)。

1. 在最终提交上执行 `npm run check:portable`、`npm run build:pages`、`npm run package` 和 `npm run test:release`。确认全部成功，且 `_site/latest/version.json` 与 `_site/kernel-v1/kernel-manifest.json` 对应最终提交。
2. 创建与 package.json 三段式版本号一致的全新 `v*` 标签，与 `main` 一并原子推送。不得覆盖旧版本标签。
3. 确认 `check.yml` 和 `pages.yml` 的运行结果。GitHub Pages 由 Actions 部署，jsDelivr 通过滚动标签 `gh-pages` 提供同一份不含 `*.map` 的产物。不要新建发布分支。
4. 确认刷新 jsDelivr 的 `latest/`、`kernel-v1/` 和 `index.html`。回读远程清单与版本文件，核对 `sha256`、`bytes` 和 `shortCommit`。
5. 创建 GitHub 正式 Release，上传并核对安装包、源码包和校验文件。汇报实际验证结果。
