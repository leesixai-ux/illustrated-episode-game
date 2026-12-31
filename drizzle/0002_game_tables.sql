DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round INTEGER NOT NULL,
  player_action TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT,
  story TEXT,
  options TEXT,
  image_prompt TEXT,
  image_job_id TEXT,
  image_status TEXT NOT NULL DEFAULT 'none',
  image_error TEXT,
  image_blob_key TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);
