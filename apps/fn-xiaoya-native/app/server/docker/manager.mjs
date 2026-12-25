/**
 * Docker 操作白名单。
 *
 * 应用为了管理小雅容器必须加入 `docker` 组，而 docker 组等价于 root：
 * 任何能构造 `docker run --privileged -v /:/host` 的人都能拿到宿主 root。
 * 因此这一层的唯一职责是**不让请求内容进入命令行**：
 * 命令与参数全部来自本模块的常量与已校验配置，路由只能选择动作名。
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { alistContainer, composeDir, composeProject, configDir, embyConfigDir, ensureDirs, mediaRoot, stateDir } from '../paths.mjs'
import { hostProbeUrl, probeTvToken } from '../auth/health-check.mjs'
import { readConfig, readSecret } from '../config/store.mjs'
import { appendAppLog, sortLogLines } from '../logs/app-log.mjs'
import { ensureDockerAddress } from '../config/sign.mjs'
import { checkPorts, localAddress } from '../system/net.mjs'
import { AppError, badRequest, conflict, serverError } from '../http/respond.mjs'
import { readOpenTokenMode, TV_TOKEN_ENDPOINT } from '../auth/tv-token.mjs'

/** 记录用户期望运行的 compose 服务，用于应用升级后恢复容器状态。 */
const DESIRED_CONTAINERS_FILE = 'container-desired.txt'

function readDesiredContainers() {
  try {
    return readFileSync(join(stateDir, DESIRED_CONTAINERS_FILE), 'utf8')
      .split('\n').map(item => item.trim()).filter(Boolean)
  }
  catch {
    return []
  }
}

function writeDesiredContainers(services) {
  try {
    ensureDirs()
    const unique = [...new Set(services.filter(Boolean))]
    if (unique.length === 0) rmSync(join(stateDir, DESIRED_CONTAINERS_FILE), { force: true })
    else writeFileSync(join(stateDir, DESIRED_CONTAINERS_FILE), `${unique.join('\n')}\n`, { mode: 0o644 })
  }
  catch {
    // 状态记录失败不应阻断容器操作
  }
}

function setDesiredContainer(service, enabled) {
  const current = readDesiredContainers()
  writeDesiredContainers(enabled ? [...current, service] : current.filter(item => item !== service))
}

/** TV Token 连接器：镜像、容器名与容器内访问地址。 */
const TV_TOKEN_IMAGE = 'ddsderek/xiaoya-glue:aliyuntvtoken_connector'
/** 115 清理服务：独立伴随容器，按需启动。 */
const CLEANER_IMAGE = 'ddsderek/xiaoya-115cleaner:latest'
export const CLEANER_CONTAINER = 'xiaoya-115cleaner'
const CLEANER_SERVICE = 'xiaoya-115cleaner'
export const TV_TOKEN_CONTAINER = 'fn-xiaoya-aliyuntvtoken'

/** compose 里的服务名：compose 子命令按服务名寻址，不是容器名。 */
const TV_TOKEN_SERVICE = 'aliyuntvtoken'

/**
 * 连接器地址的兜底值（探测不到本机 IP 时使用）。
 *
 * 正常路径由 tvTokenUrlFor 按网络方式生成：
 * - bridge：`http://<本机局域网 IP>:34278/oauth/alipan/token`
 *   （与脚本 set_local_ip 分支一致，容器经宿主机已发布端口访问）
 * - hostmode：`http://127.0.0.1:34278/oauth/alipan/token`
 *   （小雅本身在宿主网络，直接走回环）
 *
 * 服务名只在探测不到任何网卡地址时启用，保证同 compose 网络内仍可用。
 */
export const TV_TOKEN_URL = 'http://aliyuntvtoken:34278/oauth/alipan/token'

/** 连接器接口路径（脚本里固定为这个端点）。 */
const TV_TOKEN_PATH = '/oauth/alipan/token'

/** 允许的容器动作：路由只能从这里选，不接受任意命令。 */
export const ALIST_ACTIONS = new Set(['start', 'stop', 'restart', 'update'])

/** 镜像来源约束：只允许官方小雅镜像，避免被改成任意镜像。 */
const allowedImagePattern = /^xiaoyaliu\/alist:(?:latest|hostmode)$/

/**
 * 运行 docker，返回 { code, stdout, stderr }。
 *
 * 用 `spawn` 传参数数组而不是 `bash -c` 拼字符串：
 * 路径里出现空格、`$`、反引号时不会二次解析，也不会被注入额外命令。
 */
/**
 * 直接执行 docker 命令并返回原始结果（供诊断接口使用）。
 *
 * @param {string[]} args docker 参数
 * @returns {Promise<{code: number, stdout: string, stderr: string}>} 原始执行结果
 */
export async function runDockerRaw(args) {
  return runDocker(args, { timeoutMs: 30_000 })
}


