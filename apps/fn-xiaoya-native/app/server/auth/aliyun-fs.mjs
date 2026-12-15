/**
 * 阿里云盘目录浏览。
 *
 * 用途：让用户可视化选择「转存目录」，把它对应的 folder id 写入
 * temp_transfer_folder_id.txt。之前这个值要手工粘贴 40 位十六进制串，
 * 既难获取又容易抄错。
 *
 * ## 必须用资源库（resource drive）
 *
 * 小雅转存走的是阿里云盘「资源库」，容器内读取 folder id 后也用资源库
 * 的 drive_id 去访问。如果面板列出的是默认盘（备份盘）的目录，用户
 * 选中的 id 在资源库里并不存在，容器日志会报
 * `获取新 file_id 失败：NotFound.ParentFileId`，随后 `/d/` 下载被重定向
 * 到一个异常提示图——看起来像「元数据下载坏了」，实际是盘选错了。
 *
 * 上游 get_folder_id.py 的做法是先取 `resource_drive_id` 再列目录，
 * 这里保持一致，并把 folder_type.txt 写成 `r`。
 *
 * ## 为什么需要签名
 *
 * 新版阿里云盘接口（`api.alipan.com`）在 Refresh Token 之外还要求请求级
 * 签名，否则一律返回 AccessTokenInvalid。OpenList 的 `drivers/aliyundrive`
 * 实现里签名是强制的——这也是最初直接调 `adrive/v3/file/list` 失败的原因
 * （端点本身也不对：正确路径是 `v2/file/list`）。
 *
 * 签名细节见 aliyun-sign.mjs。
 *
 * ## 安全边界
 *
 * access_token 与签名私钥都只在服务端内存里持有，不落盘、不下发前端；
 * 前端只拿到「目录名 + file_id」。
 */
import { badRequest } from '../http/respond.mjs'
import { readSecret } from '../config/store.mjs'
import { ensureSession, signHeaders } from './aliyun-sign.mjs'

/** 换 access_token 的端点（与 OpenList 一致） */
const TOKEN_URL = 'https://auth.alipan.com/v2/account/token'

/** 目录列表端点（v2，需要签名） */
const LIST_URL = 'https://api.alipan.com/v2/file/list'

/** 新建目录端点 */
const CREATE_URL = 'https://api.alipan.com/adrive/v2/file/createWithFolders'

/** 用户信息端点，用于取 user_id 与 drive_id */
const USER_URL = 'https://api.alipan.com/v2/user/get'

/** 上游请求超时 */
const FETCH_TIMEOUT_MS = 15_000

/** access_token 缓存时长：有效期通常 2 小时，保守取 50 分钟。 */
const TOKEN_TTL_MS = 50 * 60 * 1000

/** 缓存键是 refresh_token：用户换账号后旧 token 自然失效。 */
let tokenCache = null

/** UA 与 canary 与 OpenList 保持一致，服务端会按客户端类型分流。 */
const COMMON_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'Mozilla/5.0 (compatible; fn-xiaoya-native)',
  'X-Canary': 'client=Android,app=adrive,version=v4.1.0',
}

/**
 * 用 Refresh Token 换 access_token 并补齐 userId / driveId。
 *
 * @returns {Promise<{token: string, userId: string, driveId: string}>} 会话信息
 */
