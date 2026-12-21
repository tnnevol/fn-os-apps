/**
 * 二维码状态 SSE。
 *
 * 扫码状态需要持续查询上游，但前端不应每隔几秒请求一次 REST 接口：
 * 会话过期后会产生大量 404，也容易在页面 keep-alive 时继续空转。
 * 这里由 SSE 连接内部按节奏查询，状态到达终态后停止，由前端关闭连接。
 */
import { createSession } from '../vendor/better-sse.mjs'
import { RAW_RESPONSE } from '../logs/stream.mjs'

/**
 * 建立二维码状态流。
 *
 * @param {object} ctx 路由上下文
 * @param {() => Promise<object>} poll 查询上游状态
 * @param {(result: object) => boolean} terminal 是否终态
 * @returns {Promise<symbol>} 已自行写响应
 */
export async function qrStatusSse({ req, res }, poll, terminal) {
  const session = await createSession(req, res)
  let stopped = false
  session.once('disconnected', () => {
    stopped = true
  })

  const tick = async () => {
    if (stopped) return
    let result
    try {
      result = await poll()
    }
    catch (error) {
      // 会话过期/服务端重启后，SSE 告知前端结束，而不是让前端继续 404
      result = {
        status: 'expired',
        message: error instanceof Error ? error.message : '授权会话已失效，请重新生成二维码',
      }
    }
    if (stopped) return
    try {
      session.push(result, 'snapshot')
    }
    catch {
      stopped = true
      return
    }
    if (terminal(result)) return
    setTimeout(() => { void tick() }, 2000)
  }

  void tick()
  return RAW_RESPONSE
}
