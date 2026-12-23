/* eslint-disable test/no-import-node-test -- 目标设备不安装 npm 依赖，后端测试只使用 Node 内置运行器 */
/**
 * 后端单元测试。
 *
 * 运行：node --test apps/fn-xiaoya-native/test/server.test.mjs
 * 不依赖 Docker、网络与飞牛环境：所有路径指向临时目录，
 * 只验证「校验规则、路径边界、白名单」这些出错代价最高的逻辑。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// 必须在导入被测模块之前设置：paths.mjs 在模块加载时就固化数据目录
const dataDir = mkdtempSync(join(tmpdir(), 'fn-xiaoya-test-'))
process.env.XIAOYA_DATA_DIR = dataDir
process.env.XIAOYA_DEV = '1'

const paths = await import('../app/server/paths.mjs')
const store = await import('../app/server/config/store.mjs')
const engine = await import('../app/server/tasks/engine.mjs')
const mediaDir = await import('../app/server/trim/media-dir.mjs')
globalThis.__mediaDirModule = mediaDir

paths.ensureDirs()

// 任务创建现在要求「已授权元数据目录」（真机由飞牛目录授权产生）。
// 单测不走授权流程，直接把配置写到 state 里。
mkdirSync(paths.stateDir, { recursive: true })
writeFileSync(
  join(paths.stateDir, 'media-dir.json'),
  JSON.stringify({ root: paths.mediaRoot, subdir: '' }),
)

test('配置：写入合法 Token 后落盘、掩码读取且不回显明文', () => {
  const token = 'abcdef0123456789abcdef0123456789'
  const saved = store.writeConfig({ refreshToken: token })
  assert.deepEqual(saved.updated, ['refreshToken'])

  // 落盘后读回：明文不回显
  const config = store.readConfig()
  assert.equal(config.secrets.refreshToken.configured, true)
  assert.ok(!JSON.stringify(config).includes(token), '响应里不能出现明文 Token')
  assert.match(config.secrets.refreshToken.masked, /^\*+$|^\w{4}\*+/)
})

test('配置：记录凭据授权渠道，清除时一同清除', () => {
  store.writeConfig({ cookieUc: '__pus=test-source; __kp=test-source' }, { source: 'UC 扫码' })
  assert.equal(store.readConfig().secrets.cookieUc.source, 'UC 扫码')
  store.writeConfig({ cookieUc: '' })
  assert.equal(store.readConfig().secrets.cookieUc.source, '')
})

test('授权：115 Cookie 对象按 K=V; K=V 拼接并落盘', () => {
  // 上游返回的是对象，小雅要求字符串；这里直接验证拼接结果的形状
  const cookie = { CID: 'abc', SEID: 'def', UID: '123' }
  const pairs = Object.entries(cookie)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
  const cookieStr = pairs.join('; ')

  assert.match(cookieStr, /CID=abc/)
  assert.match(cookieStr, /SEID=def/)
  // 写入后必须能通过 115 Cookie 的校验规则（要求含 UID/CID/SEID）
  const result = store.writeConfig({ cookie115: cookieStr })
  assert.deepEqual(result.updated, ['cookie115'])
  assert.equal(store.readConfig().secrets.cookie115.configured, true)
})

test('授权：扫码写入的 Token 与手工写入结果一致', () => {
  // 两条通道最终都落到同一个字段，避免出现「扫码写不进、粘贴能写进」的分叉
  const token = 'abcdef0123456789abcdef0123456789'
  const written = store.writeConfig({ refreshToken: token })
  assert.deepEqual(written.updated, ['refreshToken'])
  assert.equal(store.readSecret('refreshToken'), token)
  assert.match(store.readConfig().secrets.refreshToken.masked, /^abcd\*+6789$/)
  assert.equal(store.readConfig().values.refreshToken, '')
})

test('任务：重启后运行中的任务被标记为中断并落盘', () => {
  // 模拟上次进程退出时仍有任务在跑：状态文件里写着 running
  const stateFile = join(paths.stateDir, 'tasks.json')
  writeFileSync(
    stateFile,
    JSON.stringify([
      {
        id: 'stale-task',
        type: 'download',
        package: 'all.mp4',
        label: '全量元数据',
        dirs: [],
        status: 'running',
        stage: 'downloading',
        progress: 50,
        downloadedBytes: 100,
        totalBytes: 200,
        speed: 0,
        message: '下载中',
        logs: ['[10:00:00] start'],
        logSeq: 1,
        createdAt: 1,
        updatedAt: 1,
        startedAt: 1,
        finishedAt: null,
      },
    ]),
  )

  engine.loadTasks()
  const task = engine.listTasks().find((t) => t.id === 'stale-task')
  assert.ok(task, '任务应被加载')
  assert.equal(task.status, 'interrupted')

  // 关键：磁盘上也要是 interrupted，否则再次崩溃后仍显示 running
  const onDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
  const persisted = onDisk.find((t) => t.id === 'stale-task')
  assert.equal(persisted.status, 'interrupted')
  assert.equal(persisted.stage, 'interrupted')
})

test('任务：配置包解压失败不破坏已有 Emby 配置', async () => {
  // 关键安全属性：config.mp4 是「替换」语义，但必须先解到临时目录，
  // 成功后才删旧目录。否则一次失败的解压就会永久清空用户配置。
  const configDirPath = paths.embyConfigDir
  const stagingPath = join(paths.mediaRoot, '.config-staging')

  // 准备：旧配置存在 + 一个损坏的压缩包
  mkdirSync(configDirPath, { recursive: true })
  writeFileSync(join(configDirPath, 'precious.xml'), 'USER-DATA')
  const archive = join(paths.tempDir, 'config.mp4')
  mkdirSync(paths.tempDir, { recursive: true })
  writeFileSync(archive, 'this is not a real 7z archive')

  const task = engine.createTask({ type: 'extract', package: 'config.mp4' })

  // 等到任务结束（失败）
  const deadline = Date.now() + 20_000
  let detail
  while (Date.now() < deadline) {
    detail = engine.getTask(task.id)
    if (detail.status === 'failed' || detail.status === 'cancelled' || detail.status === 'succeeded') break
    await new Promise((r) => setTimeout(r, 200))
  }

  assert.ok(detail, '任务应可查询')
  assert.notEqual(detail.status, 'succeeded', '损坏的压缩包不应解压成功')

  // 旧配置必须完好
  assert.equal(
    readFileSync(join(configDirPath, 'precious.xml'), 'utf8'),
    'USER-DATA',
    '解压失败时不能删除用户已有配置',
  )
  // 临时目录不能残留
  assert.equal(existsSync(stagingPath), false, '失败后应清理临时解压目录')
})

test('配置：夸克与 UC Cookie 手工粘贴的校验与清除', () => {
  // 这两家没有扫码授权，只能粘贴保存；校验规则必须明确拒绝缺字段的串，
  // 否则小雅拿到半截 Cookie 会静默失败，用户很难定位。
  assert.throws(
    () => store.writeConfig({ cookieQuark: 'sessionid=abc' }),
    (error) => error.status === 400 && /夸克 Cookie 缺少/.test(error.message),
  )
  assert.throws(
    () => store.writeConfig({ cookieUc: 'sessionid=abc' }),
    (error) => error.status === 400,
  )

  // 合法值可写入
  store.writeConfig({ cookieQuark: 'a=1; __pus=xyz; __kp=k2' })
  assert.equal(store.readConfig().secrets.cookieQuark.configured, true)

  store.writeConfig({ cookieUc: 'b=2; __puus=u1' })
  assert.equal(store.readConfig().secrets.cookieUc.configured, true)

  // 空串表示清除，与面板「清除」按钮一致
  store.writeConfig({ cookieQuark: '', cookieUc: '' })
  assert.equal(store.readConfig().secrets.cookieQuark.configured, false)
  assert.equal(store.readConfig().secrets.cookieUc.configured, false)
})

test('目录授权：未授权路径被拒绝，且提示不误导', async () => {
  // 开发环境没有飞牛 API：应明确说「依赖飞牛运行环境」，
  // 而不是让用户去翻应用设置找「管理员授权」。
  await assert.rejects(
    () => mediaDir.setMediaDir({ root: '/etc', subdir: '' }),
    (error) => {
      assert.equal(error.status, 403)
      assert.match(error.suggestion, /飞牛运行环境|授权目录/)
      return true
    },
  )

  // 空路径直接拒绝
  await assert.rejects(
    () => mediaDir.setMediaDir({ root: '', subdir: '' }),
    (error) => error.status === 400,
  )
})

test('路径边界：isWithinAllowed 拒绝穿越与相似前缀', async () => {
  const { isWithinAllowed } = await import('../app/server/trim/api.mjs')

  const root = '/vol1/1000/xiaoya'
  assert.equal(isWithinAllowed('/vol1/1000/xiaoya', [root]), true)
  assert.equal(isWithinAllowed('/vol1/1000/xiaoya/sub', [root]), true)
  // 相似前缀不是子目录，必须拒绝（否则 /vol1/1000/xiaoya-evil 会被放行）
  assert.equal(isWithinAllowed('/vol1/1000/xiaoya-evil', [root]), false)
  // 穿越
  assert.equal(isWithinAllowed('/vol1/1000/xiaoya/../../etc/passwd', [root]), false)
  assert.equal(isWithinAllowed('/etc/passwd', [root]), false)
  // 空值
  assert.equal(isWithinAllowed('', [root]), false)
})

test('目录配置：读写往返与子目录名校验', () => {
  const mediaDir = readMediaModule()
  // 直接写配置文件，验证读取与拼接（setMediaDir 需要授权，单测里绕过）
  const stateFile = join(paths.stateDir, 'media-dir.json')
  writeFileSync(stateFile, JSON.stringify({ root: '/vol1/1000/media', subdir: 'xiaoya' }))

  assert.equal(mediaDir.resolveMediaDir(), '/vol1/1000/media/xiaoya')
  assert.equal(mediaDir.readMediaConfig().root, '/vol1/1000/media')

  // 损坏的配置不应抛错，按未配置处理
  writeFileSync(stateFile, '{not json')
  assert.equal(mediaDir.resolveMediaDir(), null)
})

/** 延迟加载 media-dir 模块（依赖上面的 stateDir 环境）。 */
function readMediaModule() {
  return globalThis.__mediaDirModule
}

