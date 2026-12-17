// A 股数据抓取：行情走腾讯/新浪（境外可访问），财务走东方财富 F10
import { writeFile, mkdir, readFile, readdir } from 'node:fs/promises';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function getText(url, opts = {}) {
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/', ...(opts.headers || {}) },
        signal: AbortSignal.timeout(20000),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      return new TextDecoder(opts.gbk ? 'gbk' : 'utf-8').decode(buf);
    } catch (e) {
      if (i === 3) throw e;
      await new Promise((r) => setTimeout(r, 1200 * i));
    }
  }
}

async function getJson(url, opts = {}) {
  const text = await getText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${url} 返回非 JSON：${text.slice(0, 80)}`);
  }
}

function parseTencent(text) {
  const out = {};
  for (const line of text.split(';')) {
    const m = line.match(/v_(\w+)="([^"]*)"/);
    if (!m) continue;
    const f = m[2].split('~');
    out[m[1]] = {
      name: f[1],
      code: f[2],
      price: +f[3],
      prevClose: +f[4],
      time: f[30],
      change: +f[31],
      pct: +f[32],
      high: +f[33],
      low: +f[34],
      amountWan: +f[37],
      turnover: +f[38],
      pe: +f[39],
      floatCapYi: +f[44],
      capYi: +f[45],
      pb: +f[46],
    };
  }
  return out;
}

function ma(arr, n) {
  if (arr.length < n) return null;
  const s = arr.slice(-n);
  return s.reduce((a, b) => a + b, 0) / n;
}
function ema(arr, n) {
  const k = 2 / (n + 1);
  const out = [arr[0]];
  for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k));
  return out;
}
function rsi(closes, n = 14) {
  if (closes.length < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

const secid = (code) => (/^[68]/.test(code) ? `sh${code}` : `sz${code}`);
const yiFromWan = (wan) => (Number.isFinite(wan) ? Math.round((wan / 10000) * 100) / 100 : null);

(async () => {
  // ---------- 指数（腾讯） ----------
  const idxCodes = ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'bj899050'];
  const idxText = await getText(`https://qt.gtimg.cn/q=${idxCodes.join(',')}`, { gbk: true });
  const idxMap = parseTencent(idxText);
  const indices = Object.values(idxMap).map((d) => ({
    name: d.name,
    code: d.code,
    price: d.price,
    pct: d.pct,
    amountYi: yiFromWan(d.amountWan),
  }));
  const tradeDate = (Object.values(idxMap)[0]?.time || '').slice(0, 8);
  const tradeDateStr = tradeDate ? `${tradeDate.slice(0, 4)}-${tradeDate.slice(4, 6)}-${tradeDate.slice(6, 8)}` : null;

  // ---------- 行业板块（新浪，GBK） ----------
  let industries = [];
  try {
    const hyText = await getText('https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php', { gbk: true });
    const jsonStr = hyText.slice(hyText.indexOf('{'), hyText.lastIndexOf('}') + 1);
    const obj = JSON.parse(jsonStr);
    industries = Object.values(obj)
      .map((line) => {
        const p = String(line).split(',');
        return {
          name: p[1],
          count: +p[2],
          pct: +p[5],
          amountYi: yiFromWan(+p[7] / 10000),
          leader: p[12],
          leaderPct: +p[9],
        };
      })
      .filter((x) => x.name);
  } catch (e) {
    console.log('行业板块获取失败：' + e.message);
  }
  industries.sort((a, b) => b.pct - a.pct);
  const industryTop = industries.slice(0, 8);
  const industryBottom = industries.slice(-3).reverse();
  const upSectors = industries.filter((x) => x.pct > 0).length;
  const downSectors = industries.filter((x) => x.pct < 0).length;

  // ---------- 个股榜单（新浪） ----------
  const sinaRank = (sort) =>
    getJson(
      `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=20&sort=${sort}&asc=0&node=hs_a`
    );
  const mapStock = (s, i) => ({
    rank: i + 1,
    code: s.code,
    name: s.name,
    price: +s.trade,
    pct: +s.changepercent,
    amountYi: yiFromWan(+s.amount / 10000),
    turnover: +s.turnoverratio,
    pe: +s.per,
    pb: +s.pb,
    capYi: yiFromWan(+s.mktcap / 1e4),
  });
  const gainers = ((await sinaRank('changepercent').catch(() => [])) || []).map(mapStock);
  const turnover = ((await sinaRank('amount').catch(() => [])) || []).map(mapStock);

  // ---------- 人气榜（东方财富，境外可能不可用，失败则降级） ----------
  let popularity = [];
  try {
    const pop = await getJson('https://emappdata.eastmoney.com/stockrank/getAllCurrentList', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: 'appId01',
        globalId: '786e4c21-70dc-435a-93bb-38',
        marketType: '',
        pageNo: 1,
        pageSize: 20,
      }),
    });
    popularity = (pop.data || []).map((d, i) => ({ rank: d.rk || i + 1, code: String(d.sc || '').slice(2) }));
  } catch {
    popularity = [];
  }

  // ---------- 选“最火公司”：人气榜 ∩ 成交额榜 ----------
  // 最近 3 天已深度覆盖过的公司，避免连续重复
  async function recentHotCodes(days = 3) {
    try {
      const files = (await readdir('archive/ashare'))
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .slice(-days);
      const codes = new Set();
      for (const f of files) {
        const md = await readFile(`archive/ashare/${f}`, 'utf8');
        for (const m of md.matchAll(/<!-- (?:HOT|WATCH): ([^>]+) -->/g)) {
          for (const part of m[1].split('|')) {
            const mm = part.trim().match(/^(\d{6})\s+(.+)$/);
            if (mm) codes.add(mm[1]);
          }
        }
      }
      return codes;
    } catch {
      return new Set();
    }
  }

  const recent = await recentHotCodes(3);
  const pool = turnover.slice(0, 8);
  const hot = pool.find((s) => !recent.has(s.code)) || pool[0] || turnover[0] || gainers[0];
  if (!hot) {
    console.error('行情榜单为空，抓取失败');
    process.exit(1);
  }
  const watch = turnover
    .filter((s) => s.code !== hot.code)
    .slice(0, 2)
    .map((s) => ({ code: s.code, name: s.name }));
  hot.popRank = hot.popRank ?? null;

  // ---------- 个股快照与 K 线（腾讯） ----------
  const sid = secid(hot.code);
  const qText = await getText(`https://qt.gtimg.cn/q=${sid}`, { gbk: true });
  const q = parseTencent(qText)[sid] || {};
  const quote = {
    code: q.code,
    name: q.name,
    price: q.price,
    pct: q.pct,
    capYi: q.capYi,
    floatCapYi: q.floatCapYi,
    pe: q.pe,
    pb: q.pb,
    turnover: q.turnover,
  };

  let kJson = { data: {} };
  try {
    kJson = await getJson(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sid},day,,,800,qfq`);
  } catch (e) {
    console.log('K线获取失败：' + e.message);
  }
  const kNode = kJson.data?.[sid] || {};
  const rawK = kNode.qfqday || kNode.day || [];
  const klines = rawK.map((a) => ({ date: a[0], open: +a[1], close: +a[2], high: +a[3], low: +a[4], volume: +a[5] }));
  const closes = klines.map((k) => k.close);
  const last = klines[klines.length - 1];
  const dif = ema(closes, 12).map((v, i) => v - ema(closes, 26)[i]);
  const dea = ema(dif, 9);
  const technical = {
    date: last?.date,
    close: last?.close,
    ma5: ma(closes, 5),
    ma10: ma(closes, 10),
    ma20: ma(closes, 20),
    ma60: ma(closes, 60),
    ma120: ma(closes, 120),
    macd: { dif: +dif[dif.length - 1].toFixed(3), dea: +dea[dea.length - 1].toFixed(3), hist: +((dif[dif.length - 1] - dea[dea.length - 1]) * 2).toFixed(3) },
    rsi14: rsi(closes),
    volRatio: klines.length > 6 ? +(last.volume / ma(klines.map((k) => k.volume), 5)).toFixed(2) : null,
    pricePercentile3y: Math.round((closes.filter((c) => c < last.close).length / closes.length) * 100),
    high3y: Math.max(...closes),
    low3y: Math.min(...closes),
    chg5d: closes.length > 5 ? +(((last.close / closes[closes.length - 6] - 1) * 100).toFixed(2)) : null,
    chg20d: closes.length > 20 ? +(((last.close / closes[closes.length - 21] - 1) * 100).toFixed(2)) : null,
  };

  // ---------- 财务、主营、研报（东方财富 F10，境外可访问） ----------
  const finCode = `${/^6/.test(hot.code) ? 'SH' : 'SZ'}${hot.code}`;
  const fin = await getJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${finCode}`
  ).catch(() => ({ data: [] }));
  const f = fin.data?.[0] || {};
  const revenue = f.TOTALOPERATEREVE || 0;
  const ocfRatio = f.JYXJLYYSR;
  const financials = {
    reportDate: (f.REPORT_DATE || '').slice(0, 10),
    reportType: f.REPORT_DATE_NAME,
    revenueYi: yiFromWan(revenue / 10000),
    revenueYoy: f.TOTALOPERATEREVETZ ?? null,
    netProfitYi: yiFromWan((f.PARENTNETPROFIT || 0) / 10000),
    netProfitYoy: f.PARENTNETPROFITTZ ?? null,
    grossMargin: f.XSMLL ?? null,
    netMargin: f.XSJLL ?? null,
    roe: f.ROEJQ ?? null,
    debtRatio: f.ZCFZL ?? null,
    eps: f.EPSJB ?? null,
    bps: f.BPS ?? null,
    ocfYi: typeof ocfRatio === 'number' && revenue ? yiFromWan((ocfRatio * revenue) / 10000) : null,
    ocfPerShare: f.MGJYXJJE ?? null,
  };

  const biz = await getJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/BusinessAnalysis/PageAjax?code=${finCode}`
  ).catch(() => ({ zygcfx: [], zyfw: [] }));
  const zy = (biz.zygcfx || []).filter((x) => x.MAINOP_TYPE === '2');
  const bizDate = zy[0]?.REPORT_DATE;
  const business = zy
    .filter((x) => x.REPORT_DATE === bizDate)
    .sort((a, b) => (b.MAIN_BUSINESS_INCOME || 0) - (a.MAIN_BUSINESS_INCOME || 0))
    .slice(0, 5)
    .map((x) => ({
      item: x.ITEM_NAME,
      incomeYi: yiFromWan((x.MAIN_BUSINESS_INCOME || 0) / 10000),
      ratio: x.MBI_RATIO ? +(x.MBI_RATIO * 100).toFixed(1) : null,
      grossMargin: x.GROSS_RPOFIT_RATIO ? +(x.GROSS_RPOFIT_RATIO * 100).toFixed(1) : null,
    }));

  const reports = await getJson(
    `https://reportapi.eastmoney.com/report/list?pageSize=6&pageNo=1&qType=0&code=${hot.code}&beginTime=2026-06-01&endTime=2026-12-31`
  )
    .then((r) =>
      (r.data || []).map((x) => ({
        title: x.title,
        org: x.orgSName,
        date: (x.publishDate || '').slice(0, 10),
        rating: x.emRatingName,
        peNextYear: x.predictNextYearPe ? +x.predictNextYearPe : null,
      }))
    )
    .catch(() => []);

  // ---------- 资金流向（新浪，主力=超大单+大单） ----------
  let moneyFlow = null;
  try {
    const mf = await getJson(
      `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj?daima=${sid}`
    );
    const inflow = (+mf.r0_in || 0) + (+mf.r1_in || 0);
    const outflow = (+mf.r0_out || 0) + (+mf.r1_out || 0);
    moneyFlow = { netYi: yiFromWan((inflow - outflow) / 10000), inflowYi: yiFromWan(inflow / 10000), outflowYi: yiFromWan(outflow / 10000) };
  } catch {
    moneyFlow = null;
  }

  // ---------- 新闻：同花顺 + 东方财富 + 新浪，多源合并 ----------
  const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const bjTime = (d) =>
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);

  const collected = [];
  const sources = [];

  try {
    const ths = await getJson('https://news.10jqka.com.cn/tapp/news/push/stock/?page=1&tag=&track=website&pagesize=50');
    const items = (ths.data?.list || [])
      .map((n) => ({
        time: bjTime(new Date(+n.ctime * 1000)),
        text: strip(`${n.title}。${n.digest || ''}`),
        stocks: (n.stock || []).map((s) => (s && s.code ? String(s.code) : '')).filter(Boolean),
      }))
      .filter((x) => x.text.length > 10);
    if (items.length) {
      collected.push(...items);
      sources.push('同花顺');
    }
  } catch (e) {
    console.log('同花顺快讯失败：' + e.message);
  }

  try {
    const em = await getJson(
      `https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_news_col&fastColumn=102&pageSize=50&sortEnd=&pageIndex=1&req_trace=${Date.now()}`
    );
    const items = (em.data?.fastNewsList || [])
      .map((n) => ({
        time: (n.showTime || '').slice(5, 16),
        text: strip(`${n.title}。${n.summary || ''}`),
        stocks: n.stockList || [],
      }))
      .filter((x) => x.text.length > 10);
    if (items.length) {
      collected.push(...items);
      sources.push('东方财富');
    }
  } catch (e) {
    console.log('东财快讯失败：' + e.message);
  }

  try {
    const z = await getJson('https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=100&zhibo_id=152&tag_id=0');
    const items = (z.result?.data?.feed?.list || [])
      .map((n) => ({ time: n.create_time?.slice(5, 16) || '', text: strip(n.rich_text), stocks: [] }))
      .filter((x) => x.text && x.text.length > 8);
    if (items.length) {
      collected.push(...items);
      sources.push('新浪');
    }
  } catch (e) {
    console.log('新浪快讯失败：' + e.message);
  }

  if (!collected.length && process.env.NEWS_PROXY_URL) {
    try {
      const r = await fetch(`${process.env.NEWS_PROXY_URL}?token=${process.env.NEWS_PROXY_TOKEN || ''}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(25000),
      });
      const j = await r.json();
      for (const n of j.items || []) {
        collected.push({ time: n.time || '', text: strip(n.text || ''), stocks: n.stocks || [] });
      }
      if (collected.length) sources.push('代理');
    } catch (e) {
      console.log('新闻代理失败：' + e.message);
    }
  }

  const seen = new Set();
  const news = [];
  for (const item of collected) {
    const key = item.text.slice(0, 24);
    if (seen.has(key)) continue;
    seen.add(key);
    news.push(item);
    if (news.length >= 60) break;
  }
  const newsSource = sources.join('+');

  let articles = [];
  try {
    const roll = await getJson('https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&k=&num=50&page=1');
    articles = (roll.result?.data || [])
      .map((a) => ({
        time: bjTime(new Date(+a.ctime * 1000)),
        title: strip(a.title),
        intro: strip(a.intro || a.summary || '').slice(0, 120),
      }))
      .filter((x) => x.title)
      .slice(0, 20);
  } catch (e) {
    console.log('要闻获取失败：' + e.message);
  }

  // ---------- 关键词定向：命中项优先送入模型 ----------
  const KEYWORDS = [
    '存储', '内存', '半导体', '芯片', '算力', '光模块', 'HBM', '机器人', '固态电池',
    '央行', '降准', '降息', '国常会', '财政部', '发改委', '证监会', '国务院',
    '关税', 'CPI', 'PPI', '汇率', '国债',
    '美联储', 'FOMC', '鲍威尔', '议息', '加息', '缩表', '点阵图', '联邦基金', '美债', '美元指数', '非农',
    '房地产', '光伏', '锂', '稀土', '原油', '黄金', '出口',
  ];
  const allNews = [...articles.map((a) => ({ time: a.time, text: `${a.title}${a.intro ? `：${a.intro}` : ''}` })), ...news];
  const focusNews = [];
  const keywordHits = {};
  for (const k of KEYWORDS) {
    const hits = allNews.filter((n) => n.text.includes(k));
    if (hits.length) keywordHits[k] = hits.length;
  }
  for (const item of allNews) {
    if (KEYWORDS.some((k) => item.text.includes(k)) && !focusNews.some((f) => f.text === item.text)) {
      focusNews.push(item);
    }
  }

  const todayCN = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const isTradingDay = tradeDateStr === todayCN;
  if (!isTradingDay && !process.env.FORCE) {
    console.log(`非交易日：最新数据 ${tradeDateStr}，今天 ${todayCN}，跳过`);
  }

  // ---------- 资金流向：同花顺行业/概念/个股资金流 ----------
  async function thsFlow(type) {
    let html = '';
    try {
      html = await getText(`https://data.10jqka.com.cn/funds/${type}/`, {
        gbk: true,
        headers: { Referer: 'https://data.10jqka.com.cn/' },
      });
      if (!html || html.length < 2000) throw new Error('empty');
    } catch (e) {
      if (process.env.NEWS_PROXY_URL) {
        try {
          const proxy = process.env.NEWS_PROXY_URL.replace(/\/news$/, '/thsflow');
          const j = await getJson(`${proxy}?token=${process.env.NEWS_PROXY_TOKEN || ''}&type=${type}`);
          html = j.html || '';
        } catch (e2) {
          console.log('资金流代理失败：' + e2.message);
        }
      }
    }
    return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
      .map((m) =>
        [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) =>
          x[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        )
      )
      .filter((r) => r.length >= 9 && /^\d+$/.test(r[0] || ''));
  }

  let fundFlow = { available: false };
  try {
    const hyRows = await thsFlow('hyzjl');
    const gnRows = await thsFlow('gnzjl');
    const mapRow = (r) => ({
      name: r[1],
      pct: r[3],
      inflow: parseFloat(r[4]),
      outflow: parseFloat(r[5]),
      net: parseFloat(r[6]),
      leader: r[8],
      leaderPct: r[9],
    });
    const industriesFlow = hyRows.map(mapRow).filter((x) => x.name && Number.isFinite(x.net));
    const conceptsFlow = gnRows.map(mapRow).filter((x) => x.name && Number.isFinite(x.net));
    const focusKw = ['半导体', '存储', 'AI', '人工智能', '光通信', '光模块', '通信', '机器人', '算力', '芯片', '消费电子', '计算机', '光学光电子'];
    const seenF = new Set();
    const focus = [];
    for (const f of [...industriesFlow, ...conceptsFlow]) {
      if (!focusKw.some((k) => f.name.includes(k))) continue;
      if (seenF.has(f.name)) continue;
      seenF.add(f.name);
      focus.push(f);
    }
    const sorted = [...industriesFlow].sort((a, b) => b.net - a.net);
    fundFlow = {
      available: industriesFlow.length > 0,
      marketNetYi: +industriesFlow.reduce((a, b) => a + (b.net || 0), 0).toFixed(1),
      topInflow: sorted.slice(0, 5),
      topOutflow: sorted.slice(-5).reverse(),
      focus: focus.sort((a, b) => b.net - a.net).slice(0, 10),
      industries: industriesFlow,
    };
  } catch (e) {
    console.log('资金流获取失败：' + e.message);
  }

  // 个股资金流（同花顺个股资金流榜单）
  try {
    const ggRows = await thsFlow('ggzjl');
    const parseAmt = (s) => {
      if (!s) return 0;
      let v = parseFloat(String(s).replace(/,/g, ''));
      if (!Number.isFinite(v)) return 0;
      if (String(s).includes('万')) v = v / 10000;
      return v;
    };
    const list = ggRows
      .map((r) => ({
        code: r[1],
        name: r[2],
        pct: r[4],
        net: parseAmt(r[8]),
      }))
      .filter((x) => /^\d{6}$/.test(x.code || ''));
    list.sort((a, b) => b.net - a.net);
    fundFlow.stockInflow = list.slice(0, 5);
    fundFlow.stockOutflow = list.slice(-5).reverse();
  } catch (e) {
    console.log('个股资金流失败：' + e.message);
  }

  // 保存当日资金流快照，供 5 日 / 20 日持续性统计
  if (fundFlow.available && tradeDateStr) {
    await mkdir('archive/flow', { recursive: true });
    await writeFile(
      `archive/flow/${tradeDateStr}.json`,
      JSON.stringify({
        date: tradeDateStr,
        industries: (fundFlow.industries || []).map((x) => ({ name: x.name, net: x.net })),
      }),
      'utf8'
    );
  }

  // 5 日 / 20 日累计
  try {
    const files = (await readdir('archive/flow'))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
      .slice(-20);
    const history = [];
    for (const f of files) history.push(JSON.parse(await readFile(`archive/flow/${f}`, 'utf8')));
    const sums = {};
    const names = new Set((history[history.length - 1]?.industries || []).map((x) => x.name));
    for (const name of names) {
      const sum = (days) =>
        history
          .slice(-days)
          .reduce((a, h) => a + ((h.industries || []).find((x) => x.name === name)?.net || 0), 0);
      sums[name] = { d5: +sum(5).toFixed(1), d20: +sum(20).toFixed(1) };
    }
    fundFlow.persistence = { days: history.length, sums };
  } catch {
    fundFlow.persistence = null;
  }

  const facts = {
    generatedAt: new Date().toISOString(),
    tradeDate: tradeDateStr,
    todayCN,
    skip: !isTradingDay && !process.env.FORCE,
    sources: '行情：腾讯/新浪；财务：东方财富 F10',
    indices,
    news,
    newsSource,
    articles,
    focusNews: focusNews.slice(0, 15),
    keywordHits,
    breadth: upSectors + downSectors > 0 ? { upSectors, downSectors, note: '按行业涨跌统计' } : null,
    industries: industryTop,
    industryBottom,
    gainers,
    turnover,
    hotStock: { ...hot, quote, technical, financials, business, reports, moneyFlow },
    fundFlow,
    watch,
  };

  await mkdir('data', { recursive: true });
  await writeFile('data/ashare.json', JSON.stringify(facts, null, 2), 'utf8');
  console.log(`交易日 ${tradeDateStr}；指数 ${indices.map((i) => `${i.name}${i.pct}%`).join(' ')}`);
  if (Object.keys(keywordHits).length) console.log('关键词命中：' + JSON.stringify(keywordHits));
  console.log(`新闻：${news.length} 条（${newsSource || '无'}），要闻 ${articles.length} 条`);  console.log(`行业上涨 ${upSectors} / 下跌 ${downSectors}；最火 ${hot.name}(${hot.code})`);
  console.log('财务', JSON.stringify(financials));
})();
