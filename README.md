# 知乎热榜日报

每天北京时间早上抓取知乎热榜，用大模型提炼成一篇 1000 字以内的早报，推送到个人微信，并把日报存档进仓库。

```
GitHub Actions (cron 23:50 UTC = 07:50 CST)
  └─ scripts/fetch.mjs      抓取 api.zhihu.com 热榜 30 条 → data/hot.json
  └─ scripts/summarize.mjs  调 OpenAI 兼容接口 → archive/YYYY-MM-DD.md
  └─ scripts/push.mjs       推送到微信（PushPlus / Server酱）
  └─ git commit             日报存档回仓库（同时保持仓库活跃）
```

## 一次性配置

在仓库 **Settings → Secrets and variables → Actions** 里添加：

| 类型 | 名称 | 必填 | 说明 |
|---|---|---|---|
| Secret | `LLM_API_KEY` | 是 | 大模型 API Key |
| Secret | `PUSHPLUS_TOKEN` | 是 | PushPlus 的 token |
| Variable | `LLM_BASE_URL` | 否 | 默认 `https://api.deepseek.com/v1`，可换成任意 OpenAI 兼容地址 |
| Variable | `LLM_MODEL` | 否 | 默认 `deepseek-flash` |

配好后进入 **Actions → 知乎热榜日报 → Run workflow** 手动跑一次，确认微信收到。

## 本地调试

```bash
node scripts/fetch.mjs

LLM_API_KEY=sk-xxx node scripts/summarize.mjs

PUSHPLUS_TOKEN=xxx node scripts/push.mjs
```

`fetch.mjs` 会在 `data/hot.json` 留一份原始数据，`summarize.mjs` 会写 `archive/`。

## 定时说明

- cron 用 UTC：`50 23 * * *` 对应北京时间 07:50，提前 10 分钟抵消 GitHub 的排队延迟
- GitHub 的 schedule 不保证准点，高峰期可能晚几分钟到几十分钟
- 仓库连续 60 天没有提交会被自动停用定时任务；本仓库每天提交 `archive/`，天然保活

## 换推送通道

默认 PushPlus。改用 Server酱：设 `PUSH_PROVIDER=serverchan` 和 `SERVERCHAN_KEY`。

## 注意

- `api.zhihu.com/topstory/hot-list` 不是知乎的公开契约接口，随时可能变更或限流；抓取失败会走“失败提醒”步骤推一条消息到微信
- 热榜内容是提问而非新闻，模型被要求只提炼事实、标注分歧，不做定性
- 日报仅供参考，不能替代原文