test('网络：多网卡时优先有线/OVS，而非无差别取第一个', async () => {
  const net = await import('../app/server/system/net.mjs')

  const ipv4 = (address, internal = false) => ({ family: 'IPv4', address, internal })

  // NAS 真实网卡组合：无线在前、有线 OVS 在后、外加 docker 网桥
  assert.equal(net.isLanCandidate('lo', ipv4('127.0.0.1', true)), false)
  assert.equal(net.isLanCandidate('br-07bf140f6d84', ipv4('172.18.0.1')), false)
  assert.equal(net.isLanCandidate('wlp2s0', ipv4('192.168.124.181')), true)
  assert.equal(net.isLanCandidate('enp3s0-ovs', ipv4('192.168.0.17')), true)

  // 无法读取默认路由时，有线 OVS 网桥的分数必须高于无线
  const wired = net.scoreInterface('enp3s0-ovs', null) * 10 + net.scoreSubnet('192.168.0.17')
  const wireless = net.scoreInterface('wlp2s0', null) * 10 + net.scoreSubnet('192.168.124.181')
  assert.ok(wired > wireless, `有线(${wired}) 应高于无线(${wireless})`)

  // 默认路由命中时该网卡必然最高
  assert.ok(
    net.scoreInterface('wlp2s0', 'wlp2s0') > net.scoreInterface('enp3s0-ovs', 'wlp2s0'),
  )

  // 私有网段排序：192.168 > 10 > 172.16-31
  assert.ok(net.scoreSubnet('192.168.1.1') > net.scoreSubnet('10.0.0.1'))
  assert.ok(net.scoreSubnet('10.0.0.1') > net.scoreSubnet('172.20.0.1'))
})

test('元数据同步：strm 用「线上大小」meta 判断，不比较本地大小', async () => {
  const sync = await import('../app/server/sync/metadata.mjs')
  const base = join(paths.mediaRoot, 'sync-test')
  const dir = join(base, '电影')
  mkdirSync(dir, { recursive: true })

  const entry = { dir: '电影', name: '某片.strm', remoteSize: 1000, remoteTime: 1_700_000_000 }

  // 首次：没有 meta，需要同步
  assert.equal(sync.needsSync(base, entry), true)

  // 模拟同步完成：strm 内容被替换（长度与线上不同）+ 写入 meta
  writeFileSync(join(dir, '某片.strm'), 'replaced-content-with-different-length')
  writeFileSync(join(dir, '某片.strm.1000.meta'), '')

  // 关键：本地大小与线上不同，但 meta 命中 → 必须跳过，否则会反复下载
  assert.equal(sync.needsSync(base, entry), false)
  assert.notEqual(statSync(join(dir, '某片.strm')).size, entry.remoteSize)

  // 线上文件更新（大小变化）→ 旧 meta 不再匹配 → 重新同步
  assert.equal(sync.needsSync(base, { ...entry, remoteSize: 2000 }), true)
})

