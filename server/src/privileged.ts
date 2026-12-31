// 情景圖結果檔嘅讀取（privileged handler）。
//
// Space 後端自己生成唔到圖
// ——handler 只見到 space 資料夾（唯讀），讀唔到 space 以外嘅
// Cloudflare Access token，spawn 嘅子程序會跟呼叫一齊死。
// scripts/scene-gen.py（watcher daemon，或者後備 agent relay
// 直接 exec）先喺用戶 ComfyUI 用 🧸 workflow 生成，ComfyUI 連唔到／
// 失敗／等超過 90 秒就自動轉 本機 anima-cpu 🧸 backup（CPU 生成，
// 約 2–3 分鐘），寫入
// shared/scene/<jobId>.img + <jobId>.json；呢度將結果交俾
// getState 收編做 blob，順便報告 watcher 仲在唔在生（heartbeat
// 新鮮就派俾佢做，唔新鮮就後備 agent relay）。
//
// schema 寫喺每個 contract 入面：build 只複製 contract 定義本身
// 嘅文字。
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const contracts = definePrivilegedContracts({
  readImageResult: {
    // jobId 係 "" 就只問 watcher 在唔在生。
    request: z.object({ jobId: z.string().regex(/^[A-Za-z0-9-]{0,80}$/) }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      superseded: z.boolean(),
      error: z.string().nullable(),
      imageBase64: z.string(),
      watcherAlive: z.boolean(),
      // 生圖前分析步驟嘅階段同成果（progress／結果檔帶返嚟）：
      // stage 畀頁面顯示「分析情景中…／生成情景圖中…」，
      // sceneAnalysis／scenePrompt 存入回合紀錄。
      stage: z.enum(["none", "analyzing", "generating"]),
      sceneAnalysis: z.string().nullable(),
      scenePrompt: z.string().nullable(),
      analysisFallback: z.boolean(),
      analysisMs: z.number().nullable(),
      // 生成路線：pc = ComfyUI 主路線，vm = 本機 backup；
      // imageStartedAt 係現行路線開始嘅 epoch ms（顯示已等時間）。
      imageSource: z.enum(["pc", "vm"]).nullable(),
      imageStartedAt: z.number().nullable(),
    }),
    timeoutMs: 30_000,
  },
  readAudioResult: {
    // 對白聲：scripts/dialogue-speak.py（Fish Audio 設定聲線）寫入
    // shared/audio/<jobId>.wav + <jobId>.json，呢度交俾 getState
    // 收編做 blob，頁面之後由 blob 播，重播唔再合成。
    request: z.object({ jobId: z.string().regex(/^[A-Za-z0-9-]{1,80}$/) }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      error: z.string().nullable(),
      audioBase64: z.string(),
    }),
    timeoutMs: 30_000,
  },
  readAnimResult: {
    // ⚡️ 動起來：scripts/anim-gen.py（HyperFlow Flash，情景圖做
    // ref）寫入 shared/anim/<jobId>.mp4 + <jobId>.json，呢度交
    // 俾 getState 收編做 blob cache，頁面 loop 播放。
    request: z.object({ jobId: z.string().regex(/^[A-Za-z0-9-]{1,80}$/) }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      superseded: z.boolean(),
      error: z.string().nullable(),
      videoBase64: z.string(),
      motionPrompt: z.string().nullable(),
      width: z.number().nullable(),
      height: z.number().nullable(),
    }),
    timeoutMs: 60_000,
  },
  readTurnResult: {
    // watcher 生成好嘅回合結果（shared/turn/<name>.result.json）；
    // name 係 turn payload blob 名（唔連 .json）。
    request: z.object({
      name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/),
    }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      title: z.string(),
      story: z.string(),
      options: z.array(z.string()),
      imagePrompt: z.string(),
      dialogueLines: z.array(z.string()),
      error: z.string().nullable(),
    }),
    timeoutMs: 30_000,
  },
  readSetupResult: {
    // watcher／relay 生成好嘅隨機 setup 結果
    // （shared/setup/<nonce>.result.json）。
    request: z.object({
      nonce: z.string().regex(/^[A-Za-z0-9-]{1,80}$/),
    }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      background: z.string(),
      mission: z.string(),
      heroName: z.string(),
      heroDesc: z.string(),
      storyStart: z.string(),
      error: z.string().nullable(),
    }),
    timeoutMs: 30_000,
  },
  generateTurn: {
    // 劇情生成直接路線：exec scripts/game-turn.py（xAI grok 主、
    // 後備 LLM glm），唔使經 agent
    // relay 派工，開局唔會因為 relay 派唔到／額度問題卡住；
    // 直接路線失敗先由 action 後備派 relay。payloadKey 係
    // action 存好嘅回合內容 blob，script 由 blob index 讀。
    request: z.object({
      turnId: z.number().int().positive(),
      payloadKey: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,160}$/)
        .nullable(),
    }),
    response: z.object({
      ok: z.boolean(),
      title: z.string(),
      story: z.string(),
      options: z.array(z.string()),
      imagePrompt: z.string(),
      dialogueLines: z.array(z.string()),
      error: z.string().nullable(),
    }),
    timeoutMs: 240_000,
  },
});

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export const handlers = definePrivilegedHandlers(contracts, {
  async readImageResult({ jobId }) {
    const dir = join(process.cwd(), "shared", "scene");
    let watcherAlive = false;
    try {
      // heartbeat 新鮮兼係現行版本先算在生；舊版 watcher（例如未有
      // 成人色情裸露檢查）要當唔在生，等後備 relay exec 新 code，
      // 佢會順手 ensure 新 watcher。版本同 scene-gen.py 同步。
      const heartbeat = JSON.parse(
        readFileSync(join(dir, "watcher.json"), "utf8"),
      ) as { version?: unknown };
      watcherAlive =
        Date.now() - statSync(join(dir, "watcher.json")).mtimeMs < 180_000 &&
        heartbeat.version === 13;
    } catch {
      watcherAlive = false;
    }
    const none = {
      found: false,
      ok: false,
      superseded: false,
      error: null,
      imageBase64: "",
      watcherAlive,
      stage: "none" as const,
      sceneAnalysis: null,
      scenePrompt: null,
      analysisFallback: false,
      analysisMs: null,
      imageSource: null,
      imageStartedAt: null,
    };
    if (!jobId) return none;
    type SceneMeta = {
      stage?: string;
      sceneAnalysis?: string | null;
      scenePrompt?: string | null;
      analysisFallback?: boolean;
      analysisMs?: number | null;
      imageSource?: string | null;
      imageStartedAt?: number | null;
    };
    const metaOf = (
      value: SceneMeta,
    ): {
      stage: "none" | "analyzing" | "generating";
      sceneAnalysis: string | null;
      scenePrompt: string | null;
      analysisFallback: boolean;
      analysisMs: number | null;
      imageSource: "pc" | "vm" | null;
      imageStartedAt: number | null;
    } => ({
      stage:
        value.stage === "analyzing" || value.stage === "generating"
          ? value.stage
          : "none",
      sceneAnalysis:
        typeof value.sceneAnalysis === "string" ? value.sceneAnalysis : null,
      scenePrompt:
        typeof value.scenePrompt === "string" ? value.scenePrompt : null,
      analysisFallback: value.analysisFallback === true,
      analysisMs:
        typeof value.analysisMs === "number" ? value.analysisMs : null,
      imageSource:
        value.imageSource === "pc" || value.imageSource === "vm"
          ? value.imageSource
          : null,
      imageStartedAt:
        typeof value.imageStartedAt === "number" ? value.imageStartedAt : null,
    });
    const raw = readText(join(dir, `${jobId}.json`));
    if (!raw) {
      // 未有結果：睇 progress 檔去到邊一步（分析定生成）。
      const progressRaw = readText(join(dir, `${jobId}.progress.json`));
      if (!progressRaw) return none;
      try {
        return { ...none, ...metaOf(JSON.parse(progressRaw) as SceneMeta) };
      } catch {
        return none;
      }
    }
    try {
      const result = JSON.parse(raw) as SceneMeta & {
        ok?: boolean;
        superseded?: boolean;
        error?: string | null;
      };
      const meta = metaOf(result);
      if (result.superseded) {
        return { ...none, ...meta, found: true, superseded: true };
      }
      if (!result.ok) {
        return {
          ...none,
          ...meta,
          found: true,
          error: typeof result.error === "string" ? result.error : null,
        };
      }
      const imagePath = join(dir, `${jobId}.img`);
      if (!existsSync(imagePath)) return { ...none, ...meta };
      return {
        ...none,
        ...meta,
        found: true,
        ok: true,
        imageBase64: readFileSync(imagePath).toString("base64"),
      };
    } catch {
      return none;
    }
  },

  async readAudioResult({ jobId }) {
    const dir = join(process.cwd(), "shared", "audio");
    const none = { found: false, ok: false, error: null, audioBase64: "" };
    const raw = readText(join(dir, `${jobId}.json`));
    if (!raw) return none;
    try {
      const result = JSON.parse(raw) as { ok?: boolean; error?: string | null };
      if (!result.ok) {
        return {
          ...none,
          found: true,
          error: typeof result.error === "string" ? result.error : null,
        };
      }
      const audioPath = join(dir, `${jobId}.wav`);
      if (!existsSync(audioPath)) return none;
      return {
        ...none,
        found: true,
        ok: true,
        audioBase64: readFileSync(audioPath).toString("base64"),
      };
    } catch {
      return none;
    }
  },

  async readAnimResult({ jobId }) {
    const dir = join(process.cwd(), "shared", "anim");
    const none = {
      found: false,
      ok: false,
      superseded: false,
      error: null,
      videoBase64: "",
      motionPrompt: null,
      width: null,
      height: null,
    };
    const raw = readText(join(dir, `${jobId}.json`));
    if (!raw) return none;
    try {
      const result = JSON.parse(raw) as {
        ok?: boolean;
        superseded?: boolean;
        error?: string | null;
        motionPrompt?: string | null;
        width?: number | null;
        height?: number | null;
      };
      const meta = {
        motionPrompt:
          typeof result.motionPrompt === "string" ? result.motionPrompt : null,
        width: typeof result.width === "number" ? result.width : null,
        height: typeof result.height === "number" ? result.height : null,
      };
      if (result.superseded) {
        return { ...none, ...meta, found: true, superseded: true };
      }
      if (!result.ok) {
        return {
          ...none,
          ...meta,
          found: true,
          error: typeof result.error === "string" ? result.error : null,
        };
      }
      const videoPath = join(dir, `${jobId}.mp4`);
      if (!existsSync(videoPath)) return { ...none, ...meta };
      return {
        ...none,
        ...meta,
        found: true,
        ok: true,
        videoBase64: readFileSync(videoPath).toString("base64"),
      };
    } catch {
      return none;
    }
  },

  async readTurnResult({ name }) {
    const none = {
      found: false,
      ok: false,
      title: "",
      story: "",
      options: [] as string[],
      imagePrompt: "",
      dialogueLines: [] as string[],
      error: null,
    };
    if (name.includes("..")) return none;
    const raw = readText(
      join(process.cwd(), "shared", "turn", `${name}.result.json`),
    );
    if (!raw) return none;
    try {
      const result = JSON.parse(raw) as Record<string, unknown>;
      const strings = (value: unknown) =>
        Array.isArray(value)
          ? value.filter((x): x is string => typeof x === "string")
          : [];
      return {
        found: true,
        ok: result.ok === true,
        title: typeof result.title === "string" ? result.title : "",
        story: typeof result.story === "string" ? result.story : "",
        options: strings(result.options),
        imagePrompt:
          typeof result.imagePrompt === "string" ? result.imagePrompt : "",
        dialogueLines: strings(result.dialogueLines),
        error: typeof result.error === "string" ? result.error : null,
      };
    } catch {
      return none;
    }
  },

  async readSetupResult({ nonce }) {
    const none = {
      found: false,
      ok: false,
      background: "",
      mission: "",
      heroName: "",
      heroDesc: "",
      storyStart: "",
      error: null,
    };
    const raw = readText(
      join(process.cwd(), "shared", "setup", `${nonce}.result.json`),
    );
    if (!raw) return none;
    try {
      const result = JSON.parse(raw) as Record<string, unknown>;
      const text = (key: string) =>
        typeof result[key] === "string" ? (result[key] as string) : "";
      return {
        found: true,
        ok: result.ok === true,
        background: text("background"),
        mission: text("mission"),
        heroName: text("heroName"),
        heroDesc: text("heroDesc"),
        storyStart: text("storyStart"),
        error: typeof result.error === "string" ? result.error : null,
      };
    } catch {
      return none;
    }
  },

  async generateTurn({ turnId, payloadKey }) {
    const fail = (error: string) => ({
      ok: false,
      title: "",
      story: "",
      options: [] as string[],
      imagePrompt: "",
      dialogueLines: [] as string[],
      error,
    });
    let stdout: string;
    try {
      ({ stdout } = await runFile(
        "python3",
        [
          join(process.cwd(), "scripts", "game-turn.py"),
          "--turn",
          String(turnId),
          "--db",
          join(process.cwd(), "app.db"),
          ...(payloadKey ? ["--payload-key", payloadKey] : []),
        ],
        225_000,
      ));
    } catch {
      return fail("劇情生成 script 行唔到，請再試一次。");
    }
    try {
      const lines = stdout.trim().split("\n");
      const result = JSON.parse(lines[lines.length - 1] ?? "") as {
        ok?: boolean;
        title?: unknown;
        story?: unknown;
        options?: unknown;
        imagePrompt?: unknown;
        dialogueLines?: unknown;
        error?: unknown;
      };
      if (!result.ok) {
        return fail(
          typeof result.error === "string" && result.error
            ? result.error
            : "劇情生成失敗，請再試一次。",
        );
      }
      const options = Array.isArray(result.options)
        ? result.options.filter((o): o is string => typeof o === "string")
        : [];
      if (
        typeof result.story !== "string" ||
        !result.story ||
        typeof result.imagePrompt !== "string" ||
        !result.imagePrompt ||
        options.length < 3
      ) {
        return fail("劇情生成結果唔完整，請再試一次。");
      }
      return {
        ok: true,
        title: typeof result.title === "string" ? result.title : "新一回合",
        story: result.story,
        options: options.slice(0, 3),
        imagePrompt: result.imagePrompt,
        dialogueLines: Array.isArray(result.dialogueLines)
          ? result.dialogueLines.filter(
              (l): l is string => typeof l === "string",
            )
          : [],
        error: null,
      };
    } catch {
      return fail("劇情生成結果讀唔到，請再試一次。");
    }
  },
});

function runFile(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      },
    );
  });
}