function runDocker(args, { timeoutMs = 120_000, onOutput = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let aborted = false
    let timer = null
    const onAbort = () => {
      if (aborted) return
      aborted = true
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 2000).unref?.()
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    if (signal !== null) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      fail(serverError('Docker 命令超时', '请检查 Docker 服务是否响应，稍后重试'))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += chunk
      onOutput?.(chunk.toString(), 'stdout')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      onOutput?.(chunk.toString(), 'stderr')
    })
    child.on('error', (error) => {
      fail(normalizeDockerSpawnError(error))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(signal?.reason instanceof Error ? signal.reason : new Error('任务已取消'))
        return
      }
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

/** 把 spawn 失败翻译成可执行建议。 */
function normalizeDockerSpawnError(error) {
  if (error.code === 'ENOENT') {
    return serverError('找不到 docker 命令', '请确认飞牛已安装 Docker 服务')
  }
  if (error.code === 'EACCES') {
    return serverError('没有访问 Docker 的权限', '请确认应用用户已加入 docker 组，或在应用设置中重新保存权限后重启应用')
  }
  return serverError(`无法执行 docker：${error.message}`, '请查看应用日志')
}

/**
 * 生成 compose 文件内容。
 *
 * 只声明小雅本体一个服务；其它能力（授权、元数据、定时）由后端原生实现，
 * 不再拉起脚本时代的那一堆伴随容器。
 *
 * 网络模式默认 bridge：host 模式会绕开端口映射并占用宿主端口，
 * 对需要与后端同机的场景没有收益，还会让端口冲突难以归因。
 */
function composeYaml({ image, ports }) {
  const portLines = ports.map(p => `      - "${p}"`).join('\n')
  /*
   * 连接器端口与小雅网络方式对齐（对应脚本 get_default_network）：
   * - bridge：`-p 34278:34278`，容器经宿主机 docker0/LAN 地址访问；
   * - hostmode：连接器同样要能被宿主回环访问，只绑 127.0.0.1 即可，
   *   避免把令牌接口暴露到局域网。
   */
  const hostMode = image === 'xiaoyaliu/alist:hostmode'
  const tvPortLine = hostMode
    ? '      - "127.0.0.1:34278:34278"'
    : '      - "34278:34278"'
  /*
   * 两个服务：
   * - alist：小雅本体；
   * - aliyuntvtoken：阿里云盘 TV Token 授权连接器（上游脚本 5-5）。
   *
   * 连接器是为了在公共换取服务（auth.xiaoya.pro）不可用时，让容器从本地
   * 换 Open Token。上游是单独 docker run，这里放进同一个 compose：同一
   * 网络内小雅用服务名访问它，且随应用一起启停，不会出现「小雅活着、
   * 连接器忘了起」的半残状态。
   *
   * 端口与脚本一致：bridge 发布为 34278:34278（小雅经宿主机地址访问），
   * hostmode 只绑回环（小雅本就在宿主网络）。
   */
  return `# 由 fn-xiaoya-native 自动生成，请勿手工编辑（应用每次启动会覆盖）。
# 生成来源：apps/fn-xiaoya-native/app/server/docker/manager.mjs
services:
  alist:
    image: ${image}
    container_name: ${alistContainer}
    ports:
${portLines}
    volumes:
      - "${configDir}:/data"
      - "${configDir}/data:/www/data"
      - "${configDir}/watch:/index/watch"
      # 宿主机的时区数据。Go 在 TZ 非空时只读 $TZDIR/zoneinfo，
      # 镜像内没带 tzdata，所以必须把宿主机的 zoneinfo 挂进去。
      - "/etc/localtime:/etc/localtime:ro"
      - "/usr/share/zoneinfo:/usr/share/zoneinfo:ro"
    environment:
      TZ: Asia/Shanghai

  # TV Token 连接器：Xiaoya 刷新 Open Token 时会 POST 到它，必须与主服务
  # 同项目启停，避免「小雅活着、连接器没起」导致 token 很快失效。
  aliyuntvtoken:
    image: ${TV_TOKEN_IMAGE}
    container_name: ${TV_TOKEN_CONTAINER}
    ports:
${tvPortLine}
    environment:
      TZ: Asia/Shanghai

  # 115 清理服务：由「小雅服务」页的独立卡片按需启动，不阻塞小雅本体。
  xiaoya-115cleaner:
    image: ${CLEANER_IMAGE}
    container_name: ${CLEANER_CONTAINER}
    volumes:
      - "${configDir}:/data"
    environment:
      - TZ=Asia/Shanghai
      - LANG=zh_CN.UTF-8
    depends_on:
      - alist
    networks:
      - default
`
}

/**
 * TV 连接器运行状态。
 *
 * @returns {Promise<{exists: boolean, running: boolean, statusText: string, image: string}>} 状态
 */
export async function tvConnectorStatus() {
  const result = await runDocker([
    'ps', '-a',
    '--filter', `name=^/${TV_TOKEN_CONTAINER}$`,
    '--format', '{{.Status}}\t{{.Ports}}',
  ])
  const raw = result.code === 0 ? result.stdout.trim() : ''
  const [statusText = '', portText = ''] = raw.split('\t')
  return {
    exists: raw !== '',
    running: /^Up /i.test(statusText),
    statusText,
    ports: portText === '' ? [] : portText.split(',').map(item => item.trim()).filter(Boolean),
    image: TV_TOKEN_IMAGE,
    /** TV Token 模式下连接器是刷新链路的必需组件，不应单独停止 */
    required: isTvConnectorRequired(),
  }
}

/**
 * 启动/停止/重启 TV 连接器。
 *
 * @param {'start'|'stop'|'restart'} action 操作
 * @returns {Promise<{action: string, message: string}>} 结果
 */
export async function tvConnectorAction(action) {
  if (!['start', 'stop', 'restart', 'update'].includes(action)) {
    throw badRequest(`不支持的操作：${action}`, '仅支持启动、停止、重启、更新')
  }
  if (action === 'stop' && isTvConnectorRequired()) {
    throw conflict(
      'TV Token 依赖连接器刷新，不能单独停止',
      '如需关闭连接器，请先切换到普通 Open Token 或删除 TV Token 配置',
    )
  }
  if (action === 'start') {
    await migrateLegacyTvProject()
    const result = await runCompose('up', ['-d', TV_TOKEN_SERVICE], { timeoutMs: 600_000 })
    if (result.code !== 0) {
      throw serverError(
        `TV 连接器启动失败：${firstLine(result.stderr) || '未知原因'}`,
        '请检查 Docker 与镜像拉取情况后重试',
      )
    }
    setDesiredContainer(TV_TOKEN_SERVICE, true)
    return { action, message: 'TV 连接器已启动' }
  }
  if (action === 'stop') {
    await runCompose('rm', ['-s', '-f', TV_TOKEN_SERVICE], { timeoutMs: 120_000 })
    setDesiredContainer(TV_TOKEN_SERVICE, false)
    return { action, message: 'TV 连接器已停止' }
  }
  if (action === 'update') {
    await migrateLegacyTvProject()
    await runCompose('pull', [TV_TOKEN_SERVICE], { timeoutMs: 600_000 })
    await runCompose('up', ['-d', '--force-recreate', TV_TOKEN_SERVICE], { timeoutMs: 600_000 })
    setDesiredContainer(TV_TOKEN_SERVICE, true)
    return { action, message: 'TV 连接器已更新' }
  }
  await runCompose('restart', [TV_TOKEN_SERVICE], { timeoutMs: 180_000 })
  setDesiredContainer(TV_TOKEN_SERVICE, true)
  return { action, message: 'TV 连接器已重启' }
}

/**
 * 115 清理服务状态。
 *
 * 独立伴随容器，用户可在「小雅服务」页单独启动/停止；
 * 不参与小雅本体启动成功与否。
 */
export async function cleanerStatus() {
  const result = await runDocker([
    'ps', '-a',
    '--filter', `name=^/${CLEANER_CONTAINER}$`,
    '--format', '{{.Status}}\t{{.Ports}}',
  ])
  const raw = result.code === 0 ? result.stdout.trim() : ''
  const [statusText = '', portText = ''] = raw.split('\t')
  return {
    exists: raw !== '',
    running: /^Up /i.test(statusText),
    statusText,
    image: CLEANER_IMAGE,
    ports: portText === '' ? [] : portText.split(',').map(item => item.trim()).filter(Boolean),
  }
}

/** 启动/停止/重启/更新 115 清理服务。 */
export async function cleanerAction(action) {
  if (!['start', 'stop', 'restart', 'update'].includes(action)) {
    throw badRequest(`不支持的操作：${action}`, '仅支持启动、停止、重启、更新')
  }
  if (action === 'start') {
    await runCompose('up', ['-d', CLEANER_SERVICE], { timeoutMs: 600_000 })
    setDesiredContainer(CLEANER_SERVICE, true)
    return { action, message: '115 清理服务已启动' }
  }
  if (action === 'stop') {
    await runCompose('stop', [CLEANER_SERVICE], { timeoutMs: 120_000 })
    setDesiredContainer(CLEANER_SERVICE, false)
    return { action, message: '115 清理服务已停止' }
  }
  if (action === 'update') {
    await runCompose('pull', [CLEANER_SERVICE], { timeoutMs: 600_000 })
    await runCompose('up', ['-d', '--force-recreate', CLEANER_SERVICE], { timeoutMs: 600_000 })
    setDesiredContainer(CLEANER_SERVICE, true)
    return { action, message: '115 清理服务已更新' }
  }
  await runCompose('restart', [CLEANER_SERVICE], { timeoutMs: 120_000 })
  setDesiredContainer(CLEANER_SERVICE, true)
  return { action, message: '115 清理服务已重启' }
}

/**
 * 清理旧版「连接器独立项目」。
 *
 * 升级前连接器在 fn-xiaoya-tv 项目里；直接主 compose up 会因容器名/端口
 * 冲突失败。这里先 down 掉旧项目并删除旧文件，迁移一次即可。
 */
async function migrateLegacyTvProject() {
  const legacyFile = join(composeDir, 'docker-compose.tv.yaml')
  if (!existsSync(legacyFile)) return
  try {
    await runDocker([
      'compose', '-f', legacyFile, '--project-directory', composeDir,
      '-p', 'fn-xiaoya-tv', 'down', '--remove-orphans',
    ], { timeoutMs: 120_000 })
  }
  catch {
    // 旧容器不存在时 down 可能报错，不影响新 compose
  }
  try {
    rmSync(legacyFile, { force: true })
  }
  catch {
    // 删除失败也不阻断启动
  }
}

/**
 * 端口映射。
 *
 * 5678 是小雅面板，任何场景都要有。
 * 2345-2347 只服务 Emby（2345 客户端直连、2347 走服务端流量），
 * 用户不装 Emby 时暴露它们只是白占宿主端口、扩大暴露面，
 * 因此由 embyPorts 开关控制，默认不映射。
 */
const BASE_PORT = '5678:80'
const EMBY_PORTS = ['2345:2345', '2346:2346', '2347:2347']

/** 当前应映射哪个宿主端口，用于启动前的冲突检查。 */
export function alistHostPorts(includeEmby) {
  /*
   * TV 连接器已拆成独立 compose/项目，34278 不再属于小雅启动的端口集合。
   * 把它算进来会导致「连接器已启动 → 小雅启动报端口占用」，两个服务
   * 明明可以同时运行。
   */
  const ports = includeEmby ? [5678, 2345, 2346, 2347] : [5678]
  return ports
}

/** 是否启用内置 TV Token 连接器（默认关闭，见 compose 里的说明）。 */
export function readTvTokenSwitch() {
  try {
    return readConfig().switches?.tvTokenConnector === true
  }
  catch {
    return false
  }
}

/**
 * TV 连接器是否真的必要。
 *
 * 只有「TV 模式 + 换取地址指向本地连接器」时才需要常驻；TV 模式如果写的是
 * 公共 alipan-tv-token.pages.dev，连接器只是临时扫码用，扫完即可停。
 *
 * @returns {boolean} 是否需要常驻连接器
 */
export function isTvConnectorRequired() {
  if (readOpenTokenMode() !== 'tv') return false
  const endpoint = readFileIfExists(join(configDir, 'open_tv_token_url.txt'))
  return /:34278\/oauth\/alipan\/token|aliyuntvtoken/.test(endpoint)
}

/** 读取「是否暴露 Emby 端口」开关。 */
function readEmbyPortsSwitch() {
  try {
    return readConfig().switches?.embyPorts === true
  }
  catch {
    // 读不到就按关闭处理：少开端口比多开安全
    return false
  }
}

/**
 * 写入 compose 文件。
 *
 * 镜像由设置决定，但必须匹配白名单模式；不匹配时回退到默认镜像，
 * 避免把用户输入直接拼进 YAML。
 */
export function writeCompose(image = 'xiaoyaliu/alist:latest') {
  ensureDirs()
  const safeImage = allowedImagePattern.test(image) ? image : 'xiaoyaliu/alist:latest'
  const path = join(composeDir, 'docker-compose.yaml')
  const includeEmby = readEmbyPortsSwitch()
  const ports = includeEmby ? [BASE_PORT, ...EMBY_PORTS] : [BASE_PORT]
  /*
   * 旧版本可能留下其它用户所有、0600 的 docker-compose.yaml，直接
   * writeFileSync 会 EACCES，导致 Emby 端口开关保存后 compose 没有变化。
   * 目录本身由应用用户创建且有写权限；同目录临时文件 + rename 可原子替换
   * 旧文件，不依赖旧文件的属主/权限。
   */
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, composeYaml({ image: safeImage, ports }), { mode: 0o644 })
    renameSync(temporary, path)
  }
  finally {
    rmSync(temporary, { force: true })
  }
  return { path, image: safeImage }
}

