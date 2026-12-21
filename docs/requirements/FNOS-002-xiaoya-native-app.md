---
title: FNOS-002 小雅 Alist 飞牛原生应用
description: 把 all_in_one.sh 的交互式终端脚本重构为前后端分离的飞牛原生应用 fn-xiaoya-native，以非 root 方式管理小雅 Alist 与周边服务。
id: FNOS-002
status: 规划中
owner: tnnevol
targetVersion: v7.x
lastVerified: 2026-12-15
---

# FNOS-002 小雅 Alist 飞牛原生应用

| 字段 | 值 |
| --- | --- |
| 需求编号 | FNOS-002 |
| 提出日期 | 2026-11-17 |
| 需求状态 | <Badge type="warning" text="规划中" /> |
| 关联计划 | [PLAN-FNOS-002 小雅原生应用实施计划](/plans/PLAN-FNOS-002-xiaoya-native-app) |

## 需求背景与目标

小雅 Alist 的官方安装入口是 `all_in_one.sh`（上游 `xiaoyaDev/xiaoya-alist`，脚本版本 `v1.8.4-2025_06_14_19_04`，6567 行）。它是一个**交互式终端菜单脚本**：全部用户操作通过 `read`、数字菜单、隐藏密码输入和「按任意键继续」完成，并要求以 root 身份运行。

在飞牛 fnOS 上直接使用该脚本存在四类不可接受的问题：

1. **交互模型不匹配**：fnOS 应用的生命周期回调（`install_callback`、`cmd/main` 等）不允许阻塞在 `read` 上。脚本的终端菜单无法放进任何生命周期阶段。
2. **权限模型不匹配**：脚本要求 root，并修改宿主机全局状态 —— `/etc/profile`（追加 `alias xiaoya` 且每次执行都从远端下载脚本）、`/etc/hosts`（写入 `xiaoya.host`）、`/etc/sysctl.conf`（写 inotify 参数后 `sysctl -p`）、root crontab，以及对配置与媒体目录大量 `chmod 777`。这绕过了 fnOS 的应用用户隔离与生命周期管理。
3. **供应链不可复现**：脚本运行时 `source` 多个远端基础脚本（`base.sh`、`image_mirror.sh` 等），部分下载使用 `curl -sLk`（关闭 TLS 校验），并用 `eval` 拼接 Docker 命令。同一命令在不同时间可能执行不同内容。
4. **无状态可见性**：所有配置散落在终端进程内的变量和若干 `.txt` 文件中，没有可查询的服务状态、任务进度或错误归因，用户只能回到终端重新跑一遍菜单。

本需求的目标是把 `all_in_one.sh` 的**业务能力**（账号授权、小雅容器生命周期、元数据下载解压、周边服务）搬进一个前后端分离的 fnOS 原生应用 `fn-xiaoya-native`：
前端是一套基于成熟 Vue3 后台脚手架的管理面板，后端是一个以**非 root 包用户**运行、只操作本应用自有资源的服务。

**还原边界**（本需求最重要的约束）：

- 不使用 root。应用以 fnOS 包用户运行；仅当需要管理 Docker 时通过 `join-groups: ["docker"]` 取得 Docker 组权限，并且后端只暴露固定的操作白名单。
- 只有 `xiaoya-alist` 本体使用 Docker 镜像；其余 auth、元数据下载解压、助手等能力由本应用后端**原生实现**，不再套一堆伴随容器。
- 不复用 `all_in_one` 的任何 Docker 镜像作为面板载体（即不把面板打包成容器镜像分发）。
- 不继承脚本的全局系统副作用：不写 `/etc/profile`、`/etc/hosts`、`/etc/sysctl.conf`、root crontab，不使用 `chmod 777`，不使用 `curl -k`，不 `eval` 拼接命令。
- 开发环境不依赖飞牛私有 API，本地可独立完成 UI 与功能开发；生产阶段通过飞牛统一网关接入。

## 需求目标

