/**
 * strm 内容替换与 meta 标记的通用实现。
 *
 * 元数据增量同步、一次性全量修复以及后续任何维护脚本都必须走这里，
 * 避免三处各写一套「替换 + 生成 meta」逻辑。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'

/** meta 文件路径：文件名中必须带远端大小。 */
export function strmMetaPath(localPath, remoteSize) {
  return `${localPath}.${remoteSize}.meta`
}

/** 纯文本替换；from/to 为空时原样返回。 */
export function transformStrmText(text, from, to) {
  if (from === '' || to === '') return text
  return text.includes(from) ? text.split(from).join(to) : text
}

/** 清理某 strm 同目录下的全部旧 meta（只删空标记文件）。 */
export function removeStrmMetas(localPath) {
  const dir = dirname(localPath)
  const base = localPath.slice(dir.length + 1)
  try {
    for (const name of readdirNames(dir)) {
      if (name.startsWith(`${base}.`) && name.endsWith('.meta')) {
        rmSync(join(dir, name), { force: true })
      }
    }
  }
  catch {
    // 目录不存在或不可读时忽略
  }
}

/** 原子写入 strm，并生成指定远端大小的空 meta。 */
export function writeStrmFile(localPath, content, remoteSize, from = '', to = '') {
  const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content)
  const transformed = transformStrmText(text, from, to)
  mkdirSync(dirname(localPath), { recursive: true })
  removeStrmMetas(localPath)
  const temporary = `${localPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, transformed, { mode: 0o644 })
    renameSync(temporary, localPath)
    writeFileSync(strmMetaPath(localPath, remoteSize), '')
  }
  finally {
    rmSync(temporary, { force: true })
  }
  return { changed: transformed !== text, bytes: Buffer.byteLength(transformed) }
}

/** 就地修复一个本地 strm（用于全量脚本；不下载远端文件）。 */
export function repairLocalStrmFile(localPath, remoteSize, from, to) {
  if (!existsSync(localPath)) return { ok: false, reason: 'missing' }
  const before = readFileSync(localPath, 'utf8')
  const result = writeStrmFile(localPath, before, remoteSize, from, to)
  return { ok: true, changed: result.changed, bytes: result.bytes }
}

/**
 * 全量修复入口：按远端条目列表就地改写本地 strm。
 *
 * 元数据同步与一次性修复脚本共用；只处理本地已存在的 .strm，
 * 不下载缺失文件，避免全量修复变成隐式全量下载。
 *
 * @param {string} mediaBase 本地 xiaoya 根
 * @param {Array<{dir:string,name:string,remoteSize:number}>} entries 远端条目
 * @param {string} from 原前缀
 * @param {string} to 新前缀
 * @param {(progress:{done:number,total:number,changed:number,failed:number})=>void} [onProgress]
 * @param {AbortSignal|null} [signal]
 * @returns {{done:number,changed:number,missing:number,failed:number}}
 */
export function repairLocalStrmFiles(mediaBase, entries, from, to, onProgress, signal = null) {
  const strms = entries.filter(entry => entry.name.toLowerCase().endsWith('.strm'))
  let done = 0
  let changed = 0
  let missing = 0
  let failed = 0
  for (const entry of strms) {
    if (signal?.aborted) throw new Error('同步已停止')
    const localPath = join(mediaBase, entry.dir, entry.name.replace(/^\.\.?\//, '').replace(/^\//, ''))
    const rel = relative(mediaBase, localPath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      failed += 1
      continue
    }
    const result = repairLocalStrmFile(localPath, entry.remoteSize, from, to)
    if (!result.ok) missing += 1
    else if (result.changed) changed += 1
    if (result.ok) done += 1
    onProgress?.({ done, total: strms.length, changed, failed })
  }
  return { done, changed, missing, failed }
}

function readdirNames(dir) {
  try {
    return readdirSync(dir)
  }
  catch {
    return []
  }
}