/**
 * 容器起来之后再决定换取地址。
 *
 * 连接器容器与小雅同 compose，`up` 之后可能还要几秒才监听端口。
 * 这里轮询一次就绪，然后用真实 Open Token 试换取：
 * - 换得到 → 写内网地址；
 * - 换不到 → 回退公共换取服务，并重启小雅让新地址生效（否则它仍读旧值）。
 *
 * @returns {Promise<{endpoint: string, usedTvToken: boolean, message: string}>} 决策结果
 */
export async function decideTvTokenAfterStart() {
  const tvUrl = tvTokenUrlFor(readAlistImage())
  const current = readFileIfExists(join(configDir, 'open_tv_token_url.txt'))
  const connector = await tvConnectorStatus()

  // 连接器没跑时不必等端口；它由自己的卡片单独启动
  // 连接器端口就绪最多等 15 秒：镜像刚拉完时启动需要一点时间
  if (connector.running) {
    for (let i = 0; i < 15; i++) {
      if (await connectorAlive(tvUrl)) break
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }

  const decision = await ensureTvTokenEndpoint({ probe: probeTvToken })
  /*
   * 地址变了要重启小雅：它只在启动时读取 open_tv_token_url.txt。
   * 只重启不重建，避免把刚起来的连接器也一起动。
   */
  if (decision.endpoint !== current) {
    try {
      await runCompose('restart', ['alist'])
    }
    catch {
      // 重启失败不影响已经写好的配置：下次启动同样生效
    }
  }
  return decision
}

/** 读小文本文件，缺失返回空串。 */
function readFileIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : ''
  }
  catch {
    return ''
  }
}

/**
 * 应用「启用内置 TV Token 连接器」开关。
 *
 * 开启：带 profile 起连接器 → 用真实 Token 试换取 → 成功写内网地址，
 * 失败回退公共并如实说明（连接器不认标准 Open Token 是常见情况）。
 * 关闭：删掉连接器容器、地址切回公共，再重启小雅让配置生效。
 *
 * @param {boolean} enabled 是否启用
 * @returns {Promise<{message: string}>} 面向用户的结果说明
 */
export async function applyTvTokenConnector(enabled) {
  /*
   * TV 扫码模式下，连接器开关不应改写换取地址：TV 地址是用户扫码换来的，
   * 被切回公共桥会让 115 转存立刻失效。
   */
  if (!enabled && isTvConnectorRequired()) {
    return { message: '当前使用 TV Token 换取地址，已保持不动' }
  }
  if (enabled) {
    await tvConnectorAction('start')
    const decision = await decideTvTokenAfterStart()
    return { message: decision.message }
  }

  try {
    await tvConnectorAction('stop')
  }
  catch {
    // 容器本来就不存在时 compose 会报错，不影响后续切回公共地址
  }
  writeFileSync(join(configDir, 'open_tv_token_url.txt'),
    `${readConfig().values?.opentokenUrl || 'http://auth.xiaoya.pro/api/ali_open/refresh'}\n`, { mode: 0o644 })
  try {
    await runCompose('restart', ['alist'], { timeoutMs: 120_000 })
  }
  catch {
    // 重启失败不影响已写好的配置
  }
  return { message: '已停用内置连接器，换取地址切回公共换取服务' }
}

