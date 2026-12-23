# CI 构建

GitHub Actions 配置位于 `.github/workflows/build-release.yml`，由版本 Tag 触发。

## 构建流程

1. 扫描 `apps/`，发现包含 `manifest` 的应用。
2. 恢复或下载并验证固定版本的 `fnpack` **1.3.3**，再从 GitHub `fnpack` environment 的 Secrets
   （`FNPACK_DEVELOPER_KEY`、`FNPACK_DEVELOPER_CERT`）现场导入开发者证书并执行
   `fnpack cert status` 自检。
3. 通过根 `build` 任务的 FPK 模式为每个应用并行执行编译：`pnpm exec fn-apps-cli build --fpk --app <appname>`。
   CLI 会确认本次确实产出了 `.fpk`，并校验包内同时含 `META-INF/signature.json` 与
   `META-INF/developer.crt`；未签名产物直接判构建失败。
4. 将产物重命名为 `<appname>-<tag>.fpk`。
5. 上传构建产物并由根 `release:notes` 任务调用 `changelogithub` 生成 GitHub Release。

`fnpack` 二进制缓存在 `~/.cache/fnpack-bin/fnpack`，key 含版本号；升级版本后可手动运行
`.github/workflows/fnpack-cache.yml`（**Warm fnpack cache**）预热。证书不进缓存，只能按上述
方式在每次构建 job 中从 Secrets 导入。详见 [fnpack 打包](./fnpack)。

## 触发方式

```bash
pnpm run version -- patch
git push origin main
git push origin v<版本号>
```

推送 `v*` Tag 后，Actions 会自动开始构建。构建失败时，优先查看对应矩阵应用的 `Build FPK` 步骤和 fnpack 输出。

发布仓库需要在 GitHub Actions 的 `fnpack` environment 中配置 `FNPACK_DEVELOPER_KEY` 与
`FNPACK_DEVELOPER_CERT`；缺失或证书无效时，`Import developer certificate` 步骤会阻断发布。

## 新增应用检查

新增应用需要确保：

- `apps/<appname>/manifest` 存在且字段完整。
- 应用目录不依赖本地未提交文件。
- 生命周期脚本具有正确的执行权限。
- 所有构建依赖都能在 GitHub Actions 环境中获取。