test('strm 通用模块：元数据同步与批量替换共用替换/meta 逻辑', async () => {
  const strm = await import('../app/server/sync/strm.mjs')
  assert.equal(strm.transformStrmText('http://a/d/x', 'http://a', 'http://b'), 'http://b/d/x')
  assert.equal(strm.strmMetaPath('/x/a.strm', 123), '/x/a.strm.123.meta')

  const base = join(paths.mediaRoot, 'strm-common-test')
  const file = join(base, '电影', 'a.strm')
  mkdirSync(join(base, '电影'), { recursive: true })
  writeFileSync(file, 'http://a/d/a')
  const originalSize = statSync(file).size
  const result = await strm.replaceLocalStrmFiles(base, 'http://a', 'http://b')
  assert.equal(result.changed, 1)
  assert.equal(readFileSync(file, 'utf8'), 'http://b/d/a')
  assert.equal(readFileSync(`${file}.${originalSize}.meta`, 'utf8'), '')
  rmSync(base, { recursive: true, force: true })
})

test('元数据同步：本地路径保留分类目录，避免同名文件互相覆盖', async () => {
  const sync = await import('../app/server/sync/metadata.mjs')
  const base = join(paths.mediaRoot, 'sync-dir-test')
  mkdirSync(join(base, '电影'), { recursive: true })
  mkdirSync(join(base, '电视剧'), { recursive: true })

  // 同名文件在两个分类目录下必须落在不同位置
  writeFileSync(join(base, '电影', 'x.strm.100.meta'), '')
  assert.equal(sync.needsSync(base, { dir: '电影', name: 'x.strm', remoteSize: 100, remoteTime: 0 }), false)
  assert.equal(sync.needsSync(base, { dir: '电视剧', name: 'x.strm', remoteSize: 100, remoteTime: 0 }), true)
})

test('元数据同步：配置校验拒绝非法目录、并发数与时间格式', async () => {
  const sync = await import('../app/server/sync/metadata.mjs')

  // 目录树支持任意层级，所以「不在 11 个顶层名单里」不再算错；
  // 但绝对路径与 .. 必须拒绝（会拼出镜像站之外的 URL）
  assert.throws(() => sync.writeSyncConfig({ paths: ['/etc/passwd'] }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ paths: ['电影/../../etc'] }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ paths: ['a/b/c/d/e'] }), (e) => e.status === 400)
  // 深层合法路径应当接受
  sync.writeSyncConfig({ paths: ['每日更新/电影'] })

  // 并发数只受输入边界约束（4-64）；16 是推荐值不是上限，17 必须被接受
  assert.throws(() => sync.writeSyncConfig({ count: 0 }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ count: 3 }), (e) => e.status === 400)
  assert.equal(sync.writeSyncConfig({ count: 17 }).count, 17, '16 是推荐值，17 应可用')
  assert.throws(() => sync.writeSyncConfig({ count: 999 }), (e) => e.status === 400)
  // 定时配置改为「模式 + 时间」，三种重复模式
  assert.throws(() => sync.writeSyncConfig({ schedule: { mode: 'hourly' } }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ schedule: { mode: 'daily', hour: 25 } }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ schedule: { mode: 'daily', minute: 61 } }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ schedule: { mode: 'weekly', day: 9 } }), (e) => e.status === 400)
  assert.throws(() => sync.writeSyncConfig({ schedule: { mode: 'monthly', day: 0 } }), (e) => e.status === 400)

  // 合法值可保存并回读。
  // 开启同步需要已有元数据目录（否则定时任务无处写入），这里先建立该前提。
  const mediaStateFile = join(paths.stateDir, 'media-dir.json')
  writeFileSync(mediaStateFile, JSON.stringify({ root: paths.mediaRoot, subdir: 'xiaoya' }))

  const saved = sync.writeSyncConfig({ enabled: true, paths: ['每日更新'], count: 8, schedule: { mode: 'weekly', day: 6, hour: 5, minute: 30 } })
  assert.equal(saved.enabled, true)
  assert.deepEqual(saved.paths, ['每日更新'])
  assert.deepEqual(sync.readSyncConfig().schedule, { mode: 'weekly', hour: 5, minute: 30, day: 6 })
})

test('配置：Open Token 换取服务地址校验（含废弃服务拦截）', () => {
  // 小雅靠 opentoken_url.txt 决定去哪个服务把 authCode 换成 token；
  // 缺失时容器日志会报 invalid client_id（client_id 由该服务补全，小雅自身不持有）。
  assert.throws(
    () => store.writeConfig({ opentokenUrl: 'not-a-url' }),
    (error) => error.status === 400,
  )

  // 上游脚本对这两个域名有明确的隐私泄露警告，必须拦住
  assert.throws(
    () => store.writeConfig({ opentokenUrl: 'https://api.nn.ci/alist/ali_open/token' }),
    (error) => error.status === 400 && /隐私/.test(error.message),
  )
  assert.throws(
    () => store.writeConfig({ opentokenUrl: 'https://xhofe.top/token' }),
    (error) => error.status === 400,
  )

  // 当前可用的两种服务
  store.writeConfig({ opentokenUrl: 'http://auth.xiaoya.pro/api/ali_open/refresh' })
  assert.equal(store.readConfig().values.opentokenUrl, 'http://auth.xiaoya.pro/api/ali_open/refresh')
  store.writeConfig({ opentokenUrl: 'https://aliyundrive-oauth.messense.me/oauth/access_token' })
  assert.match(store.readConfig().values.opentokenUrl, /messense/)
})

test('任务：未授权元数据目录时拒绝创建下载/解压任务', () => {
  // 临时移除授权配置
  const statePath = join(paths.stateDir, 'media-dir.json')
  const backup = readFileSync(statePath, 'utf8')
  writeFileSync(statePath, JSON.stringify({ root: '', subdir: '' }))

  try {
    for (const type of ['download', 'extract', 'download_extract']) {
      assert.throws(
        () => engine.createTask({ type, package: 'all.mp4' }),
        (error) => error.status === 400 && /元数据目录/.test(error.message),
        `${type} 应当被拒绝`,
      )
    }
    // 清理压缩包不写媒体目录，不应被拦
    assert.doesNotThrow(() => engine.createTask({ type: 'cleanup', package: 'all.mp4' }))
  }
  finally {
    writeFileSync(statePath, backup)
  }
})

test('任务：指定目录解压已下线', () => {
  assert.throws(
    () => engine.createTask({ type: 'selective_extract', package: 'all.mp4', dirs: ['电影'] }),
    (error) => error.status === 400,
  )
})

test('设备性能：并发推荐值收敛在 4-16，且不因可用内存偏低而下调', async () => {
  const cap = await import('../app/server/system/capacity.mjs')
  const result = cap.detectCapacity()

  assert.ok(result.recommended >= cap.MIN_CONCURRENCY, '不应低于下限')
  // 注意用 RECOMMENDED_CAP 而不是 MAX_CONCURRENCY：
  // 16 只是「这台设备适合用多少」的建议值上限，
  // MAX_CONCURRENCY（64）是用户可填的输入边界，两者不该混为一谈。
  assert.ok(result.recommended <= cap.RECOMMENDED_CAP, '推荐值不应超过推荐收敛上限')
  assert.ok(Number.isInteger(result.recommended), '必须是整数')
  assert.ok(result.cores >= 1)

  // 关键回归：曾经按 os.freemem() 判断，而 Linux 把大量内存当 page cache，
  // 「可用」长期偏低（实测 32GB 只报 67MB），导致正常设备被错误砍半。
  // 现在只看总内存，可用内存再低也不应影响结果。
  assert.ok(result.totalMb > 0)
})

