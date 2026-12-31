ALTER TABLE turns ADD COLUMN scene_analysis TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN scene_prompt TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN image_stage TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN image_analysis_fallback INTEGER NOT NULL DEFAULT 0;
