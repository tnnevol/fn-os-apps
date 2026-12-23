/**
 * 路由定义。
 *
 * 每个处理器保持「薄」：只做参数校验与权限判断，业务落在对应模块。
 * 写操作统一经过 `requireAdmin`，避免某个新接口忘记加鉴权。
 */
import { readFileSync, statfs, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { mediaSubdir } from '../trim/media-dir.mjs'
import { requireAdmin } from '../http/auth.mjs'
import { badRequest, ok } from '../http/respond.mjs'
import { describeFields, isConfigured, readConfig, writeConfig, writeFolderType, writeSwitches } from '../config/store.mjs'
import {
  ALIST_ACTIONS,
  alistAction,
  cleanerAction,
  cleanerStatus,
  alistLogs,
  isTvConnectorRequired,
  readTvTokenSwitch,
  tvConnectorAction,
  tvConnectorStatus,
  alistStatus,
  checkAlistImageUpdate,
  applyTvTokenConnector,
  probeDocker,
  readAlistImage,
  checkTvConnectorImageUpdate,
  composeAction,
  composeOperationState,
  composeStatus,
  tvTokenUrlFor,
  writeAlistImage,
} from '../docker/manager.mjs'
import { cancelTask, cleanupArchive, clearTaskRecords, createTask, getTask, invalidateExtractedMarkers, listTasks, packageRemoteMeta, packagesStatus } from '../tasks/engine.mjs'
import { create115Qr, createAlipanQr, DEFAULT_QRCODE_APP, poll115Qr, pollAlipanQr, QRCODE_APPS } from '../auth/pan.mjs'
import { createTvTokenQr, pollTvTokenQr, readOpenTokenMode, TV_TOKEN_ENDPOINT, writeOpenTokenMode } from '../auth/tv-token.mjs'
import { qrStatusSse } from '../auth/qr-sse.mjs'
import { createFolder as createAliyunFolder, listFolders, resetTokenCache } from '../auth/aliyun-fs.mjs'
import { checkAllCredentials } from '../auth/health-check.mjs'
import { transferDriveType } from '../auth/aliyun-fs.mjs'
import { appDest, configDir, isDev, mediaRoot, pkgVar, tempDir } from '../paths.mjs'
import { CLEANER_MODES, enableRecycleCleanerIfNeeded, readCleanerConfig, runCleaner, writeCleanerConfig } from '../alist/cleaner.mjs'
import { metadataDownloadUrl, probeConnectivity } from '../alist/connectivity.mjs'
import {
  readDockerAddress,
  readProxy,
  readSign,
  writeDockerAddress,
  writeProxy,
} from '../config/sign.mjs'
import {
  hasScheduleLog,
  readSchedule,
  readScheduleLog,
  schedulerRunning,
  scheduleLogPath,
  writeSchedule,
} from '../schedule/runner.mjs'
import { getSharedFolders, hasTrimApi } from '../trim/api.mjs'
import { readSyncConfig, writeSyncConfig } from '../sync/metadata.mjs'
import { listMirrors, pickFastestMirror, resetMirrorCache } from '../sync/mirror.mjs'
import { fetchTree } from '../sync/tree.mjs'
import { detectCapacity, MAX_CONCURRENCY, MIN_CONCURRENCY } from '../system/capacity.mjs'
import { appendAppLog, readAppLog } from '../logs/app-log.mjs'
import { readLogRetention, writeLogRetention } from '../logs/rotation.mjs'
import { readStrmReplaceConfig, writeStrmReplaceConfig } from '../sync/strm-config.mjs'
import { readStrmProxyConfig, writeStrmProxyConfig } from '../config/strm-proxy.mjs'
import { startStrmProxy, stopStrmProxy, strmProxyInfo } from '../http/strm-proxy.mjs'
import { appLogSse, composeSse, containerLogSse, syncSse, taskDetailSse, tasksSse } from '../logs/stream.mjs'
import { listAddresses } from '../system/net.mjs'
import { cancelSync, startSync, syncSnapshot } from '../sync/task.mjs'
import {
  browseAuthorized,
  createFolder,
  deleteEntry,
  listDirectory,
  readMediaConfig,
  renameEntry,
  resolveMediaDir,
  setMediaDir,
} from '../trim/media-dir.mjs'

const statfsAsync = promisify(statfs)

/** TV 扫码会话是否由本次请求临时启动了连接器（key: sessionId）。 */
const tvConnectorSessions = new Map()

/** 应用版本，取自环境变量或回退值。 */
/**
 * 应用版本。
 *
 * 从安装目录的 manifest 读取，避免发版时忘记改代码里的常量
 * （之前写死 '1.0.0'，装到 1.2.5 后接口仍报 1.0.0）。
 */
function readVersion() {
  // 安装到设备后 manifest 不会随 app.tgz 分发（fnpack 只在打包时校验它），
  // 所以优先读随包分发的 version.txt；再退回源码目录的 manifest（开发环境）。
  const candidates = [
    join(appDest, 'server', 'version.txt'),
    resolve(import.meta.dirname, '../../version.txt'),
    resolve(import.meta.dirname, '../../../manifest'),
  ]
  for (const path of candidates) {
    try {
      const text = readFileSync(path, 'utf8').trim()
      if (text !== '') {
        // version.txt 只存版本号；manifest 需要解析 version 字段
        const match = /^version\s*=\s*(.+)$/m.exec(text)
        return match?.[1]?.trim() ?? text
      }
    }
    catch {
      // 该候选路径不存在，继续下一个
    }
  }
  return process.env.XIAOYA_VERSION ?? 'unknown'
}


const VERSION = readVersion()

/** 注册全部接口。 */
export function registerRoutes(router) {
  /* ── 系统 ─────────────────────────────────────────── */

  router.get('/api/system/health', async ({ user }) => {
    const docker = await probeDocker()
    return ok({
      version: VERSION,
      mode: isDev ? 'development' : 'production',
      user,
      // 面板首页据此提示「Docker 不可用」，而不是等到点启动才报错
      docker,
      configured: isConfigured(),
    })
  })

  /** 运行信息：版本、模式、当前用户与关键目录（运行概览专用）。 */
  router.get('/api/system/info', async ({ user }) => ok({
    version: VERSION,
    mode: isDev ? 'development' : 'production',
    user,
    paths: { configDir, mediaRoot },
  }))

  /** Docker 状态单独提供，避免运行信息接口顺带依赖 Docker。 */
  router.get('/api/system/docker', async () => ok(await probeDocker()))

  /** 账号授权汇总：只返回已配置项数量，不下发具体值。 */
  router.get('/api/auth/summary', async () => {
    const secrets = readConfig().secrets ?? {}
    const total = Object.keys(secrets).length
    const configured = Object.values(secrets).filter(item => item?.configured === true).length
    return ok({ configured, total })
  })

  router.get('/api/system/context', async ({ user }) => {
    return ok({ user, mode: isDev ? 'development' : 'production', version: VERSION })
  })

  router.get('/api/system/fields', async () => ok(describeFields()))

  /** 目录容量：下载前判断空间是否够用。 */
  router.get('/api/system/capacity', async () => {
    const target = mediaRoot
    try {
      const stats = await statfsAsync(target)
      const total = stats.blocks * stats.bsize
      const free = stats.bavail * stats.bsize
      return ok({
        path: target,
        total,
        free,
        used: total - free,
        // 元数据全量包体积较大，保留阈值提示
        recommendedFreeBytes: 100 * 1024 ** 3,
      })
    }
    catch (error) {
      return ok({ path: target, unavailable: true, reason: error.message })
    }
  })

  router.get('/api/system/paths', async () => {
    return ok({ configDir, mediaRoot, pkgVar })
  })

  /** 对外地址候选，供设置页下拉选择。 */
  router.get('/api/system/addresses', async () => {
    return ok({ addresses: listAddresses(), dockerAddress: readDockerAddress() })
  })

  /** 小雅可达性探测：面板据此提示「服务未就绪」而不是等下载失败。 */
  router.get('/api/system/connectivity', async () => ok(await probeConnectivity()))

  /**
   * 诊断接口：各关键目录的存在性、归属与可写性。
   *
   * 排查「没有访问权限」用：容器启动需要写 composeDir，
   * 若该目录在旧版以 root 运行时被创建，归属会变成 root，
   * 之后以包用户身份就写不进去了。
   */
  /**
   * 应用日志（server.log）。
   *
   * 生命周期脚本把启动/停止/失败原因直接追加到这个文件，面板的
   * 「可查看应用日志获取详细信息」指的就是它。只允许管理员读取：
   * 日志里会出现宿主机路径与容器输出，属于运维信息而非普通数据。
   */
  router.get('/api/system/app-log', async ({ user, query }) => {
    requireAdmin(user)
    const tail = Number.parseInt(String(query.tail ?? '500'), 10)
    return ok(readAppLog(Number.isNaN(tail) ? 500 : tail))
  })

  /** 前端 JS SDK 诊断日志：只记录环境/方法/错误，不记录凭据。 */
  router.post('/api/system/client-log', async ({ body }) => {
    const message = typeof body?.message === 'string' ? body.message.trim().slice(0, 2000) : ''
    if (message === '') return ok({ logged: false })
    appendAppLog(message, 'sdk')
    return ok({ logged: true })
  })

  /** 应用日志保留策略。 */
  router.get('/api/system/log-retention', async () => ok({ days: readLogRetention() }))

  router.put('/api/system/log-retention', async ({ user, body }) => {
    requireAdmin(user)
    return ok(writeLogRetention(body?.days))
  })

  router.get('/api/system/diag', async () => {
    const { existsSync, statSync, accessSync, constants, readdirSync } = await import('node:fs')
    const { join: pjoin } = await import('node:path')
    const targets = {
      pkgVar,
      composeDir: pjoin(pkgVar, 'compose'),
      configDir,
      mediaRoot,
      stateDir: pjoin(pkgVar, 'state'),
    }
    const result = {}
    for (const [name, dir] of Object.entries(targets)) {
      const item = { path: dir, exists: existsSync(dir) }
      if (item.exists) {
        try {
          const st = statSync(dir)
          item.uid = st.uid
          item.gid = st.gid
          item.mode = `0${(st.mode & 0o777).toString(8)}`
          item.isDir = st.isDirectory()
        }
        catch (error) {
          item.statError = error.message
        }
        try {
          accessSync(dir, constants.W_OK)
          item.writable = true
        }
        catch {
          item.writable = false
        }
        // composeDir 是否已有 compose 文件，能说明是「没建过」还是「建过但不可写」
        if (name === 'composeDir') {
          try {
            item.files = readdirSync(dir)
          }
          catch (error) {
            item.readError = error.message
          }
        }
      }
      result[name] = item
    }

    // 真正跑一次 compose 的静态检查：能定位到底是文件问题还是 docker 权限
    let composeProbe = null
    try {
      const { runDockerRaw } = await import('../docker/manager.mjs')
      if (typeof runDockerRaw === 'function') {
        composeProbe = await runDockerRaw(['compose', '--project-directory', pjoin(pkgVar, 'compose'), '-p', 'fn-xiaoya-native', 'config', '--quiet'])
      }
      else {
        composeProbe = { skipped: 'runDockerRaw 未导出' }
      }
    }
    catch (error) {
      composeProbe = { error: error.message, suggestion: error.suggestion }
    }

    // 时区相关文件是否存在：容器日志时间不对时最先要看这三个
    const { existsSync: exists } = await import('node:fs')
    const timezone = {
      hostLocaltime: exists('/etc/localtime'),
      hostZoneinfo: exists('/usr/share/zoneinfo/Asia/Shanghai'),
      composeFile: exists(pjoin(pkgVar, 'compose', 'docker-compose.yaml')),
    }

    // 把生成的 compose 原文一并返回：环境变量、端口这类问题只能看实际内容定位
    let composeText = null
    try {
      const { readFileSync: readC } = await import('node:fs')
      composeText = readC(pjoin(pkgVar, 'compose', 'docker-compose.yaml'), 'utf8')
    }
    catch {
      composeText = null
    }

    return ok({
      process: { uid: process.getuid?.(), gid: process.getgid?.() },
      dirs: result,
      composeProbe,
      timezone,
      composeText,
    })
  })

  /* ── 定时任务 ─────────────────────────────────────── */

  router.get('/api/schedule', async () => {
    return ok({ schedule: readSchedule(), running: schedulerRunning() })
  })

  router.put('/api/schedule', async ({ user, body }) => {
    requireAdmin(user)
    return ok({ schedule: writeSchedule(body ?? {}), running: schedulerRunning() })
  })

  /** 调度日志：只读末尾若干行，避免大日志拖垮页面。 */
  router.get('/api/schedule/log', async ({ query }) => {
    const tail = Number.parseInt(String(query.tail ?? '200'), 10)
    const limit = Number.isFinite(tail) ? Math.min(Math.max(tail, 1), 2000) : 200
    return ok({
      available: hasScheduleLog(),
      path: scheduleLogPath(),
      lines: readScheduleLog(limit),
    })
  })

  /* ── 配置 ─────────────────────────────────────────── */

  /**
   * 需要重启才生效的配置项。
   *
   * 判定放在后端：前端只管保存，忘了传「请重启」也不会漏。
   * 只有容器存在时才尝试，未创建时直接说明「启动后生效」。
   *
   * @param {object|undefined} values 本次写入的字段
   * @param {object|undefined} switches 本次写入的开关
   * @returns {Promise<{needed: boolean, restarted: boolean, message: string}>} 重启结果
   */
  async function restartIfNeeded(values, switches) {
    const RESTART_KEYS = ['guestPassword', 'recyclePassword']
    const RESTART_SWITCHES = ['forceLogin', 'noSign', 'ali2115', 'embyPorts']
    const needsValue = values !== undefined && RESTART_KEYS.some(key => values[key] !== undefined)
    const needsSwitch = switches !== undefined && RESTART_SWITCHES.some(key => switches[key] !== undefined)
    if (!needsValue && !needsSwitch) return { needed: false, restarted: false, message: '' }

    const status = await alistStatus()
    if (!status.exists) {
      return { needed: true, restarted: false, message: '已保存；小雅服务启动后生效' }
    }
    try {
      await alistAction('restart')
      return { needed: true, restarted: true, message: '已保存并重启小雅服务' }
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { needed: true, restarted: false, message: `已保存，但重启失败：${reason}` }
    }
  }

  router.get('/api/config', async () => ok(readConfig()))

  router.put('/api/config', async ({ user, body }) => {
    // Refresh Token 变了就清掉 access_token 缓存，否则会继续用旧账号的会话
    if (body?.values?.refreshToken !== undefined) resetTokenCache()
    requireAdmin(user)
    const { values, switches } = body ?? {}
    const result = []
    if (values !== undefined) {
      if (typeof values !== 'object' || values === null) throw badRequest('values 必须是对象', '请刷新页面后重试')
      result.push(writeConfig(values))
      /*
       * 转存目录与 folder_type.txt 必须成对更新。
       *
       * 面板列目录走的是资源库，但用户也可能手工填一个备份盘里的 id；
       * 小雅只按 folder_type.txt 决定去哪个盘找，写错会报
       * `NotFound.ParentFileId` 并让 /d/ 下载跳到异常提示图。
       */
      if (typeof values.transferFolderId === 'string' && values.transferFolderId.trim() !== '') {
        /*
         * 取盘类型需要访问阿里云盘；令牌暂时失效不该让「填目录 ID」这种
         * 纯本地写入失败——目录 ID 本身已通过格式校验，盘类型缺失时
         * 容器会按默认资源库处理（与面板列目录一致）。
         */
        try {
          result.push(writeFolderType(await transferDriveType()))
        }
        catch {
          // 取不到就沿用容器默认（资源库），不阻断保存
        }
      }
    }
    if (switches !== undefined) {
      if (typeof switches !== 'object' || switches === null) throw badRequest('switches 必须是对象', '请刷新页面后重试')
      result.push(writeSwitches(switches))
    }

    /*
     * 这几项只在容器启动时读一次，改完不重启等于没改：
     * 强制登录（guestlogin/guestpass）、回收站密码、链接签名（nosign）、
     * 阿里转存 115（ali2115）。保存成功就地重启，避免用户以为「点了没反应」。
     *
     * 重启失败不阻断保存：配置已经落盘，下次启动同样生效；把失败原因
     * 一并返回，前端可以如实告知。
     */
    /*
     * 连接器开关要立即生效：起停容器、切换换取地址、必要时重启小雅。
     * 它自己会处理重启，因此不再走下面的通用重启逻辑。
     */
    let connector
    if (switches?.tvTokenConnector !== undefined) {
      connector = await applyTvTokenConnector(switches.tvTokenConnector === true)
      if (switches.tvTokenConnector === false) delete switches.tvTokenConnector
    }

    /*
     * 填了 115 回收站密码就自动开启回收站清理。
     *
     * 密码本身没有独立用途——它只在清理回收站时用得上。要求用户再去找
     * 「115 清理」开关属于多余步骤，这里直接切到「只清回收站」模式
     * （不动「最近接收」，避免替用户删别的东西）。
     */
    const notes = []
    if (enableRecycleCleanerIfNeeded(values?.recyclePassword) === true) {
      notes.push('已自动开启 115 回收站清理（只清回收站模式）')
    }

    /*
     * 手动填写 Open Token 意味着放弃 TV token 模式：把来源标记与换取地址
     * 一起切回公共桥，否则 TV 地址配普通 token 会互相不认。
     */
    if (typeof values?.openToken === 'string' && values.openToken !== '') {
      writeOpenTokenMode('bridge')
      const publicUrl = readConfig().values?.opentokenUrl || 'http://auth.xiaoya.pro/api/ali_open/refresh'
      writeFileSync(join(configDir, 'open_tv_token_url.txt'), `${publicUrl}\n`, { mode: 0o644 })
    }

    const restart = await restartIfNeeded(values, switches)
    return ok({ results: result, restart, connector, notes })
  })

  /* ── 小雅容器 ─────────────────────────────────────── */

  router.get('/api/alist/status', async () => ok(await alistStatus()))

  router.post('/api/alist/action', async ({ user, body }) => {
    requireAdmin(user)
    const action = body?.action
    if (typeof action !== 'string' || !ALIST_ACTIONS.has(action)) {
      throw badRequest('不支持的操作', '仅支持启动、停止、重启、更新')
    }
    return ok(await alistAction(action))
  })

  router.get('/api/alist/logs', async ({ query }) => {
    const tail = Number.parseInt(String(query.tail ?? '200'), 10)
    const service = query.service === 'tvtoken' ? 'tvtoken' : 'alist'
    return ok(await alistLogs(Number.isNaN(tail) ? 200 : tail, service))
  })

  /* ── 实时事件（SSE） ───────────────────────────────── */

  /** Compose 操作状态。 */
  router.get('/api/events/compose', async ctx => composeSse(ctx))

  /** 应用日志：服务端监听 server.log，变化即推。 */
  router.get('/api/events/app-log', async ctx => appLogSse(ctx))

  /** 容器日志：跟随 docker logs -f，逐行推送。 */
  router.get('/api/events/alist-log', async ctx => {
    const service = ctx.query.service === 'tvtoken' ? 'tvtoken' : 'alist'
    return containerLogSse(ctx, service)
  })

  /** 元数据同步状态：扫描/下载/完成都实时推送。 */
  router.get('/api/events/sync', async ctx => syncSse(ctx))

  /** 任务列表：任何任务进度/阶段变化都会推送新快照。 */
  router.get('/api/events/tasks', async ctx => tasksSse(ctx))

  /** 单任务：进度与日志实时推送。 */
  router.get('/api/events/tasks/:id', async ctx => taskDetailSse(ctx, ctx.params.id))

  router.get('/api/alist/image', async () => ok({ image: readAlistImage() }))

  /** 检测当前镜像是否有新版本（更新按钮据此启用）。 */
  router.get('/api/alist/image/check', async () => ok(await checkAlistImageUpdate()))

  router.put('/api/alist/image', async ({ user, body }) => {
    requireAdmin(user)
    const image = body?.image
    if (typeof image !== 'string') throw badRequest('image 必须是字符串', '请选择镜像版本')
    return ok(writeAlistImage(image))
  })

  /** compose 全部容器状态。 */
  router.get('/api/compose/status', async () => ok({ ...(await composeStatus()), operation: composeOperationState() }))

  /** 整组启停/清除；清除只删容器，不动数据目录。 */
  router.post('/api/compose/action', async ({ user, body }) => {
    requireAdmin(user)
    const action = String(body?.action ?? '')
    return ok(await composeAction(action))
  })

  /**
   * 网盘凭据有效性检测。
   *
   * 只在进入授权页时由前端调用一次，不做轮询：
   * 这些检测都会打到网盘官方接口，频繁请求会被限流甚至风控。
   */
  router.get('/api/auth/health', async () => {
    return ok(await checkAllCredentials())
  })

  /* ── 阿里云盘：目录浏览 ─────────────────────────────── */

  /** 列出阿里云盘某个目录下的子目录，用于选择转存目录。 */
  router.get('/api/auth/alipan/folders', async ({ query }) => {
    return ok(await listFolders(query?.parent ?? 'root'))
  })

  /** 在指定目录下新建文件夹（空盘账号常见需求）。 */
  router.post('/api/auth/alipan/folders', async ({ user, body }) => {
    requireAdmin(user)
    return ok(await createAliyunFolder(body?.parent ?? 'root', body?.name))
  })

  /* ── 授权 ─────────────────────────────────────────── */

  router.post('/api/auth/alipan/qrcode', async ({ user }) => {
    requireAdmin(user)
    return ok(await createAlipanQr())
  })

  router.get('/api/auth/alipan/qrcode/:id', async ({ params }) => {
    return ok(await pollAlipanQr(params.id))
  })

  /** 阿里云盘扫码状态 SSE。 */
  router.get('/api/events/auth/alipan-qrcode/:id', async ctx => qrStatusSse(
    ctx,
    () => pollAlipanQr(ctx.params.id),
    result => result.saved === true || ['confirmed', 'expired', 'cancelled'].includes(result.status),
  ))

  /**
   * TV Token 扫码（115 转存专用）。
   *
   * 普通 Open Token 从公共桥换不到 115 转存所需的写权限，扫 TV 端能拿到；
   * token 直接写入 myopentoken.txt，refresh token 不回传前端。
   */
  /** TV 连接器状态与操作（独立于小雅主服务）。 */
  router.get('/api/tv/status', async () => ok(await tvConnectorStatus()))

  router.get('/api/tv/image/check', async () => ok(await checkTvConnectorImageUpdate()))

  router.post('/api/tv/action', async ({ user, body }) => {
    requireAdmin(user)
    return ok(await tvConnectorAction(String(body?.action ?? '')))
  })

  router.post('/api/auth/tv-token/qrcode', async ({ user }) => {
    requireAdmin(user)
    /*
     * TV Token 扫码依赖连接器服务：先确认在跑，没跑就拉起来。
     * 记录「这次是我们启动的」，扫码成功后若连接器开关本来就是关的，
     * 就把它停掉，不留下一个没人用的常驻容器。
     */
    const status = await tvConnectorStatus()
    let startedConnector = false
    if (!status.running) {
      await tvConnectorAction('start')
      startedConnector = true
    }
    const result = await createTvTokenQr()
    tvConnectorSessions.set(result.sessionId, { startedConnector })
    return ok(result)
  })

  /** 取消 TV 扫码：释放临时启动的连接器。 */
  router.delete('/api/auth/tv-token/qrcode/:id', async ({ user, params }) => {
    requireAdmin(user)
    tvConnectorSessions.delete(params.id)
    // 连接器不是常驻需求：用户没开「启用连接器」就停掉
    if (readTvTokenSwitch() !== true && !isTvConnectorRequired()) {
      try {
        await tvConnectorAction('stop')
      }
      catch {
        // 连接器可能已被手工停止
      }
    }
    return ok({ cancelled: true })
  })

  /** TV 扫码状态 SSE。 */
  router.get('/api/events/auth/tv-token-qrcode/:id', async ctx => qrStatusSse(
    ctx,
    () => pollTvTokenQr(ctx.params.id),
    result => ['success', 'expired', 'cancelled'].includes(result.status),
  ))

  router.get('/api/auth/tv-token/qrcode/:id', async ({ params }) => {
    const result = await pollTvTokenQr(params.id)
    if (result.status === 'success') {
      const sessionInfo = tvConnectorSessions.get(params.id)
      tvConnectorSessions.delete(params.id)
      /*
       * 扫码成功后确认换取地址：
       * 连接器在跑就写容器可达的内网地址，它才是 TV token 的可用换取决口；
       * 公共 alipan-tv-token.pages.dev 在 NAS 上可能不可达，只作兜底。
       */
      let connector = await tvConnectorStatus()
      /*
       * 扫码成功后连接器必须继续运行：它负责后续刷新 TV Token。
       * 若扫码过程中连接器意外退出，这里再补拉一次。
       */
      if (!connector.running) {
        try {
          await tvConnectorAction('start')
          connector = await tvConnectorStatus()
        }
        catch {
          // 启动失败仍保留已写入的 token，后续可在服务页手动启动
        }
      }
      if (connector.running) {
        const local = tvTokenUrlFor(readAlistImage())
        writeFileSync(join(configDir, 'open_tv_token_url.txt'), `${local}\n`, { mode: 0o644 })
      }
      // 重启放后台：小雅启动要几十秒，不能让二维码轮询一直挂着
      void (async () => {
        try {
          await alistAction('restart')
          appendAppLog('TV Token 已更新，小雅容器已重启', 'open-token')
        }
        catch (error) {
          appendAppLog(
            `TV Token 已写入，但重启小雅失败：${error instanceof Error ? error.message : String(error)}`,
            'open-token',
          )
        }
      })()
    }
    return ok(result)
  })

  /** 当前 Open Token 来源：tv 表示 TV 扫码，bridge 表示公共桥。 */
  router.get('/api/auth/open-token/mode', async () => ok({ mode: readOpenTokenMode() }))

  /**
   * 生成 115 扫码会话。
   *
   * app 表示扫码绑定的设备端（微信小程序 / 支付宝小程序 / iOS 等），
   * 不同端换到的 Cookie 设备类型不同，风控等级也不同。
   */
  router.post('/api/auth/115/qrcode', async ({ user, body }) => {
    requireAdmin(user)
    return ok(await create115Qr(body?.app))
  })

  /** 可选的 115 扫码端列表，供前端下拉。 */
  router.get('/api/auth/115/apps', async () => {
    return ok({ apps: QRCODE_APPS, defaultApp: DEFAULT_QRCODE_APP })
  })

  router.get('/api/auth/115/qrcode/:id', async ({ params }) => {
    return ok(await poll115Qr(params.id))
  })

  /** 115 扫码状态 SSE，前端不再定时轮询。 */
  router.get('/api/events/auth/115-qrcode/:id', async ctx => qrStatusSse(
    ctx,
    () => poll115Qr(ctx.params.id),
    result => result.saved === true || ['confirmed', 'expired', 'cancelled'].includes(result.status),
  ))

  /* ── 元数据目录（飞牛授权目录） ───────────────────── */

  /** 当前目录配置 + 是否具备授权能力。 */
  router.get('/api/media/dir', async () => {
    const config = readMediaConfig()
    const resolved = resolveMediaDir()
    return ok({
      ...config,
      path: resolved,
      configured: resolved !== null,
      // 开发机没有飞牛 API，前端据此隐藏「选择目录」并给出说明
      authAvailable: hasTrimApi(),
    })
  })

  /** 已授权给本应用的目录列表（供「选择已有授权目录」下拉使用）。 */
  router.get('/api/media/roots', async () => {
    /**
     * 演示数据。
     *
     * 真实授权目录列表只能在飞牛宿主里拿到，开发环境验证树形选择器时
     * 需要一个稳定的数据源；用显式环境变量开启，避免误用于生产。
     */
    if (isDev && process.env.XIAOYA_DEMO_ROOTS === '1') {
      return ok({
        available: true,
        paths: ['/vol2/1000/xiaoya-meta', '/vol2/1000/music-古典', '/vol1/1000/media'],
        reason: '',
      })
    }
    const result = await getSharedFolders()
    return ok({ available: result.ok, paths: result.paths, reason: result.ok ? '' : result.reason })
  })

  /** 保存用户选定的元数据目录。 */
  router.put('/api/media/dir', async ({ user, body }) => {
    requireAdmin(user)
    const saved = await setMediaDir({ root: body?.root, subdir: body?.subdir ?? '' })
    return ok({ ...saved, path: resolveMediaDir() })
  })

  /**
   * 树形选择器：浏览已授权范围。
   *
   * 与 /api/media/list 的区别是「不受当前已配置根限制」——选目录阶段
   * 还没有根，需要先列出所有已授权目录供用户展开。
   */
  router.get('/api/media/browse', async ({ user, query }) => {
    return ok(await browseAuthorized(String(query.path ?? ''), user.uid))
  })

  /** 浏览目录（仅限授权范围内）。 */
  router.get('/api/media/list', async ({ user, query }) => {
    return ok(await listDirectory(String(query.path ?? ''), user.uid))
  })

  /** 新建文件夹。 */
  router.post('/api/media/folder', async ({ user, body }) => {
    requireAdmin(user)
    const parent = String(body?.parent ?? '')
    const name = String(body?.name ?? '')
    if (name.trim() === '') throw badRequest('请填写文件夹名称', '名称不能为空')
    // 拼接父目录与名称；校验在 media-dir 内统一做
    const path = parent === '' ? name : `${parent.replace(/\/+$/, '')}/${name.trim()}`
    return ok(await createFolder(path, user.uid))
  })

  /** 重命名。 */
  router.post('/api/media/rename', async ({ user, body }) => {
    requireAdmin(user)
    const from = String(body?.from ?? '')
    const to = String(body?.to ?? '')
    if (from === '' || to === '') throw badRequest('缺少重命名参数', '请刷新后重试')
    return ok(await renameEntry(from, to, user.uid))
  })

  /** 删除。 */
  router.delete('/api/media/entry', async ({ user, body, query }) => {
    requireAdmin(user)
    const path = String(body?.path ?? query.path ?? '')
    if (path === '') throw badRequest('缺少要删除的路径', '请刷新后重试')
    const result = await deleteEntry(path, user.uid)
    // 删掉解压目录后，解压标记不再可信；清掉标记让状态回到「已下载」
    const extractedRoot = mediaSubdir('xiaoya')
    if (extractedRoot !== null && path.startsWith(extractedRoot)) {
      invalidateExtractedMarkers()
    }
    return ok(result)
  })

  /* ── 115 清理（原生实现，不依赖伴随容器） ──────────── */

  /** 读取清理配置与可用模式。 */
  router.get('/api/alist/cleaner', async () => {
    return ok({ config: readCleanerConfig(), modes: CLEANER_MODES })
  })

  /** 保存清理模式。 */
  router.put('/api/alist/cleaner', async ({ user, body }) => {
    requireAdmin(user)
    return ok({ config: writeCleanerConfig(String(body?.mode ?? 'off')) })
  })

  /** 立即执行一次清理。 */
  router.post('/api/alist/cleaner/run', async ({ user }) => {
    requireAdmin(user)
    const { mode } = readCleanerConfig()
    return ok(await runCleaner(mode))
  })

  /** 115 清理伴随容器状态。 */
  router.get('/api/cleaner/status', async () => ok(await cleanerStatus()))

  /** 115 清理伴随容器启停。 */
  router.post('/api/cleaner/action', async ({ user, body }) => {
    requireAdmin(user)
    return ok(await cleanerAction(String(body?.action ?? '')))
  })

  /* ── 元数据同步（对齐 xiaoya_db） ─────────────────── */

  /** 同步配置 + 可用目录清单。 */
  router.get('/api/sync', async () => {
    const config = readSyncConfig()
    /*
     * 可选目录只有两个来源：用户已保存的目录（回显用）与目录树。
     * 这里不再塞一份「兜底清单」——新装应用不该在面板里凭空出现一批
     * 没抓取过的目录名，用户会觉得默认勾好了。
     */
    const availablePaths = [...new Set(config.paths)]
    return ok({
      config,
      availablePaths,
      state: syncSnapshot(),
      // 面板据此展示「推荐并发」并给出调整区间
      capacity: detectCapacity(),
      limits: { min: MIN_CONCURRENCY, max: MAX_CONCURRENCY },
    })
  })

  /** 保存同步配置。 */
  router.put('/api/sync', async ({ user, body }) => {
    requireAdmin(user)
    return ok({ config: writeSyncConfig(body ?? {}) })
  })

  /** 立即同步一次。 */
  router.post('/api/sync/run', async ({ user }) => {
    requireAdmin(user)
    return ok(startSync())
  })

  /** 停止当前同步。 */
  router.post('/api/sync/cancel', async ({ user }) => {
    requireAdmin(user)
    return ok(cancelSync())
  })

  /** STRM 播放代理的监听配置。 */
  router.get('/api/system/strm-proxy', async () => ok({ config: readStrmProxyConfig(), runtime: strmProxyInfo() }))
  router.put('/api/system/strm-proxy', async ({ user, body }) => {
    requireAdmin(user)
    try {
      const config = writeStrmProxyConfig(body ?? {})
      const runtime = await startStrmProxy(config)
      return ok({ config, runtime })
    }
    catch (error) {
      throw badRequest('STRM 代理配置失败', error instanceof Error ? error.message : String(error))
    }
  })

  /** STRM 播放代理启停控制。 */
  router.post('/api/system/strm-proxy/action', async ({ user, body }) => {
    requireAdmin(user)
    const action = body?.action
    if (!['start', 'stop', 'restart'].includes(action)) throw badRequest('不支持的 STRM 代理操作', '仅支持启动、停止、重启')
    if (action === 'stop') await stopStrmProxy()
    else await startStrmProxy(readStrmProxyConfig())
    return ok(strmProxyInfo())
  })

  /** STRM 批量替换的独立配置。 */
  router.get('/api/sync/strm/config', async () => ok(readStrmReplaceConfig()))
  router.put('/api/sync/strm/config', async ({ user, body }) => {
    requireAdmin(user)
    return ok(writeStrmReplaceConfig(body ?? {}))
  })

  /** 目录树：由后端代理镜像抓取，避免浏览器跨域与直连不可达。 */
  router.get('/api/sync/tree', async ({ query }) => {
    const depth = Number(query?.depth ?? 1)
    return ok(await fetchTree(query?.path ?? '', Number.isFinite(depth) ? depth : 1, String(query?.mirror ?? '')))
  })

  /** 镜像测速结果；用于面板展示「当前使用哪个镜像」。 */
  router.get('/api/sync/mirrors', async () => {
    return ok(await listMirrors())
  })

  /** 重新测速（清缓存后重跑一轮）。 */
  router.post('/api/sync/mirrors/probe', async ({ user }) => {
    requireAdmin(user)
    resetMirrorCache()
    const best = await pickFastestMirror()
    return ok(best)
  })

  /** 同步进度与日志。 */
  router.get('/api/sync/state', async () => {
    return ok(syncSnapshot())
  })

  /* ── 元数据任务 ───────────────────────────────────── */

  router.get('/api/metadata/packages', async () => ok({ packages: packagesStatus() }))

  /** 按需读取单个包的远端信息；列表接口不再并发访问小雅服务。 */
  router.get('/api/metadata/packages/:name/meta', async ({ params }) => {
    return ok({ remote: await packageRemoteMeta(params.name) })
  })

  router.get('/api/metadata/tasks', async () => ok({ tasks: listTasks() }))

  router.post('/api/metadata/tasks', async ({ user, body }) => {
    requireAdmin(user)
    return ok(createTask({ type: body?.type, package: body?.package, dirs: body?.dirs, strmFrom: body?.strmFrom, strmTo: body?.strmTo }))
  })

  /** 清除任务记录；statuses 为空表示全部，只清已结束任务。 */
  router.post('/api/metadata/tasks/clear', async ({ user, body }) => {
    requireAdmin(user)
    return ok(clearTaskRecords(Array.isArray(body?.statuses) ? body.statuses : []))
  })

  router.get('/api/metadata/tasks/:id', async ({ params, query }) => {
    const offset = Number.parseInt(String(query.logOffset ?? '0'), 10)
    return ok(getTask(params.id, { logOffset: Number.isNaN(offset) ? 0 : offset }))
  })

  router.post('/api/metadata/tasks/:id/cancel', async ({ user, params }) => {
    requireAdmin(user)
    return ok(cancelTask(params.id))
  })

  /**
   * 诊断：查看已下载压缩包的真实内容特征。
   *
   * 排「下载成功但解压失败」用：小雅未就绪时下载地址会返回 HTML 错误页，
   * HTTP 200、字节数完整，只有看文件头才能识破。
   */
  router.get('/api/metadata/packages/:name/inspect', async ({ params }) => {
    const { existsSync: exists, readFileSync, statSync } = await import('node:fs')
    const { join: pjoin } = await import('node:path')
    // 压缩包在授权目录的 temp 子目录；未授权时回退应用数据目录
    const file = pjoin(mediaSubdir('temp') ?? tempDir, params.name)
    if (!exists(file)) return ok({ exists: false })
    const size = statSync(file).size
    // 只读前 64 字节就够判断类型
    const fd = readFileSync(file, { encoding: null, flag: 'r' })
    const head = fd.subarray(0, 64)
    const text = head.toString('utf8')
    const isHtml = /^\s*<(?:!doctype|html|head)/i.test(text)
    const is7z = head[0] === 0x37 && head[1] === 0x7A && head[2] === 0xBC && head[3] === 0xAF
    return ok({
      exists: true,
      size,
      headHex: head.subarray(0, 8).toString('hex'),
      headText: text.slice(0, 120),
      looksLike: is7z ? '7z' : (isHtml ? 'html（错误页）' : 'unknown'),
    })
  })

  router.delete('/api/metadata/packages/:name', async ({ user, params }) => {
    requireAdmin(user)
    return ok(cleanupArchive(params.name))
  })

  /** 任务日志文件位置，便于用户在应用数据目录里查看完整历史。 */
  router.get('/api/metadata/logs/path', async () => ok({ path: join(pkgVar, 'state', 'tasks.json') }))
}
