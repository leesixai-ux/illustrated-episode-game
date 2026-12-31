#!/usr/bin/env python3
"""用 Fish Audio 設定聲線讀一回合嘅兩句對白。

經 FISH_TTS_HELPER 指定嘅 helper 合成（自己寫一個呼叫 Fish Audio API
嘅小 script 就得），API key 只留喺 helper 自己嘅環境／secret store，
永遠唔入呢個 script／log／client。聲線 referenceId 同 model 由
VOICE_CONFIG_FILE 或者環境變數 FISH_VOICE_REFERENCE_ID／FISH_TTS_MODEL 提供。

Agent 只係薄 relay：一次 exec 呢個 script，再呼叫 audioAck。
Script 由 app.db（耐用 DB 優先，之後新鮮 sandbox 副本，同
game-turn.py 一樣查法）讀 settings 入面嘅對白 job
（audio-active／audio-queue，jobId 對應嗰個，入面有兩句對白），
合成一個 WAVE 檔寫入 shared/audio/<jobId>.wav，結果寫
shared/audio/<jobId>.json，頁面 poll 經 privileged
readAudioResult 收編做 blob 之後播放同 cache 重播。

輸出永遠一行 JSON（唔帶對白文字或者任何憑證）：
  成功 {"ok": true, "jobId", "bytes", "durationSec"}
  失敗 {"ok": false, "jobId", "error": "<中文訊息>"}
失敗同時寫入結果檔，頁面顯示錯誤同可以再試，劇情唔受影響。
只用 Python 標準庫。
"""
import argparse
import json
import os
import re
import sqlite3
import struct
import subprocess
import sys
import time
from pathlib import Path

# 用戶 home 目錄（provider 設定檔預設放喺呢度，可用環境變數改路徑）。
HOME = os.path.expanduser("~")
os.environ["HOME"] = HOME

SPACE = Path(__file__).resolve().parent.parent
OUT_DIR = SPACE / "shared" / "audio"
FISH_HELPER = Path(os.environ.get("FISH_TTS_HELPER", ""))
VOICE_CONFIG = Path(os.environ.get("VOICE_CONFIG_FILE", ""))
# Fish Audio 聲線：用自己嘅 reference id（環境變數或者 VOICE_CONFIG_FILE），
# 唔好將私人聲模 id 寫入公開 repo。
FALLBACK_REFERENCE_ID = os.environ.get("FISH_VOICE_REFERENCE_ID", "")
FALLBACK_MODEL = os.environ.get("FISH_TTS_MODEL", "s2.1-pro-free")
SYNTH_TIMEOUT = 90


def voice_config() -> tuple[str, str]:
    """Fish referenceId + model：VOICE_CONFIG_FILE（JSON，voice.fish）優先，環境變數後備。"""
    try:
        data = json.loads(VOICE_CONFIG.read_text(encoding="utf-8"))
        fish = (data.get("voice") or {}).get("fish") or {}
        reference_id = str(fish.get("referenceId") or "")
        model = str(fish.get("model") or "")
        if re.fullmatch(r"[0-9a-f]{32}", reference_id):
            return reference_id, model or FALLBACK_MODEL
    except Exception:
        pass
    return FALLBACK_REFERENCE_ID, FALLBACK_MODEL


def db_candidates(preferred: str | None) -> list[Path]:
    """耐用 DB 優先，之後新鮮 sandbox 副本（同 game-turn.py 一樣）。"""
    candidates: list[Path] = []
    if preferred:
        candidates.append(Path(preferred))
    durable = SPACE / "app.db"
    if durable not in candidates:
        candidates.append(durable)
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        def fresh_mtime(db: Path) -> float:
            wal = Path(str(db) + "-wal")
            return max(db.stat().st_mtime,
                       wal.stat().st_mtime if wal.exists() else 0)
        fresh = [p / "app.db" for p in build.iterdir()
                 if (p / "app.db").exists()
                 and time.time() - fresh_mtime(p / "app.db") < 1800]
        candidates += sorted(fresh, key=lambda p: -fresh_mtime(p))
    return candidates


def load_job(db_path: Path, job_id: str) -> dict | None:
    """由一個 DB 嘅 settings 搵對白 job（active 或者 queue 入面）。"""
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        try:
            settings = dict(conn.execute("SELECT key, value FROM settings"))
        finally:
            conn.close()
    except Exception:
        return None
    jobs = []
    try:
        active = json.loads(settings.get("audio-active") or "null")
        if isinstance(active, dict):
            jobs.append(active)
    except Exception:
        pass
    try:
        queue = json.loads(settings.get("audio-queue") or "[]")
        if isinstance(queue, list):
            jobs += [j for j in queue if isinstance(j, dict)]
    except Exception:
        pass
    for job in jobs:
        if job.get("jobId") == job_id:
            lines = [str(x).strip() for x in job.get("lines") or []
                     if str(x).strip()]
            if lines:
                return {"jobId": job_id, "lines": lines[:2]}
    return None


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def write_result(job_id: str, ok: bool, error: str | None = None) -> None:
    body = {"ok": ok, "error": error,
            "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    write_atomic(OUT_DIR / f"{job_id}.json",
                 json.dumps(body, ensure_ascii=False).encode())


