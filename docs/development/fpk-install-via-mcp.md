# 通过 MCP 安装 FPK 到真机

本文描述用 Chrome DevTools MCP（或等价的浏览器/桌面自动化）把本地构建的 `.fpk`
装到真实飞牛设备上的完整流程，以及**必须用眼睛确认的时刻**。

适用场景：真机验收、回归验证、线上问题复现。纯本地 `vite dev` 开发不涉及本文。

---

## 0. 第一原则：先看屏幕，再排查

自动化排查最容易犯的错，是把**脚本返回值**当成**用户实际看到的结果**。

两者不等价：

| 脚本看到的 | 用户看到的 |
| --- | --- |
| `dialog: null` | 弹框已关闭，因为**上传成功进入了下一步** |
| `ok: true` | 界面仍在转圈，或弹出了错误提示 |
| `injected=1` | 界面完全没反应（事件类型不对） |
| 元素存在 | 元素被另一个窗口盖住，看不见 |

**因此：每一次会改变界面的操作之后，第一个动作永远是截图或读可访问性快照，
再决定下一步。** 不要先读脚本返回值、再据此猜"大概失败了"。

> 实战教训：注入文件后弹框消失，脚本报「找不到弹框」，被判断成注入失败。
> 实际是上传成功、已进入「安装文件校验失败」确认框。
> 只因为没截图，多走了十几轮无效排查。

### 什么时候必须停下来看屏幕

以下每个动作**做完立刻截图**，不要连续执行：

| 时机 | 要确认什么 | 判断错会怎样 |
| --- | --- | --- |
| 点击打开弹框的按钮后 | 弹框是否真的出现、停在哪个 Tab | 对着不存在的元素反复操作 |
| 注入文件后 | 文件名是否出现在界面上 / 弹框是否关闭 | 把成功当失败，重复注入 |
| 弹框「消失」时 | 是进入下一步了，还是报错关闭了 | 后续步骤全部对不上 |
| 出现二确认框时 | 确认框的**文案**（校验失败？依赖变更？许可证？） | 点错按钮导致取消 |
| 点击确认/继续安装后 | 是否有进度、进度是否在动、是否变灰卡住 | 以为在装，其实已失败 |
| 安装声称完成后 | **应用 iframe 里是否真的渲染出界面** | 把「版本号变了」当成「装好了」 |
| 任何一次操作「没反应」 | 先截图，再怀疑脚本 | 在错误的层里瞎排查 |

### 不要做的事

- 不要因为脚本返回空/异常就断定失败，先看屏。
- 不要重复注入同一个文件来「试一下」——可能造成重复上传任务。
- 不要把 iframe 的 `src` 单独开新标签页来调试（见 §6）。
- 不要在未获授权时向设备存储写入文件（临时上传目录也不要用自己挑的路径）。

---

## 1. 前置检查

执行任何安装动作前确认：

```bash
# 设备可达（5666 是 http，5667 是 https，别混）
curl -s -o /dev/null -w '%{http_code}\n' http://<NAS_IP>:5666/

# 当前已安装版本（决定要不要升版本号）
fnos-cli --profile <p> --host <NAS_IP> --port 5666 --scheme http --allow-insecure-http \
  app list | grep -A2 <appname>
```

要点：

- **版本号必须递增**。应用中心按版本判断是否需要升级，同版本号重装通常被跳过。
  改 `manifest` 的 `version` 后必须执行 `node build-version.mjs`（或等价脚本），
  否则后端 `version.txt` 与包版本不一致。
- `fnos-cli` 连 5666 必须显式 `--scheme http --allow-insecure-http`。
  默认 `auto` 会猜成 https，直接连不上。

---

## 2. 构建与产物校验

```bash
cd apps/<appname>
# 1) 升版本
sed -i '' 's/^version               = .*/version               = <NEW>/' manifest
node build-version.mjs

# 2) 构建前端
cd web && npx vite build && cd ..

# 3) 打包
rm -f <appname>.fpk && fnpack build
```

### 三个必须校验的点

**a) `fnpack build` 失败也可能返回 0** —— 用时间戳和包内版本确认真的重新打了：

```bash
ls -la <appname>.fpk                    # mtime 必须是刚才
tar -xzOf <appname>.fpk manifest | grep '^version'
```

**b) 前端资源路径必须带网关前缀**（白屏的头号原因）

飞牛网关把应用挂在 `/app/<appname>/` 下。若构建时 `base` 为 `/`，
产物会引用 `/assets/index-xxx.js`，浏览器按站点根去取 → 全部 404 → iframe 黑屏。

```bash
# 构建后必查
grep -oE '(href|src)="[^"]*"' app/ui/dist/index.html
# 期望：/app/<appname>/assets/... 与 /app/<appname>/favicon.ico
```

该配置来自 `web/.env.production` 的 `VITE_BASE_URL`。
**这个文件必须入库**：若被 `.gitignore` 的 `.env.*` 排除，换机器/CI 构建会回落
到 `base=/`，重现白屏。检查方式：

