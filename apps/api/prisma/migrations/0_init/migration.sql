-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- Extensions required by column defaults and the provisioning queue
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgmq;

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "firebase_uid" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone_number" TEXT NOT NULL,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "aws_connections" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "external_id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "aws_account_id" TEXT,
    "iam_role_arn" TEXT,
    "aws_region" TEXT NOT NULL DEFAULT 'us-east-1',
    "status" TEXT NOT NULL,
    "last_checked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aws_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_centers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "aws_connection_id" UUID NOT NULL,
    "connect_instance_id" TEXT,
    "connect_instance_arn" TEXT,
    "instance_alias" TEXT NOT NULL,
    "access_url" TEXT,
    "claimed_phone_number" TEXT,
    "status" TEXT NOT NULL,
    "blueprint_ir" JSONB NOT NULL,
    "compiled_connect_flow" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contact_centers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_sessions" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "messages" JSONB NOT NULL DEFAULT '[]',
    "latest_ir" JSONB,
    "compiled_flow_json" JSONB,
    "react_flow_graph" JSONB,
    "is_approved" BOOLEAN NOT NULL DEFAULT false,
    "is_ready_to_compile" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provisioning_jobs" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "aws_connection_id" UUID NOT NULL,
    "chat_session_id" UUID,
    "job_type" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "current_step" TEXT NOT NULL DEFAULT 'QUEUED',
    "progress_percent" INTEGER NOT NULL DEFAULT 0,
    "provisioned_artifacts" JSONB NOT NULL DEFAULT '{}',
    "error_message" TEXT,
    "diagnostic_report" JSONB,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provisioning_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provisioning_secrets" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "job_id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "encrypted_password" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumed_at" TIMESTAMPTZ(6),

    CONSTRAINT "provisioning_secrets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_center_snapshots" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "aws_connection_id" UUID NOT NULL,
    "instance_id" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contact_center_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "flow_revisions" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "instance_id" TEXT NOT NULL,
    "contact_flow_id" TEXT NOT NULL,
    "previous_content_json" TEXT NOT NULL,
    "change_summary" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "flow_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "day2_user_secrets" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "apply_id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "encrypted_password" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "day2_user_secrets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_firebase_uid_key" ON "users"("firebase_uid");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_number_key" ON "users"("phone_number");

-- CreateIndex
CREATE UNIQUE INDEX "aws_connections_external_id_key" ON "aws_connections"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "aws_connections_user_id_key" ON "aws_connections"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "contact_centers_aws_connection_id_key" ON "contact_centers"("aws_connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "provisioning_secrets_job_id_username_key" ON "provisioning_secrets"("job_id", "username");

-- CreateIndex
CREATE UNIQUE INDEX "contact_center_snapshots_user_id_instance_id_key" ON "contact_center_snapshots"("user_id", "instance_id");

-- CreateIndex
CREATE INDEX "flow_revisions_instance_idx" ON "flow_revisions"("user_id", "instance_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "day2_user_secrets_apply_idx" ON "day2_user_secrets"("apply_id");

-- AddForeignKey
ALTER TABLE "aws_connections" ADD CONSTRAINT "aws_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_centers" ADD CONSTRAINT "contact_centers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_centers" ADD CONSTRAINT "contact_centers_aws_connection_id_fkey" FOREIGN KEY ("aws_connection_id") REFERENCES "aws_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_aws_connection_id_fkey" FOREIGN KEY ("aws_connection_id") REFERENCES "aws_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_chat_session_id_fkey" FOREIGN KEY ("chat_session_id") REFERENCES "chat_sessions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "provisioning_secrets" ADD CONSTRAINT "provisioning_secrets_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "provisioning_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_center_snapshots" ADD CONSTRAINT "contact_center_snapshots_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_center_snapshots" ADD CONSTRAINT "contact_center_snapshots_aws_connection_id_fkey" FOREIGN KEY ("aws_connection_id") REFERENCES "aws_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "flow_revisions" ADD CONSTRAINT "flow_revisions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "day2_user_secrets" ADD CONSTRAINT "day2_user_secrets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Check constraints (Prisma cannot express these in schema.prisma)
ALTER TABLE "aws_connections" ADD CONSTRAINT "aws_connections_status_check" CHECK (status IN ('PENDING_SYNC', 'VERIFIED', 'INVALID_PERMISSIONS', 'DISCONNECTED'));

ALTER TABLE "contact_centers" ADD CONSTRAINT "contact_centers_status_check" CHECK (status IN ('PROVISIONING', 'ACTIVE', 'DELETING', 'FAILED'));

ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_job_type_check" CHECK (job_type IN ('CREATE', 'RECREATE', 'DELETE'));

ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_status_check" CHECK (status IN ('QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING', 'NEEDS_USER_ACTION', 'COMPLETED', 'FAILED'));

ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_retry_count_check" CHECK (retry_count >= 0);

-- At most one in-flight job per AWS connection (partial index, not expressible in Prisma)
CREATE UNIQUE INDEX "provisioning_jobs_one_active_per_connection" ON "provisioning_jobs" ("aws_connection_id") WHERE status IN ('QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING');

-- Provisioning queue (idempotent: pgmq.create fails if the queue already exists)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pgmq.meta WHERE queue_name = 'connect_provisioning') THEN
    PERFORM pgmq.create('connect_provisioning');
  END IF;
END
$$;

-- Row-level security on every table. The API connects as the database owner, which bypasses RLS;
-- no anon or authenticated policies are created, so those roles are denied by default.
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "aws_connections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "contact_centers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "chat_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "provisioning_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "provisioning_secrets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "contact_center_snapshots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "flow_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "day2_user_secrets" ENABLE ROW LEVEL SECURITY;
