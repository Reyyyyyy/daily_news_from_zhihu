#!/usr/bin/env node
// 调用 OpenAI 兼容接口，把 data/hot.json 提炼成日报，写入 archive/
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const BASE = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const KEY = process.env.LLM_API_KEY;
const MODEL = process.env.LLM_MODEL || 'deepseek-flash';

if (!KEY) {
  console.error('缺少环境变量 LLM_API_KEY');
  process.exit(1);
}

let hot;
try {
  hot = JSON.parse(await readFile('data/hot.json', 'utf8'));
} catch (err) {
  console.error('读不到 data/hot.json，请先运行 fetch.mjs：' + err.message);
  process.exit(1);
}

const now = new Date();
const dateCN = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'long',
  day: 'numeric',
  weekday: 'long',
}).format(now);
const fileDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(now);

const list = hot.items
  .slice(0, 30)
  .map((it, i) => {
    const tag = it.tag === 'new' ? '｜新上榜' : '';
    return `${i + 1}. ${it.title}\n热度：${it.heat || '未知'}｜回答数：${it.answers}${tag}\n摘要：${it.excerpt || '（无）'}\n链接：${it.url}`;
  })
  .join('\n\n');

const SYSTEM = [
  '你是一名严谨的中文新闻编辑，负责把知乎热榜整理成一份 3 分钟能读完的早报。',
  '硬性要求：',
  '1. 只使用给定材料里的事实，不补充、不推测、不编造数字和细节。',
  '2. 争议性话题只陈述事实和主要分歧，不做单方面定性，不带情绪。',
  '3. 语言简洁、信息密度高，不写“根据您提供的信息”之类的废话。',
  '4. 全文不超过 1000 个汉字。',
].join('\n');

const USER = `今天是${dateCN}。以下是知乎热榜前 30 条原始数据：

${list}

请输出 Markdown 早报，严格按以下结构：

# 知乎热榜早报 · ${dateCN}

> 一句话概括今天热榜的整体风向（不超过 40 字）

## 三句话看今天
1. …
2. …
3. …

## 今日 5 条
### 1. 标题
- 事实：一句话说清发生了什么（不超过 50 字）
- 看点：为什么值得关注 / 关键分歧（1~2 句）
- 链接：…

（共 5 条，按重要程度排序，不必与热度顺序一致）

## 分类速览
**时政财经**
- 标题（热度）
**科技 AI**
- …
**社会民生**
- …
**文娱体育**
- …
**生活健康**
- …

## 可以忽略的噪音
一句话点名 1~2 条信息量低的条目。

注意：某个分类没有合适条目就整段省略；速览每条一行，只写标题和热度；所有链接必须来自上面给定的链接。`;

const res = await fetch(`${BASE}/chat/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: USER },
    ],
    temperature: 0.4,
    max_tokens: 2500,
    // 关掉思考模式：这类摘要任务不需要长链推理，开着会多花 10 倍左右输出 token
    thinking: { type: 'disabled' },
  }),
});

const raw = await res.text();
let data = null;
try {
  data = JSON.parse(raw);
} catch {
  console.error(`模型返回的不是 JSON（HTTP ${res.status}）：${raw.slice(0, 300)}`);
  process.exit(1);
}
if (!res.ok) {
  console.error(`模型调用失败（HTTP ${res.status}）：${data?.error?.message || raw.slice(0, 300)}`);
  process.exit(1);
}

let digest = (data?.choices?.[0]?.message?.content || '').trim();
if (!digest) {
  console.error('模型没有返回内容');
  process.exit(1);
}
if (data.usage) {
  console.log(
    `tokens: 输入 ${data.usage.prompt_tokens} / 输出 ${data.usage.completion_tokens} / 合计 ${data.usage.total_tokens}`
  );
}
if (!digest.startsWith('#')) digest = `# 知乎热榜早报 · ${dateCN}\n\n${digest}`;

await mkdir('archive', { recursive: true });
await writeFile(`archive/${fileDate}.md`, digest + '\n', 'utf8');
await writeFile('archive/latest.md', digest + '\n', 'utf8');
console.log(digest);
