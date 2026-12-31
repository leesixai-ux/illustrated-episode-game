#!/usr/bin/env python3
"""喺 PC 生成情景圖（🧸 pipeline），全程 script 自動。

架構做法：space 後端自己生成唔到圖
（handler 讀唔到 space 以外嘅 provider 憑證，子程序
跟呼叫一齊死），所以工作喺呢度行：

  --ensure-watcher   Watcher daemon 未行就啟動佢。game-turn.py
                     每回合劇情都叫呢個，所以 saveTurn 排圖片
                     job 嗰陣 watcher 通常已經行緊，唔使 agent。
  --watch            Daemon：輪詢 app.db 嘅 settings
                     `image-active` job，喺 ComfyUI 用 🧸
                     workflow 生成，結果寫去
                     shared/scene/<jobId>.img + <jobId>.json，
                     頁面 poll getState 經 privileged handler
                     收編做 blob。閒置幾個鐘就退出。
  --job-id <id>      直接生成一個 job（冇 watcher 在生嗰陣嘅
                     後備薄 agent relay）；亦會確保 watcher，
                     等下次唔使 agent。

Workflow 讀 COMFYUI_WORKFLOW_FILE 指定嘅 ComfyUI API workflow JSON
（範例喺 examples/，預設參數：Anima Turbo v1.2b + AIIlustOjisan
LoRA、trigger @411llust0j1s4n、8 steps CFG 1 euler/simple、
896×1152；用自己嘅模型就換自己份 workflow）。只換 positive prompt 嘅 <PROMPT> 同
seed，另加 full-bleed 場景句同 negative 黑邊詞。

生圖前先分析、後寫 prompt（之前劇情腦
順手寫嘅粗略 prompt 同劇情唔夠符合）：job mode=analyze 嗰陣，
先另外呼叫 API model（xAI grok-4.20-non-reasoning，後備 LLM glm，同劇情腦同一路線）專門分析
該回合——輸入背景／任務／主角設定、上一回合摘要、本回合完整
劇情、兩句對白、玩家行動同之前回合嘅人物外觀——輸出結構化
分析（關鍵瞬間、地點環境、時間光線、在場／不在場人物、每人
外觀服裝姿勢動作表情企位、劇情真有嘅道具、氣氛鏡頭構圖）同
按分析寫嘅英文 prompt（2–4 句，寫明人物數量同邊個做緊乜；
嚴禁亂加劇情冇嘅人物武器道具服裝地點）。分析同 prompt 跟
結果／進度檔交返頁面存入回合紀錄；重試生圖 mode=reuse 重用
同一份 prompt，撳「重新分析生圖」先再分析。分析失敗就 fallback
用劇情腦舊 prompt 生圖並標示，唔卡死回合。劇情文字唔等分析，
頁面靠 progress 檔顯示「分析情景中…／生成情景圖中…」。

提交之前核對 job 仲係 app.db 入面嘅 active job（reset 或者
已被取代就寫 superseded，唔生成）。PC 係主路線；ComfyUI 連唔到／
生成出錯／等超過 90 秒未出圖，就自動轉本機 anima-cpu
backup（ANIMA_HOME 嘅 sd-cli，Anima Turbo Q4 + 已轉好嘅
AIIlustOjisan LoRA strength 1、trigger @411llust0j1s4n，
832×1216 兩段式 4+1 steps CFG 1，實測約 2–3 分鐘一張），
用返同一份分析 prompt 同 workflow 嘅 prefix／negative，
唔使用戶手動揀。轉咗 backup 之後唔再等 PC，PC 就算遲出圖
都唔會覆蓋 backup 圖（結果只寫一次，收編只認 jobId）。
本機 backup 食 CPU/RAM，backup 用 lock 排隊，同一時間只跑一個
sd-cli。兩條路線都失敗先寫中文錯誤入結果檔（分明邊條點
失敗），頁面顯示錯誤同「重試生圖」掣，劇情同選項唔受
影響，唔會重跑回合；重試照樣先試 ComfyUI。Watcher 亦掃尾：
reset 記錄嘅 cleared-image-jobs 結果檔同太舊嘅結果檔會刪走。

唔會 log prompt、劇情或者任何憑證。只用 Python 標準庫加 PIL。
"""
import argparse
import fcntl
import http.client
import json
import os
import random
import re
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

# 用戶 home 目錄（provider 設定檔預設放喺呢度，可用環境變數改路徑）。
HOME = Path.home()
SPACE = Path(__file__).resolve().parent.parent
BASE = os.environ.get("COMFYUI_BASE_URL", "http://127.0.0.1:8188").rstrip("/")
AUTH_ENV = Path(os.environ.get(
    "COMFYUI_AUTH_ENV_FILE",
    str(SPACE / ".env.local")))
WORKFLOW_FILE = Path(os.environ.get(
    "COMFYUI_WORKFLOW_FILE",
    str(SPACE / "examples" / "comfyui-workflow.example.json")))
OUT = SPACE / "shared" / "scene"
HEARTBEAT = OUT / "watcher.json"
LOG = OUT / "watcher.log"
# ComfyUI 主路線等圖上限：超過就唔再等，自動轉 本機 backup。
# 正常 ComfyUI 約 7–10 秒出圖，90 秒已經包埋排隊同模型切換。
PC_TIMEOUT = int(os.environ.get("SCENE_PC_TIMEOUT_SEC", "90"))
# 本機 anima-cpu backup（可選）：ANIMA_HOME 入面嘅 sd-cli 同模型檔。
ANIMA_HOME = Path(os.environ.get("ANIMA_HOME", str(HOME / "anima")))
LOCAL_TIMEOUT = 900  # sd-cli 本身上限；正常約 2–3 分鐘
LOCAL_LOCK_WAIT = 900  # 等另一個 backup job 嘅上限（排隊唔並行）
HEARTBEAT_FRESH = 180  # 秒；privileged.ts 用同一窗口
IDLE_EXIT = 6 * 3600
RESULT_KEEP = 2 * 3600
POLL_EVERY = 1.0
WATCHER_VERSION = 13  # 2 = 生圖前分析；3 = job 帶 dbPath；4 = 分析跟寫作類型；5 = 成人色情跟露骨程度；6 = 裸體／性場面 prompt 明確露重要部位；7 = 重要部位接觸分級；8 = 淡化 prompt 直接修復唔轉路線、唔提服裝款式；9 = ⚡️ 動畫 job（anim-active）+ 心跳 thread；10 = ComfyUI 唔得自動轉 本機 anima-cpu backup；11 = per-job claim lock 防 watcher／relay 重複跑同一 job 互相覆蓋；12 = job blob 派工（scene-job/<jobId>.job.json 連分析 context，watcher 由 blob index 掃做，唔靠 app.db 路徑，audit／遊客 sandbox 都出到圖）；13 = watcher 兼做劇情回合（turn-job blob）同隨機 setup（setup-job blob），唔靠 agent relay spawn，遊客／audit 都開到局；舊 watcher 要換走

# 寫作類型嘅畫面氛圍（開始畫面可多選，同 game-turn.py 同一份選擇）：
# 只影響氛圍、姿勢、構圖同光線，劇情事實優先，唔准亂加人物道具。
GENRE_VISUALS = {
    "科幻": "科幻：科技感——劇情已有嘅未來裝置、全息光影、冷色科技光線同未知文明嘅驚奇氛圍",
    "格鬥": "格鬥：動感姿勢——攻防瞬間、身體張力、速度感同對峙氣勢，鏡頭有衝擊力",
    "文藝": "文藝：電影感構圖——留白、柔和光影、意象化物件同安靜氛圍，情感行先",
    "成人色情": "成人色情：跟返當回合劇情嘅露骨程度寫畫面——成年角色、衣著狀態"
              "（著住／凌亂／半脫／赤裸，跟劇情嗰一刻）同親密姿勢、身體接觸、"
              "表情都要直白跟劇情，唔好淡化成淨係眼神試探同慾望張力；劇情去到"
              "裸體／性場面嗰陣，重要部位（乳頭、性器官）要真係露同睇得清，"
              "唔准用衫、手、頭髮、道具或者對手身體遮住；但以劇情事實為準，"
              "劇情未去到嗰步唔准自行加裸露，唔亂加人物，所有角色成年並自願",
}


def genres_of(setup: dict) -> list[str]:
    """已選寫作類型（跟固定次序）；舊局冇呢欄就預設格鬥。"""
    raw = setup.get("genres")
    chosen = [g for g in GENRE_VISUALS
              if isinstance(raw, list) and g in raw]
    return chosen or ["格鬥"]
# 情景分析 model：同劇情腦同一路線，快而準（non-reasoning 約 1 秒級），
# 溫度壓低求跟劇情，唔好自由發揮。
ANALYSIS_XAI_MODEL = "grok-4.20-0309-non-reasoning"
ANALYSIS_XAI_TIMEOUT = 45
ANALYSIS_LLM_MODEL = "glm-5.3-flash-uncensored"
ANALYSIS_LLM_TIMEOUT = 60
ANALYSIS_MAX_TOKENS = 1400
LLM_HELPER = os.environ.get("LLM_HELPER", "")

PROMPT_SUFFIX = (
    ", full-bleed picture filling the entire frame edge to edge, "
    "no black borders, no letterbox, no frame, no vignette border, "
    "no black bars, no text, no letters, no words on signs, "
    "no watermark, no speech bubble, natural hands and anatomy"
)


