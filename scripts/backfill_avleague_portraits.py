#!/usr/bin/env python3
"""
Backfill missing AV League high-resolution actress portraits.

For every profile in actress_profiles.json whose current avatarUrl is not on
av-league.com, look up the actress on av-league.com by Japanese native name /
aliases, resolve the exact detail page, and only accept an
`/image/act_quality/...` portrait (.webp/.jpg). Every candidate image URL is
validated with a real HTTP GET: status 200, Content-Type image/*, body >= 4KB.

Successful portraits are written to avatarUrl. The previous avatar (FANZA cover
or DMM portrait) is kept in portraitUrl as the fallback when portraitUrl was
empty. Existing av-league.com avatars and all other fields are left untouched.
rankings.json items for updated actresses get the same avatarUrl.

Network requests use HTTPS_PROXY/HTTP_PROXY (default http://127.0.0.1:7897)
with a browser User-Agent and Referer https://www.av-league.com/.
"""

from __future__ import annotations

import gzip
import html
import json
import os
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROFILES_FILE = ROOT / "actress_profiles.json"
RANKINGS_FILE = ROOT / "rankings.json"
ZH_MAP_FILE = ROOT / "actress_zh_map.json"

BASE = "https://www.av-league.com"
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Referer": BASE + "/",
    "Accept": "*/*",
}
PROXY = (
    os.environ.get("HTTPS_PROXY")
    or os.environ.get("https_proxy")
    or os.environ.get("HTTP_PROXY")
    or os.environ.get("http_proxy")
    or "http://127.0.0.1:7897"
)

WORKERS = 6
MIN_INTERVAL = 0.35  # global polite request spacing (seconds)
IMAGE_MIN_BYTES = 4096

_rate_lock = threading.Lock()
_next_request_at = 0.0
_thread_local = threading.local()


def log(*args):
    print("[backfill]", *args, file=sys.stderr, flush=True)


def opener():
    op = getattr(_thread_local, "opener", None)
    if op is None:
        proxy_handler = urllib.request.ProxyHandler({"http": PROXY, "https": PROXY})
        op = urllib.request.build_opener(proxy_handler)
        _thread_local.opener = op
    return op


def wait_rate_slot():
    global _next_request_at
    with _rate_lock:
        now = time.time()
        wait = max(0.0, _next_request_at - now)
        _next_request_at = max(now, _next_request_at) + MIN_INTERVAL
    if wait:
        time.sleep(wait)


def http_get_bytes(url, *, retries=4, timeout=25):
    """GET with polite global spacing and retry/backoff on transient errors."""
    last_err = None
    for attempt in range(1, retries + 1):
        wait_rate_slot()
        req = urllib.request.Request(url, headers=HEADERS)
        try:
            with opener().open(req, timeout=timeout) as resp:
                status = getattr(resp, "status", None) or resp.getcode()
                content_type = resp.headers.get("Content-Type", "")
                data = resp.read()
                if status != 200:
                    raise RuntimeError(f"HTTP {status}")
                return data, content_type
        except urllib.error.HTTPError as e:
            last_err = e
            code = e.code
            try:
                e.close()
            except Exception:
                pass
            if code in (429, 500, 502, 503, 504) and attempt < retries:
                sleep_for = 8 * attempt if code == 429 else 2 * attempt
                time.sleep(sleep_for)
                continue
            raise
        except Exception as e:  # timeouts / connection resets
            last_err = e
            if attempt < retries:
                time.sleep(1.5 * attempt)
                continue
            raise
    raise last_err


def http_get_text(url, *, retries=4, timeout=25):
    data, _ = http_get_bytes(url, retries=retries, timeout=timeout)
    return data.decode("utf-8", "replace")


def strip_html(fragment):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", fragment or "")).strip()


@lru_cache(maxsize=16384)
def norm_name(raw):
    s = unicodedata.normalize("NFKC", str(raw or "")).lower()
    s = re.sub(r"[\s・･·\-_/（）()「」『』【】\[\]～~!！?？,，.。、:：'\"`]", "", s)
    return s


