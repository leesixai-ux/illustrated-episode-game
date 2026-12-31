ALTER TABLE turns ADD COLUMN image_source TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN image_started_at INTEGER;
--> statement-breakpoint
UPDATE turns SET image_source = 'pc' WHERE image_blob_key IS NOT NULL;
