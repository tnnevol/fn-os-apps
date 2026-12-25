/**
 * STRM 直链代理。
 *
 * 飞牛影视会在 strm 地址上追加播放参数；如果直接把 strm 指向小雅 5678，
 * 某些客户端会把参数拼到 302 后的 CDN 地址上，导致播放失败。
 * 这里提供固定端口的 /d/* 反向代理：只转发到本机小雅，丢弃客户端追加的
 * query，由小雅重新生成干净的 115 CDN 302。
 *
 * 小雅有些部署会先 302 到 Docker 内部地址（如 172.20.0.2:45678），
 * 这个地址对局域网播放器不可达；代理会在服务端跟随这类私有地址，
 * 最终只把 CDN 的 302 返回给播放器。
 */
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { appendAppLog } from '../logs/app-log.mjs'
import { parseListen, readStrmProxyConfig, writeStrmProxyConfig } from '../config/strm-proxy.mjs'
import { alistContainer } from '../paths.mjs'
import { runDockerRaw } from '../docker/manager.mjs'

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
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])

function defaultUpstream() {
  return process.env.XIAOYA_ALIST_UPSTREAM ?? 'http://127.0.0.1:5678'
}

function log(message) {
  appendAppLog(message, 'strm-proxy')
}

/** 是否是 Docker/局域网内部地址：这些 Location 由代理跟随，不交给播放器。 */
export function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase()
  if (host === 'localhost' || host.endsWith('.local')) return true
  if (host === '::1') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return true
  return false
}

/** 只保留小雅签名参数，丢弃播放器追加的 t/u/s 等参数。 */
export function forwardSearch(search) {
  const params = new URLSearchParams(search)
  const kept = new URLSearchParams()
  for (const [key, value] of params) {
    if (key.toLowerCase() === 'sign') kept.append(key, value)
  }
  const text = kept.toString()
  return text === '' ? '' : `?${text}`
}

function copyHeaders(source) {
  const out = {}
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value === undefined || HOP_BY_HOP.has(key)) continue
    out[key] = value
  }
  return out
}

function requestUpstream(target, method, headers) {
  return new Promise((resolve, reject) => {
    const upstream = httpRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: 30_000,
      },
      resolve,
    )
    upstream.on('timeout', () => upstream.destroy(new Error('上游响应超时')))
    upstream.on('error', reject)
    upstream.end()
  })
}

function forwardResponse(upstreamRes, res) {
  if (res.headersSent || res.destroyed) {
    upstreamRes.resume()
    return
  }
  const headers = copyHeaders(upstreamRes.headers)
  const status = upstreamRes.statusCode ?? 502
  const location = headers.location
  if (typeof location === 'string' && location.startsWith('/')) {
    headers.location = new URL(location, `http://${upstreamRes.headers.host ?? '127.0.0.1'}`).toString()
  }
  res.writeHead(status, headers)
  upstreamRes.pipe(res)
}

/** 从容器内执行命令的输出里取 Location（小雅内部 302 服务只在容器内可达）。 */
function parseLocation(text) {
  const matches = [...String(text).matchAll(/^Location:\s*(\S+)\s*$/gim)]
  return matches.length > 0 ? matches[matches.length - 1][1] : ''
}

/**
 * 在 xiaoya 容器内部请求内部 302 服务，返回最终 Location。
 *
 * 小雅把 /d 重定向到 172.20.0.x:45678，该端口只在容器网络命名空间内可用；
 * 宿主机上的 Node 进程无法直接访问，因此用 docker exec 在容器内取 302。
 */
