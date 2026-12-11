CREATE TABLE IF NOT EXISTS "promotional_email_challenges" (
  "id" uuid PRIMARY KEY NOT NULL,
  "card_id" uuid NOT NULL REFERENCES "cards"("id") ON DELETE CASCADE,
  "email" varchar(254) NOT NULL,
  "version" uuid NOT NULL,
  "code_hash" varchar(64) NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "verified_at" timestamp with time zone,
  "consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "promotional_email_card_email_unique" ON "promotional_email_challenges" ("card_id", "email");
