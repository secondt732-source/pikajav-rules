#!/usr/bin/env python3
# pikajav-rules 备用域名探活（v18 / P83 引入）
#
# 对 domains.json 中每个域名做一次 HTTPS GET（跟随重定向，15s 超时），
# 把结果写回各站点的 probe 字段并刷新 updatedAt。只读探测，不改域名清单本身。
# 可选代理：环境变量 HTTPS_PROXY（与本机 Clash 系统代理一致时传 http://127.0.0.1:7897）。
#
# 用法：python3 scripts/probe_domains.py
import json, os, ssl, sys, urllib.request, urllib.error
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH = os.path.join(ROOT, "domains.json")


def probe(domain):
    url = f"https://{domain}/"
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy}) if proxy else urllib.request.ProxyHandler()
    )
    opener.addheaders = [("User-Agent", "Mozilla/5.0 (pikajav-rules probe; read-only)")]
    try:
        with opener.open(url, timeout=15) as resp:
            return {"domain": domain, "ok": 200 <= resp.status < 400, "status": resp.status}
    except urllib.error.HTTPError as e:
        return {"domain": domain, "ok": e.code < 500, "status": e.code}
    except Exception as e:
        return {"domain": domain, "ok": False, "status": None, "error": type(e).__name__}


def main():
    data = json.load(open(PATH))
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    for site in data.get("sites", {}).values():
        results = []
        for domain in site.get("domains", []):
            result = probe(domain)
            result["checkedAt"] = now
            results.append(result)
            print(f"{domain}: ok={result['ok']} status={result['status']}")
        site["probe"] = results
    data["updatedAt"] = now
    with open(PATH, "w") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"updated {PATH} at {now}")


if __name__ == "__main__":
    sys.exit(main())
