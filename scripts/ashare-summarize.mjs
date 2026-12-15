#!/usr/bin/env node
// 生成《A股投资分析报告》：按模板输出，包含大盘、板块、热门公司、个股深度、7 日跟踪
import { readFile, writeFile, mkdir, appendFile, readdir } from 'node:fs/promises';

const BASE = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const KEY = process.env.LLM_API_KEY;
const MODEL = process.env.LLM_MODEL || 'deepseek-flash';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

const secid = (code) => (/^[68]/.test(code) ? `sh${code}` : `sz${code}`);

async function getText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' },
    signal: AbortSignal.timeout(20000),
  });
  return new TextDecoder('gbk').decode(Buffer.from(await res.arrayBuffer()));
}

async function tencentQuote(code) {
  const text = await getText(`https://qt.gtimg.cn/q=${secid(code)}`);
  const m = text.match(/="([^"]*)"/);
  if (!m) return null;
  const f = m[1].split('~');
  return { price: +f[3], pct: +f[32], turnover: +f[38], pe: +f[39], pb: +f[46], capYi: +f[45], time: f[30] };
}

async function tencentKline(code) {
  const res = await fetch(
    `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${secid(code)},day,,,800,qfq`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) }
  );
  const j = await res.json();
  const node = j.data?.[secid(code)] || {};
  return (node.qfqday || node.day || []).map((a) => ({ date: a[0], close: +a[2] }));
}

async function finOf(code) {
  const finCode = `${/^6/.test(code) ? 'SH' : 'SZ'}${code}`;
  const res = await fetch(
    `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${finCode}`,
    { headers: { 'User-Agent': UA, Referer: 'https://emweb.securities.eastmoney.com/' }, signal: AbortSignal.timeout(20000) }
  );
  const j = JSON.parse(await res.text());
  const f = j.data?.[0] || {};
  return {
    reportDate: (f.REPORT_DATE || '').slice(0, 10),
    revenueYoy: f.TOTALOPERATEREVETZ ?? null,
    netProfitYoy: f.PARENTNETPROFITTZ ?? null,
    grossMargin: f.XSMLL ?? null,
    roe: f.ROEJQ ?? null,
  };
}

async function flowOf(code) {
  const res = await fetch(
    `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj?daima=${secid(code)}`,
    { headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' }, signal: AbortSignal.timeout(20000) }
  );
  const j = JSON.parse(await res.text());
  const inflow = (+j.r0_in || 0) + (+j.r1_in || 0);
  const outflow = (+j.r0_out || 0) + (+j.r1_out || 0);
  return Math.round(((inflow - outflow) / 1e8) * 100) / 100;
}

const SECTOR_MAP = [
  { code: 'sh000935', name: '中证信息', kw: ['电子', '计算机', '通信', '传媒', '半导体', '软件', '信息'] },
  { code: 'sh000933', name: '中证医药', kw: ['医药', '生物', '医疗'] },
  { code: 'sh000934', name: '中证金融', kw: ['银行', '保险', '证券', '金融'] },
  { code: 'sh000932', name: '中证消费', kw: ['食品', '饮料', '农业', '酒', '消费'] },
  { code: 'sh000931', name: '中证可选', kw: ['汽车', '家电', '旅游', '商贸', '零售', '家居'] },
  { code: 'sh000928', name: '中证能源', kw: ['煤炭', '石油', '油气', '能源'] },
  { code: 'sh000929', name: '中证材料', kw: ['化工', '钢铁', '有色', '建材', '材料'] },
  { code: 'sh000930', name: '中证工业', kw: ['机械', '电气', '军工', '建筑', '交运', '电力设备', '工业'] },
  { code: 'sh000936', name: '中证电信', kw: ['电信'] },
  { code: 'sh000937', name: '中证公用', kw: ['电力', '燃气', '水务', '公用'] },
];

async function industryOf(code) {
  const c = `${/^6/.test(code) ? 'SH' : 'SZ'}${code}`;
  const res = await fetch(
    `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=${c}`,
    { headers: { 'User-Agent': UA, Referer: 'https://emweb.securities.eastmoney.com/' }, signal: AbortSignal.timeout(20000) }
  );
  const j = JSON.parse(await res.text());
  const name = j.jbzl?.[0]?.EM2016 || '';
  const hit = SECTOR_MAP.find((s) => s.kw.some((k) => name.includes(k)));
  return { industry: name, index: hit || null };
}

async function klineBySec(sec) {
  const res = await fetch(
    `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sec},day,,,120,qfq`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) }
  );
  const j = await res.json();
  const node = j.data?.[sec] || {};
  return (node.qfqday || node.day || []).map((a) => ({ date: a[0], close: +a[2] }));
}

