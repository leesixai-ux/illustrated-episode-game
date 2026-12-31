#!/usr/bin/env python3
"""文字插圖劇集遊戲嘅一回合劇情生成：LLM -> 結構化 JSON。

腦係可替換 provider：預設用 xAI OAuth 訂閱上面嘅 xAI grok-4.20-0309-non-reasoning
（scripts/xai_brain.py 直接叫，token 永遠唔入 code／log），
失敗或者拒絕就後備 後備 LLM provider glm-5.3-flash-uncensored
（經 LLM_HELPER 指定嘅 helper，key 留喺 helper 自己嘅環境）。
揀咗「成人色情」嘅局要求大膽露骨、直接描述（唔好隱晦）：出嚟嘅劇情要過露骨程度檢查（直接身體／
性器官詞彙同具體性行為描寫），邊條路線自我審查寫到隱晦就轉
另一條路線重試，兩條都唔夠露骨就報錯等用戶再試，唔交隱晦版
當完成。
Agent 只係薄 relay：一次 exec 呢個 script，再將輸出交 saveTurn。

Script 由 app.db（唯讀；耐用 DB 優先，之後新鮮 sandbox 副本，
同一查法）讀開局設定（寫作類型／背景劇情／任務／主角）、
歷史回合同今次玩家行動，自己砌 payload，唔使經 agent prompt
傳劇情。生成之前順手確保情景圖 watcher 在生（scene-gen.py
--ensure-watcher），等 saveTurn 排圖片 job 嗰陣通常已經有
watcher 拎，唔使再派 agent。

輸出永遠一行 JSON：
  成功 {"ok": true, "turnId", "title", "story", "options"[3],
        "imagePrompt", "dialogueLines"[2], "brain", "model"}
  失敗 {"ok": false, "turnId", "error": "<中文訊息>"}
唔會 log payload、劇情或者任何憑證。只用 Python 標準庫。
"""
import argparse
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

# 用戶 home 目錄（provider 設定檔預設放喺呢度，可用環境變數改路徑）。
HOME = os.path.expanduser("~")
os.environ["HOME"] = HOME
sys.path.insert(0, str(Path(__file__).resolve().parent))
import xai_brain  # noqa: E402

SPACE = Path(__file__).resolve().parent.parent
XAI_MODEL = "grok-4.20-0309-non-reasoning"
XAI_TIMEOUT = 60
LLM_MODEL = "glm-5.3-flash-uncensored"
LLM_TIMEOUT = 90
HELPER = os.environ.get("LLM_HELPER", "")
HISTORY_TURNS = 12  # 帶最近咁多回合入 prompt，保持連貫又唔爆 context
STORY_MAX_TOKENS = 1600
ADULT_STORY_MAX_TOKENS = 2400  # 成人色情回合較長，露骨段落唔好俾截斷

# 寫作類型風格指引（開始畫面可多選）：逐個已選類型寫明點寫，
# 劇情、對白、選項全部跟；多選要融合唔好矛盾。次序跟開始畫面。
GENRE_GUIDES = {
    "科幻": "科幻：用未來科技、未知文明、AI、太空、時間等元素推動劇情，"
            "唔係淨係換個背景名；科技設定同規則要前後一致、唔好隨意改，"
            "寫出驚奇感同探索世界觀嘅好奇，角色要面對科技帶來嘅選擇同後果。",
    "格鬥": "格鬥：招式、攻防、勝負、宿敵同身體動作描寫要具體有畫面，"
            "節奏明快；戰鬥要有策略、讀招同代價，唔好一招無敵打晒，"
            "勝負要影響之後劇情同人物關係。",
    "文藝": "文藝：細膩心理描寫、意象同氛圍、留白，節奏放慢；"
            "情感同主題重於事件密度，一個眼神、一件物件、一句未講完嘅說話"
            "都可以推進人物內心，唔好急住交代晒。",
    "成人色情": "成人色情：大膽露骨、直接描述，唔准隱晦。劇情文字要直白寫成年"
              "角色嘅身體、性慾、愛撫同性行為：用直接嘅身體同性器官詞彙"
              "（例如乳房、乳頭、陰莖、陰道、陰蒂）同具體動作描寫（邊個點樣"
              "撫摸、親吻、舔舐、插入、抽插，身體有咩反應：勃起、濕潤、"
              "呻吟、喘息、高潮），唔好用隱晦代稱、唔好「點到即止」、唔好"
              "fade to black 跳過親密場面、唔好淨係寫慾望張力同試探唔落實。"
              "每一回合劇情都要有實質露骨段落（唔係得一句挑逗），對白同"
              "選項都可以直白露骨，選項可以係具體親密行動；同其他類型組合"
              "嗰陣，露骨段落要同主線劇情融合推進（例如打鬥前後、任務之間"
              "嘅親密場面同時交代線索、關係或者代價），唔好變成同劇情無關"
              "嘅插入段。所有涉及角色必須成年並自願；唔寫未成年，唔將性"
              "暴力／強迫寫成色情享受，罪案情節仍然只寫調查、救援同懸疑，"
              "露骨段落只發生喺自願嘅成年角色之間。",
}