async function accessToken() {
  const refreshToken = readSecret('refreshToken')
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    throw badRequest(
      '尚未配置阿里云盘 Refresh Token',
      '请先在「账号配置 → 网盘授权」完成扫码或粘贴',
    )
  }

  if (tokenCache !== null && tokenCache.refreshToken === refreshToken && Date.now() - tokenCache.at < TOKEN_TTL_MS) {
    return tokenCache.session
  }

  let payload
  try {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: COMMON_HEADERS,
      body: JSON.stringify({ refresh_token: refreshToken, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    payload = await response.json()
  }
  catch (error) {
    throw badRequest(
      `无法连接阿里云盘：${error instanceof Error ? error.message : String(error)}`,
      '请检查 NAS 的网络连接',
    )
  }

  const token = payload?.access_token
  const userId = payload?.user_id
  if (typeof token !== 'string' || token === '' || typeof userId !== 'string' || userId === '') {
    throw badRequest(
      `刷新令牌失败：${payload?.message ?? payload?.code ?? '未知原因'}`,
      'Refresh Token 可能已失效，请重新授权',
    )
  }

  const driveId = typeof payload?.default_drive_id === 'string' ? payload.default_drive_id : ''
  const tokenResourceDrive = typeof payload?.resource_drive_id === 'string' ? payload.resource_drive_id : ''
  const session = { token, userId, driveId, resourceDriveId: tokenResourceDrive }

  // 会话（上报公钥）是签名生效的前提，放在拿到 userId 之后
  await ensureSession(userId, refreshToken)

  // drive_id 缺失时补一次：少数响应不带 default_drive_id
  const driveInfo = await fetchDriveIds(session)
  if (driveId === '') session.driveId = driveInfo.defaultDriveId
  session.resourceDriveId = driveInfo.resourceDriveId
  session.driveDebug = driveInfo.debug

  tokenCache = { refreshToken, session, at: Date.now() }
  return session
}

/**
 * 取默认盘与资源库的 drive_id。
 *
 * 默认盘（备份盘）用于普通文件浏览；资源库才是小雅转存目录所在。
 * 两个字段都在同一个 `v2/user/get` 响应里，一次请求取回。
 *
 * @param {{token: string, userId: string}} session 会话
 * @returns {Promise<{defaultDriveId: string, resourceDriveId: string}>} 两个 drive id
 */
async function fetchDriveIds(session) {
  /*
   * 资源库 id 不在所有端点都返回。
   *
   * 实测 `api.alipan.com/v2/user/get` 只给 default_drive_id，没有
   * resource_drive_id；而小雅转存必须用资源库。因此按历史端点逐个试，
   * 谁先给出 resource_drive_id 就用谁。全部失败时回退默认盘，
   * 并把这些端点的结果记进 debug，便于真机排查。
   */
  const endpoints = [
    { url: 'https://user.aliyundrive.com/v2/user/get', signed: false },
    { url: USER_URL, signed: true },
  ]

  const attempts = []
  let defaultDriveId = ''
  let resourceDriveId = ''

  for (const endpoint of endpoints) {
    try {
      const headers = { ...COMMON_HEADERS, Authorization: `Bearer ${session.token}` }
      if (endpoint.signed) Object.assign(headers, await signHeaders(session.userId))
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      const payload = await response.json().catch(() => null)
      attempts.push({
        host: endpoint.url.replace('https://', '').split('/')[0],
        status: response.status,
        hasResource: typeof payload?.resource_drive_id === 'string' && payload.resource_drive_id !== '',
        keys: Object.keys(payload ?? {}).slice(0, 8),
      })
      if (defaultDriveId === '' && typeof payload?.default_drive_id === 'string') defaultDriveId = payload.default_drive_id
      if (resourceDriveId === '' && typeof payload?.resource_drive_id === 'string') resourceDriveId = payload.resource_drive_id
      if (resourceDriveId !== '') break
    }
    catch (error) {
      attempts.push({
        host: endpoint.url.replace('https://', '').split('/')[0],
        status: 0,
        hasResource: false,
        keys: [],
        message: (error instanceof Error ? error.message : String(error)).slice(0, 100),
      })
    }
  }

  return { defaultDriveId, resourceDriveId, debug: { attempts } }
}

/**
 * 解析转存目录应该操作的 drive。
 *
 * 优先资源库：小雅只在资源库里找转存目录。少数账号没有资源库时
 * 回退默认盘，避免整个选择功能不可用。
 *
 * @param {{driveId: string, resourceDriveId: string}} session 会话
 * @returns {{id: string, type: 'r'|'b'}} drive 与对应的 folder_type
 */
function transferDrive(session) {
  if (session.resourceDriveId !== '') return { id: session.resourceDriveId, type: 'r' }
  return { id: session.driveId, type: 'b' }
}

/**
 * 列出某个目录下的子目录。
 *
 * 只返回目录：目标是选「转存目录」，混着文件会让列表很长且无法选取。
 *
 * @param {string} parentId 父目录 id；根目录用 'root'
 * @returns {Promise<{items: Array<{id: string, name: string}>}>} 子目录列表
 */
export async function listFolders(parentId = 'root') {
  const session = await accessToken()
  const drive = transferDrive(session)
  if (drive.id === '') {
    throw badRequest('无法确定网盘', '请重新授权阿里云盘')
  }

  // 一次最多 200 条，足够覆盖普通用户的目录数量
  const body = JSON.stringify({
    drive_id: drive.id,
    parent_file_id: parentId,
    limit: 200,
    fields: '*',
    order_by: 'name',
    order_direction: 'ASC',
    url_expire_sec: 14400,
  })

  let payload
  try {
    const headers = {
      ...COMMON_HEADERS,
      Authorization: `Bearer ${session.token}`,
      ...(await signHeaders(session.userId)),
    }
    const response = await fetch(LIST_URL, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    payload = await response.json()
  }
  catch (error) {
    throw badRequest(
      `无法读取目录：${error instanceof Error ? error.message : String(error)}`,
      '请检查网络或稍后重试',
    )
  }

  // 接口报错时给出可读原因，而不是返回空列表让用户以为目录是空的
  if (payload?.code !== undefined) {
    throw badRequest(
      `读取目录失败：${payload.message ?? payload.code}`,
      '请确认 Refresh Token 有效，或重新授权',
    )
  }

  const items = Array.isArray(payload?.items) ? payload.items : []
  return {
    /*
     * 把实际使用的盘与 id 尾部带回前端：面板要提示用户
     * 「你现在选的是资源库还是备份盘」，排查目录 ID 对不上时
     * 也能直接看出是不是取错了盘（资源库缺失时会回退备份盘）。
     */
    driveType: drive.type,
    driveTail: drive.id.slice(-6),
    driveDebug: session.driveDebug ?? null,
    items: items
      .filter(item => item?.type === 'folder' && typeof item?.file_id === 'string')
      .map(item => ({
        id: item.file_id,
        name: typeof item.name === 'string' ? item.name : item.file_id,
      })),
  }
}

/**
 * 在指定目录下新建文件夹。
 *
 * 场景：小雅用的账号往往是个空盘，根目录下没有任何文件夹，
 * 用户无法选中「转存目录」。允许直接建一个省去跳到网页端。
 *
 * @param {string} parentId 父目录 id（根用 'root'）
 * @param {string} name 文件夹名
 * @returns {Promise<{id: string, name: string}>} 新建目录的 id 与名称
 */
export async function createFolder(parentId, name) {
  const folderName = typeof name === 'string' ? name.trim() : ''
  if (folderName === '') {
    throw badRequest('文件夹名称不能为空', '请输入名称后重试')
  }
  if (folderName.includes('/') || folderName === '.' || folderName === '..') {
    throw badRequest('文件夹名称不合法', '名称不能包含斜杠')
  }

  const session = await accessToken()
  const drive = transferDrive(session)
  if (drive.id === '') {
    throw badRequest('无法确定网盘', '请重新授权阿里云盘')
  }

  let payload
  try {
    const response = await fetch(CREATE_URL, {
      method: 'POST',
      headers: {
        ...COMMON_HEADERS,
        Authorization: `Bearer ${session.token}`,
        ...(await signHeaders(session.userId)),
      },
      body: JSON.stringify({
        drive_id: drive.id,
        parent_file_id: parentId,
        name: folderName,
        type: 'folder',
        // 同名时直接返回错误，避免建出「名称(1)」这类目录
        check_name_mode: 'refuse',
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    payload = await response.json()
  }
  catch (error) {
    throw badRequest(
      `新建文件夹失败：${error instanceof Error ? error.message : String(error)}`,
      '请检查网络后重试',
    )
  }

  if (typeof payload?.file_id !== 'string') {
    throw badRequest(
      `新建文件夹失败：${payload?.message ?? payload?.code ?? '未知原因'}`,
      '同名文件夹可能已存在，请换个名称',
    )
  }

  return { id: payload.file_id, name: folderName }
}

/**
 * 当前转存目录所在的盘类型（`r` 资源库 / `b` 备份盘）。
 *
 * 小雅靠 folder_type.txt 决定去哪个盘找转存目录；不写这个文件时
 * 容器默认按资源库处理，一旦 folder id 来自备份盘就会对不上。
 *
 * @returns {Promise<'r'|'b'>} 盘类型
 */
export async function transferDriveType() {
  const session = await accessToken()
  return transferDrive(session).type
}

/** 清空缓存，用户改完 Refresh Token 后调用。 */
export function resetTokenCache() {
  tokenCache = null
}
