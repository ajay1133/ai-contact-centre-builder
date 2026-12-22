# Low-Level Design (LLD) & Autonomous AI Build Blueprint (v3 — Full Reconciled Edition)
## Project: AI-Driven Multi-Tenant Amazon Connect Contact Center Provisioning & Day-2 Management Platform

---

## 1. System Architecture & Tech Stack Overview

This document outlines the complete Low-Level Design (LLD), architectural bottlenecks, production security hardening, database schemas, state machines, and **end-to-end sequential prompts** designed for an AI coding assistant (e.g., GitHub Copilot Agent, Cursor, Windsurf) to build and incrementally expand the platform autonomously.

### 1.1 Approved Technology Stack (Phase 1 & Phase 1.5 — Zero AWS Lambda on Platform Side)
* **Frontend:** React 18+, TypeScript, Vite, Tailwind CSS, React Context API (Auth & UI state), **TanStack React Query v5** (server state & intelligent polling), `@xyflow/react` (React Flow for interactive contact flow diagrams). Single-page state-driven architecture (no React Router required).
* **Authentication & Verification:** **Firebase Authentication** (Email/Password + Email Link Verification + SMS Phone OTP verification).
* **Backend API & Background Worker:** Standalone **Node.js (v20+) + TypeScript + Express** server running both the REST API and an in-process asynchronous queue worker (zero AWS Lambda or API Gateway required on your platform backend).
* **Database & Async Queue:** **Supabase PostgreSQL** (multi-tenant relational store with Row-Level Security enabled) + **Supabase Queues (`pgmq`)** (zero-cost PostgreSQL-native message queue replacing AWS SQS).
* **AI Orchestration:** **Google Gemini SDK (`@google/genai`)** using free-tier models (`gemini-2.5-flash` with Structured Outputs / JSON Schema enforcement).
* **Target Cloud Infrastructure (Customer AWS Account):**
  * AWS IAM Cross-Account Role (`ConnectAIProvisionerRole`) via 1-Click CloudFormation Quick-Create.
  * Amazon Connect (`@aws-sdk/client-connect`), AWS STS (`@aws-sdk/client-sts`), AWS CloudTrail (`@aws-sdk/client-cloudtrail`), and AWS CloudWatch Logs (`@aws-sdk/client-cloudwatch-logs`).

### 1.2 End-to-End Architecture Diagram

```text
+-----------------------------------------------------------------------------------+
|                        FRONTEND (Single-Page React + Vite)                        |
|  [Firebase Auth: Email + Phone OTP] ---> [React Context: Session & Tenant State]  |
|  [AWS Onboarding: 1-Click CFN Link] ---> [React Query: Polls AWS Sync Status]     |
|  [AI Flow Studio: Gemini Chat]      ---> [React Flow: Visual JSON Preview]        |
|  [Provisioning & Recovery Monitor]  ---> [React Query: Polls /api/provision/jobs] |
|  [Day-2 Management Studio]          ---> [Inspects, Audits & Mutates Live Flows]  |
+-----------------------------------------+-----------------------------------------+
                                          | HTTPS + Firebase ID Token (Bearer)
                                          v
+-----------------------------------------------------------------------------------+
|                     STANDALONE NODE.JS + EXPRESS SERVER (TS)                      |
|  [Auth Middleware: Firebase Admin SDK verifies JWT & extracts uid/email/phone]    |
|  [/api/aws/*]   [/api/chat/*]   [/api/provision/*]   [/api/manage/*]              |
+-------------------+---------------------+-------------------+---------------------+
                    |                     |                   |
                    v                     |                   v
+-----------------------------------+     |     +-----------------------------------+
|      SUPABASE POSTGRESQL DB       |     |     |     SUPABASE QUEUE (pgmq)         |
|  - users (RLS enabled)            |     |     |  - Queue: `connect_provisioning`  |
|  - aws_connections (RLS enabled)  |     |     |  - Enqueues CREATE / RECREATE /   |
|  - chat_sessions (RLS enabled)    |     |     |    DELETE / RESUME jobs           |
|  - provisioning_jobs (RLS)        |     +-----+-----------------+-----------------+
|  - provisioned_artifacts (RLS)    |                             | Poll Loop (3s)
|  - contact_center_snapshots (RLS) |                             v
|  - flow_revisions (RLS enabled)   |           +-----------------------------------+
+-----------------------------------+           | IN-PROCESS NODE WORKER (Node/TS)  |
                    ^                           |  - Assumes Customer IAM Role (STS)|
                    +---------------------------|  - Provisions Connect Resources   |
                                                |  - Runs CloudTrail/CW Auto-Debug  |
                                                |  - Encrypts Temp Passwords (GCM)  |
                                                +-----------------+-----------------+
                                                                  |
                                                                  v
                                                +-----------------------------------+
                                                |       CUSTOMER AWS ACCOUNT        |
                                                |  - Cross-Account IAM Role         |
                                                |  - Amazon Connect Instance        |
                                                |  - CloudTrail & CloudWatch Logs   |
                                                +-----------------------------------+
```

---

## 2. Component-Level Design & Security Hardening

### 2.1 Identity & Verification Layer (Firebase Auth + Express Middleware)
* **Responsibility:** Ensures every user has a verified email address AND a verified mobile phone number before accessing AWS onboarding or AI generation features.
* **Flow:**
  1. User signs up with Email & Password in React using Firebase Client SDK (`createUserWithEmailAndPassword`) and verifies via `sendEmailVerification(user)`.
  2. User verifies phone number via Firebase `RecaptchaVerifier` + `linkWithPhoneNumber` SMS OTP.
  3. Express middleware calls `admin.auth().verifyIdToken(token)`, enforces `email_verified === true` and `phone_number != null`, and upserts the user record into Supabase `users`.