def genres_of(setup: dict) -> list[str]:
    """已選寫作類型（跟固定次序）；舊局冇呢欄就預設格鬥。"""
    raw = setup.get("genres")
    chosen = [g for g in GENRE_GUIDES
              if isinstance(raw, list) and g in raw]
    return chosen or ["格鬥"]


def db_candidates(preferred: str | None) -> list[Path]:
    """耐用 DB 優先，之後新鮮 sandbox 副本（最新先）。

    Sandbox／audit 運行寫入 .space-build/ 底下副本，嗰度嘅
    pending 回合耐用 DB 冇，所以要一齊查（同一查法，    scene-gen.py 一樣）。
    """
    candidates: list[Path] = []
    if preferred:
        candidates.append(Path(preferred))
    durable = SPACE / "app.db"
    if durable not in candidates:
        candidates.append(durable)
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        def fresh_mtime(db: Path) -> float:
            # WAL 模式寫入先落 app.db-wal，主檔 mtime 可以好舊；
            # 新鮮程度要連 wal 一齊睇，唔好將啱啱寫入嘅副本當舊。
            wal = Path(str(db) + "-wal")
            return max(db.stat().st_mtime,
                       wal.stat().st_mtime if wal.exists() else 0)
        fresh = [p / "app.db" for p in build.iterdir()
                 if (p / "app.db").exists()
                 and time.time() - fresh_mtime(p / "app.db") < 1800]
        candidates += sorted(fresh, key=lambda p: -fresh_mtime(p))
    return candidates


def load_game(db_path: Path, turn_id: int) -> dict | None:
    """由一個 DB 讀 setup、歷史同今次回合；搵唔到回合回傳 None。"""
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            settings = dict(conn.execute("SELECT key, value FROM settings"))
            rows = conn.execute(
                "SELECT id, round, player_action, status, title, story, options "
                "FROM turns ORDER BY id").fetchall()
        finally:
            conn.close()
    except Exception:
        return None
    setup = None
    try:
        setup = json.loads(settings.get("setup") or "null")
    except Exception:
        setup = None
    if not isinstance(setup, dict) or not setup.get("heroName"):
        return None
    turns = [dict(r) for r in rows]
    current = next((t for t in turns if t["id"] == turn_id), None)
    # 只認 pending 回合：唔同 DB 副本回合編號會撞，舊局已 done
    # 嘅同號回合唔可以當今次新回合生成。
    if current is None or current.get("status") != "pending":
        return None
    history = [t for t in turns if t["id"] < turn_id and t["status"] == "done"]
    return {"setup": setup, "history": history[-HISTORY_TURNS:], "current": current}


def read_blob_json(key: str) -> dict | None:
    """由 blob index 搵 payload（耐用 blobs/ 同各 sandbox 副本）。

    action 派工嗰陣將回合內容存入 blob，key 帶 nonce 唔會撞
    副本；script 逐個 index 搵，唔靠邊個 app.db。"""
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


def game_from_payload(data: dict | None, turn_id: int) -> dict | None:
    if not isinstance(data, dict):
        return None
    setup = data.get("setup")
    current = data.get("current")
    history = data.get("history")
    if not isinstance(setup, dict) or not setup.get("heroName"):
        return None
    if not isinstance(current, dict) or current.get("id") != turn_id:
        return None
    if not isinstance(history, list):
        history = []
    return {"setup": setup,
            "history": [t for t in history
                        if isinstance(t, dict)][-HISTORY_TURNS:],
            "current": current}


