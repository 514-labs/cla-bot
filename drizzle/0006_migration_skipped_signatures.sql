DROP INDEX "org_migration_people_migration_id_idx";--> statement-breakpoint
ALTER TABLE "org_migration_people" ADD COLUMN "skipped_signatures" jsonb DEFAULT '[]'::jsonb NOT NULL;