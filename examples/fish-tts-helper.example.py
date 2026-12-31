#!/usr/bin/env python3
"""FISH_TTS_HELPER 骨架：參數合約示範，API 呼叫要自己填。

scripts/dialogue-speak.py 會咁呼叫：
  python3 fish-tts-helper.py --text "..." --output out.wav \
      --reference-id <your voice id> --model <model> \
      --format wav --temperature 0.7

成功要寫出 WAV 檔去 --output 並 exit 0；失敗 exit 非 0。
Fish Audio API key 用自己帳戶、放自己環境變數（例如 FISH_API_KEY），
永遠唔好寫入 repo 或者印入 log。
"""
import argparse
import os
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Fish Audio TTS helper")
    parser.add_argument("--text", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--reference-id", required=True)
    parser.add_argument("--model", default="")
    parser.add_argument("--format", default="wav")
    parser.add_argument("--temperature", type=float, default=0.7)
    args = parser.parse_args()

    api_key = os.environ.get("FISH_API_KEY", "")
    if not api_key:
        print("FISH_API_KEY not set", file=sys.stderr)
        return 1

    # TODO: 用你自己嘅 Fish Audio 帳戶呼叫 TTS API，
    # 將合成嘅 WAV bytes 寫入 args.output。
    # Call the Fish Audio TTS API with your own account and write
    # the resulting WAV bytes to args.output.
    print("not implemented: fill in your Fish Audio API call", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
