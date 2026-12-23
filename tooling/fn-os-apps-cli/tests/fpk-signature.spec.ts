import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { assertFpkSigned } from '../src/commands/build.js'

const run = promisify(execFile)

/**
 * FPK 签名守卫：构建产物必须带 `META-INF/signature.json` 与
 * `META-INF/developer.crt`，缺一即失败。
 *
 * 用真实 tar 产物验证，不用桩——这道守卫的价值全在于它**会拦**。
 */
describe('assertFpkSigned', () => {
  const directories: string[] = []
  afterEach(async () => {
    await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  const makeFpk = async (entries: Record<string, string>): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'fn-os-apps-fpk-sign-'))
    directories.push(dir)
    for (const [name, content] of Object.entries(entries)) {
      const path = join(dir, name)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, content, 'utf8')
    }
    const fpk = join(dir, 'app.fpk')
    await run('tar', ['-czf', fpk, '-C', dir, ...Object.keys(entries)])
    return fpk
  }

  it('签名齐全时通过', async () => {
    const fpk = await makeFpk({
      'META-INF/signature.json': '{}',
      'META-INF/developer.crt': '-----BEGIN CERTIFICATE-----',
      'manifest': 'appname = demo\n',
    })
    await expect(assertFpkSigned(fpk)).resolves.toBeUndefined()
  })

  it('缺少 signature.json 时拒绝', async () => {
    const fpk = await makeFpk({
      'META-INF/developer.crt': '-----BEGIN CERTIFICATE-----',
      'manifest': 'appname = demo\n',
    })
    await expect(assertFpkSigned(fpk)).rejects.toThrow(/META-INF\/signature\.json/u)
  })

  it('缺少 developer.crt 时拒绝', async () => {
    const fpk = await makeFpk({
      'META-INF/signature.json': '{}',
      'manifest': 'appname = demo\n',
    })
    await expect(assertFpkSigned(fpk)).rejects.toThrow(/META-INF\/developer\.crt/u)
  })

  it('完全没有 META-INF（典型的未签名包）时拒绝', async () => {
    const fpk = await makeFpk({ 'manifest': 'appname = demo\n' })
    await expect(assertFpkSigned(fpk)).rejects.toThrow(/未签名/u)
  })

  it('文件不存在时报「无法读取」而不是静默通过', async () => {
    await expect(assertFpkSigned(join(tmpdir(), 'nope-does-not-exist.fpk'))).rejects.toThrow(/无法读取/u)
  })
})
