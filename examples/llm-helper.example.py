#!/usr/bin/env python3
"""LLM_HELPER 範例：OpenAI-compatible chat completions。

用法：python3 llm-helper.example.py chat-json < payload.json
環境變數：LLM_API_BASE_URL（例如 https://api.example.com/v1）、LLM_API_KEY。
stdout：一行 JSON {"status": <http status>, "body": <response json>}。
Key 永遠唔印出嚟。只用 Python 標準庫。
"""
import json
import os
import sys
import urllib.error
import urllib.request


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] != "chat-json":
        print(json.dumps({"status": 400, "body": {"error": "usage: chat-json"}}))
        return 0
    payload = json.loads(sys.stdin.read())
    base = os.environ.get("LLM_API_BASE_URL", "").rstrip("/")
    key = os.environ.get("LLM_API_KEY", "")
    if not base or not key:
        print(json.dumps({"status": 500,
                          "body": {"error": "LLM_API_BASE_URL / LLM_API_KEY not set"}}))
        return 0
    req = urllib.request.Request(
        f"{base}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            body = json.loads(res.read().decode("utf-8"))
            print(json.dumps({"status": res.status, "body": body}))
    except urllib.error.HTTPError as exc:
        # 只回狀態碼，唔回應 body（可能回顯請求資料）。
        print(json.dumps({"status": exc.code, "body": {}}))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": 502,
                          "body": {"error": type(exc).__name__}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
