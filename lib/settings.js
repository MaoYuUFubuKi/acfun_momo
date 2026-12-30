// 插件配置：默认值 + JSON 文件读写。
//
// 所有“会变的东西”都放这里：cookie 路径、文章 ID、手机坐标、巡逻参数。
// 代码里不再写死；配置文件可以被设置页和 acfun_config 工具改。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// 插件根目录：lib/ 的上一级。所有数据都相对它存，插件可以整个搬走。
export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const DATA_DIR = join(PLUGIN_ROOT, 'data')
export const DEFAULT_CONFIG_PATH = join(DATA_DIR, 'acfun_momo.json')

/** 唯一登录账号的 cookie 文件：data/secrets/cookie.txt */
export function cookiePathFor() {
  return join(DATA_DIR, 'secrets', 'cookie.txt')
}

/** 当前登录账号的 uid（从 cookie 里的 auth_key 解）；没登录返回 '' */
export function currentUid() {
  try {
    const raw = readFileSync(cookiePathFor(), 'utf8')
    const m = raw.match(/(?:^|;\s*)auth_key=([^;]+)/)
    return m ? decodeURIComponent(m[1]).trim() : ''
  } catch {
    return ''
  }
}

/** 某个 uid 的账号配置文件（资料 + 该账号的插件配置） */
export function accountFileFor(uid) {
  return uid ? join(DATA_DIR, 'accounts', String(uid) + '.json') : ''
}

/** 当前账号的配置文件路径；没登录时用 data/acfun_momo.json 兜底 */
export function currentConfigPath() {
  const uid = currentUid()
  return uid ? accountFileFor(uid) : DEFAULT_CONFIG_PATH
}

// 配置里存的是相对插件根的路径，换机器不用改。
const PATH_FIELDS = [
  ['logPath'],
  ['patrol', 'statePath'],
  ['mobile', 'shotDir'],
  ['editor', 'shotDir'],
  ['web', 'shotDir'],
  ['flow', 'path'],
  ['proactive', 'file'],
  ['proactive', 'rules'],
  ['live', 'outDir'],
  ['oplog', 'path'],
  ['oplog', 'nasPath'],
]

function resolveField(value) {
  if (typeof value !== 'string' || !value) return value
  return isAbsolute(value) ? value : join(PLUGIN_ROOT, value)
}

function relativizeField(value) {
  if (typeof value !== 'string' || !value) return value
  if (!isAbsolute(value)) return value
  const rel = relative(PLUGIN_ROOT, value)
  return rel.startsWith('..') ? value : rel.replace(/\\/g, '/')
}

export function normalizeSettings(settings) {
  const s = mergeSettings({}, settings)
  for (const field of PATH_FIELDS) {
    if (field.length === 1) s[field[0]] = resolveField(s[field[0]])
    else if (s[field[0]]) s[field[0]][field[1]] = resolveField(s[field[0]][field[1]])
  }
  return s
}

export function relativizeSettings(settings) {
  const s = mergeSettings({}, settings)
  for (const field of PATH_FIELDS) {
    if (field.length === 1) s[field[0]] = relativizeField(s[field[0]])
    else if (s[field[0]]) s[field[0]][field[1]] = relativizeField(s[field[0]][field[1]])
  }
  return s
}

// 手机坐标：全部用比例（0~1），运行时按「截图尺寸 × 比例」换算。
// 这样换分辨率不用改代码，也不依赖 1080x2340。
export const DEFAULT_COORDS = {
  tabLive: [0.078, 0.1226],      // 首页顶部「直播」tab（2026-12-22 实测）
  liveFollowFirst: [0.278, 0.483], // 直播 tab → 我的关注里正在直播的第一个（AC娘本体 2026-12-22 实测）
  liveRecommendFirst: [0.24, 0.64], // 直播 tab → 推荐直播第一张卡片（备用）
  tabVideo: [0.1435, 0.9231],
  tabDiscover: [0.4009, 0.9231],
  tabMine: [0.8944, 0.9231],
  messagesIcon: [0.9009, 0.0632],
  fansCount: [0.3648, 0.2274],
  messageTabComment: [0.1435, 0.1534],
  messageTabLike: [0.3787, 0.1534],
  messageTabAt: [0.6074, 0.1534],
  messageTabGift: [0.8537, 0.1534],
  signInButton: [0.9009, 0.1308],
  taskCenter: [0.1528, 0.8427],
  // 2026-11-29 实测任务中心顺序（y 比例）：视频 0.43 / 番剧 0.7355 / 直播 0.8876
  // 之前 taskWatchVideo 和 taskWatchBangumi 标反了，看视频任务永远点进番剧列表
  taskWatchBangumi: [0.8444, 0.7355],
  taskWatchVideo: [0.8444, 0.43],
  taskWatchLive: [0.8444, 0.8876],
  rankFirst: [0.1833, 0.2064],
  // 番剧列表第一个剧（2026-11-29 实测「大风歌」标题位置）；直播列表第一个直播间
  bangumiFirst: [0.184, 0.54],
  liveFirst: [0.5, 0.3],
  // 收藏夹管理（2026-11-29 实测，App「我的」→「我的收藏」）
  mineFavorites: [0.22, 0.531],
  newFolderBtn: [0.846, 0.256],
  folderNameInput: [0.5, 0.157],
  folderDoneBtn: [0.931, 0.067],
  folderDeleteBtn: [0.312, 0.888],
  // 从收藏夹打开长视频（2026-12-12 实测）
  favVideoTab: [0.302, 0.067],
  favDefaultFolder: [0.455, 0.153],
  favFirstVideo: [0.615, 0.288],
  // 剧场路线（首页「剧场」tab → 第一个电视剧），2026-12-13 实测能直接进全屏播放
  tabTheater: [0.482, 0.118],
  theaterFirstDrama: [0.191, 0.595],
  emoteButton: [0.185, 0.951],
  composePencil: [0.938, 0.0632],
  composeText: [0.2778, 0.0855],
  composeSend: [0.8685, 0.0684],
  draftDiscard: [0.3685, 0.5641],
}