/** 连接器是否已经在监听（任一 HTTP 应答即视为存活）。 */
async function connectorAlive(containerUrl) {
  const url = hostProbeUrl(containerUrl)
  if (url === '') return false
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: '' }),
      signal: AbortSignal.timeout(2000),
    })
    // 400（缺 refresh_token）也是正常应答：说明服务已经起来了
    return response.status > 0
  }
  catch {
    return false
  }
}

/**
 * 决定 `open_tv_token_url.txt` 该写什么，并落盘。
 *
 * 默认用内置连接器（用户要求「内网地址、不手动配置」），但连接器依赖
 * 外网 `api.extscreen.com`，且标准 Open Token 未必被 TV 端接受。真机
 * 实测：连接器失败时小雅会记 `failed to refresh token`，等于把可用的
 * 公开换取链路也搭进去。
 *
 * 所以这里在启动前探一次：
 * - 连接器能换到 token → 写内网地址；
 * - 换不到 → 回退公共换取服务，并把原因记到返回值里，供面板提示。
 *
 * 已存在的自定义地址（不是内网/公共这两个默认值）一律保留。
 *
 * @param {object} [options] 便于测试注入
 * @param {(endpoint: string, token: string) => Promise<{ok: boolean, message: string}>} [options.probe] 探测函数
 * @returns {Promise<{endpoint: string, usedTvToken: boolean, message: string}>} 决策结果
 */
export async function ensureTvTokenEndpoint(options = {}) {
  const image = readAlistImage()
  const tvUrl = tvTokenUrlFor(image)
  const publicUrl = readConfig().values?.opentokenUrl || 'http://auth.xiaoya.pro/api/ali_open/refresh'
  const path = join(configDir, 'open_tv_token_url.txt')
  const current = existsSync(path) ? readFileSync(path, 'utf8').trim() : ''

  /*
   * TV 扫码模式：地址由扫码流程写成 alipan-tv-token.pages.dev，
   * 不能被启动逻辑改回公共桥，否则 115 转存又拿不到写权限。
   */
  if (readOpenTokenMode() === 'tv') {
    const endpoint = current === '' ? TV_TOKEN_ENDPOINT : current
    if (current !== endpoint) writeFileSync(path, `${endpoint}\n`, { mode: 0o644 })
    return { endpoint, usedTvToken: true, message: '使用 TV Token 换取地址' }
  }

  // 用户自己填过别的地址：尊重他的选择
  if (current !== '' && current !== tvUrl && current !== publicUrl && current !== TV_TOKEN_ENDPOINT) {
    return { endpoint: current, usedTvToken: false, message: '沿用已配置的换取地址' }
  }

  // 连接器开关关闭：容器侧绝不指向它，避免刷新被 500 打断
  if (!readTvTokenSwitch()) {
    writeFileSync(path, `${publicUrl}\n`, { mode: 0o644 })
    return { endpoint: publicUrl, usedTvToken: false, message: '使用公共换取服务' }
  }

  const token = readSecret('openToken')
  if (token === '' || typeof options.probe !== 'function') {
    // 没配 Open Token 时无法判定，先写内网地址，下次启动再校验
    writeFileSync(path, `${tvUrl}\n`, { mode: 0o644 })
    return { endpoint: tvUrl, usedTvToken: true, message: '已使用内置 TV 连接器' }
  }

  const result = await options.probe(tvUrl, token)
  if (result.ok) {
    writeFileSync(path, `${tvUrl}\n`, { mode: 0o644 })
    return { endpoint: tvUrl, usedTvToken: true, message: '已使用内置 TV 连接器' }
  }

  writeFileSync(path, `${publicUrl}\n`, { mode: 0o644 })
  return {
    endpoint: publicUrl,
    usedTvToken: false,
    message: `内置连接器不可用（${result.message}），已回退公共换取服务`,
  }
}

/**
 * 按小雅的网络模式选择连接器地址。
 *
 * - bridge（默认）：同 compose 网络，用服务名；
 * - hostmode：容器直接用宿主网络，服务名解析不了，但 127.0.0.1:34278
 *   就是宿主回环上的连接器，可达。
 *
 * @param {string} image 小雅镜像
 * @returns {string} 容器内可访问的换取地址
 */
export function tvTokenUrlFor(image, localIp = localAddress()) {
  /*
   * 与脚本 5-5 的写入方式对齐：
   * - hostmode：小雅本身用宿主网络，连接器绑 127.0.0.1，写回环地址；
   * - bridge：小雅在容器网络里，只能经宿主机访问已发布的 34278，
   *   因此写「本机局域网 IP:34278」（脚本在同场景也是落到 set_local_ip）。
   *
   * 脚本还会先试 docker0（172.17.0.1）；飞牛这套 Docker 没启默认
   * docker0 网桥（应用地址列表里只有 br-* 自定义网桥），该候选不可用，
   * 直接走局域网地址即可。
   */
  if (image === 'xiaoyaliu/alist:hostmode') {
    return `http://127.0.0.1:34278${TV_TOKEN_PATH}`
  }
  if (typeof localIp !== 'string' || localIp === '') {
    // 探测不到地址时退回服务名，至少同一 compose 网络内可用
    return TV_TOKEN_URL
  }
  return `http://${localIp}:34278${TV_TOKEN_PATH}`
}

/**
 * 流式跟随容器日志（供 SSE 使用）。
 *
 * 用 `docker logs -f` 而不是轮询：容器输出是行流，服务端只要保持一条
 * 管道，SSE 就能在日志产生的那一刻推给前端，不必每隔几秒重读整段。
 *
 * @param {'alist'|'tvtoken'} service 服务标识
 * @param {object} handlers 回调
 * @param {(line: string) => void} handlers.onLine 每读到一行调用一次
 * @param {(reason: string) => void} [handlers.onError] 启动失败时调用
 * @param {() => void} [handlers.onEnd] 管道结束（容器停止/删除）时调用
 * @returns {{stop: () => void}} 可用于主动断开
 */
export function streamContainerLogs(service, { onLine, onError, onEnd }) {
  const container = service === 'tvtoken' ? TV_TOKEN_CONTAINER : alistContainer
  /*
   * 只跟随新输出（--tail 0）：历史由调用方发一次快照。
   * 若带 --tail 200，容器重建时管道重启会把这 200 行重新吐一遍，
   * 订阅方追加后就出现重复日志。
   */
  const child = spawn('docker', ['logs', '-f', '--tail', '0', container], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let buffer = ''
  const handle = (chunk) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    // 最后一段可能是半行，留到下一个 chunk
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const text = stripAnsi(line)
      if (text.trim() !== '') onLine(text)
    }
  }

  child.stdout?.on('data', handle)
  child.stderr?.on('data', handle)
  child.on('error', (error) => onError?.(error.message))
  child.on('close', () => onEnd?.())

  return { stop: () => child.kill('SIGTERM') }
}

/** 执行 compose 子命令（固定 `--project-directory` 与项目名）。 */
async function runCompose(subcommand, extraArgs = [], options) {
  writeCompose(readAlistImage())
  const profileArgs = readTvTokenSwitch() ? ['--profile', 'tvtoken'] : []
  const progressArgs = options?.progress === 'plain' ? ['--progress', 'plain'] : []
  const args = ['compose', ...progressArgs, '--project-directory', composeDir, '-p', composeProject, ...profileArgs, subcommand, ...extraArgs]
  const result = await runDocker(args, options)
  if (result.code !== 0) {
    const explained = explainDockerFailure(result.stderr, subcommand)
    throw serverError(explained.message, explained.suggestion)
  }
  return result
}

