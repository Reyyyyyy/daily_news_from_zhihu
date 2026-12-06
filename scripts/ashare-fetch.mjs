// 抓取 A 股当日数据并计算指标，输出 facts.json
import { writeFile, mkdir } from 'node:fs/promises';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' };

async function getJson(url, opts = {}) {
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url, {
        headers: { ...H, ...(opts.headers || {}) },
        signal: AbortSignal.timeout(25000),
        ...opts,
      });
      const text = await res.text();
      return JSON.parse(text);
    } catch (e) {
      if (i === 3) throw new Error(`${url} -> ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

const secid = (code) => (/^[68]/.test(code) ? `1.${code}` : `0.${code}`);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const yi = (v) => (v == null ? null : Math.round((v / 1e8) * 100) / 100);

function ma(arr, n) {
  if (arr.length < n) return null;
  const slice = arr.slice(-n);
  return slice.reduce((a, b) => a + b, 0) / n;
}

function ema(arr, n) {
  if (!arr.length) return [];
  const k = 2 / (n + 1);
  const out = [arr[0]];
  for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k));
  return out;
}

function macd(closes) {
  const e12 = ema(closes, 12);
  const e26 = ema(closes, 26);
  const dif = e12.map((v, i) => v - e26[i]);
  const dea = ema(dif, 9);
  return { dif: dif[dif.length - 1], dea: dea[dea.length - 1], hist: (dif[dif.length - 1] - dea[dea.length - 1]) * 2 };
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
  const rs = loss === 0 ? Infinity : gain / loss;
  return rs === Infinity ? 100 : 100 - 100 / (1 + rs);
}

function percentile(arr, v) {
  const below = arr.filter((x) => x < v).length;
  return Math.round((below / arr.length) * 100);
}

(async () => {
  // ---------- 1. 指数 ----------
  const idx = await getJson(
    'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000001,0.399001,0.399006,1.000688,0.899050&fields=f2,f3,f4,f6,f12,f14'
  );
  const indices = (idx.data?.diff || []).map((d) => ({
    name: d.f14,
    code: d.f12,
    price: d.f2,
    pct: d.f3,
    amountYi: yi(d.f6),
  }));

  // ---------- 2. 涨跌家数：用二级行业成分股数量汇总，避免逐页拉全市场 ----------
  let breadth = null;
  try {
    const industryPages = await Promise.all(
      [1, 2, 3, 4, 5].map((pn) =>
        getJson(
          `https://push2.eastmoney.com/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2&fields=f12,f14,f104,f105`
        )
      )
    );
    const lvl2 = industryPages
      .flatMap((p) => p.data?.diff || [])
      .filter((d) => /Ⅱ$/.test(d.f14 || ''));
    const up = lvl2.reduce((a, d) => a + (d.f104 || 0), 0);
    const down = lvl2.reduce((a, d) => a + (d.f105 || 0), 0);
    if (up + down > 3000) breadth = { up, down, total: up + down, note: '按二级行业成分股汇总' };
  } catch (e) {
    console.log('涨跌家数获取失败：' + e.message);
  }

  // ---------- 3. 板块 ----------
  const sectorUrl = (type, pz, fid) =>
    `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=${fid}&fs=m:90+t:${type}&fields=f12,f14,f3,f62,f104,f105`;
  const ind = await getJson(sectorUrl(2, 90, 'f3')).catch(() => ({ data: { diff: [] } }));
  const industries = (ind.data?.diff || []).map((d) => ({
    name: d.f14,
    pct: d.f3,
    mainInflowYi: yi(d.f62),
    up: d.f104,
    down: d.f105,
  }));
  const industryTop = [];
  const seenBase = new Set();
  for (const s of industries) {
    const base = s.name.replace(/[ⅠⅡⅢ]+$/, '');
    if (seenBase.has(base)) continue;
    seenBase.add(base);
    industryTop.push(s);
    if (industryTop.length >= 8) break;
  }
  const con = await getJson(sectorUrl(3, 10, 'f3')).catch(() => ({ data: { diff: [] } }));
  const concepts = (con.data?.diff || []).map((d) => ({
    name: d.f14,
    pct: d.f3,
    mainInflowYi: yi(d.f62),
  }));

  // ---------- 4. 个股榜单 ----------
  const stockUrl = (fid, pz) =>
    `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=${fid}&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f14,f2,f3,f6,f8,f9,f20`;
  const gainers = ((await getJson(stockUrl('f3', 20)).catch(() => ({ data: { diff: [] } }))).data?.diff || []).map((d) => ({
    code: d.f12,
    name: d.f14,
    price: d.f2,
    pct: d.f3,
    amountYi: yi(d.f6),
    turnover: d.f8,
    pe: d.f9,
    capYi: yi(d.f20),
  }));
  const turnover = ((await getJson(stockUrl('f6', 20)).catch(() => ({ data: { diff: [] } }))).data?.diff || []).map((d) => ({
    code: d.f12,
    name: d.f14,
    price: d.f2,
    pct: d.f3,
    amountYi: yi(d.f6),
    turnover: d.f8,
    pe: d.f9,
    capYi: yi(d.f20),
  }));

  // ---------- 5. 人气榜 ----------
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
  const popularity = (pop.data || []).map((d, i) => ({
    rank: d.rk || i + 1,
    code: String(d.sc || '').slice(2),
    market: String(d.sc || '').slice(0, 2),
  }));

  // ---------- 6. 选“最火公司”：人气榜与成交额榜交集 ----------
  const turnoverByCode = new Map(turnover.map((s, i) => [s.code, { ...s, turnoverRank: i + 1 }]));
  const popByCode = new Map(popularity.map((p) => [p.code, p]));
  const candidates = popularity.slice(0, 15).map((p) => {
    const t = turnoverByCode.get(p.code);
    return {
      code: p.code,
      popRank: p.rank,
      turnoverRank: t ? t.turnoverRank : 999,
      name: t?.name || null,
      score: p.rank + (t ? t.turnoverRank : 60),
    };
  });
  candidates.sort((a, b) => a.score - b.score);
  let hot = candidates[0];
  if (!hot || !hot.name) {
    if (!turnover.length) {
      console.error('行情榜单为空：可能被上游限流，请稍后重试');
      process.exit(1);
    }
    hot = { code: turnover[0].code, name: turnover[0].name, popRank: null, turnoverRank: 1, score: 1 };
  }

  // ---------- 7. 个股详情 ----------
  const sid = secid(hot.code);
  const detail = await getJson(
    `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&secid=${sid}&fields=f43,f57,f58,f116,f117,f162,f167,f168,f173,f60,f44,f45`
  );
  const q = detail.data || {};
  const quote = {
    code: q.f57,
    name: q.f58,
    price: num(q.f43),
    prevClose: num(q.f60),
    high52: num(q.f44),
    low52: num(q.f45),
    capYi: yi(q.f116),
    floatCapYi: yi(q.f117),
    peDynamic: num(q.f162),
    pb: num(q.f167),
    turnover: num(q.f168),
    roe: num(q.f173),
  };

  // K 线（近 3 年）
  const kl = await getJson(
    `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${sid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=1&beg=20230101&end=20500101`
  );
  const klines = (kl.data?.klines || []).map((line) => {
    const [date, open, close, high, low, volume, amount] = line.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume, amount: +amount };
  });
  const closes = klines.map((k) => k.close);
  const last = klines[klines.length - 1];
  const m = macd(closes);
  const technical = {
    date: last?.date,
    close: last?.close,
    ma5: ma(closes, 5),
    ma10: ma(closes, 10),
    ma20: ma(closes, 20),
    ma60: ma(closes, 60),
    ma120: ma(closes, 120),
    macd: { dif: +m.dif.toFixed(3), dea: +m.dea.toFixed(3), hist: +m.hist.toFixed(3) },
    rsi14: rsi(closes),
    volRatio: last && klines.length > 6 ? +(last.volume / ma(klines.map((k) => k.volume), 5)).toFixed(2) : null,
    pricePercentile3y: closes.length > 100 ? percentile(closes, last.close) : null,
    high3y: Math.max(...closes),
    low3y: Math.min(...closes),
    chg5d: closes.length > 5 ? +(((last.close / closes[closes.length - 6] - 1) * 100).toFixed(2)) : null,
    chg20d: closes.length > 20 ? +(((last.close / closes[closes.length - 21] - 1) * 100).toFixed(2)) : null,
  };

  // 资金流（近 10 日）
  const ff = await getJson(
    `https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=30&klt=101&secid=${sid}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56`
  );
  const flows = (ff.data?.klines || []).slice(-10).map((line) => {
    const p = line.split(',');
    return { date: p[0], mainYi: yi(+p[1]) };
  });
  const main5 = flows.slice(-5).reduce((a, b) => a + (b.mainYi || 0), 0);

  // 财务
  const finCode = `${
    /^6/.test(hot.code) ? 'SH' : 'SZ'
  }${hot.code}`;
  const fin = await getJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${finCode}`
  );
  const f = fin.data?.[0] || {};
  const financials = {
    reportDate: (f.REPORT_DATE || '').slice(0, 10),
    reportType: f.REPORT_DATE_NAME,
    revenueYi: yi(f.TOTALOPERATEREVE),
    revenueYoy: num(f.TOTALOPERATEREVETZ),
    netProfitYi: yi(f.PARENTNETPROFIT),
    netProfitYoy: num(f.PARENTNETPROFITTZ),
    grossMargin: num(f.XSMLL),
    netMargin: num(f.XSJLL),
    roe: num(f.ROEJQ),
    debtRatio: num(f.ZCFZL),
    eps: num(f.EPSJB),
    bps: num(f.BPS),
  };

  // 主营构成
  const biz = await getJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/BusinessAnalysis/PageAjax?code=${finCode}`
  );
  const zy = (biz.zygcfx || []).filter((x) => x.MAINOP_TYPE === '2');
  const latestBizDate = zy[0]?.REPORT_DATE;
  const business = zy
    .filter((x) => x.REPORT_DATE === latestBizDate)
    .sort((a, b) => (b.MAIN_BUSINESS_INCOME || 0) - (a.MAIN_BUSINESS_INCOME || 0))
    .slice(0, 5)
    .map((x) => ({
      item: x.ITEM_NAME,
      incomeYi: yi(x.MAIN_BUSINESS_INCOME),
      ratio: x.MBI_RATIO ? +(x.MBI_RATIO * 100).toFixed(1) : null,
      grossMargin: x.GROSS_RPOFIT_RATIO ? +(x.GROSS_RPOFIT_RATIO * 100).toFixed(1) : null,
    }));
  const profile = {
    industry: (biz.zyfw?.[0]?.SECUCODE ? null : null) || null,
    scope: biz.zyfw?.[0]?.BUSINESS_SCOPE || null,
  };

  // 研报
  const rep = await getJson(
    `https://reportapi.eastmoney.com/report/list?pageSize=6&pageNo=1&qType=0&code=${hot.code}&beginTime=2026-06-01&endTime=2026-12-31`
  );
  const reports = (rep.data || []).map((r) => ({
    title: r.title,
    org: r.orgSName,
    date: (r.publishDate || '').slice(0, 10),
    rating: r.emRatingName,
    peThisYear: num(parseFloat(r.predictThisYearPe)),
    peNextYear: num(parseFloat(r.predictNextYearPe)),
    targetPrice: num(parseFloat(r.indvAimPriceT || '')),
  }));

  const todayCN = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const isTradingDay = technical.date === todayCN;
  if (!isTradingDay && !process.env.FORCE) {
    console.log(`非交易日：最新数据 ${technical.date}，今天 ${todayCN}，跳过`);
  }

  const facts = {
    generatedAt: new Date().toISOString(),
    tradeDate: technical.date,
    todayCN,
    skip: !isTradingDay && !process.env.FORCE,
    indices,
    breadth,
    industries: industryTop,
    concepts,
    gainers,
    turnover,
    popularity: popularity.slice(0, 10),
    hotStock: { ...hot, quote, technical, flows, main5Yi: main5, financials, business, profile, reports },
  };

  await mkdir('data', { recursive: true });
  await writeFile('data/ashare.json', JSON.stringify(facts, null, 2), 'utf8');
  console.log('日期:', facts.tradeDate);
  console.log('指数:', indices.map((i) => `${i.name} ${i.pct}%`).join(' | '));
  console.log('涨跌:', `${breadth.up} 涨 / ${breadth.down} 跌, 涨停 ${breadth.limitUp}`);
  console.log('热门行业:', industries.slice(0, 5).map((x) => `${x.name} ${x.pct}%`).join(' | '));
  console.log('最火公司:', hot.name, hot.code, '人气', hot.popRank, '成交额', hot.turnoverRank);
  console.log('财务:', JSON.stringify(financials));
  console.log('技术:', JSON.stringify(technical));
})();
