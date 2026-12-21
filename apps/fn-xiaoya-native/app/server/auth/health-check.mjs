/**
 * 网盘凭据有效性检测。
 *
 * 对应上游脚本的 `check_aliyunpan_refreshtoken` / `check_aliyunpan_opentoken` /
 * `check_115_cookie` / `check_quark_cookie` / `check_uc_cookie`：
 * 面板要能直接告诉用户「这个 Cookie 还有效吗」，而不是等小雅运行失败才发现。
 *
 * ## 为什么不轮询
 *
 * 这些检测都要打到网盘官方接口，频繁请求会被限流甚至风控；
 * 而且凭据的有效期通常以天/月计，没有必要持续盯着。
 * 因此只在进入授权页时查一次，由前端主动触发。
 *
 * ## 结果只读
 *
 * 除了阿里云盘会在刷新时回写新 token（与上游一致，避免 token 轮换后失效），
 * 其余检测不修改任何配置。
 */
import { readConfig, readSecret } from '../config/store.mjs'
import { readOpenTokenMode, TV_TOKEN_ENDPOINT } from './tv-token.mjs'

/** 上游 UA：部分接口对默认 UA 会直接拒绝 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 夸克专用 UA：与上游 QUARK_UA 一致，普通 UA 会被识别为非客户端 */
const QUARK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-bilibili-1.13 Safari/537.36 Channel/pckk_other_ch'

/** 单个检测的超时；进入页面时并发跑，过长会拖慢首屏 */
const TIMEOUT_MS = 12_000

/**
 * 检测结果。
 *
 * status 三态，避免把「网络不通」误报成「凭据失效」——
 * 前者用户不用改配置，后者必须重新授权。
 */
const OK = 'valid'
const BAD = 'invalid'
const UNKNOWN = 'unknown'

/** 取某个密钥的明文；未配置返回空串。 */
function secret(key) {
  const value = readSecret(key)
  return typeof value === 'string' ? value : ''
}

/**
 * 阿里云盘 Refresh Token。
 *
 * 与上游一致：换 token 成功即有效，并回写新值。
 * 回写很重要——阿里云的 refresh_token 会轮换，不回写会导致下次失效。
 *
 * @returns {Promise<{status: string, message: string, extra?: object}>} 检测结果
 */