```bash
git ls-files --error-unmatch web/.env.production
```

**c) `app/` 目录在包内是 `app.tgz`**，不是散文件。校验包内容要解开看：

```bash
T=$(mktemp -d) && tar -xzf <appname>.fpk -C "$T" app.tgz
tar -tzf "$T/app.tgz" | grep -E 'ui/dist/index.html|ui/images/icon_'
```

---

## 3. 三条安装通道

按可用性排序。**真机验收优先用 A**，因为只有界面能处理依赖、向导和签名提示。

### A. 应用中心 Web 界面（推荐）

流程：进入应用中心 →「手动安装」→ 选存储空间 →「从电脑上传」→ 选 `.fpk`
→ 确认校验提示 → 等安装完成。

这是唯一能正常处理：

- 依赖应用（`install_dep_apps`）的安装/变更
- `wizard/install` 向导参数
- 未签名/第三方包的「安装文件校验失败」二次确认

> 自建包必然触发「安装文件校验失败」。它只是签名信任提示，点**继续安装**即可，
> 不是错误。这一步不做就会一直停在安装前。

### B. app-center HTTP 接口（无 UI，脚本化）

适合批量或无人值守。关键接口：

```text
POST /app-center/v1/download/upload      multipart: taskID, file, volumeID
GET  /app-center/v1/download/status?downloadTaskId=<taskID>&language=zh-CN
POST /app-center/v1/update/task          JSON
```

`update/task` 的 body：

```json
{
  "appName": "<appname>",
  "packageType": "local",
  "updateVersion": "<NEW>",
  "taskId": "<uploadTaskID>",
  "systemParameters": {
    "agreedToProtocol": true,
    "installVolumeID": 2,
    "dataVolumeId": 2,
    "immediateStart": true,
    "apiScope": {}
  }
}
```

注意：

- 必须在**已登录的浏览器页面上下文**里执行，凭证只存在于页面会话。
- `download/status` 会返回 `installedInfo.version` 与 `canUpgrade`，先确认再升级。
- 返回里拿到 `taskId` **不代表任务已跑**。本流程中出现过返回 taskId 但
  进度恒为 0、随后 `download/status` 变 `notfound` 的情况。
  判断是否真的装上，只看 §5 的实机确认。

### C. fnos-cli（能力受限）

```bash
fnos-cli --profile <p> --host <IP> --port 5666 --scheme http --allow-insecure-http \
  app install-fpk <path> --volume-id 2 --data-volume-id 2 --accept-license --yes
```

已知限制（都会直接拒绝，属于有意为之的安全边界，不是参数写错）：

| 报错 | 含义 |
| --- | --- |
| `has dependency app changes that require App Center UI` | 有依赖变更，必须走界面 |
| `requires custom wizard parameters; install it from App Center UI` | 有安装向导 |
| `POST /app-center/v1/download/upload failed ... 127.0.0.1:5667 timeout` | CLI 内部回环调用失败 |

`install-fpk` 支持 `--remote-path`（设备上的绝对路径），但传入后仍会被上面两条
依赖/向导限制拦住。**遇到这些提示不要继续换参数试，直接转到通道 A。**

---

## 4. 文件选择注入（通道 A 的关键技巧）

「从电脑上传」会打开原生文件选择器，自动化无法直接操作。
`upload_file` 工具能办，但它的可写根目录由 MCP 进程 cwd 决定，
通常不包含工作区，会报 `not within any of the configured workspace roots`。

可行的替代：**拦截 `input.click()`，在点击瞬间填入文件**。

### 为什么必须在这个时机

飞牛应用中心的上传组件形如：

```js
selectFile: (handlers) => {
  const onDone = (e) => {
    const files = Array.from(e.target.files || [])
    e.target.files = null
    e.target.value = ''
    handlers.onInputFileChange(files)
  }
  inputRef.current.addEventListener('input', onDone, { once: true })  // 注意是 input
  inputRef.current.click()
}
```

两个关键点：

1. **监听的是 `input` 事件，不是 `change`**。派发 `change` 完全无效。
2. handler 是在 `click()` 之前临时绑定的。所以必须在 `click()` 被调用时注入，
   提前往 input 塞文件（哪怕 `files.length === 1`）界面也不会有任何反应。

### 模板

```js
// 1) 准备 File（通过本地静态服务取回，避免受 MCP 可写根限制）
const blob = await (await fetch('http://<DEV_IP>:<PORT>/<appname>.fpk')).blob()
const file = new File([blob], '<appname>.fpk', { type: 'application/octet-stream' })

// 2) 拦截 click
const proto = HTMLInputElement.prototype
const origClick = proto.click
let injected = 0
proto.click = function () {
  if (this.type === 'file') {
    if (this.webkitdirectory) return          // 目录型 input 放行给原逻辑或直接拦住
    const dt = new DataTransfer()
    dt.items.add(file)
    this.files = dt.files
    injected++
    this.dispatchEvent(new Event('input', { bubbles: true }))   // 必须是 input
    return
  }
  return origClick.apply(this, arguments)
}

// 3) 触发
;[...dialog.querySelectorAll('button')]
  .find(b => b.innerText.trim() === '从电脑上传').click()

await new Promise(r => setTimeout(r, 3000))
proto.click = origClick        // 一定要还原，避免污染后续交互
```

