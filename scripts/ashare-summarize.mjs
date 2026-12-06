#!/usr/bin/env node
// 读取 data/ashare.json，调用 DeepSeek 生成 A 股复盘，写入 archive/ashare/
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';

const BASE = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const KEY = process.env.LLM_API_KEY;
const MODEL = process.env.LLM_MODEL || 'deepseek-flash';

if (!KEY) {
  console.error('缺少环境变量 LLM_API_KEY');
  process.exit(1);
}

const facts = JSON.parse(await readFile('data/ashare.json', 'utf8'));

if (facts.skip) {
  console.log(`非交易日（数据日期 ${facts.tradeDate}），跳过本次推送`);
  process.exit(0);
}

const [y, m, d] = String(facts.tradeDate).split('-').map(Number);
const tradeDay = new Date(Date.UTC(y, m - 1, d, 4));
const dateCN = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'long',
  day: 'numeric',
  weekday: 'long',
}).format(tradeDay);
const fileDate = facts.tradeDate;

const pct = (v) => (v == null || Number.isNaN(v) ? '—' : `${v > 0 ? '+' : ''}${v}%`);
const yi = (v) => (v == null || Number.isNaN(v) ? '—' : `${v} 亿`);

const indexLines = facts.indices.map((i) => `${i.name} ${i.price}（${pct(i.pct)}，成交 ${yi(i.amountYi)}）`).join('\n');

const sectorLines = facts.industries
  .map((s) => `${s.name} ${pct(s.pct)}，${s.count} 只成分，领涨 ${s.leader || '—'} ${pct(s.leaderPct)}`)
  .join('\n');

const bottomLines = (facts.industryBottom || [])
  .map((s) => `${s.name} ${pct(s.pct)}，领涨 ${s.leader || '—'} ${pct(s.leaderPct)}`)
  .join('\n');

const gainerLines = facts.gainers
  .slice(0, 8)
  .map((s) => `${s.name}(${s.code}) ${pct(s.pct)}，成交 ${yi(s.amountYi)}，换手 ${s.turnover}%，PE ${s.pe || '—'}`)
  .join('\n');

const turnoverLines = facts.turnover
  .slice(0, 8)
  .map((s) => `${s.name}(${s.code}) 成交 ${yi(s.amountYi)}，${pct(s.pct)}，换手 ${s.turnover}%`)
  .join('\n');

const h = facts.hotStock;
const q = h.quote;
const t = h.technical;
const f = h.financials;

const quoteText = [
  `现价 ${q.price}（${pct(q.pct)}），总市值 ${yi(q.capYi)}，流通市值 ${yi(q.floatCapYi)}`,
  `PE ${q.pe ?? '—'}，PB ${q.pb ?? '—'}，换手率 ${q.turnover ?? '—'}%`,
].join('\n');

const bizLines = (h.business || [])
  .map((b) => `${b.item}：收入 ${yi(b.incomeYi)}，占比 ${b.ratio}%，毛利率 ${b.grossMargin ?? '—'}%`)
  .join('\n') || '数据不足';

const finText = [
  `报告期 ${f.reportDate}（${f.reportType}）`,
  `营收 ${yi(f.revenueYi)}，同比 ${f.revenueYoy?.toFixed?.(1) ?? '—'}%`,
  `归母净利 ${yi(f.netProfitYi)}，同比 ${f.netProfitYoy?.toFixed?.(1) ?? '—'}%`,
  `毛利率 ${f.grossMargin?.toFixed?.(1) ?? '—'}%，净利率 ${f.netMargin?.toFixed?.(1) ?? '—'}%，ROE ${f.roe?.toFixed?.(2) ?? '—'}%`,
  `资产负债率 ${f.debtRatio?.toFixed?.(1) ?? '—'}%，EPS ${f.eps ?? '—'}，BPS ${f.bps ?? '—'}`,
].join('\n');

const techText = [
  `收盘 ${t.close}，MA5 ${t.ma5?.toFixed(2)} / MA10 ${t.ma10?.toFixed(2)} / MA20 ${t.ma20?.toFixed(2)} / MA60 ${t.ma60?.toFixed(2)}`,
  `MACD：DIF ${t.macd.dif}，DEA ${t.macd.dea}，柱 ${t.macd.hist}`,
  `RSI14 ${t.rsi14?.toFixed(1)}，量比 ${t.volRatio}`,
  `近 3 年价格分位 ${t.pricePercentile3y}%（区间 ${t.low3y} ~ ${t.high3y}）`,
  `近 5 日 ${pct(t.chg5d)}，近 20 日 ${pct(t.chg20d)}`,
].join('\n');

