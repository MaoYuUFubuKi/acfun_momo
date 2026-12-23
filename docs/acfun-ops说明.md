# acfun-ops.json 说明

插件自己的运行配置，存在插件 `data/acfun-ops.json`。设置页改的就是这份，缺的字段用默认值（默认值见 `lib/settings.js`）。模板看 `docs/acfun-ops.example.json`。

| 字段 | 说明 |
|---|---|
| `accounts.masterUid` | 主人的 A 站 uid，只记 id，不用登录 |
| `logPath` | 动作日志写哪，相对插件目录，空 = 不写 |
| `comment.minGapSeconds` / `maxAgeDays` | 评论最小间隔秒数、防挖坟天数 |
| `article.category` | 发文章默认分区 |
| `signin.via` | `auto` / `mobile` / `web` |
| `prefer` | 跑 A 站优先 `auto` / `web` / `mobile` |
| `readOnly` | `true` 时所有会发出去 / 改状态的动作都拒绝 |
| `features` | 各工具开关，默认全开；设置页可逐项关 |
| `flow.path` | `acfun_flow` 读的步骤文件，默认 `data/flow.json` |
| `proactive.enabled` | 是否启用插件自己的定时器 |
| `proactive.file` | 导出的计划文件（备查用），空 = `data/proactive-schedule.json` |
| `proactive.rules` | `trigger.json` 路径 |
| `proactive.selfWake` | 是否允许插件自己叫醒会话 |
| `proactive.sessionId` | 叫醒的会话 id；空 = 用 `trigger.json` 的 `target` 或最近调用工具的会话 |
| `live.checkIntervalSec` / `recordMaxMinutes` / `outDir` | 直播监控检查间隔、最长录制分钟数、录制目录 |
| `bananaReturn.*` | 自动回蕉：开关、回投类型、比例、最低余额、单次上限等 |
| `favorite.folderId` | 视频默认收藏夹，空 = 第一个夹子 |
| `watch.enabled` / `intervalSec` | 消息监听开关 / 间隔秒数 |
| `watch.commentBatch` / `maxWaitMinutes` | 攒几条评论 / 最多攒多久再统一推送 |
| `patrol.articleIds` | 要巡逻评论的文章 id 列表 |
| `patrol.limitPerArticle` / `statePath` | 每篇取多少条 / 巡检状态文件 |
| `patrol.includeFeeds` / `feedsLimit` / `includeDm` | 是否顺带看关注动态、看几条、是否读私信 |
| `editor.cdpPort` / `shotDir` | 发文用的无头 Chrome 端口 / 截图目录 |
| `web.cdpPort` / `shotDir` | 消息中心/私信/直播礼物用的 Chrome 端口 / 截图目录 |
| `mobile.deviceSerial` / `shotDir` / `coords` / `dmList` | adb 设备序列号、截图目录、手机点击坐标、私信列表坐标 |

注意：`accounts.masterUid`、`mobile.deviceSerial`、`proactive.rules`、`live.outDir` 这些是个人环境的值，别提交到仓库。