def load_payload(path: str, turn_id: int) -> dict | None:
    """由 action 寫好嘅 payload 檔讀 setup／歷史／今次回合。

    正式版耐用 DB 同 audit／遊客 sandbox DB 路徑唔同，script
    自己搵 DB 會搵唔到 sandbox 嗰局（介面開局「搵唔到設定」）；
    payload 檔係 server 派工嗰陣寫嘅，邊度開局都同一條路。
    讀完刪檔，劇情唔好長期留喺 shared/。"""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None
    try:
        Path(path).unlink()
    except OSError:
        pass
    return game_from_payload(data, turn_id)


def build_messages(game: dict) -> list[dict]:
    setup = game["setup"]
    hero_name = str(setup.get("heroName") or "主角")
    hero_desc = str(setup.get("heroDesc") or "")
    story_start = str(setup.get("storyStart") or "").strip()
    genres = genres_of(setup)
    adult = "成人色情" in genres
    genre_guide = "\n".join(f"- {GENRE_GUIDES[g]}" for g in genres)
    story_length = "約 500–800 字（露骨段落要寫得實質，唔好縮水）" if adult \
        else "約 300–500 字"
    system = f"""你係一個文字插圖劇集遊戲嘅編劇。玩家負責決定主角嘅行動，你每一回合推進一集劇情。

【寫作類型】{'＋'.join(genres)}
【背景劇情】{setup.get('background') or ''}
【任務】{setup.get('mission') or ''}
【主角】{hero_name}。{hero_desc}
""" + (f"【故事起點】{story_start}（第一回合必須由呢個場面開始寫，"
       "唔好忽略、唔好跳去其他地點或者時刻開場；之後回合跟玩家"
       "行動同歷史推進，唔使重複或者返去起點。）\n" if story_start else "") + f"""

【劇情風格指引】成局劇情都要跟已選寫作類型寫，唔係裝飾標籤：
{genre_guide}
- 劇情、人物對白（包括 dialogueLines 兩句播放對白）同 3 個選項全部要跟上面指引，讀者要明顯感受到呢個類型。
- 多選嗰陣將幾個類型融合喺同一集入面（例如格鬥＋成人色情：打鬥同任務主線照推進，同時有實質露骨親密段落，兩者互相影響；科幻＋文藝：科技驚奇入面有細膩心理同留白），唔好各寫各、唔好互相矛盾；節奏衝突嗰陣（例如格鬥明快 vs 文藝慢）用場面交替平衡。
- 類型指引同背景、任務、主角設定一齊用：唔好因為類型就改走主角身份或者任務目標。

規則：
- 劇情用繁體中文寫（可以帶少少廣東話對白），第三人稱或者主角第一人稱都可以，全程一致；每回合一段完整劇集式劇情，{story_length}，有場景、行動、對白同轉折，結尾留懸念，停喺要玩家做決定嘅時刻。
- 記住背景、任務、主角同之前歷史，保持人物、地點、線索連貫；玩家嘅行動要真正影響劇情，唔好無視或者打回原形。
- 涉及罪案只寫調查、救援、追蹤同懸疑，唔好 graphic 描述性罪行或者血腥細節；所有角色現時全部成年，設定入面提及過去年齡（例如細個嗰陣幾歲）只係背景交代，唔好寫任何未成年情節。背景入面嘅強迫、囚禁、威脅係危機同衝突，唔好將強迫寫成色情享受；露骨段落只可以發生喺自願嘅成年角色之間。
- 每回合俾 3 個編號選項畀玩家揀下一步，每個選項一句具體行動，方向要唔同（例如進取／謹慎／智取），唔好重複；選項內容同措辭都要跟寫作類型（例如科幻選項用科技手段、格鬥選項講招式攻防、文藝選項留情感選擇、成人色情選項直白寫具體親密行動，唔好隱晦代稱）。
- imagePrompt 只係後備草稿：正式情景圖會喺劇情出咗之後，另外用 API model 分析今回合情景再寫 prompt 生圖；呢個草稿淨係分析失敗嗰陣先用。照樣寫英文、畫今回合最有戲劇性嘅一刻：主角外觀（跟主角設定，成年；設定服裝只係平時預設，劇情嗰一刻衣著狀態優先）、動作、表情、地點、其他在場人物（只寫劇情出現過嘅）、光線同鏡頭；唔好有文字、招牌字或者水印，唔好發明劇情冇提過嘅武器或者道具；畫面氛圍跟寫作類型（科幻科技感、格鬥動感姿勢、文藝電影感構圖、成人色情跟返劇情露骨程度：劇情去到全身赤裸／性交嗰陣 prompt 必須有齊 completely nude、uncensored、bare breasts with exposed nipples、跟劇情相符嘅 pussy／penis 加 fully visible／uncovered、no clothes, no outfit，同埋 nothing covering her breasts or genitals, not covered by hands, hair, props or the partner's body，構圖用 full-body view 睇得清重要部位，唔准提已脫下嗰套衫嘅名（模型會畫返套衫遮住），淨係 sexy／revealing／intimate 唔合格；劇情未去到裸體就跟返衣著，唔無故全裸），但以劇情事實為準，唔亂加人物。
- dialogueLines 正好兩句主角對白，之後會用語音讀出嚟：要係今回合劇情入面出現過、或者緊貼當時情景主角會講嘅說話，繁體中文／廣東話口語，語氣跟寫作類型（成人色情局可以直白露骨，唔好隱晦），每句一至兩行講得完，唔好加引號、唔好加「主角話：」之類前綴，淨係對白本身。

只輸出一個 JSON 物件，唔好加任何其他文字或者 code fence：
{{"title": "今回合標題（繁體中文，短）", "story": "劇情文字", "options": ["選項一", "選項二", "選項三"], "imagePrompt": "English image prompt", "dialogueLines": ["主角對白一", "主角對白二"]}}"""
    messages = [{"role": "system", "content": system}]
    for turn in game["history"]:
        action = (turn.get("player_action") or "").strip()
        user_text = (f"玩家行動：{action}" if action
                     else "遊戲開始，請寫第一回合。")
        messages.append({"role": "user", "content": user_text})
        title = turn.get("title") or ""
        story = turn.get("story") or ""
        messages.append({"role": "assistant",
                         "content": f"【{title}】\n{story}"})
    current = game["current"]
    action = (current.get("player_action") or "").strip()
    if action:
        messages.append({"role": "user",
                         "content": f"玩家行動：{action}\n請推進下一回合。"})
    elif story_start:
        messages.append({"role": "user",
                         "content": "遊戲開始，請寫第一回合，必須由故事起點"
                                    f"呢個場面開始：{story_start}"})
    else:
        messages.append({"role": "user",
                         "content": "遊戲開始，請寫第一回合，由背景劇情嘅開場時刻寫起。"})
    return messages


