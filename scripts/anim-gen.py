#!/usr/bin/env python3
"""⚡️ 動起來：將一回合情景圖變成 3 秒 loop 動畫。

⚡️ = HyperFlow Flash video（ComfyUI MiniMax H3 ref2va workflow）：有 ref 圖
行 ref2va（MiniMaxH3ReferenceToVideo），Heretic TE、euler、
CFG 1、預設 6 steps；length 必須 17n+5，3 秒 @24fps 用 73
（約 3.04 秒）。第一張 ref 鎖定構圖／視角，片跟返情景圖
framing；portrait 圖 fit 到 ≤1024×576 pixels、dims ÷32，
唔原生 896×1152 硬上 12GB。⚡️ job 之間唔 /free；enqueue 前
睇 queue，永遠唔 interrupt 唔係自己嘅 job（reset／重新生圖
取消自己嗰個先 interrupt，仲要核對 prompt_id 係自己嘅）。

連接跟情景圖同一條路：COMFYUI_BASE_URL + 可選反向代理認證
（COMFYUI_AUTH_CLIENT_ID／SECRET），憑證永遠唔入 client／log。
graph 節點同模型名要同你自己 ComfyUI 裝咗嘅 HyperFlow／MiniMax H3
節點同模型對得上，唔啱就改下面啲常數。

Motion prompt 由 API model（xAI grok non-reasoning，後備 LLM glm；成人色情局 glm 主、唔淡化，同情景分析同一
路線）按該回合劇情／情景分析寫英文：人物點
郁、表情、頭髮衣物飄動、環境動態，鏡頭固定，結尾回到接近
開頭姿勢方便 loop。Model 失敗用後備通用 motion prompt，
唔卡死生成。

Job 嚟自 app.db settings `anim-active`（頁面撳「⚡️ 動起來」
排入；watcher daemon 或者後備薄 agent relay exec 呢個
script）。Ref 圖先搵 shared/scene/<imageJobId>.img，唔喺度
就由 blob index 搵返情景圖 blob 本體。結果寫
shared/anim/<jobId>.mp4 + <jobId>.json，頁面 poll 經
privileged readAnimResult 收編做 blob cache loop 播放。
同一 job 有 lock 檔，watcher 同 relay 唔會重複生成。

唔會 log prompt、劇情或者任何憑證。只用 Python 標準庫加 PIL。
"""
import argparse
import importlib.util
import io
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

# 用戶 home 目錄（provider 設定檔預設放喺呢度，可用環境變數改路徑）。
HOME = Path.home()
os.environ["HOME"] = str(HOME)
SPACE = Path(__file__).resolve().parent.parent
OUT = SPACE / "shared" / "anim"
SCENE_OUT = SPACE / "shared" / "scene"

# ⚡️ HyperFlow Flash 參數（要同自己 ComfyUI 嘅節點／模型名對得上）。
REF2VA = "minimax_h3_ref2va_hyperflow_flash_14b-int8_convrot.safetensors"
TE_HERETIC = "qwen3vl_32b_heretic_minimax_h3_nvfp4.safetensors"
VIDEO_VAE = "minimax_h3_video_vae_fp16.safetensors"
AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"
LENGTH = 73   # 17n+5；73 幀 @24fps ≈ 3.04 秒
STEPS = 6     # ⚡️ 預設
FPS = 24
AREA = 1024 * 576  # ref fit 上限（known-good 576×1024 同級像素量）
GEN_TIMEOUT = 1800  # 包埋喺忙碌 PC 隊列等嘅時間（⚡️ 以分鐘計）

# 重用 scene-gen.py 嘅連接／DB／回合 context 邏輯，唔抄第二份。
_spec = importlib.util.spec_from_file_location(
    "scene_gen", Path(__file__).resolve().parent / "scene-gen.py")
scene_gen = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(scene_gen)


class AnimError(Exception):
    """一個已經附帶中文頁面訊息嘅失敗。"""