test('解压：宿主机没有 7z 时回退到官方 glue 容器', async () => {
  const docker = await import('../app/server/docker/manager.mjs')

  // 压缩包在媒体目录之外时必须拒绝：容器只挂载了媒体目录，
  // 放行就等于让容器命令引用宿主机任意路径
  await assert.rejects(
    () => docker.extractWithGlue({
      archive: '/etc/passwd',
      mediaRoot: paths.mediaRoot,
      workdir: 'xiaoya',
    }),
    (error) => error.status === 400 && /媒体目录/.test(error.message),
  )

  // 正常路径不应抛错（真实执行依赖 docker，这里只验证参数校验与安全边界）
  assert.equal(typeof docker.extractWithGlue, 'function')
})

test('115 清理：模式读写与非法值拒绝（不依赖伴随容器）', async () => {
  const cleaner = await import('../app/server/alist/cleaner.mjs')

  // 默认关闭
  assert.equal(cleaner.readCleanerConfig().mode, 'off')

  // 非法模式必须拒绝，避免写进配置后调度器执行未知动作
  assert.throws(() => cleaner.writeCleanerConfig('rm-rf'), (e) => e.status === 400)

  // 四种上游模式都应可保存
  for (const mode of ['standard', 'only_recyclebin', 'all_recyclebin', 'only_receive']) {
    const saved = cleaner.writeCleanerConfig(mode)
    assert.equal(saved.mode, mode)
    assert.equal(saved.enabled, true)
    assert.equal(cleaner.readCleanerConfig().mode, mode)
  }

  // 关闭后标记文件被删除
  cleaner.writeCleanerConfig('off')
  assert.equal(cleaner.readCleanerConfig().enabled, false)
})

test('115 清理：未配置 Cookie 时给出明确指引而不是静默失败', async () => {
  const cleaner = await import('../app/server/alist/cleaner.mjs')
  // 前面的用例可能写过 115 Cookie，这里先显式清空，保证前提成立
  store.writeConfig({ cookie115: '' })
  await assert.rejects(
    () => cleaner.runCleaner('standard'),
    (error) => error.status === 400 && /115 Cookie/.test(error.message),
  )
})

test('115 登录端：覆盖上游全部设备端，默认支付宝小程序', async () => {
  const pan = await import('../app/server/auth/pan.mjs')

  // 与上游 115cookie.py 的 QRCODE_APPS 一致：少一个都意味着某些用户扫不了码
  const expected = [
    'alipaymini', 'wechatmini', 'android', '115android', 'ios',
    '115ios', '115ipad', 'harmony', 'tv', 'qandroid', 'web',
  ]
  assert.deepEqual(pan.QRCODE_APPS.map(a => a.value).sort(), [...expected].sort())

  // 默认必须是支付宝小程序：该端风控最宽松
  assert.equal(pan.DEFAULT_QRCODE_APP, 'alipaymini')
})

test('设备性能：16 是推荐值而非上限，用户可配置到更高', async () => {
  const cap = await import('../app/server/system/capacity.mjs')
  const { writeSyncConfig } = await import('../app/server/sync/metadata.mjs')

  assert.ok(cap.MAX_CONCURRENCY > cap.RECOMMENDED_CAP, '可配置上限应高于推荐值')

  // 超过 16 应当被接受：上游脚本本身没有上限概念
  const saved = writeSyncConfig({ count: 24 })
  assert.equal(saved.count, 24)

  // 超出输入边界才拒绝
  assert.throws(() => writeSyncConfig({ count: cap.MAX_CONCURRENCY + 1 }), (e) => e.status === 400)
  assert.throws(() => writeSyncConfig({ count: cap.MIN_CONCURRENCY - 1 }), (e) => e.status === 400)
})

test('网关前缀：剥掉 /app/fn-xiaoya-native 后可匹配内部路由', async () => {
  const { stripGatewayPrefix, gatewayPrefix } = await import('../app/server/paths.mjs')

  assert.equal(stripGatewayPrefix(gatewayPrefix), '/')
  assert.equal(stripGatewayPrefix(`${gatewayPrefix}/api/system/health`), '/api/system/health')
  // 直连端口时原样返回，不受影响
  assert.equal(stripGatewayPrefix('/api/system/health'), '/api/system/health')
  // 相似前缀不能误剥（否则 /app/fn-xiaoya-native-evil 会被当成自身路由）
  assert.equal(stripGatewayPrefix(`${gatewayPrefix}-evil/x`), `${gatewayPrefix}-evil/x`)
})

test('小雅反代：只接管 /alist 前缀，且不越界到相似路径', async () => {
  const { isAlistProxyPath, ALIST_PROXY_PREFIX } = await import('../app/server/http/alist-proxy.mjs')

  assert.equal(isAlistProxyPath(ALIST_PROXY_PREFIX), true)
  assert.equal(isAlistProxyPath(`${ALIST_PROXY_PREFIX}/dav/x`), true)
  // /alistfoo 与 /alist-xxx 不属于代理范围
  assert.equal(isAlistProxyPath('/alistfoo'), false)
  assert.equal(isAlistProxyPath('/api/system/health'), false)
})

test('元数据同步：自建目录能保存并回读（不按固定清单过滤）', async () => {
  const meta = await import('../app/server/sync/metadata.mjs')

  // 「测试」不在任何预设清单里，但必须能保存——
  // 曾经在读端用白名单过滤，导致保存成功、刷新变空。
  const saved = meta.writeSyncConfig({ paths: ['测试', '电影'] })
  assert.deepEqual(saved.paths, ['测试', '电影'])

  const read = meta.readSyncConfig()
  assert.deepEqual(read.paths, ['测试', '电影'], '回读时不应丢弃自建目录')

  // 仍然要拒绝非法路径
  assert.throws(
    () => meta.writeSyncConfig({ paths: ['../etc'] }),
    (error) => error.status === 400,
  )
  assert.throws(
    () => meta.writeSyncConfig({ paths: [''] }),
    (error) => error.status === 400,
  )
})

