/**
 * 小雅 Alist 反向代理。
 *
 * 为什么需要它：统一网关只按 `gatewayPrefix` 注册一个前缀、一个 Socket，
 * 应用内部的其它服务（这里是 5678 的小雅面板）没有独立入口。
 * 若让用户自己去拼 `http://NAS地址:5678`，既拿不到网关的登录态，
 * 也没法在公网场景下工作。
 *
 * 因此把 alist 挂在应用的网关前缀下（`/app/fn-xiaoya-native/alist/`），
 * 由本进程转发到宿主机的 5678。这样用户在面板里点「打开」即可，
 * 走的是与面板同一个已鉴权入口。
 *
 * 边界与取舍：
 * - 只代理到固定的本机端口，不接受调用方指定上游，避免变成开放代理；
 * - 透传 Cookie / Range / Accept，保证登录态与大文件拖动可用；
 * - 不代理 WebSocket：小雅面板本身用不到，加上会显著增加转发复杂度。
 */
import { request as httpRequest } from 'node:http'
import { gatewayPrefix } from '../paths.mjs'

/** 代理前缀：对外路径以它开头，转发时剥掉。 */
export const ALIST_PROXY_PREFIX = '/alist'

/** 上游固定为容器映射的 5678，可用环境变量覆盖以便调试。 */
function upstreamBase() {
  return process.env.XIAOYA_ALIST_UPSTREAM ?? 'http://127.0.0.1:5678'
}

/** 不该透传给上游的逐跳头。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
])

/** 改写后的绝对地址前缀：网关前缀 + 代理前缀，例如 /app/fn-xiaoya-native/alist */
const PUBLIC_BASE = `${gatewayPrefix}${ALIST_PROXY_PREFIX}`

/** 需要改写绝对路径的响应类型：只有文档与样式表里才有可改的引用。 */
const REWRITABLE_TYPES = ['text/html', 'text/css']

/** 缓冲上限：超过这个体积就不改写，直接透传，避免把大文件读进内存。 */
const REWRITE_LIMIT = 8 * 1024 * 1024

/**
 * 把文档里的「绝对路径引用」补上网关前缀，相对路径原样保留。
 *
 * 为什么必须做：小雅的 HTML 是「部署在根路径」生成的，资源写成
 * `/assets/xxx.js`，而统一网关只转发 `/app/<app>/` 开头的请求。
 * 浏览器按绝对路径去取 `/assets/...` 会落到飞牛自己的站点上，面板就白屏。
 *
 * 覆盖三类引用：
 * 1. 属性型：`href/src/action/poster/data-src`；
 * 2. CSS 与内联样式里的 `url(/...)`；
 * 3. 小雅的运行时配置 `base_path: '/'`。这个字段决定它 SPA 内部
 *    请求 API 的前缀（`baseURL = origin + base_path`），不改的话
 *    登录、列表这些接口都会打到站点根，同样 404。
 *
 * 跳过 `//host` 这类协议相对地址与已带前缀的值，避免二次拼接。
 *
 * @param {string} text 原始文档
 * @returns {string} 改写后的文档
 */