1. 用户能在 fnOS 桌面打开应用面板，完成小雅 Alist 的首次配置、启动、停止、更新与卸载，全程不需要终端。
2. 账号授权（阿里云盘 Token、115/夸克/UC Cookie）能在面板中通过扫码或粘贴完成，并落盘为小雅可识别的配置文件。
3. 元数据（`all.mp4`、`115.mp4`、`config.mp4` 等）能通过面板下载、校验、解压到受控目录，并有可观察的任务进度与日志。
4. 应用以非 root 包用户运行；面板任何操作都不能让后端执行前端传入的任意命令或任意路径。
5. 后端在开发环境可脱离飞牛 API 独立启动与调试；生产环境通过统一网关暴露，并基于网关转发的用户 Header 做鉴权。
6. 卸载时用户可以选择保留或删除数据，且只删除应用自己创建的目录。

## 涉及范围

| 对象 | 位置 | 职责 |
| --- | --- | --- |
| 上游脚本（只读参考） | `tmp/fn-xiaoya-native/refs/xiaoya-alist/all_in_one.sh` | 业务能力与配置文件的唯一事实来源；不复制文件内容，不向上游提交补丁 |
| 授权流程参考（只读参考） | `tmp/fn-xiaoya-native/refs/OpenList-OnlineAPI/` | 扫码/OAuth 授权端点与流程参考，用本应用后端重写 |
| 前端脚手架（只读参考） | `tmp/fn-xiaoya-native/refs/art-design-pro/` | Vue3 + Vite + TypeScript + Element Plus 后台模板，MIT 许可 |
| 目标应用 | `apps/fn-xiaoya-native/` | FPK 目录、生命周期脚本、网关入口、向导 |
| 后端服务 | `apps/fn-xiaoya-native/app/server/` | 非 root 后端：配置、容器、任务、鉴权 |
| 前端面板 | `apps/fn-xiaoya-native/app/web/`（构建产物 `app/ui/dist/`） | 管理面板静态资源 |
| 需求与计划 | `docs/requirements/`、`docs/plans/` | 范围、优先级、验收条件与实施计划 |

`tmp/` 下的参考项目**禁止入库**（仓库 `.gitignore` 已忽略 `tmp/`）。上游 `all_in_one.sh` 为 GPL-3.0，本仓库为 Apache-2.0：只复现业务行为与配置文件契约，不复制上游脚本代码。

## 功能列表

| 编号 | 优先级 | 功能 | 用户行为 | 状态 |
| --- | --- | --- | --- | --- |
| FNOS-002-01 | P0 | 非 root 运行基线 | 应用以包用户启动；需要 Docker 时加入 `docker` 组并只执行固定 Compose 操作 | <Badge type="warning" text="规划中" /> |
| FNOS-002-02 | P0 | 前后端分离骨架与网关入口 | 开发环境前后端独立启动；生产环境通过 `/app/fn-xiaoya-native` 统一网关访问 | <Badge type="warning" text="规划中" /> |
| FNOS-002-03 | P0 | 小雅 Alist 容器生命周期 | 面板可启动、停止、重启、更新小雅容器并看到容器状态与日志尾部 | <Badge type="warning" text="规划中" /> |
| FNOS-002-04 | P0 | 账号授权（阿里云盘 Token） | 用户扫码或粘贴获取 Refresh/Open Token，面板显示校验结果 | <Badge type="warning" text="规划中" /> |
| FNOS-002-05 | P0 | 网盘 Cookie 与转存配置 | 用户配置 115/夸克/UC Cookie、115 回收站密码、转存目录（来自阿里云盘资源库）、强制登录密码 | <Badge type="warning" text="规划中" /> |
| FNOS-002-11 | P1 | 阿里云盘 TV Token 换取地址 | 可选配置自建 TV Token 连接器地址，容器与面板都从该地址刷新 Open Token | <Badge type="warning" text="规划中" /> |
| FNOS-002-06 | P1 | 元数据下载与解压任务 | 用户在面板对元数据包执行下载、解压、下载并解压、指定目录解压，并查看进度与日志 | <Badge type="warning" text="规划中" /> |
| FNOS-002-07 | P1 | 服务连通性与磁盘检查 | 面板显示小雅连通性、下载地址签名可用性、目标目录容量 | <Badge type="warning" text="规划中" /> |
| FNOS-002-08 | P1 | 周边服务开关 | 用户可按需启用/停用 TVBox、115 Cleaner、Proxy、助手等伴随能力 | <Badge type="warning" text="规划中" /> |
| FNOS-002-09 | P2 | 定时任务 | 用户在面板配置定时重启、定时元数据更新 | <Badge type="warning" text="规划中" /> |
| FNOS-002-10 | P2 | Emby/Jellyfin 联动 | 面板切换 Emby 镜像版本、修复 `xiaoya.host` 解析 | <Badge type="warning" text="规划中" /> |

