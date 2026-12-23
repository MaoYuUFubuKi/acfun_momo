# flow.json 说明

`flow.json` 是 `acfun_flow` 跑的步骤表：把几条工具调用串成一串，一条命令跑完。只能做机械动作，需要判断或写字的（回评论、看稿子、发文）不在这里。

## 位置和运行

默认读 `data/flow.json`，可以用配置 `flow.path` 指到别的文件。

```bash
acfun_flow(action=list)          # 列出有哪些流程
acfun_flow(action=run, id=check) # 跑一条
```

## 结构

```json
{
  "flows": [
    {
      "id": "check",
      "name": "账号体检",
      "steps": [
        { "tool": "acfun_account", "args": {} },
        { "tool": "acfun_watch", "args": { "action": "status" } }
      ]
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `flows[].id` | 流程 id，`run` 时传它 |
| `flows[].name` | 给人看的名字 |
| `flows[].steps[]` | 步骤数组 |
| `steps[].tool` | 工具名，比如 `acfun_account` |
| `steps[].args` | 工具参数，可省略 |
| `steps[].when` | 条件表达式，为假就跳过这一步 |
| `steps[].save` | 把这一步的返回存进变量，后面的步骤可以用 |
| `flows[].stopOnError` | 默认 `true`，某步失败就停；`false` 则继续 |

`when` 里用的是之前 `save` 存下的结果，比如 `when: "me.ok"`。

## 变量

`{{变量名.字段}}` 取前面 `save` 的结果。整个字符串只有这一个变量时保留原类型，否则拼成字符串。

## 示例流程

`data/flow.json` 里自带这几条：

| id | 干什么 |
|---|---|
| `check` | 账号信息 + 监听状态 + 定时规则 |
| `messages` | 消息中心一轮：巡逻、@我的、礼物入账、举报广告、待办清单 |
| `patrol-night` | 夜间巡视，不跑 observe |
| `patrol-day` | 白天巡视 + 看榜 |
| `observe` | 榜单 + 关注动态 + 发现广场 |
| `feed` | 关注动态视频/文章/动态各 5 条 |
| `square` | 发现广场 20 条 |
| `signin` | 签到 |
| `nurture` | 看任务中心 + 签到 + 再看任务中心 + 息屏 |
| `banana` | 礼物入账 + 总账 + 排行榜 |

## 注意

- 步骤按顺序执行，前一步失败会停（除非流程里设了 `stopOnError: false`）。
- 挂机（看番剧、看视频、看直播）会开后台防息屏计时，别跟别的挂机步骤塞同一条 flow。
- `trigger.json` 的 prompt 可以直接写「调 `acfun_flow(action=run, id=patrol-day)`」，叫醒后就会照这条 flow 跑。