export const DEFAULT_SETTINGS = {
  // cookie 固定在 data/secrets 下，不暴露路径；这里只记主人的 A 站 uid
  // accounts 只是记录，不是代码依赖。masterUid 可留空，登录 master 后会自动记到 data/accounts.json
  accounts: {
    masterUid: '',
  },
  logPath: 'data/巡检日志.md',
  // 24 小时操作日志：enabled + until（毫秒时间戳）；到点自动停
  oplog: {
    enabled: false,
    until: 0,
    path: 'data/24h操作日志.md',
    nasPath: '',
  },
  comment: {
    minGapSeconds: 6,
    maxAgeDays: 180,
    maxReplies: 10, // 一个根评论下最多接几条回复（0 = 不限制）
  },
  article: {
    // 默认分区（发文章不传 category 时用）
    category: '生活/日常分享',
  },
  signin: {
    // auto = 手机在线就手机签到，否则网页；mobile / web = 指定
    via: 'auto',
  },
  // 跑 A 站时优先走哪边：auto（手机在线就手机）/ web（默认）/ mobile；挂 App 任务显式用 acfun_mobile
  prefer: 'web',
  // 只读模式：true 时所有「会真的发出去 / 会改状态」的动作全部拒绝。
  // 想让它只看不动（比如新接手、或者不确定的时候）就打开这个。
  readOnly: false,
  // 每项操作的开关，false = 工具直接拒绝（设置页可改）
  features: {
    // 读
    account: true,
    status: true,
    feeds: true,
    comments: true,
    favorites: true,
    search: true,
    contentInfo: true,
    notify: true,
    history: true,
    observe: true,
    contribute: true,
    userList: true,
    badge: true,
    // 写（改状态）
    signin: true,
    like: true,
    favorite: true,
    banana: true,
    follow: true,
    unfollow: true,
    comment: true,
    commentDelete: true,
    commentLike: true,
    noticeAck: true,
    // 写（发内容，readOnly 也会拦）
    article: true,
    articleUpdate: true,
    videoUpload: true,
    dm: true,
    liveGift: true,
    bangumi: true,
    dress: true,
    engage: true,
    danmaku: true,
    // 编排
    patrol: true,
    daily: true,
    mobile: true,
    login: true,
    flow: true,
    square: true,
    live: true,
    moment: true,
    report: true,
    at: true,
    articleImages: true,
    followBack: true,
    dynamics: true,
    watch: true,
    emotions: true,
    proactive: true,
  },
  // 流程文件：人用文本编辑器改的步骤清单，acfun_flow 读它跑
  flow: { path: 'data/flow.json' },
  // proactive：trigger.json 是触发规则，插件定时器按它叫醒会话；
  // file 是导出的计划文件（给别的工具看/备查），enabled 控制计划同步
  proactive: {
    enabled: true,
    file: '',
    rules: 'docs/trigger.json',
    selfWake: true,
    sessionId: '',
  },
  // 直播监控：每隔多少秒检查在监控的直播间；开播时可选提醒 / 自动录制
  live: {
    checkIntervalSec: 60,
    recordMaxMinutes: 360,
    outDir: '',
    recordEnabled: true, // 录制总开关：false 时所有监控都不自动录（在录的也停）
  },
  // 回蕉规则（acfun_banana action=return）
  bananaReturn: {
    auto: false,       // 自动回蕉：收到礼物通知就自己还，不再叫醒会话
    autoTypes: ['article', 'video', 'moment'], // 回蕉方式：文章 / 视频 / 动态（顺序=优先顺序）
    ratio: 1,          // 回蕉比例：收到 N 根还 N×比例，向上取整、不满 1 按 1 算
    minBanana: 100,    // 香蕉低于这个数就停止自动回蕉
    oneToOneMax: 10,   // 欠的 ≤ 这个数：1:1 一次还清
    perArticle: 5,     // 欠得多时，每篇稿件投几根
    maxArticles: 6,    // 一次最多翻几篇
    maxMoments: 12,    // 没稿件时翻动态，每条 1 根，最多几条
    ask: 3,            // 来要蕉、没投过、有守护徽章：意思意思几根
    requireBadge: true, // 没投过的人要不要看守护徽章
  },
  // 收藏夹：视频收藏不传 folderId 时用这个夹子；留空 = 用第一个夹子
  favorite: {
    folderId: '',
  },
  // 消息监听：后台定时对比自己动态的评论数，发现新评论就记下来（纯 HTTP，不开 Chrome）
  watch: {
    enabled: false,
    intervalSec: 300,
    commentBatch: 5,      // 攒够几条评论才统一推送（默认 5）
    maxWaitMinutes: 120,  // 消息最多攒多少分钟就推一次（默认 120）
    idlePickCount: 3,     // 空闲唤醒时每轮看几条稿件（默认 3）
    // 没新评论时的提醒规则：白天/晚上各自一套（时段可跨午夜，含起不含止）
    day: { enabled: true, startHour: 8, endHour: 20, idleMinutes: 240, prompt: '' },
    night: { enabled: true, startHour: 20, endHour: 8, idleMinutes: 60, prompt: '' },
  },
  patrol: {
    limitPerArticle: 20,
    statePath: 'data/patrol-state.json',
    includeFeeds: true,
    feedsLimit: 10,
    // 排行榜候选的抽取权重（article / video 相对比例，不用凑成 1）
    rankWeights: { article: 0.8, video: 0.2 },
    // 巡逻时顺带读私信列表（只读，不自动回）
    includeDm: true,
  },
  // 广告号名单（uid 黑名单）：GitHub 仓一份；启用/登录时拉一次；每天 23 点把本地新增推回仓
  adList: {
    repo: 'MaoYuUFubuKi/acfun_ad_ids',
    branch: 'main',
    path: 'ad-accounts.json',
    tokenPath: '',
    autoPush: true,
    pushHour: 23,
  },
  // 自动举报广告：后台定时扫动态区 + 关注动态 + 它们的评论区 + 文章榜/视频榜评论区
  report: {
    auto: true,
    nightStartHour: 0,
    nightEndHour: 4,
    nightIntervalMinutes: 10,
    dayIntervalMinutes: 60,
    pages: 1,
    count: 20,
    feedsLimit: 10,
    rankLimit: 10,
    commentMax: 0, // 每条内容最多扫几条评论，0 = 不限
    scanComments: true,
  },
  editor: {
    // 发文章用的无头 Chrome CDP 端口（和手机坐标无关）
    cdpPort: 9344,
    shotDir: '',
  },
  web: {
    // 消息中心 / 私信 / 直播礼物 走同一个无头 Chrome
    cdpPort: 9344,
    shotDir: '',
  },
  mobile: {
    deviceSerial: '',
    shotDir: 'data/shots',
    autoSleep: false, // 每个动作做完自动息屏（默认关，做任务时不想反复锁屏解锁）
    coords: { ...DEFAULT_COORDS },
    // 消息中心里私信会话列表：第一行 y、行高、点哪一列（都是比例）
    dmList: { x: 0.2176, firstY: 0.4231, rowHeight: 0.0688 },
  },
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 深合并：用 patch 覆盖 base，数组直接替换。 */
export function mergeSettings(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(patch || {})) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = mergeSettings(out[key], value)
    else out[key] = value
  }
  return out
}

