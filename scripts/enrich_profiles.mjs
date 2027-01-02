#!/usr/bin/env node
/**
 * 增量补全 pikajav-rules/actress_profiles.json：
 * 扫描 AV League 全站人气女优列表（前 40 页 ≈ 2400 人），匹配 actress_zh_map.json (1095人)
 * 与 rankings.json 中尚缺档案的女优，批量拉取个人资料页并原子写入 actress_profiles.json + manifest.json。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');

const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1') {
  const child = spawnSync(process.execPath, [SCRIPT_FILE, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
  process.exit(child.status ?? 1);
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const AVLEAGUE_BASE = 'https://www.av-league.com';
const DIRECTORY_PAGES = 40; // 40 * 60 = 2400 top actresses
const CONCURRENCY = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.error('[enrich_profiles]', ...args);

function formatLocalDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function normalizeKey(raw) {
  return String(raw ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

async function fetchText(url, retries = 8, timeoutMs = 20000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,*/*' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(Math.min(4000, 400 * attempt));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`请求失败: ${url}: ${lastErr?.message || lastErr}`);
}

function parseListPage(html) {
  const out = [];
  const chunks = html.split('<div class="l-box">').slice(1);
  for (const chunk of chunks) {
    const m = chunk.match(/<div class="l-name">\s*<a href="\/actress\/(\d+)\.html">([\s\S]*?)<\/a>/);
    if (!m) continue;
    const id = m[1];
    const name = decodeHtmlEntities(stripTags(m[2]));
    if (!id || !name) continue;
    const imgMatch = chunk.match(/<div class="l-pic"><img[^>]+src="([^"]+)"/);
    const cupMatch = chunk.match(/<span class="l-metric-badge"><strong>([^<]+)<\/strong><small>カップ<\/small><\/span>/);
    const voteMatch = chunk.match(/<div class="l-vote"><i[^>]*><\/i>\s*([\d,]+)\s*<\/div>/);
    out.push({
      id,
      name,
      imageUrl: imgMatch ? new URL(imgMatch[1], AVLEAGUE_BASE).href : '',
      cup: cupMatch ? decodeHtmlEntities(cupMatch[1]).replace(/カップ/g, '').trim() : '',
      votes: voteMatch ? Number(voteMatch[1].replace(/,/g, '')) : 0,
    });
  }
  return out;
}

function parseActressProfile(html) {
  const worksMatch = html.match(/<th scope="row">出演数<\/th><td>\s*(\d+)本/);
  const soloMatch = html.match(/<th scope="row">単体本数<\/th><td>\s*(\d+)本/);
  const workCount = worksMatch ? Number(worksMatch[1]) : null;
  const soloCount = soloMatch ? Number(soloMatch[1]) : null;
  const cupMatch = html.match(/B:\d+\s*[（(]([^）)]+)[）)]/);
  const bwhMatch = html.match(/(B:\d+\s*[（(][^）)]+[）)]\s*\/\s*W:\d+\s*\/\s*H:\d+)/);
  const heightMatch = html.match(/(\d{3})\s*cm/i);
  const birthMatch = html.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const ageMatch = html.match(/[（(](\d{2})歳[）)]/);
  const debutMatch = html.match(/デビュー[^<0-9]{0,20}(\d{4})年/);
  const ogImageMatch = html.match(/<meta property="og:image" content="([^"]+)"/i);
  const cup = cupMatch ? decodeHtmlEntities(cupMatch[1]).replace(/カップ/g, '').trim() : '';
  const imageUrl = ogImageMatch ? decodeHtmlEntities(ogImageMatch[1]).trim() : '';
  const birthday = birthMatch
    ? `${birthMatch[1]}-${String(birthMatch[2]).padStart(2, '0')}-${String(birthMatch[3]).padStart(2, '0')}`
    : null;
  let age = ageMatch ? Number(ageMatch[1]) : null;
  if (!age && birthMatch) {
    const now = new Date();
    age = now.getFullYear() - Number(birthMatch[1]);
    if (now.getMonth() + 1 < Number(birthMatch[2])) age -= 1;
  }
  const heightCm = heightMatch ? Number(heightMatch[1]) : null;
  const measurements = bwhMatch ? decodeHtmlEntities(bwhMatch[1]).replace(/\s+/g, ' ').trim() : null;
  const debutYear = debutMatch ? Number(debutMatch[1]) : null;
  return { workCount, soloCount, cup, imageUrl, age, birthday, heightCm, measurements, debutYear };
}