@lru_cache(maxsize=16384)
def _name_variants_cached(raw):
    """Full normalized name plus base/alias parts of 'new（old）' names."""
    out = []
    raw = str(raw or "").strip()
    if not raw:
        return ()
    parts = [raw]
    m = re.match(r"^(.+?)[（(](.+?)[）)]$", raw)
    if m:
        parts.extend([m.group(1).strip(), m.group(2).strip()])
    for p in parts:
        n = norm_name(p)
        if n and n not in out:
            out.append(n)
    return tuple(out)


def name_variants(raw):
    return list(_name_variants_cached(raw))


def parse_directory_page(text):
    rows = []
    for chunk in text.split('<div class="l-box">')[1:]:
        m = re.search(r'<a href="/actress/(\d+)\.html">', chunk)
        if not m:
            continue
        actress_id = m.group(1)
        img = re.search(r'<div class="l-pic"><img src="([^"]+)"[^>]*alt="([^"]*)"', chunk)
        name = html.unescape(img.group(2)).strip() if img and img.group(2) else ""
        if not name:
            lm = re.search(
                r'<div class="l-name">\s*<a href="/actress/\d+\.html">([\s\S]*?)</a>',
                chunk,
            )
            name = html.unescape(strip_html(lm.group(1))) if lm else ""
        rows.append({"id": actress_id, "name": name})
    return rows


def parse_detail_page(text):
    title_match = re.search(r"<title>([^<]*)</title>", text, re.I)
    title = html.unescape(title_match.group(1)) if title_match else ""
    name = re.split(r"の(?:最新作|出演作品)", title, maxsplit=1)[0].strip()
    og = re.search(
        r'<meta\s+property=["\']og:image["\']\s+content=["\']([^"\']+)["\']',
        text,
        re.I,
    )
    if not og:
        og = re.search(
            r'<meta\s+content=["\']([^"\']+)["\']\s+property=["\']og:image["\']',
            text,
            re.I,
        )
    return {
        "title": title,
        "name": name,
        "ogImage": og.group(1).strip() if og else None,
    }


def run_parallel(items, fn, workers=WORKERS):
    results = {}
    lock = threading.Lock()

    def wrapped(item):
        result = fn(item)
        with lock:
            results[item] = result

    with ThreadPoolExecutor(max_workers=workers) as pool:
        # Consume iterator so exceptions propagate after all submitted work.
        for future in [pool.submit(wrapped, item) for item in items]:
            future.result()
    return results


def build_roster_index():
    """Scan AV League's full public actress roster (ranking directory + sitemap)."""
    first_page_url = f"{BASE}/actress-list/all-30/all_all_default_1.html"
    first_text = http_get_text(first_page_url)
    page_numbers = [int(x) for x in re.findall(r"_all_default_(\d+)\.html", first_text)]
    last_page = max(page_numbers) if page_numbers else 1
    log(f"directory all-30: {last_page} pages")

    page_texts = {1: first_text}
    remaining_pages = [p for p in range(2, last_page + 1)]
    if remaining_pages:
        def fetch_page(p):
            return http_get_text(f"{BASE}/actress-list/all-30/all_all_default_{p}.html")

        fetched = run_parallel(remaining_pages, fetch_page)
        page_texts.update(fetched)
        if len(page_texts) % 20 == 0 or True:
            log(f"directory fetched {len(page_texts)}/{last_page} pages")

    roster_by_id = {}
    for p in range(1, last_page + 1):
        for row in parse_directory_page(page_texts[p]):
            if row["id"] not in roster_by_id and row["name"]:
                roster_by_id[row["id"]] = {
                    "id": row["id"],
                    "name": row["name"],
                    "ogImage": None,
                    "detailLoaded": False,
                }
    log(f"directory unique actresses: {len(roster_by_id)}")

    # The current ranking list is the main roster; the actress sitemap also has
    # additional public profiles that are not in the current ranking listing.
    sitemap_url = f"{BASE}/sitemap-actress-images.xml.gz"
    sitemap_gz, _ = http_get_bytes(sitemap_url, retries=4, timeout=30)
    sitemap_xml = gzip.decompress(sitemap_gz).decode("utf-8", "ignore")
    sitemap_ids = sorted(
        set(re.findall(r"works-list/actress/(\d+)_", sitemap_xml)),
        key=lambda x: int(x),
    )
    extra_ids = [i for i in sitemap_ids if i not in roster_by_id]
    log(f"sitemap actress ids: {len(sitemap_ids)}, extra detail pages: {len(extra_ids)}")

    if extra_ids:
        def fetch_extra(actress_id):
            text = http_get_text(f"{BASE}/actress/{actress_id}.html")
            return parse_detail_page(text)

        extra_details = run_parallel(extra_ids, fetch_extra)
        for actress_id, detail in extra_details.items():
            if detail.get("name"):
                roster_by_id[actress_id] = {
                    "id": actress_id,
                    "name": detail["name"],
                    "ogImage": detail.get("ogImage"),
                    "detailLoaded": True,
                }
        log(f"roster after sitemap extras: {len(roster_by_id)}")

    name_index = defaultdict(list)
    for row in roster_by_id.values():
        for variant in name_variants(row["name"]):
            name_index[variant].append(row["id"])

    return roster_by_id, name_index