async function lhbOf(code) {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=ALL&filter=(SECURITY_CODE%3D%22${code}%22)&pageNumber=1&pageSize=3&sortColumns=TRADE_DATE&sortTypes=-1&source=WEB&client=WEB`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://data.eastmoney.com/' },
    signal: AbortSignal.timeout(20000),
  });
  const j = JSON.parse(await res.text());
  const rows = j.result?.data || [];
  if (!rows.length) return null;
  const latest = rows[0];
  const date = (latest.TRADE_DATE || '').slice(0, 10);
  const days = Math.round((new Date(facts.tradeDate) - new Date(date)) / 86400000);
  if (days > 60) return null;
  return {
    date,
    days,
    netYi: latest.BILLBOARD_NET_AMT ? Math.round((latest.BILLBOARD_NET_AMT / 1e8) * 100) / 100 : null,
    explain: latest.EXPLAIN || latest.EXPLANATION || '',
  };
}

// ---------- 过去 7 天热门公司跟踪 + 历史预测复盘 ----------
async function buildTracking() {
  let files = [];
  try {
    files = await readdir('archive/ashare');
  } catch {
    return { list: [], reviews: [] };
  }
  const dates = files
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .map((f) => f.slice(0, 10))
    .filter((x) => x < facts.tradeDate)
    .sort()
    .slice(-10);

  const picks = new Map();
  const preds = [];
  for (const date of dates) {
    const md = await readFile(`archive/ashare/${date}.md`, 'utf8');
    const add = (code, name) => {
      if (!code || !name) return;
      const prev = picks.get(code);
      if (!prev || prev.date < date) picks.set(code, { code, name, date });
    };

    for (const m of md.matchAll(/<!-- (?:HOT|WATCH): ([^>]+) -->/g)) {
      for (const part of m[1].split('|')) {
        const mm = part.trim().match(/^(\d{6})\s+(.+)$/);
        if (mm) add(mm[1], mm[2].trim());
      }
    }

    // 同时从“热门公司分析”表格补录（覆盖早期无埋点的报告）
    const start = md.indexOf('## 三、');
    const end = md.indexOf('## 四、');
    if (start >= 0 && end > start) {
      for (const row of md.slice(start, end).split('\n')) {
        const mm = row.match(/^\|\s*([^|]{2,24})\s*\|\s*(\d{6})\s*\|/);
        if (mm) add(mm[2], mm[1].trim());
      }
    }

    for (const m of md.matchAll(
      /<!-- PRED: (\d{6})\s+(\S+)\s+(up|flat|down)\s+([\d.]+)\s+([\d.]+)\s+(\d{4}-\d{2}-\d{2})\s*-->/g
    )) {
      preds.push({ code: m[1], name: m[2], dir: m[3], low: +m[4], high: +m[5], date: m[6] });
    }
  }

  const ordered = [...picks.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
  const list = [];
  for (const p of ordered) {
    try {
      const [q, ks, fin, flow, ind, lhb] = await Promise.all([
        tencentQuote(p.code).catch(() => null),
        tencentKline(p.code).catch(() => []),
        finOf(p.code).catch(() => null),
        flowOf(p.code).catch(() => null),
        industryOf(p.code).catch(() => null),
        lhbOf(p.code).catch(() => null),
      ]);
      if (!ks.length) {
        list.push({ ...p, price: q?.price ?? null });
        continue;
      }
      const base = [...ks].reverse().find((k) => k.date <= p.date) || ks[0];
      const last = ks[ks.length - 1];
      const closes = ks.map((k) => k.close);
      const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
      const chg = (n) =>
        closes.length > n ? +(((last.close / closes[closes.length - 1 - n]) - 1) * 100).toFixed(2) : null;
      const pct3y = Math.round((closes.filter((c) => c < last.close).length / closes.length) * 100);
      const newsHit = (facts.news || [])
        .filter((n) => n.text.includes(p.name))
        .slice(0, 2)
        .map((n) => n.text.slice(0, 50));

      let industryPct = null;
      if (ind?.index) {
        try {
          const iks = await klineBySec(ind.index.code);
          const ib = [...iks].reverse().find((k) => k.date <= p.date);
          const il = iks[iks.length - 1];
          if (ib && il) industryPct = +(((il.close / ib.close) - 1) * 100).toFixed(2);
        } catch {
          industryPct = null;
        }
      }
      list.push({
        ...p,
        price: q?.price ?? null,
        pctToday: q?.pct ?? null,
        turnover: q?.turnover ?? null,
        pe: q?.pe ?? null,
        pb: q?.pb ?? null,
        selClose: base?.close ?? null,
        changeSince: base && q ? +(((q.price / base.close) - 1) * 100).toFixed(2) : null,
        ma20,
        distMa20: ma20 && q ? +(((q.price / ma20) - 1) * 100).toFixed(2) : null,
        chg5: chg(5),
        chg20: chg(20),
        chg60: chg(60),
        pct3y,
        fin,
        flow,
        newsHit,
        industry: ind?.industry || null,
        industryIndex: ind?.index?.name || null,
        industryPct,
        lhb,
      });
    } catch {
      list.push({ ...p, price: null });
    }
  }

  const reviews = [];
  for (const p of preds.slice(-8)) {
    try {
      const ks = await tencentKline(p.code);
      const base = [...ks].reverse().find((k) => k.date <= p.date);
      const last = ks[ks.length - 1];
      if (!base || !last) continue;
      const actual = +(((last.close / base.close) - 1) * 100).toFixed(2);
      const hit = p.dir === 'up' ? actual > 2 : p.dir === 'down' ? actual < -2 : Math.abs(actual) <= 2;
      reviews.push({ ...p, actual, hit });
    } catch {
      /* 忽略单个失败 */
    }
  }
  return { list, reviews };
}

const tracking = await buildTracking();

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
  .map((s) => `${s.name}(${s.code}) ${pct(s.pct)}，成交 ${yi(s.amountYi)}，换手 ${s.turnover}%，PE ${s.pe || '—'}，PB ${s.pb || '—'}`)
  .join('\n');
const turnoverLines = facts.turnover
  .slice(0, 8)
  .map((s) => `${s.name}(${s.code}) 成交 ${yi(s.amountYi)}，${pct(s.pct)}，换手 ${s.turnover}%，PE ${s.pe || '—'}，PB ${s.pb || '—'}`)
  .join('\n');

const h = facts.hotStock;
const q = h.quote;
const t = h.technical;
const f = h.financials;

const quoteText = [
  `现价 ${q.price}（${pct(q.pct)}），总市值 ${yi(q.capYi)}，流通市值 ${yi(q.floatCapYi)}`,
  `PE ${q.pe ?? '—'}，PB ${q.pb ?? '—'}，换手率 ${q.turnover ?? '—'}%`,
].join('\n');

const bizLines =
  (h.business || [])
    .map((b) => `${b.item}：收入 ${yi(b.incomeYi)}，占比 ${b.ratio}%，毛利率 ${b.grossMargin ?? '—'}%`)
    .join('\n') || '数据不足';

const finText = [
  `报告期 ${f.reportDate}（${f.reportType}）`,
  `营收 ${yi(f.revenueYi)}，同比 ${f.revenueYoy?.toFixed?.(1) ?? '—'}%`,
  `归母净利 ${yi(f.netProfitYi)}，同比 ${f.netProfitYoy?.toFixed?.(1) ?? '—'}%`,
  `毛利率 ${f.grossMargin?.toFixed?.(1) ?? '—'}%，净利率 ${f.netMargin?.toFixed?.(1) ?? '—'}%，ROE ${f.roe?.toFixed?.(2) ?? '—'}%`,
  `经营现金流 ${yi(f.ocfYi)}，资产负债率 ${f.debtRatio?.toFixed?.(1) ?? '—'}%`,
  `EPS ${f.eps ?? '—'}，BPS ${f.bps ?? '—'}`,
].join('\n');

const techText = [
  `收盘 ${t.close}，MA5 ${t.ma5?.toFixed(2)} / MA10 ${t.ma10?.toFixed(2)} / MA20 ${t.ma20?.toFixed(2)} / MA60 ${t.ma60?.toFixed(2)}`,
  `MACD：DIF ${t.macd.dif}，DEA ${t.macd.dea}，柱 ${t.macd.hist}`,
  `RSI14 ${t.rsi14?.toFixed(1)}，量比 ${t.volRatio}`,
  `近 3 年价格分位 ${t.pricePercentile3y}%（区间 ${t.low3y} ~ ${t.high3y}）`,
  `近 5 日 ${pct(t.chg5d)}，近 20 日 ${pct(t.chg20d)}`,
].join('\n');

const flowText = h.moneyFlow
  ? `超大单+大单净流入 ${yi(h.moneyFlow.netYi)}（流入 ${yi(h.moneyFlow.inflowYi)}，流出 ${yi(h.moneyFlow.outflowYi)}）`
  : '数据不足';

const reportLines = (h.reports || []).length
  ? h.reports.map((r) => `${r.date} ${r.org}《${r.title}》评级 ${r.rating || '—'}`).join('\n')
  : '近期无卖方研报覆盖';

const breadthText = facts.breadth
  ? `行业层面 ${facts.breadth.upSectors} 个上涨、${facts.breadth.downSectors} 个下跌（${facts.breadth.note}）`
  : '数据不足';

const dirCN = (d) => (d === 'up' ? '上涨' : d === 'down' ? '下跌' : '震荡');
const tracked = tracking.list;

const trackingText = tracked.length
  ? tracked
      .map(
        (x) =>
          `${x.name}(${x.code})｜入选${x.date}｜现价${x.price ?? '—'}（今日${pct(x.pctToday)}）｜入选以来${pct(x.changeSince)}｜PE ${x.pe ?? '—'} PB ${x.pb ?? '—'}｜3年价格分位${x.pct3y ?? '—'}%｜三季报营收${pct(x.fin?.revenueYoy)}、净利${pct(x.fin?.netProfitYoy)}、ROE ${x.fin?.roe ?? '—'}%｜主力净流入${x.flow ?? '—'}亿｜MA20 ${x.ma20?.toFixed?.(2) ?? '—'}（偏离${pct(x.distMa20)}）｜近5日${pct(x.chg5)}、近20日${pct(x.chg20)}、近60日${pct(x.chg60)}｜行业${x.industry || '—'}${x.industryIndex ? `（${x.industryIndex}同期${pct(x.industryPct)}）` : ''}｜龙虎榜${x.lhb ? `：${x.lhb.date}净买${x.lhb.netYi}亿（${x.lhb.explain}）` : '：近60日无'}｜相关新闻：${x.newsHit?.join('；') || '无'}`
      )
      .join('\n')
  : '暂无历史跟踪记录（系统刚启用）';

const reviewText = tracking.reviews.length
  ? tracking.reviews
      .map(
        (r) =>
          `${r.date} 预测 ${r.name}(${r.code}) ${dirCN(r.dir)}（区间 ${r.low}~${r.high}）→ 至今实际 ${pct(r.actual)} → ${r.hit ? '命中' : '未命中'}`
      )
      .join('\n')
  : '暂无历史预测可复盘';

const reviewHits = tracking.reviews.filter((r) => r.hit).length;
const reviewTotal = tracking.reviews.length;

const hitText = Object.entries(facts.keywordHits || {})
  .map(([k, v]) => `${k}×${v}`)
  .join('、') || '无命中';

const focusText =
  (facts.focusNews || []).map((n) => `[${n.time}] ${n.text}`).join('\n') || '本期未检索到相关关键词新闻';

const otherNewsText =
  (facts.articles || [])
    .slice(0, 10)
    .map((a) => `[${a.time}] ${a.title}${a.intro ? `：${a.intro}` : ''}`)
    .join('\n') || '数据不足';

const newsText = [
  ...(facts.articles || []).map((a) => `[${a.time}] ${a.title}${a.intro ? `：${a.intro}` : ''}`),
  ...(facts.news || []).map((n) => `[${n.time}] ${n.text}`),
].join('\n') || '数据不足（新闻接口未返回）';

const SYSTEM = [
  '你是一名严谨的 A 股研究分析师，按固定模板输出《A股投资分析报告》。',
  '硬性规则：',
  '1. 只使用给定数据，绝不编造数字、份额、客户、竞争对手；缺失的字段统一用“—”，不要写“数据不足”。',
  '2. 每个结论必须带数字；推断必须标注“（推断）”。',
  '3. 评级、目标价、买入区间只能标注为“模型测算”，并注明不构成投资建议。',
  '4. 不承诺收益、不写“必涨”“稳赚”。',
  '5. 表格必须完整输出，不能省略行。',
  '6. 数据口径：涨跌家数为行业口径，不是个股家数。',
  '7. 新闻只能用给定列表，不得引入列表之外的新闻；不得编造政策文件、会议、价格数据。',
  '8. 新闻分析必须从宏观传导展开：政策/流动性/价格/供需 → 行业 → 公司，不能只罗列涨跌。',
  '9. 每个二级标题（## 开头）下面第一行必须是结论，格式 **核心结论：** …；结论不能是几个点的罗列，必须是一条完整的因果链：因为什么 → 所以影响什么 → 对 A 股/板块意味着什么。80 字以内，用大白话。示例：好——“美联储今晚大概率加息，全球资金变贵，科技股先被卖，A 股半导体今天承压；但存储涨价是独立消息，相关公司反而有支撑。” 坏——“美联储加息概率 94.9%，科技股被压着，A 股结构分化。”',  '10. 全文用大白话：短句、口语化，像跟朋友解释；必须用专业词时，后面用括号点一句白话解释（如“估值分位（现在的价格在历史上贵不贵）”）。',
  '11. 禁止使用这些抽象词（包括“分化”二字）：缩量、分化、结构性行情、存量博弈、风险偏好、估值消化、资金抱团、承压、靴子落地、博弈。要换成具体事实，例如不写“指数缩量分化”，写“两市成交 1.2 万亿，比昨天少 3000 亿；上证跌 0.1%，科创50 涨 1.1%”。',
  '12. 股价预测必须基于政策、经济、新闻热点和当前价格位置（MA20、近 20 日涨跌），给区间不给单点，不承诺收益；预测复盘必须用实际涨跌数据说话，如实承认错误。',
  '13. 不要在报告里复述要求、说明口径或解释写作过程（例如“要求：以上判断结合了…”），只输出报告正文。',
  '14. 专业名词和英文缩写第一次出现时，必须用括号加一句白话解释（不超过 15 字），例如：PE（市盈率，股价是每股盈利的几倍）、PB（市净率）、ROE（净资产收益率）、MA20（20 日均线）、MACD（趋势指标）、RSI（超买超卖指标）、HBM（高带宽内存）、FOMC（美联储议息会议）。',
  '15. 第零阶段的“传导链”必须用 A → B → C → D 箭头逐步推导，最后落到具体公司；不能用当天涨跌代替影响分析，不能只写“利好/利空”而不解释中间环节。第零阶段的核心结论必须点名本节所有“受影响个股”（名称 + 方向），不得只写一家。',
].join('\n');

const hasNews = !!(facts.news?.length || facts.articles?.length);

const zeroSection = hasNews
  ? `# 第零阶段：新闻热点与宏观传导

## 零、近期新闻热点及其对A股的影响

**核心结论：** 用 2~3 句话把今天最重要的新闻串成因果链：发生了什么 → 怎么传导 → 对 A 股哪些板块、哪些股票有什么影响。**必须点名本节“受影响个股”里提到的全部股票（名称或代码 + 利好/利空方向），不能只写一家，也不要遗漏**；150 字以内。

### 1. 事件标题
- 事实：时间 + 发生了什么（只用给定新闻，不补充）
- 传导链：用 A → B → C → D 的箭头写清楚每一步，最后落到具体公司为什么受益/受损。示例：美国 PPI 低于预期 → 市场认为美联储加息压力减轻 → 美债收益率回落、科技股估值修复 → 半导体设备订单预期改善 → 利好北方华创（002371）。不允许用“今天涨了/跌了”来代替因果。
- 受影响个股：名称（代码）+ 利好/利空 + 一句话机制；只能从涨幅榜、成交额榜、跟踪表里选
- 短期预测（1个月）：名称（代码）+ 上涨/震荡/下跌 + 区间 + 依据（依据要说逻辑、估值或技术，不能只说今天涨跌）
- 持续性：短期（1个月内）/ 中期（1~3个月）/ 长期，并说明理由

（共 3~5 条，按对 A 股影响从大到小排序；优先写“关键词定向命中”里的条目；只写有新闻支撑的事件，没有的主题直接略过）

**宏观主线小结：**
- 政策面：
- 流动性：
- 价格/供需：
- 外部环境：

（某一维度没有对应新闻时，直接省略该行，不要写“数据不足”。）

`
  : '';

const USER = `数据日期：${facts.tradeDate}（${dateCN} 收盘）。数据来源：${facts.sources}。新闻来源：${facts.newsSource || '无'}。

【关键词定向命中】命中统计：${hitText}
${focusText}

【其他财经要闻】
${otherNewsText}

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
${quoteText}
主营构成：
${bizLines}
财务：
${finText}
资金：${flowText}
研报：
${reportLines}
技术面：
${techText}

【过去 7 天热门公司跟踪】
${trackingText}

【历史预测复盘】
${reviewText}
命中统计：${reviewHits}/${reviewTotal}

请严格按下面模板输出（Markdown，总字数 3000~3800）：

# A股投资分析报告

**分析日期：** ${facts.tradeDate}
**研究周期：** 3个月
**市场范围：** 沪深A股

${zeroSection}# 第一阶段：市场机会分析

## 一、大盘分析

**核心结论：** （一句话）

- 市场判断：看多 / 震荡 / 看空
- 市场机会：
- 主要风险：
- 操作建议：积极参与 / 控制仓位 / 暂时观望

**关键数据：** 指数涨跌、成交额、行业涨跌面、资金面、政策与宏观（引用第零阶段结论即可）。

## 二、板块分析

**核心结论：** 当前最值得关注的 3 个板块。

| 板块 | 核心逻辑 | 景气度 | 资金热度 | 投资价值 |
|---|---|---|---|---|
| … | … | —/高/中/低 | 高/中/低 | 高/中/低 |
| … | … | … | … | … |
| … | … | … | … | … |

**关键数据：** 板块涨跌幅、成交额、领涨股；行业增长空间、政策催化剂（没有就略过，不写说明）。

## 三、热门公司分析

**核心结论：** 从热门板块中筛选 3~5 家最值得研究的公司。

| 公司 | 股票代码 | 核心逻辑 | 业绩支撑 | 当前估值 | 综合评价 |
|---|---|---|---|---|---|
| … | … | … | … | PE/PB | … |
| … | … | … | … | … | … |
| … | … | … | … | … | … |

重点判断：
- 热点是否有真实业务支撑？
- 是否具备核心竞争力？
- 业绩能否支撑股价？
- 是否存在短期炒作或估值过高？

**最终筛选：** 1~3 家进入个股深度研究。

---

# 第二阶段：个股深度研究

## 四、公司基本面

**核心结论：** 一句话

- 核心业务：
- 商业模式：
- 竞争优势：
- 行业地位：
- 未来增长驱动因素：

**关键数据：** 收入构成（用给定主营构成）；研发投入、主要客户、竞争对手（没有就略过，不写说明）。

## 五、财务与估值分析

**核心结论：** 一句话

| 指标 | 当前数据 | 同比变化 |
|---|---:|---:|
| 营业收入 | … | … |
| 净利润 | … | … |
| 毛利率 | … | … |
| ROE | … | … |
| 经营现金流 | … | … |
| PE-TTM | … | … |

**估值判断：**
- 历史估值分位：用近 3 年价格分位替代，注明
- 行业估值对比：—
- 未来一年预期 EPS：来自研报，注明机构与日期；无则写“—”
- 合理股价区间：基于 PE 与 EPS 测算，标注“模型测算”

## 六、投资策略与风险

**核心结论：** 一句话

- 投资评级：买入 / 增持 / 持有 / 观望 / 卖出（模型测算）
- 当前股价：
- 建议买入区间：
- 目标价：
- 预期收益率：
- 建议持有周期：
- 主要风险：
- 投资逻辑失效条件：

---

# 第三阶段：历史热门公司跟踪

## 七、过去7天热门公司跟踪与复盘

**核心结论：** 一句话

### 1. 热门公司表现

| 公司 | 上次入选日期 | 入选以来涨跌幅 | 当前股价 | 热度变化 |
|---|---|---:|---:|---|
| … | … | … | … | 数据不足/上升/下降 |

### 2. 重要变化
- 股价及成交量变化：
- 新增重大公告及事件：
- 公司业绩或基本面变化：
- 市场关注度及资金变化：
- 原有投资逻辑是否发生变化：

### 3. 跟踪结论

| 公司 | 原投资逻辑 | 当前状态 | 后续操作建议 |
|---|---|---|---|
| … | … | 逻辑强化 / 不变 / 弱化 | 继续关注 / 买入 / 观望 / 退出 |

**本周跟踪总结：**
- 表现最好的公司：
- 基本面改善最明显的公司：
- 最值得继续跟踪的公司：
- 需要剔除观察名单的公司：
- 新增值得关注的公司：

### 4. 未来 1 个月股价预测

（每家公司一个小节，覆盖跟踪表里的公司；依据至少 4 条，每条都要带具体数字）

**公司名（代码）**
- 现价 X｜判断：上涨 / 震荡 / 下跌｜预测区间 X~Y
- 依据①基本面：营收增速、净利增速、ROE、毛利率
- 依据②估值：PE、PB、近 3 年价格分位，和业绩增速是否匹配
- 依据③资金与技术：主力净流入、MA20 偏离、近 5/20/60 日涨跌
- 依据④新闻/政策：引用给定新闻，说明它怎么影响这家公司
- 依据⑤行业与龙虎榜：所属行业指数同期涨跌 vs 个股（判断是个股问题还是板块问题）；龙虎榜有无机构/游资进出
- 关键价位：支撑 X（依据）、压力 Y（依据）
- 触发条件：出现什么情况要改这个判断（例如站上 MA20 且订单落地→上调）
- 主要风险：

判断必须结合政策、经济、新闻热点和价格位置，给区间不给单点，不承诺收益。

### 5. 预测复盘与经验

| 预测日期 | 公司 | 原判断 | 实际涨跌 | 是否命中 | 偏差原因 |
|---|---|---|---|---|---|
| … | … | 上涨/震荡/下跌 | … | 命中/未命中 | … |

**预测经验总结：** 命中率 X/Y；用 2~3 句话总结哪些判断对了、哪些错了、下次应该怎么改。

---

# 八、最终投资结论

| 决策维度 | 最终判断 |
|---|---|
| 大盘环境 | 有利 / 中性 / 不利 |
| 板块机会 | 高 / 中 / 低 |
| 公司质量 | 优秀 / 良好 / 一般 |
| 业绩成长性 | 高 / 中 / 低 |
| 当前估值 | 低估 / 合理 / 高估 |
| 投资风险 | 高 / 中 / 低 |
| 最终建议 | 买入 / 持有 / 观望 / 卖出 |

**一句话投资逻辑：**

**建议操作：**

**核心风险：**

**数据截止日期及数据来源：** ${facts.tradeDate}，行情腾讯/新浪，财务东方财富 F10；本报告由程序自动生成，仅供研究参考，不构成投资建议。

最后另起一行，输出一个 json 代码块（不会展示给用户，只用于存档），格式：
\`\`\`json
[{"code":"300308","name":"中际旭创","direction":"up","low":380,"high":430,"reason":"一句话依据"}]
\`\`\`
direction 只能是 up / flat / down；覆盖上面所有做出预测的股票（跟踪预测表 + 第零阶段受影响个股），按代码去重。

注意：跟踪部分如果“暂无历史跟踪记录”，表格输出一行“暂无”并说明原因。`;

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
    max_tokens: 12000,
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

// 统一把“核心结论”转成红色结论行
digest = digest.replace(/^\*\*核心结论：\*\*\s*(.+)$/gm, '<font color="warning">**结论：** $1</font>');
// 兜底替换少量抽象词
digest = digest.replace(/出现分化/g, '涨跌不一').replace(/分化明显/g, '涨跌差别明显');

// 解析模型给出的预测 JSON，并从正文中移除
let preds = [];
const jsonMatch = digest.match(/```json\s*([\s\S]*?)```/i);
if (jsonMatch) {
  try {
    preds = (JSON.parse(jsonMatch[1]) || []).filter(
      (p) => p && /^\d{6}$/.test(String(p.code)) && ['up', 'flat', 'down'].includes(p.direction)
    );
  } catch {
    preds = [];
  }
  digest = digest.replace(jsonMatch[0], '').trim();
}

// 埋点：供未来 7 日跟踪解析
digest += `\n\n<!-- HOT: ${h.code} ${h.name} -->`;
const watchMarkers = (facts.watch || []).map((w) => `${w.code} ${w.name}`).join(' | ');
if (watchMarkers) digest += `\n<!-- WATCH: ${watchMarkers} -->`;
const predMap = new Map();
for (const p of preds) {
  if (!predMap.has(String(p.code))) predMap.set(String(p.code), p);
}
for (const p of [...predMap.values()].slice(0, 10)) {
  digest += `\n<!-- PRED: ${p.code} ${p.name} ${p.direction} ${Number(p.low) || 0} ${Number(p.high) || 0} ${fileDate} -->`;
}

await mkdir('archive/ashare', { recursive: true });
await writeFile(`archive/ashare/${fileDate}.md`, digest + '\n', 'utf8');
await writeFile('archive/ashare/latest.md', digest + '\n', 'utf8');
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, 'generated=true\n');
}
console.log(digest);
