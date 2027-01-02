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

import datetime as dt
import gzip
import html
import http.client
import json
import os
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROFILES_FILE = ROOT / "actress_profiles.json"
RANKINGS_FILE = ROOT / "rankings.json"
ZH_MAP_FILE = ROOT / "actress_zh_map.json"
CACHE_DIR = ROOT / "产物" / "cache"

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
MIN_INTERVAL = 0.12  # global polite request spacing (seconds)
IMAGE_MIN_BYTES = 4096
MAX_REDIRECTS = 5

_rate_lock = threading.Lock()
_next_request_at = 0.0
_thread_local = threading.local()


def log(*args):
    print("[backfill]", *args, file=sys.stderr, flush=True)


def _proxy_parts():
    if not PROXY:
        return None
    parsed = urllib.parse.urlparse(PROXY)
    if not parsed.hostname:
        return None
    default_port = 443 if parsed.scheme == "https" else 80
    return parsed.scheme, parsed.hostname, parsed.port or default_port


def _drop_connection(conn_key):
    conns = getattr(_thread_local, "conns", None)
    if not conns:
        return
    conn = conns.pop(conn_key, None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def _get_connection(scheme, host, port, timeout):
    conns = getattr(_thread_local, "conns", None)
    if conns is None:
        conns = {}
        _thread_local.conns = conns
    conn_key = (scheme, host, port, PROXY)
    conn = conns.get(conn_key)
    if conn is not None:
        conn.timeout = timeout
        if conn.sock is not None:
            try:
                conn.sock.settimeout(timeout)
            except OSError:
                _drop_connection(conn_key)
                conn = None
        if conn is not None:
            return conn, conn_key, True

    proxy = _proxy_parts()
    if scheme == "https":
        if proxy:
            _, p_host, p_port = proxy
            conn = http.client.HTTPSConnection(p_host, p_port, timeout=timeout)
            conn.set_tunnel(host, port or 443)
        else:
            conn = http.client.HTTPSConnection(host, port or 443, timeout=timeout)
    elif scheme == "http":
        if proxy:
            _, p_host, p_port = proxy
            conn = http.client.HTTPConnection(p_host, p_port, timeout=timeout)
        else:
            conn = http.client.HTTPConnection(host, port or 80, timeout=timeout)
    else:
        raise ValueError(f"Unsupported URL scheme: {scheme}")

    conns[conn_key] = conn
    return conn, conn_key, False


def wait_rate_slot():
    global _next_request_at
    with _rate_lock:
        now = time.time()
        wait = max(0.0, _next_request_at - now)
        _next_request_at = max(now, _next_request_at) + MIN_INTERVAL
    if wait:
        time.sleep(wait)


def _fetch_once_keepalive(url, timeout):
    current_url = url
    proxy = _proxy_parts()
    for _ in range(MAX_REDIRECTS + 1):
        parsed = urllib.parse.urlparse(current_url)
        scheme = parsed.scheme.lower()
        host = parsed.hostname
        if not host:
            raise ValueError(f"Invalid URL: {current_url}")
        port = parsed.port or (443 if scheme == "https" else 80)
        path_q = parsed.path or "/"
        if parsed.query:
            path_q = f"{path_q}?{parsed.query}"
        target = current_url if (scheme == "http" and proxy) else path_q

        req_headers = {
            **HEADERS,
            "Host": parsed.netloc,
            "Connection": "keep-alive",
        }
        conn, conn_key, reused = _get_connection(scheme, host, port, timeout)
        try:
            conn.request("GET", target, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            status = resp.status
            reason = resp.reason
            resp_headers = resp.headers
            will_close = resp.will_close
        except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError):
            _drop_connection(conn_key)
            if reused:
                # Reused keep-alive connection was closed idle by peer; reconnect once immediately.
                conn, conn_key, _ = _get_connection(scheme, host, port, timeout)
                conn.request("GET", target, headers=req_headers)
                resp = conn.getresponse()
                data = resp.read()
                status = resp.status
                reason = resp.reason
                resp_headers = resp.headers
                will_close = resp.will_close
            else:
                raise
        except Exception:
            _drop_connection(conn_key)
            raise

        if will_close:
            _drop_connection(conn_key)

        if status in (301, 302, 303, 307, 308):
            location = resp_headers.get("Location")
            if location:
                current_url = urllib.parse.urljoin(current_url, location)
                continue

        if status != 200:
            raise urllib.error.HTTPError(current_url, status, reason, resp_headers, None)

        if "gzip" in (resp_headers.get("Content-Encoding") or "").lower():
            data = gzip.decompress(data)
        return data, resp_headers.get("Content-Type", "")

    raise RuntimeError(f"Too many redirects: {url}")


def http_get_bytes(url, *, retries=4, timeout=25):
    """GET with keep-alive connection reuse, polite global spacing, and retry/backoff."""
    last_err = None
    for attempt in range(1, retries + 1):
        wait_rate_slot()
        try:
            return _fetch_once_keepalive(url, timeout)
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


def parse_search_page(text):
    """Parse AV League /search/search.php?k=... result boxes."""
    rows = []
    for chunk in re.split(r'<(?:article|div)\s+class="l-box">', text or "")[1:]:
        m = re.search(
            r'<div class="l-name">\s*<a href="/actress/(\d+)\.html">([\s\S]*?)</a>',
            chunk,
        )
        if not m:
            m = re.search(r'<a href="/actress/(\d+)\.html">([\s\S]*?)</a>', chunk)
        if not m:
            continue
        actress_id = m.group(1)
        name = html.unescape(strip_html(m.group(2)))
        if not name:
            img = re.search(r'<img[^>]+alt="([^"]*)"', chunk)
            name = html.unescape(img.group(1)).strip() if img else ""
        alias_m = re.search(r'search-alias">([\s\S]*?)</p>', chunk)
        alias_text = html.unescape(strip_html(alias_m.group(1))) if alias_m else ""
        if actress_id and (name or alias_text):
            rows.append({"id": actress_id, "name": name, "aliasText": alias_text})
    return rows


def match_search_rows(rows, candidates):
    """Return matching actress IDs from search result rows against candidate names."""
    candidate_norms = set()
    for cand in candidates:
        candidate_norms.update(name_variants(cand))
    if not candidate_norms:
        return []

    matched = []
    seen_ids = set()

    def _add(actress_id):
        if actress_id not in seen_ids:
            seen_ids.add(actress_id)
            matched.append(actress_id)

    for row in rows:
        if any(v in candidate_norms for v in name_variants(row.get("name"))):
            _add(row["id"])

    if not matched:
        for row in rows:
            alias_text = row.get("aliasText") or ""
            if not alias_text:
                continue
            tokens = [alias_text, *re.split(r"[,、/／|｜\s]+", alias_text)]
            if any(v in candidate_norms for tok in tokens for v in name_variants(tok)):
                _add(row["id"])

    return matched


def search_targets_on_demand(missing_keys, profiles, lookup_fn, roster_by_id, search_fn=None):
    """Search AV League on demand for profiles missed in the all-30 directory."""
    if not missing_keys:
        return {}

    if search_fn is None:
        def search_fn(query):
            url = f"{BASE}/search/search.php?k={urllib.parse.quote(query)}"
            return parse_search_page(http_get_text(url))

    search_cache = {}
    cache_lock = threading.Lock()

    def cached_search(query):
        with cache_lock:
            if query in search_cache:
                return search_cache[query]
        rows = search_fn(query)
        with cache_lock:
            search_cache[query] = rows
        return rows

    def resolve_one(key):
        profile = profiles[key]
        entry = lookup_fn(profile)
        candidates = build_profile_candidates(profile, entry)
        cjk_queries = [c for c in candidates if re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", c)]
        queries = (cjk_queries or candidates)[:3]
        for query in queries:
            try:
                rows = cached_search(query)
            except Exception as e:
                log(f"on-demand search failed for {key} ({query}): {e}")
                continue
            matched_ids = match_search_rows(rows, candidates)
            if matched_ids:
                return matched_ids, rows
        return [], []

    resolved = run_parallel(missing_keys, resolve_one)
    matches = {}
    for key, (matched_ids, rows) in resolved.items():
        if not matched_ids:
            continue
        matches[key] = matched_ids
        rows_by_id = {r["id"]: r for r in rows}
        for actress_id in matched_ids:
            if actress_id not in roster_by_id:
                row_info = rows_by_id.get(actress_id) or {}
                roster_by_id[actress_id] = {
                    "id": actress_id,
                    "name": row_info.get("name") or "",
                    "ogImage": None,
                    "detailLoaded": False,
                }
    return matches


def _today_cache_path(cache_dir=CACHE_DIR):
    today = dt.date.today().isoformat()
    return Path(cache_dir) / f"avleague_roster_{today}.json"


def load_today_shared_cache(cache_dir=CACHE_DIR):
    path = _today_cache_path(cache_dir)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("updatedAt") != dt.date.today().isoformat():
            return None
        return data
    except Exception:
        return None


def save_today_shared_cache(roster_by_id, *, all30_scanned=False, cache_dir=CACHE_DIR):
    path = _today_cache_path(cache_dir)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        existing = load_today_shared_cache(cache_dir) or {}
        merged = dict(existing.get("rosterById") or {})
        for aid, row in roster_by_id.items():
            prev = merged.get(aid) or {}
            merged[aid] = {
                "id": aid,
                "name": row.get("name") or prev.get("name") or "",
                "ogImage": row.get("ogImage") or prev.get("ogImage"),
                "detailLoaded": bool(row.get("detailLoaded") or prev.get("detailLoaded")),
            }
        payload = {
            "version": 1,
            "updatedAt": dt.date.today().isoformat(),
            "all30Scanned": bool(all30_scanned or existing.get("all30Scanned")),
            "rosterById": merged,
        }
        atomic_write_json(path, payload)
    except Exception as e:
        log(f"shared cache write skipped: {e}")


def build_roster_index(*, include_sitemap=False, seed_roster=None, skip_directory_if_seeded=False):
    """Scan AV League's all-30 directory (and optional sitemap) to build roster index."""
    roster_by_id = {}
    if seed_roster:
        for aid, row in seed_roster.items():
            if row.get("name"):
                roster_by_id[aid] = {
                    "id": aid,
                    "name": row["name"],
                    "ogImage": row.get("ogImage"),
                    "detailLoaded": bool(row.get("detailLoaded")),
                }

    if not (skip_directory_if_seeded and roster_by_id):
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
            log(f"directory fetched {len(page_texts)}/{last_page} pages")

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

    if include_sitemap:
        # Optional legacy full sitemap scan when explicitly requested (--sitemap).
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

    use_sitemap = "--sitemap" in sys.argv[1:]
    shared_cache = load_today_shared_cache()
    roster_by_id, name_index = build_roster_index(
        include_sitemap=use_sitemap,
        seed_roster=(shared_cache or {}).get("rosterById"),
        skip_directory_if_seeded=bool((shared_cache or {}).get("all30Scanned")),
    )

    failures = Counter()
    failure_details = defaultdict(list)
    successes = {}
    matched_details = {}

    # Resolve exact roster matches from all-30 directory, then search on demand for misses.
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

    missed_after_dir = [k for k in target_keys if not per_target_matches[k]]
    if missed_after_dir and not use_sitemap:
        log(f"on-demand search for {len(missed_after_dir)} targets missed in all-30")
        on_demand_matches = search_targets_on_demand(
            missed_after_dir, profiles, lookup_zh, roster_by_id
        )
        per_target_matches.update(on_demand_matches)
        log(f"on-demand search matched {len(on_demand_matches)}/{len(missed_after_dir)} targets")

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
    after_avleague = sum(
        1
        for v in profiles.values()
        if "av-league.com" in str(v.get("avatarUrl") or "")
    )
    if after_avleague != len(before_avleague) + len(successes):
        raise RuntimeError("unexpected av-league coverage delta")

    save_today_shared_cache(roster_by_id, all30_scanned=True)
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
