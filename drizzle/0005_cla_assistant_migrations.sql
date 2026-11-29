CREATE TABLE "org_migration_people" (
	"id" text PRIMARY KEY NOT NULL,
	"migration_id" text NOT NULL,
	"username_in_file" text NOT NULL,
	"github_user_id" text,
	"github_login" text,
	"github_created_at" text,
	"name" text,
	"avatar_url" text,
	"result" text NOT NULL,
	"skip_reason" text,
	"newest_sha256" text,
	"signatures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"first_signed_at" text
);
--> statement-breakpoint
CREATE TABLE "org_migration_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"migration_id" text NOT NULL,
	"sha256" text,
	"cla_text" text,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"committed_at" text,
	"signature_count" integer DEFAULT 0 NOT NULL,
	"first_signed_at" text,
	"last_signed_at" text
);
--> statement-breakpoint
CREATE TABLE "org_migrations" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"source" text DEFAULT 'cla_assistant' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by_user_id" text NOT NULL,
	"analyze_run_id" text,
	"import_run_id" text,
	"catch_up_run_id" text,
	"activation_recheck_run_id" text,
	"analysis_generation" integer DEFAULT 0 NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"selection" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"previous_cla_text" text,
	"previous_cla_sha256" text,
	"post_import_cla_sha256" text,
	"checklist" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"catch_up_summary" jsonb,
	"catch_up_error" text,
	"error" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"analyzed_at" text,
	"imported_at" text,
	"completed_at" text,
	"expires_at" text,
	"files_deleted_at" text
);
--> statement-breakpoint
ALTER TABLE "cla_signatures" ALTER COLUMN "consent_text_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cla_signatures" ALTER COLUMN "session_jti" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cla_archives" ADD COLUMN "migration_id" text;--> statement-breakpoint
ALTER TABLE "cla_archives" ADD COLUMN "source_gist_url" text;--> statement-breakpoint
ALTER TABLE "cla_archives" ADD COLUMN "source_gist_revision" text;--> statement-breakpoint
ALTER TABLE "cla_signatures" ADD COLUMN "source" text DEFAULT 'signed' NOT NULL;--> statement-breakpoint
ALTER TABLE "cla_signatures" ADD COLUMN "migration_id" text;--> statement-breakpoint
ALTER TABLE "cla_signatures" ADD COLUMN "migrated_at" text;--> statement-breakpoint
ALTER TABLE "cla_signatures" ADD COLUMN "source_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "org_migration_people" ADD CONSTRAINT "org_migration_people_migration_id_org_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."org_migrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_migration_versions" ADD CONSTRAINT "org_migration_versions_migration_id_org_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."org_migrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_migrations" ADD CONSTRAINT "org_migrations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_migrations" ADD CONSTRAINT "org_migrations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "org_migration_people_migration_id_idx" ON "org_migration_people" USING btree ("migration_id");--> statement-breakpoint
CREATE INDEX "org_migration_people_result_idx" ON "org_migration_people" USING btree ("migration_id","result");--> statement-breakpoint
CREATE INDEX "org_migration_versions_migration_id_idx" ON "org_migration_versions" USING btree ("migration_id");--> statement-breakpoint
CREATE INDEX "org_migrations_org_id_idx" ON "org_migrations" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_migrations_one_active_per_org_idx" ON "org_migrations" USING btree ("org_id") WHERE "org_migrations"."status" NOT IN ('completed', 'cancelled', 'expired', 'failed', 'undone');--> statement-breakpoint
ALTER TABLE "cla_archives" ADD CONSTRAINT "cla_archives_migration_id_org_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."org_migrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cla_signatures" ADD CONSTRAINT "cla_signatures_migration_id_org_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."org_migrations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cla_archives_migration_id_idx" ON "cla_archives" USING btree ("migration_id");--> statement-breakpoint
CREATE INDEX "cla_signatures_migration_id_idx" ON "cla_signatures" USING btree ("migration_id");