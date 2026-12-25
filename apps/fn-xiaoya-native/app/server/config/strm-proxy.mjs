/**
 * STRM 播放代理配置。
 *
 * 默认只监听回环地址，避免无意中把代理暴露到局域网；
 * 需要其它设备上的飞牛影视访问时，用户显式改为 0.0.0.0 或 NAS 局域网 IP。
 *
 * 上游 Xiaoya 地址由应用自动使用本机 5678，不在这里配置。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { stateDir } from '../paths.mjs'

const FILE = 'strm-proxy.json'
export const DEFAULT_STRM_PROXY = Object.freeze({ listen: '127.0.0.1:5679', enabled: false })

function path() {
  return join(stateDir, FILE)
}

/** 解析 host:port；支持 [IPv6]:port。 */
export function parseListen(value) {
  const text = String(value ?? '').trim()
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(text)
  if (match === null) throw new Error('监听地址格式应为 host:port')
  const host = match[1].replace(/^\[|\]$/g, '')
  const port = Number(match[2])
  if (host === '' || !/^[a-zA-Z0-9.:-]+$/.test(host) || host.length > 255) {
    throw new Error('监听地址格式不正确')
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('监听端口必须是 1024-65535 的整数')
  }
  return { host, port }
}

export function readStrmProxyConfig() {
  try {
    const raw = JSON.parse(readFileSync(path(), 'utf8'))
    // 兼容旧版 {host, port} 配置。
    const listen = typeof raw?.listen === 'string' && raw.listen.trim() !== ''
      ? raw.listen.trim()
      : `${raw?.host ?? '127.0.0.1'}:${raw?.port ?? 5679}`
    parseListen(listen)
    return { listen, enabled: raw?.enabled === true }
  }
  catch {
    return { ...DEFAULT_STRM_PROXY }
  }
}

export function writeStrmProxyConfig(input = {}) {
  const listen = typeof input.listen === 'string' ? input.listen.trim() : ''
  parseListen(listen)
  const previous = readStrmProxyConfig()
  const value = {
    listen,
    // 只改监听地址时保留原有启停状态；显式传入 enabled 才覆盖。
    enabled: typeof input.enabled === 'boolean' ? input.enabled : previous.enabled,
  }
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
