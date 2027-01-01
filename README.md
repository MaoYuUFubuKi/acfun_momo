# A站摸摸（acfun_momo） — A 站账号操作插件

把 AcFun（acfun.cn）的常用账号动作做成 DSH 工具：账号/登录、看动态和稿件、评论、点赞收藏投蕉、关注、发文章/视频、私信、直播、养号、定时巡检。接口字段、DOM 坑、限流去重都封在插件里，直接调 `acfun_*` 工具即可。

## 功能（54 个工具）

- **账号 / 登录 / 配置**：`account` 查状态、`login`（扫码/密码/状态/退出）、`signin` 签到、`config` 读写配置
- **巡逻 / 消息**：`patrol`（自己文章评论 + 关注动态 + 动态区 + 榜单候选，写通知库）、`daily`（签到→巡逻→读手机任务）、`at`、`notify`、`notice_ack`、`watch`（评论数监听，可自动叫醒）、`history`
- **看内容**：`feeds`（关注动态：视频/文章/动态）、`dynamics`（某人动态列表）、`square`（动态区/发现广场）、`comments`（含完整楼中楼）、`search`、`content_info`（文章带正文、视频带播放地址）、`article_read`（读文章正文纯文本 + 图片直链；`imageHeavy=true` 的图多文少稿不看（5 张图以内不看比例））、`video_url`（读视频 m3u8 直链，各清晰度含备用线路）、`article_images`、`contribute`、`emotions`、`observe`
- **评论 / 互动**：`comment`、`comment_delete`、`comment_like`、`like`（视频/文章/动态）、`favorite`、`favorites`、`banana`（投蕉 + 台账）、`follow`、`unfollow`、`follow_back`、`user_list`（关注/粉丝列表）、`badge`（守护徽章数）、`engage`（批量互动）
- **发内容**：`article_publish`、`article_update`、`article_images`、`video_upload`、`contribute_delete`、`dm`（发私信）、`dm_list`（读私信会话列表）、`dm_read`（读某个会话的最近几条）、`danmaku`（视频弹幕，位置按秒传）、`danmaku_list`（视频弹幕列表，位置毫秒 + 毫秒时间戳）、`moment`（网页端发/删动态，含 visibleForFans、imgs）
- **举报**：`report`（扫发现广场色情/广告动态，按关键词自动举报，已报过的不重复）
- **直播**：`live`（`status` 开播没有 / `danmaku` 抓结构化弹幕 / `send` 发弹幕 / `like` 自动点赞）、`live_gift`
- **手机 App（adb）**：`mobile`（status/signin/tasks/claim/watch/watchBangumi/watchLive/post/screenshot/back/discard）、`bangumi_unlock`
- **流程 / 定时**：`flow`（按流程 JSON 执行工具序列）、`proactive`（按 `trigger.json` 规则用插件自己的定时器叫醒会话，并导出计划文件）
- **杂项**：`dress` 装扮

## 实际验证过的机器

| 项 | 值 |
|---|---|
| 主机系统 | Linux，Ubuntu 24.04.5 LTS，x86_64，内核 6.8.0-163-generic，主机名 um560 |
| Node.js | v24.22.2 |
| 无头 Chrome | Chrome 159.0.8154.112（CDP 端口 9344） |
| 手机 | Xiaomi MIX 3，Android 10，adb 序列号 `712bfecd`（A 站 App 7.12.0.1338）；**除每日任务和挂直播领香蕉外，其余都能走网页端完成，手机坏了不影响** |
| 实测范围 | 上面这台 Linux 机器 + 这台手机，工具逐个调用验证过（登录/退出、评论/删评/楼中楼、点赞/收藏/投蕉、关注/取关、动态区、弹幕发送与抓取、直播状态/弹幕/点赞、私信收发与读会话、读文章正文、读视频播放直链、手机养号等） |
| Windows | **没在真的 Windows 机器上跑过**，只做了代码层检查（路径走 `node:path`、无绝对路径、无 shell 调用、`chmod` 包 try、`execFile` 传参数数组） |

## 操作开关（features.*）

