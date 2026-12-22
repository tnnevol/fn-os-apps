/**
 * 飞牛目录授权（前端）。
 *
 * 生产环境：页面运行在飞牛桌面宿主里，调用 `pickSharedFile` 弹出系统
 * 目录选择器，管理员选中即完成授权。
 *
 * 开发环境：没有宿主，`isStandaloneWeb` 为真，方法返回 `{supported:false}`，
 * 由调用方展示说明，不崩溃、不卡 loading。
 *
 * ## 环境判断为什么用 SDK 而不是自己探测
 *
 * 之前用 `window.$trim` / `window.trimAppBridge` 这类全局变量判断，
 * 结果在真实飞牛桌面里也判定成「不支持」——因为 SDK 根本不注入这些全局，
 * 它是在 `new TrimApp()` 时通过 postMessage 与父窗口握手来确定宿主是否存在，
 * 握手成功则 `isStandaloneWeb = false`。
 *
 * 所以判断必须交给 SDK：等 `ready()` 之后读 `sdk.isStandaloneWeb`。
 */
import { TrimApp } from '@trimjs/web-app'

/** 当前依赖的 JS SDK 版本；升级 package.json 时同步更新。 */
const SDK_VERSION = '0.6.0'

/** 把 SDK 诊断发送到应用日志（失败不影响业务，也不记录凭据）。 */
function sdkLog(message: string): void {
  const text = `[sdk ${SDK_VERSION}] ${message}`
  try {
    /*
     * 必须用 <base> 而不是 document.baseURI：SPA 路由当前页是
     * /app/<app>/metadata/packages，baseURI 会把 api 拼到 /metadata/api/...
     * 变成 405/404，SDK 日志根本到不了应用日志。
     */
    // 网关 iframe 没有 <base>，按 /app/<应用> 路径前缀拼接；独立 Web 直接根路径。
    const prefix = window.location.pathname.match(/^\/app\/[^/]+/)?.[0] ?? ''
    const url = `${window.location.origin}${prefix}/api/system/client-log`
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text })
    }).catch(() => undefined)
  } catch {
    // 日志失败不影响 SDK 调用
  }
}

/** 目录选择器可展示的侧边栏分组。 */
type SidebarGroup = 'myFiles' | 'otherShare' | 'external' | 'remote' | 'favorites' | 'team'

/** 授权结果。 */
export interface PickResult {
  /** 当前环境是否支持（开发环境为 false） */
  supported: boolean
  /** 授权成功的目录（可能多个） */
  paths: string[]
  /** 用户取消或失败时的说明 */
  reason?: string
}

/** SDK 实例缓存：握手成功一次就复用，失败不缓存以便重试。 */
let sdkPromise: Promise<TrimApp | null> | null = null

/**
 * 懒加载并初始化 SDK。
 *
 * 用动态 import：开发环境没有宿主，SDK 的握手会失败，
 * 把失败收在这一层，不影响面板其它页面的打包与运行。
 */