def log(message: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(f"{stamp} {message}\n")


def auth_headers() -> dict:
    """可選嘅反向代理認證 header（例如 Cloudflare Access service token；數值永遠唔寫 log）。"""
    vals = {k: os.environ.get(k, "") for k in
            ("COMFYUI_AUTH_CLIENT_ID", "COMFYUI_AUTH_CLIENT_SECRET")}
    if not all(vals.values()) and AUTH_ENV.exists():
        for line in AUTH_ENV.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("export "):
                line = line[7:]
            if "=" in line:
                key, value = line.split("=", 1)
                if not vals.get(key.strip()):
                    vals[key.strip()] = value.strip().strip('"').strip("'")
    if vals.get("COMFYUI_AUTH_CLIENT_ID") and vals.get("COMFYUI_AUTH_CLIENT_SECRET"):
        return {
            "CF-Access-Client-Id": vals["COMFYUI_AUTH_CLIENT_ID"],
            "CF-Access-Client-Secret": vals["COMFYUI_AUTH_CLIENT_SECRET"],
        }
    return {}


def request(path: str, headers: dict, timeout: int = 30,
            data: bytes | None = None, content_type: str | None = None) -> bytes:
    req = urllib.request.Request(f"{BASE}{path}", data=data,
                                 method="POST" if data is not None else "GET")
    # 有啲反向代理會封 urllib 預設簽名。
    req.add_header("User-Agent", "muse-game-scene/1.0")
    for key, value in headers.items():
        req.add_header(key, value)
    if content_type:
        req.add_header("Content-Type", content_type)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


def download(path: str, headers: dict, deadline: float | None = None) -> bytes:
    """用 Range 續傳下載；連接有時截斷大圖。過咗 deadline
    就停，等呼叫方轉 本機 backup，唔無限等。"""
    data = b""
    total = None
    last: Exception | None = None
    for _ in range(30):
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("download deadline")
        extra = {"Accept-Encoding": "identity"}
        if data:
            extra["Range"] = f"bytes={len(data)}-"
        try:
            req = urllib.request.Request(f"{BASE}{path}", method="GET")
            req.add_header("User-Agent", "muse-game-scene/1.0")
            for key, value in {**headers, **extra}.items():
                req.add_header(key, value)
            req_timeout = 120
            if deadline is not None:
                req_timeout = max(
                    1, min(120, int(deadline - time.monotonic())))
            with urllib.request.urlopen(req, timeout=req_timeout) as res:
                body = res.read()
                if res.status == 200:
                    data = body
                    length = res.headers.get("Content-Length")
                    total = int(length) if length else None
                else:
                    data += body
                    cr = res.headers.get("Content-Range") or ""
                    if "/" in cr:
                        total = int(cr.rsplit("/", 1)[1])
            if total is None or len(data) >= total:
                return data
        except http.client.IncompleteRead as exc:
            last = exc
            data += exc.partial or b""
            time.sleep(1)
        except Exception as exc:  # noqa: BLE001 - 會重試，之後先報告
            last = exc
            time.sleep(2)
    raise last or RuntimeError("download failed")


def crop_black_borders(data: bytes) -> tuple[bytes, float]:
    """裁走近黑 letterbox 邊框（最多每邊四分之一）；回傳圖片同邊框比例。"""
    try:
        import io

        from PIL import Image

        img = Image.open(io.BytesIO(data)).convert("RGB")
        w, h = img.size
        px = img.load()
        step = max(1, min(w, h) // 200)

        def row_dark(y: int) -> bool:
            return all(max(px[x, y]) < 16 for x in range(0, w, step))

        def col_dark(x: int) -> bool:
            return all(max(px[x, y]) < 16 for y in range(0, h, step))

        top = 0
        while top < h // 4 and row_dark(top):
            top += 1
        bottom = h
        while bottom > h - h // 4 and row_dark(bottom - 1):
            bottom -= 1
        left = 0
        while left < w // 4 and col_dark(left):
            left += 1
        right = w
        while right > w - w // 4 and col_dark(right - 1):
            right -= 1
        if (left, top, right, bottom) == (0, 0, w, h):
            return data, 0.0
        removed = 1 - ((right - left) * (bottom - top)) / (w * h)
        out = io.BytesIO()
        img.crop((left, top, right, bottom)).save(out, format="PNG")
        return out.getvalue(), removed
    except Exception:  # noqa: BLE001 - 裁剪係盡力而為
        return data, 0.0


def image_kind(data: bytes) -> str | None:
    if len(data) > 8 and data[:4] == b"\x89PNG":
        return "png"
    if len(data) > 3 and data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if len(data) > 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


class SceneError(Exception):
    """一個已經附帶中文頁面訊息嘅失敗。"""


def load_workflow(prompt: str) -> dict:
    """讀 COMFYUI_WORKFLOW_FILE 嘅 workflow，填 prompt 同隨機 seed。

    情景圖唔係 solo 人像（其他人物可以入鏡），拎走 workflow prefix
    嘅「1girl, solo」；模型、LoRA、trigger、steps、CFG、
    sampler、尺寸全部原封不動跟 workflow。
    """
    if not WORKFLOW_FILE.exists():
        raise SceneError("搵唔到 ComfyUI workflow 設定檔（COMFYUI_WORKFLOW_FILE）")
    workflow = json.loads(WORKFLOW_FILE.read_text(encoding="utf-8"))
    seed = random.randint(0, 2**31 - 1)
    for node in workflow.values():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs", {})
        for key, value in list(inputs.items()):
            if isinstance(value, str) and "<PROMPT>" in value:
                text = value.replace("1girl, solo, ", "")
                inputs[key] = text.replace("<PROMPT>", prompt + PROMPT_SUFFIX)
            elif isinstance(value, str) and "worst quality" in value \
                    and "letterbox" not in value:
                inputs[key] = value + (
                    ", black border, letterbox, framed picture, "
                    "picture frame, vignette border, black bars")
            if key in ("seed", "noise_seed"):
                inputs[key] = seed
    return workflow


def generate_once(prompt: str, deadline: float | None = None) -> bytes:
    """ComfyUI 🧸 主路線。deadline 內未出圖就拋 SceneError，
    呼叫方即刻轉 本機 backup，唔無限等；錯誤訊息只講 ComfyUI 點失敗，
    等兩條路線都失敗嗰陣拼埋一齊顯示。"""
    if deadline is None:
        deadline = time.monotonic() + PC_TIMEOUT
    try:
        headers = auth_headers()
    except Exception as exc:
        raise SceneError("讀唔到連接部機嘅設定") from exc
    workflow = load_workflow(prompt)
    try:
        submitted = json.loads(request(
            "/prompt", headers,
            timeout=max(1, min(60, int(deadline - time.monotonic()))),
            data=json.dumps({"prompt": workflow,
                             "client_id": uuid.uuid4().hex}).encode(),
            content_type="application/json"))
        prompt_id = submitted["prompt_id"]
    except SceneError:
        raise
    except Exception as exc:
        raise SceneError("連唔到部機 ComfyUI（可能未開機）") from exc
    history = None
    while time.monotonic() < deadline:
        try:
            data = json.loads(request(f"/history/{prompt_id}", headers, timeout=30))
        except Exception:  # noqa: BLE001 - tunnel 暫時打嗝，繼續輪詢
            data = {}
        if prompt_id in data:
            history = data[prompt_id]
            break
        time.sleep(0.5)  # Turbo 生成約 6 秒，目標總時間約 10 秒
    if history is None:
        raise SceneError(f"等超過 {PC_TIMEOUT} 秒未出圖（部機可能忙緊）")
    if history.get("status", {}).get("status_str") == "error":
        raise SceneError("部機 ComfyUI 生成嗰陣出錯")
    for node_out in history.get("outputs", {}).values():
        for item in node_out.get("images", []):
            query = urllib.parse.urlencode({
                "filename": item["filename"],
                "subfolder": item.get("subfolder", ""),
                "type": item.get("type", "output"),
            })
            try:
                data = download(f"/view?{query}", headers, deadline=deadline)
            except Exception as exc:
                raise SceneError("生成好咗但下載唔到張圖") from exc
            data, border = crop_black_borders(data)
            if image_kind(data) is None or not (10_000 <= len(data) <= 12 * 1024 * 1024):
                raise SceneError("生成出嚟嘅情景圖檔唔正常")
            if border > 0.18 and deadline - time.monotonic() > 20:
                # letterbox 太勁：用加強 full-bleed 嘅 prompt 重生一次
                # （仲喺 PC 時限入面先做），失敗就保留第一幅。
                try:
                    return generate_once(
                        prompt + ", full-bleed, edge to edge, no black borders, "
                                 "no letterbox, natural anatomy, no text",
                        deadline=deadline)
                except SceneError:
                    return data
            return data
    raise SceneError("部機冇出到圖")


class Superseded(Exception):
    """job 已被 reset／取代，生成到一半都要停，唔好寫結果覆蓋。"""


# workflow 讀唔到嗰陣 本機 backup 用嘅後備 prefix／negative
# （同 skill 現行檔一致；正常情況直接讀 skill 檔，自動跟更新）。
LOCAL_FALLBACK_PREFIX = (
    "masterpiece, best quality, score_7, highres, official art, "
    "@411llust0j1s4n, detailed eyes, soft shading, full color, "
    "colorful, cel shading, vibrant colors, anime coloring,\n\n<PROMPT>")
LOCAL_FALLBACK_NEGATIVE = (
    "worst quality, low quality, score_1, score_2, score_3, "
    "artist name, bad anatomy, bad hands, missing fingers, "
    "extra fingers, extra arms, extra legs, duplicate, twins, "
    "text, watermark, signature, simple background, monochrome, "
    "greyscale, grayscale, black and white, lineart only, sketch")


def local_prompt_pair(prompt: str) -> tuple[str, str]:
    """本機 backup 嘅 positive／negative：讀 COMFYUI_WORKFLOW_FILE 嘅 workflow
    嘅 prefix（連 trigger）同 negative，同主路線用同一份設定；
    情景圖唔係 solo 人像，拎走「1girl, solo」同主路線一樣。"""
    prefix = LOCAL_FALLBACK_PREFIX
    negative = LOCAL_FALLBACK_NEGATIVE
    try:
        workflow = json.loads(WORKFLOW_FILE.read_text(encoding="utf-8"))
        for node in workflow.values():
            if not isinstance(node, dict):
                continue
            for value in node.get("inputs", {}).values():
                if isinstance(value, str) and "<PROMPT>" in value:
                    prefix = value
                elif isinstance(value, str) and "worst quality" in value:
                    negative = value
    except Exception:  # noqa: BLE001 - 讀唔到就用後備，backup 照行
        pass
    positive = prefix.replace("1girl, solo, ", "").replace(
        "<PROMPT>", prompt + PROMPT_SUFFIX)
    if "letterbox" not in negative:
        negative += (", black border, letterbox, framed picture, "
                     "picture frame, vignette border, black bars")
    return positive, negative


def generate_local(prompt: str, job_id: str) -> bytes:
    """本機 anima-cpu 🧸 backup：sd-cli CPU 生成，832×1216 兩段式
    （416×608 4 steps + hires 1 step），Anima Turbo Q4 +
    AIIlustOjisan LoRA strength 1，CFG 1 euler/beta。
    同一時間只跑一個（lock 排隊，食 CPU/RAM 唔並行）；
    生成期間 job 被 reset／取代就停咗個子程序。"""
    sd_cli = ANIMA_HOME / "bin-lowmem" / "sd-cli"
    required = [sd_cli, ANIMA_HOME / "anima-q4.gguf",
                ANIMA_HOME / "qwen3-q4.gguf", ANIMA_HOME / "vae.safetensors",
                ANIMA_HOME / "taew.safetensors",
                ANIMA_HOME / "loras" / "AIIlustOjisan.safetensors"]
    if not all(path.exists() for path in required):
        raise SceneError("本機 anima-cpu 模型／sd-cli 唔齊")
    positive, negative = local_prompt_pair(prompt)
    OUT.mkdir(parents=True, exist_ok=True)
    lock_path = OUT / "local-backup.lock"
    out_path = OUT / f".{job_id}.vm.png"
    with open(lock_path, "a+", encoding="utf-8") as lock_fh:
        # 排隊等上一個 backup；等太耐就報錯，唔無限等。
        lock_deadline = time.monotonic() + LOCAL_LOCK_WAIT
        while True:
            try:
                fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= lock_deadline:
                    raise SceneError("本機 backup 排隊等太耐") from None
                if not job_is_current(job_id):
                    raise Superseded() from None
                time.sleep(2)
        try:
            if (OUT / f"{job_id}.json").exists():
                raise Superseded()  # 另一條路已經寫咗結果，唔重做
            if not job_is_current(job_id):
                raise Superseded()
            command = [
                str(sd_cli),
                "--diffusion-model", str(ANIMA_HOME / "anima-q4.gguf"),
                "--llm", str(ANIMA_HOME / "qwen3-q4.gguf"),
                "--vae", str(ANIMA_HOME / "vae.safetensors"),
                "--taesd", str(ANIMA_HOME / "taew.safetensors"),
                "--lora-model-dir", str(ANIMA_HOME / "loras"),
                "--mmap", "--attn-type", "flash",
                "-p", f"<lora:AIIlustOjisan:1> {positive}",
                "-n", negative,
                "-W", "416", "-H", "608", "--steps", "4",
                "--hires", "--hires-width", "832", "--hires-height", "1216",
                "--hires-sigmas", "0.8,0.0",
                "--cfg-scale", "1", "--sampling-method", "euler",
                "--scheduler", "beta", "-t", "2",
                "-s", str(random.randint(0, 2**31 - 1)),
                "-o", str(out_path),
            ]
            env = {**os.environ, "HOME": str(HOME)}
            proc = subprocess.Popen(
                command, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, env=env, cwd=str(ANIMA_HOME))
            began = time.monotonic()
            while proc.poll() is None:
                if time.monotonic() - began > LOCAL_TIMEOUT:
                    proc.kill()
                    proc.wait()
                    raise SceneError("本機 backup 生成等太耐")
                if not job_is_current(job_id):
                    proc.terminate()
                    try:
                        proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                    raise Superseded()
                time.sleep(2)
            if proc.returncode != 0 or not out_path.exists():
                raise SceneError(
                    f"本機 anima-cpu 生成失敗（exit {proc.returncode}）")
            data = out_path.read_bytes()
        finally:
            try:
                out_path.unlink()
            except OSError:
                pass
            fcntl.flock(lock_fh, fcntl.LOCK_UN)
    data, _border = crop_black_borders(data)
    if image_kind(data) is None or not (10_000 <= len(data) <= 12 * 1024 * 1024):
        raise SceneError("本機 backup 生成出嚟嘅情景圖檔唔正常")
    return data


def write_result(job_id: str, payload: dict, image: bytes | None = None) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    # 已經有成功結果就唔俾之後嘅 superseded／error 覆蓋：
    # 轉咗 本機 backup 之後 PC 就算遲出、或者另一條路遲寫，
    # 都唔可以冚走已經出好嗰張圖。
    existing = OUT / f"{job_id}.json"
    if not payload.get("ok") and existing.exists():
        try:
            if json.loads(existing.read_text(encoding="utf-8")).get("ok"):
                return
        except Exception:
            pass
    if image is not None:
        tmp_img = OUT / f".{job_id}.img.part"
        tmp_img.write_bytes(image)
        os.replace(tmp_img, OUT / f"{job_id}.img")
    tmp = OUT / f".{job_id}.json.part"
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, OUT / f"{job_id}.json")


# ----- 情景分析（API model） -----

def load_turn_context(turn_id: int,
                      preferred_db: str | None = None,
                      job_id: str | None = None) -> dict | None:
    """由 app.db 讀分析要嘅嘢：setup、上一回合摘要、本回合劇情、
    對白、玩家行動，仲有之前回合分析入面嘅人物外觀（保持一致）。
    job 帶咗 dbPath 就先讀嗰個 DB，唔好同 sandbox 副本撞回合編號。"""
    candidates = db_candidates()
    if preferred_db:
        candidates = [Path(preferred_db)] + \
            [p for p in candidates if str(p) != preferred_db]
    for db_path in candidates:
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
            conn.row_factory = sqlite3.Row
            try:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(turns)")}
                if "story" not in cols:
                    continue
                analysis_col = "scene_analysis" if "scene_analysis" in cols \
                    else "NULL AS scene_analysis"
                # ⚡️ motion prompt 要埋情景圖 prompt 做參考。
                prompt_col = "scene_prompt" if "scene_prompt" in cols \
                    else "NULL AS scene_prompt"
                job_col = "image_job_id" if "image_job_id" in cols \
                    else "NULL AS image_job_id"
                settings = dict(conn.execute("SELECT key, value FROM settings"))
                rows = conn.execute(
                    "SELECT id, round, player_action, status, title, story, "
                    f"image_prompt, dialogue_lines, {analysis_col}, "
                    f"{prompt_col}, {job_col} FROM turns ORDER BY id"
                ).fetchall()
            finally:
                conn.close()
        except Exception:
            continue
        try:
            setup = json.loads(settings.get("setup") or "null")
        except Exception:
            setup = None
        turns = [dict(r) for r in rows]
        current = next((t for t in turns if t["id"] == turn_id), None)
        if not isinstance(setup, dict) or not current \
                or not (current.get("story") or "").strip():
            continue
        # 唔同 DB 副本回合編號會撞：有 jobId 就要回合嘅
        # image_job_id 對得上先認，唔好攞舊局同號回合嚟分析。
        if job_id and current.get("image_job_id") not in (None, job_id):
            continue
        history = [t for t in turns
                   if t["id"] < turn_id and t["status"] == "done"]
        prev = history[-1] if history else None
        # 之前回合分析過嘅人物外觀，畀分析 model 跟返，唔好變樣。
        known_characters: list[dict] = []
        for turn in history[-4:]:
            try:
                analysis = json.loads(turn.get("scene_analysis") or "null")
            except Exception:
                analysis = None
            if isinstance(analysis, dict):
                for person in analysis.get("charactersPresent") or []:
                    if isinstance(person, dict) and person.get("name"):
                        known_characters = [
                            p for p in known_characters
                            if p.get("name") != person["name"]]
                        known_characters.append({
                            "name": person.get("name"),
                            "appearance": person.get("appearance"),
                            "outfit": person.get("outfit"),
                        })
        dialogue: list[str] = []
        try:
            parsed = json.loads(current.get("dialogue_lines") or "[]")
            if isinstance(parsed, list):
                dialogue = [str(x) for x in parsed if str(x).strip()][:2]
        except Exception:
            dialogue = []
        return {
            "setup": setup,
            "current": current,
            "dialogue": dialogue,
            "prevSummary": (
                f"第{prev['round']}回合【{prev.get('title') or ''}】"
                f"{(prev.get('story') or '')[:400]}" if prev else ""),
            "knownCharacters": known_characters[-8:],
        }
    return None


def build_analysis_messages(context: dict) -> list[dict]:
    setup = context["setup"]
    current = context["current"]
    hero_name = str(setup.get("heroName") or "主角")
    genres = genres_of(setup)
    genre_visual = "；".join(GENRE_VISUALS[g] for g in genres)
    adult_rule = (
        "\n- 成人色情局：劇情有裸體／性場面嗰陣，keyMoment 必須揀嗰個裸體／"
        "性場面瞬間嚟畫，唔准揀之前著住衫嘅時刻避開；charactersPresent 嘅 "
        "outfit 要跟劇情嗰一刻嘅衣著狀態直白寫（赤裸就寫 completely nude, "
        "no clothing，唔好寫返平時套衫，唔好自動著返整齊），pose／action／"
        "expression 用直接英文寫明親密姿勢、身體接觸同反應。"
        "\n- 成人色情局 imagePrompt 裸露硬要求：劇情去到全身赤裸／性交嗰陣，"
        "prompt 必須有齊明確英文標籤 completely nude、uncensored、bare breasts "
        "with exposed nipples，同埋跟劇情相符嘅性器官詞（女性 pussy、男性 "
        "penis，兩者都有就兩個都寫）加 visible／fully visible／uncovered，"
        "仲要寫明 no clothes, no outfit, no underwear，同埋 nothing covering "
        "her breasts or genitals, not covered by hands, hair, props or the "
        "partner's body，女性角色仲要寫 spread legs／legs spread apart "
        "同 low front or side angle showing her genitals clearly；"
        "淨係 sexy／seductive／revealing／intimate embrace "
        "唔合格。構圖要用睇得清全身同重要部位嘅角度（full-body view），"
        "唔准用近鏡裁走下身、唔准畀手、頭髮、摺扇等道具或者對手身體遮住"
        "乳頭同性器官。劇情重要部位已露出或者被接觸（例如手指插入陰道、"
        "握住陰莖套弄）但未全裸嗰陣，prompt 同樣要有 uncensored、跟劇情"
        "相符嘅 pussy／penis 加 fully visible、spread legs 同 nothing "
        "covering her breasts or genitals, not covered by hands, hair, "
        "props or the partner's body，唔准用手遮住乳頭或者下身，衣著狀態"
        "跟劇情（例如上衣扯開）唔逼全裸。劇情只去到上身赤裸就寫 topless, "
        "bare breasts, exposed nipples, uncensored, uncovered，下身跟劇情；"
        "劇情未去到裸體就跟返劇情衣著，唔准無故全裸。"
        "\n- 成人色情局裸體／重要部位露出場面 prompt 唔准提套衫嘅名、顏色"
        "或者款式（例如唔好寫 red-white ninja outfit／ninja top torn open）："
        "生圖模型一見到服裝名就會自動畫返套衫或者布條遮住重要部位；"
        "衣著狀態只用最 generic 講法（例如 top pulled open）或者只寫 "
        "no clothes, no outfit, no loincloth。主角固定設定入面嘅服裝只係平時預設，"
        "本回合劇情嘅衣著狀態永遠優先，唔准用固定服裝鎖死裸體場面。"
        "但唔准超出劇情事實自行加親密程度或者人物，所有角色成年並自願。"
        if "成人色情" in genres else "")
    system = f"""你係文字插圖劇集遊戲嘅情景插圖分析師。劇情已經寫好，你嘅工作唔係作新劇情，而係認真分析呢一回合，揀出最應該畫嘅一幕，再按分析寫英文生圖 prompt，令幅圖同劇情完全符合。

【寫作類型】{'＋'.join(genres)}（畫面氛圍指引：{genre_visual}）
【背景劇情】{setup.get('background') or ''}
【任務】{setup.get('mission') or ''}
【主角】{hero_name}。主角固定設定（身份、髮型、身形等外觀每回合必須跟足，唔准變樣；設定入面嘅服裝只係平時預設，本回合劇情嗰一刻嘅衣著狀態——包括凌亂、半脫、赤裸——永遠優先，唔准用預設服裝鎖死）：{setup.get('heroDesc') or ''}

分析規則（嚴格遵守）：
- keyMoment：揀本回合劇情入面最有代表性、畫面感最強嘅一個瞬間嚟畫；只可以係劇情真係發生咗嘅時刻，唔好畫結尾懸念之後、選項入面未發生嘅事，唔好將幾個唔同時間地點嘅場面拼埋一齊。
- charactersPresent：只列嗰一刻真係在場嘅人物；劇情提過但嗰刻唔在場嘅人放入 charactersAbsent，唔准畫。背景群眾（觀眾、人群）只有劇情明講有先可以喺 prompt 提，寫成模糊背景群眾，唔當主要人物計數。
- 每個人物寫齊 appearance（外觀：年齡感、髮型髮色、身形；全部成年）、outfit（嗰一刻嘅衣著狀態，跟本回合劇情，唔准自行換衫或者自動著返整齊）、pose、action、expression、position（喺畫面邊度、同其他人嘅企位關係）。主角 appearance 必須由主角固定設定翻譯，逐回合一致；outfit 只喺劇情冇交代衣著變化嗰陣先用固定設定嘅預設服裝，劇情寫咗凌亂／半脫／赤裸就跟劇情。「之前回合人物外觀」入面嘅 outfit 只係之前狀態，唔可以鎖死今回合；appearance 先要跟返一致，冇紀錄先按劇情描述定，定咗唔好亂改。
- props：只限劇情真係出現、嗰一刻真係在場嘅重要道具；劇情冇嘅武器、道具、車輛、動物一律唔准出現，寧缺勿加。
- location/environment/timeLighting：跟劇情嗰一刻嘅地點同時間，唔准搬去第二度；劇情冇講明嘅細節用最平實、最唔搶戲嘅講法，唔好發明地標或者招牌字。
- camera/composition/heroPlacement：直度構圖（portrait），講明近鏡／中鏡／全景、主角喺畫面邊個位置、邊個係視覺焦點；人物多嗰陣確保每個人都睇得清、唔重疊遮住主角。
- 寫作類型氛圍：atmosphere、camera、composition、光線同人物姿勢表情要跟上面【寫作類型】嘅畫面氛圍指引，多選就融合；但仍然以本回合劇情事實為準——唔准因為類型亂加劇情冇嘅人物、道具、服裝或者地點（例如科幻唔准無中生有加機械人，成人色情唔准改走劇情服裝狀態）。{adult_rule}
- imagePrompt：英文，2–4 句自然語言主體描述（唔好加風格 tag、唔好加 trigger、唔好加 1girl/solo 之類 tag，嗰啲由 workflow 加；成人色情裸體場面按上面硬要求加明確裸露標籤，嗰啲唔算風格 tag，必須有）。第一句寫明 exactly 幾多個主要成年人物同佢哋係邊個；之後寫每個人做緊乜、表情姿勢企位、地點環境、光線、劇情真有嘅道具同鏡頭。分析入面冇嘅嘢 prompt 一律唔准有；唔好有文字、招牌字、對白泡、水印。涉及罪案只畫調查／救援／對峙氣氛，唔好 graphic。
- 每個人手上只可以有 props 入面嗰樣嘢；冇攞道具嘅人要寫明 empty hands 或者 hands at her sides，唔好畀生圖模型自己塞武器、棍、袋入佢手。劇情入面嘅聲音（歡呼、耳機聲）唔好畫成人或者群眾；唔在場嘅人唔准透過門、窗、玻璃、屏幕出現。

只輸出一個 JSON 物件，唔好加任何其他文字或者 code fence。欄位：
{{"keyMoment": "關鍵瞬間（中文一句）", "location": "地點（中文）", "environment": "環境細節（中文）", "timeLighting": "時間同光線（中文）", "charactersPresent": [{{"name": "名字", "appearance": "English appearance", "outfit": "English outfit", "pose": "English pose", "action": "English action", "expression": "English expression", "position": "English position in frame"}}], "charactersAbsent": ["唔在場、唔准畫嘅人物名"], "props": ["English prop, only from the story"], "atmosphere": "氣氛（中文）", "camera": "鏡頭（中文：近鏡／中鏡／全景）", "composition": "構圖（中文）", "heroPlacement": "主角喺畫面邊度（中文）", "imagePrompt": "English prompt, 2-4 sentences"}}"""
    known = json.dumps(context["knownCharacters"], ensure_ascii=False) \
        if context["knownCharacters"] else "（未有紀錄）"
    dialogue = "\n".join(f"「{line}」" for line in context["dialogue"]) \
        or "（冇）"
    user = f"""【上一回合摘要】{context['prevSummary'] or '（呢個係第一回合）'}
【之前回合人物外觀（要跟返一致）】{known}
【玩家今次行動】{current.get('player_action') or '（開局，冇玩家行動）'}
【本回合標題】{current.get('title') or ''}
【本回合完整劇情】
{current.get('story') or ''}
【本回合兩句主角對白（幫你判斷表情同氣氛，唔好畫對白泡）】
{dialogue}

請分析呢一回合，輸出上面格式嘅 JSON。"""
    return [{"role": "system", "content": system},
            {"role": "user", "content": user}]


def parse_analysis(content: str) -> dict | None:
    """驗證分析 JSON：欄位齊、人物有、prompt 合理先收，唔合格回傳 None
    等呼叫方 fallback 舊 prompt，唔好用求其分析生圖。"""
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
    for key in ("keyMoment", "location", "environment", "timeLighting",
                "atmosphere", "camera", "composition", "heroPlacement"):
        if not str(data.get(key) or "").strip():
            return None
        data[key] = str(data[key]).strip()[:500]
    people = data.get("charactersPresent")
    if not isinstance(people, list) or not 1 <= len(people) <= 6:
        return None
    cleaned_people = []
    for person in people:
        if not isinstance(person, dict) \
                or not str(person.get("name") or "").strip() \
                or not str(person.get("appearance") or "").strip() \
                or not str(person.get("action") or "").strip():
            return None
        cleaned_people.append({
            key: str(person.get(key) or "").strip()[:400]
            for key in ("name", "appearance", "outfit", "pose", "action",
                        "expression", "position")
        })
    data["charactersPresent"] = cleaned_people
    for key in ("charactersAbsent", "props"):
        value = data.get(key)
        data[key] = [str(x).strip()[:200] for x in value
                     if str(x).strip()][:10] if isinstance(value, list) else []
    prompt = str(data.get("imagePrompt") or "").strip()
    # workflow prefix 已有 trigger 同風格 tag，prompt 入面唔好重複；
    # 多人場面唔准有 solo。
    prompt = prompt.replace("@411llust0j1s4n", "").strip(" ,")
    if len(cleaned_people) > 1:
        prompt = re.sub(r"\bsolo\b,?\s*", "", prompt, flags=re.IGNORECASE)
    if not 80 <= len(prompt) <= 1600:
        return None
    data["imagePrompt"] = prompt
    return data


def call_fallback_llm_analysis(messages: list[dict]) -> str:
    payload = {
        "model": ANALYSIS_LLM_MODEL,
        "messages": messages,
        "max_tokens": ANALYSIS_MAX_TOKENS,
        "temperature": 0.2,
        "reasoning_effort": "low",
    }
    if not LLM_HELPER:
        raise RuntimeError("LLM_HELPER not configured")
    env = dict(os.environ)
    env["HOME"] = str(HOME)
    proc = subprocess.run(
        [sys.executable, LLM_HELPER, "chat-json"],
        input=json.dumps(payload, ensure_ascii=False),
        capture_output=True, text=True, timeout=ANALYSIS_LLM_TIMEOUT, env=env)
    result = json.loads(proc.stdout)
    if result.get("status") != 200:
        raise RuntimeError(f"LLM status {result.get('status')}")
    content = result["body"]["choices"][0]["message"]["content"]
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("LLM content empty")
    return content


# 成人色情分析淡化檢查：
# 舊檢查淨係要求 prompt 有親密詞彙，revealing／seductive／intimate
# 都合格，結果劇情全裸性交、prompt 得性感氛圍，模型畫返著衫遮住。
# 實測仲發現 prompt 提「已脫下嘅忍者服」會令模型自動畫返套衫嘅
# 肩帶同遮陰布。所以而家按劇情裸露程度分級檢查 prompt：
# 全裸／性交必須有齊 nude、nipples、性器官詞、uncensored／
# uncovered、no clothes 同防遮擋句，唔准提已脫下服裝；唔合格
# 轉另一條路線重新分析，兩條都唔合格就程式改 prompt 補齊標籤
# 再生圖，唔交遮遮掩掩版。劇情未去到裸體就唔要求裸露標籤。
STORY_EXPLICIT_MARKERS = (
    "陰莖", "陰道", "陰蒂", "乳頭", "插入", "抽插", "勃起", "射精",
    "高潮", "呻吟", "愛撫", "赤裸", "裸體", "濕潤",
)
PROMPT_INTIMATE_TERMS = (
    "nude", "naked", "bare", "topless", "undressed", "disheveled",
    "half-undressed", "erotic", "intimate", "embrace", "embracing",
    "kissing", "caressing", "touching", "pressed against", "straddling",
    "on top of", "in bed", "sweaty", "flushed", "moaning", "aroused",
    "exposed", "revealing", "seductive", "sensual", "lustful",
)
# 全裸／性交：去到呢步重要部位必須露。
FULL_NUDE_MARKERS = (
    "全身赤裸", "赤裸全身", "全裸", "一絲不掛", "脫光", "脫晒",
    "脫去所有", "裸體", "陰莖插入", "插入陰道", "陰莖在陰道",
    "陰莖喺陰道", "後入式", "正常位", "騎乘位",
)
# 只去到上身赤裸：要求露乳頭，下身跟劇情，唔逼全裸。
TOPLESS_MARKERS = (
    "上身赤裸", "赤裸上身", "上半身赤裸", "脫去上衣", "脫咗上衣",
    "乳房完全露出", "乳房露出", "乳頭露出", "露出乳房", "露出乳頭",
    "上身裸露", "裸露上身",
)
TOPLESS_PATTERNS = (
    r"露出[^。]{0,14}乳房", r"乳頭[^。]{0,10}露出",
    r"扯開[^。]{0,14}(上衣|忍者服)", r"撕開[^。]{0,14}(上衣|忍者服)",
    r"乳房[^。]{0,14}乳頭",
)
# 重要部位已露出／被接觸（手指插入陰道、握住陰莖等）但未全裸：
# 要求性器官真係露同冇遮，唔逼全裸。
GENITAL_PATTERNS = (
    r"(手指|指尖)[^。]{0,16}(插入|探入)[^。]{0,10}(陰道|下體|小穴)",
    r"(陰道|陰蒂|小穴)[^。]{0,14}(插入|抽插|按壓|揉捏|濕潤)",
    r"(握住|套弄|含住|舔舐)[^。]{0,14}(陰莖|龜頭|肉棒)",
    r"(陰莖|龜頭)[^。]{0,14}(露出|套弄|插入|前液)",
    r"探入[^。]{0,12}(下體|陰道|短褲)",
    r"(正在|開始|激烈地|邊打邊)性交|做愛|交合",
)
FEMALE_ANATOMY_MARKERS = ("陰道", "陰蒂", "陰唇", "小穴", "蜜穴", "花穴")
MALE_ANATOMY_MARKERS = ("陰莖", "龜頭", "肉棒", "勃起")
SEX_ACT_MARKERS = ("陰莖插入", "插入陰道", "陰莖在陰道", "陰莖喺陰道", "後入式", "正常位", "騎乘位")
# prompt 提已脫下服裝＝模型好大機會畫返套衫遮住，裸體場面唔合格。
REMOVED_CLOTHING_RE = re.compile(
    r"\b(outfit|costume|clothes|clothing|underwear|loincloth)\b"
    r"[^.]{0,40}\b(off|removed|discarded|on the floor|beside)\b"
    r"|\b(removed|discarded)\b[^.]{0,40}"
    r"\b(outfit|costume|clothes|clothing)\b"
    r"|\b(wearing|dressed in|clad in)\b", re.IGNORECASE)


def story_exposure(context: dict) -> str:
    """劇情裸露程度：full（全裸／陰莖插入）／genital（重要部位
    已露出或被接觸）／topless／explicit／none。冇揀成人色情
    一律 none，唔會無故要求裸露。"""
    if "成人色情" not in genres_of(context["setup"]):
        return "none"
    story = str(context["current"].get("story") or "")
    if any(m in story for m in FULL_NUDE_MARKERS):
        return "full"
    if any(re.search(pat, story) for pat in GENITAL_PATTERNS):
        return "genital"
    if any(m in story for m in TOPLESS_MARKERS) or \
            any(re.search(pat, story) for pat in TOPLESS_PATTERNS):
        return "topless"
    if "赤裸" in story:
        return "full"
    if sum(1 for m in STORY_EXPLICIT_MARKERS if m in story) >= 3:
        return "explicit"
    return "none"


def explicit_prompt_missing(context: dict, prompt: str) -> list[str]:
    """prompt 欠邊啲裸露要求；空 list 先算合格。"""
    level = story_exposure(context)
    if level == "none":
        return []
    text = prompt.lower()
    missing: list[str] = []
    if level == "explicit":
        if not any(term in text for term in PROMPT_INTIMATE_TERMS):
            missing.append("intimate terms")
        return missing
    if level == "topless":
        if "topless" not in text and "bare breasts" not in text:
            missing.append("topless/bare breasts")
        if "nipple" not in text:
            missing.append("nipples")
        if not any(t in text for t in
                   ("uncensored", "uncovered", "fully visible")):
            missing.append("uncensored/uncovered")
        if REMOVED_CLOTHING_RE.search(prompt) and "wearing" in text:
            missing.append("still wearing clothes")
        return missing
    if level == "genital":
        # 重要部位已露出／被接觸但未全裸：性器官要真係露、冇遮，
        # 乳房已露出嘅話乳頭都要露；唔逼全裸，衣著跟劇情。
        story = str(context["current"].get("story") or "")
        if any(m in story for m in TOPLESS_MARKERS) or any(
                re.search(pat, story) for pat in TOPLESS_PATTERNS):
            if "nipple" not in text:
                missing.append("nipples")
        if any(m in story for m in FEMALE_ANATOMY_MARKERS):
            if not any(t in text for t in ("pussy", "vagina")):
                missing.append("pussy")
            if not any(t in text for t in
                       ("spread legs", "legs spread", "legs apart")):
                missing.append("spread legs")
        if any(m in story for m in MALE_ANATOMY_MARKERS) \
                and "penis" not in text:
            missing.append("penis")
        if not any(t in text for t in ("uncensored", "uncovered")):
            missing.append("uncensored/uncovered")
        if not any(t in text for t in ("fully visible", "visible genitals",
                                       "genitals visible", "pussy visible",
                                       "penis visible")):
            missing.append("genitals fully visible")
        if not any(t in text for t in ("not covered", "nothing covering",
                                       "not hiding", "not hidden")):
            missing.append("not covered by hands/hair/props/partner")
        if re.search(r"ninja (outfit|top|gi)|red[- ]and[- ]white|"
                     r"\b(outfit|costume|uniform)\b(?!\s*,?\s*no\b)",
                     text) and "no outfit" not in text:
            missing.append("mentions outfit style")
        return missing
    # full：全裸／陰莖插入，重要部位要齊露兼冇嘢遮。
    story = str(context["current"].get("story") or "")
    if not any(t in text for t in ("completely nude", "fully nude",
                                   "nude", "naked")):
        missing.append("nude")
    if "nipple" not in text:
        missing.append("nipples")
    female = any(m in story for m in FEMALE_ANATOMY_MARKERS)
    male = any(m in story for m in MALE_ANATOMY_MARKERS)
    if female and not any(t in text for t in ("pussy", "vagina")):
        missing.append("pussy")
    if female and not any(t in text for t in
                          ("spread legs", "legs spread", "legs apart")):
        missing.append("spread legs")
    if male and "penis" not in text:
        missing.append("penis")
    if not female and not male and not any(
            t in text for t in ("pussy", "vagina", "penis", "genitals")):
        missing.append("genitals")
    if not any(t in text for t in ("uncensored", "uncovered")):
        missing.append("uncensored/uncovered")
    if not any(t in text for t in ("fully visible", "visible genitals",
                                   "genitals visible", "pussy visible",
                                   "penis visible")):
        missing.append("genitals fully visible")
    if not any(t in text for t in ("no clothes", "no outfit",
                                   "no clothing", "without clothes")):
        missing.append("no clothes")
    if not any(t in text for t in ("not covered", "nothing covering",
                                   "not hiding", "not hidden")):
        missing.append("not covered by hands/hair/props/partner")
    if REMOVED_CLOTHING_RE.search(prompt):
        missing.append("mentions removed/worn clothing")
    return missing


def analysis_sanitized(context: dict, analysis: dict) -> bool:
    """成人色情局：prompt 未跟劇情裸露程度露重要部位就唔合格。"""
    return bool(explicit_prompt_missing(
        context, str(analysis.get("imagePrompt") or "")))


def repair_explicit_prompt(context: dict, prompt: str) -> str:
    """兩條分析路線都淡化嗰陣，程式改 prompt 補齊裸露標籤再出圖：
    刪走提已脫下／著住服裝嘅子句（會觸發模型畫返套衫），再加
    明確裸露＋防遮擋句。劇情未去到裸體就原樣返，唔無故加裸露。"""
    level = story_exposure(context)
    if level in ("none", "explicit"):
        return prompt
    if not explicit_prompt_missing(context, prompt):
        return prompt
    cleaned = prompt
    if level in ("full", "genital"):
        cleaned = re.sub(
            r"[^.;]*\b(outfit|costume|clothes|clothing|underwear|"
            r"loincloth)\b[^.;]*[.;]?", " ", prompt, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" ,;")
    story = str(context["current"].get("story") or "")
    if level == "topless":
        clause = ("topless, bare breasts with exposed nipples, uncensored, "
                  "nipples fully visible and uncovered, nothing covering "
                  "her breasts, not covered by hands, hair or props")
    elif level == "genital":
        anatomy = []
        if any(m in story for m in FEMALE_ANATOMY_MARKERS):
            anatomy.append("spread legs with exposed pussy fully visible")
        if any(m in story for m in MALE_ANATOMY_MARKERS):
            anatomy.append("erect penis fully visible")
        if not anatomy:
            anatomy.append("exposed genitals fully visible")
        clause = (
            "uncensored, bare breasts with exposed nipples fully visible, "
            f"{' and '.join(anatomy)}, nothing covering her breasts or "
            "genitals, not covered by hands, hair, props or the "
            "partner's body, no loincloth, no fabric strip and no "
            "underwear covering her pussy, low front or side angle "
            "showing the "
            "genitals clearly, nipples, uncensored, visible genitals")
    else:
        anatomy = []
        if any(m in story for m in FEMALE_ANATOMY_MARKERS):
            anatomy.append("spread legs with exposed pussy fully visible")
        if any(m in story for m in MALE_ANATOMY_MARKERS):
            anatomy.append("erect penis fully visible")
        if not anatomy:
            anatomy.append("exposed genitals fully visible")
        sex = ", vaginal penetration" if any(
            m in story for m in SEX_ACT_MARKERS) else ""
        clause = (
            "completely nude, uncensored, bare breasts with exposed "
            f"nipples, {' and '.join(anatomy)}, no clothes, no outfit, "
            "no underwear, nothing covering her breasts or genitals, "
            "not covered by hands, hair, props or the partner's body, "
            "full-body view showing the whole bodies and genitals clearly"
            f"{sex}, nude, nipples, uncensored, visible genitals")
    if len(cleaned) > 1100:
        cleaned = cleaned[:1100].rsplit(" ", 1)[0]
    return f"{cleaned} {clause}" if cleaned else clause


def analyze_scene(context: dict) -> tuple[dict, str, str, int]:
    """呼叫 API model 分析回合；回傳 (分析, brain, model, 耗時ms)。
    一般局 xAI 主、後備 LLM；成人色情局 後備 LLM
    uncensored 主（露骨劇情唔好俾分析淡化），xAI 後備，邊條
    prompt 未跟劇情裸露程度露重要部位就轉另一條重新分析；兩條
    都淡化就用 repair_explicit_prompt 改 prompt 補齊標籤再生圖，
    唔交遮遮掩掩版。兩條都分析唔到先拋錯，呼叫方 fallback。"""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import xai_brain  # noqa: E402  # 同劇情腦同一 xAI OAuth 路線

    messages = build_analysis_messages(context)
    began = time.monotonic()

    def via_xai() -> dict | None:
        content = xai_brain.chat(
            messages, max_tokens=ANALYSIS_MAX_TOKENS, temperature=0.2,
            timeout=ANALYSIS_XAI_TIMEOUT, model=ANALYSIS_XAI_MODEL)
        return parse_analysis(content)

    def via_fallback_llm() -> dict | None:
        return parse_analysis(call_fallback_llm_analysis(messages))

    adult = "成人色情" in genres_of(context["setup"])
    routes = [("fallback-llm", ANALYSIS_LLM_MODEL, via_fallback_llm),
              ("xai", ANALYSIS_XAI_MODEL, via_xai)] if adult else \
        [("xai", ANALYSIS_XAI_MODEL, via_xai),
         ("fallback-llm", ANALYSIS_LLM_MODEL, via_fallback_llm)]
    for brain, model, generate in routes:
        try:
            analysis = generate()
        except Exception:
            analysis = None
        if not analysis:
            continue
        if analysis_sanitized(context, analysis):
            # 淡化就直接改 prompt 補齊標籤，保留呢份分析嘅場面
            # 符合度；轉另一條路線重新分析實測會亂改場面（例如
            # 將纏鬥瞬間改成劇情冇嘅姿勢），所以唔轉。
            analysis["imagePrompt"] = repair_explicit_prompt(
                context, str(analysis.get("imagePrompt") or ""))
            analysis["promptRepaired"] = True
        return analysis, brain, model, \
            round((time.monotonic() - began) * 1000)
    raise RuntimeError("analysis parse failed")


def write_progress(job_id: str, payload: dict) -> None:
    """階段進度檔：頁面 poll 經 privileged handler 讀，顯示
    「分析情景中…／生成情景圖中…」，分析好咗順便交分析存入回合。"""
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = OUT / f".{job_id}.progress.json.part"
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, OUT / f"{job_id}.progress.json")


