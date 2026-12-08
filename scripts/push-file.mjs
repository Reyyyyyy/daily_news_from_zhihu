#!/usr/bin/env node
// 通用推送：node push-file.mjs <markdown文件> [标题]
import { readFile } from 'node:fs/promises';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const file = process.argv[2];
if (!file) fail('缺少参数：markdown 文件路径或 --failure');

const failure = file === '--failure';
let md;
let title;

if (failure) {
  title = process.argv[3] || 'A股复盘 · 生成失败';
  const run =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions`
      : '';
  md = `今天的 A 股复盘没有生成成功，请查看运行日志：\n${run}`;
} else {
  try {
    md = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  } catch {
    fail(`找不到文件 ${file}`);
  }
  const firstLine = md.split('\n').find((line) => line.startsWith('# '));
  title = (process.argv[3] || (firstLine ? firstLine.replace(/^#\s*/, '') : 'A股复盘')).trim().slice(0, 60);
}

const content = md.length > 20000 ? `${md.slice(0, 20000)}\n\n…（内容过长已截断，全文见仓库 archive/）` : md;

const provider = process.env.PUSH_PROVIDER || 'pushplus';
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
  /* 非 JSON */
}

if (provider === 'serverchan' ? data && !data.error && (data.code === 0 || data.code === undefined) : data?.code === 200) {
  console.log('推送成功：' + title);
  process.exit(0);
}
fail(`推送失败：HTTP ${res.status} ${text.slice(0, 300)}`);