## 交互和行为约束

### 权限与身份

- `config/privilege` 使用 `run-as=package`；包用户为 `fn-xiaoya-native`。
- 需要 Docker 时使用 `join-groups: ["docker"]`。目标设备必须存在 `docker` 组；缺失时安装阶段明确失败并提示，不静默回退 root。
- Docker 组接近 root 权限，因此后端必须执行白名单：只允许 `compose up/down/restart/pull/config` 与 `ps/logs/inspect`，并且项目名、容器名、镜像名来自应用配置而非请求参数。
- 面板不接受任意 Shell、任意 Docker 命令、任意宿主机路径。

### 路径与数据

- 配置、媒体、临时目录全部落在应用自己的目录：`TRIM_PKGVAR`、`TRIM_APPDEST_VOL/@appshare/fn-xiaoya-native/`，或 `config/resource` 声明的 `data-share` 子目录。
- 不探测 `/vol1/1000`、不使用 `/etc/xiaoya`、不使用 `/opt/media` 作为回退。
- 不写 `/etc` 下任何文件；主机名解析通过容器网络与服务名完成，不改 `/etc/hosts`。
- 不使用 `chmod 777`；敏感文件（Token、Cookie、密码）以 `600` 保存，且不写入日志。

### 授权

- 阿里云盘扫码、115 扫码等能力由本应用后端直接实现（参考 OpenList-OnlineAPI 的端点与流程），不依赖第三方公共服务。
- 授权结果校验后才写入小雅配置文件；失败的授权不覆盖原有可用配置。
- 面板不回显完整 Token/Cookie，只显示掩码与更新时间。

### 开发与生产环境

- 开发环境：前端 `vite dev` 通过代理访问本地后端；后端通过环境变量指定数据目录，不读取 `TRIM_*` 缺失即崩溃。
- 生产环境：后端监听 `${TRIM_APPDEST}/app.sock` Unix Socket，网关 `gatewayPrefix=/app/fn-xiaoya-native`。
- 鉴权：生产环境从 `X-Trim-Userid`、`X-Trim-Isadmin`、`X-Trim-Username` 读取用户上下文；开发环境使用本地开发身份，两者不得混用。

## 不在本次范围内

- 不迁移脚本的终端菜单、二维码终端渲染、`read` 交互。
- 不实现 `/etc/profile` alias、`/etc/hosts` 写入、`/etc/sysctl.conf` inotify 调整、root crontab、`CasaOS`/`Portainer`/`Auto_Symlink`/`Onelist` 等第三方面板捆绑。
- 不复制上游 GPL-3.0 脚本代码；不复用 `all_in_one` 的伴随容器镜像。
- 不承诺 macOS 分支能力；脚本的 macOS 分支不作为还原目标。
- 不在首次实现中提供多用户隔离的内存/磁盘配额。

## 验收条件与完成状态

