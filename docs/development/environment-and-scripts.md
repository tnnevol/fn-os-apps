# 开发环境与脚本

本页只记录当前有效的开发入口。工具版本、根脚本和 CI 发生变化时，以仓库配置为准，并同步更新本页。

## 先记住三件事

1. **根命令优先**：日常开发从 `pnpm run ...` 进入，不要在根目录手写 `cd` 和任务编排。
2. **应用用 fnpack**：`apps/*` 没有统一的 Node.js workspace 任务，FPK 构建由 `fnpack` 完成。
3. **文档用 VitePress**：文档站的开发和构建由 `fn-apps-cli` 调 Turbo 与 VitePress 完成。

## 当前命令地图

根目录 `package.json` 是稳定入口，`tooling/fn-os-apps-cli` 中的 Commander 负责注册和分发 CLI 命令。

| 命令 | 当前用途 | 是否交互 |
| --- | --- | --- |
| `pnpm run start` | 启动文档开发服务 | 可选 |
| `pnpm run build` | 构建 FPK 应用和文档 | 可选 |
| `pnpm run check` | 检查 SDD 文档并构建文档站 | 可选 |
| `pnpm run version` | 维护项目/FPK 版本 | 可选 |
| `pnpm run release:notes` | 使用 `changelogithub` 生成 Release | 否 |
| `pnpm run typecheck` | 通过 Turbo 执行所有包的类型检查 | 否 |
| `pnpm run test` | 通过 Turbo 执行单元测试 | 否 |
| `pnpm run docs:preview` | 预览已经构建好的 VitePress 站点 | 否 |

任务边界、依赖图和状态分支见 [Package 任务与 Turbo](./package-tasks-and-turbo)。

## 已废弃入口

:::danger 不要继续使用

- 根目录的 `pnpm run dev`：根脚本不再提供该入口，请使用 `pnpm run start`。
- 根目录自定义 `bump` 脚本：已经废弃，请使用 `pnpm run version`。
- 历史的一键签到、插件发布等入口：随插件体系一并移除。

:::

需要注意：workspace 包中的 `dev` 任务**没有废弃**，它是 `turbo watch` 使用的内部任务；开发者通过 `start` 间接调用它，不应把它当作根目录命令。

## 开发环境

项目根目录是 pnpm workspace，版本约束以配置文件为准：

