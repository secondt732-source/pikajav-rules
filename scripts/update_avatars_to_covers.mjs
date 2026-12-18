#!/usr/bin/env node
/**
 * 将女优库头像热更新为「最高销量单体代表作高清封面（FANZA largeUrl pl.jpg）」，
 * 同时将原始公式照备份至 portraitUrl，随时可 1 秒一键切回。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_FILE), '..');

const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1' && process.env.PIKAJAV_PROXY_REEXEC !== '1') {
  const child = spawnSync(process.execPath, [SCRIPT_FILE, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', PIKAJAV_PROXY_REEXEC: '1' },
  });
  process.exit(child.status ?? 1);
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FANZA_GQL = 'https://api.video.dmm.co.jp/graphql';
const CONCURRENCY = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function normalizeKey(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

const TOP_COVER_Q = `
query($id: ID!) {
  legacySearchPPV(limit: 15, offset: 0, floor: AV, includeExplicit: true, sort: SALES_COUNT, filter: { actressIds: { ids: [{ id: $id }] } }) {
    result {
      contents {
        id
        packageImage { largeUrl mediumUrl }
        actresses { id }
      }
    }
  }
}`;

async function fetchTopCover(fanzaId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(FANZA_GQL, {
        method: 'POST',
        headers: {
          'user-agent': UA,
          'content-type': 'application/json',
          origin: 'https://video.dmm.co.jp',
          referer: 'https://video.dmm.co.jp/av/list/',
        },
        body: JSON.stringify({ query: TOP_COVER_Q, variables: { id: String(fanzaId) } }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const contents = j?.data?.legacySearchPPV?.result?.contents || [];
      const solo = contents.find((c) => (c.actresses || []).length === 1 && c.packageImage?.largeUrl?.startsWith('https://'));
      const any = contents.find((c) => c.packageImage?.largeUrl?.startsWith('https://'));
      return solo?.packageImage?.largeUrl || any?.packageImage?.largeUrl || null;
    } catch {
      if (attempt < 3) await sleep(300 * attempt);
    }
  }
  return null;
}

async function main() {
  const t0 = Date.now();
  const profilesJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'actress_profiles.json'), 'utf8'));
  const rankingsJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'rankings.json'), 'utf8'));
  const manifestJson = JSON.parse(await readFile(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));

  const profiles = profilesJson.profiles || {};
  const keys = Object.keys(profiles);
  let idx = 0;
  let updated = 0;
  let done = 0;

  async function worker() {
    while (idx < keys.length) {
      const k = keys[idx++];
      const p = profiles[k];
      // Preserve original official portrait once for 1-click rollback
      if (!p.portraitUrl && p.avatarUrl) p.portraitUrl = p.avatarUrl;
      if (p.fanzaActressId) {
        const cover = await fetchTopCover(p.fanzaActressId);
        if (cover) {
          p.coverAvatarUrl = cover;
          p.avatarUrl = cover;
          updated++;
        }
      }
      done++;
      if (done % 150 === 0 || done === keys.length) {
        console.error(`[covers] ${done}/${keys.length} (updated=${updated}, ${Math.round((Date.now() - t0) / 1000)}s)`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  // Sync updated avatarUrl into rankings.json across all boards
  let syncedRankings = 0;
  function syncItems(items) {
    for (const item of items || []) {
      const k = normalizeKey(item.canonicalKey || item.native || item.zh);
      const cover = profiles[k]?.coverAvatarUrl;
      if (cover) {
        item.avatarUrl = cover;
        syncedRankings++;
      }
    }
  }
  for (const b of rankingsJson.boards || []) {
    syncItems(b.items);
    for (const sb of b.subBoards || []) syncItems(sb.items);
  }

  const today = new Date().toISOString().slice(0, 10);
  profilesJson.updatedAt = today;
  rankingsJson.updatedAt = today;

  const profilesText = JSON.stringify(profilesJson);
  const rankingsText = JSON.stringify(rankingsJson);
  await writeFile(path.join(ROOT_DIR, 'actress_profiles.json'), profilesText, 'utf8');
  await writeFile(path.join(ROOT_DIR, 'rankings.json'), rankingsText, 'utf8');

  manifestJson.version = (manifestJson.version || 8) + 1;
  manifestJson.updatedAt = today;
  manifestJson.profiles.sha256 = sha256(profilesText);
  manifestJson.rankings.sha256 = sha256(rankingsText);
  await writeFile(path.join(ROOT_DIR, 'manifest.json'), JSON.stringify(manifestJson, null, 2) + '\n', 'utf8');

  console.error(`[DONE] manifest v${manifestJson.version}: updated=${updated}/${keys.length} profiles, syncedRankings=${syncedRankings}, elapsed=${Math.round((Date.now() - t0) / 1000)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
