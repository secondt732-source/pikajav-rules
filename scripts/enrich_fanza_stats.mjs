#!/usr/bin/env node
/**
 * pikajav-rules v8 增强脚本（纯 Node.js 24 原生 fetch，零第三方依赖）：
 * 1. 从 Proclivity-DB 回填近 11 期 FANZA 月间 TOP100 + 当前 rankings.json hot 榜，
 *    计算 chartPoints / chartMonths / chartBestRank，并直接提取已知 fanzaActressId。
 * 2. 通过 FANZA GraphQL legacySearchPPV 聚合每位女优：
 *    - active（近 12 个月有单体新作）
 *    - soloWorks / soloReviewTotal / soloBookmarkTotal / soloReviewPerWork
 *    - reviewCountTotal / bookmarkTotal
 *    - ratingScore（按单体评论数加权的真实星级均分，保留 2 位小数）
 * 3. 从 rankings.json 12 个 AV League 分类榜反写离线 tags 数组（支撑客户端冷启动相似女优）。
 * 4. 在 rankings.json 中生成诚实口径的 alltime 历代人气榜（TOP 150，带 active 字段）。
 * 5. 更新 manifest.json 至 v8 并刷新 SHA-256。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_FILE), '..');
const IS_MAIN = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === SCRIPT_FILE;

const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (IS_MAIN && proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1' && process.env.PIKAJAV_PROXY_REEXEC !== '1') {
  const child = spawnSync(process.execPath, [SCRIPT_FILE, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', PIKAJAV_PROXY_REEXEC: '1' },
  });
  process.exit(child.status ?? 1);
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FANZA_GQL = 'https://api.video.dmm.co.jp/graphql';
const CONCURRENCY = 6;
const PAGE_LIMIT = 120;
const MAX_PAGES = 16; // up to 1,920 works per actress

const PROCLIVITY_MONTHS = [
  'https://proclivity-db.com/ranking/fanza/video/y2025/2025-12',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-01',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-02',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-03',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-04',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-05',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-06',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-07',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-08',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-09',
  'https://proclivity-db.com/ranking/fanza/video/y2026/2026-10',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const DEFAULT_MAX_AGE_DAYS = 14;

export function parseCliArgs(argv = []) {
  let incremental = false;
  let full = false;
  let maxAgeDays = DEFAULT_MAX_AGE_DAYS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--incremental') incremental = true;
    else if (arg === '--full') full = true;
    else if (arg.startsWith('--max-age-days=')) {
      const n = Number(arg.slice('--max-age-days='.length));
      if (Number.isFinite(n) && n >= 0) maxAgeDays = n;
    } else if (arg === '--max-age-days' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) maxAgeDays = n;
    }
  }
  return { incremental, full, maxAgeDays };
}

export function normalizeKey(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

export const RETIRED_KEYS = new Set(['三上悠亜', '明日花キララ', '相沢みなみ', '高橋しょう子', '架乃ゆら', '新ありな', '楓カレン'].map(normalizeKey));

export function shouldSkipProfile(
  key,
  profile,
  { incremental = false, full = false, maxAgeDays = DEFAULT_MAX_AGE_DAYS, isCharted = false, nowMs = Date.now() } = {},
) {
  if (full) return { skip: false, reason: null };
  const p = profile || {};
  const hasStats = typeof p.reviewCountTotal === 'number' && Number.isFinite(p.reviewCountTotal);

  if (RETIRED_KEYS.has(key) && hasStats && p.reviewCountTotal > 0) {
    return { skip: true, reason: 'retired' };
  }
  if (!incremental) {
    return { skip: false, reason: null };
  }
  if (!p.fanzaActressId || !hasStats) {
    return { skip: false, reason: null };
  }
  if (p.active === false && !isCharted) {
    return { skip: true, reason: 'inactive' };
  }
  if (typeof p.statsUpdatedAt === 'string' && p.statsUpdatedAt.trim()) {
    const updatedMs = Date.parse(p.statsUpdatedAt.trim());
    if (Number.isFinite(updatedMs)) {
      const ageDays = (nowMs - updatedMs) / 86400000;
      if (ageDays >= -1 && ageDays < maxAgeDays) {
        return { skip: true, reason: 'fresh' };
      }
    }
  }
  return { skip: false, reason: null };
}

function stripParens(raw) {
  return String(raw ?? '').replace(/（[^）]*）|\([^)]*\)/g, '').trim();
}

function rankToPoints(rank) {
  if (!Number.isFinite(rank) || rank < 1 || rank > 100) return 0;
  return 100 * Math.pow(1 - (rank - 1) / 100, 1.2);
}

async function fetchWithRetry(url, opts = {}, retries = 4) {
  let err;
  for (let i = 1; i <= retries; i++) {
    try {
      const res = await fetch(url, {
        ...opts,
        headers: { 'user-agent': UA, ...(opts.headers || {}) },
        signal: AbortSignal.timeout(opts.timeoutMs || 25000),
      });
      if (!res.ok) {
        const httpErr = new Error(`HTTP ${res.status}`);
        httpErr.status = res.status;
        throw httpErr;
      }
      return res;
    } catch (e) {
      err = e;
      if (i < retries) {
        const delayMs = e?.status === 429 ? 2000 * i : 350 * i * i;
        await sleep(delayMs);
      }
    }
  }
  throw err;
}

async function gql(query, variables = {}) {
  const res = await fetchWithRetry(FANZA_GQL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://video.dmm.co.jp',
      referer: 'https://video.dmm.co.jp/av/list/',
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(json.errors.map((e) => e.message).join('; '));
  return json.data;
}

const FIND_ID_Q = `
query($q: String!) {
  legacySearchPPV(limit: 20, offset: 0, floor: AV, includeExplicit: true, sort: SALES_COUNT, queryWord: $q) {
    result { contents { actresses { id name } } }
  }
}`;

const WORKS_Q = `
query($id: ID!, $limit: Int!, $offset: Int!) {
  legacySearchPPV(limit: $limit, offset: $offset, floor: AV, includeExplicit: true, sort: RELEASE_DATE, filter: { actressIds: { ids: [{ id: $id }] } }) {
    result {
      pageInfo { hasNext }
      contents {
        id
        bookmarkCount
        review { average count }
        actresses { id }
      }
    }
  }
}`;

async function main() {
  const t0 = Date.now();
  const cli = parseCliArgs(process.argv.slice(2));
  const today = new Date().toISOString().slice(0, 10);
  const dictJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'actress_zh_map.json'), 'utf8'));
  const rankingsJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'rankings.json'), 'utf8'));
  const profilesJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'actress_profiles.json'), 'utf8'));
  const manifestJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));

  // Build dictionary lookup
  const dictByKey = new Map();
  for (const e of dictJson.entries || []) {
    const names = [e.native, e.zh, e.romaji, ...(e.aliases || [])].filter(Boolean);
    for (const n of names) {
      const k = normalizeKey(n);
      if (k && !dictByKey.has(k)) dictByKey.set(k, e);
    }
  }

  // 1. Collect offline tags per actress from rankings.json 12 category boards
  const tagsByKey = new Map();
  const tagsBoard = (rankingsJson.boards || []).find((b) => b.id === 'tags');
  for (const sub of tagsBoard?.subBoards || []) {
    for (const item of sub.items || []) {
      const k = normalizeKey(item.canonicalKey || item.native || item.zh);
      if (!k) continue;
      if (!tagsByKey.has(k)) tagsByKey.set(k, new Set());
      tagsByKey.get(k).add(sub.label);
    }
  }

  // 2. Backfill 11 monthly rankings from Proclivity-DB + current hot board
  const chartStats = new Map(); // key -> { points, months, bestRank }
  const knownFanzaIdByKey = new Map();

  function recordChart(rawName, rank, fanzaId) {
    const clean = stripParens(rawName);
    const hit = dictByKey.get(normalizeKey(clean)) || dictByKey.get(normalizeKey(rawName));
    const key = normalizeKey(hit?.native || clean || rawName);
    if (!key) return;
    if (fanzaId && !knownFanzaIdByKey.has(key)) knownFanzaIdByKey.set(key, String(fanzaId));
    const cur = chartStats.get(key) || { points: 0, months: 0, bestRank: 999 };
    cur.points += rankToPoints(rank);
    cur.months += 1;
    if (rank < cur.bestRank) cur.bestRank = rank;
    chartStats.set(key, cur);
  }

  let proclivityOk = 0;
  const proclivityResults = new Array(PROCLIVITY_MONTHS.length);
  let pIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, PROCLIVITY_MONTHS.length) }, async () => {
      while (pIdx < PROCLIVITY_MONTHS.length) {
        const i = pIdx++;
        const url = PROCLIVITY_MONTHS[i];
        try {
          const res = await fetchWithRetry(url, { timeoutMs: 20000 }, 3);
          proclivityResults[i] = { url, html: await res.text(), err: null };
        } catch (e) {
          proclivityResults[i] = { url, html: null, err: e };
        }
      }
    }),
  );
  for (const { url, html, err } of proclivityResults) {
    if (err || !html) {
      console.error(`[proclivity] WARN ${url.slice(-7)}: ${err?.message || 'empty'}`);
      continue;
    }
    const rowRe = /<tr[^>]*>\s*<td[^>]*column-1[^>]*>\s*(\d+)\s*<\/td>\s*<td[^>]*column-2[^>]*>.*?actress(?:%3D|=)(\d+).*?>([^<]+)<\/a>/gis;
    let count = 0;
    for (const m of html.matchAll(rowRe)) {
      const rank = Number(m[1]);
      const fid = m[2];
      const name = m[3].trim();
      if (rank >= 1 && rank <= 100 && name) {
        recordChart(name, rank, fid);
        count++;
      }
    }
    if (count > 0) proclivityOk++;
    console.error(`[proclivity] ${url.slice(-7)}: ${count} rows`);
  }

  // Also include current hot board (2026-12)
  const hotBoard = (rankingsJson.boards || []).find((b) => b.id === 'hot');
  for (const item of hotBoard?.items || []) {
    recordChart(item.native || item.zh, item.rank, null);
  }
  console.error(`[chart] Backfilled ${proclivityOk} Proclivity months + current hot -> ${chartStats.size} unique charted actresses, ${knownFanzaIdByKey.size} direct FANZA IDs`);

  // 3. Build target actress list: all existing profiles (787) + all charted/hot/rookie + key retired legends
  const profiles = profilesJson.profiles || {};
  const LEGEND_NAMES = [
    '三上悠亜', '明日花キララ', '相沢みなみ', '桃乃木かな', '新ありな',
    '深田えいみ', '高橋しょう子', '天使もえ', '葵つかさ', '架乃ゆら',
    '小島みなみ', '伊藤舞雪', '楓カレン', '桜空もも', '希島あいり',
    '河北彩花', '波多野結衣', '松本いちか', '瀬戸環奈', '石川澪',
  ];

  // Ensure charted & legends exist in profiles map
  const ensureTarget = (rawName, avatarUrl = null) => {
    const hit = dictByKey.get(normalizeKey(rawName));
    const key = normalizeKey(hit?.native || rawName);
    if (!key) return;
    if (!profiles[key]) {
      profiles[key] = {
        zh: hit?.zh || rawName,
        native: hit?.native || rawName,
        romaji: hit?.romaji || null,
        avatarUrl,
        age: null,
        birthday: null,
        heightCm: null,
        measurements: null,
        cup: null,
        debutYear: null,
        soloCount: null,
        totalCount: null,
        ratingScore: null,
        votes: null,
      };
    }
  };

  const onBoardKeys = new Set();
  for (const item of [...(hotBoard?.items || []), ...((rankingsJson.boards || []).find((b) => b.id === 'rookie')?.items || [])]) {
    ensureTarget(item.native || item.zh, item.avatarUrl || null);
    const k = normalizeKey(item.canonicalKey || item.native || item.zh);
    if (k) onBoardKeys.add(k);
  }
  for (const name of LEGEND_NAMES) ensureTarget(name);

  const keys = Object.keys(profiles);
  const modeLabel = cli.full ? 'full' : cli.incremental ? `incremental(maxAgeDays=${cli.maxAgeDays})` : 'default(skip-retired)';
  console.error(`[fanza] Enriching ${keys.length} actresses (${modeLabel}, concurrency=${CONCURRENCY})...`);

  let done = 0;
  let enriched = 0;
  let skipped = 0;
  const skipReasons = { retired: 0, inactive: 0, fresh: 0 };
  let totalReqs = 0;

  async function resolveFanzaId(key, p) {
    if (p.fanzaActressId) return String(p.fanzaActressId);
    if (knownFanzaIdByKey.has(key)) return knownFanzaIdByKey.get(key);
    const dictHit = dictByKey.get(key) || dictByKey.get(normalizeKey(p.native)) || dictByKey.get(normalizeKey(p.zh));
    const queries = [...new Set([p.native, dictHit?.native, ...(dictHit?.aliases || [])].filter(Boolean))].slice(0, 2);
    const matchTargets = new Set(
      [p.native, p.zh, dictHit?.native, ...(dictHit?.aliases || [])]
        .filter(Boolean)
        .map(normalizeKey)
        .filter(Boolean)
    );
    for (const q of queries) {
      try {
        const d = await gql(FIND_ID_Q, { q });
        totalReqs++;
        const counts = new Map();
        for (const c of d?.legacySearchPPV?.result?.contents || []) {
          for (const a of c.actresses || []) {
            const ak = normalizeKey(a.name);
            const rawMatch = a.name === q || a.name.includes(q);
            if (rawMatch || matchTargets.has(ak)) {
              counts.set(a.id, (counts.get(a.id) || 0) + 1);
            }
          }
        }
        const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (best) return String(best);
      } catch {
        // try next alias
      }
    }
    return null;
  }

  async function processOne(key) {
    const p = profiles[key];
    // Attach chartStats & offline tags first
    const cs = chartStats.get(key);
    if (cs) {
      p.chartPoints = Math.round(cs.points * 10) / 10;
      p.chartMonths = cs.months;
      p.chartBestRank = cs.bestRank;
    }
    const tset = tagsByKey.get(key);
    if (tset && tset.size > 0) {
      p.tags = [...tset];
    }

    const { skip, reason } = shouldSkipProfile(key, p, {
      incremental: cli.incremental,
      full: cli.full,
      maxAgeDays: cli.maxAgeDays,
      isCharted: Boolean(cs) || onBoardKeys.has(key),
    });
    if (skip) {
      skipped++;
      if (reason && Object.hasOwn(skipReasons, reason)) skipReasons[reason]++;
      return;
    }

    const fid = await resolveFanzaId(key, p);
    if (!fid) return;
    p.fanzaActressId = fid;

    let offset = 0;
    let pages = 0;
    let allWorks = 0, allRev = 0, allBm = 0, allRatingSum = 0;
    let soloWorks = 0, soloRev = 0, soloBm = 0, soloRatingSum = 0;
    let hasRecentSolo = false;

    while (pages < MAX_PAGES) {
      const d = await gql(WORKS_Q, { id: fid, limit: PAGE_LIMIT, offset });
      totalReqs++;
      pages++;
      const res = d?.legacySearchPPV?.result;
      const items = res?.contents || [];
      for (const w of items) {
        const rc = w.review?.count || 0;
        const ra = w.review?.average || 0;
        const bm = w.bookmarkCount || 0;
        const isSolo = (w.actresses || []).length === 1;
        allWorks++;
        allRev += rc;
        allBm += bm;
        if (rc > 0 && ra > 0) allRatingSum += ra * rc;
        if (isSolo) {
          soloWorks++;
          soloRev += rc;
          soloBm += bm;
          if (rc > 0 && ra > 0) soloRatingSum += ra * rc;
          if (pages === 1) hasRecentSolo = true;
        }
      }
      if (!res?.pageInfo?.hasNext || items.length < PAGE_LIMIT) break;
      offset += PAGE_LIMIT;
    }

    if (allWorks > 0) {
      p.reviewCountTotal = allRev;
      p.bookmarkTotal = allBm;
      p.soloReviewTotal = soloRev;
      p.soloBookmarkTotal = soloBm;
      if (!p.soloCount || soloWorks > p.soloCount) p.soloCount = soloWorks;
      if (!p.totalCount || allWorks > p.totalCount) p.totalCount = allWorks;
      p.soloReviewPerWork = soloWorks > 0 ? Math.round((soloRev / soloWorks) * 10) / 10 : 0;
      const ratingNum = soloRev >= 10 ? soloRatingSum / soloRev : allRev > 0 ? allRatingSum / allRev : null;
      if (ratingNum && Number.isFinite(ratingNum)) {
        p.ratingScore = Math.round(ratingNum * 100) / 100;
      }
      // Active heuristic: charted in last 12 months OR on hot/rookie board OR has solo works in top recent page & not explicitly retired
      p.active = !RETIRED_KEYS.has(key) && (Boolean(cs) || hasRecentSolo);
      p.statsUpdatedAt = today;
      enriched++;
    }
  }

  let idx = 0;
  async function worker() {
    while (idx < keys.length) {
      const k = keys[idx++];
      try {
        await processOne(k);
      } catch (e) {
        // skip single failure without aborting batch
      }
      done++;
      if (done % 100 === 0 || done === keys.length) {
        console.error(`[fanza] progress ${done}/${keys.length} (enriched=${enriched}, skipped=${skipped}, reqs=${totalReqs}, ${Math.round((Date.now() - t0) / 1000)}s)`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  // 4. Build honest alltime board (TOP 150 by all-time composite score)
  function computeAllTimeScore(p) {
    const soloRev = p.soloReviewTotal || 0;
    const effRev = soloRev > 0 ? soloRev : Math.round((p.reviewCountTotal || 0) * 0.3);
    const soloBm = p.soloBookmarkTotal || 0;
    const effBm = soloBm > 0 ? soloBm : Math.round((p.bookmarkTotal || 0) * 0.3);
    const soloWorks = p.soloCount || 0;
    const densityRaw = p.soloReviewPerWork || 0;
    // Bayesian smoothing for density (shrink toward 12.0 when soloWorks < 8)
    const densitySmooth = (densityRaw * soloWorks + 12.0 * 8) / (soloWorks + 8);
    // Bayesian smoothing for rating (shrink toward 4.20 when soloRev < 30)
    const ratingRaw = p.ratingScore || 4.20;
    const ratingSmooth = (ratingRaw * effRev + 4.20 * 30) / (effRev + 30);

    const revPts = effRev > 0 ? 35 * Math.min(1, Math.log1p(effRev) / Math.log1p(15000)) : 0;
    const bmPts = effBm > 0 ? 20 * Math.min(1, Math.log1p(effBm) / Math.log1p(2500000)) : 0;
    const chartPts = p.chartPoints ? 20 * Math.min(1, p.chartPoints / 900) : 0;
    const densityPts = 15 * Math.min(1, Math.log1p(densitySmooth) / Math.log1p(120));
    const ratingPts = 10 * Math.max(0, Math.min(1, (ratingSmooth - 3.5) / 1.3));
    return revPts + bmPts + chartPts + densityPts + ratingPts;
  }

  function fmtK(n) {
    if (!n || n <= 0) return null;
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
  }

  const allTimeRanked = Object.entries(profiles)
    .filter(([, p]) => (p.soloReviewTotal || 0) >= 30 || (p.reviewCountTotal || 0) >= 100)
    .map(([key, p]) => ({ key, p, score: computeAllTimeScore(p) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 150)
    .map((row, i) => {
      const p = row.p;
      const badges = [];
      if (p.ratingScore) badges.push(`★${p.ratingScore.toFixed(2)}`);
      const revStr = fmtK(p.soloReviewTotal || p.reviewCountTotal);
      if (revStr) badges.push(`评 ${revStr}`);
      if (p.chartMonths) badges.push(`在榜${p.chartMonths}月`);
      if (p.cup) badges.push(`${p.cup}罩杯`);
      return {
        rank: i + 1,
        rankDelta: 0,
        isNew: false,
        zh: p.zh || p.native || row.key,
        native: p.native || p.zh || row.key,
        romaji: p.romaji || '',
        canonicalKey: row.key,
        matchedDict: Boolean(dictByKey.get(row.key)),
        avatarUrl: p.avatarUrl || '',
        workCount: p.totalCount || p.soloCount || 0,
        active: p.active !== false,
        ratingScore: p.ratingScore ?? null,
        badges: badges.slice(0, 4),
      };
    });

  profilesJson.updatedAt = today;
  profilesJson.count = Object.keys(profiles).length;
  profilesJson.profiles = profiles;

  const otherBoards = (rankingsJson.boards || []).filter((b) => b.id !== 'alltime');
  rankingsJson.updatedAt = today;
  rankingsJson.boards = [
    {
      id: 'alltime',
      label: '历代人气榜',
      source: 'FANZA 单体累计评论/书签/加权评分代理 + 近12月月榜积分（非官方累计销量）',
      updatedAt: today,
      items: allTimeRanked,
    },
    ...otherBoards,
  ];

  const profilesText = JSON.stringify(profilesJson);
  const rankingsText = JSON.stringify(rankingsJson);
  await writeFile(path.join(ROOT_DIR, 'actress_profiles.json'), profilesText, 'utf8');
  await writeFile(path.join(ROOT_DIR, 'rankings.json'), rankingsText, 'utf8');

  manifestJson.version = Math.max(Number(manifestJson.version || 0), 9);
  manifestJson.updatedAt = today;
  manifestJson.profiles.sha256 = sha256(profilesText);
  manifestJson.rankings.sha256 = sha256(rankingsText);
  await writeFile(path.join(ROOT_DIR, 'manifest.json'), JSON.stringify(manifestJson, null, 2) + '\n', 'utf8');

  console.error(`[DONE] saved: profiles=${profilesJson.count} (enriched=${enriched}, skipped=${skipped} ${JSON.stringify(skipReasons)}), alltime=${allTimeRanked.length}, elapsed=${Math.round((Date.now() - t0) / 1000)}s`);
  console.error('[TOP10 ALLTIME]', allTimeRanked.slice(0, 10).map((x) => `#${x.rank} ${x.zh}(${x.active ? '现役' : '引退'}) ${x.badges.join(' ')}`).join(' | '));
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
