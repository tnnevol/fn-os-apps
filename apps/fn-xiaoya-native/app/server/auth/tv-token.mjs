/**
 * 阿里云盘 TV Token 扫码授权。
 *
 * 为什么需要它：`阿里云盘2 / 115 转存`（AliyundriveShare2Pan115）用的是
 * 阿里云盘 Open API 的写权限，而小雅默认从公共桥（auth.xiaoya.pro）
 * 换到的 Open Token 不被这条链路接受，容器启动即报
 * `AccessTokenInvalid: ErrValidateTokenFailed`，115 秒传随之失败。
 *
 * 上游脚本的做法是用 `aliyuntvtoken/alitoken2.py` 走一遍 TV 端扫码，
 * 把拿到的 refresh token 写进 `myopentoken.txt`，并把
 * `open_tv_token_url.txt` 指向 `https://alipan-tv-token.pages.dev/refresh`。
 * 这里按同样的公开接口顺序复现，不依赖 Python 与 qrcode 库：
 * - 二维码内容交给前端 QrCanvas 渲染；
 * - 会话放内存表，带过期清理；
 * - token 解密在服务端完成，refresh token 不回传前端。
 */
import { createDecipheriv, createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { badRequest, notFound, serverError } from '../http/respond.mjs'
import { configDir } from '../paths.mjs'
import { recordCredentialSource } from '../config/store.mjs'

/** 会话有效期：与网盘授权页其它二维码一致。 */
const SESSION_TTL_MS = 5 * 60 * 1000

/** TV Token 换取地址：写入后小雅会改从这里刷新 Open Token。 */
export const TV_TOKEN_ENDPOINT = 'https://alipan-tv-token.pages.dev/refresh'

/** 写入配置文件，标记当前 Open Token 来源为 TV 扫码。 */
const MODE_FILE = 'open_token_mode.txt'

/** 扫码会话：id → 会话。 */
const sessions = new Map()

/** 过期会话清理。 */
const sweeper = setInterval(() => {
  const now = Date.now()
  for (const [id, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(id)
  }
}, 60_000)
sweeper.unref?.()

/** 上游 TV 端接口使用的固定请求头。 */
const TV_HEADERS = {
  token: '6733b42e28cdba32',
  'User-Agent':
    'Mozilla/5.0 (Linux; U; Android 9; zh-cn; SM-S908E Build/TP1A.220624.014) AppleWebKit/533.1 (KHTML, like Gecko) Mobile Safari/533.1',
  Host: 'api.extscreen.com',
}

/**
 * 读取当前 Open Token 来源。
 *
 * @returns {'tv'|'bridge'} tv 表示 TV 扫码写入
 */
export function readOpenTokenMode() {
  try {
    return readFileSync(join(configDir, MODE_FILE), 'utf8').trim() === 'tv' ? 'tv' : 'bridge'
  }
  catch {
    return 'bridge'
  }
}

/**
 * 写入 Open Token 来源标记。
 *
 * @param {'tv'|'bridge'} mode 来源
 */
export function writeOpenTokenMode(mode) {
  mkdirSync(configDir, { recursive: true })
  if (mode === 'tv') {
    writeFileSync(join(configDir, MODE_FILE), 'tv\n', { mode: 0o600 })
  }
  else {
    rmSync(join(configDir, MODE_FILE), { force: true })
  }
}

/* ── 上游接口封装 ─────────────────────────────────────── */

/** 带超时的 fetch，统一转成可读错误。 */
async function safeFetch(url, options = {}, timeoutMs = 15_000) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
  }
  catch (error) {
    throw serverError(
      `无法连接 TV Token 服务：${error instanceof Error ? error.message : String(error)}`,
      '请确认飞牛设备可访问 api.extscreen.com 与 openapi.alipan.com 后重试',
    )
  }
}

