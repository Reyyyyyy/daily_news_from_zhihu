#!/usr/bin/env node
// 把 archive/latest.md 推送到微信（PushPlus 或 Server酱）
import { readFile } from 'node:fs/promises';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const failureMode = process.argv.includes('--failure');
const provider = process.env.PUSH_PROVIDER || 'pushplus';

let title = '知乎热榜早报';
let content = '';

if (failureMode) {
  title = '知乎早报 · 生成失败';
  const run = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions`
    : '';
  content = `今天的日报没有生成成功，请查看运行日志：\n${run}`;
} else {
  let md;
  try {
    md = await readFile('archive/latest.md', 'utf8');
  } catch {
    fail('找不到 archive/latest.md，请先运行 summarize.mjs');
  }
  const firstLine = md.split('\n').find((line) => line.startsWith('# ')) || '# 知乎热榜早报';
  title = firstLine.replace(/^#\s*/, '').trim().slice(0, 60);
  content = md.length > 8000 ? md.slice(0, 8000) + '\n\n…（内容过长已截断，全文见仓库 archive/）' : md;
}

let url;
let payload;

if (provider === 'serverchan') {
  const key = process.env.SERVERCHAN_KEY;
  if (!key) fail('缺少 SERVERCHAN_KEY');
  url = `https://sctapi.ftqq.com/${key}.send`;
  payload = { title, desp: content };
} else {
  const token = process.env.PUSHPLUS_TOKEN;
  if (!token) fail('缺少 PUSHPLUS_TOKEN');
  url = 'https://www.pushplus.plus/send';
  payload = { token, title, content, template: 'markdown' };
}

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

const text = await res.text();
let data = null;
try {
  data = JSON.parse(text);
} catch {
  /* 非 JSON 响应 */
}

if (provider === 'serverchan') {
  if (data && !data.error && (data.code === 0 || data.code === undefined)) {
    console.log('推送成功：' + title);
    process.exit(0);
  }
  fail(`推送失败：HTTP ${res.status} ${text.slice(0, 300)}`);
} else {
  if (data?.code === 200) {
    console.log('推送成功：' + title);
    process.exit(0);
  }
  fail(`推送失败：HTTP ${res.status} ${text.slice(0, 300)}`);
}
