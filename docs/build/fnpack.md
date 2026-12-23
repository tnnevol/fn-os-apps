# fnpack 打包

`fnpack` 是飞牛应用打包工具，用于将应用目录构建为 `.fpk` 安装包。

## 安装

请从官方页面下载适合目标平台的 [fnpack 1.3.3](https://developer.fnnas.com/docs/cli/fnpack/)，并把可执行文件放进 `PATH`。

```bash
# macOS Apple Silicon
chmod +x fnpack-1.3.3-darwin-arm64
sudo mv fnpack-1.3.3-darwin-arm64 /usr/local/bin/fnpack

# Linux x86
chmod +x fnpack-1.3.3-linux-amd64
sudo mv fnpack-1.3.3-linux-amd64 /usr/local/bin/fnpack
```

验证安装：

```bash
fnpack --help
```

**版本差异**：`fnpack` 从 **1.3.x** 起默认要求开发者证书签名，`1.2.x` 不签名。本地开发机与
GitHub Actions 现在都固定使用 **1.3.3**，构建前都必须准备好开发者证书：

| 环境 | 版本 | 签名 |
| --- | --- | --- |
| 本地开发机 | 1.3.3 | 默认强制，缺证书会直接失败 |
| GitHub Actions | 1.3.3（固定版本） | 从 GitHub Secrets 现场导入证书后签名 |

## 签名与开发者证书

`fnpack` 1.3.x 的 `build` 默认要求证书，未配置时报：

```text
Packing failed. Developer certificate is not configured.
```

### 获取与导入

证书由 **fnOS 开发者平台**为开发者账号签发，一次性获取 `.key`（私钥）与 `.crt`（证书）。
拿到后在需要构建的机器上导入一次：

```bash
fnpack cert import -key ./developer.key -crt ./developer.crt
fnpack cert status   # 确认显示 Developer certificate is ready
```

导入后 `fnpack build` 自动使用该证书，不需要每次重新导入。证书长期有效，过期才需重新申请。

### 构建产物强制校验签名

`fn-apps-cli build --fpk` 在 `fnpack build` 成功并确认本次产出了新的 `.fpk` 后，还会读取
归档清单，强制要求同时存在 `META-INF/signature.json` 与 `META-INF/developer.crt`。
缺少任一项（或产物无法读取）都会让构建失败，避免换回旧版 fnpack 或绕过签名时静默产出
未签名包。

### 证书不能进 CI 缓存

本仓库是**公开仓库**。GitHub Actions 的 cache 作用域比 Secrets 宽（fork PR、其他分支可能
读到），把私钥放进 cache 等同于公开泄露，且 cache 不可撤销。因此 CI 里证书只能由**使用它的
job** 从 GitHub Secrets 现场导入，耗时不到 100 毫秒。详见下节。

## CI 的 fnpack 缓存

`build-common-fn.yml` 用 `actions/cache` 缓存 fnpack 二进制，避免每次构建重复下载：

- 缓存路径 `~/.cache/fnpack-bin/fnpack`，key 为 `fnpack-<os>-amd64-<version>`；
- 版本集中在 job 级 `FNPACK_VERSION`，改这一处即可让旧缓存自然失效；
- 命中时跳过下载，未命中才拉取并写回缓存。

升级 `FNPACK_VERSION` 后，可以先手动跑一次 **`Warm fnpack cache`** workflow
（`.github/workflows/fnpack-cache.yml`）把新版本灌进缓存，让下一次正式构建直接命中。
这个 workflow 只下载、不构建，也不需要证书。

**没有预热也能工作**：`build-common-fn.yml` 自身有「未命中就下载」的兜底，预热只是提前把下载挪走。

## 构建单个应用

```bash
cd apps/<appname>
fnpack build
```

构建产物会生成在**执行命令时的工作目录**（不是 `--directory` 指定的目录），文件名恒为
`<appname>.fpk`。`.fpk` 文件默认被 Git 忽略，不应提交到仓库。

指定其他目录打包：

```bash
fnpack build --directory <path>
```

## 构建包装脚本

部分应用提供 `./build` 脚本，用于在调用 `fnpack build` 前完成版本递增、环境准备或构建失败后的回滚。使用前先阅读对应应用 README，确认脚本是否会修改版本号。

## 本地安装测试

在 fnOS 设备上进入应用目录执行：

```bash
appcenter-cli install-local
```

需要复现安装包行为时，使用：

```bash
appcenter-cli install-fpk <appname>.fpk
```

真机验收（含界面交互、二次确认、装完后的渲染验证）见
[通过 MCP 安装 FPK 到真机](/development/fpk-install-via-mcp)。
