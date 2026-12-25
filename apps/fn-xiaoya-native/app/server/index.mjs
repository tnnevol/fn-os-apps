/**
 * 应用入口。
 *
 * 两种监听形态：
 * - 生产：飞牛统一网关把 `/app/fn-xiaoya-native` 的请求转发到 `${TRIM_APPDEST}/app.sock`；
 * - 开发：直接监听 TCP 端口，前端 Vite 代理到它，不需要任何飞牛环境变量。
 */
import { chmodSync, existsSync, rmSync } from 'node:fs'
import { createApp, createRouter } from './http/server.mjs'
import { serveStatic } from './http/static.mjs'
import { registerRoutes } from './routes/index.mjs'
import { ensureDirs, gatewaySocket, isDev } from './paths.mjs'
import { loadTasks } from './tasks/engine.mjs'
import { recoverInterruptedSync } from './sync/task.mjs'
import { startExistingContainers, stopExistingContainers } from './docker/manager.mjs'
import { ensureLogRotator } from './logs/rotation.mjs'
import { startStrmProxy } from './http/strm-proxy.mjs'
import { startScheduler, stopScheduler } from './schedule/runner.mjs'
import { readStrmProxyConfig } from './config/strm-proxy.mjs'

/** 启动服务。 */
async function main() {
  ensureDirs()
  try {
    // 启动即建立分片流，确保生命周期日志也从 server.log 符号链接写入
    ensureLogRotator()
  }
  catch (error) {
    console.error('[fn-xiaoya-native] 应用日志分片初始化失败：', error)
  }
  // 恢复上次的任务列表：运行中的任务会被标成中断，避免面板显示假状态
  loadTasks()
  // 同步任务状态同样自愈：上次进程退出时可能留下 running
  recoverInterruptedSync()
  // 启动进程内定时调度器（幂等，避免多个 setInterval 重复触发）
  startScheduler()
  // 普通重启/升级后按用户期望清单恢复已存在的容器；不创建新容器。
  try {
    await startExistingContainers()
  }
  catch (error) {
    console.error('[fn-xiaoya-native] 恢复已有容器失败：', error)
  }
  // STRM 代理是可选的进程内服务；上次显式启动过则随应用恢复。
  if (readStrmProxyConfig().enabled) {
    try {
      await startStrmProxy()
    }
    catch (error) {
      console.error('[fn-xiaoya-native] 恢复 STRM 代理失败：', error)
    }
  }

  const router = createRouter()
  registerRoutes(router)
  const app = createApp({ router, staticHandler: serveStatic })

  if (isDev) {
    const port = Number(process.env.XIAOYA_PORT ?? 5274)
    const host = process.env.XIAOYA_HOST ?? '127.0.0.1'
    app.listen(port, host, () => {
      console.log(`[fn-xiaoya-native] 开发模式已启动：http://${host}:${port}`)
      console.log(`[fn-xiaoya-native] 数据目录：${process.env.XIAOYA_DATA_DIR ?? '(默认 ~/.fn-xiaoya-native)'}`)
    })
    return
  }

  // 生产：清理上一轮遗留的 socket 文件，否则 listen 会因地址被占用失败
  if (existsSync(gatewaySocket)) rmSync(gatewaySocket, { force: true })
  app.listen(gatewaySocket, () => {
    // 只允许属主访问：套接字由网关进程转发，不应被同机其它用户直接连
    chmodSync(gatewaySocket, 0o600)
    console.log(`[fn-xiaoya-native] 已监听网关套接字：${gatewaySocket}`)
  })
}

let stopping = false

/** FPK 应用停止：停掉本项目所有已运行容器后退出 Node。 */
async function shutdown(signal) {
  if (stopping) return
  stopping = true
  stopScheduler()
  console.log(`[fn-xiaoya-native] 收到 ${signal}，停止所有容器...`)
  try {
    await stopExistingContainers()
  }
  catch (error) {
    console.error('[fn-xiaoya-native] 停止容器失败：', error)
  }
  process.exit(0)
}

if (!isDev) {
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((error) => {
  console.error('[fn-xiaoya-native] 启动失败：', error)
  process.exit(1)
})
