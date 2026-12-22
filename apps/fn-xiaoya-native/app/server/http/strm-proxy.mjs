/**
 * STRM 直链代理。
 *
 * 飞牛影视会在 strm 地址上追加播放参数；如果直接把 strm 指向小雅 5678，
 * 某些客户端会把参数拼到 302 后的 CDN 地址上，导致播放失败。
 * 这里提供固定端口的 /d/* 反向代理：只转发到本机小雅，丢弃客户端追加的
 * query，由小雅重新生成干净的 115 CDN 302。
 */
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { appendAppLog } from '../logs/app-log.mjs'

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

function defaultUpstream() {
  return process.env.XIAOYA_ALIST_UPSTREAM ?? 'http://127.0.0.1:5678'
}

function log(message) {
  appendAppLog(message, 'strm-proxy')
}

/**
 * 创建代理服务器（可注入上游，便于测试）。
 *
 * @param {{upstream?: string, logger?: (message: string) => void}} [options]
 * @returns {import('node:http').Server}
 */
export function createStrmProxyServer(options = {}) {
  const upstreamBase = options.upstream ?? defaultUpstream()
  const logger = options.logger ?? log

  return createHttpServer((req, res) => {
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
    const target = new URL(`${upstreamBase}${url.pathname}`)
    const headers = { host: target.host }
    for (const key of ['range', 'accept', 'accept-language', 'user-agent', 'if-range']) {
      const value = req.headers[key]
      if (value !== undefined) headers[key] = value
    }
    if (url.search !== '') logger(`丢弃播放器参数并转发：${url.pathname}${url.search}`)

    const upstream = httpRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: req.method,
        headers,
        timeout: 30_000,
      },
      (upstreamRes) => {
        const outHeaders = {}
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined || HOP_BY_HOP.has(key)) continue
          outHeaders[key] = value
        }
        // 302 的 Location 可能是相对路径；补成绝对地址方便播放器跟随。
        const location = outHeaders.location
        if (typeof location === 'string' && location.startsWith('/')) {
          outHeaders.location = new URL(location, upstreamBase).toString()
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
        if (upstreamRes.statusCode === 302 || upstreamRes.statusCode === 301) {
          logger(`${upstreamRes.statusCode} ${url.pathname} -> ${String(outHeaders.location ?? '').slice(0, 180)}`)
        }
      },
    )
    upstream.on('timeout', () => upstream.destroy(new Error('小雅服务响应超时')))
    upstream.on('error', (error) => {
      logger(`代理失败：${url.pathname} ${error.message}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Bad Gateway')
      }
    })
    req.pipe(upstream)
  })
}

/**
 * 启动固定端口的 STRM 代理。
 *
 * @param {{port?: number, host?: string, upstream?: string, logger?: (message: string) => void}} [options]
 * @returns {import('node:http').Server}
 */
export function startStrmProxy(options = {}) {
  const port = Number(options.port ?? process.env.XIAOYA_STRM_PROXY_PORT ?? 5679)
  const host = options.host ?? '0.0.0.0'
  const server = createStrmProxyServer(options)
  server.on('error', (error) => {
    log(`STRM 代理启动失败：${error.message}`)
  })
  server.listen(port, host, () => {
    log(`STRM 代理已启动：http://${host}:${port}/d`)
  })
  return server
}
