/**
 * 应用日志分片与保留策略。
 *
 * 使用 file-stream-rotator（MIT，无运行时依赖）负责按天/按大小分片和
 * 清理旧分片；当前日志通过 server.log 符号链接保持固定读取路径。
 * 生命周期脚本仍可直接追加 server.log，Node 日志写入统一走该流。
 */
import { createRequire } from 'node:module'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pkgVar, stateDir } from '../paths.mjs'

const require = createRequire(import.meta.url)
const { getStream } = require('../vendor/file-stream-rotator')

/** 可选的日志保留天数：0 表示不清除。 */
export const LOG_RETENTION_OPTIONS = [0, 3, 7, 30]
const DEFAULT_RETENTION = 7
const RETENTION_FILE = 'log-retention.json'
const AUDIT_FILE = 'server-log-audit.json'
const MAX_SHARD_SIZE = '20M'

let rotator = null
let rotationReady = false

function retentionPath() {
  return join(stateDir, RETENTION_FILE)
}

/** 读取日志保留天数。 */
export function readLogRetention() {
  try {
    const data = JSON.parse(readFile(retentionPath()))
    const days = Number(data?.days)
    if (LOG_RETENTION_OPTIONS.includes(days)) return days
  }
  catch {
    // 未配置或损坏时使用默认值
  }
  return DEFAULT_RETENTION
}

/** 写入日志保留天数，并重建分片流。 */
export function writeLogRetention(value) {
  const days = Number(value)
  if (!Number.isInteger(days) || !LOG_RETENTION_OPTIONS.includes(days)) {
    throw new Error('日志保留天数只能是 0、3、7、30')
  }
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(retentionPath(), JSON.stringify({ days }), { mode: 0o600 })
  restartRotator()
  pruneOldLogs(days)
  return { days }
}

function readFile(path) {
  return require('node:fs').readFileSync(path, 'utf8')
}

function formatDate(date) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 旧版本直接写 server.log 普通文件；首次启用分片时把它归档，
 * 避免 file-stream-rotator 因同名普通文件无法创建符号链接。
 */
function migrateLegacyLog() {
  const current = join(pkgVar, 'server.log')
  if (!existsSync(current)) return
  try {
    if (lstatSync(current).isSymbolicLink()) return
    if (!statSync(current).isFile()) return
    // 不要占用 file-stream-rotator 的 server-YYYY-MM-DD.log 命名，否则
    // 当天分片会被当成已存在，活动日志落到 .0 空文件，旧日志在 UI 中不可见。
    const day = formatDate(statSync(current).mtime)
    let archive = join(pkgVar, `server-${day}-legacy.log`)
    if (existsSync(archive)) archive = join(pkgVar, `server-${day}-legacy-${Date.now()}.log`)
    renameSync(current, archive)
  }
  catch {
    // 迁移失败不阻断主流程，后续 append 仍会尝试
  }
}

function createRotator() {
  migrateLegacyLog()
  const days = readLogRetention()
  const options = {
    filename: join(pkgVar, 'server-%DATE%.log'),
    frequency: 'daily',
    date_format: 'YYYY-MM-DD',
    size: MAX_SHARD_SIZE,
    audit_file: join(pkgVar, AUDIT_FILE),
    create_symlink: true,
    symlink_name: 'server.log',
    file_options: { flags: 'a', mode: 0o644 },
  }
  if (days > 0) options.max_logs = `${days}d`
  const stream = getStream(options)
  /*
   * file-stream-rotator 把底层 fs WriteStream 的 error 事件直接转发到
   * 自身；如果没有 error listener，轮转/删除竞态会变成未捕获异常并让
   * Node 进程退出（ERR_STREAM_DESTROYED）。这里必须消费错误，下一次
   * 写日志时重新创建流。
   */
  stream.on('error', (error) => {
    console.error('[fn-xiaoya-native] 应用日志流错误，将重建：', error)
    try {
      stream.destroy?.()
    }
    catch {
      // 流已经销毁时忽略
    }
    if (rotator === stream) {
      rotator = null
      rotationReady = false
    }
  })
  return stream
}

/** 启动/重建分片流。 */
export function ensureLogRotator() {
  if (rotationReady && rotator !== null) return rotator
  rotator = createRotator()
  rotationReady = true
  pruneOldLogs(readLogRetention())
  return rotator
}

/** 配置变化后重建流，立即应用新的保留策略。 */
export function restartRotator() {
  try {
    rotator?.end?.()
  }
  catch {
    // 旧流关闭失败不影响新流启动
  }
  rotator = null
  rotationReady = false
  ensureLogRotator()
}

/** 清理超出保留期的 server-YYYY-MM-DD*.log 分片。 */
export function pruneOldLogs(days = readLogRetention()) {
  if (days <= 0) return
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  try {
    for (const name of readdirSync(pkgVar)) {
      if (!/^server-(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}-legacy)(?:[^/]*)\.log(?:\.\d+)?$/.test(name)) continue
      const path = join(pkgVar, name)
      try {
        if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true })
      }
      catch {
        // 单个分片删除失败不阻断其它分片
      }
    }
  }
  catch {
    // 目录不可读时忽略
  }
}

/** 写入分片日志；失败时退回普通追加，保证业务日志不丢。 */
export function writeAppLogLine(line) {
  try {
    const stream = ensureLogRotator()
    stream.write(line)
    return true
  }
  catch {
    return false
  }
}