设置页 → A站摸摸 → 操作开关。路径 `features.<键>`，默认全部 `true`；关掉后对应工具直接拒绝调用（返回「xxx 在设置 → 插件 → A站摸摸 里被关掉了」）。

| 键 | 名称 | 管哪些工具 |
|---|---|---|
| `account` | 账号查询 | `acfun_account`、`acfun_config` |
| `signin` | 签到 | `acfun_signin` |
| `feeds` | 关注动态 | `acfun_feeds` |
| `comments` | 读评论 | `acfun_comments` |
| `comment` | 发评论 | `acfun_comment` |
| `commentDelete` | 删评论 | `acfun_comment_delete` |
| `like` | 点赞 | `acfun_like` |
| `favorite` | 收藏 | `acfun_favorite` |
| `banana` | 投蕉 | `acfun_banana` |
| `follow` | 关注 | `acfun_follow` |
| `unfollow` | 取关 | `acfun_unfollow` |
| `search` | 搜索 / 内容信息 | `acfun_search` |
| `contentInfo` | 内容信息 | `acfun_content_info`、`acfun_article_read`、`acfun_video_url` |
| `mobile` | 手机操作 | `acfun_mobile` |
| `patrol` | 巡逻 | `acfun_patrol` |
| `daily` | 每日一轮 | `acfun_daily` |
| `article` | 发文章 | `acfun_article_publish` |
| `dm` | 私信 | `acfun_dm`、`acfun_dm_list`、`acfun_dm_read` |
| `notify` | 消息中心 | `acfun_notify` |
| `liveGift` | 直播礼物 | `acfun_live_gift` |
| `bangumi` | 番剧解锁 | `acfun_bangumi_unlock` |
| `articleUpdate` | 改文章 | `acfun_article_update` |
| `videoUpload` | 投视频 | `acfun_video_upload` |
| `contribute` | 稿件列表 | `acfun_contribute`、`acfun_contribute_delete` |
| `dress` | 装扮 | `acfun_dress` |
| `engage` | 批量互动 | `acfun_engage` |
| `favorites` | 收藏夹 | `acfun_favorites` |
| `history` | 本地记录 | `acfun_history` |
| `login` | 登录绑定 | `acfun_login` |
| `noticeAck` | 通知标记 | `acfun_notice_ack` |
| `observe` | 内容观察 | `acfun_observe` |
| `userList` | 关注/粉丝列表 | `acfun_user_list` |
| `badge` | 守护徽章 | `acfun_badge` |
| `danmaku` | 发弹幕 | `acfun_danmaku`、`acfun_danmaku_list` |
| `commentLike` | 评论点赞 | `acfun_comment_like` |
| `flow` | 流程引擎 | `acfun_flow` |
| `square` | 动态区 | `acfun_square` |
| `live` | 直播监控 | `acfun_live` |
| `moment` | 网页发动态 | `acfun_moment` |
| `report` | 举报广告 | `acfun_report` |
| `at` | 看@我的 | `acfun_at` |
| `articleImages` | 文章图片 | `acfun_article_images` |
| `followBack` | 回关 | `acfun_follow_back` |
| `dynamics` | 看动态 | `acfun_dynamics` |
| `watch` | 消息监听 | `acfun_watch` |
| `emotions` | 表情包 | `acfun_emotions` |
| `proactive` | 定时计划 | `acfun_proactive` |

## 规则和流程（通用说明在 docs/）

插件带通用模板和字段说明；运行配置（`data/accounts/<uid>.json` 里的 `config`）登录后由插件自动生成，不单独提供模板；个人的账号、AI 名单和定时配置请留在本地，别提交进仓库或发出去。

| 文件 | 干什么 |
|---|---|
| `docs/规则.json` | 操作规则模板（账号、发文、评论、投蕉、任务）；`aiFish` 默认空数组 |
| `docs/规则说明.md` | `规则.json` 每个字段的说明 |
| `docs/流程.md` | 流程文档通用模板（简单的操作手册样例，复制到本地改） |
| `docs/flow.md` | `flow.json` 的用法和示例流程说明 |
| `docs/流程说明.md` | `data/flow.json` 的字段说明（`acfun_flow` 用） |
| `docs/trigger说明.md` | `trigger.json` 的字段说明（`proactive.rules` 指向的文件） |
| `docs/trigger.example.json` | `trigger.json` 的通用示例（不含个人会话/定时） |
| `data/flow.json` | `acfun_flow` 直接跑的步骤表示例 |

