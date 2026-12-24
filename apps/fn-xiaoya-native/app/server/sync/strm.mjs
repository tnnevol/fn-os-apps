/**
 * strm 内容替换与 meta 标记的通用实现。
 *
 * 元数据增量同步、STRM 批量替换以及后续维护脚本统一走这里，
 * 避免多处各写一套「替换 + 生成 meta」逻辑。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile as readFileAsync, readdir as readdirAsync, rename as renameAsync, rm as rmAsync, stat as statAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'

/** meta 文件路径：文件名中带用于标记的大小。 */
export function strmMetaPath(localPath, size) {
  return `${localPath}.${size}.meta`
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

/** 原子写入文本；临时文件总是清理。 */
function writeTextAtomic(localPath, text) {
  const temporary = `${localPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, text, { mode: 0o644 })
    renameSync(temporary, localPath)
  }
  finally {
    rmSync(temporary, { force: true })
  }
}

/** 同步用：写入已替换的 strm，并生成指定远端大小的空 meta。 */
export async function writeStrmFile(localPath, content, remoteSize, from = '', to = '') {
  const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content)
  const transformed = transformStrmText(text, from, to)
  mkdirSync(dirname(localPath), { recursive: true })
  await removeStrmMetasAsync(localPath)
  await writeTextAtomicAsync(localPath, transformed)
  await writeFileAsync(strmMetaPath(localPath, remoteSize), '')
  return { changed: transformed !== text, bytes: Buffer.byteLength(transformed) }
}

/** 清理旧 meta 的异步版本，避免逐文件同步 readdir 阻塞事件循环。 */
async function removeStrmMetasAsync(localPath) {
  const dir = dirname(localPath)
  const base = localPath.slice(dir.length + 1)
  try {
    for (const name of await readdirAsync(dir)) {
      if (name.startsWith(`${base}.`) && name.endsWith('.meta')) {
        await rmAsync(join(dir, name), { force: true })
      }
    }
  }
  catch {
    // 目录不存在或不可读时忽略
  }
}

/** 异步原子写入文本。 */
async function writeTextAtomicAsync(localPath, text) {
  const temporary = `${localPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFileAsync(temporary, text, { mode: 0o644 })
    await renameAsync(temporary, localPath)
  }
  finally {
    await rmAsync(temporary, { force: true })
  }
}

/**
 * 批量替换单个本地 strm。
 *
 * 严格按用户预期：读取本地文件原始大小 → 先创建空 meta → 再替换内容。
 * 使用异步 fs API，避免每处理一个文件就阻塞 Node 事件循环。
 */
export async function replaceLocalStrmFile(localPath, from, to) {
  try {
    const originalSize = (await statAsync(localPath)).size
    await removeStrmMetasAsync(localPath)
    // 先创建 meta；内容是空的，后续不写入任何标记内容。
    await writeFileAsync(strmMetaPath(localPath, originalSize), '')
    const before = await readFileAsync(localPath, 'utf8')
    const after = transformStrmText(before, from, to)
    if (after !== before) await writeTextAtomicAsync(localPath, after)
    return { ok: true, changed: after !== before, originalSize, bytes: Buffer.byteLength(after) }
  }
  catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, reason: 'missing' }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 全量扫描本地 xiaoya 目录，替换所有 strm；不访问远端。
 *
 * @param {string} mediaBase 本地 xiaoya 根
 * @param {string} from 原前缀
 * @param {string} to 新前缀
 * @param {(progress:{done:number,total:number,changed:number,failed:number})=>void} [onProgress]
 * @param {AbortSignal|null} [signal]
 * @param {(result:{file:string,ok:boolean,changed?:boolean,originalSize?:number,reason?:string})=>void} [onFile]
 * @returns {{total:number,done:number,changed:number,failed:number}}
 */
export async function replaceLocalStrmFiles(mediaBase, from, to, onProgress, signal = null, onFile = null) {
  const total = await countStrmFiles(mediaBase, signal)
  let done = 0
  let changed = 0
  let failed = 0
  await visitStrmFiles(mediaBase, signal, async (file) => {
    if (signal?.aborted) throw new Error('替换已停止')
    const result = await replaceLocalStrmFile(file, from, to)
    if (result.ok) done += 1
    else failed += 1
    if (result.ok && result.changed) changed += 1
    onFile?.({ file: relative(mediaBase, file), ...result })
    onProgress?.({ done: done + failed, total, changed, failed })
    // 分批让出事件循环，页面才能收到进度/停止请求
    if ((done + failed) % 20 === 0) await new Promise(resolve => setImmediate(resolve))
  })
  return { total, done, changed, failed }
}

/** 递归统计 strm 数量，不保留文件路径，避免大媒体库占用数百 MB 内存。 */
async function countStrmFiles(mediaBase, signal) {
  let total = 0
  let visited = 0
  const walk = async (dir) => {
    if (signal?.aborted) return
    let names
    try {
      names = await readdirAsync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const item of names) {
      if (signal?.aborted) return
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        await walk(full)
      }
      else if (item.isFile() && item.name.toLowerCase().endsWith('.strm')) {
        total += 1
      }
      visited += 1
      if (visited % 200 === 0) await new Promise(resolve => setImmediate(resolve))
    }
  }
  await walk(mediaBase)
  return total
}

/** 递归访问 strm；回调完成后立即释放路径，不构建全量数组。 */
async function visitStrmFiles(mediaBase, signal, visit) {
  let visited = 0
  const walk = async (dir) => {
    if (signal?.aborted) return
    let names
    try {
      names = await readdirAsync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const item of names) {
      if (signal?.aborted) return
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        await walk(full)
      }
      else if (item.isFile() && item.name.toLowerCase().endsWith('.strm')) {
        await visit(full)
      }
      visited += 1
      if (visited % 200 === 0) await new Promise(resolve => setImmediate(resolve))
    }
  }
  await walk(mediaBase)
}

function readdirNames(dir) {
  try {
    return readdirSync(dir)
  }
  catch {
    return []
  }
}
