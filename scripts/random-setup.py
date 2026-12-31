#!/usr/bin/env python3
"""隨機生成開局設定：按已選寫作類型生成背景／任務／主角／故事起點。

同劇情腦同一路線（xAI OAuth grok 主、後備 LLM provider
glm-5.3-flash-uncensored 後備）。Job 由 action
存入 blob（key = setup-job/<nonce>.json，入面有 genres 同隨機
種子），watcher 或者後備 relay exec 呢個 script，結果寫入
shared/setup/<nonce>.result.json，頁面 poll 收返填入輸入框，
唔自動開局。成人色情按現有指引：成年、自願、露骨直接，唔夠
露骨就轉路線重試。輸出只印 ok／error 指標，唔印生成內容。
"""
import argparse
import fcntl
import importlib.util
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path

HOME = os.path.expanduser("~")
os.environ["HOME"] = HOME
SPACE = Path(__file__).resolve().parent.parent
OUT = SPACE / "shared" / "setup"
sys.path.insert(0, str(Path(__file__).resolve().parent))
import xai_brain  # noqa: E402

# 重用 game-turn.py 嘅類型指引同露骨檢查，唔抄第二份。
_spec = importlib.util.spec_from_file_location(
    "game_turn", Path(__file__).resolve().parent / "game-turn.py")
game_turn = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(game_turn)


def read_blob_json(key: str) -> dict | None:
    bases = [SPACE]
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        bases += [d for d in build.iterdir() if d.is_dir()]
    for base in bases:
        index = base / "blobs" / "index.sqlite"
        if not index.exists():
            continue
        try:
            conn = sqlite3.connect(f"file:{index}?mode=ro", uri=True,
                                   timeout=5)
            try:
                row = conn.execute(
                    "SELECT object_id FROM blobs WHERE key = ?",
                    (key,)).fetchone()
            finally:
                conn.close()
        except Exception:
            continue
        if not row or not row[0]:
            continue
        object_id = str(row[0])
        path = base / "blobs" / "objects" / object_id[:2] / object_id
        if not path.exists():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict):
            return data
    return None


def build_messages(genres: list[str], seed: str) -> list[dict]:
    guide = "\n".join(f"- {game_turn.GENRE_GUIDES[g]}" for g in genres)
    system = f"""你係一個文字插圖劇集遊戲嘅開局設計師。按已選寫作類型，隨機創作一個全新開局設定，俾玩家檢查修改之後開局。

【寫作類型】{'＋'.join(genres)}
【類型指引】生成內容要明顯反映已選類型，多選要融合：
{guide}

要求：
- 隨機種子 {seed}：用佢揀一個唔常見嘅組合（時代、地點、主角職業、關鍵物件、危機來源），每次生成都要唔同，唔好用最典型嗰套。
- 五個欄位要互相連貫：主角身份同能力要同任務有關，故事起點要係背景入面一個具體場面（地點、時刻、事件啱啱發生），第一回合可以即刻由嗰度開始寫。
- 所有角色成年；涉及罪案只寫調查、救援同懸疑；成人色情內容只發生喺自願成年角色之間，唔將強迫寫成色情享受。
- 長度：background 約 150–300 字，mission 約 50–120 字，heroName 一個短名，heroDesc 約 80–180 字（外觀、性格、能力），storyStart 約 40–120 字。
- 繁體中文，可以帶少少廣東話。

只輸出一個 JSON 物件，唔好加任何其他文字或者 code fence：
{{"background": "背景劇情", "mission": "任務", "heroName": "主角名稱", "heroDesc": "主角設定", "storyStart": "故事起點"}}"""
    return [{"role": "system", "content": system},
            {"role": "user",
             "content": f"請按{'＋'.join(genres)}隨機生成一個開局設定。"}]


def parse_setup(content: str) -> dict | None:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text).strip()
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start:end + 1])
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    fields = {}
    limits = {"background": 2000, "mission": 1000, "heroName": 100,
              "heroDesc": 1000, "storyStart": 1000}
    for key, limit in limits.items():
        value = str(data.get(key) or "").strip()
        if not value:
            return None
        fields[key] = value[:limit]
    if any(marker in fields["background"].lower()
           for marker in game_turn.REFUSAL_MARKERS):
        return None
    return fields