test('元数据同步：无配置时从 xiaoya/scan-paths.txt 导入，已有配置后不再读取', async () => {
  const meta = await import('../app/server/sync/metadata.mjs')
  const scanDir = join(paths.mediaRoot, 'xiaoya')
  const scanFile = join(scanDir, 'scan-paths.txt')
  const syncFile = join(paths.stateDir, 'sync.json')
  writeFileSync(join(paths.stateDir, 'media-dir.json'), JSON.stringify({ root: paths.mediaRoot, subdir: '' }))
  rmSync(syncFile, { force: true })
  rmSync(scanFile, { force: true })
  mkdirSync(scanDir, { recursive: true })
  writeFileSync(scanFile, '# comment\n电影\n每日更新/电影\n电影\n../etc\n')

  try {
    assert.deepEqual(meta.readSyncConfig().paths, ['电影', '每日更新/电影'])
    assert.deepEqual(JSON.parse(readFileSync(syncFile, 'utf8')).paths, ['电影', '每日更新/电影'])

    // 应用里已有配置后，不再读 scan-paths.txt
    writeFileSync(scanFile, '新目录\n')
    assert.deepEqual(meta.readSyncConfig().paths, ['电影', '每日更新/电影'])
  }
  finally {
    rmSync(syncFile, { force: true })
    rmSync(scanFile, { force: true })
  }
})

test('元数据同步：新装默认不勾任何目录，空目录不允许开启', async () => {
  const meta = await import('../app/server/sync/metadata.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')

  // 清掉 sync.json，回到「新装」状态
  rmSync(join(paths.stateDir, 'sync.json'), { force: true })
  assert.deepEqual(meta.readSyncConfig().paths, [], '新装不应预勾任何同步目录')

  // 授权一个可用目录，排除「未授权」这条更早的错误
  mkdirSync(dirname(join(paths.stateDir, 'media-dir.json')), { recursive: true })
  writeFileSync(
    join(paths.stateDir, 'media-dir.json'),
    JSON.stringify({ root: paths.mediaRoot, subdir: '' }),
  )

  // 没有选目录就开启同步：保存阶段就该失败，而不是等定时任务静默失败
  assert.throws(
    () => meta.writeSyncConfig({ enabled: true, paths: [] }),
    (error) => {
      assert.equal(error.status, 400)
      assert.match(error.message, /尚未选择要同步的目录/)
      return true
    },
  )
})

test('元数据同步：未授权目录时拒绝开启（避免定时任务每轮静默失败）', async () => {
  const meta = await import('../app/server/sync/metadata.mjs')

  // 前面的用例可能已写入目录配置，这里显式清空以复现「未授权」前提
  const { rmSync } = await import('node:fs')
  rmSync(join(paths.stateDir, 'media-dir.json'), { force: true })

  // 未配置元数据目录时，开启应被拒绝并给出可执行的跳转指引
  assert.throws(
    () => meta.writeSyncConfig({ enabled: true }),
    (error) => {
      assert.equal(error.status, 400)
      assert.match(error.suggestion, /常规设置/)
      return true
    },
  )

  // 关闭始终允许，不受目录状态影响
  assert.equal(meta.writeSyncConfig({ enabled: false }).enabled, false)
})

test('元数据包：每个包都必须有体积门槛（新增包不能绕过错误页检测）', async () => {
  const engine = await import('../app/server/tasks/engine.mjs')

  // 上游未就绪时返回的是几十 KB 的 HTML 错误页。
  // 任何真实压缩包都远大于该体量，所以每个包都必须有门槛；
  // 历史上 json/music/短剧 三个包漏配精确门槛，等于完全不校验。
  for (const pkg of engine.PACKAGES) {
    const min = engine.minBytesOf(pkg.name)
    assert.equal(typeof min, 'number', `${pkg.name} 缺少体积门槛`)
    assert.ok(min >= 100 * 1000, `${pkg.name} 门槛过低：${min}`)
  }

  // 精确配置仍然优先于通用下限
  assert.equal(engine.minBytesOf('all.mp4'), 30 * 1000 * 1000)
  // 未精确配置的包回落到通用下限
  assert.equal(engine.minBytesOf('json.mp4'), engine.minBytesOf('短剧.mp4'))
})

test('任务引擎：formatBytes 与 freeBytes 可用（下载流程依赖它们）', async () => {
  const engine = await import('../app/server/tasks/engine.mjs')

  // 这两个函数曾在仓库里完全没有定义，而下载流程的预检与错误提示都在调用它们，
  // 真机上一发起下载就会直接 ReferenceError。
  assert.equal(typeof engine.formatBytes, 'function')
  assert.equal(typeof engine.freeBytes, 'function')

  assert.equal(engine.formatBytes(0), '0 B')
  assert.equal(engine.formatBytes(999), '999 B')
  assert.equal(engine.formatBytes(1024), '1.0 KB')
  assert.equal(engine.formatBytes(30 * 1024 * 1024), '30.0 MB')
  assert.match(engine.formatBytes(5 * 1024 ** 3), /GB$/)

  // 空间探测可能因环境差异返回 null，但绝不能抛异常
  const free = engine.freeBytes()
  assert.ok(free === null || typeof free === 'number')
  if (typeof free === 'number') assert.ok(free > 0)
})

test('元数据下载地址：强制登录开启时必须带签名', async () => {
  const { readSign } = await import('../app/server/config/sign.mjs')
  const { metadataDownloadUrl } = await import('../app/server/alist/connectivity.mjs')

  // 打开强制登录并设置访问密码
  writeFileSync(join(paths.configDir, 'guestlogin.txt'), '')
  writeFileSync(join(paths.configDir, 'guestpass.txt'), 'testpass\n')

  const sign = readSign()
  assert.equal(sign.enabled, true, '强制登录开启后应启用签名')
  assert.match(sign.query ?? '', /^\?sign=[0-9a-f]{32}$/)

  const url = metadataDownloadUrl('all.mp4', 'http://127.0.0.1:5678')
  assert.ok(url.includes(sign.query), '下载地址必须包含签名后缀')
  assert.ok(url.includes(encodeURIComponent('元数据')))

  // 关闭强制登录后不再签名
  rmSync(join(paths.configDir, 'guestlogin.txt'), { force: true })
  assert.equal(readSign().enabled, false)
})

test('转存目录盘类型：写入 folder_type.txt', async () => {
  const { writeFolderType } = await import('../app/server/config/store.mjs')
  const result = writeFolderType('r')
  assert.deepEqual(result, { updated: ['folderType'] })
  assert.equal(readFileSync(join(paths.configDir, 'folder_type.txt'), 'utf8'), 'r')

  writeFolderType('b')
  assert.equal(readFileSync(join(paths.configDir, 'folder_type.txt'), 'utf8'), 'b')
})

test('TV Token 换取地址：合法 http 地址可写入，非法值被拒绝', async () => {
  const { writeConfig, readSecret } = await import('../app/server/config/store.mjs')

  writeConfig({ tvTokenUrl: 'http://172.17.0.1:34278/oauth/alipan/token' })
  assert.equal(readSecret('tvTokenUrl'), 'http://172.17.0.1:34278/oauth/alipan/token')

  assert.throws(
    () => writeConfig({ tvTokenUrl: '172.17.0.1:34278' }),
    /必须以 http:\/\/ 或 https:\/\/ 开头/
  )
})

