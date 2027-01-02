#!/usr/bin/env node
/**
 * 月更女优榜抓取脚本（纯 Node.js 24 原生 fetch，零第三方依赖）
 *
 * 数据源：
 *  - hot:    FANZA 月间 AV 女优榜 TOP100（官方 GraphQL API，带 rankDelta/isNew 对比上次 rankings.json）
 *  - rookie: FANZA 半期女优榜（官方 GraphQL PPVActressHalfMonthlyRanking，取前 50）
 *  - tags:   AV League 特征标签榜（巨乳 / 巨尻 / パイズリ），抓取标签下全部女优，
 *            读取个人资料页的「出演数」和罩杯，按 workCount 降序取前 50
 *
 * 输出：
 *  - rankings.json（仅结构化元数据 + 公开 avatarUrl，不保存任何图片二进制）
 *  - scripts/unmatched_actors.json（未命中本地词典的女优汇总，供后续反哺词典）
 *
 * 运行：node scripts/fetch_rankings.mjs
 * 若设置了 HTTPS_PROXY / HTTP_PROXY，脚本会自动以 NODE_USE_ENV_PROXY=1 重新执行自身，
 * 让 Node 24 原生 fetch 走系统代理。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_CACHE_DIR = path.join(ROOT_DIR, '产物', 'cache');
const IS_MAIN = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === SCRIPT_FILE;

// Node 24 的原生 fetch 默认不读取代理环境变量，需要 NODE_USE_ENV_PROXY=1。
// 用内置 child_process 重新执行自身，避免引入任何第三方代理库。
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (IS_MAIN && proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1' && process.env.PIKAJAV_PROXY_REEXEC !== '1') {
  const child = spawnSync(process.execPath, [SCRIPT_FILE, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      PIKAJAV_PROXY_REEXEC: '1',
    },
  });
  process.exit(child.status ?? 1);
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FANZA_GRAPHQL_URL = 'https://api.video.dmm.co.jp/graphql';
const FANZA_ACTOR_PAGE_URL = 'https://video.dmm.co.jp/av/actress/';
const FANZA_RANKING_PAGE_URL = 'https://video.dmm.co.jp/av/ranking/';
const AVLEAGUE_BASE = 'https://www.av-league.com';
const AVLEAGUE_TAGLIST_URL = `${AVLEAGUE_BASE}/actress-taglist.html`;

const HOT_LIMIT = 100;
const ROOKIE_LIMIT = 50;
const TAG_LIMIT = 50;
const AVLEAGUE_CONCURRENCY = 10;

const TAG_DEFS = [
  { id: 'boobs', label: '巨乳', tagLabel: '巨乳', ctagId: '27' },
  { id: 'slender', label: '纤细', tagLabel: 'スレンダー', ctagId: '32' },
  { id: 'hips', label: '巨尻', tagLabel: '巨尻', ctagId: '28' },
  { id: 'legs', label: '美脚', tagLabel: '美脚', ctagId: '5' },
  { id: 'petite', label: '娇小', tagLabel: '小柄', ctagId: '34' },
  { id: 'bishojo', label: '美少女', tagLabel: '美少女', ctagId: '19' },
  { id: 'milf', label: '人妻熟女', tagLabel: '人妻系', ctagId: '103' },
  { id: 'gyaru', label: '辣妹', tagLabel: 'ギャル', ctagId: '21' },
  { id: 'shorthair', label: '短发', tagLabel: 'ショートカット', ctagId: '13' },
  { id: 'chijo', label: '痴女', tagLabel: '痴女', ctagId: '132' },
  { id: 'paizuri', label: '乳交', tagLabel: 'パイズリ', ctagId: '40' },
  { id: 'squirt', label: '敏感潮吹', tagLabel: '敏感体質', ctagId: '4' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  console.error('[fetch_rankings]', ...args);
}

function formatLocalDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function todayDate() {
  return formatLocalDate(new Date());
}

function decodeHtmlEntities(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(str) {
  return decodeHtmlEntities(String(str).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function fetchText(url, { method = 'GET', headers = {}, body, timeoutMs = 30000, retries = 5 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'user-agent': UA,
          'accept-language': 'ja,en;q=0.8',
          ...headers,
        },
        body,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.text();
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(350 * attempt + Math.floor(Math.random() * 250));
      }
    }
  }
  throw new Error(`请求失败（重试 ${retries} 次）: ${url}: ${lastError?.message ?? lastError}`);
}

async function fetchJson(url, options) {
  const text = await fetchText(url, options);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败: ${url}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// 词典加载与身份归一匹配
// ---------------------------------------------------------------------------

export function extractCupFromBadges(badges) {
  if (!Array.isArray(badges)) return '';
  for (const b of badges) {
    if (typeof b === 'string') {
      const m = b.trim().match(/^(.+?)\s*罩杯$/);
      if (m && m[1].trim()) return m[1].trim();
    } else if (b && typeof b === 'object' && b.type === 'cup' && b.value != null) {
      return String(b.value);
    }
  }
  return '';
}

export function normalizeKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '');
}

export function hasReusableStaticProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const hasAge = typeof profile.age === 'number' && Number.isFinite(profile.age);
  const hasHeight = typeof profile.heightCm === 'number' && Number.isFinite(profile.heightCm);
  const hasCup = typeof profile.cup === 'string' && profile.cup.trim().length > 0;
  const hasAvatar = typeof profile.avatarUrl === 'string' && profile.avatarUrl.startsWith('https://');
  return hasAge && hasHeight && hasCup && hasAvatar;
}

export function toReusableProfile(existing) {
  return {
    workCount: typeof existing.totalCount === 'number' && Number.isFinite(existing.totalCount) ? existing.totalCount : null,
    soloCount: typeof existing.soloCount === 'number' && Number.isFinite(existing.soloCount) ? existing.soloCount : null,
    cup: typeof existing.cup === 'string' ? existing.cup.trim() : '',
    imageUrl: typeof existing.avatarUrl === 'string' ? existing.avatarUrl.trim() : '',
    age: typeof existing.age === 'number' && Number.isFinite(existing.age) ? existing.age : null,
    birthday: existing.birthday ?? null,
    heightCm: typeof existing.heightCm === 'number' && Number.isFinite(existing.heightCm) ? existing.heightCm : null,
    measurements: existing.measurements ?? null,
    debutYear: typeof existing.debutYear === 'number' && Number.isFinite(existing.debutYear) ? existing.debutYear : null,
  };
}

async function loadExistingProfiles(file = path.join(ROOT_DIR, 'actress_profiles.json')) {
  const byKey = new Map();
  try {
    await access(file, fsConstants.R_OK);
    const data = JSON.parse(await readFile(file, 'utf8'));
    const profiles = data?.profiles || {};
    for (const [k, prof] of Object.entries(profiles)) {
      if (!prof || typeof prof !== 'object') continue;
      for (const candidate of [k, prof.native, prof.zh]) {
        const nk = normalizeKey(candidate);
        if (nk && !byKey.has(nk)) byKey.set(nk, prof);
      }
    }
  } catch {
    // 无本地档案或解析失败时按空处理，回退联网抓取
  }
  return byKey;
}

function getTodayCachePath(updatedAt, cacheDir = DEFAULT_CACHE_DIR) {
  return path.join(cacheDir, `avleague_roster_${updatedAt}.json`);
}

async function loadTodaySharedCache(updatedAt, cacheDir = DEFAULT_CACHE_DIR) {
  try {
    const raw = await readFile(getTodayCachePath(updatedAt, cacheDir), 'utf8');
    const data = JSON.parse(raw);
    if (data?.updatedAt === updatedAt && data?.rosterById && typeof data.rosterById === 'object') {
      return data;
    }
  } catch {
    // ignore missing or malformed cache
  }
  return null;
}

async function saveTodaySharedCache(updatedAt, rosterEntries, tagMembersObj, cacheDir = DEFAULT_CACHE_DIR) {
  const cachePath = getTodayCachePath(updatedAt, cacheDir);
  try {
    await mkdir(cacheDir, { recursive: true });
    const existing = (await loadTodaySharedCache(updatedAt, cacheDir)) || {};
    const mergedRoster = { ...(existing.rosterById || {}) };
    for (const [id, entry] of Object.entries(rosterEntries)) {
      const prev = mergedRoster[id] || {};
      mergedRoster[id] = {
        id,
        name: entry.name || prev.name || '',
        ogImage: entry.ogImage || prev.ogImage || null,
        detailLoaded: Boolean(entry.detailLoaded || prev.detailLoaded),
        profile: entry.profile || prev.profile || null,
      };
    }
    const payload = {
      version: 1,
      updatedAt,
      all30Scanned: Boolean(existing.all30Scanned),
      rosterById: mergedRoster,
      tagMembers: tagMembersObj || existing.tagMembers || null,
    };
    await writeJsonAtomic(cachePath, payload);
  } catch (err) {
    log(`警告：写入轻量缓存失败（不影响主流程）: ${err.message}`);
  }
}

async function loadDictionary() {
  const file = path.join(ROOT_DIR, 'actress_zh_map.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!data || !Array.isArray(data.entries)) {
    throw new Error('actress_zh_map.json 格式错误：缺少 entries');
  }
  const index = new Map();
  for (const entry of data.entries) {
    if (!entry || typeof entry !== 'object') continue;
    const native = typeof entry.native === 'string' ? entry.native.trim() : '';
    const zh = typeof entry.zh === 'string' ? entry.zh.trim() : '';
    const romaji = typeof entry.romaji === 'string' ? entry.romaji.trim() : '';
    if (!native && !zh) continue;
    const keys = [entry.native, entry.zh, entry.romaji, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
    for (const raw of keys) {
      if (typeof raw !== 'string') continue;
      const key = normalizeKey(raw);
      if (!key) continue;
      if (!index.has(key)) {
        index.set(key, {
          zh: zh || native,
          native: native || zh,
          romaji,
        });
      }
    }
  }
  return { entries: data.entries, index };
}

function resolveActor(rawName, dictionary) {
  const name = String(rawName ?? '').trim();
  const key = normalizeKey(name);
  const hit = key ? dictionary.index.get(key) : undefined;
  if (hit) {
    return {
      zh: hit.zh,
      native: hit.native,
      romaji: hit.romaji,
      canonicalKey: normalizeKey(hit.native || hit.zh),
      matchedDict: true,
    };
  }
  return {
    zh: name,
    native: name,
    romaji: '',
    canonicalKey: key,
    matchedDict: false,
  };
}

// ---------------------------------------------------------------------------
// 上次榜单（用于计算 rankDelta / isNew）
// ---------------------------------------------------------------------------

async function loadPreviousRankings() {
  const file = path.join(ROOT_DIR, 'rankings.json');
  try {
    await access(file, fsConstants.R_OK);
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!data || !Array.isArray(data.boards)) return null;
    const maps = { boards: new Map() };
    for (const board of data.boards) {
      if (!board || !board.id) continue;
      const boardMap = { items: new Map(), subBoards: new Map() };
      if (Array.isArray(board.items)) {
        for (const item of board.items) {
          if (item && item.canonicalKey) boardMap.items.set(String(item.canonicalKey), Number(item.rank));
        }
      }
      if (Array.isArray(board.subBoards)) {
        for (const sub of board.subBoards) {
          if (!sub || !sub.id) continue;
          const subMap = new Map();
          if (Array.isArray(sub.items)) {
            for (const item of sub.items) {
              if (item && item.canonicalKey) subMap.set(String(item.canonicalKey), Number(item.rank));
            }
          }
          boardMap.subBoards.set(String(sub.id), subMap);
        }
      }
      maps.boards.set(String(board.id), boardMap);
    }
    return maps;
  } catch (err) {
    log(`警告：读取旧 rankings.json 失败，将按无历史数据处理: ${err.message}`);
    return null;
  }
}

// prevMap 为 null 或 hasHistory=false 时按无历史数据处理；有历史但未命中则标记 isNew。
function applyDelta(item, prevMap, hasHistory) {
  if (!hasHistory || !prevMap) {
    return { ...item, rankDelta: 0, isNew: false };
  }
  const prev = prevMap.get(item.canonicalKey);
  if (typeof prev === 'number' && Number.isFinite(prev)) {
    return { ...item, rankDelta: prev - item.rank, isNew: false };
  }
  return { ...item, rankDelta: 0, isNew: true };
}

function collectUnmatched(unmatchedMap, actor, source) {
  if (actor.matchedDict) return;
  const key = actor.canonicalKey;
  if (!key) return;
  let entry = unmatchedMap.get(key);
  if (!entry) {
    entry = {
      native: actor.native,
      canonicalKey: actor.canonicalKey,
      workCount: source.workCount ?? 0,
      sources: [],
    };
    unmatchedMap.set(key, entry);
  }
  if (typeof source.workCount === 'number' && source.workCount > entry.workCount) {
    entry.workCount = source.workCount;
  }
  entry.sources.push(source);
}

// ---------------------------------------------------------------------------
// FANZA GraphQL
// ---------------------------------------------------------------------------

const ACTRESS_RANKING_QUERY = `
query ActressRankingPage($limit: Int!, $offset: Int, $filter: PPVActressRankingFilterInput!, $shouldGetBookmark: Boolean!) {
  ppvActressRanking(limit: $limit, offset: $offset, filter: $filter) {
    items {
      id
      rank
      actress {
        id
        name
        imageUrl
        contentsCountOnSale
        isFavorite @include(if: $shouldGetBookmark)
      }
    }
    ... on PPVActressMonthlyRanking {
      updatedAt
    }
    ... on PPVActressHalfMonthlyRanking {
      updatedAt
    }
  }
}
`.trim();

async function fetchFanzaActressRanking({ limit, filter }) {
  const payload = {
    operationName: 'ActressRankingPage',
    query: ACTRESS_RANKING_QUERY,
    variables: {
      limit,
      offset: 0,
      filter,
      shouldGetBookmark: false,
    },
  };
  const data = await fetchJson(FANZA_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://video.dmm.co.jp',
      referer: FANZA_RANKING_PAGE_URL,
    },
    body: JSON.stringify(payload),
    timeoutMs: 40000,
    retries: 6,
  });
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    throw new Error(`FANZA GraphQL 错误: ${data.errors.map((e) => e.message).join('; ')}`);
  }
  const ranking = data?.data?.ppvActressRanking;
  if (!ranking || !Array.isArray(ranking.items)) {
    throw new Error('FANZA GraphQL 返回缺少 ppvActressRanking.items');
  }
  return {
    items: ranking.items,
    updatedAt: ranking.updatedAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// AV League 特征标签榜
// ---------------------------------------------------------------------------

function parseTagPageActresses(html, pageIndex) {
  const out = [];
  const chunks = html.split('<div class="l-box">').slice(1);
  for (const chunk of chunks) {
    const nameBlock = chunk.match(/<div class="l-name">\s*<a href="\/actress\/(\d+)\.html">([\s\S]*?)<\/a>/);
    if (!nameBlock) continue;
    const id = nameBlock[1];
    const name = decodeHtmlEntities(stripTags(nameBlock[2]));
    if (!id || !name) continue;
    const imgMatch = chunk.match(/<div class="l-pic"><img[^>]+src="([^"]+)"/);
    const cupMatch = chunk.match(/<span class="l-metric-badge"><strong>([^<]+)<\/strong><small>カップ<\/small><\/span>/);
    const voteMatch = chunk.match(/<div class="l-vote"><i[^>]*><\/i>\s*([\d,]+)\s*<\/div>/);
    out.push({
      id,
      name,
      imageUrl: imgMatch ? new URL(imgMatch[1], AVLEAGUE_BASE).href : '',
      cup: cupMatch ? decodeHtmlEntities(cupMatch[1]).trim() : '',
      votes: voteMatch ? Number(voteMatch[1].replace(/,/g, '')) : 0,
      popularityOrder: pageIndex * 60 + out.length,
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
  const runWorker = async () => {
    while (true) {
      const i = cursor;
      cursor += 1;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
      done += 1;
      if (done % 200 === 0 || done === items.length) {
        log(`AV League 女优资料进度: ${done}/${items.length}`);
      }
    }
  };
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function fetchAvLeagueTags({
  dictionary,
  existingProfiles = new Map(),
  updatedAt = todayDate(),
  cacheDir = DEFAULT_CACHE_DIR,
  forceRefresh = false,
  fetchTextFn = fetchText,
} = {}) {
  log('读取 AV League 标签目录...');
  const tagIds = Object.fromEntries(TAG_DEFS.map((def) => [def.id, def.ctagId]));
  log('标签 ID 映射:', JSON.stringify(tagIds));

  const sharedCache = !forceRefresh ? await loadTodaySharedCache(updatedAt, cacheDir) : null;
  const cachedTagMembers = sharedCache?.tagMembers;
  const tagMembers = new Map(); // tagId -> { id, name, ... }[]

  if (cachedTagMembers && TAG_DEFS.every((def) => Array.isArray(cachedTagMembers[def.id]))) {
    for (const def of TAG_DEFS) {
      tagMembers.set(def.id, cachedTagMembers[def.id]);
    }
    log(`命中当天标签目录缓存 (${updatedAt})，跳过 ${TAG_DEFS.length} 个标签页抓取`);
  } else {
    const tagPages = await mapPool(TAG_DEFS, AVLEAGUE_CONCURRENCY, async (def) => {
      const ctagId = tagIds[def.id];
      const firstUrl = `${AVLEAGUE_BASE}/actress-list/ctag/${ctagId}_all_default_1.html`;
      const firstHtml = await fetchTextFn(firstUrl, { timeoutMs: 25000, retries: 8 });
      const byId = new Map();
      for (const row of parseTagPageActresses(firstHtml, 0)) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return { def, ctagId, members: [...byId.values()] };
    });
    for (const { def, ctagId, members } of tagPages) {
      tagMembers.set(def.id, members);
      log(`标签 ${def.label} (ctag ${ctagId}) 抓到人气前 ${members.length} 位女优`);
    }
  }

  // 汇总全部标签下出现过的女优；优先复用本地已有完整档案与当天缓存，仅缺档/新上榜抓取详情页
  const uniqueMembers = new Map();
  for (const def of TAG_DEFS) {
    for (const member of tagMembers.get(def.id)) {
      if (!uniqueMembers.has(member.id)) uniqueMembers.set(member.id, member);
    }
  }

  const profiles = new Map();
  const idsToFetch = [];
  let reusedFromProfiles = 0;
  let reusedFromCache = 0;
  const cachedRoster = sharedCache?.rosterById || {};

  for (const [id, member] of uniqueMembers.entries()) {
    if (!forceRefresh) {
      const actor = dictionary ? resolveActor(member.name, dictionary) : { canonicalKey: normalizeKey(member.name) };
      const existing =
        existingProfiles.get(actor.canonicalKey) ||
        existingProfiles.get(normalizeKey(member.name));
      if (hasReusableStaticProfile(existing)) {
        profiles.set(id, toReusableProfile(existing));
        reusedFromProfiles += 1;
        continue;
      }
      const cachedRow = cachedRoster[id];
      if (cachedRow?.detailLoaded && cachedRow?.profile) {
        profiles.set(id, cachedRow.profile);
        reusedFromCache += 1;
        continue;
      }
    }
    idsToFetch.push(id);
  }

  log(
    `AV League 资料页复用: 本地档案 ${reusedFromProfiles}，当天缓存 ${reusedFromCache}，待抓取 ${idsToFetch.length}/${uniqueMembers.size}`,
  );

  let failedProfiles = 0;
  if (idsToFetch.length > 0) {
    const profileResults = await mapPool(idsToFetch, AVLEAGUE_CONCURRENCY, async (id) => {
      try {
        const html = await fetchTextFn(`${AVLEAGUE_BASE}/actress/${id}.html`, { timeoutMs: 25000, retries: 5 });
        return parseActressProfile(html);
      } catch (err) {
        failedProfiles += 1;
        log(`资料页抓取失败 actress/${id}.html: ${err.message}`);
        return null;
      }
    });
    idsToFetch.forEach((id, idx) => {
      if (profileResults[idx]) profiles.set(id, profileResults[idx]);
    });
  }
  log(`AV League 资料页完成: 合计可用 ${profiles.size}，本次新抓失败 ${failedProfiles}`);

  // 落盘轻量本地缓存（位于 产物/cache/，不入 Git）供同日后续脚本复用
  const rosterEntries = {};
  for (const [id, member] of uniqueMembers.entries()) {
    const prof = profiles.get(id) || null;
    rosterEntries[id] = {
      id,
      name: member.name,
      ogImage: prof?.imageUrl || member.imageUrl || null,
      detailLoaded: Boolean(prof),
      profile: prof,
    };
  }
  await saveTodaySharedCache(updatedAt, rosterEntries, Object.fromEntries(tagMembers.entries()), cacheDir);

  return TAG_DEFS.map((def) => {
    const members = tagMembers.get(def.id).map((member) => {
      const profile = profiles.get(member.id);
      const workCount = profile && typeof profile.workCount === 'number' ? profile.workCount : null;
      const cup = (profile && profile.cup) || member.cup || '';
      const avatarUrl = (profile && profile.imageUrl) || member.imageUrl || '';
      return {
        ...member,
        workCount: workCount ?? 0,
        soloCount: profile?.soloCount ?? null,
        cup,
        avatarUrl,
        age: profile?.age ?? null,
        birthday: profile?.birthday ?? null,
        heightCm: profile?.heightCm ?? null,
        measurements: profile?.measurements ?? null,
        debutYear: profile?.debutYear ?? null,
      };
    });
    return {
      def,
      ctagId: tagIds[def.id],
      members,
    };
  });
}

// ---------------------------------------------------------------------------
// 榜单组装
// ---------------------------------------------------------------------------

function validateRankingsObject(rankings) {
  const fail = (msg) => {
    throw new Error(`rankings.json 校验失败：${msg}`);
  };
  if (!rankings || rankings.version !== 1) fail('version 必须为 1');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rankings.updatedAt || '')) fail('updatedAt 必须为 YYYY-MM-DD');
  if (!/^\d{4}-\d{2}$/.test(rankings.period || '')) fail('period 必须为 YYYY-MM');
  if (!Array.isArray(rankings.boards) || rankings.boards.length < 3) fail('boards 缺失');
  const byId = new Map(rankings.boards.map((b) => [b?.id, b]));

  const validateItems = (items, label, minCount) => {
    if (!Array.isArray(items) || items.length === 0) fail(`${label} 为空`);
    if (items.length < minCount) fail(`${label} 条数不足: ${items.length} < ${minCount}`);
    for (const item of items) {
      if (!item || typeof item !== 'object') fail(`${label} 存在非法 item`);
      if (!Number.isInteger(item.rank) || item.rank < 1) fail(`${label} rank 非法`);
      if (!Number.isInteger(item.rankDelta)) fail(`${label} rankDelta 非法`);
      if (typeof item.isNew !== 'boolean') fail(`${label} isNew 非法`);
      if (typeof item.zh !== 'string' || !item.zh) fail(`${label} zh 为空`);
      if (typeof item.native !== 'string' || !item.native) fail(`${label} native 为空`);
      if (typeof item.romaji !== 'string') fail(`${label} romaji 非法`);
      if (typeof item.canonicalKey !== 'string' || !item.canonicalKey) fail(`${label} canonicalKey 为空`);
      if (typeof item.matchedDict !== 'boolean') fail(`${label} matchedDict 非法`);
      if (typeof item.avatarUrl !== 'string') fail(`${label} avatarUrl 非法`);
      if (typeof item.workCount !== 'number' || !Number.isFinite(item.workCount)) fail(`${label} workCount 非法`);
      if (!Array.isArray(item.badges)) fail(`${label} badges 非法`);
    }
  };

  const hot = byId.get('hot');
  const rookie = byId.get('rookie');
  const tags = byId.get('tags');
  if (!hot) fail('缺少 hot 榜');
  if (!rookie) fail('缺少 rookie 榜');
  if (!tags) fail('缺少 tags 榜');
  validateItems(hot.items, 'hot', 50);
  validateItems(rookie.items, 'rookie', 20);
  if (!Array.isArray(tags.subBoards) || tags.subBoards.length < 3) fail('tags.subBoards 缺失');
  const subIds = new Set(tags.subBoards.map((s) => s?.id));
  for (const requiredId of ['boobs', 'hips', 'paizuri']) {
    if (!subIds.has(requiredId)) fail(`tags 缺少子榜 ${requiredId}`);
  }
  for (const sub of tags.subBoards) {
    validateItems(sub.items, `tags/${sub.id}`, 50);
  }
}

async function writeJsonAtomic(file, data) {
  const json = `${JSON.stringify(data, null, 2)}\n`;
  const buf = Buffer.from(json, 'utf8');
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, buf);
  try {
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return {
    sizeBytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

async function main() {
  const updatedAt = todayDate();
  const period = updatedAt.slice(0, 7);
  const forceRefresh = process.argv.includes('--refresh-profiles');

  log('加载本地词典 actress_zh_map.json...');
  const dictionary = await loadDictionary();
  log(`词典条目 ${dictionary.entries.length}，归一索引 ${dictionary.index.size}`);

  const existingProfiles = await loadExistingProfiles();
  log(`已加载本地档案复用索引 ${existingProfiles.size} 键`);

  const previous = await loadPreviousRankings();
  const hasHistory = Boolean(previous);
  const unmatchedMap = new Map();

  // 1) & 2) 并发抓取 FANZA 月间女优榜 TOP100 与半期女优榜 TOP50
  log('并发抓取 FANZA 月间女优榜 TOP100 与半期女优榜 TOP50...');
  const [hotRaw, rookieRaw] = await Promise.all([
    fetchFanzaActressRanking({
      limit: HOT_LIMIT,
      filter: { monthly: { floor: 'AV' } },
    }),
    fetchFanzaActressRanking({
      limit: 100,
      filter: { halfMonthly: {} },
    }),
  ]);
  const prevHot = previous?.boards.get('hot')?.items ?? null;
  const hotItems = hotRaw.items
    .filter((entry) => entry?.actress?.name)
    .slice(0, HOT_LIMIT)
    .map((entry, idx) => {
      const actor = resolveActor(entry.actress.name, dictionary);
      const rank = Number.isInteger(entry.rank) ? entry.rank : idx + 1;
      const workCount = Number(entry.actress.contentsCountOnSale ?? 0) || 0;
      const base = {
        rank,
        rankDelta: 0,
        isNew: false,
        ...actor,
        avatarUrl: typeof entry.actress.imageUrl === 'string' ? entry.actress.imageUrl : '',
        workCount,
        badges: [],
      };
      const item = applyDelta(base, prevHot, hasHistory);
      collectUnmatched(unmatchedMap, actor, {
        board: 'hot',
        subBoard: null,
        rank,
        workCount,
      });
      return item;
    });
  log(`hot 抓取 ${hotItems.length} 条，来源 updatedAt=${hotRaw.updatedAt ?? 'unknown'}`);

  const prevRookie = previous?.boards.get('rookie')?.items ?? null;
  const rookieItems = rookieRaw.items
    .filter((entry) => entry?.actress?.name)
    .slice(0, ROOKIE_LIMIT)
    .map((entry, idx) => {
      const actor = resolveActor(entry.actress.name, dictionary);
      const rank = Number.isInteger(entry.rank) ? entry.rank : idx + 1;
      const workCount = Number(entry.actress.contentsCountOnSale ?? 0) || 0;
      const base = {
        rank,
        rankDelta: 0,
        isNew: false,
        ...actor,
        avatarUrl: typeof entry.actress.imageUrl === 'string' ? entry.actress.imageUrl : '',
        workCount,
        badges: [],
      };
      const item = applyDelta(base, prevRookie, hasHistory);
      collectUnmatched(unmatchedMap, actor, {
        board: 'rookie',
        subBoard: null,
        rank,
        workCount,
      });
      return item;
    });
  log(`rookie 抓取 ${rookieItems.length} 条，来源 updatedAt=${rookieRaw.updatedAt ?? 'unknown'}`);

  // 3) AV League 特征标签榜
  const avTags = await fetchAvLeagueTags({
    dictionary,
    existingProfiles,
    updatedAt,
    forceRefresh,
  });
  const tagsBoard = {
    id: 'tags',
    label: '特征标签榜',
    source: AVLEAGUE_TAGLIST_URL,
    updatedAt,
    subBoards: [],
  };
  const profilesMap = {};
  for (const { def, ctagId, members } of avTags) {
    const prevSub =
      previous?.boards.get('tags')?.subBoards?.get(def.id) ?? null;
    const sorted = members
      .slice()
      .sort((a, b) => {
        if (a.popularityOrder !== b.popularityOrder) return a.popularityOrder - b.popularityOrder;
        return (b.votes || 0) - (a.votes || 0);
      })
      .slice(0, TAG_LIMIT);

    const items = sorted.map((member, idx) => {
      const rank = idx + 1;
      const actor = resolveActor(member.name, dictionary);
      const badges = [];
      if (member.cup) badges.push(`${member.cup}罩杯`);
      if (member.age && member.age >= 18 && member.age <= 75) badges.push(`${member.age}岁`);
      if (member.heightCm && member.heightCm >= 130 && member.heightCm <= 200) badges.push(`${member.heightCm}cm`);
      if (member.workCount > 0) badges.push(`${member.workCount}部`);
      if (!profilesMap[actor.canonicalKey]) {
        profilesMap[actor.canonicalKey] = {
          zh: actor.zh,
          native: actor.native,
          romaji: actor.romaji || null,
          avatarUrl: member.avatarUrl || '',
          age: member.age ?? null,
          birthday: member.birthday ?? null,
          heightCm: member.heightCm ?? null,
          measurements: member.measurements ?? null,
          cup: member.cup || null,
          debutYear: member.debutYear ?? null,
          soloCount: member.soloCount ?? null,
          totalCount: member.workCount > 0 ? member.workCount : null,
          ratingScore: null,
          votes: member.votes > 0 ? member.votes : null,
        };
      }
      const base = {
        rank,
        rankDelta: 0,
        isNew: false,
        ...actor,
        avatarUrl: member.avatarUrl || '',
        workCount: member.workCount || 0,
        badges,
      };
      const item = applyDelta(base, prevSub, hasHistory);
      collectUnmatched(unmatchedMap, actor, {
        board: 'tags',
        subBoard: def.id,
        rank,
        workCount: member.workCount || 0,
      });
      return item;
    });

    tagsBoard.subBoards.push({
      id: def.id,
      label: def.label,
      sourceTagId: Number(ctagId),
      source: `${AVLEAGUE_BASE}/actress-list/ctag/${ctagId}_all_default_1.html`,
      items,
    });
    log(`tags/${def.id} (${def.label}) 取前 ${items.length} 条`);
  }

  const rankings = {
    version: 1,
    updatedAt,
    period,
    boards: [
      {
        id: 'hot',
        label: '热销榜',
        source: FANZA_RANKING_PAGE_URL + '?rankingType=actress',
        updatedAt: hotRaw.updatedAt ? String(hotRaw.updatedAt).slice(0, 10) : updatedAt,
        items: hotItems,
      },
      {
        id: 'rookie',
        label: '新人榜',
        source: FANZA_ACTOR_PAGE_URL + ' 新人/半期榜（FANZA GraphQL PPVActressHalfMonthlyRanking）',
        updatedAt: rookieRaw.updatedAt ? String(rookieRaw.updatedAt).slice(0, 10) : updatedAt,
        items: rookieItems,
      },
      tagsBoard,
    ],
  };

  // 原子保护：先做完整校验，任一主榜为空/不足则抛错退出，不覆盖旧文件
  validateRankingsObject(rankings);

  const rankingsFile = path.join(ROOT_DIR, 'rankings.json');
  const { sizeBytes: size, sha256 } = await writeJsonAtomic(rankingsFile, rankings);

  const profilesFile = path.join(ROOT_DIR, 'actress_profiles.json');
  const profilesPayload = {
    version: 1,
    updatedAt,
    count: Object.keys(profilesMap).length,
    profiles: profilesMap,
  };
  const { sizeBytes: profilesSize, sha256: profilesSha256 } = await writeJsonAtomic(profilesFile, profilesPayload);

  const manifestFile = path.join(ROOT_DIR, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.version = Math.max(Number(manifest.version || 5), 6);
  manifest.updatedAt = updatedAt;
  manifest.rankings = {
    url: 'https://raw.githubusercontent.com/secondt732-source/pikajav-rules/main/rankings.json',
    sha256,
  };
  manifest.profiles = {
    url: 'https://raw.githubusercontent.com/secondt732-source/pikajav-rules/main/actress_profiles.json',
    sha256: profilesSha256,
  };
  await writeJsonAtomic(manifestFile, manifest);
  log(`已写入 ${profilesFile} (${profilesSize} bytes, ${Object.keys(profilesMap).length} 人) 并更新 manifest.json v${manifest.version}`);

  // 未命中词典汇总
  const unmatchedEntries = [...unmatchedMap.values()]
    .map((entry) => ({
      ...entry,
      sources: entry.sources.sort((a, b) => {
        if (a.board !== b.board) return a.board.localeCompare(b.board);
        return String(a.subBoard ?? '').localeCompare(String(b.subBoard ?? ''));
      }),
    }))
    .sort((a, b) => b.workCount - a.workCount || a.canonicalKey.localeCompare(b.canonicalKey));
  const unmatchedFile = path.join(SCRIPT_DIR, 'unmatched_actors.json');
  await writeJsonAtomic(unmatchedFile, {
    version: 1,
    updatedAt,
    count: unmatchedEntries.length,
    entries: unmatchedEntries,
  });

  // 控制台输出简明汇总
  const countMatched = (items) => items.filter((i) => i.matchedDict).length;
  const totalItems = rankings.boards.reduce((acc, board) => {
    if (board.id === 'tags') {
      return acc + board.subBoards.reduce((s, sub) => s + sub.items.length, 0);
    }
    return acc + board.items.length;
  }, 0);
  const totalMatched = rankings.boards.reduce((acc, board) => {
    if (board.id === 'tags') {
      return acc + board.subBoards.reduce((s, sub) => s + countMatched(sub.items), 0);
    }
    return acc + countMatched(board.items);
  }, 0);

  const summary = {
    updatedAt,
    period,
    sizeBytes: size,
    sha256,
    unmatchedCount: unmatchedEntries.length,
    boards: {
      hot: {
        count: hotItems.length,
        matched: countMatched(hotItems),
        top5: hotItems.slice(0, 5).map((i) => ({ rank: i.rank, zh: i.zh, native: i.native })),
      },
      rookie: {
        count: rookieItems.length,
        matched: countMatched(rookieItems),
        top5: rookieItems.slice(0, 5).map((i) => ({ rank: i.rank, zh: i.zh, native: i.native })),
      },
      tags: Object.fromEntries(
        tagsBoard.subBoards.map((sub) => [
          sub.id,
          {
            label: sub.label,
            count: sub.items.length,
            matched: countMatched(sub.items),
            top5: sub.items.slice(0, 5).map((i) => ({
              rank: i.rank,
              zh: i.zh,
              native: i.native,
              workCount: i.workCount,
              cup: extractCupFromBadges(i.badges),
            })),
          },
        ]),
      ),
      overallMatchRate: totalItems > 0 ? Number((totalMatched / totalItems).toFixed(4)) : 0,
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  log(`已写入 ${rankingsFile}`);
  log(`已写入 ${unmatchedFile}`);
}

if (IS_MAIN) {
  main().catch((err) => {
    console.error('[fetch_rankings] 失败:', err?.stack || err);
    process.exit(1);
  });
}
