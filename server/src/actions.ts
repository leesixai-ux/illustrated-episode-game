// 文字插圖劇集遊戲：server actions。
//
// 玩法照今次對話入面玩緊嘅遊戲：開始時輸入背景劇情、任務、
// 主角，之後每一回合玩家揀一個選項或者自由輸入行動，遊戲推進
// 一集劇情，並用 🧸 生成當時情景插圖。Reset 清除劇情歷史、
// 情景圖同進度，返去開始畫面（輸入欄內容保留）。
//
// 引擎唔經 Muse agent turn：
// 劇情腦係可替換 provider，預設 xAI OAuth grok（後備 LLM
// glm 後備），由 scripts/game-turn.py 直接呼叫——薄 agent
// relay 一次 exec 加一次 saveTurn，唔作劇情；relay 派唔到先
// 後備經 privileged handler 直接 exec 生成，用戶撳再試就先試
// 直接路線，開局唔會俾單一派工失敗卡死。情景圖唔再
// 直接用劇情腦順手寫嘅 prompt：scripts/scene-gen.py 先另外呼叫
// API model 分析該回合（關鍵瞬間、人物企位、道具、鏡頭），按
// 分析寫 prompt，先喺你自己部 ComfyUI 用
// workflow 生成（workflow 讀 COMFYUI_WORKFLOW_FILE），寫入
// shared/scene/<jobId>.img + .json；頁面 poll getState 嗰陣經
// privileged handler 收編做 blob。冇 watcher 在生嗰陣先後備用
// 薄 agent relay 直接 exec 一個圖片 job。每回合情景圖有
// 「⚡️ 動起來」掣：scripts/anim-gen.py 用情景圖做 ref、⚡️
// HyperFlow Flash（ref2va、6 steps、length 73）生成 3 秒 loop
// mp4，motion prompt 由 API model 按該回合劇情／情景分析寫；
// watcher 同圖片 job 串行做，冇 watcher 先後備 relay，結果
// shared/anim/<jobId>.mp4 收編做 blob cache，重新生圖或者
// reset 清走。後端自己做唔到呢啲：
// handler 讀唔到 space 資料夾以外嘅 token，子程序跟呼叫一齊死
// （實測驗證過）。
//
// agent 呼叫嘅 actions（saveTurn、failTurn、imageAck）唔呼叫
// ctx.invalidateQueries()，頁面改用 poll。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import { contracts } from "@space/privileged";
import * as schema from "./schema";

const setupSchema = z.object({
  background: z.string().trim().min(1, "請輸入背景劇情").max(2000),
  mission: z.string().trim().min(1, "請輸入任務").max(1000),
  heroName: z.string().trim().min(1, "請輸入主角名稱").max(100),
  heroDesc: z.string().trim().max(1000).default(""),
  // 故事起點：第一回合由呢個場面開始寫；可留空，留空照舊由
  // 背景劇情開局。舊 setup 冇呢欄預設空字串，唔出錯。
  storyStart: z.string().trim().max(1000).default(""),
  // 寫作類型（可多選，至少一個）：成局劇情嘅風格指引，劇情腦
  // 同情景分析都讀佢。舊局 setup 冇呢欄就預設格鬥（預填例子）。
  genres: z
    .array(z.enum(["科幻", "格鬥", "文藝", "成人色情"]))
    .min(1, "請至少揀一個寫作類型")
    .max(4)
    .refine((genres) => new Set(genres).size === genres.length, {
      message: "寫作類型唔好重複",
    })
    .default(["格鬥"]),
});
type Setup = z.infer<typeof setupSchema>;

const turnSchema = z.object({
  id: z.number(),
  round: z.number(),
  playerAction: z.string().nullable(),
  status: z.enum(["pending", "done", "error"]),
  title: z.string().nullable(),
  story: z.string().nullable(),
  options: z.array(z.string()),
  imageStatus: z.enum(["none", "pending", "done", "error"]),
  imageError: z.string().nullable(),
  imageUrl: z.string().nullable(),
  // 生圖去到邊一步（分析情景中／生成情景圖中）；分析失敗用舊
  // prompt 生圖會標示；分析摘要畀用戶對照張圖點解咁畫。
  imageStage: z.enum(["none", "analyzing", "generating"]),
  // 生成路線／來源：pc = ComfyUI，vm = 本機 anima-cpu backup；
  // imageStartedAt 係現行路線開始時間（顯示已等幾耐）。
  imageSource: z.enum(["pc", "vm"]).nullable(),
  imageStartedAt: z.string().nullable(),
  analysisFallback: z.boolean(),
  sceneAnalysis: z
    .object({
      keyMoment: z.string(),
      location: z.string(),
      timeLighting: z.string(),
      characters: z.array(z.string()),
      props: z.array(z.string()),
      camera: z.string(),
      analysisMs: z.number().nullable(),
    })
    .nullable(),
  scenePrompt: z.string().nullable(),
  // 正好兩句主角對白（done 回合先有；舊回合由劇情抽引號對白補）。
  dialogueLines: z.array(z.string()),
  audioStatus: z.enum(["none", "pending", "done", "error"]),
  audioError: z.string().nullable(),
  audioUrl: z.string().nullable(),
  // ⚡️ 動起來：3 秒 loop 動畫（生成以分鐘計，animStartedAt
  // 畀頁面顯示已等幾耐；生成好 cache 喺 blob，重播唔重新生成）。
  animStatus: z.enum(["none", "pending", "done", "error"]),
  animError: z.string().nullable(),
  animUrl: z.string().nullable(),
  animPrompt: z.string().nullable(),
  animStartedAt: z.string().nullable(),
  animWidth: z.number().nullable(),
  animHeight: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
});

const stateResponse = z.object({
  setup: setupSchema.nullable(),
  turns: z.array(turnSchema),
  watcherAlive: z.boolean(),
});
type GameState = z.infer<typeof stateResponse>;

type TurnRow = typeof schema.turns.$inferSelect;
type ImageJob = {
  jobId: string;
  turnId: number;
  // 劇情腦舊 prompt：分析失敗嗰陣嘅 fallback。
  imagePrompt: string;
  // analyze = 先用 API model 分析回合再寫 prompt；reuse = 重用存好嗰份。
  mode: "analyze" | "reuse";
  scenePrompt: string | null;
  // 分析要讀邊個 app.db（耐用定 sandbox 副本），唔好撞回合編號。
  dbPath: string | null;
};
type AudioJob = { jobId: string; turnId: number; lines: string[] };
type AnimJob = {
  jobId: string;
  turnId: number;
  // ⚡️ ref 情景圖：shared/scene 結果檔或者 blob 本體，script 自己搵。
  imageJobId: string | null;
  imageBlobKey: string | null;
  dbPath: string | null;
};

async function readSettings(ctx: Ctx): Promise<Map<string, string>> {
  const rows = await ctx.db<typeof schema>().select().from(schema.settings);
  return new Map(rows.map((r) => [r.key, r.value]));
}

async function writeSetting(ctx: Ctx, key: string, value: string | null): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (value === null) {
    await db.delete(schema.settings).where(eq(schema.settings.key, key));
  } else {
    await db
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
  }
}

function setupOf(settings: Map<string, string>): Setup | null {
  const raw = settings.get("setup");
  if (!raw) return null;
  try {
    const parsed = setupSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function imageJobOf(raw: string | undefined): ImageJob | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ImageJob>;
    if (parsed.jobId && parsed.turnId && parsed.imagePrompt) {
      return {
        jobId: parsed.jobId,
        turnId: parsed.turnId,
        imagePrompt: parsed.imagePrompt,
        mode: parsed.mode === "reuse" ? "reuse" : "analyze",
        scenePrompt:
          typeof parsed.scenePrompt === "string" ? parsed.scenePrompt : null,
        dbPath: typeof parsed.dbPath === "string" ? parsed.dbPath : null,
      };
    }
  } catch {
    // 格式壞咗當冇 job。
  }
  return null;
}

function imageQueueOf(settings: Map<string, string>): ImageJob[] {
  const raw = settings.get("image-queue");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => imageJobOf(JSON.stringify(item)))
      .filter((job): job is ImageJob => job !== null);
  } catch {
    return [];
  }
}

function audioJobOf(raw: string | undefined): AudioJob | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AudioJob>;
    if (
      parsed.jobId &&
      parsed.turnId &&
      Array.isArray(parsed.lines) &&
      parsed.lines.length > 0
    ) {
      return {
        jobId: parsed.jobId,
        turnId: parsed.turnId,
        lines: parsed.lines.filter((l): l is string => typeof l === "string"),
      };
    }
  } catch {
    // 格式壞咗當冇 job。
  }
  return null;
}

function audioQueueOf(settings: Map<string, string>): AudioJob[] {
  const raw = settings.get("audio-queue");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => audioJobOf(JSON.stringify(item)))
      .filter((job): job is AudioJob => job !== null);
  } catch {
    return [];
  }
}