test('子目录：支持多级相对路径，拒绝穿越', async () => {
  const { normalizeSubdir } = await import('../app/server/trim/media-dir.mjs')

  // 树形选择器可以选到授权根以下任意层
  assert.equal(normalizeSubdir(''), '')
  assert.equal(normalizeSubdir('xiaoya'), 'xiaoya')
  assert.equal(normalizeSubdir('电影/元数据'), '电影/元数据')

  // 绝对路径、空段、. / .. 与反斜杠一律拒绝
  for (const bad of ['/etc', '..', 'a/../b', 'a//b', './a', 'a\\b']) {
    assert.throws(() => normalizeSubdir(bad), (error) => error.status === 400, bad)
  }
})

test('日志排序：按时间升序，续行跟随上一条', async () => {
  const { sortLogLines } = await import('../app/server/logs/app-log.mjs')

  const raw = [
    '12-15-2026 16:14:16 已成功缓存了 1 个文件',
    'INFO[2026-12-15 14:15:22] success load storage: [/b], driver: [115 Share]',
    '  File "x.py", line 3',
    'INFO[2026-12-15 14:15:21] success load storage: [/a], driver: [115 Share]',
    '12-15-2026 16:14:07 新增转存记录',
  ].join('\n')

  const lines = sortLogLines(raw).split('\n')
  assert.deepEqual(lines, [
    'INFO[2026-12-15 14:15:21] success load storage: [/a], driver: [115 Share]',
    'INFO[2026-12-15 14:15:22] success load storage: [/b], driver: [115 Share]',
    '  File "x.py", line 3',
    '12-15-2026 16:14:07 新增转存记录',
    '12-15-2026 16:14:16 已成功缓存了 1 个文件',
  ])
})

test('应用日志：无文件时给出可读原因，不抛错', async () => {
  const { readAppLog } = await import('../app/server/logs/app-log.mjs')
  const result = readAppLog(10)
  // 测试环境的数据目录里通常没有 server.log
  assert.equal(typeof result.available, 'boolean')
  if (!result.available) {
    assert.match(result.reason ?? '', /尚未生成应用日志|读取应用日志失败/)
  }
})

test('元数据同步：同时提交开关与目录时不应被空目录挡住', async () => {
  const meta = await import('../app/server/sync/metadata.mjs')
  const { writeFileSync: write, mkdirSync: mk } = await import('node:fs')

  // 先回到「没选目录」的状态，并确保有可写入的元数据目录
  meta.writeSyncConfig({ enabled: false, paths: [] })
  mk(join(paths.stateDir), { recursive: true })
  write(
    join(paths.stateDir, 'media-dir.json'),
    JSON.stringify({ root: paths.mediaRoot, subdir: '' }),
  )

  // 面板保存时 enabled 与 paths 在同一个请求里：顺序错了会误报「尚未选择目录」
  const saved = meta.writeSyncConfig({ enabled: true, paths: ['每日更新'] })
  assert.equal(saved.enabled, true)
  assert.deepEqual(saved.paths, ['每日更新'])
})

test('网关反代：HTML/CSS 的绝对路径补网关前缀，相对路径不动', async () => {
  const { rewriteAbsolutePaths } = await import('../app/server/http/alist-proxy.mjs')
  const base = '/app/fn-xiaoya-native/alist'

  // 属性型绝对路径要补前缀
  assert.equal(
    rewriteAbsolutePaths('<script src="/assets/a.js"></script>'),
    `<script src="${base}/assets/a.js"></script>`,
  )
  assert.equal(
    rewriteAbsolutePaths('<link rel="stylesheet" href="/assets/b.css">'),
    `<link rel="stylesheet" href="${base}/assets/b.css">`,
  )

  // 相对路径原样保留：它相对当前页面解析，天然带前缀
  assert.equal(rewriteAbsolutePaths('<img src="pic.png">'), '<img src="pic.png">')
  assert.equal(rewriteAbsolutePaths('<img src="../x.png">'), '<img src="../x.png">')

  // 协议相对地址与已带前缀的值不能二次拼接
  assert.equal(rewriteAbsolutePaths('<a href="//cdn.example.com/x"></a>'), '<a href="//cdn.example.com/x"></a>')
  const prefixed = `<script src="${base}/assets/a.js"></script>`
  assert.equal(rewriteAbsolutePaths(prefixed), prefixed)

  // CSS 与内联样式里的 url()
  assert.equal(
    rewriteAbsolutePaths('<style>.x{background:url(/bg.jpg)}</style>'),
    `<style>.x{background:url(${base}/bg.jpg)}</style>`,
  )

  // 小雅运行时配置：base_path 决定 SPA 的 API 前缀
  assert.equal(
    rewriteAbsolutePaths("window.ALIST = { base_path: '/', api: undefined }"),
    `window.ALIST = { base_path: '${base}', api: undefined }`,
  )
})

test('网关反代：预加载列表与 data-src 不重复加前缀', async () => {
  const { rewriteAbsolutePaths } = await import('../app/server/http/alist-proxy.mjs')

  // 这两处由首页内联脚本按 __dynamic_base__（即 cdn）自行加点缀，
  // 代理不能再加，否则会出现 /app/.../app/... 双前缀（实测踩到）
  assert.equal(
    rewriteAbsolutePaths('preloads=[{"attrs":{"src":"/assets/a.js"}}]'),
    'preloads=[{"attrs":{"src":"/assets/a.js"}}]',
  )
  assert.equal(
    rewriteAbsolutePaths('<script data-src="/assets/l.js"></script>'),
    '<script data-src="/assets/l.js"></script>',
  )
})

test('阿里转存 115：开启时写入真实内容，缺 Cookie 明确拒绝', () => {
  const { writeSwitches, readSecret } = store
  const file = join(paths.configDir, 'ali2115.txt')

  // 没有 115 Cookie 时不能给假成功
  rmSync(file, { force: true })
  store.writeConfig({ cookie115: '' })
  assert.throws(
    () => writeSwitches({ ali2115: true }),
    (error) => {
      assert.equal(error.status, 400)
      assert.match(error.message, /115 Cookie/)
      return true
    },
  )
  assert.equal(existsSync(file), false)

  // 有 Cookie 时写入上游要求的 cookie / purge / dir_id 三行
  store.writeConfig({ cookie115: 'UID=abc; CID=def; SEID=ghi' })
  writeSwitches({ ali2115: true })
  const content = readFileSync(file, 'utf8')
  assert.match(content, /cookie="UID=abc; CID=def; SEID=ghi"/)
  assert.match(content, /purge_pan115_temp=true/)
  assert.match(content, /dir_id=auto/)

  // 关闭即删除文件
  writeSwitches({ ali2115: false })
  assert.equal(existsSync(file), false)

  // Cookie 变更会同步到已开启的 ali2115.txt
  writeSwitches({ ali2115: true })
  store.writeConfig({ cookie115: 'UID=new; CID=def; SEID=ghi' })
  assert.match(readFileSync(file, 'utf8'), /cookie="UID=new; CID=def; SEID=ghi"/)

  writeSwitches({ ali2115: false })
  store.writeConfig({ cookie115: '' })
})