def log(message: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    with open(OUT / "anim.log", "a", encoding="utf-8") as fh:
        fh.write(f"{stamp} {message}\n")


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def write_result(job_id: str, payload: dict,
                 video: bytes | None = None) -> None:
    if video is not None:
        write_atomic(OUT / f"{job_id}.mp4", video)
    write_atomic(OUT / f"{job_id}.json",
                 json.dumps(payload, ensure_ascii=False).encode())


# ----- app.db job 查詢 -----

def db_candidates(preferred: str | None) -> list[Path]:
    candidates: list[Path] = []
    if preferred:
        candidates.append(Path(preferred))
    for path in scene_gen.db_candidates():
        if path not in candidates:
            candidates.append(path)
    return candidates


def parse_anim_job(raw: str | None) -> dict | None:
    try:
        job = json.loads(raw or "null")
    except Exception:
        return None
    if isinstance(job, dict) and job.get("jobId") and job.get("turnId"):
        return job
    return None


def load_job(job_id: str, preferred_db: str | None) -> dict | None:
    # job 檔優先：action 派工嗰陣寫好 job 連 motion context 入
    # shared/anim/<jobId>.job.json，唔使由 app.db 搵
    # （audit／遊客 sandbox DB 路徑同耐用 DB 唔同）。
    job = scene_gen.load_job_file(OUT, job_id)
    if job and job.get("turnId"):
        return job
    for db_path in db_candidates(preferred_db):
        settings = scene_gen.settings_of(db_path)
        jobs = [parse_anim_job(settings.get("anim-active"))]
        try:
            queue = json.loads(settings.get("anim-queue") or "[]")
        except Exception:
            queue = []
        if isinstance(queue, list):
            jobs += [parse_anim_job(json.dumps(item)) for item in queue]
        for job in jobs:
            if job and job["jobId"] == job_id:
                job.setdefault("dbPath", str(db_path))
                return job
    return None


def job_is_current(job_id: str, preferred_db: str | None) -> bool:
    """job 仲有效先生成／繼續：job 檔仲喺度（reset／重新生圖會
    刪檔）或者仲係某個 DB 嘅 anim-active，唔好嘥 GPU。"""
    if job_id in scene_gen.cleared_job_ids("cleared-anim-jobs"):
        return False
    if scene_gen.load_job_file(OUT, job_id):
        return True
    for db_path in db_candidates(preferred_db):
        job = parse_anim_job(
            scene_gen.settings_of(db_path).get("anim-active"))
        if job and job["jobId"] == job_id:
            return True
    return False


# ----- ref 情景圖 -----

def ref_image_bytes(job: dict) -> bytes:
    """該回合情景圖本體：先 shared/scene 結果檔，後 blob 本體。"""
    image_job_id = str(job.get("imageJobId") or "")
    if re.fullmatch(r"[A-Za-z0-9-]{1,80}", image_job_id):
        path = SCENE_OUT / f"{image_job_id}.img"
        if path.exists() and scene_gen.image_kind(path.read_bytes()):
            return path.read_bytes()
    blob_key = str(job.get("imageBlobKey") or "")
    bases: list[Path] = []
    if job.get("dbPath"):
        bases.append(Path(str(job["dbPath"])).parent)
    bases.append(SPACE)
    bases += [p.parent for p in scene_gen.db_candidates()]
    seen: set[str] = set()
    for base in bases:
        if str(base) in seen:
            continue
        seen.add(str(base))
        index = base / "blobs" / "index.sqlite"
        if not index.exists() or not blob_key:
            continue
        try:
            conn = sqlite3.connect(f"file:{index}?mode=ro", uri=True,
                                   timeout=5)
            try:
                row = conn.execute(
                    "SELECT object_id FROM blobs WHERE key = ?",
                    (blob_key,)).fetchone()
            finally:
                conn.close()
        except Exception:
            continue
        if row and row[0]:
            object_id = str(row[0])
            path = base / "blobs" / "objects" / object_id[:2] / object_id
            if path.exists() and scene_gen.image_kind(path.read_bytes()):
                return path.read_bytes()
    raise AnimError(
        "搵唔到呢回合嘅情景圖做動畫 ref；撳「重新分析生圖」出返圖，"
        "再撳「⚡️ 動起來」啦。")


def fit_dims(width: int, height: int) -> tuple[int, int]:
    """跟 hyperflow6.py fit()：保持 aspect、≤1024×576 pixels、
    dims ÷32。896×1152 portrait → 672×864。"""
    aspect = width / height
    h = max(32, int(round((AREA / aspect) ** 0.5)) // 32 * 32)
    w = max(32, int(round(h * aspect)) // 32 * 32)
    while w * h > AREA and (w > 320 or h > 320):
        if w / 32 >= h / 32:
            w -= 32
        else:
            h -= 32
    return w, h


# ----- motion prompt（API model） -----

LOOP_SUFFIX = (
    " The camera stays completely static and locked off, keeping the "
    "exact framing of the reference image. The motion is smooth and "
    "continuous, and by the end everyone returns close to their "
    "starting pose and expression so the clip loops seamlessly. "
    "Same characters, same appearance, same outfits and same setting "
    "as the reference image; no new characters, no new props, "
    "no text, no watermark."
)

FALLBACK_PROMPT = (
    "Animate the reference image with natural, lively motion: the "
    "characters breathe, shift their weight and move expressively in "
    "place, hair and clothing sway gently, facial expressions change "
    "subtly, and the environment comes alive with soft ambient "
    "movement and shifting light."
)


def build_motion_messages(context: dict) -> list[dict]:
    setup = context["setup"]
    current = context["current"]
    genres = scene_gen.genres_of(setup)
    analysis = ""
    try:
        parsed = json.loads(current.get("scene_analysis") or "null")
        if isinstance(parsed, dict) and not parsed.get("fallback"):
            analysis = json.dumps({
                key: parsed.get(key) for key in (
                    "keyMoment", "location", "timeLighting",
                    "charactersPresent", "props", "atmosphere", "camera")
            }, ensure_ascii=False)
    except Exception:
        analysis = ""
    adult_rule = (
        "\n- 成人色情局：動畫跟返情景圖內容同劇情動作，唔淡化——劇情去到"
        "裸體／親密／性場面，motion prompt 要直白寫明身體點郁、接觸同"
        "反應，唔好改成淨係眼神同氣氛；所有角色成年並自願，唔加劇情冇"
        "嘅人物或者行為。"
        if "成人色情" in genres else "")
    system = f"""你係文字插圖劇集遊戲嘅 ⚡️ 動畫 motion prompt 寫手。情景圖已經畫好，你嘅工作係寫一段英文 motion prompt，令 ⚡️（HyperFlow ref2va）將嗰張圖變成 3 秒 loop 動畫。唔係作新劇情，唔改構圖。

【寫作類型】{'＋'.join(genres)}
【主角】{setup.get('heroName') or '主角'}。主角固定設定：{setup.get('heroDesc') or ''}

規則（嚴格遵守）：
- 英文，2–4 句，描述圖中人物喺 3 秒入面點郁：跟本回合劇情嗰一刻嘅動作延續落去（唔好跳去下一個場面、唔好做選項入面未發生嘅事）、表情變化、頭髮同衣物飄動、環境動態（光影、煙火、雨、風、人群背景動態等，只限劇情／情景分析真有嘅嘢）。
- 開頭姿勢就係情景圖嗰一刻；動作幅度自然、連續，結尾回到接近開頭嘅姿勢同表情，方便無縫 loop。
- 鏡頭完全固定（static locked camera），保持情景圖構圖同視角，唔 zoom、唔 pan、唔切鏡。
- 人物數量、外觀、衣著狀態、地點、道具全部跟情景圖／情景分析，唔准加新人物、新道具、新武器，唔准換衫或者自動著返整齊；冇攞道具嘅人手保持空。唔好有文字、對白泡、水印。{adult_rule}

只輸出一個 JSON 物件，唔好加任何其他文字或者 code fence：
{{"motionPrompt": "English motion prompt, 2-4 sentences"}}"""
    dialogue = "\n".join(f"「{line}」" for line in context["dialogue"]) \
        or "（冇）"
    user = f"""【本回合標題】{current.get('title') or ''}
【本回合完整劇情】
{current.get('story') or ''}
【本回合兩句主角對白（幫你判斷表情同氣氛）】
{dialogue}
【情景分析（幅圖畫緊邊一幕）】
{analysis or '（冇分析，跟劇情判斷）'}
【情景圖英文 prompt】
{current.get('scene_prompt') or current.get('image_prompt') or '（冇）'}

請寫呢張情景圖嘅 3 秒 loop motion prompt，輸出上面格式嘅 JSON。"""
    return [{"role": "system", "content": system},
            {"role": "user", "content": user}]


def parse_motion_prompt(content: str) -> str | None:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text).strip()
    start, end = text.find("{"), text.rfind("}")
    if start >= 0 and end > start:
        try:
            data = json.loads(text[start:end + 1])
            if isinstance(data, dict):
                text = str(data.get("motionPrompt") or "").strip()
        except Exception:
            pass
    text = re.sub(r"\s+", " ", text).strip()
    # 要係英文 prompt：太短、太長或者中文太多都唔合格，用後備。
    if not 60 <= len(text) <= 1200:
        return None
    if len(re.findall(r"[一-鿿]", text)) > 10:
        return None
    return text


def motion_prompt(job: dict) -> tuple[str, str]:
    """回傳 (prompt, 來源)。Model 失敗用後備，唔卡死生成。"""
    context = job.get("context") if isinstance(job.get("context"), dict) \
        else None
    if context and not (isinstance(context.get("setup"), dict)
                        and isinstance(context.get("current"), dict)
                        and (context["current"].get("story") or "").strip()):
        context = None
    if context is None:
        try:
            context = scene_gen.load_turn_context(
                int(job["turnId"]), job.get("dbPath"))
        except Exception:
            context = None
    if not context:
        return FALLBACK_PROMPT + LOOP_SUFFIX, "fallback-no-context"
    messages = build_motion_messages(context)
    sys.path.insert(0, str(Path(__file__).resolve().parent))

    def via_xai() -> str | None:
        import xai_brain  # 同劇情腦同一 xAI OAuth 路線
        content = xai_brain.chat(
            messages, max_tokens=700, temperature=0.4,
            timeout=scene_gen.ANALYSIS_XAI_TIMEOUT,
            model=scene_gen.ANALYSIS_XAI_MODEL)
        return parse_motion_prompt(content)

    def via_fallback_llm() -> str | None:
        return parse_motion_prompt(
            scene_gen.call_fallback_llm_analysis(messages))

    adult = "成人色情" in scene_gen.genres_of(context["setup"])
    routes = [("fallback-llm", via_fallback_llm), ("xai", via_xai)] \
        if adult else [("xai", via_xai),
                       ("fallback-llm", via_fallback_llm)]
    for name, generate in routes:
        try:
            prompt = generate()
        except Exception:
            prompt = None
        if prompt:
            if "loop" not in prompt.lower():
                prompt += LOOP_SUFFIX
            return prompt[:1600], name
    return FALLBACK_PROMPT + LOOP_SUFFIX, "fallback-model-failed"


# ----- ⚡️ ComfyUI 生成 -----

def upload_ref(headers: dict, job_id: str, data: bytes, kind: str) -> str:
    boundary = uuid.uuid4().hex
    filename = f"anim-{job_id}.{kind}"
    body = (
        f"--{boundary}\r\nContent-Disposition: form-data; "
        f"name=\"image\"; filename=\"{filename}\"\r\n"
        "Content-Type: application/octet-stream\r\n\r\n").encode() \
        + data + f"\r\n--{boundary}--\r\n".encode()
    raw = scene_gen.request(
        "/upload/image", headers, timeout=120, data=body,
        content_type=f"multipart/form-data; boundary={boundary}")
    result = json.loads(raw)
    name = str(result["name"])
    subfolder = str(result.get("subfolder") or "")
    return f"{subfolder}/{name}" if subfolder else name


def build_graph(prompt: str, ref_name: str,
                width: int, height: int, seed: int) -> dict:
    """⚡️ graph，跟 hyperflow6.py：ref2va + Heretic TE、euler、
    CFG 1（BasicGuider 無 cfg 欄）、6 steps、length 73、24fps。"""
    return {
        "1": {"class_type": "HyperFlowLoader",
              "inputs": {"unet_name": REF2VA}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": TE_HERETIC, "type": "minimax",
                         "device": "default"}},
        "3": {"class_type": "VAELoader",
              "inputs": {"vae_name": VIDEO_VAE}},
        "4": {"class_type": "VAELoader",
              "inputs": {"vae_name": AUDIO_VAE}},
        "5": {"class_type": "MiniMaxH3ReferenceToVideo",
              "inputs": {
                  "clip": ["2", 0], "vae": ["3", 0],
                  "audio_vae": ["4", 0], "prompt": prompt,
                  "width": width, "height": height, "length": LENGTH,
                  "ref_image_size": "match",
                  "ref_images.ref_image_0": ["20", 0],
              }},
        "6": {"class_type": "HyperFlowSigmas",
              "inputs": {"model": ["1", 0], "steps": STEPS}},
        "7": {"class_type": "KSamplerSelect",
              "inputs": {"sampler_name": "euler"}},
        "8": {"class_type": "RandomNoise",
              "inputs": {"noise_seed": seed}},
        "9": {"class_type": "BasicGuider",
              "inputs": {"model": ["1", 0], "conditioning": ["5", 0]}},
        "10": {"class_type": "SamplerCustomAdvanced",
               "inputs": {"noise": ["8", 0], "guider": ["9", 0],
                          "sampler": ["7", 0], "sigmas": ["6", 0],
                          "latent_image": ["5", 1]}},
        "11": {"class_type": "VAEDecode",
               "inputs": {"samples": ["10", 0], "vae": ["3", 0]}},
        "12": {"class_type": "VAEDecodeAudio",
               "inputs": {"samples": ["10", 0], "vae": ["4", 0]}},
        "13": {"class_type": "CreateVideo",
               "inputs": {"images": ["11", 0], "audio": ["12", 0],
                          "fps": FPS}},
        "14": {"class_type": "SaveVideo",
               "inputs": {"video": ["13", 0],
                          "filename_prefix": "anim/game",
                          "format": "mp4"}},
        "20": {"class_type": "LoadImage",
               "inputs": {"image": ref_name}},
    }


def cancel_own_job(headers: dict, prompt_id: str) -> None:
    """取消自己嗰個 ComfyUI job：核對 prompt_id 先 interrupt／
    delete，永遠唔掂用戶自己嘅 job。"""
    try:
        queue = json.loads(scene_gen.request("/queue", headers, timeout=30))
    except Exception:
        return
    running = [item[1] for item in queue.get("queue_running", [])
               if isinstance(item, list) and len(item) > 1]
    pending = [item[1] for item in queue.get("queue_pending", [])
               if isinstance(item, list) and len(item) > 1]
    try:
        if prompt_id in running:
            scene_gen.request("/interrupt", headers, timeout=30,
                              data=b"{}", content_type="application/json")
        elif prompt_id in pending:
            scene_gen.request(
                "/queue", headers, timeout=30,
                data=json.dumps({"delete": [prompt_id]}).encode(),
                content_type="application/json")
    except Exception:
        pass


def find_mp4(outputs: dict) -> dict | None:
    for node_out in outputs.values():
        if not isinstance(node_out, dict):
            continue
        for value in node_out.values():
            if not isinstance(value, list):
                continue
            for item in value:
                if isinstance(item, dict) and str(
                        item.get("filename") or "").endswith(".mp4"):
                    return item
    return None


def generate(job: dict, prompt: str) -> tuple[bytes, int, int]:
    """提交 ⚡️ job 等完成；回傳 (mp4 bytes, width, height)。"""
    job_id = job["jobId"]
    data = ref_image_bytes(job)
    kind = scene_gen.image_kind(data) or "png"
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as img:
            width, height = fit_dims(*img.size)
    except Exception as exc:
        raise AnimError(
            "情景圖檔讀唔到，做唔到動畫 ref；重新生圖再試啦。") from exc
    try:
        headers = scene_gen.auth_headers()
    except Exception as exc:
        raise AnimError(
            "讀唔到連接部機嘅設定，生成唔到動畫；劇情同情景圖保留住。"
        ) from exc
    # enqueue 前睇 queue：有用戶自己嘅 job 就排喺後面等，
    # 唔 interrupt、唔 /free。
    try:
        queue = json.loads(scene_gen.request("/queue", headers, timeout=30))
        log(f"job {job_id} queue running="
            f"{len(queue.get('queue_running', []))} pending="
            f"{len(queue.get('queue_pending', []))}")
    except Exception:
        pass
    try:
        ref_name = upload_ref(headers, job_id, data, kind)
        graph = build_graph(prompt, ref_name, width, height,
                            random.randint(0, 2**31 - 1))
        submitted = json.loads(scene_gen.request(
            "/prompt", headers, timeout=60,
            data=json.dumps({"prompt": graph,
                             "client_id": uuid.uuid4().hex}).encode(),
            content_type="application/json"))
        if submitted.get("node_errors"):
            raise AnimError(
                "部機 ComfyUI 唔接受 ⚡️ workflow（節點出錯），"
                "生成唔到動畫；劇情同情景圖保留住。")
        prompt_id = str(submitted["prompt_id"])
    except AnimError:
        raise
    except Exception as exc:
        raise AnimError(
            "連唔到部機 ComfyUI（可能未開機），生成唔到動畫；"
            "劇情同情景圖保留住，開機後撳「重試動起來」啦。") from exc
    log(f"job {job_id} submitted {width}x{height} length={LENGTH} "
        f"steps={STEPS}")
    began = time.monotonic()
    history = None
    while time.monotonic() - began < GEN_TIMEOUT:
        if not job_is_current(job_id, job.get("dbPath")):
            cancel_own_job(headers, prompt_id)
            raise AnimError("superseded")
        try:
            result = json.loads(scene_gen.request(
                f"/history/{prompt_id}", headers, timeout=30))
        except Exception:  # tunnel 暫時打嗝，繼續輪詢
            result = {}
        if prompt_id in result:
            history = result[prompt_id]
            break
        time.sleep(5)
    if history is None:
        raise AnimError(
            "⚡️ 動畫生成等太耐，部機可能忙緊；劇情同情景圖保留住，"
            "遲啲撳「重試動起來」啦。")
    if history.get("status", {}).get("status_str") == "error":
        raise AnimError(
            "部機 ComfyUI 生成動畫嗰陣出錯；劇情同情景圖保留住，"
            "撳「重試動起來」啦。")
    item = find_mp4(history.get("outputs", {}))
    if not item:
        raise AnimError(
            "部機冇出到動畫檔；劇情同情景圖保留住，撳「重試動起來」啦。")
    query = urllib.parse.urlencode({
        "filename": item["filename"],
        "subfolder": item.get("subfolder", ""),
        "type": item.get("type", "output"),
    })
    try:
        video = scene_gen.download(f"/view?{query}", headers)
    except Exception as exc:
        raise AnimError(
            "動畫生成好咗但下載唔到；劇情同情景圖保留住，"
            "撳「重試動起來」啦。") from exc
    if len(video) < 50_000 or len(video) > 64 * 1024 * 1024 \
            or video[4:8] != b"ftyp":
        raise AnimError(
            "生成出嚟嘅動畫檔唔正常；劇情同情景圖保留住，"
            "撳「重試動起來」啦。")
    return video, width, height


# ----- job 執行（lock 防 watcher／relay 重複生成） -----

def claim_lock(job_id: str) -> bool:
    OUT.mkdir(parents=True, exist_ok=True)
    lock = OUT / f"{job_id}.lock"
    for _ in range(2):
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, json.dumps(
                {"pid": os.getpid(), "at": time.time()}).encode())
            os.close(fd)
            return True
        except FileExistsError:
            try:
                info = json.loads(lock.read_text(encoding="utf-8"))
                pid = int(info.get("pid") or 0)
                alive = pid > 0 and Path(f"/proc/{pid}").exists()
                stale = time.time() - float(info.get("at") or 0) \
                    > GEN_TIMEOUT + 300
            except Exception:
                alive, stale = False, True
            if alive and not stale:
                return False
            lock.unlink(missing_ok=True)
    return False


