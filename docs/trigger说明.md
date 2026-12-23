# trigger.json 说明

配合 `流程.md` 的触发规则。`流程.md` 写「干什么」（步骤、工具、判据），这里写「什么时候 / 什么条件下叫醒会话」。

## 顶层

| 字段 | 必填 | 说明 |
|---|---|---|
| `version` | 是 | 现在固定 1 |
| `flow` | 否 | 对应的流程文档文件名，默认 `流程.md` |
| `time_zone` | 否 | cron 按时区算，默认 `Asia/Shanghai` |
| `target` | 否 | 叫醒哪个会话，`{ "mode": "resume", "session_id": "..." }`。不写就用最近调用过 A 站工具的那个会话（data/wake-target.json） |
| `rules` | 是 | 规则数组 |

## 规则的两种 on

### 1. `on: "event"` —— 门铃（有事才叫）

| 字段 | 说明 |
|---|---|
| `id` | 唯一 id |
| `name` | 给人看的名字 |
| `event` | 现在只支持 `new_comment`：消息监听发现评论数变多 |
| `poll` | 谁去看门铃：`{ "by": "watch", "every_seconds": 180 }`，由插件的消息监听定时器去查 |
| `prompt` | 叫醒会话时说的话；可用 `{{count}}`（新增条数）、`{{details}}`（哪篇 +N） |
| `flow_sections` | 对应 `流程.md` 哪几节（给人看 / 对照用） |
| `tools` | 提示模型该用哪些工具 |

### 2. `on: "cron"` / `every_seconds` / `at` —— 闹钟（到点就叫）

| 字段 | 说明 |
|---|---|
| `on` | `cron`（或直接给 `cron` 字段）、`interval`（或给 `every_seconds` 秒数）、`at`（ISO 时间，一次） |
| `cron` / `every_seconds` / `at` | 三选一 |
| `prompt` | 叫醒会话时说的话；写「看流程.md 哪一节」，别把步骤抄一遍 |
| `respect_quiet_hours` | 是否避开安静时段，默认 `false`（巡视/养号需要夜里响） |
| `flow_sections` | 对应 `流程.md` 哪几节 |
| `respect_quiet_hours` | 同上 |

## 插件怎么用它

- `trigger.json`（配置 `proactive.rules` 指向的文件）是人改的源；
- 插件自己的定时器每 20 秒检查一次其中的 cron 规则，到点就调 DSH agents 叫醒会话；
- 消息监听（`watch.intervalSec`，默认 180 秒）读消息中心的评论 / 赞 / @我的 / 礼物 / 站内公告 / 系统通知，有新的就按 `watch-new-comment` 规则的 prompt 叫醒；私信另有一轮轮询；
- `acfun_proactive(action=apply)` 只是把计划导出到 `proactive.file`（空 = `data/proactive-schedule.json`）备查，叫醒不依赖这份导出的文件。

## 改完之后

改 `trigger.json` 后直接生效；要手动导出计划就调一次 `acfun_proactive(action=apply)`。