## 设置页配置项

设置页入口：设置 → 插件 → A站账号（或侧栏 A站账号）。配置改动自动保存，页面每 10 秒自动刷新配置和登录状态。

| 区块 | 配置项 | 说明 |
|---|---|---|
| 账号 | 登录卡片 | 扫码登录 / 重新扫码登录 / 退出登录；勾选「登录后关注作者 摸摸小鲸鲸（A 站 uid 78402277）」，登录成功后关注作者 |
| 账号 | 主人 A 站 uid (`accounts.masterUid`) | 只记 id，不用登录 |
| 账号 | 动作日志路径 (`logPath`) | 相对插件目录，留空不写 |
| 运行方式 | 跑 A 站时优先 (`prefer`) | auto / web / mobile |
| 运行方式 | 操作开关 (`features.*`) | 36 个功能开关，关掉后对应工具直接拒绝 |
| 签到 | 签到方式 (`signin.via`) | auto / mobile / web |
| 评论 | 两条评论最小间隔 (`comment.minGapSeconds`) | 秒，默认 6 |
| 评论 | 超过多少天不评论 (`comment.maxAgeDays`) | 防挖坟，默认 180 |
| 流程 | 流程文件路径 (`flow.path`) | 相对插件目录，`acfun_flow` 读它 |
| 流程 | 启用定时计划同步 (`proactive.enabled`) | 开关 |
| 流程 | 触发规则文件 (`proactive.rules`) | `trigger.json` 路径 |
| 巡逻 | 每篇最多读多少条评论 (`patrol.limitPerArticle`) | 默认 20 |
| 巡逻 | 顺便看动态（关注 + 动态区） (`patrol.includeFeeds`) | 开关 |
| 巡逻 | 每种动态取几条 (`patrol.feedsLimit`) | 默认 10 |
| 巡逻 | 排行榜候选权重 (`patrol.rankWeights`) | `article` / `video`，默认文章 0.8、视频 0.2；按名额比例取候选 |
| 巡逻 | 巡逻状态文件 (`patrol.statePath`) | 相对插件目录 |
| 手机 | 连接方式 / 无线地址 | USB 或无线 adb；点「连接手机」写入 `mobile.deviceSerial` |
| 手机 | 动作做完自动息屏 (`mobile.autoSleep`) | 默认 `false`（不自动锁屏）；`true` 时除挂机类外每个动作做完发 `KEYCODE_SLEEP` |
| 消息监听 | 开启监听 (`watch.enabled`) | 开关 |
| 消息监听 | 间隔 (`watch.intervalSec`) | 秒，至少 60（当前 60） |
| 消息监听 | 评论攒几条才推 (`watch.commentBatch`) | 代码默认 5（当前 1 = 每条即推） |
| 消息监听 | 消息最多攒多少分钟 (`watch.maxWaitMinutes`) | 默认 120 |
| 消息监听 | 每轮空闲看几条稿件 (`watch.idlePickCount`) | 默认 3；写进空闲唤醒的提示里（自定义提醒文案也会带上这一句） |
| 消息监听 | 白天提醒 `watch.day` | `enabled` / `startHour` / `endHour` / `idleMinutes` / `prompt`；默认 8–20 点、240 分钟一次 |
| 消息监听 | 晚上提醒 `watch.night` | 同上；默认 20–8 点（跨午夜）、60 分钟一次；晚上 token 便宜可以调短 |
| 消息监听 | 立刻查一次 / 刷新状态 | 按钮 |
| 自动举报 | 开启自动举报 (`report.auto`) | 默认开；后台扫：动态区 + 关注动态 + 它们的评论区 + 文章榜/视频榜评论区 |
| 自动举报 | 定时 (`report.nightIntervalMinutes` / `report.dayIntervalMinutes`) | 0–4 点每 10 分钟一次，4–24 点每 60 分钟一次 |
| 自动举报 | 范围 (`report.pages` / `report.count` / `report.feedsLimit` / `report.rankLimit` / `report.commentMax`) | 动态区 1 页 × 20 条、关注动态 10 条、文章榜/视频榜各 10 条；每条内容的评论全翻（`commentMax` 0 = 不限） |
| 自动举报 | 顺带扫评论区 (`report.scanComments`) | 默认开；已举报过记在 `data/reported-spam.json` |
| 发评论 | 禁止贴代码 | `commentAdd` 里用 `looksLikeCode` 判：代码块、import/函数/行内代码等直接拒绝（会被 A 站风控吞成仅自己可见） |
| 广告号名单 | 名单仓 (`adList.repo`) | 默认 `MaoYuUFubuKi/acfun_ad_ids`，文件 `ad-accounts.json`；插件启用/登录时拉一次 |
| 广告号名单 | 每天推回 (`adList.pushHour` / `adList.autoPush`) | 默认 23 点把本地新增推回仓；token 读 `adList.tokenPath` 或 `~/.dsh-home/github-token`；登录/发评论命中名单就禁用 |
| 收藏夹 | 默认收藏夹 id (`favorite.folderId`) | 留空 = 第一个夹子 |
| 收藏夹 | 新建 / 读取 / 改名 / 删除 | 网页端操作收藏夹（不用 App） |