function animJobOf(raw: string | undefined): AnimJob | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AnimJob>;
    if (parsed.jobId && parsed.turnId) {
      return {
        jobId: parsed.jobId,
        turnId: parsed.turnId,
        imageJobId:
          typeof parsed.imageJobId === "string" ? parsed.imageJobId : null,
        imageBlobKey:
          typeof parsed.imageBlobKey === "string" ? parsed.imageBlobKey : null,
        dbPath: typeof parsed.dbPath === "string" ? parsed.dbPath : null,
      };
    }
  } catch {
    // 格式壞咗當冇 job。
  }
  return null;
}

function animQueueOf(settings: Map<string, string>): AnimJob[] {
  const raw = settings.get("anim-queue");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => animJobOf(JSON.stringify(item)))
      .filter((job): job is AnimJob => job !== null);
  } catch {
    return [];
  }
}

/** 記錄已清除 job，等 watcher 掃尾刪結果檔（reset／重新生圖）。 */
async function recordClearedJobs(
  ctx: Ctx,
  key: string,
  cleared: string[],
): Promise<void> {
  if (cleared.length === 0) return;
  const settings = await readSettings(ctx);
  let previous: string[] = [];
  try {
    const parsed = JSON.parse(settings.get(key) ?? "[]") as unknown;
    if (Array.isArray(parsed)) {
      previous = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    previous = [];
  }
  await writeSetting(
    ctx,
    key,
    JSON.stringify([...previous, ...cleared].slice(-200)),
  );
}

/**
 * 正好兩句主角對白：腦俾嘅 dialogueLines 優先，唔夠由劇情抽
 * 引號對白補（舊回合冇 dialogue_lines 都係咁），仲唔夠用主角名
 * 加簡短對白頂住，唔好出錯。同 scripts/game-turn.py 同一邏輯。
 */
function resolveDialogueLines(
  provided: string[] | null | undefined,
  story: string | null,
  heroName: string,
): string[] {
  const lines: string[] = [];
  const push = (text: string) => {
    const clean = text.trim().replace(/^[「」『』“”"']+|[「」『』“”"']+$/g, "").trim();
    if (clean !== "" && !lines.includes(clean)) lines.push(clean.slice(0, 200));
  };
  for (const line of provided ?? []) push(line);
  if (lines.length < 2 && story) {
    for (const match of story.matchAll(/「([^」]{2,120})」|“([^”]{2,120})”/g)) {
      push(match[1] ?? match[2] ?? "");
      if (lines.length >= 2) break;
    }
  }
  for (const pad of [
    `我係${heroName}，唔好驚，跟住我。`,
    "無論發生咩事，我都會保護你。",
  ]) {
    if (lines.length >= 2) break;
    push(pad);
  }
  return lines.slice(0, 2);
}

function storedDialogueLines(row: TurnRow): string[] | null {
  if (!row.dialogueLines) return null;
  try {
    const parsed = JSON.parse(row.dialogueLines) as unknown;
    if (!Array.isArray(parsed)) return null;
    const lines = parsed.filter(
      (l): l is string => typeof l === "string" && l.trim() !== "",
    );
    return lines.length > 0 ? lines : null;
  } catch {
    return null;
  }
}

/** 存好嘅情景分析 JSON 抽摘要畀頁面顯示；fallback／壞格式回傳 null。 */
function sceneAnalysisOf(row: TurnRow): GameState["turns"][number]["sceneAnalysis"] {
  if (!row.sceneAnalysis) return null;
  try {
    const parsed = JSON.parse(row.sceneAnalysis) as Record<string, unknown>;
    if (parsed.fallback === true || typeof parsed.keyMoment !== "string") {
      return null;
    }
    const text = (key: string) =>
      typeof parsed[key] === "string" ? (parsed[key] as string) : "";
    const people = Array.isArray(parsed.charactersPresent)
      ? parsed.charactersPresent
          .map((p) =>
            p && typeof p === "object" && "name" in p
              ? String((p as { name: unknown }).name)
              : "",
          )
          .filter((name) => name !== "")
      : [];
    const meta =
      parsed._meta && typeof parsed._meta === "object"
        ? (parsed._meta as Record<string, unknown>)
        : {};
    return {
      keyMoment: text("keyMoment"),
      location: text("location"),
      timeLighting: text("timeLighting"),
      characters: people,
      props: Array.isArray(parsed.props)
        ? parsed.props.filter((p): p is string => typeof p === "string")
        : [],
      camera: text("camera"),
      analysisMs:
        typeof meta.analysisMs === "number" ? meta.analysisMs : null,
    };
  } catch {
    return null;
  }
}

function optionsOf(row: TurnRow): string[] {
  if (!row.options) return [];
  try {
    const parsed = JSON.parse(row.options) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((o): o is string => typeof o === "string")
      : [];
  } catch {
    return [];
  }
}

function newJobId(): string {
  return `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 派工 payload：將回合／job 內容存入 blob（key = <dir>-job/<name>，
 * turn payload key 帶 nonce），relay script 同 watcher 由 blob
 * index 搵返嚟讀。之前 script 靠自己搵 app.db（耐用 DB + 新鮮
 * sandbox 副本），但 audit／遊客 sandbox 嘅 DB 唔喺嗰啲路徑／
 * 副本主檔 mtime 太舊俾新鮮過濾掉，介面開局就會「搵唔到呢局
 * 遊戲嘅設定或者回合」；privileged handler 檔案系統唯讀，寫唔到
 * shared/ 檔案，所以用 blob 做派工通道。正式版同實測行同一條
 * 路，唔再靠 DB 路徑猜。存唔到就回傳 false，派工照舊行 DB
 * 後備路線。
 */
function jobBlobKey(dir: string, name: string): string {
  return `${dir}-job/${name}`;
}

async function writeJobFile(
  ctx: Ctx,
  dir: "turn" | "scene" | "audio" | "anim" | "setup",
  name: string,
  value: unknown,
): Promise<boolean> {
  try {
    await ctx.blobs.put(
      jobBlobKey(dir, name),
      new TextEncoder().encode(JSON.stringify(value)),
      { contentType: "application/json" },
    );
    return true;
  } catch {
    return false;
  }
}

/** 刪走 payload blob（reset／取代 job）；script 搵唔到就知已取消。 */
async function deleteJobFiles(
  ctx: Ctx,
  dir: "turn" | "scene" | "audio" | "anim" | "setup",
  names: string[],
): Promise<void> {
  for (const name of names) {
    if (name === "*") continue;
    try {
      await ctx.blobs.delete(jobBlobKey(dir, name));
    } catch {
      // 刪唔到都唔阻住 reset／重新生圖，DB cleared 記錄做後備。
    }
  }
}

/** 回合落地／失敗後刪返劇情 payload blob，唔長期留低劇情。 */
async function clearTurnPayload(ctx: Ctx): Promise<void> {
  try {
    const key = (await readSettings(ctx)).get("turn-payload");
    if (!key) return;
    await writeSetting(ctx, "turn-payload", null);
    await ctx.blobs.delete(key);
  } catch {
    // 刪唔到都唔阻住回合落地。
  }
}

/**
 * 情景分析／⚡️ motion prompt 要嘅回合 context，形狀同
 * scripts/scene-gen.py load_turn_context 由 DB 砌出嚟嗰份一樣，
 * 寫入 job 檔等 script 唔使讀 DB 都分析到。
 */
async function buildSceneContext(ctx: Ctx, turn: TurnRow) {
  const setup = setupOf(await readSettings(ctx));
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.turns)
    .orderBy(asc(schema.turns.id));
  const history = rows.filter((t) => t.id < turn.id && t.status === "done");
  const prev = history[history.length - 1];
  let knownCharacters: { name: string; appearance: string; outfit: string }[] =
    [];
  for (const past of history.slice(-4)) {
    if (!past.sceneAnalysis) continue;
    try {
      const analysis = JSON.parse(past.sceneAnalysis) as {
        charactersPresent?: unknown;
      };
      if (!Array.isArray(analysis.charactersPresent)) continue;
      for (const person of analysis.charactersPresent) {
        if (!person || typeof person !== "object") continue;
        const p = person as Record<string, unknown>;
        if (typeof p.name !== "string" || !p.name) continue;
        knownCharacters = knownCharacters.filter((c) => c.name !== p.name);
        knownCharacters.push({
          name: p.name,
          appearance: typeof p.appearance === "string" ? p.appearance : "",
          outfit: typeof p.outfit === "string" ? p.outfit : "",
        });
      }
    } catch {
      // 分析 JSON 壞咗就跳過嗰回合嘅人物外觀。
    }
  }
  return {
    setup,
    current: {
      id: turn.id,
      round: turn.round,
      player_action: turn.playerAction,
      status: turn.status,
      title: turn.title,
      story: turn.story,
      image_prompt: turn.imagePrompt,
      dialogue_lines: turn.dialogueLines,
      scene_analysis: turn.sceneAnalysis,
      scene_prompt: turn.scenePrompt,
    },
    dialogue: resolveDialogueLines(
      storedDialogueLines(turn),
      turn.story,
      setup?.heroName ?? "主角",
    ),
    prevSummary: prev
      ? `第${prev.round}回合【${prev.title ?? ""}】${(prev.story ?? "").slice(0, 400)}`
      : "",
    knownCharacters: knownCharacters.slice(-8),
  };
}

function contentTypeOf(bytes: Uint8Array): string {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "image/webp";
}

function bytesFromBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** agent relay 全部工作：一次 exec 行 game-turn.py，再交 saveTurn／failTurn。 */
function storyRelayPrompt(
  ctx: Ctx,
  turnId: number,
  payloadKey: string | null,
): string {
  const command =
    `python3 ${ctx.spaceDir}/scripts/game-turn.py` +
    ` --turn ${turnId} --db ${ctx.spaceDir}/app.db` +
    (payloadKey ? ` --payload-key ${payloadKey}` : "");
  return `你係 Muse space「文字插圖劇集遊戲」嘅劇情 relay。劇情由外部 LLM（設定好嘅故事腦，後備 LLM provider）經 script 生成，你唔作劇情、唔改寫、唔加料。照下面做，唔好做其他嘢，用戶等緊。

1. 執行一次呢個命令。script 會由 payload blob 讀開局設定同歷史、呼叫 LLM、確保情景圖 watcher 在生，然後印一行 JSON。
   ${command}
2. 如果輸出 {"ok":true,...}，將佢嘅 title、story、options、imagePrompt、dialogueLines 原樣交俾呢個 space 嘅 saveTurn action：{ "turnId": ${turnId}, "title": <title>, "story": <story>, "options": <options>, "imagePrompt": <imagePrompt>, "dialogueLines": <dialogueLines> }。
3. 如果輸出 {"ok":false,"error":"..."} 或者 script 失敗拎唔到 JSON，呼叫 failTurn action：{ "turnId": ${turnId}, "error": <error 文字，冇就用「劇情生成失敗，請再試一次。」> }。唔好自己作劇情頂上，唔好重跑命令（可能重複收費）。`;
}

/** 圖片 job 後備 relay：只喺 watcher 唔在生嗰陣用。 */
function imageRelayPrompt(ctx: Ctx, jobId: string): string {
  return `你係 Muse space「文字插圖劇集遊戲」嘅情景圖生成 relay。生成全程由 script 自動做（先提交去你自己部 ComfyUI workflow；連唔到／失敗／等超過 90 秒，script 會自動轉本機 anima-cpu backup 生成，約 2–3 分鐘；寫結果檔，頁面會自己攞圖），你唔使望圖、唔使改 prompt、唔使交圖檔。照下面做，唔好做其他嘢。

1. 執行一次呢個命令。命令可能行幾分鐘（ComfyUI 忙緊或者轉咗 本機 backup）；如果 exec 轉咗背景執行，等佢完成先繼續，唔好平行再 submit 第二次。runner 已設定好 endpoint 同認證，唔好將任何 token 寫入檔案、log 或回覆。
   python3 ${ctx.spaceDir}/scripts/scene-gen.py --job-id ${jobId}
2. 命令完成之後（成功定失敗都好，失敗原因 script 已寫入結果檔，頁面會顯示中文提示），呼叫呢個 space 嘅 imageAck action：{ "jobId": "${jobId}" }，就完成。`;
}

type TurnContent = {
  title: string;
  story: string;
  options: string[];
  imagePrompt: string;
  dialogueLines?: string[];
};

/** 將生成好嘅一回合落地並排情景圖；回合已 done 就唔覆寫。 */
async function saveTurnContent(
  ctx: Ctx,
  turnId: number,
  content: TurnContent,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const [turn] = await db
    .select()
    .from(schema.turns)
    .where(eq(schema.turns.id, turnId));
  if (!turn) return false;
  if (turn.status === "done") return true;
  const setup = setupOf(await readSettings(ctx));
  const dialogueLines = resolveDialogueLines(
    content.dialogueLines,
    content.story,
    setup?.heroName ?? "主角",
  );
  const [updated] = await db
    .update(schema.turns)
    .set({
      status: "done",
      title: content.title.slice(0, 200) || "新一回合",
      story: content.story.slice(0, 6000),
      options: JSON.stringify(
        content.options.slice(0, 3).map((o) => o.slice(0, 300)),
      ),
      imagePrompt: content.imagePrompt.slice(0, 2000),
      dialogueLines: JSON.stringify(dialogueLines),
      error: null,
    })
    .where(eq(schema.turns.id, turn.id))
    .returning();
  // 新回合一律先分析情景再寫 prompt 生圖，唔直接用劇情腦粗略 prompt。
  if (updated) await enqueueImage(ctx, updated, "analyze");
  await clearTurnPayload(ctx);
  return true;
}

/**
 * 生成一回合劇情：正常派薄 agent relay exec
 * scripts/game-turn.py（privileged handler 讀唔到 space 外嘅
 * 腦 token，直接 exec 通常行唔通）；relay 派唔到（spawn 失敗／
 * 額度問題）先後備試 privileged 直接生成，兩條都唔得就標記
 * 回合 error 等用戶撳「再試一次」，唔會靜靜雞冇反應。
 * 用戶撳「再試一次」（retryTurn）就掉轉次序，先試直接生成，
 * 救返 relay 卡住嗰種情況。
 */
async function dispatchStory(
  ctx: Ctx,
  turnId: number,
  directFirst = false,
): Promise<void> {
  // 先將呢回合嘅設定／歷史／玩家行動寫入 payload 檔，relay 同
  // 直接路線都讀檔生成，唔靠 script 搵邊個 app.db（audit／
  // 遊客 sandbox DB 路徑同耐用 DB 唔同，之前介面開局就係咁
  // 「搵唔到設定或者回合」）。寫唔到先退回 DB 路線。
  let payloadKey: string | null = null;
  try {
    const setup = setupOf(await readSettings(ctx));
    const rows = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.turns)
      .orderBy(asc(schema.turns.id));
    const current = rows.find((t) => t.id === turnId);
    if (setup && current) {
      const name = `turn-${turnId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.json`;
      const written = await writeJobFile(ctx, "turn", name, {
        setup,
        history: rows
          .filter((t) => t.id < turnId && t.status === "done")
          .slice(-12)
          .map((t) => ({
            id: t.id,
            round: t.round,
            player_action: t.playerAction,
            status: t.status,
            title: t.title,
            story: t.story,
            options: t.options,
          })),
        current: {
          id: current.id,
          round: current.round,
          player_action: current.playerAction,
          status: current.status,
          title: current.title,
          story: current.story,
          options: current.options,
        },
      });
      if (written) {
        payloadKey = jobBlobKey("turn", name);
        // 記低 key，saveTurn／failTurn／reset 刪返個 blob，
        // 劇情 payload 唔好長期留低；舊 payload 一齊清。
        const previous = (await readSettings(ctx)).get("turn-payload");
        if (previous && previous !== payloadKey) {
          try {
            await ctx.blobs.delete(previous);
          } catch {
            // 舊 payload 刪唔到都唔阻開局。
          }
        }
        await writeSetting(ctx, "turn-payload", payloadKey);
      }
    }
  } catch {
    payloadKey = null;
  }
  const tryDirect = async (): Promise<string> => {
    try {
      const result = await ctx.executePrivileged(contracts.generateTurn, {
        turnId,
        payloadKey,
      });
      if (result.ok && (await saveTurnContent(ctx, turnId, result))) {
        return "";
      }
      return result.error ?? "direct-failed";
    } catch {
      return "direct-failed";
    }
  };
  let relayError = "";
  const tryRelay = async (): Promise<boolean> => {
    // spawn 偶爾 transient 失敗；自動重試三次。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await ctx.agent.spawnTask(
          storyRelayPrompt(ctx, turnId, payloadKey),
          { expectsAction: "saveTurn", allowParallel: true },
        );
        if (result.ok) return true;
        relayError = result.error.slice(0, 160);
      } catch (error) {
        relayError =
          error instanceof Error ? error.message.slice(0, 160) : "spawn-error";
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    return false;
  };
  // watcher 在生就唔使 relay 都生成到：佢掃 turn-job blob 做，
  // 結果檔由 getState 收編。遊客／audit 環境 relay spawn 派唔到
  // 嗰陣，呢條係開到局嘅關鍵後備。
  const watcherCanGenerate = async (): Promise<boolean> => {
    if (!payloadKey) return false;
    try {
      return (await ctx.executePrivileged(contracts.readImageResult, {
        jobId: "",
      })).watcherAlive;
    } catch {
      return false;
    }
  };
  if (directFirst) {
    if (await watcherCanGenerate()) return;
    if ((await tryDirect()) === "") return;
    if (await tryRelay()) return;
  } else {
    if (await tryRelay()) return;
    if (await watcherCanGenerate()) return;
    const directError = await tryDirect();
    if (directError === "") return;
    const db = ctx.db<typeof schema>();
    await db
      .update(schema.turns)
      .set({
        status: "error",
        error:
          directError !== "direct-failed"
            ? directError
            : `啟動唔到劇情生成${relayError ? `（relay：${relayError}）` : ""}，撳「再試一次」啦。`,
      })
      .where(eq(schema.turns.id, turnId));
    return;
  }
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.turns)
    .set({
      status: "error",
      error: `啟動唔到劇情生成${relayError ? `（relay：${relayError}）` : ""}，撳「再試一次」啦。`,
    })
    .where(eq(schema.turns.id, turnId));
}

/**
 * 將圖片 job 派出去：watcher 在生就等佢由 app.db 拎（零 agent），
 * 唔在生先後備薄 agent relay。派唔出就標記圖片錯誤，劇情唔受影響，
 * 用戶可以撳「重試生圖」。
 */
async function dispatchActiveImageJob(ctx: Ctx, job: ImageJob): Promise<void> {
  // job 內容連分析 context 寫入 shared/scene/<jobId>.job.json：
  // watcher 掃 job 檔就做，唔使由 app.db settings 搵 job（audit／
  // 遊客 sandbox DB watcher 讀唔到）。寫唔到先退回 DB 路線。
  try {
    const [turn] = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.id, job.turnId));
    if (turn) {
      await writeJobFile(ctx, "scene", `${job.jobId}.job.json`, {
        ...job,
        context: await buildSceneContext(ctx, turn),
      });
    }
  } catch {
    // 寫唔到 job 檔就靠 watcher／relay 由 DB 搵，唔阻派工。
  }
  let watcherAlive = false;
  try {
    watcherAlive = (await ctx.executePrivileged(contracts.readImageResult, { jobId: "" }))
      .watcherAlive;
  } catch {
    watcherAlive = false;
  }
  if (watcherAlive) return;
  let started = false;
  try {
    const result = await ctx.agent.spawnTask(imageRelayPrompt(ctx, job.jobId), {
      expectsAction: "imageAck",
      allowParallel: true,
    });
    started = result.ok;
  } catch {
    started = false;
  }
  if (started) return;
  const db = ctx.db<typeof schema>();
  await writeSetting(ctx, "image-active", null);
  await db
    .update(schema.turns)
    .set({
      imageStatus: "error",
      imageStage: "none",
      imageError: "啟動唔到生成情景圖嘅 script，劇情保留住，撳「重試生圖」再試啦。",
    })
    .where(eq(schema.turns.id, job.turnId));
  await promoteNextImageJob(ctx);
}

/** active 位置空咗就派 queue 頭嗰個（仲指向現存回合先派）。 */
async function promoteNextImageJob(ctx: Ctx): Promise<void> {
  const settings = await readSettings(ctx);
  if (imageJobOf(settings.get("image-active"))) return;
  const queue = imageQueueOf(settings);
  const db = ctx.db<typeof schema>();
  while (queue.length > 0) {
    const head = queue.shift();
    if (!head) break;
    await writeSetting(ctx, "image-queue", queue.length ? JSON.stringify(queue) : null);
    const [turn] = await db
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.id, head.turnId));
    if (!turn || turn.imageJobId !== head.jobId || turn.imageStatus !== "pending") {
      continue;
    }
    await writeSetting(ctx, "image-active", JSON.stringify(head));
    await dispatchActiveImageJob(ctx, head);
    return;
  }
}

/**
 * 為一個回合排圖片 job（新 job 取代佢舊嗰個）。
 * mode=analyze：先用 API model 分析該回合再寫 prompt 生圖；
 * mode=reuse：重試生圖重用存好嘅分析 prompt，唔再分析。
 */
async function enqueueImage(
  ctx: Ctx,
  turn: TurnRow,
  mode: "analyze" | "reuse",
): Promise<void> {
  if (!turn.imagePrompt && !turn.scenePrompt) return;
  // 重新生圖之後舊 ⚡️ 動畫失效（ref 已經唔係同一張圖），清走
  // 等用戶對新圖重新撳「動起來」；新回合未有動畫就 no-op。
  await clearAnimForTurn(ctx, turn);
  // 舊圖片 job 檔刪走，watcher／relay 見唔到就知已被取代。
  if (turn.imageJobId) {
    await deleteJobFiles(ctx, "scene", [`${turn.imageJobId}.job.json`]);
  }
  const job: ImageJob = {
    jobId: newJobId(),
    turnId: turn.id,
    imagePrompt: turn.imagePrompt ?? turn.scenePrompt ?? "",
    mode,
    scenePrompt: mode === "reuse" ? turn.scenePrompt : null,
    dbPath: `${ctx.spaceDir}/app.db`,
  };
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.turns)
    .set({
      imageJobId: job.jobId,
      imageStatus: "pending",
      imageError: null,
      // 重新生圖照樣先試 ComfyUI，唔得先自動轉 本機 backup；路線同
      // 開始時間由 script 嘅 progress 檔交返嚟更新。
      imageSource: null,
      imageStartedAt: null,
      imageStage: mode === "analyze" ? "analyzing" : "generating",
      ...(mode === "analyze" ? { imageAnalysisFallback: 0 } : {}),
    })
    .where(eq(schema.turns.id, turn.id));
  const settings = await readSettings(ctx);
  const active = imageJobOf(settings.get("image-active"));
  // 同一回合嘅新 job 直接取代舊 active（舊結果未收編都唔好排隊
  // 等一個永遠唔會被收編嘅 job，否則新圖永遠唔出）。
  if (active && active.turnId !== turn.id) {
    const queue = imageQueueOf(settings).filter((q) => q.turnId !== turn.id);
    queue.push(job);
    await writeSetting(ctx, "image-queue", JSON.stringify(queue));
  } else {
    await writeSetting(ctx, "image-active", JSON.stringify(job));
    await dispatchActiveImageJob(ctx, job);
  }
}

/** 對白聲 relay：exec dialogue-speak.py 用 Fish Audio 聲線合成，結果檔由頁面 poll 收編。 */
function audioRelayPrompt(ctx: Ctx, jobId: string): string {
  return `你係 Muse space「文字插圖劇集遊戲」嘅對白聲生成 relay。合成全程由 script 自動做（Fish Audio 設定聲線讀兩句對白、寫結果檔，頁面會自己攞聲播），你唔使聽聲、唔使改對白、唔使交聲檔。照下面做，唔好做其他嘢，用戶等緊播。

1. 執行一次呢個命令。命令通常幾秒至十幾秒；如果 exec 轉咗背景執行，等佢完成先繼續，唔好平行再 submit 第二次（可能重複收費）。runner 已設定好認證，唔好將任何 token 寫入檔案、log 或回覆。
   python3 ${ctx.spaceDir}/scripts/dialogue-speak.py --job-id ${jobId} --db ${ctx.spaceDir}/app.db
2. 命令完成之後（成功定失敗都好，失敗原因 script 已寫入結果檔，頁面會顯示中文提示），呼叫呢個 space 嘅 audioAck action：{ "jobId": "${jobId}" }，就完成。`;
}

async function dispatchAudioJob(ctx: Ctx, job: AudioJob): Promise<void> {
  // 對白 job 寫入 shared/audio/<jobId>.job.json，script 直接讀檔，
  // 唔使由 app.db settings 搵（sandbox DB 讀唔到嗰陣都合成到）。
  await writeJobFile(ctx, "audio", `${job.jobId}.job.json`, job);
  let started = false;
  for (let attempt = 0; attempt < 3 && !started; attempt++) {
    try {
      const result = await ctx.agent.spawnTask(audioRelayPrompt(ctx, job.jobId), {
        expectsAction: "audioAck",
        allowParallel: true,
      });
      started = result.ok;
    } catch {
      started = false;
    }
    if (!started && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  if (started) return;
  const db = ctx.db<typeof schema>();
  await writeSetting(ctx, "audio-active", null);
  await db
    .update(schema.turns)
    .set({
      audioStatus: "error",
      audioError: "啟動唔到對白合成，再撳一次播放試吓啦。",
    })
    .where(eq(schema.turns.id, job.turnId));
  await promoteNextAudioJob(ctx);
}

/** audio active 位置空咗就派 queue 頭嗰個（仲指向現存回合先派）。 */
async function promoteNextAudioJob(ctx: Ctx): Promise<void> {
  const settings = await readSettings(ctx);
  if (audioJobOf(settings.get("audio-active"))) return;
  const queue = audioQueueOf(settings);
  const db = ctx.db<typeof schema>();
  while (queue.length > 0) {
    const head = queue.shift();
    if (!head) break;
    await writeSetting(ctx, "audio-queue", queue.length ? JSON.stringify(queue) : null);
    const [turn] = await db
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.id, head.turnId));
    if (!turn || turn.audioJobId !== head.jobId || turn.audioStatus !== "pending") {
      continue;
    }
    await writeSetting(ctx, "audio-active", JSON.stringify(head));
    await dispatchAudioJob(ctx, head);
    return;
  }
}

/** 為一個回合排對白合成 job（新 job 取代佢舊嗰個；已 cache 唔入嚟）。 */
async function enqueueAudio(ctx: Ctx, turn: TurnRow, lines: string[]): Promise<void> {
  const job: AudioJob = {
    jobId: newJobId().replace(/^img-/, "aud-"),
    turnId: turn.id,
    lines,
  };
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.turns)
    .set({
      dialogueLines: JSON.stringify(lines),
      audioJobId: job.jobId,
      audioStatus: "pending",
      audioError: null,
    })
    .where(eq(schema.turns.id, turn.id));
  const settings = await readSettings(ctx);
  if (audioJobOf(settings.get("audio-active"))) {
    const queue = audioQueueOf(settings).filter((q) => q.turnId !== turn.id);
    queue.push(job);
    await writeSetting(ctx, "audio-queue", JSON.stringify(queue));
  } else {
    await writeSetting(ctx, "audio-active", JSON.stringify(job));
    await dispatchAudioJob(ctx, job);
  }
}

/**
 * 收編合成好嘅對白聲：poll 嗰陣睇 pending 音頻 job 嘅結果檔，
 * 成功存做 blob（之後重播用 cache，唔再合成），失敗標記錯誤
 * （劇情、選項、情景圖唔受影響，再撳 Play 重試）。
 */
async function adoptAudio(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const pending = (await db.select().from(schema.turns).orderBy(asc(schema.turns.id))).filter(
    (t) => t.audioStatus === "pending" && t.audioJobId,
  );
  for (const turn of pending) {
    const jobId = turn.audioJobId;
    if (!jobId) continue;
    let result;
    try {
      result = await ctx.executePrivileged(contracts.readAudioResult, { jobId });
    } catch {
      continue;
    }
    if (!result.found) continue;
    const settings = await readSettings(ctx);
    if (audioJobOf(settings.get("audio-active"))?.jobId === jobId) {
      await writeSetting(ctx, "audio-active", null);
    }
    if (result.ok && result.audioBase64) {
      const bytes = bytesFromBase64(result.audioBase64);
      const key = `dialogue/${jobId}`;
      await ctx.blobs.put(key, bytes, { contentType: "audio/wav" });
      await db
        .update(schema.turns)
        .set({ audioStatus: "done", audioBlobKey: key, audioError: null })
        .where(eq(schema.turns.id, turn.id));
    } else {
      await db
        .update(schema.turns)
        .set({
          audioStatus: "error",
          audioError: result.error ?? "對白合成失敗，再撳一次播放試吓啦。",
        })
        .where(eq(schema.turns.id, turn.id));
    }
  }
  await promoteNextAudioJob(ctx);
}

/** ⚡️ 動畫 relay：exec anim-gen.py 用情景圖做 ref 生成 3 秒 loop。 */
function animRelayPrompt(ctx: Ctx, jobId: string): string {
  return `你係 Muse space「文字插圖劇集遊戲」嘅 ⚡️ 動畫生成 relay。生成全程由 script 自動做（用該回合情景圖做 ref、喺你自己部 ComfyUI 用 ⚡️ HyperFlow workflow 生成 3 秒 loop mp4、寫結果檔，頁面會自己攞片播），你唔使望片、唔使改 prompt、唔使交片檔。照下面做，唔好做其他嘢，用戶等緊。

1. 執行一次呢個命令。命令以分鐘計（通常幾分鐘，部機忙緊會喺 ComfyUI queue 等）；如果 exec 轉咗背景執行，等佢完成先繼續，唔好平行再 submit 第二次。runner 已設定好 endpoint 同認證，唔好將任何 token 寫入檔案、log 或回覆。
   python3 ${ctx.spaceDir}/scripts/anim-gen.py --job-id ${jobId} --db ${ctx.spaceDir}/app.db
2. 命令完成之後（成功定失敗都好，失敗原因 script 已寫入結果檔，頁面會顯示中文提示），呼叫呢個 space 嘅 animAck action：{ "jobId": "${jobId}" }，就完成。`;
}

/**
 * 將 ⚡️ job 派出去：watcher 在生就等佢由 app.db 拎（零 agent，
 * 同情景圖串行用同一部 GPU），唔在生先後備薄 agent relay。
 * 派唔出就標記動畫錯誤，劇情、情景圖同對白唔受影響。
 */
async function dispatchAnimJob(ctx: Ctx, job: AnimJob): Promise<void> {
  // ⚡️ job 連 motion prompt context 寫入 shared/anim/<jobId>.job.json，
  // watcher 掃檔派俾 anim-gen.py，script 唔使由 app.db 搵 job。
  try {
    const [turn] = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.id, job.turnId));
    if (turn) {
      await writeJobFile(ctx, "anim", `${job.jobId}.job.json`, {
        ...job,
        context: await buildSceneContext(ctx, turn),
      });
    }
  } catch {
    // 寫唔到 job 檔就靠 watcher／relay 由 DB 搵，唔阻派工。
  }
  let watcherAlive = false;
  try {
    watcherAlive = (await ctx.executePrivileged(contracts.readImageResult, { jobId: "" }))
      .watcherAlive;
  } catch {
    watcherAlive = false;
  }
  if (watcherAlive) return;
  let started = false;
  for (let attempt = 0; attempt < 3 && !started; attempt++) {
    try {
      const result = await ctx.agent.spawnTask(animRelayPrompt(ctx, job.jobId), {
        expectsAction: "animAck",
        allowParallel: true,
      });
      started = result.ok;
    } catch {
      started = false;
    }
    if (!started && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  if (started) return;
  const db = ctx.db<typeof schema>();
  await writeSetting(ctx, "anim-active", null);
  await db
    .update(schema.turns)
    .set({
      animStatus: "error",
      animError: "啟動唔到 ⚡️ 動畫生成，劇情同情景圖保留住，撳「重試動起來」再試啦。",
    })
    .where(eq(schema.turns.id, job.turnId));
  await promoteNextAnimJob(ctx);
}

/** anim active 位置空咗就派 queue 頭嗰個（仲指向現存回合先派）。 */
async function promoteNextAnimJob(ctx: Ctx): Promise<void> {
  const settings = await readSettings(ctx);
  if (animJobOf(settings.get("anim-active"))) return;
  const queue = animQueueOf(settings);
  const db = ctx.db<typeof schema>();
  while (queue.length > 0) {
    const head = queue.shift();
    if (!head) break;
    await writeSetting(ctx, "anim-queue", queue.length ? JSON.stringify(queue) : null);
    const [turn] = await db
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.id, head.turnId));
    if (!turn || turn.animJobId !== head.jobId || turn.animStatus !== "pending") {
      continue;
    }
    await writeSetting(ctx, "anim-active", JSON.stringify(head));
    await dispatchAnimJob(ctx, head);
    return;
  }
}

/** 為一個回合排 ⚡️ 動畫 job（已 cache／生成緊唔入嚟，唔重複 enqueue）。 */
async function enqueueAnim(ctx: Ctx, turn: TurnRow): Promise<void> {
  const job: AnimJob = {
    jobId: newJobId().replace(/^img-/, "anim-"),
    turnId: turn.id,
    imageJobId: turn.imageJobId,
    imageBlobKey: turn.imageBlobKey,
    dbPath: `${ctx.spaceDir}/app.db`,
  };
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.turns)
    .set({
      animJobId: job.jobId,
      animStatus: "pending",
      animError: null,
      animBlobKey: null,
      animPrompt: null,
      animStartedAt: new Date(),
      animWidth: null,
      animHeight: null,
    })
    .where(eq(schema.turns.id, turn.id));
  const settings = await readSettings(ctx);
  const active = animJobOf(settings.get("anim-active"));
  if (active && active.turnId !== turn.id) {
    const queue = animQueueOf(settings).filter((q) => q.turnId !== turn.id);
    queue.push(job);
    await writeSetting(ctx, "anim-queue", JSON.stringify(queue));
  } else {
    await writeSetting(ctx, "anim-active", JSON.stringify(job));
    await dispatchAnimJob(ctx, job);
  }
}

/**
 * 清走一個回合嘅 ⚡️ 動畫（重新生圖之後舊動畫失效）：刪 blob、
 * 由 active／queue 拎走 job（生成緊嗰個 script 會見到唔再係
 * active 而取消自己個 ComfyUI job），等用戶重新撳「動起來」。
 */
async function clearAnimForTurn(ctx: Ctx, turn: TurnRow): Promise<void> {
  if (turn.animStatus === "none" && !turn.animJobId && !turn.animBlobKey) {
    return;
  }
  if (turn.animBlobKey) {
    try {
      await ctx.blobs.delete(turn.animBlobKey);
    } catch {
      // blob 已唔存在都唔好阻住重新生圖。
    }
  }
  const settings = await readSettings(ctx);
  const cleared: string[] = [];
  const active = animJobOf(settings.get("anim-active"));
  if (active && active.turnId === turn.id) {
    cleared.push(active.jobId);
    await writeSetting(ctx, "anim-active", null);
  }
  const queue = animQueueOf(settings);
  const kept = queue.filter((q) => q.turnId !== turn.id);
  for (const job of queue) {
    if (job.turnId === turn.id) cleared.push(job.jobId);
  }
  if (kept.length !== queue.length) {
    await writeSetting(ctx, "anim-queue", kept.length ? JSON.stringify(kept) : null);
  }
  if (turn.animJobId) cleared.push(turn.animJobId);
  await recordClearedJobs(ctx, "cleared-anim-jobs", cleared);
  await deleteJobFiles(
    ctx,
    "anim",
    cleared.map((id) => `${id}.job.json`),
  );
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.turns)
    .set({
      animJobId: null,
      animStatus: "none",
      animError: null,
      animBlobKey: null,
      animPrompt: null,
      animStartedAt: null,
      animWidth: null,
      animHeight: null,
    })
    .where(eq(schema.turns.id, turn.id));
  await promoteNextAnimJob(ctx);
}

/**
 * 收編生成好嘅 ⚡️ 動畫：poll 嗰陣睇 pending 動畫 job 嘅結果檔，
 * 成功存做 blob（之後重播用 cache，唔再生成），失敗標記錯誤
 * （劇情、選項、情景圖、對白唔受影響，撳「重試動起來」重試）。
 */
async function adoptAnim(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const pending = (await db.select().from(schema.turns).orderBy(asc(schema.turns.id))).filter(
    (t) => t.animStatus === "pending" && t.animJobId,
  );
  for (const turn of pending) {
    const jobId = turn.animJobId;
    if (!jobId) continue;
    let result;
    try {
      result = await ctx.executePrivileged(contracts.readAnimResult, { jobId });
    } catch {
      continue;
    }
    if (!result.found) continue;
    const settings = await readSettings(ctx);
    if (animJobOf(settings.get("anim-active"))?.jobId === jobId) {
      await writeSetting(ctx, "anim-active", null);
    }
    if (result.ok && result.videoBase64) {
      const bytes = bytesFromBase64(result.videoBase64);
      const key = `anim/${jobId}`;
      await ctx.blobs.put(key, bytes, { contentType: "video/mp4" });
      await db
        .update(schema.turns)
        .set({
          animStatus: "done",
          animBlobKey: key,
          animError: null,
          animPrompt: result.motionPrompt,
          animWidth: result.width,
          animHeight: result.height,
        })
        .where(eq(schema.turns.id, turn.id));
    } else {
      await db
        .update(schema.turns)
        .set({
          animStatus: "error",
          animError: result.superseded
            ? "呢條動畫已被取消，撳「重試動起來」可以重新生成。"
            : (result.error ??
              "⚡️ 動畫生成失敗，劇情同情景圖保留住，撳「重試動起來」再試啦。"),
          animPrompt: result.motionPrompt,
        })
        .where(eq(schema.turns.id, turn.id));
    }
  }
  // Active job 已有結果檔但回合已被取代（收編唔到）：清走 active
  // 等 queue 頭嗰個派得出，唔好死鎖（同圖片 job 同一處理）。
  const activeNow = animJobOf((await readSettings(ctx)).get("anim-active"));
  if (activeNow && !pending.some((t) => t.animJobId === activeNow.jobId)) {
    try {
      const stale = await ctx.executePrivileged(contracts.readAnimResult, {
        jobId: activeNow.jobId,
      });
      if (stale.found) await writeSetting(ctx, "anim-active", null);
    } catch {
      // 讀唔到就照舊，唔阻住 poll。
    }
  }
  await promoteNextAnimJob(ctx);
}

/**
 * 收編生成好嘅情景圖：poll 嗰陣睇每個 pending 圖片 job 嘅結果檔，
 * 成功就存做 blob，失敗就標記錯誤（劇情同選項保留，唔重跑回合）。
 */
async function adoptImages(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const pending = (await db.select().from(schema.turns).orderBy(asc(schema.turns.id))).filter(
    (t) => t.imageStatus === "pending" && t.imageJobId,
  );
  let watcherAlive = false;
  for (const turn of pending) {
    const jobId = turn.imageJobId;
    if (!jobId) continue;
    let result;
    try {
      result = await ctx.executePrivileged(contracts.readImageResult, { jobId });
    } catch {
      continue;
    }
    watcherAlive = result.watcherAlive;
    // 分析成果（同階段）一有就存入回合，唔使等幅圖出埋；
    // 分析失敗 fallback 舊 prompt 都要標示。
    const meta = {
      ...(result.sceneAnalysis ? { sceneAnalysis: result.sceneAnalysis } : {}),
      ...(result.scenePrompt ? { scenePrompt: result.scenePrompt } : {}),
      ...(result.stage !== "none" || result.sceneAnalysis
        ? { imageAnalysisFallback: result.analysisFallback ? 1 : 0 }
        : {}),
      // 生成路線（ComfyUI／本機 backup）同開始時間跟 progress 更新，
      // 頁面先知而家邊條路線行緊、已等幾耐。
      ...(result.imageSource && result.imageSource !== turn.imageSource
        ? { imageSource: result.imageSource }
        : {}),
      ...(result.imageStartedAt &&
      result.imageStartedAt !== turn.imageStartedAt?.getTime()
        ? { imageStartedAt: new Date(result.imageStartedAt) }
        : {}),
    };
    if (!result.found) {
      if (result.stage !== "none" && result.stage !== turn.imageStage) {
        await db
          .update(schema.turns)
          .set({ imageStage: result.stage, ...meta })
          .where(eq(schema.turns.id, turn.id));
      } else if (Object.keys(meta).length > 0) {
        await db
          .update(schema.turns)
          .set(meta)
          .where(eq(schema.turns.id, turn.id));
      }
      continue;
    }
    const settings = await readSettings(ctx);
    if (imageJobOf(settings.get("image-active"))?.jobId === jobId) {
      await writeSetting(ctx, "image-active", null);
    }
    if (result.ok && result.imageBase64) {
      const bytes = bytesFromBase64(result.imageBase64);
      const key = `scene/${jobId}`;
      await ctx.blobs.put(key, bytes, { contentType: contentTypeOf(bytes) });
      await db
        .update(schema.turns)
        .set({
          imageStatus: "done",
          imageStage: "none",
          imageBlobKey: key,
          imageError: null,
          ...meta,
          // 來源標籤跟張圖一齊持久化（舊結果檔冇呢欄就係 PC）。
          imageSource: result.imageSource ?? turn.imageSource ?? "pc",
          imageStartedAt: null,
        })
        .where(eq(schema.turns.id, turn.id));
    } else {
      await db
        .update(schema.turns)
        .set({
          ...meta,
          imageStatus: "error",
          imageStage: "none",
          imageSource: null,
          imageStartedAt: null,
          imageError: result.superseded
            ? "呢張情景圖已被取消，撳「重試生圖」可以重新生成。"
            : (result.error ?? "情景圖生成失敗，劇情保留住，撳「重試生圖」再試啦。"),
        })
        .where(eq(schema.turns.id, turn.id));
    }
  }
  if (pending.length === 0) {
    try {
      watcherAlive = (await ctx.executePrivileged(contracts.readImageResult, { jobId: "" }))
        .watcherAlive;
    } catch {
      watcherAlive = false;
    }
  }
  // Active job 已有結果檔但回合已被新 job 取代（收編唔到）：
  // 清走 active，等 queue 頭嗰個派得出，唔好死鎖。
  const activeNow = imageJobOf((await readSettings(ctx)).get("image-active"));
  if (activeNow && !pending.some((t) => t.imageJobId === activeNow.jobId)) {
    try {
      const stale = await ctx.executePrivileged(contracts.readImageResult, {
        jobId: activeNow.jobId,
      });
      if (stale.found) await writeSetting(ctx, "image-active", null);
    } catch {
      // 讀唔到就照舊，唔阻住 poll。
    }
  }
  await promoteNextImageJob(ctx);
  return watcherAlive;
}

/** blob 唔存在（例如已被 reset 清走）就當冇圖／冇聲，唔好成個狀態 500。 */
async function blobUrl(ctx: Ctx, key: string | null): Promise<string | null> {
  if (!key) return null;
  try {
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

/**
 * 收編 watcher 生成好嘅回合結果：pending 回合 + settings 記低嘅
 * turn payload key 對應 shared/turn/<name>.result.json，成功就
 * 落地回合＋排情景圖，失敗標記 error 等用戶再試。
 */
async function adoptTurnResult(ctx: Ctx): Promise<void> {
  const settings = await readSettings(ctx);
  const key = settings.get("turn-payload");
  if (!key) return;
  const name = key.split("/").pop()?.replace(/\.json$/, "");
  if (!name) return;
  let result;
  try {
    result = await ctx.executePrivileged(contracts.readTurnResult, { name });
  } catch {
    return;
  }
  if (!result.found) return;
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.turns).orderBy(asc(schema.turns.id));
  const pending = [...rows].reverse().find((t) => t.status === "pending");
  if (!pending) return;
  if (result.ok && result.story && result.options.length >= 3) {
    await saveTurnContent(ctx, pending.id, result);
  } else {
    await db
      .update(schema.turns)
      .set({
        status: "error",
        error: result.error ?? "劇情生成失敗，撳「再試一次」啦。",
      })
      .where(eq(schema.turns.id, pending.id));
    await clearTurnPayload(ctx);
  }
}

async function loadState(ctx: Ctx): Promise<GameState> {
  await adoptTurnResult(ctx);
  const watcherAlive = await adoptImages(ctx);
  await adoptAudio(ctx);
  await adoptAnim(ctx);
  const settings = await readSettings(ctx);
  const setup = setupOf(settings);
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.turns)
    .orderBy(asc(schema.turns.id));
  const turns = await Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      round: row.round,
      playerAction: row.playerAction,
      status: row.status,
      title: row.title,
      story: row.story,
      options: optionsOf(row),
      imageStatus: row.imageStatus,
      imageError: row.imageError,
      imageUrl: await blobUrl(ctx, row.imageBlobKey),
      imageStage: row.imageStage,
      imageSource: row.imageSource,
      imageStartedAt: row.imageStartedAt?.toISOString() ?? null,
      analysisFallback: row.imageAnalysisFallback === 1,
      sceneAnalysis: sceneAnalysisOf(row),
      scenePrompt: row.scenePrompt,
      dialogueLines:
        row.status === "done"
          ? resolveDialogueLines(
              storedDialogueLines(row),
              row.story,
              setup?.heroName ?? "主角",
            )
          : [],
      audioStatus: row.audioStatus,
      audioError: row.audioError,
      audioUrl: await blobUrl(ctx, row.audioBlobKey),
      animStatus: row.animStatus,
      animError: row.animError,
      animUrl: await blobUrl(ctx, row.animBlobKey),
      animPrompt: row.animPrompt,
      animStartedAt: row.animStartedAt?.toISOString() ?? null,
      animWidth: row.animWidth,
      animHeight: row.animHeight,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
    })),
  );
  return { setup, turns, watcherAlive };
}

/** 清除所有回合、情景圖、⚡️ 動畫同 job；setup 保留（reset 後輸入欄仲喺度）。 */
async function clearGame(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.turns);
  for (const row of rows) {
    for (const key of [row.imageBlobKey, row.audioBlobKey, row.animBlobKey]) {
      if (!key) continue;
      try {
        await ctx.blobs.delete(key);
      } catch {
        // blob 已唔存在都唔好阻住 reset。
      }
    }
  }
  const settings = await readSettings(ctx);
  const cleared: string[] = [];
  const active = imageJobOf(settings.get("image-active"));
  if (active) cleared.push(active.jobId);
  for (const job of imageQueueOf(settings)) cleared.push(job.jobId);
  for (const row of rows) {
    if (row.imageJobId) cleared.push(row.imageJobId);
  }
  if (cleared.length > 0) {
    let previous: string[] = [];
    try {
      const parsed = JSON.parse(settings.get("cleared-image-jobs") ?? "[]") as unknown;
      if (Array.isArray(parsed)) {
        previous = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      previous = [];
    }
    await writeSetting(
      ctx,
      "cleared-image-jobs",
      JSON.stringify([...previous, ...cleared].slice(-200)),
    );
  }
  const clearedAnim: string[] = [];
  const animActive = animJobOf(settings.get("anim-active"));
  if (animActive) clearedAnim.push(animActive.jobId);
  for (const job of animQueueOf(settings)) clearedAnim.push(job.jobId);
  for (const row of rows) {
    if (row.animJobId) clearedAnim.push(row.animJobId);
  }
  await recordClearedJobs(ctx, "cleared-anim-jobs", clearedAnim);
  // payload／job 檔一齊刪走：watcher／script 見唔到檔就知 job
  // 已取消，唔會喺 reset 之後仲生成舊局嘅圖／聲／動畫。
  await deleteJobFiles(
    ctx,
    "scene",
    cleared.map((id) => `${id}.job.json`),
  );
  await deleteJobFiles(
    ctx,
    "anim",
    clearedAnim.map((id) => `${id}.job.json`),
  );
  const clearedAudio: string[] = [];
  const audioActive = audioJobOf(settings.get("audio-active"));
  if (audioActive) clearedAudio.push(audioActive.jobId);
  for (const job of audioQueueOf(settings)) clearedAudio.push(job.jobId);
  for (const row of rows) {
    if (row.audioJobId) clearedAudio.push(row.audioJobId);
  }
  await deleteJobFiles(
    ctx,
    "audio",
    clearedAudio.map((id) => `${id}.job.json`),
  );
  const turnPayload = settings.get("turn-payload");
  if (turnPayload) {
    try {
      await ctx.blobs.delete(turnPayload);
    } catch {
      // 刪唔到都唔阻住 reset。
    }
    await writeSetting(ctx, "turn-payload", null);
  }
  await writeSetting(ctx, "image-active", null);
  await writeSetting(ctx, "image-queue", null);
  await writeSetting(ctx, "audio-active", null);
  await writeSetting(ctx, "audio-queue", null);
  await writeSetting(ctx, "anim-active", null);
  await writeSetting(ctx, "anim-queue", null);
  await db.delete(schema.turns);
}

/**
 * 觀看模式（view）遊客唔可以改遊戲：server 端擋，唔靠前端
 * disable。主人、use／edit 角色、冇 viewer 嘅 agent callback
 * （saveTurn 等）照常；主人 Muse 代 view 連接人做嘢都擋。
 */
function assertCanPlay(ctx: Ctx): void {
  const viewer = ctx.viewer;
  if (!viewer || viewer.isOwner) return;
  const role =
    viewer.source === "peer"
      ? viewer.role
      : viewer.source === "local"
        ? viewer.onBehalfOf?.role
        : undefined;
  if (role === "view") {
    throw new Error(
      "你而家係觀看模式，開唔到新局；請主人將你嘅權限改做「可使用」先玩到。",
    );
  }
}

export const Actions = {
  getState: defineAction({
    description:
      "讀取遊戲狀態：開局設定、全部回合（劇情、選項、情景圖），順便收編生成好嘅情景圖；頁面 poll 呢個等新回合同新圖。",
    request: z.object({}),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    handler: (ctx) => loadState(ctx),
  }),

  startGame: defineAction({
    description:
      "用輸入嘅寫作類型（科幻／格鬥／文藝／成人色情，可多選，係成局風格指引）、背景劇情、任務、主角同故事起點（可留空，第一回合由嗰個場面開始）開新局，生成第一回合劇情、選項同情景圖；會清除上一局。",
    request: setupSchema,
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
      contracts.generateTurn,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      await clearGame(ctx);
      await writeSetting(ctx, "setup", JSON.stringify(args));
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .insert(schema.turns)
        .values({ round: 1, playerAction: null, status: "pending" })
        .returning();
      if (!turn) throw new Error("開局失敗，請再試一次。");
      await dispatchStory(ctx, turn.id);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  chooseAction: defineAction({
    description: "玩家揀一個選項或者自由輸入行動，推進下一回合劇情、選項同情景圖。",
    request: z.object({ action: z.string().trim().min(1, "請輸入行動").max(500) }),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
      contracts.generateTurn,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.turns).orderBy(asc(schema.turns.id));
      const last = rows[rows.length - 1];
      if (!last) throw new Error("未開局，請先開始遊戲。");
      if (last.status === "pending") throw new Error("上一回合仲生成緊，等陣先。");
      if (last.status === "error") throw new Error("上一回合生成失敗，請先再試一次。");
      const [turn] = await db
        .insert(schema.turns)
        .values({ round: last.round + 1, playerAction: args.action, status: "pending" })
        .returning();
      if (!turn) throw new Error("推進劇情失敗，請再試一次。");
      await dispatchStory(ctx, turn.id);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  retryTurn: defineAction({
    description: "重新生成一個失敗或者等太耐嘅回合劇情。",
    request: z.object({ turnId: z.number().int().positive() }),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
      contracts.generateTurn,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId));
      if (!turn) throw new Error("搵唔到呢個回合。");
      if (turn.status === "done") return loadState(ctx);
      await db
        .update(schema.turns)
        .set({ status: "pending", error: null, createdAt: new Date() })
        .where(eq(schema.turns.id, turn.id));
      await dispatchStory(ctx, turn.id, true);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  retryImage: defineAction({
    description:
      "只重新生成某回合嘅情景圖，唔重跑劇情回合；預設重用存好嘅情景分析 prompt，reanalyze=true 先重新用 API model 分析該回合再寫 prompt。",
    request: z.object({
      turnId: z.number().int().positive(),
      reanalyze: z.boolean().optional(),
    }),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId));
      if (!turn || turn.status !== "done" || (!turn.imagePrompt && !turn.scenePrompt)) {
        throw new Error("呢個回合未有劇情，生成唔到情景圖。");
      }
      // 有存好嘅分析 prompt 先 reuse 到；冇（舊回合／分析失敗過）
      // 就分析一次。用戶撳「重新分析生圖」就一定重新分析。
      const mode =
        !args.reanalyze && turn.scenePrompt ? "reuse" : "analyze";
      await enqueueImage(ctx, turn, mode);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  resetGame: defineAction({
    description:
      "Reset：清除劇情歷史、情景圖同進度，返去開始畫面；寫作類型、背景劇情、任務、主角輸入保留。",
    request: z.object({}),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    async handler(ctx) {
      assertCanPlay(ctx);
      await clearGame(ctx);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  saveTurn: defineAction({
    description:
      "劇情 relay 交回一回合結果（標題、劇情、3 個選項、英文情景圖 prompt），落地後自動排情景圖生成。",
    request: z.object({
      turnId: z.number().int().positive(),
      title: z.string().trim().min(1).max(200),
      story: z.string().trim().min(1).max(6000),
      options: z.array(z.string().trim().min(1).max(300)).length(3),
      imagePrompt: z.string().trim().min(1).max(2000),
      // 正好兩句主角對白；舊 relay 冇俾就由劇情抽引號對白補。
      dialogueLines: z
        .array(z.string().trim().min(1).max(200))
        .max(2)
        .optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      return { ok: await saveTurnContent(ctx, args.turnId, args) };
    },
  }),

  failTurn: defineAction({
    description: "劇情 relay 報告一回合生成失敗，頁面顯示錯誤同再試掣。",
    request: z.object({
      turnId: z.number().int().positive(),
      error: z.string().trim().min(1).max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId));
      if (!turn || turn.status === "done") return { ok: false };
      await db
        .update(schema.turns)
        .set({ status: "error", error: args.error })
        .where(eq(schema.turns.id, turn.id));
      await clearTurnPayload(ctx);
      return { ok: true };
    },
  }),

  playDialogue: defineAction({
    description:
      "撳情景圖 Play：用 Fish Audio 設定聲線合成嗰回合兩句對白（已合成就用 cache 重播，唔再合成）；頁面 poll getState 等聲好自動播。",
    request: z.object({ turnId: z.number().int().positive() }),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId));
      if (!turn || turn.status !== "done") {
        throw new Error("呢個回合未有劇情，播唔到對白。");
      }
      // 已 cache 或者合成緊：唔重複合成，頁面直接播／等 poll。
      if (turn.audioStatus === "done" && turn.audioBlobKey) {
        return loadState(ctx);
      }
      if (turn.audioStatus === "pending") return loadState(ctx);
      const setup = setupOf(await readSettings(ctx));
      const lines = resolveDialogueLines(
        storedDialogueLines(turn),
        turn.story,
        setup?.heroName ?? "主角",
      );
      await enqueueAudio(ctx, turn, lines);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  animateScene: defineAction({
    description:
      "撳「⚡️ 動起來」：用該回合情景圖做 ref、⚡️ HyperFlow 生成 3 秒 loop 動畫（以分鐘計，頁面 poll getState 等好自動 loop 播；已生成就用 cache，唔重新生成；生成期間照可以揀選項推進劇情）。",
    request: z.object({ turnId: z.number().int().positive() }),
    response: stateResponse,
    privileged: [
      contracts.readImageResult,
      contracts.readAudioResult,
      contracts.readAnimResult,
      contracts.readTurnResult,
    ],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const db = ctx.db<typeof schema>();
      const [turn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId));
      if (!turn || turn.status !== "done") {
        throw new Error("呢個回合未有劇情，動唔起來。");
      }
      // 已 cache 或者生成緊：唔重複 enqueue，頁面直接播／等 poll。
      if (turn.animStatus === "done" && turn.animBlobKey) {
        return loadState(ctx);
      }
      if (turn.animStatus === "pending") return loadState(ctx);
      if (turn.imageStatus !== "done" || !turn.imageBlobKey) {
        throw new Error("呢個回合未有情景圖，等情景圖生成好先撳「⚡️ 動起來」啦。");
      }
      await enqueueAnim(ctx, turn);
      ctx.invalidateQueries();
      return loadState(ctx);
    },
  }),

  randomSetup: defineAction({
    description:
      "按已選寫作類型（科幻／格鬥／文藝／成人色情，可多選）用 Grok 腦隨機生成背景劇情、任務、主角名稱+設定同故事起點，填入開始畫面輸入框俾用戶檢查修改，唔自動開局；頁面 poll randomSetupResult 等結果。",
    request: z.object({
      genres: z
        .array(z.enum(["科幻", "格鬥", "文藝", "成人色情"]))
        .min(1, "請至少揀一個寫作類型")
        .max(4),
    }),
    response: z.object({
      status: z.enum(["pending", "error"]),
      jobId: z.string(),
      error: z.string().nullable(),
    }),
    privileged: [contracts.readImageResult],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const nonce = `setup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const written = await writeJobFile(ctx, "setup", `${nonce}.json`, {
        genres: args.genres,
        seed: `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`,
      });
      if (!written) {
        return {
          status: "error" as const,
          jobId: nonce,
          error: "隨機生成啟動唔到，原本欄位保留住，再撳一次啦。",
        };
      }
      // watcher 在生就等佢掃 setup-job blob 做；唔在生先派 relay
      // exec random-setup.py，結果一樣寫入 shared/setup 結果檔。
      let watcherAlive = false;
      try {
        watcherAlive = (
          await ctx.executePrivileged(contracts.readImageResult, {
            jobId: "",
          })
        ).watcherAlive;
      } catch {
        watcherAlive = false;
      }
      if (!watcherAlive) {
        let started = false;
        let relayError = "";
        for (let attempt = 0; attempt < 3 && !started; attempt++) {
          try {
            const result = await ctx.agent.spawnTask(
              `你係 Muse space「文字插圖劇集遊戲」嘅隨機 setup 生成 relay。生成全程由 script 自動做（用設定好嘅故事腦按已選寫作類型生成開局設定、寫結果檔，頁面會自己攞嚟填入輸入框），你唔使睇生成內容、唔使改寫。照下面做，唔好做其他嘢。\n\n1. 執行一次呢個命令，等佢完成，唔好平行再 submit 第二次。\n   python3 ${ctx.spaceDir}/scripts/random-setup.py --job-key setup-job/${nonce}.json\n2. 命令完成之後（成功定失敗都好，結果已寫入結果檔），呼叫呢個 space 嘅 setupAck action：{ "jobId": "${nonce}" }，就完成。`,
              { expectsAction: "setupAck", allowParallel: true },
            );
            started = result.ok;
            if (!result.ok) relayError = result.error.slice(0, 160);
          } catch (error) {
            relayError =
              error instanceof Error
                ? error.message.slice(0, 160)
                : "spawn-error";
          }
          if (!started && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
        }
        if (!started) {
          return {
            status: "error" as const,
            jobId: nonce,
            error: `隨機生成啟動唔到${relayError ? `（relay：${relayError}）` : ""}，原本欄位保留住，再撳一次啦。`,
          };
        }
      }
      return { status: "pending" as const, jobId: nonce, error: null };
    },
  }),

  randomSetupResult: defineAction({
    description:
      "poll 隨機 setup 生成結果：pending 等緊、done 俾五個欄位填入輸入框、error 顯示中文錯誤保留原本欄位。",
    request: z.object({ jobId: z.string().regex(/^[A-Za-z0-9-]{1,80}$/) }),
    response: z.object({
      status: z.enum(["pending", "done", "error"]),
      background: z.string(),
      mission: z.string(),
      heroName: z.string(),
      heroDesc: z.string(),
      storyStart: z.string(),
      error: z.string().nullable(),
    }),
    privileged: [contracts.readSetupResult],
    async handler(ctx, args) {
      assertCanPlay(ctx);
      const empty = {
        background: "",
        mission: "",
        heroName: "",
        heroDesc: "",
        storyStart: "",
      };
      let result;
      try {
        result = await ctx.executePrivileged(contracts.readSetupResult, {
          nonce: args.jobId,
        });
      } catch {
        return { status: "pending" as const, ...empty, error: null };
      }
      if (!result.found) {
        return { status: "pending" as const, ...empty, error: null };
      }
      if (!result.ok) {
        return {
          status: "error" as const,
          ...empty,
          error:
            result.error ??
            "隨機生成失敗，原本欄位保留住，再撳一次啦。",
        };
      }
      return {
        status: "done" as const,
        background: result.background,
        mission: result.mission,
        heroName: result.heroName,
        heroDesc: result.heroDesc,
        storyStart: result.storyStart,
        error: null,
      };
    },
  }),

  setupAck: defineAction({
    description: "隨機 setup relay 完成 exec 之後嘅 ack；結果檔由頁面 poll 收編。",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler() {
      return { ok: true };
    },
  }),

  animAck: defineAction({
    description: "⚡️ 動畫 relay 完成 exec 之後嘅 ack；結果檔由頁面 poll 收編。",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler() {
      return { ok: true };
    },
  }),

  audioAck: defineAction({
    description: "對白聲 relay 完成 exec 之後嘅 ack；結果檔由頁面 poll 收編。",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler() {
      return { ok: true };
    },
  }),

  imageAck: defineAction({
    description: "情景圖 relay 完成 exec 之後嘅 ack；結果檔由頁面 poll 收編。",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler() {
      return { ok: true };
    },
  }),

} satisfies ActionsModule;
