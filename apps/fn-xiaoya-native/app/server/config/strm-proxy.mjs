/**
 * STRM 播放代理配置。
 *
 * 默认只监听回环地址，避免无意中把代理暴露到局域网；
 * 需要其它设备上的飞牛影视访问时，用户显式改为 0.0.0.0 或 NAS 局域网 IP。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { stateDir } from '../paths.mjs'

const FILE = 'strm-proxy.json'
export const DEFAULT_STRM_PROXY = Object.freeze({
  host: '127.0.0.1',
  port: 5679,
  upstreamHost: '127.0.0.1',
  upstreamPort: 5678,
})

function path() {
  return join(stateDir, FILE)
}

export function readStrmProxyConfig() {
  try {
    const raw = JSON.parse(readFileSync(path(), 'utf8'))
    return {
      host: typeof raw?.host === 'string' && raw.host.trim() !== '' ? raw.host.trim() : DEFAULT_STRM_PROXY.host,
      port: Number.isInteger(raw?.port) ? raw.port : DEFAULT_STRM_PROXY.port,
      upstreamHost: typeof raw?.upstreamHost === 'string' && raw.upstreamHost.trim() !== ''
        ? raw.upstreamHost.trim()
        : DEFAULT_STRM_PROXY.upstreamHost,
      upstreamPort: Number.isInteger(raw?.upstreamPort) ? raw.upstreamPort : DEFAULT_STRM_PROXY.upstreamPort,
    }
  }
  catch {
    return { ...DEFAULT_STRM_PROXY }
  }
}

export function writeStrmProxyConfig(input = {}) {
  const host = typeof input.host === 'string' ? input.host.trim() : ''
  const port = Number(input.port)
  if (host === '' || !/^[a-zA-Z0-9.:-]+$/.test(host) || host.length > 255) {
    throw new Error('监听地址格式不正确')
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('监听端口必须是 1024-65535 的整数')
  }
  const upstreamHost = typeof input.upstreamHost === 'string' ? input.upstreamHost.trim() : ''
  const upstreamPort = Number(input.upstreamPort)
  if (upstreamHost === '' || !/^[a-zA-Z0-9.:-]+$/.test(upstreamHost) || upstreamHost.length > 255) {
    throw new Error('小雅服务地址格式不正确')
  }
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error('小雅服务端口必须是 1-65535 的整数')
  }
  const value = { host, port, upstreamHost, upstreamPort }
  mkdirSync(stateDir, { recursive: true })
  const target = path()
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(temporary, target)
  }
  finally {
    rmSync(temporary, { force: true })
  }
  return value
}