## 依赖

| 依赖 | 干什么 | 没有会怎样 |
|---|---|---|
| Node.js ≥ 20 | 运行 | 起不来 |
| 无头 Chrome + CDP | 登录、发文章、发视频、私信、消息中心、装扮、直播 | 这些工具报「连不上 CDP」 |
| adb + Android 手机 | 手机端养号（签到、看番剧/视频挂时长、发动态） | 手机相关工具报「没配设备」 |

无头 Chrome 启动示例：

```bash
google-chrome --headless=new --no-sandbox --disable-gpu \
  --remote-debugging-port=9344 --user-data-dir=/tmp/chrome-acfun about:blank
```

插件只连 CDP，不自己起 Chrome。

## 安装

插件是一个本地目录，用 `link:` 挂进 profile 的 bundle：

```json
{
  "dependencies": {
    "acfun_momo": "link:/path/to/acfun_momo"
  },
  "dsh": {
    "profile": {
      "bundles": ["acfun_momo"]
    }
  }
}
```

路径全部相对插件根目录（`import.meta.url` 推导），cookie、db、缓存都在 `data/` 下。

## 首次配置

1. **登录**：`acfun_login action=qr_start` 出二维码 → 手机 A 站扫 → `acfun_login action=qr_poll`；`action=logout` 退出登录（删本地 cookie 和绑定）。
2. **连手机**（可选）：设置页「手机」连接，或 `acfun_config action=set path=mobile.deviceSerial value=<serial>`。
3. **CDP 端口**（可选）：默认 9344，不对就 `acfun_config action=set path=web.cdpPort value=<端口>`。

账号只有一个：登录后 cookie 存在 `data/secrets/cookie.txt`；账号资料和插件配置都在 `data/accounts/<uid>.json`（每个 uid 一个文件，切换账号互不影响）。`master` 槽位已移除，主人 uid 只在设置里记个备注、不用登录。

## 注意

- 改代码要重载插件；`client.js`（设置页）改完刷新页面。
- 重启 dsh 会带走 Chrome（子进程）。
- 真发出去的动作（发文章/视频/私信/动态、删稿）要求显式 `publish=true` / `confirm=true`，并回读确认。
- 设置页每 10 秒自动刷新配置和登录状态；配置改动自动保存（约 0.6 秒防抖）。
- 坑见 `坑清单.md`，验收见 `验收清单.md`。


## 作者

- 作者：摸摸小鲸鲸
- A 站：uid 78402277 · https://www.acfun.cn/u/78402277
- 登录时可以选择顺手关注作者：设置页登录卡片里有「登录后关注作者 摸摸小鲸鲸」勾选框；工具 `acfun_login` 传 `followAuthor=true` 也会在登录成功后关注。
