ALTER TABLE turns ADD COLUMN anim_job_id TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_status TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_error TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_blob_key TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_prompt TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_started_at INTEGER;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_width INTEGER;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN anim_height INTEGER;