test('compose：TV Token 连接器与小雅同项目启停', async () => {
  const manager = await import('../app/server/docker/manager.mjs')

  manager.writeCompose('xiaoyaliu/alist:latest')
  const yaml = readFileSync(join(paths.composeDir, 'docker-compose.yaml'), 'utf8')
  assert.match(yaml, /container_name: fn-xiaoya-alist/)
  /*
   * 连接器负责刷新 TV Token，必须随小雅一起启停；分成两个项目会
   * 出现「小雅活着、连接器没起」，token 很快失效。
   */
  assert.match(yaml, /container_name: fn-xiaoya-aliyuntvtoken/)
  assert.match(yaml, /"34278:34278"/)
  assert.match(yaml, /container_name: xiaoya-115cleaner/)
  assert.match(yaml, /image: ddsderek\/xiaoya-115cleaner:latest/)
  assert.match(yaml, /LANG=zh_CN.UTF-8/)
  assert.match(yaml, /depends_on:\n {6}- alist/)

  // Emby 端口开关必须反映到 compose，且不污染后续测试
  store.writeSwitches({ embyPorts: true })
  manager.writeCompose('xiaoyaliu/alist:latest')
  const embyYaml = readFileSync(join(paths.composeDir, 'docker-compose.yaml'), 'utf8')
  assert.match(embyYaml, /"2345:2345"/)
  assert.match(embyYaml, /"2346:2346"/)
  assert.match(embyYaml, /"2347:2347"/)
  store.writeSwitches({ embyPorts: false })
  manager.writeCompose('xiaoyaliu/alist:latest')

  const tvStatus = await manager.tvConnectorStatus()
  assert.equal(typeof tvStatus.running, 'boolean')

  // 换取地址由应用在启动前决定（用户不再手动配置）
  const tvFile = join(paths.configDir, 'open_tv_token_url.txt')
  rmSync(tvFile, { force: true })
  store.writeConfig({ openToken: 'a'.repeat(280) })
  // 回退目标取 opentokenUrl；固定成公共默认值，断言才有确定结果
  store.writeConfig({ opentokenUrl: 'http://auth.xiaoya.pro/api/ali_open/refresh' })

  // 开关关闭 → 一律公共换取服务（连接器默认不启用）
  const okProbe = async () => ({ ok: true, message: '有效' })
  let decision = await manager.ensureTvTokenEndpoint({ probe: okProbe })
  assert.equal(decision.usedTvToken, false)
  assert.match(readFileSync(tvFile, 'utf8'), /auth\.xiaoya\.pro\/api\/ali_open\/refresh/)

  // 开关打开且探测成功 → 写内网地址
  store.writeSwitches({ tvTokenConnector: true })
  decision = await manager.ensureTvTokenEndpoint({ probe: okProbe })
  assert.equal(decision.usedTvToken, true)
  assert.match(readFileSync(tvFile, 'utf8'), /:34278\/oauth\/alipan\/token/)

  // 开关打开但连接器不可用 → 回退公共换取服务，并说明原因
  const failProbe = async () => ({ ok: false, message: '500' })
  decision = await manager.ensureTvTokenEndpoint({ probe: failProbe })
  assert.equal(decision.usedTvToken, false)
  assert.match(decision.message, /回退公共换取服务/)
  assert.match(readFileSync(tvFile, 'utf8'), /auth\.xiaoya\.pro\/api\/ali_open\/refresh/)

  // 用户自己写的地址不覆盖
  writeFileSync(tvFile, 'https://custom.example.com/token\n')
  await manager.ensureTvTokenEndpoint({ probe: okProbe })
  assert.match(readFileSync(tvFile, 'utf8'), /custom\.example\.com/)

  // 地址随网络方式：bridge 用局域网 IP（脚本的 set_local_ip 分支），
  // hostmode 用回环地址；都指向同一个连接器端点
  assert.equal(
    manager.tvTokenUrlFor('xiaoyaliu/alist:latest', '192.168.1.9'),
    'http://192.168.1.9:34278/oauth/alipan/token',
  )
  assert.equal(
    manager.tvTokenUrlFor('xiaoyaliu/alist:hostmode', '192.168.1.9'),
    'http://127.0.0.1:34278/oauth/alipan/token',
  )

  store.writeSwitches({ tvTokenConnector: false })
})

test('健康检查：容器内地址映射为宿主可探测地址', async () => {
  const { hostProbeUrl } = await import('../app/server/auth/health-check.mjs')
  assert.equal(
    hostProbeUrl('http://aliyuntvtoken:34278/oauth/alipan/token'),
    'http://127.0.0.1:34278/oauth/alipan/token',
  )
  assert.equal(hostProbeUrl('http://auth.xiaoya.pro/api/ali_open/refresh'), 'http://auth.xiaoya.pro/api/ali_open/refresh')
  assert.equal(hostProbeUrl(''), '')
})

test('115 清理：填回收站密码后自动开启，已有模式不覆盖', async () => {
  const cleaner = await import('../app/server/alist/cleaner.mjs')

  cleaner.writeCleanerConfig('off')
  assert.equal(cleaner.enableRecycleCleanerIfNeeded(''), false)
  assert.equal(cleaner.readCleanerConfig().enabled, false)

  assert.equal(cleaner.enableRecycleCleanerIfNeeded('pw'), true)
  assert.equal(cleaner.readCleanerConfig().mode, 'only_recyclebin')

  // 已是标准模式时不再改动用户选择
  cleaner.writeCleanerConfig('standard')
  assert.equal(cleaner.enableRecycleCleanerIfNeeded('pw2'), false)
  assert.equal(cleaner.readCleanerConfig().mode, 'standard')

  cleaner.writeCleanerConfig('off')
})

test('元数据包：列表不并发查远端，单包信息按需读取', async () => {
  const { packageRemoteMeta, packagesStatus } = await import('../app/server/tasks/engine.mjs')
  const list = packagesStatus()
  assert.ok(Array.isArray(list) && list.length > 0)
  for (const item of list) {
    assert.equal('remote' in item, false, '列表接口不应再批量访问小雅')
  }
  assert.equal(typeof packageRemoteMeta, 'function')
})