const flowText = h.moneyFlow
  ? `据新浪资金流向：超大单+大单净流入 ${yi(h.moneyFlow.netYi)}（流入 ${yi(h.moneyFlow.inflowYi)}，流出 ${yi(h.moneyFlow.outflowYi)}）`
  : '数据不足（资金流接口未返回）';

const reportLines = (h.reports || []).length
  ? h.reports.map((r) => `${r.date} ${r.org}《${r.title}》评级 ${r.rating || '—'}`).join('\n')
  : '近期无卖方研报覆盖';

const breadthText = facts.breadth
  ? `行业层面 ${facts.breadth.upSectors} 个上涨、${facts.breadth.downSectors} 个下跌（${facts.breadth.note}）`
  : '数据不足';

const SYSTEM = [
  '你是一名严谨的 A 股复盘分析师。',
  '硬性规则：',
  '1. 只使用给定数据，不补充、不推测数据；数据没有的，就写“数据不足”。',
  '2. 每一个判断后面必须跟具体数字或分位，不允许空泛结论。',
  '3. 不预测股价、不给目标价、不写“建议买入/卖出”，只做事实与结构分析。',
  '4. 明确区分“数据事实”和“推断”，推断要标注“（推断）”。',
  '5. 净利润为负时，PE 标注为“不适用”，改用 PB、价格分位、涨幅等描述估值状态。',
  '6. 数据口径说明：涨跌家数按行业板块统计，不是个股家数，不要写成“XX 只个股下跌”。',
].join('\n');

const USER = `数据日期：${facts.tradeDate}（收盘）。数据来源：${facts.sources}。

【指数】
${indexLines}

【行业宽度】${breadthText}

【领涨行业】
${sectorLines}

【领跌行业】
${bottomLines}

【涨幅榜】
${gainerLines}

【成交额榜】
${turnoverLines}

【最火公司】${h.name}（${h.code}）
- 成交额榜排名 ${h.turnoverRank ?? '—'}，人气榜排名 ${h.popRank ?? '—'}
- ${quoteText}
- 主营构成：
${bizLines}
- 财务：
${finText}
- 资金：${flowText}
- 研报：
${reportLines}
- 技术面：
${techText}

请输出 Markdown 复盘（总字数 1500~1800）：

# A股复盘 · ${dateCN}

> 一句话定调，不超过 40 字

## 一、大盘
（200~300 字：指数表现、成交额、行业涨跌面、风格特征、情绪判断）

## 二、板块
（200 字左右：领涨行业 3~5 个，领跌方向，说明资金与结构）

## 三、热门个股
（5 只，每只一行：名称（代码）涨幅、成交额、换手、一句话看点，必须带数字）

## 四、最火公司：${h.name}（${h.code}）
### 1. 做什么生意
### 2. 收入结构
### 3. 竞争力（标注推断）
### 4. 行业前景（引用研报观点并注明机构/日期；无研报则写数据不足）
### 5. 财务
### 6. 估值与泡沫
### 7. 资金面
### 8. 技术面
### 9. 风险

## 五、风险提示
（2~3 条 + 免责声明：仅供个人参考，不构成投资建议）

注意：第四节约 600 字；如果净利润为负，明确写“当前处于亏损状态，PE 不适用”。`;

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
    max_tokens: 3500,
    thinking: { type: 'disabled' },
  }),
});

const raw = await res.text();
let data = null;
try {
  data = JSON.parse(raw);
} catch {
  console.error(`模型返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 300)}`);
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
  console.log(`tokens: 输入 ${data.usage.prompt_tokens} / 输出 ${data.usage.completion_tokens}`);
}

await mkdir('archive/ashare', { recursive: true });
await writeFile(`archive/ashare/${fileDate}.md`, digest + '\n', 'utf8');
await writeFile('archive/ashare/latest.md', digest + '\n', 'utf8');
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, 'generated=true\n');
}
console.log(digest);
