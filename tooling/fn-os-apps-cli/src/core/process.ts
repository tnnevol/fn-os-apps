import { execFile, spawn } from 'node:child_process'

export function runCommand(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', code => {
      if (code === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 'unknown'}`))
    })
  })
}

/**
 * 捕获命令的 stdout，用于读取打包产物清单这类需要回读结果的小查询。
 *
 * 失败返回 `undefined` 而不是抛错：调用方通常需要把「读不到」转换成
 * 带有具体产物路径和原因的构建错误。
 */
export function captureCommandOutput(command: string, args: string[], cwd: string): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(command, args, { cwd }, (error, stdout) => {
      resolve(error === null ? stdout : undefined)
    })
  })
}