export function rewriteAbsolutePaths(text) {
  let output = text

  // 属性型引用：`src="/x"` → `src="<base>/x"`；`/`、`//host` 不动
  output = output.replace(
    /(?<![-\w])(?:href|src|action|poster)\s*=\s*(["'])\/(?!\/)([^"']*)/gi,
    (match, quote, rest) => {
      // match 形如 `src="/assets/a.js"`：保留属性名，只替换取值
      const name = match.slice(0, match.indexOf('='))
      const path = `/${rest}`
      if (path === PUBLIC_BASE || path.startsWith(`${PUBLIC_BASE}/`)) return match
      return `${name}=${quote}${PUBLIC_BASE}${path}`
    },
  )

  /*
   * 预加载列表里的 JSON 引用（`"src":"/assets/x.js"`）**故意不改**。
   *
   * 首页内联脚本会自己拼 `window.__dynamic_base__ + attrs.src`，而我们把
   * `cdn` 设成了网关前缀；两边都加就会变成 /app/.../app/... 双前缀。
   * 同理 `data-src` 由 legacy 分支自行加点缀。两边只允许一侧负责。
   */

  // CSS / 内联样式里的 url(/x)
  output = output.replace(
    /(url\(\s*)(["']?)\/(?!\/)/gi,
    (match, open, quote) => `${open}${quote}${PUBLIC_BASE}/`,
  )

  /*
   * `cdn` 为空时会被当成模块预加载前缀（`__dynamic_base__`）。
   *
   * 空字符串会让 Vite 的 preload 助手拼成 `/chunk.js`（站点根），
   * 每次懒加载 chunk 都先发一次根路径请求吃 404，再回退到相对路径。
   * 指向网关前缀后预加载一次命中，控制台不再刷 404。
   *
   * 用户显式配了 CDN 时不覆盖：那是他自己的意图。
   */
  output = output.replace(
    /(\bcdn\s*:\s*)(["'])\2/g,
    (match, prefix, quote) => `${prefix}${quote}${PUBLIC_BASE}${quote}`,
  )

  // 小雅运行时配置：base_path 为根时改成网关下的真实前缀
  output = output.replace(
    /(base_path\s*:\s*)(["'])\/\2/g,
    (match, prefix, quote) => `${prefix}${quote}${PUBLIC_BASE}${quote}`,
  )

  return output
}

/**
 * 判断当前请求是否由本代理处理。
 *
 * @param {string} pathname 已剥掉网关前缀的路径
 * @returns {boolean} 是否属于代理范围
 */
export function isAlistProxyPath(pathname) {
  return pathname === ALIST_PROXY_PREFIX || pathname.startsWith(`${ALIST_PROXY_PREFIX}/`)
}

/**
 * 转发请求到小雅上游。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname 已剥掉网关前缀的完整路径（含 /alist 前缀）
 * @param {string} search 原始查询串（含 ?）
 */
export function proxyToAlist(req, res, pathname, search) {
  // 剥掉代理前缀，剩下的就是小雅自己的路径
  const inner = pathname.slice(ALIST_PROXY_PREFIX.length) || '/'
  const target = new URL(`${upstreamBase()}${inner}${search}`)

  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(key)) continue
    headers[key] = value
  }
  // 上游以为自己在被直接访问；Host 用小雅的，部分重定向逻辑依赖它
  headers.host = target.host
  /*
   * 固定要求未压缩内容。
   *
   * HTML/CSS 里的绝对路径需要改写，压缩流做不到（要先解压再压回，
   * 白白多一层复杂度且可能改坏 br 流）。文档本身很小，放弃压缩的
   * 代价远小于白屏；静态资源也是同样处理，本地网关场景带宽不是瓶颈。
   */
  headers['accept-encoding'] = 'identity'

  const upstream = httpRequest(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const outHeaders = {}
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue
        if (HOP_BY_HOP.has(key)) continue
        outHeaders[key] = value
      }
      /*
       * 小雅返回的重定向若指向它自己的根路径，要改写到网关前缀下，
       * 否则浏览器会跳到 /login 这种站点根路径，落在飞牛面板而不是小雅。
       * 已经带前缀的值不再重复拼接。
       */
      const location = outHeaders.location
      if (typeof location === 'string' && location.startsWith('/')) {
        if (!location.startsWith(`${PUBLIC_BASE}/`) && location !== PUBLIC_BASE) {
          outHeaders.location = `${PUBLIC_BASE}${location}`
        }
      }

      const type = String(outHeaders['content-type'] ?? '')
      const rewritable = REWRITABLE_TYPES.some(kind => type.includes(kind))
      const encoded = typeof outHeaders['content-encoding'] === 'string'
        && outHeaders['content-encoding'] !== ''
        && outHeaders['content-encoding'] !== 'identity'
      const length = Number(outHeaders['content-length'] ?? 0)

      if (!rewritable || encoded || (length > 0 && length > REWRITE_LIMIT)) {
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
        return
      }

      // 文档与样式表：先收齐再改写。这类响应通常只有几 KB 到几十 KB
      const chunks = []
      let size = 0
      upstreamRes.on('data', (chunk) => {
        size += chunk.length
        if (size <= REWRITE_LIMIT) chunks.push(chunk)
      })
      upstreamRes.on('end', () => {
        if (size > REWRITE_LIMIT) {
          // 超限时按原样返回，宁可失去改写也不要截断内容
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
          res.end(Buffer.concat(chunks))
          return
        }
        const body = rewriteAbsolutePaths(Buffer.concat(chunks).toString('utf8'))
        const buffer = Buffer.from(body, 'utf8')
        delete outHeaders['content-length']
        outHeaders['content-length'] = String(buffer.length)
        delete outHeaders['content-encoding']
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        res.end(buffer)
      })
      upstreamRes.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end()
      })
    },
  )

  upstream.on('error', () => {
    // 容器没起来是最常见的失败原因：给一段能直接看懂的话，
    // 而不是让浏览器显示空白页
    if (res.headersSent) {
      res.end()
      return
    }
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><meta charset="utf-8">
<div style="font-family:system-ui;padding:40px;line-height:1.7;color:#e5e7eb;background:#17181c;height:100vh">
  <h2 style="margin:0 0 12px">小雅服务未运行</h2>
  <p style="margin:0 0 8px">无法连接到 ${upstreamBase()}。容器可能尚未启动。</p>
  <p style="margin:0"><a href="../service/alist" style="color:#409eff">返回面板启动小雅服务</a></p>
</div>`)
  })

  // GET/HEAD 没有请求体；其余方法直接管道转发（表单、上传都用得到）
  if (req.method === 'GET' || req.method === 'HEAD') {
    upstream.end()
    return
  }
  req.pipe(upstream)
}