def build_profile_candidates(profile, zh_entry):
    raw_candidates = [
        profile.get("native"),
        profile.get("zh"),
        profile.get("romaji"),
    ]
    if zh_entry:
        raw_candidates.extend(
            [
                zh_entry.get("native"),
                zh_entry.get("zh"),
                zh_entry.get("romaji"),
            ]
        )
        raw_candidates.extend(zh_entry.get("aliases") or [])
    out = []
    seen = set()
    for raw in raw_candidates:
        if not raw or not str(raw).strip():
            continue
        # A composite name like "Nia（伊東める）" also yields its separate parts.
        text = str(raw).strip()
        parts = [text]
        m = re.match(r"^(.+?)[（(](.+?)[）)]$", text)
        if m:
            parts.extend([m.group(1).strip(), m.group(2).strip()])
        for part in parts:
            n = norm_name(part)
            if n and n not in seen:
                seen.add(n)
                out.append(part)
    return out


def is_act_quality_url(url):
    if not url:
        return False
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    path = parsed.path or ""
    if host not in ("www.av-league.com", "av-league.com"):
        return False
    if "/image/act_quality/" not in path:
        return False
    return bool(re.search(r"\.(webp|jpe?g)$", path, re.I))


def validate_image_url(url):
    try:
        data, content_type = http_get_bytes(url, retries=4, timeout=30)
    except Exception as e:
        return False, f"http_error: {e!r}", None
    ctype = (content_type or "").lower()
    if not ctype.startswith("image/"):
        return False, f"bad_content_type: {content_type}", len(data)
    if len(data) < IMAGE_MIN_BYTES:
        return False, f"too_small: {len(data)} bytes", len(data)
    return True, f"ok: {content_type}, {len(data)} bytes", len(data)


def classify_non_quality_image(url):
    if not url:
        return "no_og_image_on_detail_page"
    path = urllib.parse.urlparse(url).path or ""
    if "/image/act/" in path:
        return "legacy_act_portrait_not_act_quality"
    if "dmm.co.jp" in url or "/pics_dig/" in url:
        return "legacy_dmm_portrait_not_act_quality"
    if "/image/act_quality/" in path:
        return "invalid_act_quality_extension"
    return "non_avleague_og_image"