/**
 * 去掉终端颜色转义序列。
 *
 * 容器日志里常有 `\x1b[36mINFO\x1b[0m` 这类着色标记，在 <pre> 里会原样
 * 显示成 `[36mINFO[0m`，比不加颜色更难读。面板只做纯文本展示，直接剥掉。
 */
export function stripAnsi(text) {
  // 这里必须直接匹配 ESC(0x1B)/BEL(0x07) 等控制字符与 CSI 的取值范围，
  // 用字符类简写反而表达不了，故对以下三条规则豁免对应 lint。
  /* eslint-disable no-control-regex, regexp/no-obscure-range */
  return text
    // 完整 CSI / OSC 序列
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '')
    // 被截断后残留的孤立转义片段，例如上一轮清理留下的 `[0m`
    // （日志按字节数截断时会把 ESC 切掉，只剩后半段）
    .replace(/\[(?:\d{1,3}(?:;\d{1,3})*)?m/g, '')
  /* eslint-enable no-control-regex, regexp/no-obscure-range */
}

/** 只取 stderr 第一行，避免把整段日志塞进响应。 */
function firstLine(text) {
  return text.split('\n').map(l => l.trim()).find(l => l !== '') ?? ''
}

/**
 * 把 Docker 的原始报错翻译成用户能照着做的说明。
 *
 * Docker 的错误信息是给运维看的（包含 socket 路径、dial 细节），
 * 直接抛给面板用户等于没提示。这里按常见原因归类，
 * 认不出来时再退回第一行原文，至少保留可诊断信息。
 */
function explainDockerFailure(raw, action) {
  const text = String(raw ?? '')
  if (/Cannot connect to the Docker daemon|failed to connect to the docker API|dial unix/i.test(text)) {
    return {
      message: 'Docker 服务未运行',
      suggestion: '请在飞牛「应用中心」确认 Docker 已安装并启动，然后重试',
    }
  }
  if (/permission denied|EACCES/i.test(text)) {
    return {
      message: '当前用户无权访问 Docker',
      suggestion: '请确认应用用户已加入 docker 组；可在应用设置中重新保存权限或重启应用',
    }
  }
  if (/no such image|pull access denied|manifest unknown|not found/i.test(text)) {
    return {
      message: '小雅镜像无法获取',
      suggestion: '请检查设备网络或镜像源配置，稍后在「小雅服务」页重新点击启动/更新',
    }
  }
  if (/port is already allocated|address already in use/i.test(text)) {
    return {
      message: '端口被占用',
      suggestion: '小雅需要 5678（启用 Emby 时还需 2345-2347）、TV Token 连接器需要 34278；请先释放占用这些端口的程序再启动',
    }
  }
  if (/no space left on device/i.test(text)) {
    return {
      message: '磁盘空间不足',
      suggestion: '请清理存储空间后重试',
    }
  }
  return {
    message: `Docker ${action} 失败：${firstLine(text) || '未知原因'}`,
    suggestion: '可查看应用日志获取详细信息',
  }
}

/** 读取用户选择的镜像；缺省使用 latest。 */
export function readAlistImage() {
  const path = join(composeDir, 'image.txt')
  if (!existsSync(path)) return 'xiaoyaliu/alist:latest'
  try {
    const value = readFileSync(path, 'utf8').trim()
    return allowedImagePattern.test(value) ? value : 'xiaoyaliu/alist:latest'
  }
  catch {
    return 'xiaoyaliu/alist:latest'
  }
}

/** 保存镜像选择。 */
export function writeAlistImage(image) {
  ensureDirs()
  if (!allowedImagePattern.test(image)) {
    throw badRequest('不支持的镜像', '仅支持 xiaoyaliu/alist:latest 与 xiaoyaliu/alist:hostmode')
  }
  writeFileSync(join(composeDir, 'image.txt'), image, { mode: 0o644 })
  return { image }
}

/**
 * 检查 docker 是否可用。
 *
 * 安装阶段与健康检查都用它，返回结构而不是抛错，便于面板显示具体缺哪一环。
 */
export async function probeDocker() {
  try {
    const version = await runDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 })
    if (version.code !== 0) {
      // 面板直接展示 reason，这里给的是「原因」而不是 socket 技术细节
      const explained = explainDockerFailure(version.stderr, 'version')
      return { available: false, reason: explained.message }
    }
    return { available: true, version: version.stdout.trim() }
  }
  catch (error) {
    return { available: false, reason: error instanceof AppError ? error.message : String(error) }
  }
}

/**
 * 检测所选镜像是否有新版本。
 *
 * 本地镜像的 RepoDigests 与远端 manifest 的 digest 对比；Docker Hub
 * 不可达时返回 checked=false，由前端禁用「更新」并说明原因，绝不把
 * 「没查到」说成「有新版本」。
 *
 * @returns {Promise<{checked: boolean, updateAvailable: boolean, image: string, localDigest: string|null, remoteDigest: string|null, reason: string}>} 检测结果
 */
export async function checkAlistImageUpdate() {
  return checkAlistImageUpdateForImage(readAlistImage())
}