async function getSdk(): Promise<TrimApp | null> {
  if (sdkPromise !== null) return sdkPromise
  sdkPromise = (async () => {
    const started = performance.now()
    const gateway = isGatewayPage()
    sdkLog(`init start gateway=${gateway} base=${document.baseURI} ua=${navigator.userAgent}`)
    try {
      // 静态导入：动态 import 在升级后的旧 chunk 上会出现「无法加载飞牛 SDK」，
      // 静态依赖保证 SDK 始终随主包加载。
      const sdk = new TrimApp({ debug: false })
      // ready() 会等 postMessage 握手结束，之后 isStandaloneWeb 才可信。
      // 非宿主环境下 SDK 会依次探测：原生桥 1.5s + 扩展宿主 5s + postmate 1.5s，
      // 合计约 8s；超时太短会把真实宿主误判成不支持。
      //
      // 注意：ready() 超时或被宿主拒绝时不能把 sdk 丢掉。
      // 之前这里把异常直接抛到外层 catch，结果在 NAS iframe 里报
      // 「当前环境无法加载飞牛 SDK」——但 SDK 实例已经构造成功，
      // openFileManager 仍然可用。握手失败只影响是否等得到结论，
      // 是否独立浏览器交给 resolveStandalone() 按 SDK isWeb/isStandaloneWeb 判断。
      let readyOk = false
      try {
        await withTimeout(sdk.ready(), 9_000)
        readyOk = true
        sdkLog(
          `ready ok ${Math.round(performance.now() - started)}ms isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
        )
        try {
          const platform = await withTimeout(sdk.getPlatformConfig(), 3000)
          if (platform !== undefined)
            sdkLog(
              `platform app=${platform.appVersion ?? '—'} system=${platform.systemVersion} lang=${platform.language}`
            )
        } catch (error) {
          sdkLog(
            `getPlatformConfig failed: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      } catch (error) {
        sdkLog(
          `ready timeout/failed after ${Math.round(performance.now() - started)}ms: ${error instanceof Error ? error.message : String(error)}`
        )
        // 保留 sdk：宿主内嵌场景下直接调用页面能力仍然有效
      }
      if (!readyOk) {
        /*
         * 首次握手可能赶在宿主监听器就绪之前（真机表现为
         * 「Connection timed out after 1500ms」，之后每次调用都复用
         * 这个已失败的 initPromise）。主动 reconnect 一次让 SDK 重新
         * 发起 SYN，成功后再缓存实例。
         */
        try {
          await withTimeout(sdk.reconnectHost(), 9_000)
          sdkLog(
            `reconnect done isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
          )
        } catch (error) {
          sdkLog(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return sdk
    } catch (error) {
      // 初始化失败：清空缓存，下次点击可重新探测（例如用户在桌面里重新打开）
      sdkLog(`init failed: ${error instanceof Error ? error.message : String(error)}`)
      sdkPromise = null
      return null
    }
  })()
  return sdkPromise
}

/**
 * 给可能长期挂起的 Promise 加超时。
 *
 * 非宿主环境下 SDK 的握手既不 resolve 也不 reject，
 * 没有超时会让按钮一直转圈。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, ms)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * SDK 判定的运行环境。
 *
 * 统一按 SDK 的 isWeb / isStandaloneWeb 判断，不再用 window.parent：
 * - NAS iframe：isWeb=true，isStandaloneWeb=false；
 * - NAS App：isWeb=false，isStandaloneWeb=false；
 * - NAS Web 网关（独立 Web）：isWeb=true，isStandaloneWeb=true。
 *
 * @param sdk SDK 实例
 * @returns 环境信息
 */
export function getSdkEnvironment(sdk: TrimApp): {
  isWeb: boolean
  isStandaloneWeb: boolean
  kind: 'iframe' | 'app' | 'standalone'
} {
  const isWeb = sdk.isWeb === true
  const isStandaloneWeb = sdk.isStandaloneWeb === true
  const kind = isStandaloneWeb ? 'standalone' : isWeb ? 'iframe' : 'app'
  return { isWeb, isStandaloneWeb, kind }
}

/**
 * 给 SDK 页面调用加超时。
 *
 * NAS App 的 SDK 初始化可能卡在原生桥等待上；没有超时按钮会一直
 * 无反馈。超时后按失败处理，由调用方给出提示并允许重试。
 *
 * @param promise SDK 调用
 * @param ms 超时毫秒
 * @returns 调用结果
 */
function withRejectTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('飞牛 SDK 调用超时，请重试')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * 是否按「独立浏览器」处理。
 *
 * 只信 SDK 的 isStandaloneWeb：NAS App 即使没有 iframe 父窗口，
 * isStandaloneWeb 也为 false，不能再用 window.parent 误判。
 *
 * @param sdk SDK 实例
 * @returns 是否独立 Web
 */
async function resolveStandalone(sdk: TrimApp): Promise<boolean> {
  // 只有 Web 环境且 standalone 才算独立浏览器；NAS App isWeb=false
  return sdk.isWeb === true && sdk.isStandaloneWeb === true
}

/**
 * 当前是否运行在飞牛宿主内。
 *
 * @returns 是否具备宿主能力
 */
export async function isHostAvailable(): Promise<boolean> {
  const sdk = await getSdk()
  if (sdk === null) return false
  return !(sdk.isWeb === true && sdk.isStandaloneWeb === true)
}

/**
 * 当前环境是否支持打开文件/文件管理器。
 *
 * NAS iframe 与 NAS App 的 SDK runtime 分别为 desktop/mobile；
 * 独立 Web 为 web，应隐藏打开按钮，而不是点击后才报错。
 *
 * @returns 是否支持打开
 */
export async function canOpenHostFiles(): Promise<boolean> {
  let sdk = await getSdk()
  if (sdk === null) return false
  /*
   * SDK 的 ready 超时后 isStandaloneWeb 可能仍是 undefined；此时不能
   * 直接当成 false，否则网关 iframe/App 的打开按钮会被永久隐藏。
   * 先丢掉旧实例重试一次，再用网关 base 兜底。
   */
  if (sdk.isStandaloneWeb === undefined) {
    sdkPromise = null
    sdk = await getSdk()
    if (sdk === null) return false
  }
  // 网关内允许 iframe/App；NAS Web 网关独立页明确 standalone=true 时仍隐藏。
  if (isGatewayPage()) {
    const ok = sdk.isStandaloneWeb !== true
    sdkLog(
      `canOpen gateway result=${ok} isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
    )
    return ok
  }
  /*
   * 不能用 getHostCapabilities().runtime 判断：飞牛 iframe 的 SYN-ACK
   * 里 host.runtime 可能报 "web"，但页面实际仍可调用 openFileManager。
   * 非网关独立 Web（isStandaloneWeb=true）隐藏打开入口。
   */
  const ok = sdk.isStandaloneWeb === false
  sdkLog(
    `canOpen standalone result=${ok} isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
  )
  return ok
}

/**
 * 打开飞牛目录选择器，让管理员授权目录。
 *
 * 标题由组件在调用时通过 SDK 参数传入，这里不再接收入参。
 */
/** 应用名，需与 manifest 的 appname 一致 */
const APP_NAME = 'fn-xiaoya-native'

/** 授权回调页（同域，通过统一网关访问） */
const REDIRECT_PATH = '/app/fn-xiaoya-native/app-auth-callback.html'

/** postMessage 的消息类型，与回调页约定 */
export const AUTH_MESSAGE_TYPE = 'fn-xiaoya:app-auth-result'

/** 保存本次授权请求的 state，回调时校验来源 */
const AUTH_STATE_KEY = 'fn-xiaoya:auth-state'

/**
 * 打开飞牛目录选择器，让管理员授权目录。
 *
 * 两条路径，按文档区分：
 * - 宿主内（isStandaloneWeb=false）：直接调 pickSharedFile，选中即返回；
 * - 独立浏览器（isStandaloneWeb=true）：直接调没有宿主可路由，
 *   必须用 openAppAuth 打开系统授权页，授权后跳到回调页，
 *   再由回调页 postMessage 通知本页。
 *
 * 之前只实现了第一条并直接报「未运行在飞牛桌面内」，
 * 导致通过网关直接访问（非 iframe）时功能完全不可用。
 *
 * @returns 授权结果；独立浏览器路径下 paths 为空，需由监听器接收回调
 */
/** 页面是否由 fnOS 应用网关托管（存在 /app/<应用>/ 的 base）。 */
function isGatewayPage(): boolean {
  if (typeof window === 'undefined') return false
  // 网关 iframe 不一定有 <base>，路径 /app/<应用> 同样可信。
  if (window.location.pathname.startsWith('/app/')) return true
  const base = document.querySelector('base')?.href
  if (base === undefined) return false
  try {
    return new URL(base).pathname.startsWith('/app/')
  } catch {
    return false
  }
}

export async function pickSharedFolder(): Promise<PickResult> {
  const sdk = await getSdk()
  if (sdk === null) {
    return { supported: false, paths: [], reason: '当前环境无法加载飞牛 SDK' }
  }

  // 开发环境没有网关，也就没有 /app-auth/* 路由：
  // 打开授权窗口只会得到 404 空白页。直接给出可执行的提示。
  if (import.meta.env.DEV) {
    if (import.meta.env.XIAOYA_DEV_HOST === 'true') return pickViaHost(sdk)
    return {
      supported: false,
      paths: [],
      reason: '开发环境没有飞牛目录授权能力，请在飞牛桌面中打开本应用完成授权'
    }
  }

  // 网关环境（iframe / NAS App / NAS Web 独立页）优先使用宿主 SDK 授权。
  if (isGatewayPage()) {
    sdkLog('pickSharedFolder: gateway -> pickViaHost')
    return pickViaHost(sdk)
  }

  // 真正脱离网关的独立 Web：用 openURL 打开系统授权页的新标签页。
  if (await resolveStandalone(sdk)) {
    sdkLog('pickSharedFolder: standalone -> openAuthWindow/openURL')
    return openAuthWindow(sdk)
  }

  sdkLog('pickSharedFolder: fallback -> pickViaHost')
  return pickViaHost(sdk)
}

/** 走宿主直调 pickSharedFile 路径。 */
async function pickViaHost(sdk: TrimApp): Promise<PickResult> {
  try {
    const result = await sdk.pickSharedFile({
      // 侧边栏分组顺序即展示顺序；只给用户可能放元数据的几处
      sidebarGroup: ['myFiles', 'otherShare', 'external'] as SidebarGroup[],
      title: '选择元数据目录',
      okText: '确认授权',
      // 允许在选择器里直接新建目录，省去先去文件管理器建文件夹
      creatable: true
    })

    if (result === undefined || result === null) {
      return { supported: false, paths: [], reason: '目录选择器没有返回结果，请重试' }
    }
    if (result.code !== 0) {
      return {
        supported: true,
        paths: [],
        reason: result.msg || '授权失败：需要管理员权限'
      }
    }

    const paths = Array.isArray(result.data)
      ? result.data.filter((p) => typeof p === 'string' && p !== '')
      : []
    if (paths.length === 0) {
      // code 0 但没有路径：用户取消，或宿主未选中任何目录
      return { supported: true, paths: [], reason: '没有选择目录' }
    }
    return { supported: true, paths }
  } catch (error) {
    return {
      supported: true,
      paths: [],
      reason: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 独立浏览器下走 openAppAuth。
 *
 * 打开独立窗口而不是 _self：授权过程会离开当前页面，
 * 用新窗口可以让用户授权后回到原页面继续操作。
 */
async function openAuthWindow(sdk: TrimApp): Promise<PickResult> {
  try {
    // state 用于回调页确认结果来自本次请求
    const state = `st-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    try {
      sessionStorage.setItem(AUTH_STATE_KEY, state)
    } catch {
      // 隐私模式不可写时不阻断，只是少了一层校验
    }

    const params = {
      appName: APP_NAME,
      sidebarGroup: ['myFiles', 'otherShare', 'external'] as SidebarGroup[],
      redirectUri: REDIRECT_PATH,
      state
    }
    // 独立 Web 没有宿主桥，先用 SDK 生成授权 URL，再用 openURL 打开新标签页。
    if (typeof sdk.buildAppAuthUrl === 'function') {
      const url = await sdk.buildAppAuthUrl('pickSharedFile', params)
      await sdk.openURL(url, '_blank', 'width=880,height=680')
    } else {
      // 兼容旧版本 SDK：没有 buildAppAuthUrl 时退回 openAppAuth。
      await sdk.openAppAuth('pickSharedFile', params, {
        target: '_blank',
        features: 'width=880,height=680'
      })
    }

    return {
      supported: true,
      paths: [],
      reason: '已打开系统授权页面，完成授权后本页会自动更新'
    }
  } catch (error) {
    return {
      supported: false,
      paths: [],
      reason: `无法打开授权页面：${error instanceof Error ? error.message : String(error)}`
    }
  }
}

/**
 * 监听授权回调。
 *
 * 回调页通过 postMessage 把结果发回来，这里校验同源与 type 后取出路径。
 *
 * @param onResult 收到授权结果时回调
 * @returns 取消监听的函数
 */
export function onAuthCallback(onResult: (paths: string[]) => void): () => void {
  function handler(event: MessageEvent): void {
    if (event.origin !== window.location.origin) return
    const data = event.data as { type?: string; result?: { status?: string; path?: string[] } }
    if (data?.type !== AUTH_MESSAGE_TYPE) return
    if (data.result?.status !== 'success') return
    const paths = Array.isArray(data.result.path)
      ? data.result.path.filter((p): p is string => typeof p === 'string' && p !== '')
      : []
    if (paths.length > 0) onResult(paths)
  }

  window.addEventListener('message', handler)
  return () => window.removeEventListener('message', handler)
}

/**
 * 用飞牛文件管理器打开指定目录。
 *
 * 只做「打开」，不检查权限：能打开哪些路径由宿主文件管理器按当前用户
 * 的 ACL 决定（应用授权范围不等于用户可见范围）。
 *
 * @param {string} path 宿主机绝对路径
 * @returns {Promise<{supported: boolean, reason?: string}>} 是否成功调用
 */
export async function openPathInFileManager(
  path: string
): Promise<{ supported: boolean; reason?: string }> {
  if (typeof path !== 'string' || path === '') {
    return { supported: false, reason: '路径为空' }
  }
  const sdk = await getSdk()
  if (sdk === null) {
    return { supported: false, reason: '当前环境无法加载飞牛 SDK' }
  }
  // NAS App 的 isWeb=false，即使 standalone 标志异常也不能拦截
  if (sdk.isWeb === true && sdk.isStandaloneWeb === true) {
    sdkLog(`openFileManager blocked path=${path}`)
    return { supported: false, reason: '请在飞牛桌面中打开本应用后再使用文件管理器' }
  }
  sdkLog(
    `openFileManager start path=${path} isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
  )
  try {
    await withRejectTimeout(sdk.openFileManager(path), 15_000)
    sdkLog('openFileManager ok')
    return { supported: true }
  } catch {
    /*
     * 首次调用常因宿主握手尚未建立而超时（Connection timed out after
     * 1500ms）。旧实例的 initPromise 可能已经死掉，直接丢弃缓存、
     * 新建一个 SDK 实例重试一次，比在旧连接上 reconnect 更可靠。
     */
    try {
      sdkPromise = null
      const fresh = await getSdk()
      if (fresh !== null) {
        await withRejectTimeout(fresh.openFileManager(path), 15_000)
        return { supported: true }
      }
    } catch (retryError) {
      sdkLog(
        `openFileManager failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`
      )
      return {
        supported: false,
        reason: retryError instanceof Error ? retryError.message : String(retryError)
      }
    }
    sdkLog('openFileManager failed after retry')
    return { supported: false, reason: '无法连接飞牛宿主，请刷新页面后重试' }
  }
}

/**
 * 让系统按文件类型打开文件。
 *
 * @param {string} path 宿主机绝对路径
 * @returns {Promise<{supported: boolean, reason?: string}>} 是否成功调用
 */
export async function openFileInHost(
  path: string
): Promise<{ supported: boolean; reason?: string }> {
  if (typeof path !== 'string' || path === '') {
    return { supported: false, reason: '路径为空' }
  }
  const sdk = await getSdk()
  if (sdk === null) {
    return { supported: false, reason: '当前环境无法加载飞牛 SDK' }
  }
  if (sdk.isWeb === true && sdk.isStandaloneWeb === true) {
    sdkLog(`openFile blocked path=${path}`)
    return { supported: false, reason: '请在飞牛桌面中打开本应用后再打开文件' }
  }
  sdkLog(
    `openFile start path=${path} isWeb=${String(sdk.isWeb)} standalone=${String(sdk.isStandaloneWeb)}`
  )
  try {
    await withRejectTimeout(sdk.openFile(path), 15_000)
    sdkLog('openFile ok')
    return { supported: true }
  } catch {
    // 某些宿主版本的 openFile 桥没有实现，退回系统文件详情页。
    try {
      await withRejectTimeout(sdk.showFileDetails([path]), 15_000)
      return { supported: true }
    } catch {
      // 继续用新实例重试一次。
    }
    try {
      sdkPromise = null
      const fresh = await getSdk()
      if (fresh !== null) {
        await withRejectTimeout(fresh.openFile(path), 15_000)
        return { supported: true }
      }
    } catch (retryError) {
      sdkLog(
        `openFile failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`
      )
      return {
        supported: false,
        reason: retryError instanceof Error ? retryError.message : String(retryError)
      }
    }
    sdkLog('openFile failed after retry')
    return { supported: false, reason: '无法连接飞牛宿主，请刷新页面后重试' }
  }
}

/**
 * 用系统页面查看文件详情。
 *
 * 文件不应该用 openFileManager（那是「进入所在目录」），详情页才能看到
 * 大小、权限、路径等宿主信息；打开方式交给系统按文件类型处理。
 *
 * @param {string} path 宿主机绝对路径
 * @returns {Promise<{supported: boolean, reason?: string}>} 是否成功调用
 */
export async function showPathDetails(
  path: string
): Promise<{ supported: boolean; reason?: string }> {
  if (typeof path !== 'string' || path === '') {
    return { supported: false, reason: '路径为空' }
  }
  const sdk = await getSdk()
  if (sdk === null) {
    return { supported: false, reason: '当前环境无法加载飞牛 SDK' }
  }
  // 同上：NAS App（isWeb=false）不能被 standalone 标志误拦
  if (sdk.isWeb === true && sdk.isStandaloneWeb === true) {
    return { supported: false, reason: '请在飞牛桌面中打开本应用后再查看文件详情' }
  }
  try {
    await withRejectTimeout(sdk.showFileDetails([path]), 15_000)
    return { supported: true }
  } catch {
    try {
      sdkPromise = null
      const fresh = await getSdk()
      if (fresh !== null) {
        await withRejectTimeout(fresh.showFileDetails([path]), 15_000)
        return { supported: true }
      }
    } catch (retryError) {
      return {
        supported: false,
        reason: retryError instanceof Error ? retryError.message : String(retryError)
      }
    }
    return { supported: false, reason: '无法连接飞牛宿主，请刷新页面后重试' }
  }
}

/** 供测试与排查：清空 SDK 缓存，下次重新握手。 */
export function resetTrimSdk(): void {
  sdkPromise = null
}

/**
 * 预热 SDK 握手。
 *
 * SDK 在非宿主环境要依次探测原生桥、扩展宿主、postmate，最长约 8 秒。
 * 若等用户点「选择目录」才开始，按钮会转很久圈。
 * 页面挂载时先跑一遍，用户真正点击时结果通常已在缓存里。
 *
 * 失败不抛出：预热只是优化，不影响后续手动重试。
 */
export function warmupTrim(): void {
  void getSdk().catch(() => undefined)
}
