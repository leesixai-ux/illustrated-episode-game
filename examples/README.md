# 設定範例 · Configuration examples

呢度啲檔全部係範例／合約說明，真值填喺 `.env.local` 或者你自己嘅
helper 入面，唔好 commit。

Everything here is an example or a contract. Real values go in `.env.local`
or your own helpers — never commit them.

## LLM_HELPER 合約 · contract

`scripts/game-turn.py`、`scene-gen.py`、`anim-gen.py`、`random-setup.py`
嘅後備 LLM 路線會咁呼叫你個 helper：

```sh
python3 "$LLM_HELPER" chat-json   # stdin: JSON payload
```

- stdin payload：`{"model", "messages", "max_tokens", "temperature",
  "reasoning_effort"}`（OpenAI chat-completions 形狀）。
- stdout：一行 JSON `{"status": 200, "body": <OpenAI-style response>}`，
  `body.choices[0].message.content` 係回覆文字。
- API key 只留喺 helper 自己嘅環境，唔好印出嚟。

`llm-helper.example.py` 係一個即用嘅 OpenAI-compatible 實作，
讀 `LLM_API_BASE_URL` / `LLM_API_KEY` 環境變數。

## FISH_TTS_HELPER 合約 · contract

`scripts/dialogue-speak.py` 會咁呼叫：

```sh
python3 "$FISH_TTS_HELPER" --text "<兩句對白>" --output out.wav \
  --reference-id "$FISH_VOICE_REFERENCE_ID" --model "$FISH_TTS_MODEL" \
  --format wav --temperature 0.7
```

- 成功：寫出 WAV 檔去 `--output`，exit 0。
- 失敗：exit 非 0（唔好將 key 或者對白文字印入 log）。
- 點呼叫 Fish Audio API 由你自己 helper 負責（用自己帳戶同 key）；
  `fish-tts-helper.example.py` 係參數解析骨架，入面標咗要填嘅位。

## ComfyUI workflow

`comfyui-workflow.example.json` 係 API 格式 workflow 骨架：positive
prompt 入面要有 `<PROMPT>`（script 會換成情景 prompt），seed 欄位
script 會隨機化。實際用嗰陣，由你自己 ComfyUI 匯出你調好嘅 workflow
（模型、LoRA、steps、尺寸跟你部機），路徑填 `COMFYUI_WORKFLOW_FILE`。

## 聲線 config · Voice config

`voice-config.example.json`：`VOICE_CONFIG_FILE` 指去一份咁嘅 JSON，
或者直接用 `FISH_VOICE_REFERENCE_ID` / `FISH_TTS_MODEL` 環境變數。