| 编号 | 优先级 | 验收条件 |
| --- | --- | --- |
| FNOS-002-AC-01 | P0 | `config/privilege` 为 `run-as=package`；真实设备上应用进程 UID 非 0；`docker` 组缺失时安装给出可执行错误提示 |
| FNOS-002-AC-02 | P0 | 开发环境 `pnpm dev`（前端）与后端独立启动可完成登录与主要页面浏览，全程不调用飞牛私有 API |
| FNOS-002-AC-03 | P0 | 生产环境通过 `/app/fn-xiaoya-native` 可打开面板；未登录请求被网关拦截；面板能读到 `X-Trim-Username` |
| FNOS-002-AC-04 | P0 | 面板可启动/停止/重启小雅容器，状态与 `docker ps` 一致；容器名与项目名来自应用配置 |
| FNOS-002-AC-05 | P0 | 面板可完成阿里云盘 Token 授权并落盘；Token 掩码显示；授权失败不覆盖已有配置 |
| FNOS-002-AC-11 | P0 | 转存目录选择器列出的目录来自阿里云盘资源库（无资源库时回退备份盘并在面板说明）；保存目录 ID 时同步写入 `folder_type.txt`，容器日志不出现 `NotFound.ParentFileId` |
| FNOS-002-AC-12 | P1 | 配置 TV Token 换取地址后，面板与小雅容器使用同一地址刷新 Open Token；未配置时沿用 Open Token 换取服务 |
| FNOS-002-AC-13 | P0 | 「阿里转存 115」开启时写入 `ali2115.txt` 的 cookie/purge/dir_id 三行；115 Cookie 缺失时拒绝开启并指路 |
| FNOS-002-AC-14 | P1 | TV Token 连接器随小雅 compose 一起创建（端口 34278 仅绑回环），容器内用服务名访问；换取地址默认不切换为连接器，由用户显式填写后才生效 |
| FNOS-002-AC-15 | P0 | 强制登录、回收站密码、链接签名、阿里转存 115 保存后自动重启小雅服务并回报结果；开关行的标签点击不会翻转开关 |
| FNOS-002-AC-06 | P0 | 后端拒绝任何非白名单 Docker 操作与非应用目录路径；构造恶意请求不产生副作用 |
| FNOS-002-AC-07 | P1 | 元数据任务可下载并校验大小，进度与阶段在面板可见；失败有原因与建议，不留下可误解压的半成品 |
| FNOS-002-AC-08 | P1 | 磁盘空间不足与连通性失败在面板有明确提示，且不创建任务 |
| FNOS-002-AC-09 | P1 | 卸载向导可选择保留/删除数据；删除不会触及用户原始媒体目录与框架目录 |
| FNOS-002-AC-10 | P2 | 定时任务与应用自有调度生效，不使用系统 crontab |

状态看板：

| 阶段 | 状态 | 下一步 |
| --- | --- | --- |
| 需求与计划落库 | <Badge type="warning" text="进行中" /> | 完成 PLAN-FNOS-002 阶段划分 |
| 应用骨架与权限基线 | <Badge type="warning" text="规划中" /> | 建立 `apps/fn-xiaoya-native` 基础结构与 `config/privilege` |
| 后端核心能力 | <Badge type="warning" text="规划中" /> | 配置、容器、任务、鉴权四类接口 |
| 前端管理面板 | <Badge type="warning" text="规划中" /> | 选定脚手架并接入接口 |
| 本地联调与打包 | <Badge type="warning" text="规划中" /> | 本地跑通并 `fnpack build` |
| 真实 NAS 验收 | <Badge type="warning" text="待确认" /> | 需要目标设备与 Docker 组环境 |