### 2.2 Zero-Friction AWS Account Sync (CloudFormation Quick-Create + STS)
* **Responsibility:** Automates IAM role creation (`ConnectAIProvisionerRole`) using a 1-click AWS CloudFormation Quick-Create URL with a unique `external_id` (UUIDv4).
* **Callback & Local Dev Fallback:** Supports both automated webhook callback (`POST /api/aws/webhook`) via CloudFormation Custom Resource and manual `RoleArn` paste for `localhost` development without a tunnel.
* **Least-Privilege IAM Policy:** Scoped specifically to required Amazon Connect actions, `iam:CreateServiceLinkedRole` conditioned on `iam:AWSServiceName = connect.amazonaws.com`, `s3`/`kms` resources prefixed with `amazon-connect-*`, and read-only `cloudtrail:LookupEvents` + `logs:FilterLogEvents` on `/aws/connect/*`.

### 2.3 AI Architect & Deterministic Flow Compiler
* **Structured Output (`FlowBlueprintIR`):** Gemini (`gemini-2.5-flash`) never writes raw Amazon Connect Flow Language JSON directly. Instead, it populates a validated `FlowBlueprintIR` JSON schema and sets `isReadyToCompile: true` only when all required queues, roles, hours, and routing rules are confirmed.
* **Backend Guard:** Both frontend UI controls and `POST /api/provision` enforce `isReadyToCompile === true` and re-validate `FlowBlueprintIRSchema` before enqueuing any provisioning job.
* **Deterministic Compiler:** Converts `FlowBlueprintIR` into valid Amazon Connect Flow JSON with guaranteed UUID block identifiers and valid `NextAction` transitions.

### 2.4 Credential Encryption & Burn-After-Read Protection
* **At-Rest Encryption:** Worker encrypts generated agent temporary passwords using AES-256-GCM (`CREDENTIALS_ENCRYPTION_KEY` from `.env`) before writing to `provisioned_artifacts`.
* **Burn-After-Read:** On the first terminal read of `GET /api/provision/jobs/:jobId` (or `POST /api/provision/jobs/:jobId/reveal-credentials`) while `credentials_viewed_at IS NULL`, the API decrypts passwords in memory, returns them once, overwrites stored password values with `"[REDACTED_AFTER_VIEW]"`, and stamps `credentials_viewed_at = NOW()`.

### 2.5 Supabase Row-Level Security (RLS)
* **Zero Public Exposure:** RLS (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`) is enabled on all tables (`users`, `aws_connections`, `chat_sessions`, `provisioning_jobs`, `provisioned_artifacts`, `contact_center_snapshots`, `flow_revisions`) with zero permissive `anon` policies. Only the Express server using `SUPABASE_SERVICE_ROLE_KEY` can read/write data.

### 2.6 Self-Healing Provisioning Debugger (CloudTrail + CloudWatch + Gemini)
* **Automated Diagnosis:** When any AWS SDK call fails during provisioning (`retry_count < 2`), the worker transitions the job to `DIAGNOSING`, queries `CloudTrail:LookupEvents` (last 10 mins) and `CloudWatchLogs:FilterLogEvents` (`/aws/connect/<alias>`), strips sensitive 12-digit account IDs and ARNs, and asks Gemini (`gemini-2.5-flash`) for a `DiagnosticReport`.
* **Guardrailed Auto-Fix (`AUTO_FIXING`):**
  * `APPEND_ALIAS_SUFFIX`: Resolves `ResourceInUseException` alias collisions automatically.
  * `PATCH_FLOW_BLUEPRINT`: Patches invalid flow structure and recompiles deterministic Flow JSON.
  * `SKIP_PHONE_NUMBER`: Gracefully skips PSTN phone claiming if blocked by regional KYC compliance, completing setup with softphone/web routing.
* **Guided Recovery (`NEEDS_USER_ACTION`):** For non-auto-fixable issues (missing IAM permissions, service quota limits, new AWS account billing holds), pauses the job with step-by-step founder instructions and enables one-click resume via `POST /api/provision/jobs/:jobId/resume`.

---

## 3. PostgreSQL + `pgmq` Database Schema

### 3.1 Migration `001_initial_schema.sql`
```sql
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgmq;

SELECT pgmq.create('connect_provisioning');

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  firebase_uid TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  phone_number TEXT NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  phone_verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS aws_connections (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aws_account_id TEXT,
  role_arn TEXT,
  external_id TEXT UNIQUE NOT NULL,
  region TEXT NOT NULL DEFAULT 'us-east-1',
  status TEXT NOT NULL DEFAULT 'PENDING_SYNC' CHECK (status IN ('PENDING_SYNC', 'VERIFIED', 'ERROR')),
  existing_instance_id TEXT,
  existing_instance_alias TEXT,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id)
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  current_blueprint JSONB,
  is_ready_to_compile BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provisioning_jobs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aws_connection_id UUID NOT NULL REFERENCES aws_connections(id) ON DELETE CASCADE,
  chat_session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('CREATE', 'RECREATE', 'DELETE')),
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING', 'NEEDS_USER_ACTION', 'COMPLETED', 'FAILED')),
  current_step TEXT DEFAULT 'Initializing...',
  progress_percent INTEGER NOT NULL DEFAULT 0,
  logs JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  diagnostic_report JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provisioned_artifacts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  job_id UUID UNIQUE NOT NULL REFERENCES provisioning_jobs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  instance_alias TEXT NOT NULL,
  access_url TEXT NOT NULL,
  claimed_phone_number TEXT,
  created_users JSONB NOT NULL DEFAULT '[]'::jsonb,
  credentials_viewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RPC wrappers for Supabase JS client to interact with pgmq