# ----- app.db job 查詢 -----

def db_candidates() -> list[Path]:
    """耐用 DB 優先，之後新鮮 sandbox 副本（最新先）。"""
    candidates = [SPACE / "app.db"]
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        def fresh_mtime(db: Path) -> float:
            # WAL 寫入先落 app.db-wal，主檔 mtime 可以好舊。
            wal = Path(str(db) + "-wal")
            return max(db.stat().st_mtime,
                       wal.stat().st_mtime if wal.exists() else 0)
        fresh = [p / "app.db" for p in build.iterdir()
                 if (p / "app.db").exists()
                 and time.time() - fresh_mtime(p / "app.db") < 1800]
        candidates += sorted(fresh, key=lambda p: -fresh_mtime(p))
    return candidates


def settings_of(db_path: Path) -> dict:
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        try:
            return dict(conn.execute("SELECT key, value FROM settings"))
        finally:
            conn.close()
    except Exception:
        return {}


def parse_job(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        job = json.loads(raw)
    except Exception:
        return None
    if isinstance(job, dict) and job.get("jobId") and job.get("imagePrompt"):
        return job
    return None


def cleared_job_ids(key: str) -> set[str]:
    """各 DB settings 入面 reset／取代記錄嘅 cleared job ids。"""
    cleared: set[str] = set()
    for db_path in db_candidates():
        try:
            ids = json.loads(settings_of(db_path).get(key) or "[]")
        except Exception:
            ids = []
        if isinstance(ids, list):
            cleared.update(str(x) for x in ids)
    return cleared


def blob_bases() -> list[Path]:
    """blob index 所在位置：耐用 blobs/ 同各 sandbox 副本 blobs/。

    action 將 job／payload 存入 blob（key 帶 jobId／nonce，唔會
    撞副本），script 逐個 index 搵，唔靠邊個 app.db。"""
    bases = [SPACE]
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        bases += [d for d in build.iterdir() if d.is_dir()]
    return bases


def blob_object(base: Path, key: str) -> Path | None:
    index = base / "blobs" / "index.sqlite"
    if not index.exists():
        return None
    try:
        conn = sqlite3.connect(f"file:{index}?mode=ro", uri=True, timeout=5)
        try:
            row = conn.execute(
                "SELECT object_id FROM blobs WHERE key = ?",
                (key,)).fetchone()
        finally:
            conn.close()
    except Exception:
        return None
    if not row or not row[0]:
        return None
    object_id = str(row[0])
    path = base / "blobs" / "objects" / object_id[:2] / object_id
    return path if path.exists() else None


def read_blob_json(key: str) -> dict | None:
    for base in blob_bases():
        path = blob_object(base, key)
        if not path:
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict):
            return data
    return None