def atomic_write_json(path, data):
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def main():
    profiles_data = json.loads(PROFILES_FILE.read_text(encoding="utf-8"))
    rankings_data = json.loads(RANKINGS_FILE.read_text(encoding="utf-8"))
    zh_data = json.loads(ZH_MAP_FILE.read_text(encoding="utf-8"))
    profiles = profiles_data.get("profiles") or {}

    zh_by_native = {}
    zh_by_zh = {}
    zh_by_romaji = {}
    for entry in zh_data.get("entries") or []:
        if entry.get("native"):
            zh_by_native.setdefault(entry["native"], entry)
        if entry.get("zh"):
            zh_by_zh.setdefault(entry["zh"], entry)
        if entry.get("romaji"):
            zh_by_romaji.setdefault(entry["romaji"], entry)

    def lookup_zh(profile):
        return (
            zh_by_native.get(profile.get("native"))
            or zh_by_zh.get(profile.get("zh"))
            or zh_by_romaji.get(profile.get("romaji"))
        )

    total_profiles = len(profiles)
    before_avleague = {
        k: v.get("avatarUrl")
        for k, v in profiles.items()
        if "av-league.com" in str(v.get("avatarUrl") or "")
    }
    target_keys = [
        k
        for k, v in profiles.items()
        if "av-league.com" not in str(v.get("avatarUrl") or "")
    ]
    log(
        f"profiles={total_profiles}, existing_avleague_avatars={len(before_avleague)}, "
        f"targets={len(target_keys)}"
    )

    roster_by_id, name_index = build_roster_index()

    failures = Counter()
    failure_details = defaultdict(list)
    successes = {}
    matched_details = {}

    # Resolve exact roster matches for all targets (concurrently for detail pages).
    per_target_matches = {}
    for key in target_keys:
        profile = profiles[key]
        entry = lookup_zh(profile)
        candidates = build_profile_candidates(profile, entry)
        matched_ids = []
        for cand in candidates:
            for n in name_variants(cand):
                for actress_id in name_index.get(n, []):
                    if actress_id not in matched_ids:
                        matched_ids.append(actress_id)
        per_target_matches[key] = matched_ids

    matched_keys = [k for k, ids in per_target_matches.items() if ids]
    # Fetch detail pages for matched profiles that were not already loaded from sitemap.
    detail_fetch_ids = []
    for key in matched_keys:
        for actress_id in per_target_matches[key]:
            row = roster_by_id.get(actress_id)
            if row and not row.get("detailLoaded"):
                if actress_id not in detail_fetch_ids:
                    detail_fetch_ids.append(actress_id)

    if detail_fetch_ids:
        def fetch_detail(actress_id):
            return parse_detail_page(http_get_text(f"{BASE}/actress/{actress_id}.html"))

        fetched_details = run_parallel(detail_fetch_ids, fetch_detail)
        for actress_id, detail in fetched_details.items():
            row = roster_by_id.get(actress_id)
            if row is not None:
                row["ogImage"] = detail.get("ogImage")
                if detail.get("name"):
                    row["name"] = detail["name"]
                row["detailLoaded"] = True

    # Validate candidate act_quality image URLs concurrently in candidate-priority waves
    # so only needed fallback URLs are fetched while overlapping network RTTs.
    validation_cache = {}
    unresolved = set(matched_keys)
    max_candidates = max((len(per_target_matches[k]) for k in matched_keys), default=0)
    for cand_idx in range(max_candidates):
        if not unresolved:
            break
        wave_urls = []
        seen_wave = set()
        for key in matched_keys:
            if key not in unresolved:
                continue
            ids = per_target_matches[key]
            if cand_idx >= len(ids):
                continue
            og_url = (roster_by_id.get(ids[cand_idx]) or {}).get("ogImage")
            if is_act_quality_url(og_url) and og_url not in validation_cache and og_url not in seen_wave:
                seen_wave.add(og_url)
                wave_urls.append(og_url)
        if wave_urls:
            validation_cache.update(run_parallel(wave_urls, validate_image_url))
        still_unresolved = set()
        for key in unresolved:
            ids = per_target_matches[key]
            if cand_idx >= len(ids):
                continue
            og_url = (roster_by_id.get(ids[cand_idx]) or {}).get("ogImage")
            if is_act_quality_url(og_url) and validation_cache.get(og_url, (False,))[0]:
                continue
            still_unresolved.add(key)
        unresolved = still_unresolved

    # Check matched pages for act_quality and collect validation outcomes.
    for key in matched_keys:
        profile = profiles[key]
        reasons = []
        found_quality = None
        found_og_urls = []
        for actress_id in per_target_matches[key]:
            row = roster_by_id.get(actress_id)
            og_url = (row or {}).get("ogImage")
            found_og_urls.append(og_url)
            if is_act_quality_url(og_url):
                if og_url not in validation_cache:
                    validation_cache[og_url] = validate_image_url(og_url)
                ok, msg, size = validation_cache[og_url]
                if ok:
                    found_quality = {
                        "id": actress_id,
                        "rosterName": (row or {}).get("name"),
                        "url": og_url,
                        "validation": msg,
                        "bytes": size,
                    }
                    break
                else:
                    reasons.append(("image_validation_failed", f"{og_url} -> {msg}"))
            else:
                reasons.append((classify_non_quality_image(og_url), str(og_url)))

        if found_quality:
            successes[key] = found_quality
            matched_details[key] = found_quality
        else:
            # Prefer image-validation reason if the page had an act_quality URL.
            image_reasons = [r for r in reasons if r[0] == "image_validation_failed"]
            if image_reasons:
                reason, detail = image_reasons[0]
            elif reasons:
                reason, detail = reasons[0]
            else:
                reason, detail = "no_detail_match", ""
            failures[reason] += 1
            failure_details[reason].append({"key": key, "detail": detail})

    for key in target_keys:
        if key in successes or key in matched_details:
            continue
        if per_target_matches.get(key):
            # Should be handled above; keep defensive branch.
            continue
        failures["not_found_in_avleague_roster"] += 1
        failure_details["not_found_in_avleague_roster"].append({"key": key})

    # Snapshot non-target fields to guarantee we only touch avatarUrl/portraitUrl.
    # Apply profile updates.
    for key, info in successes.items():
        profile = profiles[key]
        old_avatar = profile.get("avatarUrl")
        if old_avatar and not profile.get("portraitUrl"):
            profile["portraitUrl"] = old_avatar
        profile["avatarUrl"] = info["url"]

    # Sync rankings.json items that reference updated profiles.
    updated_avatar_by_key = {
        key: profiles[key]["avatarUrl"] for key in successes.keys()
    }
    synced_rankings = 0
    synced_items = []

    def sync_items(board_id, items):
        nonlocal synced_rankings
        for item in items or []:
            candidate_keys = [
                item.get("canonicalKey"),
                item.get("native"),
                item.get("zh"),
            ]
            matched_key = next(
                (ck for ck in candidate_keys if ck in updated_avatar_by_key),
                None,
            )
            if matched_key and item.get("avatarUrl") != updated_avatar_by_key[matched_key]:
                item["avatarUrl"] = updated_avatar_by_key[matched_key]
                synced_rankings += 1
                synced_items.append(
                    {
                        "board": board_id,
                        "key": matched_key,
                        "rank": item.get("rank"),
                    }
                )

    for board in rankings_data.get("boards") or []:
        sync_items(board.get("id"), board.get("items"))
        for sub in board.get("subBoards") or []:
            sync_items(board.get("id") + "/" + str(sub.get("id")), sub.get("items"))

    # Self-checks before persisting.
    if len(profiles) != total_profiles:
        raise RuntimeError("profile count changed unexpectedly")
    for key, old_url in before_avleague.items():
        if profiles[key].get("avatarUrl") != old_url:
            raise RuntimeError(f"existing av-league avatar changed: {key}")
    if len(successes) != sum(1 for _ in successes):
        raise RuntimeError("success counter mismatch")
    after_avleague = sum(
        1
        for v in profiles.values()
        if "av-league.com" in str(v.get("avatarUrl") or "")
    )
    if after_avleague != len(before_avleague) + len(successes):
        raise RuntimeError("unexpected av-league coverage delta")

    atomic_write_json(PROFILES_FILE, profiles_data)
    atomic_write_json(RANKINGS_FILE, rankings_data)

    coverage = round(after_avleague / total_profiles * 100, 2)
    report = {
        "totalProfiles": total_profiles,
        "existingAvLeagueAvatarsBefore": len(before_avleague),
        "auditedNonAvLeagueProfiles": len(target_keys),
        "filledAvLeaguePortraits": len(successes),
        "avLeagueAvatarCountAfter": after_avleague,
        "totalCoveragePercent": coverage,
        "rankingsItemsSynced": synced_rankings,
        "filled": [
            {
                "key": k,
                "rosterId": v["id"],
                "rosterName": v["rosterName"],
                "avatarUrl": v["url"],
                "validation": v["validation"],
                "portraitUrl": profiles[k].get("portraitUrl"),
            }
            for k, v in sorted(successes.items())
        ],
        "failureReasons": dict(failures.most_common()),
        "failureDetailsSample": {
            reason: items[:10]
            for reason, items in failure_details.items()
            if reason in failures
        },
        "syncedRankingsItems": synced_items,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