export function loadSettings(path = currentConfigPath()) {
  let saved = {}
  try {
    if (existsSync(path)) {
      const j = JSON.parse(readFileSync(path, 'utf8'))
      // 账号文件：顶层是账号资料，插件配置在 config 里；旧格式 acfun_momo.json 是平铺的
      if (j && typeof j === 'object' && j.uid && j.config && typeof j.config === 'object') saved = j.config
      else if (j && typeof j === 'object' && !j.uid) saved = j
    }
  } catch {
    saved = {}
  }
  return normalizeSettings(mergeSettings(DEFAULT_SETTINGS, saved))
}

export function saveSettings(settings, path = currentConfigPath()) {
  const merged = mergeSettings(DEFAULT_SETTINGS, relativizeSettings(settings))
  mkdirSync(dirname(path), { recursive: true })
  let profile = null
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'))
    if (j && typeof j === 'object' && j.uid) profile = j
  } catch {}
  if (profile) {
    profile.config = merged
    writeFileSync(path, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600 })
  } else {
    writeFileSync(path, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 })
  }
  return normalizeSettings(merged)
}

/** 按 'mobile.coords.signInButton' 这样的路径读。 */
export function getPath(obj, path) {
  return String(path || '')
    .split('.')
    .filter(Boolean)
    .reduce((cur, key) => (cur == null ? undefined : cur[key]), obj)
}

/** 按路径写，返回合并后的副本；不存在中间对象会创建。 */
export function setPath(obj, path, value) {
  const keys = String(path || '').split('.').filter(Boolean)
  if (!keys.length) return obj
  const out = mergeSettings({}, obj)
  let cur = out
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(cur[key])) cur[key] = {}
    cur = cur[key]
  }
  cur[keys[keys.length - 1]] = value
  return out
}