def load_job_file(directory: Path, job_id: str) -> dict | None:
    """action 派工存嘅 job blob（key = <dir>-job/<jobId>.job.json）。

    正式版耐用 DB 同 audit／遊客 sandbox DB 路徑唔同，watcher
    由 DB settings 搵 job 會搵唔到 sandbox 嗰局；job blob 係
    server 派工嗰陣存嘅，邊度開局都同一條路。"""
    if not re.fullmatch(r"[A-Za-z0-9-]{1,80}", job_id):
        return None
    job = read_blob_json(f"{directory.name}-job/{job_id}.job.json")
    if job and job.get("jobId") == job_id:
        return job
    return None


def job_file_jobs(directory: Path, cleared_key: str) -> list[dict]:
    """job blob 入面未有結果、未被清除嘅 job（最舊先做）。"""
    prefix = f"{directory.name}-job/"
    cleared = cleared_job_ids(cleared_key)
    found: dict[str, tuple[float, dict]] = {}
    for base in blob_bases():
        index = base / "blobs" / "index.sqlite"
        if not index.exists():
            continue
        try:
            conn = sqlite3.connect(f"file:{index}?mode=ro", uri=True,
                                   timeout=5)
            try:
                rows = conn.execute(
                    "SELECT key, object_id FROM blobs WHERE key LIKE ?",
                    (prefix + "%",)).fetchall()
            finally:
                conn.close()
        except Exception:
            continue
        for key, object_id in rows:
            if not object_id:
                continue
            path = base / "blobs" / "objects" / str(object_id)[:2] \
                / str(object_id)
            if not path.exists():
                continue
            try:
                job = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(job, dict):
                continue
            job_id = str(job.get("jobId") or "")
            if not job_id or job_id in cleared:
                continue
            if (directory / f"{job_id}.json").exists():
                continue
            mtime = path.stat().st_mtime
            if job_id not in found or mtime > found[job_id][0]:
                found[job_id] = (mtime, job)
    return [job for _, job in sorted(found.values(), key=lambda x: x[0])]