async function checkRefreshToken() {
  const token = secret('refreshToken')
  if (token === '') {
    return { status: UNKNOWN, message: '未配置' }
  }

  try {
    const response = await fetch('https://auth.aliyundrive.com/v2/account/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA,
        Referer: 'https://www.aliyundrive.com/',
      },
      body: JSON.stringify({ refresh_token: token, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const payload = await response.json()

    const next = payload?.refresh_token
    if (typeof next === 'string' && next !== '') {
      // 与上游一致：把轮换后的 token 写回，否则下次就不再有效
      try {
        if (next !== token) {
          const { writeConfig } = await import('../config/store.mjs')
          writeConfig({ refreshToken: next }, { source: readConfig().secrets.refreshToken.source || '自动刷新' })
        }
      }
      catch {
        // 回写失败不影响「有效性」判断
      }
      return {
        status: OK,
        message: '有效',
        extra: {
          nickname: payload?.nick_name ?? null,
          vip: typeof payload?.vip_status === 'string' ? payload.vip_status : null,
        },
      }
    }

    return { status: BAD, message: payload?.message ?? '令牌已失效，请重新授权' }
  }
  catch (error) {
    // 网络问题不算失效
    return { status: UNKNOWN, message: `无法连接阿里云盘：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 把「容器视角」的地址换成「宿主视角」的等价地址。
 *
 * `open_tv_token_url.txt` 是给小雅容器读的，里面写的是 compose 服务名
 * （`aliyuntvtoken`）——容器能解析，宿主不能。面板的健康检查跑在宿主上，
 * 直接把服务名拿去请求会得到「无法连接」，让人误以为连接器坏了。
 *
 * 连接器端口绑定在宿主回环 127.0.0.1:34278，因此这里只替换主机名。
 *
 * @param {string} url 配置里的换取地址
 * @returns {string} 宿主可直接请求的地址
 */
export function hostProbeUrl(url) {
  if (typeof url !== 'string' || url === '') return ''
  return url.replace(/^https?:\/\/aliyuntvtoken(?=[:/]|$)/, 'http://127.0.0.1')
}

/**
 * 阿里云盘 Open Token。
 *
 * 经 `opentoken_url.txt` 指定的服务换取。与 Refresh Token 不同，
 * 这里没有轮换回写的必要（服务每次都返回可用的 refresh_token）。
 *
 * @returns {Promise<{status: string, message: string}>} 检测结果
 */
async function checkOpenToken() {
  const token = secret('openToken')
  if (token === '') {
    return { status: UNKNOWN, message: '未配置' }
  }

  /*
   * 换取地址优先级与上游一致：TV Token 连接器 > 通用 Open Token 服务。
   *
   * 小雅容器自己也是先看 open_tv_token_url.txt；面板用错地址会得出
   * 与容器不同的结论（面板说有效、容器刷新失败），所以这里必须对齐。
   */
  /*
   * 只有内置连接器地址才按 TV 通道探测。
   *
   * 关闭连接器后，应用会把 open_tv_token_url.txt 写成公共换取地址
   * （保留文件是为了让容器明确走公共链路）。如果拿 host 判断不够，
   * 会把公共地址也标成「TV 连接器」，结论就对不上了。
   */
  const configured = secret('tvTokenUrl')
  /*
   * 连接器地址随网络方式不同：hostmode 是 127.0.0.1:34278，bridge 是
   * 局域网 IP:34278；共同特征是 34278 端口 + /oauth/alipan/token 端点。
   */
  /*
   * TV 扫码模式：换取地址是 alipan-tv-token.pages.dev，不走 34278 连接器；
   * 必须按这个地址探测，否则面板会把刚扫好的 TV Token 判成失效。
   */
  const tvMode = readOpenTokenMode() === 'tv'
  const isTvEndpoint = tvMode || /:34278\/oauth\/alipan\/token|aliyuntvtoken/.test(configured)
  /*
   * 实际换取地址以容器读的文件为准：TV 扫码成功后可能写的是本地连接器
   * （公共 TV 服务在部分 NAS 上不可达），不能硬编码公共地址。
   */
  const configuredUrl = readConfig().values?.tvTokenUrl || TV_TOKEN_ENDPOINT
  const tvEndpoint = tvMode
    ? hostProbeUrl(configuredUrl)
    : (isTvEndpoint ? hostProbeUrl(configured) : '')
  const publicEndpoint = secret('opentokenUrl') || 'http://auth.xiaoya.pro/api/ali_open/refresh'

  if (tvEndpoint !== '') {
    const viaTv = await refreshOpenToken(tvEndpoint, token)
    if (viaTv.ok) return { status: OK, message: '有效（TV 连接器）' }

    /*
     * 内置连接器拒了这个 Token 时，补探公共换取服务。
     *
     * 标准 Open Token（auth.xiaoya.pro 换来）与 TV 端 Token 不是同一套，
     * 连接器可能不认；但容器里仍保留着一次可用的 access_token 或会在
     * 下次启动才刷新。面板此时若只报「已失效」，用户会以为整个授权坏了。
     * 所以这里把两边结果都探明：公共服务能用就说明凭据本身有效。
     */
    const viaPublic = await refreshOpenToken(publicEndpoint, token)
    if (viaPublic.ok) {
      return {
        status: OK,
        message: `有效；内置 TV 连接器未接受该 Token（${viaTv.message}），同步/播放回退公共换取服务`,
      }
    }
    return { status: BAD, message: `TV 连接器与公共换取服务均失败：${viaTv.message}` }
  }

  const result = await refreshOpenToken(publicEndpoint, token)
  return result.ok
    ? { status: OK, message: '有效' }
    : { status: BAD, message: result.message }
}

/**
 * 用 Open Token 换取新的 token。
 *
 * 两种服务的返回结构不同：
 * - 公共换取服务返回 `{ refresh_token, access_token }`；
 * - TV 连接器把 TV 端解密后的 JSON 原样透出，有时只有 `access_token`。
 * 所以「换到 access_token」也算成功，否则会把可用凭据判成失效。
 *
 * @param {string} endpoint 换取地址（宿主视角）
 * @param {string} token 当前 Open Token
 * @returns {Promise<{ok: boolean, message: string}>} 换取结果
 */
async function refreshOpenToken(endpoint, token) {
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ refresh_token: token, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const payload = await response.json().catch(() => null)
    const next = payload?.refresh_token
    const access = payload?.access_token
    if ((typeof next === 'string' && next !== '') || (typeof access === 'string' && access !== '')) {
      return { ok: true, message: '有效' }
    }
    const reason = payload?.message ?? payload?.error ?? `返回内容缺少 token（键：${Object.keys(payload ?? {}).join(',') || '空'}）`
    return { ok: false, message: String(reason).slice(0, 120) }
  }
  catch (error) {
    return { ok: false, message: `无法连接换取服务：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 用当前 Open Token 试一次连接器（宿主视角）。
 *
 * 供启动前决策使用：连接器能用就写内网地址，不能用就回退公共服务。
 *
 * @param {string} endpoint 容器视角的换取地址
 * @param {string} token 当前 Open Token
 * @returns {Promise<{ok: boolean, message: string}>} 探测结果
 */
export async function probeTvToken(endpoint, token) {
  return refreshOpenToken(hostProbeUrl(endpoint), token)
}

/**
 * 115 Cookie。
 *
 * 请求 `my.115.com/?ct=ajax&ac=nav`，响应里带 user_id 即有效；
 * 顺带取 vip 状态，让用户知道是普通还是会员。
 *
 * @returns {Promise<{status: string, message: string, extra?: object}>} 检测结果
 */
async function check115() {
  const cookie = secret('cookie115')
  if (cookie === '') {
    return { status: UNKNOWN, message: '未配置' }
  }

  try {
    const response = await fetch('https://my.115.com/?ct=ajax&ac=nav', {
      headers: {
        Cookie: cookie,
        'User-Agent': UA,
        Referer: 'https://115.com/',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await response.text()

    if (!text.includes('user_id')) {
      return { status: BAD, message: 'Cookie 已失效，请重新扫码或粘贴' }
    }

    // vip 字段：0 普通，其它为会员等级
    const vipMatch = /"vip":\s*"?(\d+)"?/.exec(text)
    const vip = vipMatch === null ? null : Number(vipMatch[1])
    return {
      status: OK,
      message: vip === null ? '有效' : (vip === 0 ? '有效（普通用户）' : '有效（VIP 用户）'),
      extra: { vip },
    }
  }
  catch (error) {
    return { status: UNKNOWN, message: `无法连接 115：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 夸克 Cookie。
 *
 * 上游按配置接口的 HTTP 状态判断：401 失效、200 有效。
 * 这里同样看状态码，再尝试取会员类型作为附加信息。
 *
 * @returns {Promise<{status: string, message: string, extra?: object}>} 检测结果
 */
async function checkQuark() {
  const cookie = secret('cookieQuark')
  if (cookie === '') {
    return { status: UNKNOWN, message: '未配置' }
  }

  const headers = {
    Cookie: cookie,
    'User-Agent': QUARK_UA,
    Referer: 'https://pan.quark.cn',
  }

  try {
    const response = await fetch('https://drive-pc.quark.cn/1/clouddrive/config?pr=ucpro&fr=pc&uc_param_str=', {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (response.status === 401) {
      return { status: BAD, message: 'Cookie 已失效，请重新粘贴' }
    }
    if (!response.ok) {
      return { status: UNKNOWN, message: `夸克返回 ${response.status}` }
    }

    // 会员类型只是附加信息，取不到不影响有效性判断
    let member = null
    try {
      const memberRes = await fetch(
        'https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc&uc_param_str=&fetch_subscribe=true&_ch=home&fetch_identity=true',
        { headers, signal: AbortSignal.timeout(TIMEOUT_MS) },
      )
      const memberJson = await memberRes.json()
      member = memberJson?.data?.member_type ?? null
    }
    catch {
      // 忽略：会员信息不是必需
    }

    const label = member === null
      ? '有效'
      : (member === 'NORMAL' ? '有效（普通用户）' : `有效（${member}）`)
    return { status: OK, message: label, extra: { memberType: member } }
  }
  catch (error) {
    return { status: UNKNOWN, message: `无法连接夸克：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * UC Cookie。
 *
 * UC 与夸克同源（同为 ucpro 体系），但接口域名不同，单独检测。
 *
 * @returns {Promise<{status: string, message: string}>} 检测结果
 */
async function checkUc() {
  const cookie = secret('cookieUc')
  if (cookie === '') {
    return { status: UNKNOWN, message: '未配置' }
  }

  try {
    // UC 的接口域名与夸克不同：drive-pc.uc.cn 不可用，实测 pc-api.uc.cn 才会返回 401/200
    const response = await fetch('https://pc-api.uc.cn/1/clouddrive/config?pr=ucpro&fr=pc&uc_param_str=', {
      headers: {
        Cookie: cookie,
        'User-Agent': UA,
        Referer: 'https://drive.uc.cn',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (response.status === 401) {
      return { status: BAD, message: 'Cookie 已失效，请重新粘贴' }
    }
    if (!response.ok) {
      return { status: UNKNOWN, message: `UC 返回 ${response.status}` }
    }
    return { status: OK, message: '有效' }
  }
  catch (error) {
    return { status: UNKNOWN, message: `无法连接 UC：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 一次性检测全部网盘凭据。
 *
 * 并发执行：串行 5 个检测最坏要等一分多钟，用户只会以为页面卡死。
 *
 * @returns {Promise<Record<string, {status: string, message: string, extra?: object}>>} 各网盘的检测结果
 */
export async function checkAllCredentials() {
  const [refreshToken, openToken, pan115, quark, uc] = await Promise.all([
    checkRefreshToken(),
    checkOpenToken(),
    check115(),
    checkQuark(),
    checkUc(),
  ])

  return { refreshToken, openToken, pan115, quark, uc }
}
