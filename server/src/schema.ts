// 文字插圖劇集遊戲嘅 schema。
//
// settings 存開局設定（setup JSON：寫作類型／背景劇情／任務／主角名稱同
// 設定）、進行中嘅圖片 job（image-active，scripts/scene-gen.py
// watcher 由 app.db 拎嚟做）同已清除圖片 job（reset 之後 watcher
// 掃尾刪結果檔）。turns 一行一回合：玩家行動、劇情、選項、
// 情景圖 prompt 同圖片狀態；劇情由 scripts/game-turn.py 經
// agent relay 交 saveTurn 落地，圖片生成好之後由 getState 收編
// 做 blob（image_blob_key）。
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const turns = sqliteTable("turns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  round: integer("round").notNull(),
  // 玩家今回合揀／打嘅行動；第一回合開局係 null。
  playerAction: text("player_action"),
  status: text("status", { enum: ["pending", "done", "error"] })
    .notNull()
    .default("pending"),
  title: text("title"),
  story: text("story"),
  // JSON array of 3 strings。
  options: text("options"),
  imagePrompt: text("image_prompt"),
  imageJobId: text("image_job_id"),
  imageStatus: text("image_status", {
    enum: ["none", "pending", "done", "error"],
  })
    .notNull()
    .default("none"),
  imageError: text("image_error"),
  imageBlobKey: text("image_blob_key"),
  // 情景分析（API model 分析該回合後嘅結構化 JSON，連 model 同耗時）
  // 同按分析寫成嘅最終英文 prompt；重試生圖重用，重新分析先覆寫。
  sceneAnalysis: text("scene_analysis"),
  scenePrompt: text("scene_prompt"),
  // pending 期間去到邊一步：分析情景中定生成情景圖中。
  imageStage: text("image_stage", {
    enum: ["none", "analyzing", "generating"],
  })
    .notNull()
    .default("none"),
  // 分析失敗、改用劇情腦舊 prompt 生圖嗰陣係 1，頁面要標示。
  imageAnalysisFallback: integer("image_analysis_fallback")
    .notNull()
    .default(0),
  // 情景圖來源路線：pc = ComfyUI 🧸（主路線），vm = 本機
  // anima-cpu 🧸 backup（ComfyUI 連唔到／失敗／等太耐先自動轉）。
  // pending 期間係而家行緊邊條，done 之後係張圖嘅來源標籤；
  // image_started_at 係現行路線開始時間，頁面顯示已等幾耐。
  imageSource: text("image_source", { enum: ["pc", "vm"] }),
  imageStartedAt: integer("image_started_at", { mode: "timestamp_ms" }),
  // JSON array of exactly 2 主角對白（腦輸出，或者由劇情抽引號對白）。
  dialogueLines: text("dialogue_lines"),
  audioJobId: text("audio_job_id"),
  audioStatus: text("audio_status", {
    enum: ["none", "pending", "done", "error"],
  })
    .notNull()
    .default("none"),
  audioError: text("audio_error"),
  // Fish Audio 設定聲線合成好嘅對白聲檔 blob；有就重播唔再合成。
  audioBlobKey: text("audio_blob_key"),
  // ⚡️ 動起來：用該回合情景圖做 ref、HyperFlow Flash 生成嘅
  // 3 秒 loop mp4。生成好存 blob cache，重播唔重新生成；
  // 重新生圖或者 reset 就清走，等用戶重新撳。
  animJobId: text("anim_job_id"),
  animStatus: text("anim_status", {
    enum: ["none", "pending", "done", "error"],
  })
    .notNull()
    .default("none"),
  animError: text("anim_error"),
  animBlobKey: text("anim_blob_key"),
  // API model 按該回合劇情／情景分析寫嘅英文 motion prompt。
  animPrompt: text("anim_prompt"),
  // 開始生成時間，頁面顯示已等幾耐（⚡️ 以分鐘計，唔扮即時）。
  animStartedAt: integer("anim_started_at", { mode: "timestamp_ms" }),
  animWidth: integer("anim_width"),
  animHeight: integer("anim_height"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