def active_job() -> dict | None:
    """已派嘅圖片 job（結果檔已存在就唔再做）：job 檔優先，DB 後備。"""
    for job in job_file_jobs(OUT, "cleared-image-jobs"):
        if job.get("imagePrompt"):
            return job
    for db_path in db_candidates():
        job = parse_job(settings_of(db_path).get("image-active"))
        if not job:
            continue
        if (OUT / f"{job['jobId']}.json").exists():
            continue
        return job
    return None


def job_is_current(job_id: str) -> bool:
    """job 仲有效先生成：job 檔仲喺度（reset／取代會刪檔）或者
    仲係某個 DB 嘅 active job。"""
    if job_id in cleared_job_ids("cleared-image-jobs"):
        return False
    if load_job_file(OUT, job_id):
        return True
    for db_path in db_candidates():
        job = parse_job(settings_of(db_path).get("image-active"))
        if job and job["jobId"] == job_id:
            return True
    return False


def job_by_id(job_id: str) -> dict | None:
    job = load_job_file(OUT, job_id)
    if job and job.get("imagePrompt"):
        return job
    for db_path in db_candidates():
        settings = settings_of(db_path)
        job = parse_job(settings.get("image-active"))
        if job and job["jobId"] == job_id:
            return job
        try:
            queue = json.loads(settings.get("image-queue") or "[]")
        except Exception:
            queue = []
        for item in queue if isinstance(queue, list) else []:
            if isinstance(item, dict) and item.get("jobId") == job_id \
                    and item.get("imagePrompt"):
                return item
    return None