def normalize_wav(audio: bytes) -> bytes:
    """修正 Fish 串流 WAV 嘅佔位尺寸（同 fish-speak.py 一樣）：
    RIFF 同 data chunk size 寫住接近 4GB 假數，iPhone Safari
    decodeAudioData 會拒絕或者截斷，改返真尺寸先落檔。"""
    if len(audio) < 44 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        raise RuntimeError("fish returned a non-WAVE file")
    buf = bytearray(audio)
    struct.pack_into("<I", buf, 4, len(buf) - 8)
    offset = 12
    while offset + 8 <= len(buf):
        chunk = bytes(buf[offset:offset + 4])
        size = struct.unpack_from("<I", buf, offset + 4)[0]
        if chunk == b"data":
            struct.pack_into("<I", buf, offset + 4, len(buf) - offset - 8)
            return bytes(buf)
        if size > len(buf) - offset - 8:
            break
        offset += 8 + size + (size % 2)
    raise RuntimeError("fish WAVE has no data chunk")


def wav_duration(audio: bytes) -> float:
    try:
        offset = 12
        rate = channels = bits = 0
        while offset + 8 <= len(audio):
            chunk = audio[offset:offset + 4]
            size = struct.unpack_from("<I", audio, offset + 4)[0]
            if chunk == b"fmt " and size >= 16:
                channels = struct.unpack_from("<H", audio, offset + 10)[0]
                rate = struct.unpack_from("<I", audio, offset + 12)[0]
                bits = struct.unpack_from("<H", audio, offset + 22)[0]
            elif chunk == b"data" and rate and channels and bits:
                return size / (rate * channels * bits / 8)
            offset += 8 + size + (size % 2)
    except Exception:
        pass
    return 0.0


def synth(lines: list[str], reference_id: str, model: str) -> bytes:
    """兩句對白一次過合成（句間停頓），設定聲線讀晒。失敗拋出。"""
    spoken = "……".join(
        line if line.rstrip().endswith(("。", "！", "？", "…", "!", "?"))
        else line + "。"
        for line in lines)
    if not str(FISH_HELPER) or not reference_id:
        raise RuntimeError("FISH_TTS_HELPER / FISH_VOICE_REFERENCE_ID not configured")
    tmp = OUT_DIR / ".dialogue.fish.part.wav"
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    tmp.unlink(missing_ok=True)
    proc = subprocess.run(
        [sys.executable, str(FISH_HELPER), "--text", spoken,
         "--output", str(tmp), "--reference-id", reference_id,
         "--model", model, "--format", "wav", "--temperature", "0.7"],
        capture_output=True, text=True, timeout=SYNTH_TIMEOUT,
        env={**os.environ, "HOME": HOME}, cwd=HOME)
    if proc.returncode != 0:
        # helper 失敗報告只帶 status，唔帶文字／憑證；唔入用戶訊息。
        raise RuntimeError(f"fish helper exit {proc.returncode}")
    audio = tmp.read_bytes()
    tmp.unlink(missing_ok=True)
    if len(audio) < 1000:
        raise RuntimeError("fish returned a tiny file")
    return normalize_wav(audio)


def main() -> int:
    parser = argparse.ArgumentParser(description="合成一回合兩句對白（Fish Audio 聲線）")
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--db", default="")
    args = parser.parse_args()
    os.umask(0o022)
    job_id = args.job_id
    if not re.fullmatch(r"[A-Za-z0-9-]{1,80}", job_id):
        print(json.dumps({"ok": False, "jobId": job_id,
                          "error": "對白 job 格式唔啱。"}, ensure_ascii=False))
        return 0

    # job blob 優先：action 派工嗰陣存好兩句對白入 blob
    # （key = audio-job/<jobId>.job.json），唔使由 app.db 搵
    # （audit／遊客 sandbox DB 路徑同耐用 DB 唔同）。
    job = None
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
                    (f"audio-job/{job_id}.job.json",)).fetchone()
            finally:
                conn.close()
            if not row or not row[0]:
                continue
            object_id = str(row[0])
            path = base / "blobs" / "objects" / object_id[:2] / object_id
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict) and data.get("jobId") == job_id:
            lines = [str(x).strip() for x in data.get("lines") or []
                     if str(x).strip()]
            if lines:
                job = {"jobId": job_id, "lines": lines[:2]}
                break
    if not job:
        for db_path in db_candidates(args.db or None):
            job = load_job(db_path, job_id)
            if job:
                break
    if not job:
        error = "搵唔到呢回合嘅對白，請再撳一次播放。"
        write_result(job_id, False, error)
        print(json.dumps({"ok": False, "jobId": job_id, "error": error},
                         ensure_ascii=False))
        return 0

    reference_id, model = voice_config()
    try:
        audio = synth(job["lines"], reference_id, model)
    except Exception:
        error = "對白合成失敗（Fish Audio 冇反應），再撳一次播放試吓啦。"
        write_result(job_id, False, error)
        print(json.dumps({"ok": False, "jobId": job_id, "error": error},
                         ensure_ascii=False))
        return 0
    write_atomic(OUT_DIR / f"{job_id}.wav", audio)
    write_result(job_id, True)
    print(json.dumps({"ok": True, "jobId": job_id, "bytes": len(audio),
                      "durationSec": round(wav_duration(audio), 2)},
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