/** 通用镜像检测；保留对外包装用于小雅与 TV。 */
async function checkAlistImageUpdateForImage(image) {
  try {
    return await checkImageUpdateForImage(image)
  }
  catch (error) {
    return {
      checked: false,
      updateAvailable: false,
      image,
      localDigest: null,
      remoteDigest: null,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 镜像更新检测的实际流程；异常由外层统一转成 checked=false。
 *
 * @param {string} image 镜像名
 * @returns {Promise<object>} 检测结果
 */
async function checkImageUpdateForImage(image) {
  const localInspect = await runDocker(['image', 'inspect', image], { timeoutMs: 4_000 })
  if (localInspect.code !== 0) {
    // 本地没有镜像：首次启动会拉取，视为需要更新
    return {
      checked: true,
      updateAvailable: true,
      image,
      localDigest: null,
      remoteDigest: null,
      reason: '本地尚未拉取镜像',
    }
  }

  let localDigest = null
  try {
    const parsed = JSON.parse(localInspect.stdout)
    const digests = Array.isArray(parsed?.[0]?.RepoDigests) ? parsed[0].RepoDigests : []
    localDigest = digests.find(item => typeof item === 'string' && item.includes('@sha256:'))?.split('@')[1] ?? null
  }
  catch {
    localDigest = null
  }

  let manifest
  try {
    manifest = await runDocker(['manifest', 'inspect', '--verbose', image], { timeoutMs: 5_000 })
  }
  catch (error) {
    // 仓库不可达时保留本地 digest，只把原因告诉前端
    return {
      checked: false,
      updateAvailable: false,
      image,
      localDigest,
      remoteDigest: null,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  if (manifest.code !== 0) {
    return {
      checked: false,
      updateAvailable: false,
      image,
      localDigest,
      remoteDigest: null,
      reason: firstLine(manifest.stderr) || '无法连接镜像仓库',
    }
  }

  let remoteDigest = null
  try {
    const parsed = JSON.parse(manifest.stdout)
    remoteDigest = parsed?.Descriptor?.digest ?? parsed?.[0]?.Descriptor?.digest ?? null
  }
  catch {
    remoteDigest = null
  }
  if (remoteDigest === null) {
    return {
      checked: false,
      updateAvailable: false,
      image,
      localDigest,
      remoteDigest: null,
      reason: '镜像仓库没有返回 digest',
    }
  }

  return {
    checked: true,
    updateAvailable: localDigest !== remoteDigest,
    image,
    localDigest,
    remoteDigest,
    reason: '',
  }
}

/**
 * 检测 TV 连接器镜像是否有新版本。
 *
 * @returns {Promise<object>} 检测结果
 */
export async function checkTvConnectorImageUpdate() {
  return checkAlistImageUpdateForImage(TV_TOKEN_IMAGE)
}

/**
 * 查询小雅容器状态。
 *
 * 用 `docker ps -a --filter name=` 而不是 `docker inspect`：
 * 容器不存在时前者返回空列表，后者返回非零退出码，
 * 空列表更容易和「Docker 不可用」区分开。
 */
export async function alistStatus() {
  const result = await runDocker([
    'ps',
    '-a',
    '--filter',
    `name=^/${alistContainer}$`,
    '--format',
    '{{.State}}\t{{.Status}}\t{{.Image}}\t{{.Ports}}',
  ])

  if (result.code !== 0) {
    const explained = explainDockerFailure(result.stderr, 'ps')

    // Docker 本身不可用时（未安装/未启动/无权限），「容器不存在」是这个状态下的
    // 事实描述，不该当成 500：否则概览页会弹「服务器错误」，而实际只是没装 Docker。
    // 真正的故障信息仍通过 exists/running 之外的 dockerUnavailable 字段带出，
    // 由前端提示「请先启动 Docker」。
    if (/docker.*(?:未运行|不可用|not found|denied|permission)|Cannot connect to the Docker daemon/i.test(`${explained.message} ${result.stderr}`)
      || result.stderr.includes('docker: not found')
      || result.stderr.includes('/var/run/docker.sock')) {
      return {
        exists: false,
        running: false,
        state: 'absent',
        statusText: '未创建',
        image: readAlistImage(),
        ports: [],
        dockerUnavailable: true,
        reason: explained.message,
        suggestion: explained.suggestion,
      }
    }

    throw serverError(explained.message, explained.suggestion)
  }

  const line = result.stdout.trim()
  if (line === '') {
    return { exists: false, running: false, state: 'absent', statusText: '未创建', image: readAlistImage(), ports: [] }
  }

  const [state, statusText, image, ports] = line.split('\t')
  return {
    exists: true,
    running: state === 'running',
    state: state ?? 'unknown',
    statusText: statusText ?? '',
    image: image ?? '',
    ports: (ports ?? '')
      .split(',')
      .map(p => p.trim())
      .filter(p => p !== ''),
    imageChoice: readAlistImage(),
  }
}

/** 执行白名单内的容器动作。 */
export async function alistAction(action) {
  if (!ALIST_ACTIONS.has(action)) {
    throw badRequest(`不支持的操作：${action}`, '仅支持启动、停止、重启、更新')
  }
  switch (action) {
    case 'start': {
      await migrateLegacyTvProject()
      const current = await alistStatus()
      // 容器已经在跑时端口本来就属于它，跳过冲突检查
      if (!current.running) {
        const check = await checkPorts(alistHostPorts(readEmbyPortsSwitch()))
        if (!check.ok) {
          throw conflict(
            `端口被占用：${check.occupied.join('、')}`,
            '请先停止占用这些端口的程序（常见是另一个小雅或 Emby），再重试启动',
          )
        }
      }
      const address = ensureDockerAddress(localAddress())
      /*
       * 首次启动要拉连接器镜像（约 81MB），2 分钟的默认超时会在拉取
       * 途中被判失败，用户看到 500 却只差最后一步。给 compose 单独的
       * 长超时，并在失败提示里说明可重试。
       */
      await runCompose('up', ['-d', 'alist'], { timeoutMs: 600_000 })
      setDesiredContainer('alist', true)
      /*
       * 先起容器、再决定换取地址：连接器可能还没就绪，需要等它起来后
       * 用真实 Token 试一次。默认写内网地址；连接器不可用时回退公共
       * 服务，避免容器刷新失败（真机实测会记 failed to refresh token）。
       */
      const endpoint = await decideTvTokenAfterStart()
      return {
        action,
        message: address.written
          ? `小雅已启动，对外地址已写入 ${address.address}；${endpoint.message}`
          : `小雅已启动；${endpoint.message}`,
      }
    }
    case 'stop':
      await runCompose('stop', ['alist'])
      setDesiredContainer('alist', false)
      return { action, message: '小雅已停止' }
    case 'restart': {
      await migrateLegacyTvProject()
      await ensureTvTokenEndpoint({ probe: probeTvToken })
      const current = await alistStatus()
      /*
       * 用 up -d --force-recreate 而不是 compose restart：
       * restart 只重启现有容器，不会应用新镜像/新端口/新环境变量，
       * 用户改完镜像或 Emby 端口后点重启仍然不生效（真机复现）。
       */
      await runCompose('up', ['-d', '--force-recreate', 'alist'], { timeoutMs: 600_000 })
      setDesiredContainer('alist', true)
      return { action, message: current.exists ? '小雅已重启' : '小雅已创建并启动' }
    }
    case 'update': {
      await migrateLegacyTvProject()
      ensureDockerAddress(localAddress())
      // 只更新小雅本体；TV 连接器是独立镜像，不能在更新小雅时被重建
      await runCompose('pull', ['alist'], { timeoutMs: 600_000 })
      await runCompose('up', ['-d', '--force-recreate', 'alist'], { timeoutMs: 600_000 })
      setDesiredContainer('alist', true)
      const endpoint = await decideTvTokenAfterStart()
      return { action, message: `镜像已更新并重建容器；${endpoint.message}` }
    }
    default:
      throw badRequest('不支持的操作', '仅支持启动、停止、重启、更新')
  }
}

/** 读取容器日志尾部。 */
export async function alistLogs(tail = 200, service = 'alist') {
  const count = Number.isInteger(tail) ? Math.min(Math.max(tail, 1), 2000) : 200
  /*
   * 连接器也允许看日志：它依赖外网服务，出问题只表现为「换取失败」，
   * 没有它的 stderr 根本分不清是网络、上游变更还是 Token 类型不匹配。
   * 容器名来自常量白名单，不接受调用方传入。
   */
  const container = service === 'tvtoken' ? TV_TOKEN_CONTAINER : alistContainer
  const result = await runDocker(['logs', '--tail', String(count), container])
  if (result.code !== 0) {
    const explained = explainDockerFailure(result.stderr, 'logs')
    // 日志面板会每几秒自动拉一次：如果这里抛 500，浏览器控制台会被
    // 「Failed to load resource: 500」刷屏，用户以为功能坏了。
    // 日志读不到属于「暂时没有内容」而不是请求失败，返回一段说明更合适。
    return { logs: '', unavailable: explained.message, reason: explained.suggestion }
  }
  /*
   * `docker logs` 给的是流顺序，容器里入口脚本/nginx/小雅本体各写各的
   * 时间前缀，合并后会出现「新的在上面、旧的留在下面」。这里按时间
   * 重排，避免用户看日志时看到时间倒流。
   */
  return { logs: sortLogLines(stripAnsi(`${result.stdout}${result.stderr}`)) }
}

/**
 * 用官方 glue 容器解压（宿主机没有 7z 时的兜底）。
 *
 * 上游脚本的默认路径就是这一条：拉 `xiaoyaliu/glue:latest` 跑 7z，
 * 而不是要求用户在宿主机装 p7zip。容器里自带 7z，且与宿主机架构无关。
 *
 * 安全边界：只接受「压缩包路径 + 解压目标 + 可选成员过滤」三个参数，
 * 命令固定为 `7z x -aoa -y`，不接受任意 docker 参数或 shell 片段。
 * 挂载只映射媒体目录（读写），glue 容器看不到应用配置与宿主机其它路径。
 *
 * @param {object} options 解压参数
 * @param {string} options.archive 宿主机上的压缩包绝对路径
 * @param {string} options.mediaRoot 媒体根目录（容器内挂到 /media）
 * @param {string} options.workdir 相对 /media 的工作目录，如 'xiaoya'
 * @param {string|null} options.member 可选成员过滤，如 '电影/*'
 * @param {AbortSignal|null} [options.signal] 取消信号
 * @param {((chunk: string, stream: string) => void)|null} [options.onOutput] 实时输出回调
 * @returns {Promise<{code: number, stdout: string, stderr: string}>} 容器输出
 */
export async function extractWithGlue({ archive, mediaRoot, workdir, member = null, signal = null, onOutput = null }) {
  const GLUE_IMAGE = 'xiaoyaliu/glue:latest'
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('任务已取消')

  // 压缩包必须位于媒体目录下：容器只挂载了它，路径之外无法访问
  const relArchive = relative(mediaRoot, archive)
  if (relArchive.startsWith('..') || isAbsolute(relArchive)) {
    throw badRequest('压缩包不在媒体目录内，无法用容器解压', '请先把压缩包下载到媒体目录')
  }

  // 工作目录收敛成相对路径，避免 ../ 逃出 /media
  const safeWorkdir = String(workdir ?? '').replace(/\.\./g, '').replace(/^\/+/, '')
  const containerName = `fn-xiaoya-glue-${process.pid}-${randomUUID().slice(0, 8)}`
  const args = [
    'run', '--rm', '--name', containerName,
    /*
     * 解压容器默认是 root，曾导致媒体目录被写成 root 所有。
     * 与后端进程保持同一应用用户，后续清理/替换才能正常读写。
     */
    ...(typeof process.getuid === 'function' && typeof process.getgid === 'function'
      ? ['--user', `${process.getuid()}:${process.getgid()}`]
      : []),
    '--security-opt', 'seccomp=unconfined',
    '-v', `${mediaRoot}:/media`,
    '-e', 'LANG=C.UTF-8',
    '-e', 'TZ=Asia/Shanghai',
    '-w', `/media/${safeWorkdir}`,
    GLUE_IMAGE,
    '7z', 'x', '-aoa', '-y', '-mmt=4', `/media/${relArchive}`,
  ]
  // 成员过滤：与脚本一致，用 `目录/*`
  if (member !== null && member !== '') {
    const safeMember = String(member).replace(/\.\./g, '')
    args.push(`${safeMember}/*`)
  }

  /*
   * 先显式拉一次 glue 镜像。
   *
   * `docker run` 在镜像缺失时会尝试拉取，但失败信息只留一句
   * 「Unable to find image locally」，真正的 pull 错误被吞掉，
   * 用户只看到「容器解压失败」却不知道是网络还是镜像问题。
   * 这里把 pull 单独拿出来，失败时给出完整原因和可执行建议。
   */
  /*
   * 先查本地镜像，缺失才拉。
   *
   * 直接 `docker pull` 即使本地已有镜像也会联网校验，离线或 Docker Hub
   * 不可达时整次解压失败（真机就是这样：镜像明明在本地，pull 却超时）。
   */
  try {
    await ensureGlueImage(GLUE_IMAGE, signal)

    let result = await runDocker(args, { timeoutMs: 30 * 60 * 1000, signal, onOutput })
    /*
     * 某些 Docker 版本在 image inspect 与 run 之间存在竞态（例如首次拉取
     * 刚完成但本地索引尚未刷新）。如果 run 明确报找不到镜像，再拉一次并重试，
     * 避免首次解压因镜像缓存状态直接失败。
     */
    if (result.code !== 0 && /(?:Unable to find image|No such image|pull access denied|manifest unknown)/i.test(`${result.stderr}\n${result.stdout}`)) {
      await ensureGlueImage(GLUE_IMAGE, signal, true)
      result = await runDocker(args, { timeoutMs: 30 * 60 * 1000, signal, onOutput })
    }
    return result
  }
  finally {
    // runDocker 被取消时只杀 CLI，daemon 里的 --rm 容器可能仍在运行；
    // 用固定 name 强制清理，确保取消解压不会留下后台 7z 进程。
    if (signal?.aborted) {
      try {
        await runDocker(['rm', '-f', containerName], { timeoutMs: 10_000 })
      }
      catch {
        // 容器未创建或已自动删除时忽略
      }
    }
  }
}

/** 确保 glue 镜像可用；forcePull 用于首次 run 报找不到镜像后的重试。 */
async function ensureGlueImage(image, signal = null, forcePull = false) {
  if (!forcePull) {
    const local = await runDocker(['image', 'inspect', image], { timeoutMs: 10_000, signal })
    if (local.code === 0) return
  }
  const pull = await runDocker(['pull', image], { timeoutMs: 10 * 60 * 1000, signal })
  if (pull.code !== 0) {
    const reason = firstLine(pull.stderr) || '拉取失败（原因未知）'
    throw serverError(
      `解压镜像拉取失败：${reason}`,
      `请确认 NAS 能访问 Docker Hub 后重试；如已配置镜像加速请检查加速地址。镜像：${image}`,
    )
  }
}


/** compose 配置语法校验，安装阶段用来提前发现模板问题。 */
export async function validateCompose() {
  writeCompose(readAlistImage())
  const result = await runDocker(['compose', '--project-directory', composeDir, '-p', composeProject, 'config'])
  return { valid: result.code === 0, output: firstLine(result.stderr) || result.stdout.slice(0, 400) }
}

/**
 * 停止并删除本应用的容器与网络。
 *
 * 卸载时使用。只按固定项目名清理，不触碰名称相似但属于其它应用的资源。
 */
export async function teardown() {
  const attempts = []
  for (const args of [
    ['compose', '--project-directory', composeDir, '-p', composeProject, 'down', '--remove-orphans'],
  ]) {
    try {
      const result = await runDocker(args)
      attempts.push({ args: args.join(' '), code: result.code, stderr: firstLine(result.stderr) })
    }
    catch (error) {
      attempts.push({ args: args.join(' '), code: -1, stderr: error instanceof AppError ? error.message : String(error) })
    }
  }
  return { attempts }
}

/** 供健康检查使用的路径信息。 */
export function dockerPaths() {
  return { composeDir, configDir, mediaRoot, embyConfigDir, project: composeProject, container: alistContainer }
}

/**
 * 查询当前 compose 项目内的全部容器。
 *
 * 与小雅/TV 单个容器的状态不同，这是「整套服务」视图，供统一的
 * Compose 容器卡片展示和整组启停使用。
 *
 * @returns {Promise<{project: string, containers: Array<{name: string, state: string, status: string, running: boolean}>, total: number, running: number}>} compose 状态
 */
export async function composeStatus() {
  const result = await runDocker([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${composeProject}`,
    '--format',
    '{{.Names}}\t{{.State}}\t{{.Status}}',
  ], { timeoutMs: 10_000 })

  if (result.code !== 0) {
    return { project: composeProject, containers: [], total: 0, running: 0 }
  }

  const containers = result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = '', state = '', status = ''] = line.split('\t')
      return { name, state, status, running: /^running$/i.test(state) }
    })

  return {
    project: composeProject,
    containers,
    total: containers.length,
    running: containers.filter(item => item.running).length,
  }
}

/** 最近一次整组 Compose 操作，供前端轮询，避免长请求被网关超时截断。 */
let composeOperation = {
  status: 'idle',
  action: '',
  message: '',
  stage: 'idle',
  progress: 0,
  detail: '',
  logs: [],
  startedAt: null,
  finishedAt: null,
}

/** Compose 操作变更事件，供 SSE 推送。 */
export const composeEvents = new EventEmitter()
composeEvents.setMaxListeners(0)

/** 把 docker compose 的 plain 输出转换成可展示的阶段和日志。 */
function updateComposeProgress(chunk) {
  if (composeOperation.status !== 'running') return
  const text = String(chunk)
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length > 0) {
    composeOperation.logs = [...(composeOperation.logs ?? []), ...lines].slice(-120)
    composeOperation.detail = lines[lines.length - 1].slice(0, 300)
    // Compose 输出统一进入应用日志，卡片本身不再展示原始日志。
    appendAppLog(lines.join(' | '), 'compose')
  }
  if (/Pulling|Downloading|Extracting|Pull complete|Waiting/i.test(text)) {
    composeOperation.stage = 'pulling'
    composeOperation.progress = Math.max(composeOperation.progress ?? 0, 15)
  }
  else if (/Creating|Created/i.test(text)) {
    composeOperation.stage = 'creating'
    composeOperation.progress = Math.max(composeOperation.progress ?? 0, 55)
  }
  else if (/Starting|Started|Running/i.test(text)) {
    composeOperation.stage = 'starting'
    composeOperation.progress = Math.max(composeOperation.progress ?? 0, 85)
  }
  composeEvents.emit('change', composeOperationState())
}

/** 当前 Compose 操作状态。 */
export function composeOperationState() {
  return { ...composeOperation }
}

/** 更新操作状态并通知 SSE 订阅者。 */
function setComposeOperation(value) {
  composeOperation = value
  composeEvents.emit('change', composeOperationState())
}

/**
 * 整组 compose 操作。
 *
 * 请求只负责提交后台操作，立即返回；容器创建/清理可能持续几十秒到
 * 数分钟，不能把长请求挂在网关连接上（否则网关会先报网络异常）。
 *
 * @param {'start'|'stop'|'clear'} action 启动全部、停止全部、清除全部
 * @returns {Promise<{action: string, accepted: boolean, message: string}>} 提交结果
 */
export async function composeAction(action) {
  if (!['start', 'stop', 'clear'].includes(action)) {
    throw badRequest(`不支持的操作：${action}`, '仅支持启动全部、停止全部、清除全部')
  }
  if (composeOperation.status === 'running') {
    throw conflict('已有 Compose 操作正在进行', '请等待当前操作结束')
  }
  const messages = {
    start: '正在启动所有容器',
    stop: '正在停止所有容器',
    clear: '正在清除所有容器',
  }
  appendAppLog(`Compose ${action} 开始`, 'compose')
  setComposeOperation({
    status: 'running',
    action,
    message: messages[action],
    stage: action === 'start' ? 'starting' : action,
    progress: 0,
    detail: '',
    logs: [],
    startedAt: Date.now(),
    finishedAt: null,
  })
  void (async () => {
    try {
      const result = await composeActionInner(action)
      appendAppLog(`Compose ${action} 完成：${result.message}`, 'compose')
      setComposeOperation({
        ...composeOperation,
        status: 'succeeded',
        message: result.message,
        stage: 'done',
        progress: 100,
        finishedAt: Date.now(),
      })
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setComposeOperation({
        ...composeOperation,
        status: 'failed',
        message,
        stage: 'failed',
        finishedAt: Date.now(),
      })
      appendAppLog(`Compose ${action} 失败：${message}`, 'compose')
    }
  })()
  return { action, accepted: true, message: messages[action] }
}

async function composeActionInner(action) {
  if (!['start', 'stop', 'clear'].includes(action)) {
    throw badRequest(`不支持的操作：${action}`, '仅支持启动全部、停止全部、清除全部')
  }
  if (action === 'start') {
    await migrateLegacyTvProject()
    await runCompose('up', ['-d'], {
      timeoutMs: 600_000,
      progress: 'plain',
      onOutput: updateComposeProgress,
    })
    writeDesiredContainers(['alist', TV_TOKEN_SERVICE, CLEANER_SERVICE])
    return { action, message: '所有容器已启动' }
  }
  if (action === 'stop') {
    await runCompose('stop', [], { timeoutMs: 180_000 })
    writeDesiredContainers([])
    return { action, message: '所有容器已停止' }
  }
  // down 不传 -v：只删容器与网络，用户数据卷/目录保留
  await runCompose('down', ['--remove-orphans'], { timeoutMs: 180_000 })
  writeDesiredContainers([])
  return { action, message: '所有容器已清除，数据目录保留' }
}


/**
 * 应用启动时只启动「已经创建」的容器。
 *
 * 不调用 compose up：那会在容器缺失时自动创建新容器。这里先查项目
 * 内已有容器，只对非 running 的已有容器执行 docker start。
 *
 * @returns {Promise<void>}
 */
export async function startExistingContainers() {
  const desired = new Set(readDesiredContainers())
  // 没有 desired 记录时不猜测用户意图，避免把用户手动停止的容器重新拉起。
  if (desired.size === 0) return
  // 重新生成 compose（不含 restart: unless-stopped），但绝不 up 创建容器
  writeCompose(readAlistImage())
  const result = await runDocker([
    'ps', '-a',
    '--filter', `label=com.docker.compose.project=${composeProject}`,
    '--format', '{{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}',
  ], { timeoutMs: 15_000 })
  if (result.code !== 0) return
  const all = []
  const names = []
  for (const line of result.stdout.split('\n')) {
    const [name, service, state] = line.split('\t')
    if (name === undefined) continue
    if (!desired.has(service) && !desired.has(name)) continue
    all.push(name)
    if (state !== 'running') names.push(name)
  }
  if (all.length === 0) return
  // 旧版本 compose 里的 unless-stopped 会随 Docker 服务自动拉起；
  // 改为由 FPK 应用维护生命周期后，先去掉已有容器的重启策略。
  try {
    await runDocker(['update', '--restart=no', ...all], { timeoutMs: 30_000 })
  }
  catch {
    // 策略更新失败不阻断容器启动
  }
  if (names.length > 0) await runDocker(['start', ...names], { timeoutMs: 120_000 })
}

/**
 * 应用停止时停止本项目所有已运行容器。
 *
 * 只 stop 已有容器，不执行 compose down/up，绝不创建或删除容器。
 *
 * @returns {Promise<void>}
 */
export async function stopExistingContainers() {
  const status = await composeStatus()
  const names = status.containers.filter(item => item.running).map(item => item.name)
  if (names.length === 0) return
  await runDocker(['stop', '--time', '3', ...names], { timeoutMs: 120_000 })
}