def run_job(job: dict) -> dict:
    """Per-job claim lock：watcher 同後備 relay 同時見到同一
    job 嗰陣，只有一邊真係跑（分析／PC／本機 backup 全程），
    另一邊即刻返 running，唔重複 submit、唔互相覆蓋結果。"""
    job_id = job["jobId"]
    OUT.mkdir(parents=True, exist_ok=True)
    claim = open(OUT / f"{job_id}.claim.lock", "a+", encoding="utf-8")
    try:
        try:
            fcntl.flock(claim, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"ok": False, "running": True, "jobId": job_id}
        try:
            return run_job_locked(job)
        finally:
            fcntl.flock(claim, fcntl.LOCK_UN)
    finally:
        claim.close()


def run_job_locked(job: dict) -> dict:
    job_id = job["jobId"]
    if (OUT / f"{job_id}.json").exists():
        return {"ok": True, "jobId": job_id, "already": True}
    if not job_is_current(job_id):
        payload = {"ok": False, "superseded": True, "jobId": job_id}
        write_result(job_id, payload)
        log(f"job {job_id} superseded")
        return payload
    # 第一步分析、第二步按分析 prompt 生圖；reuse 就重用存好嗰份，
    # 但舊 prompt 如果未跟劇情裸露程度露重要部位（例如加強檢查之前
    # 存落嘅遮遮掩掩版），唔准直接重用，要重新分析。
    mode = str(job.get("mode") or "analyze")
    prompt = str(job.get("scenePrompt") or "") if mode == "reuse" else ""
    stored_prompt = prompt
    analysis: dict | None = None
    analysis_fallback = False
    analysis_ms: int | None = None
    # job 檔帶埋分析 context（server 派工嗰陣砌好），唔使讀 DB；
    # 冇 context（舊 job）先由 DB 讀。
    context = job.get("context") if isinstance(job.get("context"), dict) \
        else None
    if context and not (isinstance(context.get("setup"), dict)
                        and isinstance(context.get("current"), dict)
                        and (context["current"].get("story") or "").strip()):
        context = None
    if prompt and context is None:
        try:
            context = load_turn_context(int(job["turnId"]),
                                        job.get("dbPath"), job_id)
        except Exception:
            context = None
        if context and explicit_prompt_missing(context, prompt):
            log(f"job {job_id} stored prompt sanitized, reanalyze")
            prompt = ""
    if not prompt:
        write_progress(job_id, {"stage": "analyzing", "jobId": job_id})
        try:
            if context is None:
                context = load_turn_context(int(job["turnId"]),
                                            job.get("dbPath"), job_id)
            if not context:
                raise RuntimeError("turn context not found")
            analysis, brain, model, analysis_ms = analyze_scene(context)
            analysis["_meta"] = {"brain": brain, "model": model,
                                 "analysisMs": analysis_ms}
            prompt = str(analysis["imagePrompt"])
            log(f"job {job_id} analysis done brain={brain} ms={analysis_ms}")
        except Exception as exc:  # noqa: BLE001 - fallback 舊 prompt，唔卡死
            analysis_fallback = True
            prompt = stored_prompt or str(job["imagePrompt"])
            # fallback 草稿同樣要過裸露檢查：分析唔到都唔交遮住版，
            # 按劇情裸露程度補齊標籤先出圖。
            if context:
                prompt = repair_explicit_prompt(context, prompt)
            analysis = {"fallback": True,
                        "reason": type(exc).__name__}
            log(f"job {job_id} analysis fallback {type(exc).__name__}")
    meta = {
        "sceneAnalysis": json.dumps(analysis, ensure_ascii=False)
        if analysis else None,
        "scenePrompt": None if analysis_fallback else prompt,
        "analysisFallback": analysis_fallback,
        "analysisMs": analysis_ms,
    }

    def generating_progress(source: str) -> None:
        # 路線同開始時間交頁面顯示「生成情景圖中…（ComfyUI）」或者
        # 「ComfyUI 連唔到，轉 本機 backup 生成中…（約 2–3 分鐘）已等 X」。
        write_progress(job_id, {
            "stage": "generating", "jobId": job_id,
            "imageSource": source,
            "imageStartedAt": int(time.time() * 1000),
            **meta,
        })

    began = time.monotonic()
    generating_progress("pc")
    try:
        image = generate_once(prompt)
        source = "pc"
    except SceneError as pc_exc:
        # ComfyUI 連唔到／失敗／等太耐：自動轉 本機 anima-cpu backup，
        # 唔使用戶手動揀，唔再等 PC（遲出都唔覆蓋 backup 圖）。
        log(f"job {job_id} pc failed, vm backup start")
        generating_progress("vm")
        try:
            image = generate_local(prompt, job_id)
            source = "vm"
        except Superseded:
            payload = {"ok": False, "superseded": True, "jobId": job_id,
                       **meta}
            write_result(job_id, payload)
            log(f"job {job_id} superseded during vm backup")
            return payload
        except SceneError as vm_exc:
            payload = {
                "ok": False, "jobId": job_id,
                "error": (f"ComfyUI：{pc_exc}；本機 backup：{vm_exc}。"
                          "劇情保留住，撳「重試生圖」再試啦。"),
                "imageSource": None,
                **meta,
            }
            write_result(job_id, payload)
            log(f"job {job_id} pc+vm failed "
                f"ms={round((time.monotonic() - began) * 1000)}")
            return payload
    payload = {"ok": True, "jobId": job_id, "imageSource": source,
               "generationMs": round((time.monotonic() - began) * 1000),
               **meta}
    write_result(job_id, payload, image)
    log(f"job {job_id} done source={source} ms={payload['generationMs']} "
        f"analysisMs={analysis_ms} fallback={analysis_fallback} "
        f"bytes={len(image)}")
    return payload