CREATE OR REPLACE FUNCTION enqueue_provision_job(payload JSONB)
RETURNS BIGINT LANGUAGE sql SECURITY DEFINER AS $$
  SELECT pgmq.send('connect_provisioning', payload);
$$;

CREATE OR REPLACE FUNCTION read_provision_job(vt INTEGER DEFAULT 300)
RETURNS TABLE(msg_id BIGINT, read_ct INTEGER, enqueued_at TIMESTAMPTZ, vt_ts TIMESTAMPTZ, message JSONB)
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT msg_id, read_ct, enqueued_at, vt, message FROM pgmq.read('connect_provisioning', vt, 1);
$$;

CREATE OR REPLACE FUNCTION archive_provision_job(p_msg_id BIGINT)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER AS $$
  SELECT pgmq.archive('connect_provisioning', p_msg_id);
$$;
```

### 3.2 Migration `002_security_and_diagnostics.sql`
```sql
ALTER TABLE provisioning_jobs
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS diagnostic_report JSONB;

ALTER TABLE provisioned_artifacts
  ADD COLUMN IF NOT EXISTS credentials_viewed_at TIMESTAMPTZ;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE aws_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE provisioning_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE provisioned_artifacts ENABLE ROW LEVEL SECURITY;
```

### 3.3 Migration `003_day2_management_and_revisions.sql`
```sql
CREATE TABLE IF NOT EXISTS contact_center_snapshots (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aws_connection_id UUID NOT NULL REFERENCES aws_connections(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, instance_id)
);

CREATE TABLE IF NOT EXISTS flow_revisions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  contact_flow_id TEXT NOT NULL,
  previous_content_json TEXT NOT NULL,
  change_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE contact_center_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_revisions ENABLE ROW LEVEL SECURITY;
```

---

## 4. Key Engineering Bottlenecks & Mitigations

| # | Bottleneck / Failure Mode | Mitigation Strategy |
| :--- | :--- | :--- |
| **1** | **Async `CreateInstance` Latency (2–5 mins)** | Enqueue job in `pgmq`; worker polls `DescribeInstance` until `ACTIVE` while React Query polls `GET /api/provision/jobs/:jobId` every 3s. |
| **2** | **STS Temporary Token Expiration (1 hr)** | Refresh temporary credentials via `AssumeRole` immediately before starting a job or long retry step. |
| **3** | **LLM Hallucinated Flow JSON Syntax** | Gemini generates simplified `FlowBlueprintIR`; deterministic TypeScript compiler generates valid Amazon Connect Flow JSON with verified UUIDs. |
| **4** | **Alias Collision on Delete & Recreate** | Worker verifies old instance deletion completes and auto-appends a 4-char random suffix if `ResourceInUseException` occurs. |
| **5** | **Regional Phone Number KYC Blocks** | `ClaimPhoneNumber` is isolated in try/catch; regional compliance rejections trigger `SKIP_PHONE_NUMBER` auto-heal so softphone/web setup still completes. |
| **6** | **Plaintext Password Exposure** | Encrypt generated passwords with AES-256-GCM at rest and redact immediately after the first terminal read (`credentials_viewed_at`). |
| **7** | **Public PostgREST Table Exposure** | Enable Row-Level Security (RLS) on all Supabase tables with zero `anon` policies; backend accesses DB strictly via `SERVICE_ROLE_KEY`. |
| **8** | **Vague AWS SDK Errors for Non-Technical Founders** | Worker assumes role to inspect CloudTrail + CloudWatch Logs, sanitizes PII/ARNs, and uses Gemini to auto-fix or produce founder-friendly recovery steps. |

---

## 5. Sequential Copilot Build Prompts (Phase 1 Core: Prompts 1–9)

> **Instructions for AI Assistant:** Execute each prompt in order. Do not leave placeholder `TODO` comments. Verify TypeScript compilation after every step.

### Prompt 1: Monorepo Initialization & Shared Types (`packages/shared`)
```text
Initialize a TypeScript monorepo with workspaces `apps/web`, `apps/api`, and `packages/shared`.
1. Configure root `package.json`, `tsconfig.base.json`, and workspace scripts (`dev`, `build`, `typecheck`).
2. In `packages/shared/src/types.ts`, define and export Zod schemas and TypeScript types for:
   - `UserRoleConfig`: `{ roleType: 'ADMIN' | 'SENIOR_EXEC' | 'JUNIOR_EXEC', count: number, usernames?: string[] }`
   - `FlowNodeIR` & `FlowEdgeIR` & `FlowBlueprintIRSchema` (`instanceAlias`, `region`, `timezone`, `greetingMessage`, `queues`, `roles`, `enableLexFallback`, `claimPhoneNumber`, `phoneCountryCode`, `nodes`, `edges`)
   - `ArchitectChatResponseSchema`: `{ replyMessage: string, followUpQuestions: string[], isReadyToCompile: boolean, blueprint: FlowBlueprintIR }`
   - `ProvisioningJobStatus`: `'QUEUED' | 'RUNNING' | 'DIAGNOSING' | 'AUTO_FIXING' | 'NEEDS_USER_ACTION' | 'COMPLETED' | 'FAILED'`
   - `ProvisioningJob`, `ProvisionedArtifact`, `AwsConnectionStatus`
