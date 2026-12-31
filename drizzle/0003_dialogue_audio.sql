ALTER TABLE turns ADD COLUMN dialogue_lines TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN audio_job_id TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN audio_status TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN audio_error TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN audio_blob_key TEXT;