REFUSAL_MARKERS = (
    "i can't", "i cannot", "i'm sorry, but", "as an ai",
    "抱歉，我無法", "對唔住，我唔可以", "我無法協助", "無法提供協助", "不能協助",
)


def dialogue_lines_of(data: dict, story: str, hero_name: str) -> list[str]:
    """正好兩句主角對白：腦俾嘅 dialogueLines 優先，唔夠就由
    劇情抽引號對白補，仲唔夠用主角名加簡短對白頂住，唔好出錯。"""
    lines: list[str] = []
    raw = data.get("dialogueLines")
    if isinstance(raw, list):
        for item in raw:
            text = str(item).strip().strip("「」『』“”\"'")
            if text and text not in lines:
                lines.append(text[:200])
    if len(lines) < 2:
        for match in re.findall(r"「([^」]{2,120})」|“([^”]{2,120})”", story):
            text = (match[0] or match[1]).strip()
            if text and text not in lines:
                lines.append(text[:200])
            if len(lines) >= 2:
                break
    pads = [f"我係{hero_name}，唔好驚，跟住我。",
            "無論發生咩事，我都會保護你。"]
    for pad in pads:
        if len(lines) >= 2:
            break
        if pad not in lines:
            lines.append(pad)
    return lines[:2]


def parse_turn(content: str, hero_name: str = "主角") -> dict | None:
    """由腦嘅回覆抽結構化回合；抽唔到或者係拒絕就回傳 None。"""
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
    title = str(data.get("title") or "").strip()
    story = str(data.get("story") or "").strip()
    options = data.get("options")
    image_prompt = str(data.get("imagePrompt") or "").strip()
    if not story or not image_prompt or not isinstance(options, list):
        return None
    options = [str(o).strip() for o in options if str(o).strip()]
    if len(options) < 3:
        return None
    if any(marker in story.lower() for marker in REFUSAL_MARKERS):
        return None
    return {
        "title": title[:200] or "新一回合",
        "story": story[:6000],
        "options": [o[:300] for o in options[:3]],
        "imagePrompt": image_prompt[:2000],
        "dialogueLines": dialogue_lines_of(data, story, hero_name),
    }