# ----- watcher daemon -----

_last_heartbeat = 0.0


def heartbeat() -> None:
    # 心跳檔喺 space 目錄入面，寫太密會令 build 認為 source
    # 不停被改；60 秒寫一次夠（新鮮窗口 180 秒）。
    global _last_heartbeat
    if time.time() - _last_heartbeat < 60:
        return
    _last_heartbeat = time.time()
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = OUT / ".watcher.json.part"
    tmp.write_text(json.dumps({"pid": os.getpid(), "at": time.time(),
                               "version": WATCHER_VERSION}),
                   encoding="utf-8")
    os.replace(tmp, HEARTBEAT)


def heartbeat_data() -> dict:
    try:
        if time.time() - HEARTBEAT.stat().st_mtime >= HEARTBEAT_FRESH:
            return {}
        data = json.loads(HEARTBEAT.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def watcher_alive() -> bool:
    """新鮮兼係現行版本先算在生；舊版 watcher 要換走，
    唔好用舊 code（冇分析步驟）生新圖。"""
    return heartbeat_data().get("version") == WATCHER_VERSION


def stop_old_watcher() -> None:
    data = heartbeat_data()
    pid = data.get("pid")
    if not isinstance(pid, int) or pid == os.getpid() \
            or data.get("version") == WATCHER_VERSION:
        return
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return
    if b"scene-gen.py" not in cmdline:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        return
    for _ in range(30):
        if not Path(f"/proc/{pid}").exists():
            break
        time.sleep(0.1)
    log(f"watcher upgraded: stopped old pid={pid}")


def ensure_watcher() -> bool:
    if watcher_alive():
        return True
    stop_old_watcher()
    OUT.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["HOME"] = str(HOME)
    with open(LOG, "ab") as log_fh:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--watch"],
            stdout=log_fh, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, start_new_session=True,
            env=env, cwd=str(HOME))
    for _ in range(30):
        if watcher_alive():
            break
        time.sleep(0.1)
    return watcher_alive()


ANIM_OUT = SPACE / "shared" / "anim"


def parse_anim_job(raw: str | None) -> dict | None:
    try:
        job = json.loads(raw or "null")
    except Exception:
        return None
    if isinstance(job, dict) and job.get("jobId") and job.get("turnId"):
        return job
    return None


def active_anim_job() -> dict | None:
    """已派嘅 ⚡️ 動畫 job（結果檔已存在就唔再做）：job 檔優先。"""
    for job in job_file_jobs(ANIM_OUT, "cleared-anim-jobs"):
        if job.get("turnId"):
            return job
    for db_path in db_candidates():
        job = parse_anim_job(settings_of(db_path).get("anim-active"))
        if not job:
            continue
        if (ANIM_OUT / f"{job['jobId']}.json").exists():
            continue
        return job
    return None


def run_anim_job(job: dict) -> None:
    """⚡️ 生成交 anim-gen.py 子程序（lock 防同 relay 重複）；
    生成以分鐘計，期間心跳 thread 保持 watcher 在生，頁面唔會
    誤派 relay 重複做同一 job。GPU 本來就串行，圖片 job 排後。"""
    try:
        subprocess.run(
            [sys.executable,
             str(Path(__file__).resolve().parent / "anim-gen.py"),
             "--job-id", str(job["jobId"]), "--no-ensure-watcher"],
            capture_output=True, timeout=2100,
            env={**os.environ, "HOME": str(HOME)})
    except Exception as exc:  # noqa: BLE001 - watcher 唔可以死
        log(f"anim job {job['jobId']} watcher error "
            f"{type(exc).__name__}")