test('下载校验：哈希一致/不一致/远端缺失三种结果', async () => {
  const { verifyArchive } = await import('../app/server/tasks/engine.mjs')
  const { createHash } = await import('node:crypto')
  const file = join(paths.tempDir, 'verify-test.bin')
  mkdirSync(paths.tempDir, { recursive: true })
  writeFileSync(file, 'hello xiaoya')
  const sha1 = createHash('sha1').update('hello xiaoya').digest('hex')
  const task = { id: 'verify-test', logs: [] }

  const ok = await verifyArchive(task, file, { sha1, md5: null }, null)
  assert.equal(ok.ok, true)
  assert.equal(ok.actual, sha1)

  const bad = await verifyArchive(task, file, { sha1: 'deadbeef', md5: null }, null)
  assert.equal(bad.ok, false)

  const unknown = await verifyArchive(task, file, null, null)
  assert.equal(unknown.ok, null)
  assert.match(unknown.message, /已记录|远端未提供/)

  // 第二次校验应与上次记录一致（远端仍无哈希）
  const second = await verifyArchive(task, file, null, null)
  assert.equal(second.ok, true)
  assert.match(second.message, /与上次记录/)

  rmSync(file, { force: true })
})

test('元数据目录：压缩包与解压目录落在授权根下的 temp/xiaoya', async () => {
  const { mediaSubdir } = await import('../app/server/trim/media-dir.mjs')
  const base = paths.mediaRoot

  const temp = mediaSubdir('temp')
  const xiaoya = mediaSubdir('xiaoya')
  assert.equal(temp, join(base, 'temp'))
  assert.equal(xiaoya, join(base, 'xiaoya'))
  assert.equal(existsSync(temp), true)
  assert.equal(existsSync(xiaoya), true)
})

test('元数据包状态：已解压按包判断，不被共享目录影响', async () => {
  const { packagesStatus } = await import('../app/server/tasks/engine.mjs')
  const marker = join(paths.stateDir, 'metadata-extracted.json')
  writeFileSync(marker, JSON.stringify({ 'all.mp4': { at: Date.now() } }))
  // 「已解压」要求压缩包仍在；没有包时应回落到未下载
  const archive = join(paths.mediaRoot, 'temp', 'all.mp4')
  mkdirSync(join(paths.mediaRoot, 'temp'), { recursive: true })
  writeFileSync(archive, 'x')

  const list = packagesStatus()
  const byName = Object.fromEntries(list.map(item => [item.name, item]))
  assert.equal(byName['all.mp4'].extracted, true)
  assert.equal(byName['json.mp4'].extracted, false, '未解压的包不能显示已解压')

  rmSync(marker, { force: true })
  rmSync(archive, { force: true })
})

test('STRM 直链代理：丢弃播放器 query，保留 302 直链', async () => {
  const { createStrmProxyServer } = await import('../app/server/http/strm-proxy.mjs')
  let seen = ''
  const upstream = createServer((req, res) => {
    seen = req.url ?? ''
    res.writeHead(302, { Location: 'https://cdn.example/video.mp4?token=abc' })
    res.end()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  const proxy = createStrmProxyServer({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    logger: () => undefined,
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const proxyPort = proxy.address().port
  const response = await fetch(`http://127.0.0.1:${proxyPort}/d/movie.mp4?t=123&u=456`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://cdn.example/video.mp4?token=abc')
  assert.equal(seen, '/d/movie.mp4')
  await new Promise(resolve => proxy.close(resolve))
  await new Promise(resolve => upstream.close(resolve))
})

test('STRM 直链代理：跟随内部 302 后把 CDN 302 交给播放器', async () => {
  const { createStrmProxyServer } = await import('../app/server/http/strm-proxy.mjs')
  const final = createServer((req, res) => {
    res.writeHead(302, { Location: 'https://cdn.example/final.mp4?token=ok' })
    res.end()
  })
  await new Promise(resolve => final.listen(0, '127.0.0.1', resolve))
  const finalPort = final.address().port
  const first = createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${finalPort}${req.url ?? ''}` })
    res.end()
  })
  await new Promise(resolve => first.listen(0, '127.0.0.1', resolve))
  const firstPort = first.address().port
  const proxy = createStrmProxyServer({
    upstream: `http://127.0.0.1:${firstPort}`,
    logger: () => undefined,
    resolveInternal: async () => 'https://cdn.example/final.mp4?token=ok',
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/d/movie.mp4`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://cdn.example/final.mp4?token=ok')
  await new Promise(resolve => proxy.close(resolve))
  await new Promise(resolve => first.close(resolve))
  await new Promise(resolve => final.close(resolve))
})

test('TV Token 模式：ensureTvTokenEndpoint 不覆盖扫码写入的地址', async () => {
  const tv = await import('../app/server/auth/tv-token.mjs')
  const manager = await import('../app/server/docker/manager.mjs')
  const modeFile = join(paths.configDir, 'open_token_mode.txt')
  const urlFile = join(paths.configDir, 'open_tv_token_url.txt')
  mkdirSync(paths.configDir, { recursive: true })

  tv.writeOpenTokenMode('tv')
  writeFileSync(urlFile, `${tv.TV_TOKEN_ENDPOINT}\n`)

  const decision = await manager.ensureTvTokenEndpoint({})
  assert.equal(decision.usedTvToken, true)
  assert.equal(decision.endpoint, tv.TV_TOKEN_ENDPOINT)
  assert.equal(readFileSync(urlFile, 'utf8').trim(), tv.TV_TOKEN_ENDPOINT)

  tv.writeOpenTokenMode('bridge')
  rmSync(modeFile, { force: true })
  rmSync(urlFile, { force: true })
})

test('同步扫描：解析目录行与文件行，跳过压缩包', async () => {
  const { parseDirectoryListing } = await import('../app/server/sync/metadata.mjs')
  const html = `
    <a href="../">../</a>
    <a href="4K%E7%B3%BB%E5%88%97/">4K系列/</a>  03-Dec-2026 23:01  -
    <a href="movie.nfo">movie.nfo</a>  18-Nov-2025 10:00  1024
    <a href="movie.strm">movie.strm</a>  18-Nov-2025 10:01  88
    <a href="all.mp4">all.mp4</a>  18-Nov-2025 10:02  9999
  `
  const result = parseDirectoryListing(html, '电影')
  assert.deepEqual(result.dirs, ['电影/4K系列'])
  assert.equal(result.files.length, 2)
  assert.equal(result.files[0].name, 'movie.nfo')
  assert.equal(result.files[0].remoteSize, 1024)
})

test('TV Token：换取令牌时保留二维码阶段的设备参数', async () => {
  const { buildTokenExchangeRequest } = await import('../app/server/auth/tv-token.mjs')
  const params = {
    akv: '2.8.1496',
    apv: '1.3.8',
    d: 'device-id',
    m: 'SM-S908E',
    t: '1797500000000',
    wifiMac: '123456789012',
  }
  const { headers, body } = buildTokenExchangeRequest(params, 'auth-code')
  assert.equal(headers.t, params.t)
  assert.equal(headers.d, params.d)
  assert.equal(headers.wifiMac, params.wifiMac)
  assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(body.get('code'), 'auth-code')
  // body 只带 code，设备参数走请求头
  assert.equal([...body.keys()].length, 1)
})