| 工具 | 当前要求 | 配置来源 |
| --- | --- | --- |
| Node.js | 24，最低 `>=24.0.0` | `.nvmrc`、根 `package.json#engines` |
| pnpm | `>=11.16.0`，项目固定 `11.16.0` | 根 `package.json#packageManager`、CI |
| [fnpack](https://developer.fnnas.com/docs/cli/fnpack/) | 本地与 CI 构建 Workflow 均使用 `1.3.3`，缺开发者证书时构建失败 | 本机 `PATH`、`.github/workflows/build-*.yml` |

初始化环境：

```bash
nvm use
pnpm install
node --version
pnpm --version
```

调整 Node.js、pnpm 或 fnpack 版本时，同时检查 `.nvmrc`、根 `package.json`、相关 Workflow 和本页。fnpack 1.3.x 要求开发者证书签名：本地构建前需按 [fnpack 打包](../build/fnpack) 导入证书，CI 从 GitHub Secrets 现场导入，证书不能进入缓存。

## FPK 应用开发

`apps/*` 目录由 fnOS 的 `manifest` 和生命周期脚本定义，普通开发机负责构建，真实行为必须在 fnOS 设备上验证。

:::warning 创建或重建应用前

先查阅 [`$fnnas-docs`](https://github.com/tnnevol/skills/tree/main/skills/fnnas-docs)，再使用官方模板创建应用：

```bash
cd apps
fnpack create <app-name>
# 仅 Docker 应用使用：
fnpack create <app-name> --template docker
```

不得删除模板文件或目录；在模板基础上修改 `manifest`、`app/`、`cmd/`、`config/` 和 `wizard/`。

:::

准备工具和设备：

| 项目 | 用途 |
| --- | --- |
| [`fnnas-docs` Skill](https://github.com/tnnevol/skills/tree/main/skills/fnnas-docs) | 查询 Manifest、生命周期、权限、资源和向导约束 |
| [fnOS 应用开放平台](https://developer.fnnas.com/) | 平台规则、开放 API 和 fnpack 参考 |
| `fnpack 1.3.3` | 本地校验应用目录、签名并生成 `.fpk` |
| fnOS 测试设备 | 验证安装、升级、启动、停止、权限和卸载 |
| `appcenter-cli` | 在 fnOS 设备端安装和检查应用（需要设备侧 RPC 权限） |
| Midscene（`@midscene/web`） | 驱动 fnOS Web UI 完成安装、启停、卸载与入口验证（`appcenter-cli` 不可用时的通道） |

确认 fnpack 可用：

```bash
fnpack --help
```

### 构建应用

直接构建单个应用：

```bash
cd apps/<app-name>
fnpack build
```

也可以从根目录通过 CLI 选择 FPK 应用：

```bash
pnpm run build -- --fpk --app <app-name>
```

交互式构建时执行 `pnpm run build`，选择 **FPK** 后可以多选应用，随后对每个应用执行 `fnpack build`。

FPK 产物生成在应用目录中，不要提交 `.fpk` 或临时构建目录。应用依赖的 Node.js、Python、镜像和中间件必须通过 Manifest、资源配置或 fnOS 安装流程声明，不能依赖开发机环境。

### 在 fnOS 上验证

首选设备端 CLI（需要设备侧 `/run/trim_app_cgi/rpcbroker` 权限）：

```bash
cd /path/to/apps/<app-name>
appcenter-cli install-local
appcenter-cli start <app-name>
appcenter-cli stop <app-name>
appcenter-cli list

# 验证正式 FPK
appcenter-cli install-fpk <app-name>.fpk
```

设备端 CLI 因权限不可用时（启动即 `panic: ... rpcbroker: connect: permission denied`），改用
**Midscene 驱动 fnOS Web UI**完成同一批验收动作，步骤见
[真机验收通道](#真机验收通道midscene-驱动-fnOS-web-ui)。

`TRIM_*` 目录和安装向导环境变量只在 fnOS 生命周期中可靠存在。直接在开发机执行 `cmd/main` 或 `cmd/install_callback`，不能替代真实安装验证。

### 真机验收通道（Midscene 驱动 fnOS Web UI）

当设备端 `appcenter-cli` 不可用时，用 Midscene 复用**用户自己已登录的 Chrome**，在 fnOS Web UI
（`http://<设备 IP>:5666/`）的「应用中心 → 手动安装」里走完安装全流程。

配置只需一条命令，产出四行固定配置（模型由 DSH 本地桥提供，**不需要第三方模型密钥**）：

```bash
curl -s "http://127.0.0.1:<桥端口>/v1/midscene-env"    # 端口以 /v1/health 的 port 字段为准
```

把返回的四行写入**运行目录**的 `.env`（Midscene 只加载当前目录的 `.env`），然后：

```bash
# 连接用户浏览器中的 fnOS 标签页
npx -y @midscene/web@1 --bridge connect --url "http://<设备 IP>:5666/"
```

安装与验证动作序列：

| 步骤 | UI 位置 | 观察点 |
| --- | --- | --- |
| 1 | 应用中心 → 左侧「手动安装」 | **直接给隐藏的 `input[type=file]` 塞文件**，不要点「从电脑上传」 |
| 2 | 「未经经验证应用的安全提示」 | 弹窗显示应用名，来源为「手动安装」 |
| 3 | 安装向导「端口配置」 | 端口默认值与取值范围说明（1—65535） |
| 4 | 安装向导「下一步」 | 安装进度条 |
| 5 | 应用中心 → 「已安装」 | 卡片按钮为「打开」= 运行中，「启用」= 未运行 |
| 6 | 桌面图标 / 「打开」 | 入口实际地址应等于向导填写的端口 |
| 7 | 应用详情 → 卸载 | 卸载向导提供「保留数据 / 删除所有数据」二选一 |

### 上传 `.fpk`：拦截 `input.click()` 注入文件，不要点「从电脑上传」

「手动安装」弹窗打开后，页面上确实有两个常驻的隐藏 `input[type=file][accept=".fpk"]`（其中一个是
`webkitdirectory` 的目录选择框）。**不要点「从电脑上传」**——那会拉起系统文件选择器，自动化脚本无法
操作，等于走进死路。

但**只把文件赋给这两个常驻 input 是无效的**（2026-11-05 在 fnOS 1.2.x 上复核）：它们的
`__reactProps` 里**没有 `onChange`**，派发 `input`/`change` 事件不会触发任何上传动作（现象：事件能
派发到元素、`files` 也确实写进去了，但页面无反应、没有任何网络请求）。真正可用的做法是**拦截
`HTMLInputElement.prototype.click`**：应用在点「从电脑上传」时才动态创建一个 input、绑定
`change` 监听、再调用 `click()` 拉起系统对话框；把这次 `click()` 换成就地灌入文件，应用自己的
监听就会照常处理。

```js
// 1) 先把 fpk 取成 File（fpUrl 指向已构建好的 fpk，由带 CORS 的本地静态服务提供）
const blob = await (await fetch(fpUrl)).blob();
const dt = new DataTransfer();
dt.items.add(new File([blob], '<app>.fpk', { type: 'application/octet-stream' }));
window.__fpkDT = dt;

// 2) 只补一次：拦截动态 file input 的 click
if (!window.__origFileClick) {
  window.__origFileClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this && this.type === 'file' && window.__fpkDT) {
      this.files = window.__fpkDT.files;
      this.dispatchEvent(new Event('input',  { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return;                       // 不再拉起系统文件选择器
    }
    return window.__origFileClick.apply(this, arguments);
  };
}

// 3) 点「从电脑上传」按钮（此时不会弹系统对话框，而是直接把文件交给应用）
[...document.querySelectorAll('button, [role="button"], div, span')]
  .find(e => (e.innerText || '').trim() === '从电脑上传' && e.children.length === 0)
  .click();
```

要点：

- **判定成功的唯一标志是「未经验证应用的安全提示」弹窗里出现了应用名**（例如 `UPage`/`DataEase`）。
  没有弹窗就是文件没进去，不要继续往下走。
- **拦截要保留原函数**，只在 `type === 'file'` 且已备好 `DataTransfer` 时接管，其余点击照旧，
  否则会影响同一页面上其它按钮的行为。
- `input` 与 `change` 两个事件都要派发（带 `composed: true`），只发 `change` 时部分受控组件不更新。
- 文件来源用**本地静态服务**（页面跨域 `fetch`，服务端需带 `Access-Control-Allow-Origin: *`）。
  MCP 自带的文件上传工具有 workspace root 限制，指向仓库构建产物会被拒；用静态服务绕开更稳。
- **口令类向导字段不要写进工具调用参数**：让静态服务额外提供一个仅回环可读的
  `/_bootstrap/params.json`（从环境变量取值），由页面脚本自己 `fetch` 后填表，凭据不进对话记录与
  文档。

#### 注入前的三道护栏（2026-11-05 事故后补）

**事故**：复用了一个「看起来空着」的端口（8791）来起静态服务，但该端口上其实是**另一个项目**
（另一个 workspace 的 fnOS 应用仓库）的静态服务；`fetch` 拿到的不是本应用的包，安全提示里的应用名
变成了别的应用，结果误触发了一次真实的「卸载 + 安装」，把用户设备上的另一个应用推进了
`upgrading`，靠平台自动回滚（`@apphome/.appstore-upgrade-rollback-*` 快照）才恢复，最后还需手动
「启用」才把服务拉起来。

由此固定三道护栏，缺一不可：

1. **不要复用来源不明的端口**：每次用新端口，或先用 `lsof -nP -iTCP:<port> -sTCP:LISTEN` 确认没有
   监听者、并确认监听进程的 cwd 属于**当前仓库**。`lsof -a -p <pid> -d cwd -Fn` 可看 cwd。
2. **注入前校验包身份**：`fetch` 后用 `blob.size` 与本地 `fnpack build` 产物的字节数比对（要更严就比
   sha256：`shasum -a 256`），不符立刻中止，不写 `files`、不派发事件。
3. **提交前校验应用名**：安全提示弹窗里必须出现**目标应用**的名字；名字不对要立即中止（此时还没写入
   任何东西），绝不要点「同意」。

这三条同样适用于「从 NAS 添加」通道：选完文件后同样先看安全提示里的应用名。

**测试结束后必须清理**：验证完成后，用同一条通道把为测试而安装的应用卸载掉，别把测试残留留在
设备上：

1. 应用中心 → 已安装 → 点卡片进详情（卡片标题区可点，进入后是「应用设置」侧栏 + 图标/版本信息）；
2. 详情页「打开 ▾」→ 下拉里选「卸载」（**这个下拉是唯一的卸载入口**，列表卡片上没有 `⋯`）；
3. 系统确认弹窗（显示应用名）点「确定」，进入卸载向导；
4. 选「**删除所有数据**」——测试数据没有保留价值，选「保留数据」会在设备上留下数据目录；
5. 卸载后**四向复核**：桌面图标已消失 + `curl` 入口地址连接失败（端口已释放）+
   「已安装」列表中不再有该应用 + 镜像已被删除。

**残留判定看「目录内条目数」，不看目录是否存在**：`@appconf` / `@appdata` / `@apphome` 下的
应用目录壳由平台在安装时创建、卸载时**不回收**，因此卸载后目录还在是正常现象。真正的残留
是目录里仍有删不掉的文件（历史 A 类应用出现过 `RESIDUAL_COUNT`，根因是容器以 root 写数据、
包用户无权删除）。判据：

```bash
for d in /vol*/@appconf/<app> /vol*/@appdata/<app> /vol*/@apphome/<app>; do
  echo -n "$d 条目数: "; ls -A "$d" 2>/dev/null | wc -l
done
```

条目数为 `0` 即无残留（`fn-nezha` 用 `user: "${TRIM_UID}:${TRIM_GID}"` 跑通后即为 0）。

清理后应把结论写回[真机验收记录](/validation/README)：设备当前状态必须是「已恢复原状」，
而不是「保留测试应用」。

**为什么必须看按钮文案而不是安装结果**：端口被占用时，向导的静态校验**不会**拦截（表单阶段无法
可靠判定运行时占用），最终由 `cmd/main status` 的返回值决定应用中心显示「启用」还是「打开」。
「已安装」列表里按钮是「启用」，就是端口占用被正确暴露的证据；若显示「打开」而实际不可访问，
才是需要拦截的缺陷。

**批量验收**：`scripts/batch-verify.mjs` 把上述流程批量化，逐个应用执行
「构建 → 上传 → 安装 → 入口探测 → 卸载 → 清理残留」，结果以 JSON Lines 逐条落盘。
用法、判定分级与设备清理纪律见 [批量真机验收规程](/testing/FNOS-001-batch-verification)。
设备地址、账号、暂存目录全部由环境变量传入（`FNOS_HOST` / `FNOS_SSH_USER` / `FNOS_STAGE_DIR`），
**不入库、不入文档**。

**注意事项**：

- Bridge 模式会切换用户当前标签页。需静默操作时用 JS SDK 调用
  `agent.page.setActiveTabId(tabId, { activate: false })` 精确选页。
- 注入本地文件要用文件选择器通道（`page.registerFileChooserListener` → `accept([路径])`），
  否则系统文件对话框会阻塞页面、让后续动作全部超时。
- 证据截图保存到仓库外的临时目录，不提交 `.fpk` 与截图二进制。

### 验收纪律：状态变更只走 GUI，shell 仅只读

安装、启用/停用、卸载等**一切应用状态变更必须通过 NAS 应用中心的真实界面操作**（chrome-devtools
或 Midscene 驱动），因为要验的正是「用户点这些按钮时会发生什么」。以下做法明确禁止：

| 禁止 | 原因 |
| --- | --- |
| 调 `/app-center/v1/install/*`、`/uninstall/*` 接口代替点界面 | 绕过了向导校验与前端状态机，验不出向导缺陷 |
| 用 `docker start/stop/rm`、`docker compose up/down` 操控应用容器 | 应用状态应由平台编排，手工操作会掩盖 `cmd/main`、权限、挂载问题 |
| 测试阶段做备份/移动/复制文件 | 测试只验安装-运行-卸载闭环；备份引入的权限与属主变化会污染结论 |

shell 允许的用途只有两类：**拉取镜像**（`docker pull`，为安装准备前置条件，不改应用状态）和
**只读查证**（`docker ps` / `docker inspect` / `docker logs` / `ls -A` 目录清点 / `ss -ltn` 端口探测 /
`curl` 入口探测）。判断某个命令是否越界，看它是否改变了应用或容器的生命周期状态。


## 文档开发

文档由 VitePress 构建，流程图由 `vitepress-mermaid-plugin` 在浏览器端渲染，不依赖任何系统可执行文件：

```bash
# 启动文档开发服务
pnpm run start -- --docs

# 构建文档
pnpm run build -- --docs

# 预览已经构建好的站点
pnpm run docs:preview
```

`start` 是开发服务的唯一根入口；CLI 通过 Turbo 的 `dev` 任务启动 `docs` workspace 的 VitePress 服务，文档开发端口固定为 `9876`。有 TTY 时它进入 `turbo watch`（保留 TUI 与快捷键），没有 TTY 时直接启动 `vitepress dev`，避免 interactive 任务报错。修改 `docs/` 下的 Markdown 后，VitePress 会自动更新页面。流程图用 ` ```mermaid ` 代码块编写，由插件转成客户端组件渲染，深色模式会自动切换主题。

## 根脚本与 Turbo

根脚本只负责把用户意图交给 CLI 或 Turbo：

```json
{
  "scripts": {
    "start": "pnpm exec fn-apps-cli start",
    "build": "pnpm exec fn-apps-cli build",
    "version": "pnpm exec fn-apps-cli version",
    "typecheck": "turbo run typecheck",
    "test": "turbo run test",
    "check": "pnpm exec fn-apps-cli check",
    "release:notes": "pnpm exec fn-apps-cli release:notes"
  }
}
```

### 任务关系

| 任务 | 调度方式 | 关键行为 |
| --- | --- | --- |
| `build` | `fn-apps-cli` | FPK 应用走 `fnpack`，文档走 VitePress |
| `start` | `fn-apps-cli` → `turbo watch dev` | 有 TTY 时保留 TUI，无 TTY 时直接启动 VitePress |
| `typecheck` | 根脚本 → `turbo run typecheck` | `^typecheck` 先检查依赖 |
| `test` | 根脚本 → `turbo run test` | 先完成当前包 `build` |
| `check` | `fn-apps-cli` | SDD 校验与文档构建 |

完整调度图和每个任务的分支见 [Package 任务与 Turbo](./package-tasks-and-turbo)。

## 版本与发布

项目/FPK 版本入口统一使用 `fn-apps-cli`：

```bash
# 交互选择发布版本
pnpm run version

# 直接指定
pnpm run version -- patch
pnpm run version -- minor

# 只修改文件，不提交
pnpm run version -- patch --no-commit --no-tag
```

项目版本更新根 `package.json`、`docs/package.json`、应用 `manifest` 和文档里的版本示例；文档站点从 `docs/package.json` 读取自身版本。默认创建提交和 `v<版本号>` Tag，不会自动 push。

推送项目 Tag 后，GitHub Actions 会构建 FPK 并发布 Release。具体 Workflow 见 [CI 构建](../build/ci)。

## 提交前检查

按改动范围选择检查；提交前建议执行完整检查：

```bash
# 文档或规格改动
git diff --check
pnpm run check -- --sdd
pnpm run build -- --docs

# 文档或规格改动
pnpm run check -- --sdd --docs

# 只查应用编排规则（compose 运行身份）
pnpm run check -- --apps

# 完整门禁（SDD + 文档构建 + 应用编排规则）
pnpm run check -- --all
```

`--apps` 校验 `apps/*/app/docker/docker-compose.yaml` 的运行身份写法：`user:` 只允许
`"${TRIM_UID}:${TRIM_GID}"`，写死数字 uid（含 `"1000:1000"`、`"0:0"`）一律报错；确需 root 的镜像必须在
`user:` 上方加 `# USER-EXCEPTION: <原因>` 才放行。`--all` 已包含该项，PR 的 `sdd-check.yml` 会自动拦截。

涉及 FPK、权限、Docker、网关或生命周期的改动，还必须在真实 fnOS 设备上完成安装、启动、停止、升级和卸载验证。

## 相关文档

- [Package 任务与 Turbo](./package-tasks-and-turbo)
- [快速开始](./quick-start)
- [fnpack 打包](../build/fnpack)
- [版本管理](../build/versioning)
- [CI 构建](../build/ci)
- [Manifest 配置](./manifest)
- [生命周期脚本](./lifecycle)
- [权限与入口](./permissions)
- [用户向导](./wizard)