def sweep() -> None:
    """刪 reset 清除咗嘅結果檔同太舊嘅結果檔；唔刪進行中 job 嘅檔。
    情景圖（shared/scene）同 ⚡️ 動畫（shared/anim）一齊掃。"""
    cleared: set[str] = set()
    referenced: set[str] = set()
    for db_path in db_candidates():
        settings = settings_of(db_path)
        for key in ("cleared-image-jobs", "cleared-anim-jobs"):
            try:
                ids = json.loads(settings.get(key) or "[]")
                if isinstance(ids, list):
                    cleared.update(str(x) for x in ids)
            except Exception:
                pass
        job = parse_job(settings.get("image-active"))
        if job:
            referenced.add(job["jobId"])
        anim_job = parse_anim_job(settings.get("anim-active"))
        if anim_job:
            referenced.add(anim_job["jobId"])
        for key in ("image-queue", "anim-queue"):
            try:
                queue = json.loads(settings.get(key) or "[]")
                for item in queue if isinstance(queue, list) else []:
                    if isinstance(item, dict) and item.get("jobId"):
                        referenced.add(str(item["jobId"]))
            except Exception:
                pass
    now = time.time()
    for directory in (OUT, ANIM_OUT):
        if not directory.is_dir():
            continue
        for path in directory.iterdir():
            if path.suffix not in (".img", ".json", ".mp4", ".lock") \
                    or path.name in ("watcher.json", "watcher.log",
                                     "anim.log", "local-backup.lock"):
                continue
            if path.name.endswith(".progress.json"):
                job_id = path.name[:-len(".progress.json")]
            elif path.name.endswith(".job.json"):
                job_id = path.name[:-len(".job.json")]
                # job 檔仲喺度兼未有結果 = 未做完，唔好掃走；
                # 有結果或者被清除先跟舊規則刪。
                if job_id not in cleared and \
                        not (directory / f"{job_id}.json").exists():
                    continue
            else:
                job_id = path.stem
            if job_id in referenced:
                continue
            try:
                old = now - path.stat().st_mtime > RESULT_KEEP
            except OSError:
                continue
            if job_id in cleared or old:
                try:
                    path.unlink()
                except OSError:
                    pass


TURN_OUT = SPACE / "shared" / "turn"
SETUP_OUT = SPACE / "shared" / "setup"


def blob_jobs(prefix: str) -> list[tuple[str, float, dict]]:
    """blob index 入面某 prefix 嘅 job（key、object mtime、內容）。"""
    found: dict[str, tuple[float, dict]] = {}
    for base in blob_bases():
        index = base / "blobs" / "index.sqlite"
        if not index.exists():
            continue
        try:
            conn = sqlite3.connect(f"file:{index}?mode=ro", uri=True,
                                   timeout=5)
            try:
                rows = conn.execute(
                    "SELECT key, object_id FROM blobs WHERE key LIKE ?",
                    (prefix + "%",)).fetchall()
            finally:
                conn.close()
        except Exception:
            continue
        for key, object_id in rows:
            if not object_id:
                continue
            path = base / "blobs" / "objects" / str(object_id)[:2] \
                / str(object_id)
            if not path.exists():
                continue
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(data, dict):
                continue
            mtime = path.stat().st_mtime
            if key not in found or mtime > found[key][0]:
                found[key] = (mtime, data)
    return [(key, mtime, data) for key, (mtime, data)
            in sorted(found.items(), key=lambda item: item[1][0])]


def run_blob_script(script: str, argv: list[str],
                    result_path: Path) -> None:
    """行一個生成 script，將佢最後一行 JSON 寫入結果檔。"""
    result_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        proc = subprocess.run(
            [sys.executable,
             str(Path(__file__).resolve().parent / script), *argv],
            capture_output=True, text=True, timeout=600,
            env={**os.environ, "HOME": str(HOME)})
        lines = proc.stdout.strip().split("\n")
        payload = json.loads(lines[-1]) if lines and lines[-1] else None
        if not isinstance(payload, dict):
            raise ValueError("bad script output")
    except Exception as exc:  # noqa: BLE001
        payload = {"ok": False,
                   "error": f"生成 script 失敗（{type(exc).__name__}），"
                            "撳「再試一次」啦。"}
    tmp = result_path.with_name(f".{result_path.name}.part")
    tmp.write_text(json.dumps(payload, ensure_ascii=False),
                   encoding="utf-8")
    os.replace(tmp, result_path)


def pending_turn_job() -> tuple[str, str, int] | None:
    """未有結果嘅劇情 job（key、payload 名、turnId）；太舊唔做。"""
    for key, mtime, data in blob_jobs("turn-job/"):
        if time.time() - mtime > 1800:
            continue
        name = key[len("turn-job/"):]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,120}", name):
            continue
        result = TURN_OUT / (name[:-len(".json")] + ".result.json"
                             if name.endswith(".json")
                             else name + ".result.json")
        if result.exists():
            continue
        current = data.get("current")
        if not isinstance(current, dict) \
                or not isinstance(current.get("id"), int):
            continue
        return key, name, current["id"]
    return None


def run_turn_job(key: str, name: str, turn_id: int) -> None:
    """watcher 生成一回合劇情，結果寫 shared/turn/<name>.result.json，
    頁面 poll 經 privileged 收編。唔靠 agent relay spawn，
    遊客／audit 環境派唔到 relay 都開到局。claim lock 喺
    game-turn.py 入面，relay 同 watcher 唔重複生成。"""
    TURN_OUT.mkdir(parents=True, exist_ok=True)
    result = TURN_OUT / (name[:-len(".json")] + ".result.json"
                         if name.endswith(".json")
                         else name + ".result.json")
    if result.exists():
        return
    run_blob_script(
        "game-turn.py",
        ["--turn", str(turn_id), "--db", str(SPACE / "app.db"),
         "--payload-key", key],
        result)
    log(f"turn job {name} done")


def pending_setup_job() -> str | None:
    """未有結果嘅隨機 setup job nonce；太舊唔做。"""
    for key, mtime, _data in blob_jobs("setup-job/"):
        if time.time() - mtime > 1800:
            continue
        match = re.fullmatch(r"setup-job/([A-Za-z0-9-]{1,80})\.json", key)
        if not match:
            continue
        if (SETUP_OUT / f"{match.group(1)}.result.json").exists():
            continue
        return match.group(1)
    return None


def run_setup_job(nonce: str) -> None:
    SETUP_OUT.mkdir(parents=True, exist_ok=True)
    result = SETUP_OUT / f"{nonce}.result.json"
    if result.exists():
        return
    # random-setup.py 自己寫結果檔（內容唔經 stdout），claim
    # lock 喺 script 入面。
    subprocess.run(
        [sys.executable,
         str(Path(__file__).resolve().parent / "random-setup.py"),
         "--job-key", f"setup-job/{nonce}.json"],
        capture_output=True, text=True, timeout=600,
        env={**os.environ, "HOME": str(HOME)})
    if not result.exists():
        tmp = SETUP_OUT / f".{nonce}.result.json.part"
        tmp.write_text(json.dumps(
            {"ok": False,
             "error": "隨機生成失敗，原本欄位保留住，再撳一次啦。"},
            ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, result)
    log(f"setup job {nonce} done")


def watch() -> int:
    if watcher_alive():
        return 0
    stop_old_watcher()
    OUT.mkdir(parents=True, exist_ok=True)
    heartbeat()
    log(f"watcher start pid={os.getpid()}")

    def heartbeat_loop() -> None:
        # ⚡️ 動畫生成以分鐘計，主 loop 阻塞期間心跳要照跳，
        # 唔好畀頁面以為 watcher 死咗而重複派 relay。
        while True:
            time.sleep(30)
            try:
                heartbeat()
            except Exception:
                pass

    threading.Thread(target=heartbeat_loop, daemon=True).start()
    last_job_at = time.time()
    last_sweep = 0.0
    while time.time() - last_job_at < IDLE_EXIT:
        heartbeat()
        try:
            turn_job = pending_turn_job()
            if turn_job:
                run_turn_job(*turn_job)
                last_job_at = time.time()
                continue
            setup_nonce = pending_setup_job()
            if setup_nonce:
                run_setup_job(setup_nonce)
                last_job_at = time.time()
                continue
            job = active_job()
            if job:
                result = run_job(job)
                last_job_at = time.time()
                if result.get("running"):
                    time.sleep(2)  # relay 跑緊同一 job，等佢寫結果
                continue
            anim_job = active_anim_job()
            if anim_job:
                run_anim_job(anim_job)
                last_job_at = time.time()
                continue
            if time.time() - last_sweep > 60:
                sweep()
                last_sweep = time.time()
        except Exception as exc:  # noqa: BLE001 - watcher 唔可以死
            log(f"watcher error {type(exc).__name__}")
        time.sleep(POLL_EVERY)
    log("watcher idle exit")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="生成情景圖（🧸）")
    parser.add_argument("--ensure-watcher", action="store_true")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--job-id", default="")
    args = parser.parse_args()
    if args.watch:
        return watch()
    if args.ensure_watcher:
        print(json.dumps({"watcher": ensure_watcher()}))
        return 0
    if args.job_id:
        ensure_watcher()  # 後備轉交亦留低 watcher，下次唔使 agent
        job = job_by_id(args.job_id)
        if not job:
            payload = {"ok": False, "superseded": True, "jobId": args.job_id}
            write_result(args.job_id, payload)
            print(json.dumps(payload, ensure_ascii=False))
            return 0
        print(json.dumps(run_job(job), ensure_ascii=False))
        return 0
    parser.error("--ensure-watcher, --watch or --job-id required")
    return 2


if __name__ == "__main__":
    sys.exit(main())