配套准备：本地起一个允许跨域的静态服务托管 `.fpk`（监听 `0.0.0.0`，
响应头带 `Access-Control-Allow-Origin: *`）。注意 **iframe 页面到本机 http 的
混合内容限制**——在 https 页面里会静默失败。

---

## 5. 安装完成判定

**版本号变了 ≠ 装好了。** 必须两级确认。

### 一级：版本与状态

```bash
fnos-cli ... app list    # 期望：version = <NEW>，status = running
```

### 二级：应用真的能渲染

打开应用（界面里点「打开」，或从桌面图标进入），**截图看 iframe 内容**。

用脚本读 iframe 内部状态辅助判断（同源可直接读 `contentDocument`）：

```js
const f = [...document.querySelectorAll('iframe')]
  .find(x => x.src.includes('<appname>'))
const doc = f.contentDocument
return {
  bodyLen: doc.body.innerHTML.length,        // 黑屏时通常 < 100
  scriptSrc: [...doc.querySelectorAll('script[src]')].map(s => s.src),
  text: doc.body.innerText.slice(0, 200),
}
```

判读：

| 现象 | 含义 |
| --- | --- |
| `bodyLen` 很小、`bodyText` 为空 | 白屏。先查 `scriptSrc` 是否带网关前缀 |
| `scriptSrc` 是 `/assets/...`（无前缀） | §2b 的 base 配置错误 |
| `bodyLen` 正常且有真实业务数据 | 渲染成功 |

**「有真实数据」很重要**：概览页显示真实容量/授权项数，说明前后端与网关链路都通，
不只是静态资源能加载。

---

## 6. 已知陷阱清单

| 陷阱 | 表现 | 处理 |
| --- | --- | --- |
| 端口协议混淆 | 连接失败/证书错误 | 5666=http（需 `--scheme http --allow-insecure-http`），5667=https |
| 版本号未递增 | 上传成功但版本不变 | 改 `manifest` + `build-version.mjs` 后重打包 |
| `VITE_BASE_URL` 缺失 | iframe 黑屏，`/assets/*` 404 | §2b |
| `.env.production` 未入库 | 换机构建重现黑屏 | `git ls-files` 确认已跟踪 |
| 派发 `change` 事件 | 注入后界面无变化 | 改派 `input` |
| 提前注入 | input 有文件但界面无变化 | 在 `click()` 瞬间注入 |
| 未签名包 | 「安装文件校验失败」 | 这是二次确认，点**继续安装** |
| `fnos-cli install-fpk` 依赖/向导报错 | 直接拒绝 | 改走界面，不要换参数硬试 |
| 单独打开 iframe 的 src 调试 | 行为与宿主内不一致 | 始终在宿主的 iframe 里调试 |
| 只看脚本返回值 | 把成功判成失败 | §0 |

---

## 7. 排查决策树

出现异常时按顺序走，**每一步都先看屏**：

```
出了状况
├─ 截图看界面现在是什么
│
├─ 界面弹了框？
│   ├─ 「安装文件校验失败」→ 正常，点继续安装
│   ├─ 「依赖变更 / 需要向导」→ 只能走界面，按提示操作
│   └─ 其它错误文案 → 按文案处理，不要猜
│
├─ 界面没弹框，但也没变化？
│   ├─ 按钮 loading 还在转 → 在等，别重复点
│   ├─ loading 消失且无提示 → 看网络请求是否发出
│   └─ 请求都没发 → 前端前置校验拦了，看页面提示文案
│
├─ 上传成功但版本没变？
│   ├─ 打包时的版本号是否真的递增（tar 解包看 manifest）
│   └─ 是否点了「继续安装」而不是「取消」
│
└─ 版本变了但应用黑屏？
    ├─ 读 iframe contentDocument
    ├─ scriptSrc 无网关前缀 → 修 VITE_BASE_URL 重新构建部署
    └─ scriptSrc 正确 → 看后端是否起来（直连 /api/system/health 应返回业务错误而非连接失败）
```

---

## 8. 完整清单

```text
[ ] 确认设备可达（http 5666）
[ ] 记录当前已安装版本
[ ] 递增 manifest version + 生成 version.txt
[ ] 构建前端，grep 产物确认资源带网关前缀
[ ] fnpack build，校验 mtime 与包内版本
[ ] 解包确认 app.tgz 内含 ui/dist 与新图标
[ ] 起本地跨域静态服务托管 .fpk
[ ] 界面「手动安装」→ 截图确认弹框
[ ] 点击瞬间注入 + 派发 input 事件 → 截图确认
[ ] 「安装文件校验失败」→ 点继续安装 → 截图确认
[ ] 轮询版本变为新版本且 running
[ ] 打开应用，截图确认真实渲染且有业务数据
[ ] 清理本地临时服务与临时文件
```