async function resolveInternalViaContainer(location, logger, headers = {}) {
  // 保留容器自身 IP（如 172.20.0.3:45678）；该端口不一定绑定 127.0.0.1。
  const target = new URL(location)
  const url = target.toString()
  const userAgent = typeof headers['user-agent'] === 'string' ? headers['user-agent'] : ''
  const attempts = [
    [
      'curl', '-sS', '-D', '-', '-o', '/dev/null', '--max-time', '20',
      ...(userAgent === '' ? [] : ['-H', `User-Agent: ${userAgent}`]),
      url,
    ],
    [
      'wget', '--server-response', '--spider', '--timeout=20', '--tries=1',
      ...(userAgent === '' ? [] : [`--user-agent=${userAgent}`]),
      url,
    ],
  ]
  for (const command of attempts) {
    try {
      const result = await runDockerRaw(['exec', alistContainer, ...command])
      const found = parseLocation(`${result.stdout}\n${result.stderr}`)
      if (found !== '') {
        logger(`容器内解析内部跳转：${target.host} -> ${found.slice(0, 180)}`)
        return found
      }
      logger(`容器内解析无 Location(${command[0]}) code=${result.code} stderr=${result.stderr.slice(0, 180)}`)
    }
    catch (error) {
      logger(`容器内解析失败(${command[0]})：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return ''
}

/**
 * 创建代理服务器（可注入上游，便于测试）。
 *
 * @param {{upstream?: string, logger?: (message: string) => void, resolveInternal?: (location: URL, logger: (message: string) => void) => Promise<string>}} [options]
 * @returns {import('node:http').Server}
 */
export function createStrmProxyServer(options = {}) {
  const upstreamBase = options.upstream ?? defaultUpstream()
  const logger = options.logger ?? log
  const resolveInternal = options.resolveInternal ?? resolveInternalViaContainer

  return createHttpServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    }
    catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('ok')
      return
    }
    if (!url.pathname.startsWith('/d/') && url.pathname !== '/d') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }

    /*
     * 关键：丢弃客户端追加的 query（t/u/s/...），只把小雅自己的路径转发过去。
     * 这样小雅会根据路径重新签出 115 直链，而不是把客户端参数拼坏。
     */
    const headers = {}
    for (const key of ['range', 'accept', 'accept-language', 'user-agent', 'if-range']) {
      const value = req.headers[key]
      if (value !== undefined) headers[key] = value
    }
    const preservedSearch = forwardSearch(url.search)
    if (url.search !== '') {
      logger(preservedSearch === ''
        ? `丢弃播放器参数并转发：${url.pathname}${url.search}`
        : `保留签名参数并转发：${url.pathname}${preservedSearch}`)
    }

    let target = new URL(`${upstreamBase}${url.pathname}${preservedSearch}`)
    try {
      // eslint-disable-next-line no-unreachable-loop -- 每个分支都会 return/continue，保留 hop 上限防循环
      for (let hop = 0; hop <= 3; hop += 1) {
        const upstreamHeaders = { ...headers, host: target.host }
        const upstreamRes = await requestUpstream(target, req.method ?? 'GET', upstreamHeaders)
        const status = upstreamRes.statusCode ?? 502
        const location = upstreamRes.headers.location
        if (REDIRECT_CODES.has(status) && typeof location === 'string') {
          const next = new URL(location, target)
          // 只跟随 Docker/局域网内部跳转；CDN 的 302 原样交给播放器。
          if (isPrivateHost(next.hostname) && next.host !== target.host) {
            logger(`跟随内部跳转：${target.host} -> ${next.host}${next.pathname}`)
            upstreamRes.resume()
            const resolved = await resolveInternal(next, logger, headers)
            if (resolved !== '') {
              res.writeHead(302, { Location: resolved })
              res.end()
              return
            }
            throw new Error('无法从 xiaoya 容器内解析内部 302')
          }
        }
        forwardResponse(upstreamRes, res)
        if (REDIRECT_CODES.has(status)) {
          logger(`${status} ${url.pathname} -> ${String(upstreamRes.headers.location ?? '').slice(0, 200)}`)
        }
        return
      }
      throw new Error('内部跳转次数过多')
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 客户端断开时 Node 可能已发送 headers；这不是代理业务失败，不再写第二份响应。
      if (!res.headersSent && !res.destroyed) {
        logger(`代理失败：${url.pathname} ${message}`)
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Bad Gateway')
      }
      else if (!/headers sent/i.test(message)) {
        logger(`代理失败：${url.pathname} ${message}`)
      }
    }
  })
}

/** 当前代理实例，供配置变更时重启。 */
let currentServer = null
let currentConfig = null

/** 当前代理状态，供设置页展示。 */
export function strmProxyInfo() {
  const config = currentConfig ?? readStrmProxyConfig()
  const { host, port } = parseListen(config.listen)
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host
  return {
    ...config,
    running: currentServer !== null,
    url: `http://${displayHost}:${port}/d`,
    upstream: defaultUpstream(),
  }
}

/**
 * 启动或重启固定端口的 STRM 代理。
 *
 * 配置变更时会先关闭旧监听再绑定新 host/port；返回实际监听信息。
 *
 * @param {{listen?: string, upstream?: string, logger?: (message: string) => void}} [options]
 * @returns {Promise<ReturnType<typeof strmProxyInfo>>}
 */
export async function startStrmProxy(options = {}) {
  const saved = readStrmProxyConfig()
  const config = { listen: options.listen ?? saved.listen }
  const { host, port } = parseListen(config.listen)
  const logger = options.logger ?? log
  if (currentServer !== null) {
    const previous = currentServer
    currentServer = null
    await new Promise(resolve => previous.close(resolve))
  }
  const server = createStrmProxyServer({
    ...options,
    upstream: options.upstream ?? defaultUpstream(),
  })
  await new Promise((resolve, reject) => {
    function onError(error) {
      server.off('listening', onListening)
      reject(error)
    }
    function onListening() {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
  currentServer = server
  currentConfig = { ...config, enabled: true }
  writeStrmProxyConfig({ ...config, enabled: true })
  logger(`STRM 代理已启动：http://${host}:${port}/d`)
  return strmProxyInfo()
}

/** 关闭代理（进程退出时可选调用）。 */
export async function stopStrmProxy({ preserveEnabled = false } = {}) {
  if (currentServer !== null) {
    const server = currentServer
    currentServer = null
    await new Promise(resolve => server.close(resolve))
  }
  if (!preserveEnabled) {
    const config = readStrmProxyConfig()
    writeStrmProxyConfig({ ...config, enabled: false })
  }
}