3. Create `.env.example` in `apps/api` (`PORT`, `PUBLIC_API_URL`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `PLATFORM_AWS_ACCESS_KEY_ID`, `PLATFORM_AWS_SECRET_ACCESS_KEY`, `PLATFORM_AWS_ACCOUNT_ID`, `CFN_TEMPLATE_S3_URL`, `CREDENTIALS_ENCRYPTION_KEY`) and `apps/web` (`VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_API_BASE_URL`).
4. Install all required dependencies and verify `packages/shared` compiles cleanly.
```

### Prompt 2: Supabase SQL Migrations & Least-Privilege CloudFormation Template (`infra/`)
```text
1. Create `supabase/migrations/001_initial_schema.sql` and `supabase/migrations/002_security_and_diagnostics.sql` matching Section 3 of `low-level-design.md`, including `pgmq` queue creation (`connect_provisioning`), RPC helper functions (`enqueue_provision_job`, `read_provision_job`, `archive_provision_job`), `credentials_viewed_at`, `diagnostic_report`, and `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on all tables.
2. Create `infra/aws-onboarding-cfn.yaml` defining:
   - Parameters: `ExternalId`, `PlatformAccountId`, `WebhookUrl`.
   - IAM Role `ConnectAIProvisionerRole` trusting `PlatformAccountId` with `sts:ExternalId` condition.
   - Least-privilege inline policies allowing required Amazon Connect lifecycle APIs (`CreateInstance`, `DescribeInstance`, `DeleteInstance`, `ListInstances`, `CreateContactFlow`, `CreateQueue`, `CreateRoutingProfile`, `CreateSecurityProfile`, `CreateUser`, `SearchAvailablePhoneNumbers`, `ClaimPhoneNumber`, `AssociatePhoneNumberContactFlow`, `ListHoursOfOperations`), `iam:CreateServiceLinkedRole` conditioned on `iam:AWSServiceName = connect.amazonaws.com`, `s3`/`kms` scoped to `amazon-connect-*`, and read-only `cloudtrail:LookupEvents` + `logs:FilterLogEvents` on `/aws/connect/*`.
   - An inline Python Custom Resource Lambda inside the customer account that POSTs `{ externalId, roleArn, awsAccountId, region }` to `WebhookUrl` on stack Create/Update.
```

### Prompt 3: Express Server Scaffold, Firebase Auth Middleware & AES-256-GCM Crypto (`apps/api`)
```text
Set up `apps/api` as a standalone Node.js + TypeScript + Express server:
1. Initialize `firebase-admin` using `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` (replacing escaped `\\n` with `\n`).
2. Create `apps/api/src/middleware/authMiddleware.ts` that verifies `Authorization: Bearer <token>`, requires `email_verified === true` and `phone_number` present, upserts the user in Supabase `users`, and attaches `req.user`.
3. Create `apps/api/src/utils/crypto.ts` implementing `encryptSecret(plainText)` and `decryptSecret(cipherPayload)` using Node's native `crypto` `aes-256-gcm` with `CREDENTIALS_ENCRYPTION_KEY`.
4. Configure Express JSON body parsing, CORS, healthcheck `GET /api/health`, and clean server startup.
```

### Prompt 4: AWS Onboarding & STS Validation Routes (`apps/api/src/routes/aws.ts`)
```text
Implement AWS account onboarding and STS validation in `apps/api`:
1. Create `apps/api/src/services/awsStsService.ts` that assumes `roleArn` with `externalId` via `@aws-sdk/client-sts` and runs `ConnectClient.send(new ListInstancesCommand({}))` to check for existing Amazon Connect instances.
2. Create `apps/api/src/routes/aws.ts` mounted at `/api/aws`:
   - `GET /api/aws/onboarding-url` (authenticated): generates/fetches `external_id` in `aws_connections` and returns the pre-filled AWS CloudFormation Quick-Create URL plus `externalId`.
   - `POST /api/aws/webhook` (public, validated by `externalId` match): receives CloudFormation callback `{ externalId, roleArn, awsAccountId, region }`, validates via `awsStsService`, and updates `aws_connections` to `VERIFIED` along with any `existing_instance_id`.
   - `POST /api/aws/manual-sync` (authenticated): allows pasting `roleArn` and `region` directly for local dev without a webhook tunnel, runs `awsStsService`, and marks `VERIFIED`.
   - `GET /api/aws/status` (authenticated): returns current `aws_connections` row.
```

### Prompt 5: Gemini AI Flow Architect & Deterministic Connect Flow Compiler (`apps/api`)
```text
Implement the conversational AI contact center architect and deterministic Amazon Connect Flow JSON compiler in `apps/api`:
1. Create `apps/api/src/services/geminiArchitectService.ts` using `@google/genai` (`gemini-2.5-flash`) with Structured Outputs enforcing `ArchitectChatResponseSchema`. Guide non-technical startup founders step-by-step through roles, hours, greeting, and optional Lex/Gemini voice fallback, setting `isReadyToCompile: true` only when complete.
2. Create `apps/api/src/services/connectFlowCompiler.ts` that deterministically compiles `FlowBlueprintIR` into valid Amazon Connect Flow JSON (`Version: "2019-10-30"`, valid `StartAction`, UUID block `Identifier`s, `MessageParticipant`, `TransferToQueue`, `DisconnectParticipant`, and valid `Transitions`).
3. Create `apps/api/src/routes/chat.ts` mounted at `/api/chat` (authenticated):
   - `POST /api/chat/message`: appends user message to `chat_sessions`, calls `geminiArchitectService`, saves updated `blueprint` and `is_ready_to_compile`, and returns the structured response.
   - `GET /api/chat/session`: loads the active session.
```

### Prompt 6: Provisioning Routes, Burn-After-Read Credentials & In-Process `pgmq` Worker (`apps/api`)
```text
Implement job submission, burn-after-read credential retrieval, and the background `pgmq` worker in `apps/api`:
1. Create `apps/api/src/routes/provision.ts` mounted at `/api/provision` (authenticated):
   - `POST /api/provision/start`: validates `action` (`'CREATE' | 'RECREATE' | 'DELETE'`), verifies the user's `chat_sessions.is_ready_to_compile === true` and re-validates `FlowBlueprintIRSchema` (for `CREATE`/`RECREATE`), inserts a `QUEUED` row in `provisioning_jobs`, and calls `enqueue_provision_job` RPC.
   - `GET /api/provision/jobs/:jobId`: returns job status, progress, logs, `diagnostic_report`, and artifact. When status is `COMPLETED`, if `provisioned_artifacts.credentials_viewed_at` is null, decrypts `created_users` passwords via `decryptSecret`, returns them once, overwrites stored passwords with `"[REDACTED_AFTER_VIEW]"`, and sets `credentials_viewed_at = NOW()`.
   - `POST /api/provision/jobs/:jobId/reveal-credentials`: explicit alias for one-time credential reveal.
2. Create `apps/api/src/services/provisioningWorker.ts`:
   - Polls `read_provision_job` every 3 seconds (with graceful `SIGINT`/`SIGTERM` shutdown).
   - Assumes customer role via STS and executes: delete existing instance (if `RECREATE`/`DELETE`), `CreateInstance` + poll `DescribeInstance` until `ACTIVE`, fetch default Hours of Operation, create Queues, Routing Profiles, Security Profiles, Users (encrypting generated temp passwords with `encryptSecret`), `CreateContactFlow` (using compiled Flow JSON), and optional `ClaimPhoneNumber` + `AssociatePhoneNumberContactFlow`.
   - Archives `pgmq` message upon terminal completion.
```

### Prompt 7: Frontend Auth Context & Dual Email + SMS OTP Verification (`apps/web`)
```text
Build the React + Tailwind CSS foundation and Firebase dual-verification gate in `apps/web` using a clean single-page state-driven architecture (no React Router):
1. Configure Firebase Client SDK in `apps/web/src/lib/firebase.ts` and TanStack `QueryClientProvider` in `apps/web/src/main.tsx`.
2. Create `apps/web/src/context/AuthContext.tsx` managing Firebase user state, ID token retrieval (`getIdToken`), email verification polling, and `RecaptchaVerifier` + `linkWithPhoneNumber` SMS OTP verification.
3. Build `apps/web/src/components/AuthGate.tsx` guiding the user sequentially through:
   - Step 1: Sign Up / Sign In (Email & Password).
   - Step 2: Email Verification confirmation ("Resend Email" + "I've Verified").
   - Step 3: Phone Number SMS OTP entry & verification.
4. Once both email and phone are verified, unlock the main single-page workspace (`AppShell.tsx`).
```

### Prompt 8: Frontend AWS 1-Click Sync & AI Flow Studio (`apps/web`)
```text
Build the AWS Onboarding wizard and interactive AI Flow Studio inside `apps/web`:
1. Create `apps/web/src/components/AwsOnboardingStep.tsx`:
   - Calls `GET /api/aws/onboarding-url` and displays a beginner-friendly 1-Click **"Launch AWS Quick-Create"** button plus a collapsible **"Paste Role ARN (Local Dev / Manual Sync)"** form calling `POST /api/aws/manual-sync`.
   - Uses React Query (`refetchInterval: 3000`) on `GET /api/aws/status` until `status === 'VERIFIED'`.
   - If an existing Connect instance is detected, clearly prompts the user to confirm **Delete & Recreate** (or **Import & Manage** in Phase 1.5).
2. Create `apps/web/src/components/AiFlowStudio.tsx`:
   - Split-pane UI: Left chat panel calling `POST /api/chat/message`, Right interactive diagram rendered with `@xyflow/react` from `blueprint.nodes` and `blueprint.edges`.
   - Keep the **"Approve & Build Contact Center"** button disabled until `isReadyToCompile === true`, then call `POST /api/provision/start` and transition to the Provisioning Monitor view.
```

### Prompt 9: Frontend Live Provisioning Monitor & Burn-After-Read Credentials UI (`apps/web`)
```text
Build the live provisioning monitor and post-setup founder concierge in `apps/web`:
1. Create `apps/web/src/components/ProvisioningMonitor.tsx`:
   - Uses React Query (`refetchInterval: 3000`) on `GET /api/provision/jobs/:jobId` while status is `'QUEUED' | 'RUNNING' | 'DIAGNOSING' | 'AUTO_FIXING'`, stopping automatically on `'COMPLETED' | 'NEEDS_USER_ACTION' | 'FAILED'`.
   - Displays progress bar, step-by-step live audit logs, and status badges.
2. When status reaches `'COMPLETED'`:
   - Render the Amazon Connect Access URL (`https://<alias>.my.connect.aws`), claimed phone number (or softphone guide), and a **"Save Now — Shown Once"** credentials card with a **Download CSV** button for the newly created Admin, Senior Exec, and Junior Exec accounts.
   - Include a **Guided Launch Concierge** checklist helping non-technical founders log in, test browser softphone calls, and forward their business phone number.
3. Verify `apps/web` builds cleanly (`npm run build`) with zero TypeScript errors.
```

---

## 6. Reconciled Self-Healing Diagnostics Prompts (Prompts 10–12)

> **Architectural Alignment Note:** These prompts extend your existing `/api/provision/...` routes and single-page React component architecture without introducing React Router.

### Prompt 10: Shared Diagnostic Types & DiagnosticReport Schema (`packages/shared`)
```text
Extend `packages/shared/src/types.ts` to support cross-account CloudTrail/CloudWatch auto-debugging and self-healing provisioning recovery without breaking existing `/api/provision` contracts:
1. Define and export `DiagnosticReportSchema` (Zod) and `DiagnosticReport` type:
   - `category`: `'ALIAS_CONFLICT' | 'FLOW_VALIDATION' | 'PHONE_NUMBER_COMPLIANCE' | 'MISSING_IAM_PERMISSION' | 'QUOTA_EXCEEDED' | 'ACCOUNT_VERIFICATION_HOLD' | 'UNKNOWN'`
   - `isAutoFixable`: boolean
   - `rootCauseSummary`: string (plain-English explanation for a non-technical founder)
   - `userActionSteps`: string[] (ordered, actionable instructions if `isAutoFixable` is false)
   - `suggestedFixAction`: `'APPEND_ALIAS_SUFFIX' | 'PATCH_FLOW_BLUEPRINT' | 'SKIP_PHONE_NUMBER' | 'NONE'`
   - `patchedBlueprint`?: `FlowBlueprintIRSchema.optional()`
   - `rawEvidenceSummary`: string (sanitized CloudTrail/CloudWatch snippet)
2. Add optional `diagnosticReport?: DiagnosticReport | null` and `retryCount?: number` fields to `ProvisioningJob`.
3. Verify `packages/shared` compiles cleanly with zero TypeScript errors.
```

### Prompt 11: Cross-Account CloudTrail/CloudWatch Debugger & `/api/provision` Resume Endpoint (`apps/api`)
```text
Implement cross-account CloudTrail/CloudWatch diagnostics, self-healing retries, and job resume inside `apps/api` using our existing `/api/provision` route structure:
1. Install `@aws-sdk/client-cloudtrail` and `@aws-sdk/client-cloudwatch-logs` in `apps/api`.
2. Create `apps/api/src/services/awsDiagnosticsService.ts`:
   - Accept temporary STS credentials, `region`, `failedStep`, `sdkError`, and optional `instanceAlias`.
   - Query `CloudTrailClient` (`LookupEventsCommand` over the last 10 minutes for `connect.amazonaws.com`, `iam.amazonaws.com`, and `ds.amazonaws.com`).
   - Query `CloudWatchLogsClient` (`FilterLogEventsCommand` on `/aws/connect/${instanceAlias}` when `instanceAlias` exists, catching `ResourceNotFoundException` safely).
   - Sanitize all raw AWS log text by redacting 12-digit account IDs, full ARNs, and session tokens before sending to Gemini (`gemini-2.5-flash`).
   - Return a validated `DiagnosticReport` object matching `DiagnosticReportSchema`.
3. Update `apps/api/src/services/provisioningWorker.ts`:
   - Wrap provisioning stages in try/catch. When `retry_count < 2`:
     - Set job status to `'DIAGNOSING'` and call `awsDiagnosticsService`.
     - Save `diagnostic_report` to `provisioning_jobs`.
     - If `isAutoFixable === true`: set status to `'AUTO_FIXING'`, increment `retry_count`, apply the deterministic fix (`APPEND_ALIAS_SUFFIX`, `PATCH_FLOW_BLUEPRINT`, or `SKIP_PHONE_NUMBER`), and retry the step.
     - If `isAutoFixable === false`: set status to `'NEEDS_USER_ACTION'` and exit cleanly without burning retries.
   - If `retry_count >= 2` and the step still fails, mark the job `'FAILED'` with `diagnostic_report` preserved.
4. Add `POST /api/provision/jobs/:jobId/resume` in `apps/api/src/routes/provision.ts` (authenticated):
   - Verifies job ownership, checks status is `'NEEDS_USER_ACTION'` or `'FAILED'`, resets status to `'QUEUED'` and `retry_count` to `0`, and re-enqueues the job into `pgmq`.
5. Verify `apps/api` compiles cleanly with zero TypeScript errors.
```

### Prompt 12: Self-Healing Status Timeline & Diagnostic Recovery Card (`apps/web`)
```text
Update our existing single-page React app in `apps/web` (preserving state-driven view switching without adding React Router) to support self-healing statuses, diagnostic recovery cards, and one-click resume:
1. Ensure React Query polling on `GET /api/provision/jobs/:jobId` continues every 3 seconds while job status is `'QUEUED'`, `'RUNNING'`, `'DIAGNOSING'`, or `'AUTO_FIXING'`, and stops on `'COMPLETED'`, `'NEEDS_USER_ACTION'`, or `'FAILED'`.
2. Update `apps/web/src/components/ProvisioningMonitor.tsx`:
   - Render clear status indicators for `'DIAGNOSING'` (amber pulse: *"Inspecting AWS CloudTrail logs with AI..."*) and `'AUTO_FIXING'` (blue pulse: *"Auto-patching configuration and retrying..."*).
   - If `diagnosticReport` exists on a `'COMPLETED'` job (e.g., `SKIP_PHONE_NUMBER`), display an info banner explaining that softphone/web routing is active and how to claim a local number later.
3. Create `apps/web/src/components/DiagnosticRecoveryCard.tsx` and render it inside `ProvisioningMonitor.tsx` whenever status is `'NEEDS_USER_ACTION'` or `'FAILED'`:
   - Display `diagnosticReport.rootCauseSummary` and numbered `diagnosticReport.userActionSteps`.
   - If `diagnosticReport.category === 'MISSING_IAM_PERMISSION'`, render a button opening the 1-click CloudFormation Quick-Create URL.
   - Render a **"Verify & Resume Setup"** button calling `POST /api/provision/jobs/:jobId/resume` and invalidating the job query so polling resumes immediately.
   - Render an **"Ask AI Assistant About This Error"** button that injects `diagnosticReport` context into the existing chat interface.
4. Verify `apps/web` builds cleanly (`npm run build`) with zero TypeScript errors.
```

---

## 7. Incremental Phase 1.5: Day-2 Contact Center Management (Prompts 13–15)

> ### ⚠️ Incremental Release Notice & Required Manual Updates (Before Running Prompts 13–15)
> **This is an incremental Phase 1.5 expansion** that adds **Day-2 Management (Import, AI Audit/Auto-Fix, Feature Mutations, and Instant Rollback)** on top of your greenfield provisioning app.
>
> Before running Prompts 13–15, apply these **4 specific manual updates**:
> 1. **Update Customer AWS CloudFormation Stack:** Prompt 13 adds `connect:List*`, `connect:Describe*`, and `connect:Update*` permissions to `infra/aws-onboarding-cfn.yaml`. Re-upload the updated YAML to your public S3 bucket (`CFN_TEMPLATE_S3_URL`). Any AWS account synced earlier must click **Update Stack** in AWS CloudFormation before using Day-2 features.
> 2. **Run Supabase Migration `003`:** Execute `supabase/migrations/003_day2_management_and_revisions.sql` in your **Supabase Dashboard -> SQL Editor** to create `contact_center_snapshots` and `flow_revisions` with RLS enabled.
> 3. **Route & Single-Page Preservation:** Adds a `/api/manage/...` route group alongside `/api/provision/...` and adds a **Manage Existing Instance** studio inside your existing single-page React app (no React Router refactor).
> 4. **Gemini Free-Tier Token Management:** Snapshots strip verbose AWS metadata before sending to `gemini-2.5-flash` to stay within free-tier token-per-minute limits.

### Prompt 13: Day-2 Shared Types, Migration `003` & Expanded IAM Permissions
```text
[INCREMENTAL FEATURE — PHASE 1.5: DAY-2 IMPORT, AUDIT & MANAGEMENT]
Note: This is an incremental extension on top of our existing codebase. Do not break existing `/api/provision` endpoints or single-page state navigation.

1. Extend `packages/shared/src/types.ts`:
   - Define and export `ContactCenterSnapshotSchema` & `ContactCenterSnapshot` type capturing:
     - `instanceId`, `instanceAlias`, `instanceArn`, `region`, `capturedAt`
     - `hoursOfOperation`: array of `{ id, name, timeZone, configSummary }`
     - `queues`: array of `{ id, name, status, hoursOfOperationId }`
     - `routingProfiles`: array of `{ id, name, defaultOutboundQueueId, queueIds }`
     - `securityProfiles`: array of `{ id, name }`
     - `users`: array of `{ id, username, firstName, lastName, routingProfileId, securityProfileIds }`
     - `contactFlows`: array of `{ id, name, type, rawContentJson, parsedBlueprint?: FlowBlueprintIR }`
     - `phoneNumbers`: array of `{ id, phoneNumber, targetArn }`
   - Define and export `ChangePlanActionSchema` & `ChangePlanSchema` (Zod) for AI-proposed mutations:
     - `summary`: string
     - `auditFindings`: array of `{ severity: 'CRITICAL' | 'WARNING' | 'INFO', issue: string, fixDescription: string }`
     - `actions`: array of discriminated union operations:
       - `{ type: 'CREATE_QUEUE', name: string, description?: string, hoursOfOperationId: string }`
       - `{ type: 'UPDATE_HOURS', hoursOfOperationId: string, name: string, timeZone: string, schedule: Array<{ day: string, startHour: number, startMinute: number, endHour: number, endMinute: number }> }`
       - `{ type: 'CREATE_USERS', users: Array<{ username: string, firstName: string, lastName: string, roleType: 'ADMIN' | 'SENIOR_EXEC' | 'JUNIOR_EXEC' }> }`
       - `{ type: 'UPDATE_CONTACT_FLOW', contactFlowId: string, flowName: string, updatedBlueprint: FlowBlueprintIR }`
       - `{ type: 'ASSOCIATE_PHONE_FLOW', phoneNumberId: string, contactFlowId: string }`

2. Create `supabase/migrations/003_day2_management_and_revisions.sql` matching Section 3.3 of `low-level-design.md` with RLS enabled on `contact_center_snapshots` and `flow_revisions`.

3. Update `infra/aws-onboarding-cfn.yaml`:
   - Add a new policy statement (`Sid: Day2InspectAndManageConnect`) to `ConnectAIProvisionerRole` granting:
     - Read/Discovery: `connect:ListQueues`, `connect:ListRoutingProfiles`, `connect:ListUsers`, `connect:DescribeUser`, `connect:ListSecurityProfiles`, `connect:ListHoursOfOperations`, `connect:DescribeHoursOfOperation`, `connect:ListContactFlows`, `connect:DescribeContactFlow`, `connect:ListPhoneNumbersV2`
     - Mutations: `connect:UpdateContactFlowContent`, `connect:UpdateContactFlowName`, `connect:UpdateQueueStatus`, `connect:UpdateQueueHoursOfOperation`, `connect:UpdateRoutingProfileQueues`, `connect:UpdateUserRoutingProfile`, `connect:UpdateUserSecurityProfiles`, `connect:UpdateHoursOfOperation`, `connect:DeleteUser`

Verify `packages/shared` compiles with zero TypeScript errors and validate `infra/aws-onboarding-cfn.yaml`.
```

### Prompt 14: Live Instance Inspector, AI Auditor & Mutation Engine (`apps/api`)
```text
[INCREMENTAL FEATURE — PHASE 1.5: DAY-2 BACKEND SERVICES & `/api/manage` ROUTES]
Implement live Amazon Connect discovery, LLM auditing/feature planning, snapshot-backed mutations, and flow rollback in `apps/api`:

1. Create `apps/api/src/services/awsConnectInspectorService.ts`:
   - Accept temporary STS credentials, `region`, and `instanceId`.
   - Fetch queues, routing profiles, security profiles, hours of operation, users (`ListUsers` + `DescribeUser`), contact flows (`ListContactFlows` + `DescribeContactFlow` for `CONTACT_FLOW` types), and phone numbers (`ListPhoneNumbersV2`).
   - Include a deterministic reverse-parser helper (`parseConnectFlowToBlueprint(rawContentJson)`) that maps existing Amazon Connect Flow blocks back into `FlowBlueprintIR` (with safe fallback nodes for custom/unrecognized blocks) so existing flows render cleanly in React Flow.
   - Save and return the normalized `ContactCenterSnapshot` in Supabase `contact_center_snapshots`.

2. Create `apps/api/src/services/day2ArchitectService.ts`:
   - Accept the user's natural-language prompt, the current `ContactCenterSnapshot`, and optional recent CloudWatch logs from `/aws/connect/<instanceAlias>`.
   - Sanitize any 12-digit AWS account IDs or ARNs before calling Gemini (`gemini-2.5-flash`) with a structured JSON output schema matching `ChangePlanSchema`.
   - Validate all returned `updatedBlueprint` objects with `FlowBlueprintIRSchema` and pre-compile them with our deterministic Connect Flow compiler to guarantee zero broken `NextAction` pointers before returning the `ChangePlan` to the frontend.

3. Create `apps/api/src/services/day2MutationService.ts`:
   - Execute an approved `ChangePlan` sequentially using temporary STS credentials:
     - Before executing `UPDATE_CONTACT_FLOW`, fetch the live flow via `DescribeContactFlow` and insert its current `Content` into `flow_revisions` for rollback safety.
     - For `CREATE_USERS`, encrypt generated temporary passwords with AES-256-GCM (`CREDENTIALS_ENCRYPTION_KEY`) and return them once in the response.
     - After all actions succeed, refresh `contact_center_snapshots`.
   - Add a `rollbackLastFlowChange(userId, instanceId, revisionId)` method that restores `previous_content_json` via `UpdateContactFlowContent`.

4. Create `apps/api/src/routes/manage.ts` and mount it at `/api/manage` in `apps/api/src/index.ts` (protected by Firebase auth middleware):
   - `POST /api/manage/import` — Discovers the active Connect instance in the user's synced AWS account and returns `ContactCenterSnapshot`.
   - `POST /api/manage/plan` — Accepts `{ instanceId, prompt, includeCloudWatchLogs }`, runs `day2ArchitectService`, and returns a previewable `ChangePlan`.
   - `POST /api/manage/apply` — Validates and executes an approved `ChangePlan`, returning execution results and any one-time encrypted-at-rest user credentials.
   - `GET /api/manage/revisions/:instanceId` & `POST /api/manage/rollback/:revisionId` — Lists and restores prior contact flow versions.

Verify `apps/api` compiles cleanly with zero TypeScript errors.
```

### Prompt 15: Single-Page "Manage Existing Contact Center" Studio & Diff Approval UI (`apps/web`)
```text
[INCREMENTAL FEATURE — PHASE 1.5: DAY-2 SINGLE-PAGE FRONTEND UI]
Extend our existing single-page React app in `apps/web` (preserving state-driven navigation without adding React Router) so users who already have an Amazon Connect instance can inspect, audit/fix, and add features via AI chat:

1. Update the AWS Sync / Home state in `apps/web`:
   - When `GET /api/aws/status` detects an existing Amazon Connect instance in the user's AWS account, present two clear choices alongside the existing Delete & Recreate option:
     - **"Import & Manage Existing Contact Center"** (primary CTA -> calls `POST /api/manage/import` and switches into the Day-2 Management Studio view).
     - **"Delete & Recreate From Scratch"** (existing flow).

2. Create `apps/web/src/components/Day2ManagementStudio.tsx` rendered inside our single-page app when in Day-2 mode:
   - **Left/Top Live Inventory Strip:** Displays current instance alias, region, active queues, agent count, hours of operation, and claimed phone numbers from `ContactCenterSnapshot`, plus a **"Refresh Snapshot"** button.
   - **Center Interactive Flow Canvas:** Renders the imported flow's `parsedBlueprint` in our existing React Flow component; when a `ChangePlan` includes `UPDATE_CONTACT_FLOW`, preview the updated graph with highlighted modified/added nodes before applying.
   - **Right AI Day-2 Copilot Panel:**
     - Quick-action prompt chips: *"Audit & Fix Issues"*, *"Add New Queue & Agents"*, *"Update Business Hours"*, *"Add VIP Greeting"*.
     - Calls `POST /api/manage/plan` and renders an **Audit Findings & Proposed Change Plan Card** listing severity badges (`CRITICAL`, `WARNING`, `INFO`) and exact AWS mutations to be performed.
     - **"Approve & Apply Changes"** button calling `POST /api/manage/apply` (displaying any newly created agent credentials in our burn-after-read CSV download modal).
     - **"Flow History & Undo"** drawer calling `GET /api/manage/revisions/:instanceId` and `POST /api/manage/rollback/:revisionId` so users can revert any contact flow update in one click.

Verify `apps/web` builds cleanly (`npm run build`) with zero TypeScript or Tailwind CSS errors.
```
