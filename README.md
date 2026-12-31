# 文字插圖劇集遊戲 · Illustrated Episode Game

一個回合制文字插圖劇集遊戲：開局填好背景、任務同主角，之後每一回合由 LLM
推進一集劇情、畀三個選項（或者自由輸入行動），再按該回合情景生成一張插圖，
仲可以播主角對白、回顧每一回合，甚至將情景圖變成 3 秒 loop 動畫。

A turn-based illustrated episode game: fill in the background, mission and
protagonist, then each turn an LLM advances the story by one episode, offers
three choices (or free-form input), and generates a scene illustration matched
to that turn — with dialogue playback, a scene review list, and an optional
3-second looping animation of the scene image.

> 本 repo 係一個 [Muse](https://muse.ai) Space 嘅公開源碼版。
> 前端同 server actions 用 Muse Space runtime（`@hatch/space-sdk`）；
> 故事、情景分析、生圖、語音全部經 `scripts/` 入面嘅 Python script
> 呼叫你自己設定嘅 provider，唔綁死任何私人服務。
>
> This repo is the public source of a [Muse](https://muse.ai) Space.
> The client and server actions run on the Muse Space runtime
> (`@hatch/space-sdk`); story, scene analysis, image generation and voice all
> go through the Python scripts in `scripts/` calling providers **you**
> configure — nothing is hard-wired to a private service.

## 功能 · Features

- **開局設定五欄**：背景劇情、任務、主角名稱、主角設定、故事起點
  （可留空，第一回合由嗰個場面開始）。預填一個可編輯嘅格鬥大賽例子。
  Five setup fields: background, mission, protagonist name, protagonist
  profile, and an optional story opening scene. A prefilled, editable
  fighting-tournament example is included.
- **寫作類型多選**：科幻／格鬥／文藝／成人色情，至少揀一個，可組合；
  類型會變成故事、對白、選項同畫面氛圍嘅風格指引。
  Multi-select writing genres (sci-fi / fighting / literary / adult),
  combinable; genres steer story, dialogue, choices and scene mood.
- **🎲 隨機生成**：按已剔類型生成五欄開局內容，填入輸入框俾你改先開局。
  Random setup generation from the ticked genres, filled in for you to edit.
- **每回合**：劇情文字即刻出 + 3 個選項 + 自由輸入；歷史回合可捲動回顧。
  Each turn: story text first, 3 choices plus free input, scrollable history.
- **情景圖**：生圖前先由 API model 分析該回合（關鍵瞬間、在場人物、服裝
  姿勢、真有嘅道具、鏡頭構圖），再按分析寫 prompt 去 ComfyUI 生圖，
  唔亂加人物道具；分析摘要可展開對照，失敗可重試／重新分析。
  Scene image: an API model first analyses the turn (key moment, who is
  present, outfits, poses, real props, camera), then writes the image prompt
  for ComfyUI — no invented people or props. Analysis is viewable; failures
  can be retried or re-analysed.
- **對白播放**：每回合兩句主角對白，撳情景圖 Play 用 Fish Audio 設定聲線
  合成播放，cache 重播唔再收費。
  Dialogue playback: two protagonist lines per turn, spoken in your
  configured Fish Audio voice, cached for free replays.
- **回顧 list**：右側（手機係抽屜）列出每回合縮圖、編號、標題，
  「現在」跳去最新回合，撳舊回合捲去嗰度。
  Review list: thumbnails, turn numbers and titles on the right (a drawer on
  phones), with a "now" jump to the latest turn.
- **⚡️ 動起來**：用情景圖做 ref 生成 3 秒 loop 動畫（HyperFlow Flash /
  MiniMax H3 ref2va，生成以分鐘計），cache 播放，可切返靜態圖。
  Animate: turn the scene image into a 3-second loop (HyperFlow Flash /
  MiniMax H3 ref2va; generation takes minutes), cached, switchable back.
- **Reset**：常駐 Reset 掣（要確認），清歷史、圖片、對白、動畫，
  保留開局輸入同類型選擇。
  Reset: always visible, confirmed, clears history/media but keeps setup.
- **持久化**：setup、回合、圖片、對白、動畫全部存 DB／blob，重開續玩。
  Persistence: setup, turns and media survive reopening.

## 架構 · Architecture

| 部分 Part | 預設 Default | 可替換 Replaceable via |
| --- | --- | --- |
| 故事腦 Story brain | xAI Grok（OAuth，`scripts/xai_brain.py`） | 改 `game-turn.py` 嘅 provider 呼叫，或者只用後備 LLM |
| 後備 LLM Fallback LLM | OpenAI-compatible chat（`LLM_HELPER`） | 任何 OpenAI-compatible API，見 `examples/` |
| 情景分析 Scene analysis | 同故事腦同一路線（主／後備互換） | 同上 |
| 情景圖 Scene image | 自己部 ComfyUI（`COMFYUI_BASE_URL` + workflow JSON） | 任何 ComfyUI workflow；可選本機 anima-cpu backup |
| 對白語音 Dialogue voice | Fish Audio（`FISH_TTS_HELPER` + 自己聲線 id） | 任何 TTS helper，合約見 `examples/` |
| ⚡️ 動畫 Animation | ComfyUI HyperFlow Flash / MiniMax H3 ref2va | 改 `anim-gen.py` 參數對返自己節點／模型 |
| 派工 Job dispatch | watcher daemon（`scene-gen.py --watch`）掃 job blob／DB，agent relay 後備 | — |
| 前端／後端 Client/server | React + Muse Space actions（SQLite + blobs） | 需要 Muse Space runtime |

流程 · Flow: 頁面 action 存 job（blob／DB）→ watcher 或 relay exec
`scripts/*.py` → script 呼叫 provider → 結果寫入 `shared/<kind>/` →
頁面 poll，server 將結果收編做 blob cache。劇情文字唔等生圖，
生圖失敗唔影響回合推進。

The page action stores a job (blob/DB) → the watcher or a relay execs a
script → the script calls your provider → results land in `shared/<kind>/` →
the page polls and the server caches them as blobs. Story text never waits
for the image, and image failures never block the game.

## 安裝同運行 · Setup & running

### 1. 前置條件 · Prerequisites

- Muse Space runtime（`@hatch/space-sdk` 由 runtime 提供，唔喺 npm 公開
  發布；冇 runtime 嘅話，`scripts/` 仍然可以獨立睇同改，client/server
  需要移植去你自己嘅框架）。
  The Muse Space runtime (`@hatch/space-sdk` is provided by the runtime,
  not published on npm; without it, `scripts/` still stand alone, but the
  client/server need porting to your own stack).
- Python 3.10+（scripts 只用標準庫；生圖裁邊用 Pillow，冇都行到）。
  Python 3.10+ (scripts are stdlib-only; Pillow is optional for trimming).
- 你自己嘅 provider 帳戶／服務：LLM（xAI OAuth 或 OpenAI-compatible API）、
  ComfyUI、Fish Audio（可選，冇就冇對白聲）。
  Your own provider accounts/services: an LLM (xAI OAuth or any
  OpenAI-compatible API), ComfyUI, and optionally Fish Audio for dialogue.

### 2. 設定環境變數 · Configure environment

```sh
cp .env.example .env.local   # 填自己嘅值，唔好 commit / Fill in your own values; never commit it
```

所有私人 endpoint、憑證路徑、聲線 id 都係環境變數，repo 入面只有
placeholder。詳見 `.env.example` 每項註解。

Every private endpoint, credential path and voice id is an environment
variable; the repo contains placeholders only. See `.env.example`.

### 3. Provider helper · Provider helpers

- `LLM_HELPER`：一個 Python script，`chat-json` 參數、stdin 收
  OpenAI-style payload、stdout 出 `{"status": 200, "body": {...}}`。
  `examples/llm-helper.example.py` 係一個可用嘅 OpenAI-compatible 實作。
- `FISH_TTS_HELPER`：收 `--text/--output/--reference-id/--model/--format`
  參數、寫出 WAV 檔。合約同骨架見 `examples/`。
- ComfyUI workflow：由你自己 ComfyUI 匯出 API 格式 workflow JSON，
  positive prompt 入面放 `<PROMPT>`，路徑填 `COMFYUI_WORKFLOW_FILE`
  （範例：`examples/comfyui-workflow.example.json`）。

### 4. 運行 · Run

喺 Muse 入面將呢個資料夾做一個 Space 匯入／建立，runtime 會 build
client、行 migrations、提供 actions。Watcher 會喺第一回合自動啟動
（`scene-gen.py --ensure-watcher`），或者手動行：

Import/create this folder as a Space in Muse; the runtime builds the
client, runs migrations and serves the actions. The watcher starts
automatically on the first turn, or run it manually:

```sh
python3 scripts/scene-gen.py --ensure-watcher
python3 scripts/scene-gen.py --watch        # 前景 daemon / foreground daemon
```

檢查 scripts 語法 · Sanity-check the scripts:

```sh
python3 -m py_compile scripts/*.py
```

## Repo 結構 · Layout

```
client/            React 前端（App、audio 播放、theme）
server/src/        Space actions、privileged handlers、DB schema
drizzle/           SQLite migrations
scripts/           game-turn（劇情）/ random-setup（隨機開局）/
                   scene-gen（情景分析＋生圖＋watcher）/
                   dialogue-speak（對白）/ anim-gen（⚡️動畫）/
                   xai_brain（xAI OAuth provider 範例）
examples/          設定範例同 provider helper 合約
shared/            runtime job 結果目錄（內容 gitignore，唔入 repo）
space.json         Space metadata
icon.webp          Space icon
```

## 注意事項 · Notes

- **成人內容**：成人色情類型只寫成年、自願角色之間嘅內容，唔寫未成年，
  唔將性暴力寫成色情享受。開唔開呢個類型、生成咩內容、符唔符合你所在地
  法律同 provider 條款，全部由使用者自己負責。
  Adult genre content is written only between adult, consenting characters —
  never minors, never sexual violence as titillation. Whether to enable it
  and whether generated content complies with your local law and provider
  terms is entirely your responsibility.
- **費用**：LLM、Fish Audio、GPU 生圖／動畫都可能收費或者食你自己部機
  資源；⚡️ 動畫生成以分鐘計。費用由使用者自己負責。
  LLM, Fish Audio and GPU generation may cost money or your own hardware
  time (animation takes minutes). Costs are yours.
- **憑證安全**：API key／token 只放環境變數或者 provider helper 自己嘅
  secret store，永遠唔好 commit 入 repo；`.gitignore` 已擋 `.env*`
  （範例除外）、DB、log、生成媒體。
  Keep keys/tokens in environment variables or your helper's secret store;
  never commit them. `.gitignore` blocks env files, DBs, logs and media.
- **預填例子**：開局預填係一個格鬥大賽同人例子，純粹示範欄位點填，
  可自由改寫；相關角色／作品版權屬原權利人。
  The prefilled setup is a fighting-tournament fan example showing how the
  fields work; rewrite it freely. Character/work rights belong to their
  owners.
- 生圖模型背景招牌文字可能出亂碼；判斷張圖啱唔啱以人物、地點、動作、
  道具為準，唔啱可以用「重新分析生圖」。
  Background sign text from image models can be gibberish; judge scenes by
  people, place, action and props, and re-analyse if it mismatches.

## License

[MIT](LICENSE) © 2026 leesixai-ux