/** 生成一次性的设备参数（与 TV 端一致）。 */
function buildParams(timestamp) {
  return {
    akv: '2.8.1496',
    apv: '1.3.8',
    b: 'samsung',
    d: randomUUID().replace(/-/g, ''),
    m: 'SM-S908E',
    mac: '',
    n: 'SM-S908E',
    t: String(timestamp),
    wifiMac: String(Math.floor(10 ** 11 + Math.random() * (10 ** 12 - 10 ** 11))),
  }
}

/**
 * 上游的密钥变换。
 *
 * 逐字符做 `abs(ord(c) - timestamp % 127 - 1)`，小于 33 时加 33 保证可打印，
 * 最后对拼接结果取 MD5 作为 AES-256 密钥（32 位 ASCII）。
 *
 * @param {string[]} chars 参数字符
 * @param {string} modifier 时间戳
 * @returns {string} 变换后的字符串
 */
function transformChars(chars, modifier) {
  const unique = [...new Set(chars)]
  const numeric = Number(modifier.slice(7))
  return unique
    .map((char) => {
      const value = Math.abs(char.charCodeAt(0) - (numeric % 127) - 1)
      return String.fromCharCode(value < 33 ? value + 33 : value)
    })
    .join('')
}

/** 计算请求签名头（所有参数按 key 排序拼接后变换）。 */
function signParams(params) {
  const sortedKeys = Object.keys(params).filter(key => key !== 't').sort()
  const concatenated = sortedKeys.map(key => params[key]).join('')
  return createHash('md5').update(transformChars(concatenated.split(''), params.t)).digest('hex')
}

/** 构造上游要求的表单与请求头。 */
function buildRequest(params) {
  return {
    body: new URLSearchParams(params),
    headers: {
      ...TV_HEADERS,
      ...params,
    },
  }
}

/** 解密上游返回的 token 密文。 */
function decryptToken(ciphertext, iv, params) {
  const key = signParams(params)
  const decipher = createDecipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), Buffer.from(iv, 'hex'))
  const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()])
  return plain.toString('utf8')
}

/* ── 会话 ─────────────────────────────────────────────── */

/**
 * 生成 TV Token 扫码会话。
 *
 * @returns {Promise<{sessionId: string, qrContent: string, expiresIn: number}>} 会话与二维码内容
 */
