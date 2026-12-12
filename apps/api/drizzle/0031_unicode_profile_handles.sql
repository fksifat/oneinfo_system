CREATE TABLE IF NOT EXISTS "profile_handle_aliases" (
  "handle" varchar(64) PRIMARY KEY NOT NULL,
  "profile_id" uuid NOT NULL REFERENCES "customer_profiles"("id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "profile_handle_aliases_lower_unique" ON "profile_handle_aliases" (lower("handle"));
