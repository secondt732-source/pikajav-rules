#!/usr/bin/env python3
# pikajav-rules 备用域名探活（v18 / P83 引入；v22 修复 4xx 判定与默认只读）
#
# 对 domains.json 中每个域名做一次 HTTPS GET（跟随重定向，15s 超时，不绕过年龄门/CF 质询）。
# 默认仅打印探测结果（不改写 domains.json，避免破坏 manifest.json 的 SHA-256 校验）；
# 如需写回，显式传 --write（之后必须同步更新 manifest.json）或 --output <path>。
# 可选代理：--proxy 或环境变量 HTTPS_PROXY / HTTP_PROXY（未指定时沿用系统代理）。
#
# 用法：
#   python3 scripts/probe_domains.py
#   python3 scripts/probe_domains.py --output /tmp/domains-probed.json
#   python3 scripts/probe_domains.py --write
import argparse, json, os, re, sys, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_PATH = os.path.join(ROOT, "domains.json")
AGE_GATE_RE = re.compile(r"over18-modal|ageVerify|driver-verify|/over18\?respond=1", re.I)
MAX_WORKERS = 8


def build_opener(proxy=None):
    proxy_url = (
        proxy
        or os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
    )
    handler = (
        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url})
        if proxy_url
        else urllib.request.ProxyHandler()
    )
    opener = urllib.request.build_opener(handler)
    opener.addheaders = [("User-Agent", "Mozilla/5.0 (pikajav-rules probe; read-only)")]
    return opener


def probe(domain, proxy=None, opener=None):
    url = f"https://{domain}/"
    opener = opener or build_opener(proxy)
    try:
        with opener.open(url, timeout=15) as resp:
            status = resp.status
            body = resp.read(262144).decode("utf-8", errors="replace")
            result = {
                "domain": domain,
                "ok": 200 <= status < 400,
                "status": status,
            }
            if AGE_GATE_RE.search(body):
                result["ageGate"] = True
            return result
    except urllib.error.HTTPError as e:
        hdrs = {k.lower(): v for k, v in e.headers.items()} if e.headers else {}
        cf_mitigated = (hdrs.get("cf-mitigated") or "").lower()
        result = {
            "domain": domain,
            "ok": False,
            "status": e.code,
            "error": "cf-challenge" if cf_mitigated == "challenge" else "HTTPError",
        }
        return result
    except Exception as e:
        return {"domain": domain, "ok": False, "status": None, "error": type(e).__name__}


def main(argv=None):
    parser = argparse.ArgumentParser(description="pikajav-rules read-only domain probe")
    parser.add_argument("--domains", default=DEFAULT_PATH, help="input domains.json path")
    parser.add_argument("--proxy", default=None, help="optional HTTP/HTTPS proxy URL")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--write", action="store_true", help="write probe results back to --domains")
    group.add_argument("--output", default=None, help="write probe results to a separate JSON path")
    args = parser.parse_args(argv)

    with open(args.domains, "r", encoding="utf-8") as f:
        data = json.load(f)
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    opener = build_opener(args.proxy)
    sites = list(data.get("sites", {}).items())
    tasks = [
        (site_idx, domain_idx, domain)
        for site_idx, (_, site) in enumerate(sites)
        for domain_idx, domain in enumerate(site.get("domains", []))
    ]
    probe_results = {}
    if tasks:
        worker_count = min(MAX_WORKERS, len(tasks))
        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = {
                pool.submit(probe, domain, args.proxy, opener): (site_idx, domain_idx)
                for site_idx, domain_idx, domain in tasks
            }
            for future, task_key in futures.items():
                probe_results[task_key] = future.result()

    for site_idx, (key, site) in enumerate(sites):
        results = []
        for domain_idx, domain in enumerate(site.get("domains", [])):
            result = probe_results[(site_idx, domain_idx)]
            result["checkedAt"] = now
            results.append(result)
            flags = []
            if result.get("ageGate"):
                flags.append("age-gate")
            if result.get("error"):
                flags.append(result["error"])
            suffix = f" ({', '.join(flags)})" if flags else ""
            print(f"[{key}] {domain}: ok={result['ok']} status={result['status']}{suffix}")
        site["probe"] = results
    data["updatedAt"] = now

    target = args.domains if args.write else args.output
    if target:
        with open(target, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print(f"updated {target} at {now}")
        if os.path.abspath(target) == os.path.abspath(DEFAULT_PATH):
            print("WARNING: domains.json changed; sync manifest.json (version, updatedAt, domains.sha256) before publishing.")
    else:
        print(f"dry-run complete at {now}; no files modified (pass --write or --output to save).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
