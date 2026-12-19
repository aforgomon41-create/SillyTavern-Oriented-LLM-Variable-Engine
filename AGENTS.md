# SOLVE 工作区协作与发布规则

## 每版收尾必做：推送与在线发布

每个版本或里程碑完成并获准收尾（合并到 `main` 后，除非用户明确指示暂不合并/推送/发布）时，必须完整执行以下步骤后再结束交付：

1. **全量检查与构建打包**：确认以下全部命令退出码为 0：
   - `npm run check:portable`
   - `npm run build:pages`
   - `npm run package`
   - `npm run test:release`
2. **提交并合并到 `main`**：在任务分支完成提交后，按 `--no-ff` 合并进 `main`，并确保最终构建产物（`_site/latest/version.json`、`_site/kernel-v1/kernel-manifest.json`）对应最终 `HEAD` 提交。
3. **推送源码（及新版本标签）**：执行 `git push origin main`；若本次递增了 `package.json` 版本号并打了新的 `v*` 标签，一并推送该标签（严禁覆盖已发布的旧标签）。
4. **发布 `gh-pages` 与刷新 CDN 缓存**：将 `_site/`（包含 `latest/` 与 `kernel-v1/`，排除 `*.map`）按 `.github/workflows/pages.yml` 同款孤儿分支流程强推至 `origin` 的 `gh-pages` 分支，并对 `latest/`、`kernel-v1/` 及 `index.html` 的 jsDelivr purge 地址发起缓存刷新。
5. **在线校验与汇报**：回读远端 jsDelivr（如 `cdn.jsdelivr.net` / `testingcf.jsdelivr.net`）上的 `kernel-v1/kernel-manifest.json` 与 `latest/version.json`，核对 `sha256`、`bytes`、`shortCommit` 与本地一致，并在交付说明中注明 GitHub Actions 工作流（`check.yml`、`pages.yml`）会自动触发运行。