def explicit_enough(fields: dict) -> bool:
    combined = "".join(fields.values())
    hits = sum(1 for marker in game_turn.EXPLICIT_MARKERS
               if marker in combined)
    return hits >= game_turn.EXPLICIT_MIN_MARKERS


def write_result(nonce: str, payload: dict) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = OUT / f".{nonce}.result.json.part"
    tmp.write_text(json.dumps(payload, ensure_ascii=False),
                   encoding="utf-8")
    os.replace(tmp, OUT / f"{nonce}.result.json")


def main() -> int:
    parser = argparse.ArgumentParser(description="隨機生成開局設定")
    parser.add_argument("--job-key", default="")
    parser.add_argument("--genres", default="")
    parser.add_argument("--seed", default="")
    args = parser.parse_args()

    nonce = ""
    genres: list[str] = []
    seed = args.seed or str(int(time.time() * 1000))
    if args.job_key:
        match = re.fullmatch(r"setup-job/([A-Za-z0-9-]{1,80})\.json",
                             args.job_key)
        if not match:
            print(json.dumps({"ok": False, "error": "job 格式唔啱。"},
                             ensure_ascii=False))
            return 0
        nonce = match.group(1)
        # blob 可見可能有延遲，等一陣。
        deadline = time.time() + 30
        job = None
        while True:
            job = read_blob_json(args.job_key)
            if job or time.time() >= deadline:
                break
            time.sleep(2)
        if job:
            raw = job.get("genres")
            genres = [g for g in game_turn.GENRE_GUIDES
                      if isinstance(raw, list) and g in raw]
            seed = str(job.get("seed") or seed)
    else:
        genres = [g for g in game_turn.GENRE_GUIDES
                  if g in args.genres.split(",")]
    claim_fh = None
    if nonce:
        OUT.mkdir(parents=True, exist_ok=True)
        if (OUT / f"{nonce}.result.json").exists():
            print(json.dumps({"ok": True, "nonce": nonce},
                             ensure_ascii=False))
            return 0
        try:
            claim_fh = open(OUT / f"{nonce}.claim.lock", "a+",
                            encoding="utf-8")
            try:
                fcntl.flock(claim_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                deadline = time.time() + 240
                while time.time() < deadline:
                    if (OUT / f"{nonce}.result.json").exists():
                        print(json.dumps({"ok": True, "nonce": nonce},
                                         ensure_ascii=False))
                        return 0
                    time.sleep(2)
        except OSError:
            claim_fh = None
    if not genres:
        error = "未揀寫作類型，揀至少一個先隨機生成啦。"
        if nonce:
            write_result(nonce, {"ok": False, "error": error})
        print(json.dumps({"ok": False, "error": error},
                         ensure_ascii=False))
        return 0

    adult = "成人色情" in genres
    messages = build_messages(genres, seed)

    def via_xai(msgs):
        return parse_setup(xai_brain.chat(
            msgs, max_tokens=1400, temperature=0.95, timeout=60,
            model=game_turn.XAI_MODEL))

    def via_fallback_llm(msgs):
        return parse_setup(game_turn.call_fallback_llm(msgs, 1400))

    routes = [("xai", via_xai), ("fallback-llm", via_fallback_llm)]
    fields = None
    errors: list[str] = []
    for name, generate in routes:
        for attempt in range(2):
            try:
                candidate = generate(
                    messages if attempt == 0 else messages + [{
                        "role": "system",
                        "content": "補充指示：上一稿唔合格。所有角色成年並"
                                   "自願；成人色情內容要露骨直接、用直接"
                                   "身體詞彙，唔准隱晦。只輸出 JSON。"}])
            except Exception as exc:
                detail = str(exc) if name == "xai" else ""
                errors.append(f"{name}:{detail or type(exc).__name__}")
                break
            if not candidate:
                continue
            if adult and not explicit_enough(candidate):
                continue
            fields = candidate
            break
        if fields:
            break
    if not fields:
        error = ("隨機生成失敗（個腦冇反應"
                 + ("：" + "／".join(errors) if errors else "")
                 + "），原本欄位保留住，再撳一次啦。")
        if nonce:
            write_result(nonce, {"ok": False, "error": error})
        print(json.dumps({"ok": False, "error": error},
                         ensure_ascii=False))
        return 0
    if nonce:
        write_result(nonce, {"ok": True, **fields})
    print(json.dumps({"ok": True, "nonce": nonce}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