async function mapPool(items, concurrency, worker) {
  let cursor = 0;
  let done = 0;
  const results = new Array(items.length);
  async function run() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
      done++;
      if (done % 100 === 0 || done === items.length) log(`进度: ${done}/${items.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

async function writeJsonAtomic(filePath, obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  const buf = Buffer.from(text, 'utf8');
  const tmp = `${filePath}.tmp.${process.pid}`;
  await writeFile(tmp, buf);
  await rename(tmp, filePath);
  return {
    sizeBytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

async function main() {
  const dict = JSON.parse(await readFile(path.join(ROOT_DIR, 'actress_zh_map.json'), 'utf8'));
  const rankings = JSON.parse(await readFile(path.join(ROOT_DIR, 'rankings.json'), 'utf8'));
  const existingFile = path.join(ROOT_DIR, 'actress_profiles.json');
  const existingData = JSON.parse(await readFile(existingFile, 'utf8'));
  const profiles = { ...(existingData.profiles || {}) };
  const beforeCount = Object.keys(profiles).length;

  // Build dictionary lookup index: any variant -> canonical record
  const dictByVariant = new Map();
  const targetKeys = new Set();
  for (const e of dict.entries) {
    const native = (e.native || e.zh || '').trim();
    const zh = (e.zh || native).trim();
    const romaji = (e.romaji || '').trim() || null;
    const canonicalKey = normalizeKey(native || zh);
    if (!canonicalKey) continue;
    const rec = { canonicalKey, zh, native, romaji };
    targetKeys.add(canonicalKey);
    for (const v of [e.native, e.zh, e.romaji, ...(e.aliases || [])]) {
      const k = normalizeKey(v);
      if (k && !dictByVariant.has(k)) dictByVariant.set(k, rec);
    }
  }

  // Also include all ranked actresses as targets
  for (const board of rankings.boards || []) {
    const lists = board.subBoards?.length ? board.subBoards.map((s) => s.items) : [board.items || []];
    for (const items of lists) {
      for (const item of items) {
        const k = normalizeKey(item.canonicalKey || item.native || item.zh);
        if (k) {
          targetKeys.add(k);
          if (!dictByVariant.has(k)) {
            dictByVariant.set(k, {
              canonicalKey: k,
              zh: item.zh || item.native,
              native: item.native || item.zh,
              romaji: item.romaji || null,
            });
          }
        }
      }
    }
  }

  const buckets = [
    { ctag: 50, pages: 25 }, // 20代
    { ctag: 51, pages: 20 }, // 30代
    { ctag: 49, pages: 5 },  // 10代
    { ctag: 17, pages: 8 },  // 40代
  ];
  const pageUrls = [];
  for (const b of buckets) {
    for (let p = 1; p <= b.pages; p++) {
      pageUrls.push(`${AVLEAGUE_BASE}/actress-list/ctag/${b.ctag}_all_default_${p}.html`);
    }
  }
  log(`已有档案 ${beforeCount} 人，目标集合 ${targetKeys.size} 人，开始扫描 AV League ${pageUrls.length} 页全年龄段目录...`);

  const matchedByCanonical = new Map();
  let scanned = 0;

  await mapPool(pageUrls, 8, async (url) => {
    try {
      const html = await fetchText(url, 6, 20000);
      const rows = parseListPage(html);
      scanned += rows.length;
      for (const row of rows) {
        const k = normalizeKey(row.name);
        const rec = dictByVariant.get(k);
        if (!rec) continue;
        if (profiles[rec.canonicalKey]?.age && profiles[rec.canonicalKey]?.measurements) continue;
        if (!matchedByCanonical.has(rec.canonicalKey)) {
          matchedByCanonical.set(rec.canonicalKey, { rec, row });
        }
      }
    } catch (_err) {
      // Some tail pages may not exist; ignore cleanly.
    }
  });

  const toFetch = [...matchedByCanonical.values()];
  log(`扫描 ${scanned} 条目录记录，匹配到待补全/新建档案 ${toFetch.length} 人，开始拉取资料页...`);

  let fetchedOk = 0;
  let fetchedFail = 0;
  await mapPool(toFetch, CONCURRENCY, async ({ rec, row }) => {
    try {
      const html = await fetchText(`${AVLEAGUE_BASE}/actress/${row.id}.html`, 6, 20000);
      const p = parseActressProfile(html);
      const prev = profiles[rec.canonicalKey] || {};
      profiles[rec.canonicalKey] = {
        zh: rec.zh || prev.zh || row.name,
        native: rec.native || prev.native || row.name,
        romaji: rec.romaji || prev.romaji || null,
        avatarUrl: p.imageUrl || row.imageUrl || prev.avatarUrl || '',
        age: p.age ?? prev.age ?? null,
        birthday: p.birthday ?? prev.birthday ?? null,
        heightCm: p.heightCm ?? prev.heightCm ?? null,
        measurements: p.measurements ?? prev.measurements ?? null,
        cup: p.cup || row.cup || prev.cup || null,
        debutYear: p.debutYear ?? prev.debutYear ?? null,
        soloCount: p.soloCount ?? prev.soloCount ?? null,
        totalCount: p.workCount ?? prev.totalCount ?? null,
        ratingScore: prev.ratingScore ?? null,
        votes: row.votes > 0 ? row.votes : (prev.votes ?? null),
      };
      fetchedOk++;
    } catch (err) {
      fetchedFail++;
    }
  });

  const updatedAt = formatLocalDate();
  const afterCount = Object.keys(profiles).length;
  const payload = { version: 1, updatedAt, count: afterCount, profiles };
  const { sizeBytes, sha256 } = await writeJsonAtomic(existingFile, payload);

  const manifestFile = path.join(ROOT_DIR, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.version = Number(manifest.version || 6) + 1;
  manifest.updatedAt = updatedAt;
  manifest.profiles = {
    url: 'https://raw.githubusercontent.com/secondt732-source/pikajav-rules/main/actress_profiles.json',
    sha256,
  };
  await writeJsonAtomic(manifestFile, manifest);

  const vals = Object.values(profiles);
  const pct = (fn) => `${Math.round((vals.filter(fn).length / Math.max(1, vals.length)) * 100)}%`;
  console.log(JSON.stringify({
    beforeCount,
    afterCount,
    fetchedOk,
    fetchedFail,
    sizeBytes,
    sha256,
    manifestVersion: manifest.version,
    coverage: {
      avatarUrl: pct((p) => !!p.avatarUrl),
      age: pct((p) => p.age != null),
      cup: pct((p) => !!p.cup),
      heightCm: pct((p) => p.heightCm != null),
      measurements: pct((p) => !!p.measurements),
      debutYear: pct((p) => p.debutYear != null),
    },
  }, null, 2));
}

main().catch((err) => {
  console.error('[enrich_profiles] 失败:', err?.stack || err);
  process.exit(1);
});
