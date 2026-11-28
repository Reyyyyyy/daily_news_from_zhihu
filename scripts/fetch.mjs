#!/usr/bin/env node
// 抓取知乎热榜，归一化后写入 data/hot.json
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const API = 'https://api.zhihu.com/topstory/hot-list?limit=50';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OUT = 'data/hot.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchOnce() {
  const res = await fetch(API, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: 'https://www.zhihu.com/hot',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim().startsWith('{')) throw new Error('返回的不是 JSON（可能被风控或接口变更）');
  // 知乎问题 ID 超过 2^53，直接 JSON.parse 会丢精度导致链接错误；
  // 先给 16 位以上的整数加引号，再解析。
  const safeText = text.replace(/:\s*(\d{16,})/g, ': "$1"');
  return JSON.parse(safeText);
}

let json = null;
for (let attempt = 1; attempt <= 3 && !json; attempt++) {
  try {
    json = await fetchOnce();
  } catch (err) {
    console.error(`第 ${attempt} 次抓取失败：${err.message}`);
    if (attempt < 3) await sleep(attempt * 3000);
  }
}

if (!json || !Array.isArray(json.data) || json.data.length === 0) {
  console.error('抓取失败：接口没有返回热榜数据');
  process.exit(1);
}

const items = json.data
  .map((entry) => {
    const t = entry.target || {};
    return {
      id: t.id,
      title: String(t.title || '').trim(),
      excerpt: String(t.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      heat: entry.detail_text || '',
      answers: t.answer_count ?? 0,
      tag: entry.card_label?.type || '',
      url: t.id ? `https://www.zhihu.com/question/${t.id}` : '',
    };
  })
  .filter((it) => it.title && it.url);

if (items.length < 5) {
  console.error(`抓取失败：有效条目只有 ${items.length} 条`);
  process.exit(1);
}

await mkdir(dirname(OUT), { recursive: true });
await writeFile(
  OUT,
  JSON.stringify({ fetchedAt: new Date().toISOString(), count: items.length, items }, null, 2),
  'utf8'
);
console.log(`抓取成功：${items.length} 条 → ${OUT}`);