export async function createTvTokenQr() {
  const timestampResponse = await safeFetch('http://api.extscreen.com/timestamp')
  const timestampPayload = await timestampResponse.json().catch(() => null)
  const timestamp = timestampPayload?.data?.timestamp
  if (timestamp === undefined) {
    throw serverError('TV Token 服务未返回时间戳', '请稍后重试；若持续失败，可能是上游接口变更')
  }

  const params = buildParams(timestamp)
  const request = buildRequest({
    scopes: 'user:base,file:all:read,file:all:write',
    width: '500',
    height: '500',
  })
  const qrResponse = await safeFetch('http://api.extscreen.com/aliyundrive/qrcode', {
    method: 'POST',
    headers: { ...request.headers, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: request.body,
  })
  const qrPayload = await qrResponse.json().catch(() => null)
  const sid = qrPayload?.data?.sid
  if (typeof sid !== 'string' || sid === '') {
    throw serverError('TV Token 服务未返回二维码', '请稍后重试；若持续失败，可能是上游接口变更')
  }

  const id = randomUUID()
  sessions.set(id, {
    id,
    sid,
    params,
    createdAt: Date.now(),
    status: 'waiting',
  })

  return {
    sessionId: id,
    qrContent: `https://www.aliyundrive.com/o/oauth/authorize?sid=${sid}`,
    expiresIn: Math.floor(SESSION_TTL_MS / 1000),
  }
}

/**
 * 查询扫码结果。
 *
 * 扫码成功后写入 `myopentoken.txt` 与 `open_tv_token_url.txt`，
 * 返回 success；refresh token 本身不回传前端。
 *
 * @param {string} id 会话 id
 * @returns {Promise<{status: string, message: string}>} 状态
 */
export async function pollTvTokenQr(id) {
  const session = sessions.get(id)
  if (session === undefined) throw notFound('扫码会话不存在或已过期', '请重新生成二维码')

  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    sessions.delete(id)
    return { status: 'expired', message: '二维码已过期，请重新生成' }
  }

  const statusResponse = await safeFetch(
    `https://openapi.alipan.com/oauth/qrcode/${encodeURIComponent(session.sid)}/status`,
    {},
    10_000,
  )
  const payload = await statusResponse.json().catch(() => null)
  const status = payload?.status

  if (status === 'WaitLogin') return { status: 'waiting', message: '等待扫码' }
  if (status === 'QRCodeExpired') {
    sessions.delete(id)
    return { status: 'expired', message: '二维码已过期，请重新生成' }
  }
  if (status === 'QRCodeCanceled') {
    sessions.delete(id)
    return { status: 'cancelled', message: '已在手机上取消授权' }
  }
  if (status !== 'LoginSuccess') {
    return { status: 'waiting', message: '等待扫码' }
  }

  const authCode = payload?.authCode
  if (typeof authCode !== 'string' || authCode === '') {
    throw serverError('扫码成功但未拿到授权码', '请重新生成二维码后再试')
  }

  /*
   * 关键：token 请求头必须复用生成二维码时的同一套设备参数。
   *
   * 上游用这些参数（按 key 排序后去掉 t）派生 AES 密钥，服务端靠它
   * 验签并加密返回。之前这里只传了 { code }，t/d/wifiMac 全丢，
   * 服务端认为请求非法，返回体没有 data，前端只看到「未返回令牌」。
   */
  const tokenParams = { ...session.params }
  const exchange = buildTokenExchangeRequest(tokenParams, authCode)
  const tokenResponse = await safeFetch('http://api.extscreen.com/aliyundrive/v3/token', {
    method: 'POST',
    headers: exchange.headers,
    body: exchange.body,
  })
  const tokenPayload = await tokenResponse.json().catch(() => null)
  const ciphertext = tokenPayload?.data?.ciphertext
  const iv = tokenPayload?.data?.iv
  if (typeof ciphertext !== 'string' || typeof iv !== 'string') {
    // 把上游的真实原因带出来，不再让用户只看到一句「未返回令牌」
    const reason = tokenPayload?.message ?? tokenPayload?.msg ?? JSON.stringify(tokenPayload ?? {}).slice(0, 200)
    throw serverError(
      `TV Token 服务未返回令牌（${reason}）`,
      '请重新生成二维码后再试；若持续失败，可能是上游接口变更',
    )
  }

  const decrypted = decryptToken(ciphertext, iv, tokenParams)
  let refreshToken = ''
  try {
    refreshToken = JSON.parse(decrypted)?.refresh_token ?? ''
  }
  catch {
    throw serverError('TV Token 解密失败', '上游返回格式可能已变更，请反馈日志')
  }
  if (typeof refreshToken !== 'string' || refreshToken === '') {
    throw badRequest('TV Token 缺少 refresh_token', '请重新扫码')
  }

  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'myopentoken.txt'), refreshToken, { mode: 0o600 })
  recordCredentialSource('openToken', 'TV Token 扫码')
  writeFileSync(join(configDir, 'open_tv_token_url.txt'), `${TV_TOKEN_ENDPOINT}\n`, { mode: 0o644 })
  writeOpenTokenMode('tv')
  sessions.delete(id)

  return { status: 'success', message: 'TV Token 已写入，正在重启小雅使配置生效' }
}

/**
 * 构造换取令牌的请求。
 *
 * 设备参数必须原样复用：服务端用它们派生密钥并验签，缺一个就会
 * 返回没有 data 的错误响应。单独拆出来便于测试与排查。
 *
 * @param {Record<string, string>} params 二维码阶段保存的设备参数
 * @param {string} code 扫码得到的 authCode
 * @returns {{headers: Record<string, string>, body: URLSearchParams}} 请求头与表单
 */
export function buildTokenExchangeRequest(params, code) {
  return {
    headers: {
      ...TV_HEADERS,
      ...params,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ code }),
  }
}

/** 供测试：清空会话。 */
export function resetTvTokenSessions() {
  sessions.clear()
}