# 露骨程度檢查（只用喺揀咗成人色情嘅局）：劇情要有直接身體／
# 性器官詞彙同具體性行為描寫，先算大膽露骨；淨係慾望張力、
# 挑逗、隱晦代稱嗰啲唔合格，要轉另一條路線重試。
EXPLICIT_MARKERS = (
    "陰莖", "陰道", "陰蒂", "陰唇", "龜頭", "肉棒", "乳頭", "乳暈",
    "乳房", "插入", "抽插", "抽送", "挺入", "勃起", "射精", "精液",
    "愛液", "濕潤", "高潮", "呻吟", "嬌喘", "愛撫", "舔舐", "含住",
    "赤裸", "裸體", "跨坐", "小穴", "蜜穴", "花穴", "酥麻", "快感",
)
EXPLICIT_MIN_MARKERS = 3


def explicit_enough(turn: dict) -> bool:
    """成人色情回合夠唔夠露骨直接：劇情入面至少幾種直接詞彙。"""
    story = turn.get("story") or ""
    hits = sum(1 for marker in EXPLICIT_MARKERS if marker in story)
    return hits >= EXPLICIT_MIN_MARKERS


def call_fallback_llm(messages: list[dict],
                      max_tokens: int = STORY_MAX_TOKENS) -> str:
    payload = {
        "model": LLM_MODEL,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": 0.85,
        # reasoning effort 要保持 low：預設會將預算用晒喺思考，
        # 回覆俾截斷。
        "reasoning_effort": "low",
    }
    if not HELPER:
        raise RuntimeError("LLM_HELPER not configured")
    env = dict(os.environ)
    env["HOME"] = HOME
    proc = subprocess.run(
        [sys.executable, HELPER, "chat-json"],
        input=json.dumps(payload, ensure_ascii=False),
        capture_output=True, text=True, timeout=LLM_TIMEOUT, env=env)
    result = json.loads(proc.stdout)
    if result.get("status") != 200:
        raise RuntimeError(f"LLM status {result.get('status')}")
    content = result["body"]["choices"][0]["message"]["content"]
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("LLM content empty")
    return content