def wait_result(job_id: str) -> dict:
    """另一個 process 生成緊：等結果檔，唔重複 enqueue。"""
    began = time.monotonic()
    while time.monotonic() - began < GEN_TIMEOUT + 300:
        path = OUT / f"{job_id}.json"
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                pass
        time.sleep(3)
    return {"ok": False, "jobId": job_id,
            "error": "⚡️ 動畫生成等太耐，遲啲撳「重試動起來」啦。"}


def run_job(job: dict) -> dict:
    job_id = job["jobId"]
    result_path = OUT / f"{job_id}.json"
    if result_path.exists():
        try:
            return json.loads(result_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    if not job_is_current(job_id, job.get("dbPath")):
        payload = {"ok": False, "superseded": True, "jobId": job_id}
        write_result(job_id, payload)
        log(f"job {job_id} superseded")
        return payload
    if not claim_lock(job_id):
        return wait_result(job_id)
    began = time.monotonic()
    prompt = ""
    try:
        prompt, source = motion_prompt(job)
        log(f"job {job_id} motion prompt source={source} "
            f"chars={len(prompt)}")
        video, width, height = generate(job, prompt)
    except AnimError as exc:
        if str(exc) == "superseded":
            payload = {"ok": False, "superseded": True, "jobId": job_id,
                       "motionPrompt": prompt or None}
            write_result(job_id, payload)
            log(f"job {job_id} superseded during generation")
            return payload
        payload = {"ok": False, "jobId": job_id, "error": str(exc),
                   "motionPrompt": prompt or None}
        write_result(job_id, payload)
        log(f"job {job_id} failed ms="
            f"{round((time.monotonic() - began) * 1000)}")
        return payload
    finally:
        (OUT / f"{job_id}.lock").unlink(missing_ok=True)
    payload = {
        "ok": True, "jobId": job_id, "motionPrompt": prompt,
        "width": width, "height": height, "length": LENGTH,
        "steps": STEPS, "fps": FPS,
        "generationMs": round((time.monotonic() - began) * 1000),
        "bytes": len(video),
    }
    write_result(job_id, payload, video)
    log(f"job {job_id} done {width}x{height} length={LENGTH} "
        f"ms={payload['generationMs']} bytes={len(video)}")
    return payload


def ensure_watcher() -> None:
    """留低 watcher（新版識做動畫 job），下次唔使 agent relay。"""
    try:
        subprocess.run(
            [sys.executable,
             str(Path(__file__).resolve().parent / "scene-gen.py"),
             "--ensure-watcher"],
            capture_output=True, timeout=30,
            env={**os.environ, "HOME": str(HOME)})
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="⚡️ 情景圖變 3 秒 loop 動畫")
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--db", default="")
    parser.add_argument("--no-ensure-watcher", action="store_true",
                        help="watcher 自己叫嗰陣用，唔好遞迴 ensure")
    args = parser.parse_args()
    os.umask(0o022)
    if not re.fullmatch(r"[A-Za-z0-9-]{1,80}", args.job_id):
        print(json.dumps({"ok": False, "jobId": args.job_id,
                          "error": "動畫 job 格式唔啱。"},
                         ensure_ascii=False))
        return 0
    if not args.no_ensure_watcher:
        ensure_watcher()
    job = load_job(args.job_id, args.db or None)
    if not job:
        payload = {"ok": False, "superseded": True, "jobId": args.job_id}
        write_result(args.job_id, payload)
        print(json.dumps(payload, ensure_ascii=False))
        return 0
    result = run_job(job)
    # stdout 只出指標，唔出 motion prompt／劇情。
    print(json.dumps({
        key: result.get(key) for key in (
            "ok", "jobId", "superseded", "error", "width", "height",
            "length", "steps", "generationMs", "bytes")
        if result.get(key) is not None
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