## 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-17 | 建立需求文档：确认非 root 边界、仅小雅本体使用 Docker、开发环境不依赖飞牛 API、生产接入统一网关 |
| 2026-12-15 | 补 AC-11/AC-12：转存目录必须来自资源库并与 `folder_type.txt` 同盘；新增可选 TV Token 换取地址。真机确认 `ParentFileId` 与 93.6 KB 异常下载均由盘选错导致 |
| 2026-12-15 | 同步目录不设默认勾选：新装应用 `paths` 为空，未选目录时不允许开启同步；去掉面板里的兜底目录清单（可选目录只来自目录树与已保存值） |
| 2026-12-15 | 容器日志按时间升序重排（`docker logs` 是流顺序，会出现时间倒流）；新增「应用日志」菜单读取 `server.log`，并在「可查看应用日志」类提示里提供直达链接 |
| 2026-12-15 | 菜单平铺去分组并重排为「运行概览 / 网盘授权 / 元数据 / 元数据同步 / 小雅服务 / 应用日志 / 设置」；任务并入元数据页底部，访问控制并入设置，同步日志并入应用日志 |
| 2026-12-15 | 网关反代改写小雅文档里的绝对路径（资源、CSS url、`base_path`、`cdn`）并改写重定向，补齐网关前缀；相对路径与协议相对地址不动 |
| 2026-12-15 | TV Token 连接器随 compose 默认创建并自动写 `open_tv_token_url.txt`；修复「阿里转存 115」只写空文件导致无效；强制登录/回收站密码/签名等改后自动重启容器；开关行的 label 不接收点击，避免误触发保存 |
| 2026-12-15 | 真机验证后调整：连接器只默认创建、不默认改换取地址（实测标准 Open Token 会被连接器判失效）；compose up/pull 超时放宽到 10 分钟（首次拉 81MB 连接器镜像会超过 2 分钟） |
| 2026-12-15 | 应用日志卡片撑满剩余高度；应用日志与容器日志增加「新日志滚动触底」开关（默认开）；主题切换从顶栏移到侧栏底部，展开显示图标+下一主题名、折叠只显示图标 |
| 2026-12-15 | 凭据检测状态标签抽成组件：检测中文案改为「检测」并带旋转图标、标签不换行；字段列加宽到 170-190px |
| 2026-12-15 | TV Token 连接器改为 compose profile 默认不启动，设置页一键启用；默认换取地址保持公共服务（真机确认连接器拒绝标准 Open Token，强制启用会让 AliyundriveCron 刷新失败）；新增连接器日志查看（`?service=tvtoken`） |
| 2026-12-16 | 连接器地址按脚本网络方式写入：bridge 写 `http://<本机局域网IP>:34278/oauth/alipan/token`（端口发布 34278:34278），hostmode 写 `http://127.0.0.1:34278/...`（仅绑回环）；健康检查按 34278 + 端点识别 TV 通道 |
| 2026-12-16 | 「授权目录」只做 NAS 授权，不再自动把授权目录设为当前元数据目录；授权成功后刷新授权列表；「选择目录」弹框新增刷新按钮，重挂载树取最新授权范围 |
| 2026-12-16 | 日志与任务改为 SSE 实时推送（内置 better-sse，零依赖 MIT）：应用日志/容器日志/任务列表/任务详情；移除全部定时刷新下拉与计时器；刷新按钮文案统一为「刷新」，日志触底改为按钮式开关；填 115 回收站密码自动开启只清回收站；元数据包补远端大小与修改时间（AList 接口失败时用 Range 探测） |
| 2026-12-16 | 任务详情增加「小雅路径」「下载目录」（链接调飞牛 SDK openFileManager 打开文件管理器）与「哈希校验」；下载完成后计算 md5/sha1/sha256，优先比对远端哈希，否则与上次记录比对，首次只记录、不谎称通过 |
| 2026-12-16 | 元数据目录结构落定：压缩包在 `<元数据目录>/temp`，解压与同步在 `<元数据目录>/xiaoya`，Emby 配置包在 `config`；旧位置压缩包首次访问自动迁移。任务详情补「任务类型」；元数据包操作收敛为「下载并解压 + 删除包 + 更多」，已下载时文案改「重新下载（并解压）」；解压前检查本地 glue 镜像，缺失才拉取 |
| 2026-12-16 | 修复「已解压」误判：原逻辑只看共享 xiaoya 目录是否非空，导致解压任意一个包后全部显示已解压；改为按包记录解压标记（metadata-extracted.json），并用历史成功任务回填 |
| 2026-12-16 | 修复深色模式侧栏「浅色模式」按钮文字与图标颜色：暗色菜单文字色写成无效的 `rgba(#FFFFFF, 0.7)`，浏览器忽略后回退为深色，改为 `rgba(255,255,255,0.85)` |
| 2026-12-16 | 新增 TV Token 扫码授权（115 转存）：按上游 alitoken2 流程取时间戳 → 二维码 → 轮询 openapi.alipan.com → AES 解密 refresh token → 写 myopentoken.txt 与 TV 换取地址 → 重启小雅；记录 open_token_mode.txt，启动时不再把 TV 地址改回公共桥 |
| 2026-12-16 | TV Token 模式下凭据健康检查改按 alipan-tv-token.pages.dev 探测，避免刚扫好的 TV Token 被判失效 |
| 2026-12-17 | 移除「扫码获取 Open Token」入口：该功能由 TV Token 扫码完整替代（TV token 同样写入 myopentoken.txt，且带 115 转存所需写权限）。阿里云盘页只保留 Refresh Token 扫码与 TV Token 扫码；状态表去掉「Open Token 换取服务」行，Open Token 行标注（TV） |
| 2026-12-17 | 修复元数据同步扫描只读一层目录的问题：改为从勾选目录递归遍历（对齐 solid.py），增加扫描进度、空结果判定为失败；同步文件 URL 按路径段编码，避免文件名含 #/? 时下载错误 |
| 2026-12-17 | 菜单调整为运行概览/网盘授权/小雅服务/高级配置/元数据/应用日志；TV 连接器拆为独立 compose（启动不拉小雅），运行概览与「小雅服务」均可操作；应用日志合并应用/小雅服务/TV 连接器并加来源前缀，小雅服务页移除容器日志；存储状态与运行信息迁入运行概览；元数据页合并「元数据同步」标签页，同步状态改 SSE 并增加步骤/进度条与新增/更新日志；目录管理列表限高、新建文件夹移入操作列并增加「打开」调用飞牛文件管理器；修复小雅启动误判 34278 端口占用 |
| 2026-12-17 | 扫码授权交互：生成二维码后隐藏刷新、显示倒计时与过期状态，按钮改为「取消/重新生成」；TV 扫码前自动启动连接器，取消或扫码完成后按开关状态关闭连接器 |
| 2026-12-17 | 修复 TV Token 扫码成功但换不到令牌：换取请求漏传二维码阶段的设备参数（t/d/wifiMac 等），上游判为非法请求；改为复用会话参数并补充错误原因 |
| 2026-12-17 | 运行概览按模块拆分接口：新增 /api/system/info、/api/system/docker、/api/auth/summary；概览页各模块独立加载与刷新，不再用页面级聚合请求 |
| 2026-12-17 | 目录管理操作收敛为「打开/删除/更多（重命名）」，恢复右上角「新建文件夹」；修复 NAS iframe 内 SDK ready 握手失败被当成「无法加载飞牛 SDK」的问题 |
| 2026-12-17 | 修复 iframe 内文件管理器打开失败（Connection timed out after 1500ms）：SDK ready 失败后主动 reconnect 并重试一次 openFileManager；运行概览 TV 卡片移到小雅服务后 |
| 2026-12-17 | 元数据包状态修正：已解压要求压缩包仍在且标记存在，删除 temp 包后回落未下载；删除 xiaoya 内目录时清空解压标记；有标记文件后不再用历史任务回填；远端大小拒绝 256B 登录页误报；按钮文案精简为下载解压/重新下载解压/删除 |
| 2026-12-18 | 目录列表优化：授权目录缓存 60s、ACL 查询缓存 30s 并限时 3s，避免飞牛 socket 卡住导致接口超时；SDK 不再在应用启动时预热，打开文件管理器失败时丢弃旧实例并用新实例重试 |
| 2026-12-18 | TV Token 扫码成功后换取地址改写到本地连接器（公共 TV 服务不可达时健康检查失败），健康检查按实际地址探测；容器不存在时「重启」改为创建并启动；同步扫描单目录失败重试一次并跳过，不再中断整次同步 |
| 2026-12-18 | TV 连接器回归小雅同一 compose/项目：连接器是 Open Token(TV) 的刷新换取决口，必须随小雅启停；TV 模式下禁止单独停止；升级时自动清理旧 fn-xiaoya-tv 项目；目录行内新建文件夹在选中文件夹内创建、顶栏在当前目录创建；文件打开改用 showFileDetails |
| 2026-12-18 | 同步设置新增「镜像」选择：枚举候选镜像并展示 NAS 侧延迟，支持测速刷新；选择后保存到 sync.json 并清空/重载目录树，扫描与下载均使用所选镜像（后端白名单校验） |
| 2026-12-18 | 修复「重启」不应用镜像/Emby 端口等 compose 变更：改为 up -d --force-recreate；验证 Emby 端口开关重启后 2345-2347 正确增删，TV 连接器已回归主 compose 项目 |
| 2026-12-18 | 小雅服务页新增镜像版本检测：进入页面检查本地/远端 digest，仅发现新版本时启用「更新」；小雅与 TV 连接器卡片抽出通用 ContainerStatusCard，统一状态/镜像/详细状态/端口展示 |
| 2026-12-18 | 同 compose 多容器操作隔离：小雅的启动/停止/重启/更新只作用于 alist 服务，TV 连接器只作用于自身；小雅服务页新增 Compose 容器卡片，支持全部启动/停止/清除（down 保留数据目录） |
| 2026-12-18 | 所有菜单启用 keep-alive；顶栏刷新按钮改为只递增当前路由的组件 key，强制重建当前菜单生命周期，不销毁其它菜单缓存 |
| 2026-12-18 | 容器生命周期交给 FPK 应用：应用停止时停止所有已运行容器（Node SIGTERM + cmd/main 兜底 docker stop），应用启动时只启动已创建容器、不创建缺失容器；compose 移除 restart: unless-stopped，启动时将已有容器重启策略改为 no |
| 2026-12-18 | 元数据下载支持断点续传：`.part` + Range 续传、服务端不支持 Range 时安全重下、续传补算哈希；下载不完整时主操作显示「继续下载解压」，更多菜单提供「继续下载」「重新下载解压」，重新下载显式清理旧包/分片 |
| 2026-12-18 | 容器状态卡按钮统一由 props 控制：小雅含打开/启动/停止/重启/更新，TV 无打开、其余齐全；两者按钮统一 small/24px；TV 连接器增加镜像更新检测与更新操作 |
| 2026-12-18 | 小雅服务页 Compose 容器卡片移到第一行；Compose 操作按钮统一为容器卡相同的 small/24px 尺寸 |
| 2026-12-18 | 同步镜像取消「自动（最快）」选项；进入页面先测速并默认选中最快镜像，保存的镜像失效时回退最快 |
| 2026-12-18 | 修复懒加载目录树的父节点勾选状态：子层加载完成后主动回写当前选中 key，父节点显示半选/全选；未展开时保持组件默认状态 |
| 2026-12-18 | 运行概览 TV 连接器按钮去掉 primary/default 类型差异，统一与其他卡片按钮相同的 small 样式 |
| 2026-12-18 | 元数据任务支持排队：有任务运行时其它包仍可创建任务进入 pending 队列，同一包重复任务拒绝；任务完成后自动执行下一个；包列表只禁用有任务的行，并每 5 秒同步任务状态 |
| 2026-12-18 | 修复目录管理打开按钮：不再用 window.parent===window 预判宿主，飞牛应用窗口虽为 top-level 仍可打开文件管理器/文件详情；文件夹 openFileManager、文件 showFileDetails 均实测可用 |
| 2026-12-18 | 目录管理空目录改用 Element Plus 默认 ElEmpty（暂无数据），移除表格 empty-text 文案 |
| 2026-12-18 | SDK 环境判断统一使用 `sdk.isWeb`/`sdk.isStandaloneWeb`：iframe(isWeb=true,standalone=false)、NAS App(isWeb=false,standalone=false)、独立 Web(true,true)，移除 window.parent 判断 |
| 2026-12-18 | 元数据包行「更多」下拉入口不再禁用；有任务时只禁用下拉内选项，入口仍可打开查看 |
| 2026-12-18 | 修复续传任务卡在「开始执行」：续传不再先读取整个旧分片补哈希，直接进入下载；续传完成标记未整包校验，取消可在下载阶段生效 |
| 2026-12-18 | JS SDK 环境判断优先看 isWeb：isWeb=false 一律按 NAS App 宿主处理，即使 standalone 标志异常；openFileManager/showFileDetails 加 15s 超时，避免按钮无反馈 |
| 2026-12-18 | 元数据同步增加过程日志：扫描每 15 秒输出目录/文件数心跳，扫描回调每 10 个目录更新；下载阶段开始输出并发数，每 30 秒输出已处理/新增/失败统计 |