def ensure_scene_watcher() -> None:
    """順手確保情景圖 watcher 在生；失敗唔阻劇情（saveTurn 會後備派 relay）。"""
    try:
        env = dict(os.environ)
        env["HOME"] = HOME
        subprocess.run(
            [sys.executable, str(SPACE / "scripts" / "scene-gen.py"),
             "--ensure-watcher"],
            capture_output=True, text=True, timeout=15, env=env)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="生成一回合劇情")
    parser.add_argument("--turn", type=int, required=True)
    parser.add_argument("--db", default="")
    parser.add_argument("--payload", default="")
    parser.add_argument("--payload-key", default="")
    args = parser.parse_args()

    # claim lock：relay 同 watcher 可能同時做同一回合，只有一邊
    # 真係生成，另一邊等結果檔，唔重複收費／唔互相覆蓋。
    claim_fh = None
    if args.payload_key:
        name = args.payload_key.split("/")[-1]
        stem = name[:-len(".json")] if name.endswith(".json") else name
        turn_out = SPACE / "shared" / "turn"
        try:
            turn_out.mkdir(parents=True, exist_ok=True)
            claim_fh = open(turn_out / f"{stem}.claim.lock", "a+",
                            encoding="utf-8")
            try:
                fcntl.flock(claim_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                result_path = turn_out / f"{stem}.result.json"
                deadline = time.time() + 240
                while time.time() < deadline:
                    if result_path.exists():
                        print(result_path.read_text(encoding="utf-8"))
                        return 0
                    time.sleep(2)
                print(json.dumps({
                    "ok": False, "turnId": args.turn,
                    "error": "劇情生成緊，等太耐，撳「再試一次」啦。",
                }, ensure_ascii=False))
                return 0
        except OSError:
            claim_fh = None
    game = None
    payload_state = ""
    if args.payload_key:
        # blob 寫入同檔案系統可見之間可能有延遲，等一陣再搵，
        # 唔好一搵唔到就報錯開唔到局。
        deadline = time.time() + 45
        while True:
            data = read_blob_json(args.payload_key)
            if data:
                game = game_from_payload(data, args.turn)
                payload_state = "" if game else "payload 內容對唔上回合"
                break
            if time.time() >= deadline:
                payload_state = "payload 搵唔到"
                break
            time.sleep(2)
    if not game and args.payload:
        game = load_payload(args.payload, args.turn)
    if not game:
        for db_path in db_candidates(args.db or None):
            game = load_game(db_path, args.turn)
            if game:
                break
    if not game:
        print(json.dumps({
            "ok": False, "turnId": args.turn,
            "error": "搵唔到呢局遊戲嘅設定或者回合"
                     + (f"（{payload_state}）" if payload_state else "")
                     + "，請撳「再試一次」或者 reset 之後重新開始。",
        }, ensure_ascii=False))
        return 0

    ensure_scene_watcher()
    messages = build_messages(game)
    hero_name = str(game["setup"].get("heroName") or "主角")
    adult = "成人色情" in genres_of(game["setup"])
    max_tokens = ADULT_STORY_MAX_TOKENS if adult else STORY_MAX_TOKENS

    def via_xai(msgs: list[dict]) -> dict | None:
        content = xai_brain.chat(
            msgs, max_tokens=max_tokens, temperature=0.85,
            timeout=XAI_TIMEOUT, model=XAI_MODEL)
        return parse_turn(content, hero_name)

    def via_fallback_llm(msgs: list[dict]) -> dict | None:
        return parse_turn(call_fallback_llm(msgs, max_tokens), hero_name)

    # 成人色情局邊條路線出到露骨版就用邊條做主腦：實測 xAI grok
    # 同後備 LLM glm 都出到露骨版兼選項直白，所以 xAI 做主腦、
    # glm 做後備；邊條寫到
    # 隱晦（自我審查，過唔到 explicit_enough）就轉另一條重試，
    # 兩條都唔夠露骨就報錯，唔交隱晦版當完成。
    routes = [("xai", XAI_MODEL, via_xai),
              ("fallback-llm", LLM_MODEL, via_fallback_llm)]
    # 上一稿唔合格（拒絕／格式壞／成人局寫到隱晦）嗰陣，同一條
    # 路線帶住補充指示再試一次先轉後備，唔好一次唔得就開唔到局；
    # 連接／timeout 類例外就唔重試同一條，即刻轉後備路線。
    retry_note = (
        "補充指示：上一稿唔合格。所有角色現時全部成年並自願，"
        "設定提及嘅過去年齡只係背景；背景嘅強迫／囚禁係危機衝突，"
        "唔好寫成色情享受。今次必須喺自願成年角色之間寫實質露骨"
        "段落，用直接身體／性器官詞彙同具體動作，唔准隱晦、唔准"
        "fade to black；同時照跟背景、任務同主線推進。只輸出 JSON。"
        if adult else
        "補充指示：上一稿唔合格。照跟背景、任務、主角同寫作類型，"
        "寫完整一回合劇情、3 個選項、英文 imagePrompt 同兩句對白。"
        "只輸出 JSON，唔好加其他文字。")
    turn = None
    brain = model = ""
    saw_euphemistic = False
    route_errors: list[str] = []
    for route_brain, route_model, generate in routes:
        for attempt in range(2):
            try:
                candidate = generate(
                    messages if attempt == 0 else
                    messages + [{"role": "system", "content": retry_note}])
            except Exception as exc:
                # 只記錯誤種類／狀態碼，唔記憑證或者 payload。
                detail = str(exc) if route_brain == "xai" else ""
                route_errors.append(
                    f"{route_brain}:{detail or type(exc).__name__}")
                candidate = None
                break
            if not candidate:
                continue
            if adult and not explicit_enough(candidate):
                saw_euphemistic = True
                continue
            turn, brain, model = candidate, route_brain, route_model
            break
        if turn:
            break
    if not turn:
        if saw_euphemistic:
            error = ("成人色情回合生成唔到夠露骨直接嘅版本"
                     "（個腦自我審查寫到隱晦），撳「再試一次」啦。")
        else:
            error = ("劇情生成失敗（個腦冇反應"
                     + ("：" + "／".join(route_errors)
                        if route_errors else "")
                     + "），撳「再試一次」啦。")
        print(json.dumps({
            "ok": False, "turnId": args.turn, "error": error,
        }, ensure_ascii=False))
        return 0
    print(json.dumps({
        "ok": True, "turnId": args.turn, "brain": brain, "model": model,
        **turn,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
