# Low-Level Design (LLD) & Autonomous AI Build Blueprint (v2)
## Project: AI-Driven Multi-Tenant Amazon Connect Contact Center Provisioning Platform

---

## 1. System Architecture & Tech Stack Overview

This document outlines the complete Low-Level Design (LLD), architectural bottlenecks, mitigation strategies, database schemas, state machines, and **end-to-end sequential prompts** designed for an AI coding assistant (e.g., GitHub Copilot Agent, Cursor, Windsurf) to build the entire platform autonomously.

### 1.1 Approved Technology Stack (Phase 1 — Zero AWS Lambda on Platform Side)
* **Frontend:** React 18+, TypeScript, Vite, Tailwind CSS, React Context API (Auth & UI state), **TanStack React Query v5** (server state & intelligent polling), `@xyflow/react` (React Flow for interactive contact flow diagrams).
* **Authentication & Verification:** **Firebase Authentication** (Email/Password + Email Link Verification + SMS Phone OTP verification).
* **Backend API & Background Worker:** Standalone **Node.js (v20+) + TypeScript + Express** server running both the REST API and an in-process asynchronous queue worker (zero AWS Lambda or API Gateway required on your platform backend in Phase 1).
* **Database & Async Queue:** **Supabase PostgreSQL** (multi-tenant relational store) + **Supabase Queues (`pgmq`)** (zero-cost PostgreSQL-native message queue replacing AWS SQS).
* **AI Orchestration (Phase 1):** **Google Gemini SDK (`@google/genai`)** using free-tier models (`gemini-2.5-flash` with Structured Outputs / JSON Schema enforcement).
* **Target Cloud Infrastructure (Customer AWS Account):** AWS IAM (Cross-Account Role via CloudFormation Quick-Create), Amazon Connect (`@aws-sdk/client-connect`), AWS STS (`@aws-sdk/client-sts`). *(Note: The customer's CloudFormation template uses a standard inline AWS CloudFormation Custom Resource helper solely inside the customer's AWS account to send the webhook callback back to your Express API).*

### 1.2 End-to-End Architecture Diagram

```text
+-----------------------------------------------------------------------------------+
|                                  FRONTEND (React)                                 |
|  [Firebase Auth: Email + Phone OTP] ---> [React Context: Session & Tenant State]  |
|  [AWS Onboarding: 1-Click CFN Link] ---> [React Query: Polls AWS Sync Status]     |
|  [AI Flow Studio: Gemini Chat]      ---> [React Flow: Visual JSON Preview]        |
|  [Provisioning Monitor]             ---> [React Query: Polls Job Progress]        |
+-----------------------------------------+-----------------------------------------+
                                          | HTTPS + Firebase ID Token (Bearer)
                                          v
+-----------------------------------------------------------------------------------+
|                     STANDALONE NODE.JS + EXPRESS SERVER (TS)                      |
|  [Auth Middleware: Firebase Admin SDK verifies JWT & extracts uid/email/phone]    |
|  [Tenant Controller]  [AWS STS Validator]  [Gemini Architect]  [Job Dispatcher]   |
+-------------------+---------------------+-------------------+---------------------+
                    |                     |                   |
                    v                     |                   v
+-----------------------------------+     |     +-----------------------------------+
|      SUPABASE POSTGRESQL DB       |     |     |     SUPABASE QUEUE (pgmq)         |
|  - users                          |     |     |  - Queue: `connect_provisioning`  |
|  - aws_connections                |     |     |  - Enqueues CREATE / RECREATE /   |
|  - chat_sessions & flow_drafts    |     |     |    DELETE jobs with visibility    |
|  - contact_centers                |     |     |    timeout & retry counters       |
|  - provisioning_jobs              |     |     +-----------------+-----------------+
+-----------------------------------+     |                       |
                    ^                     |                       | Poll Loop (3s)
                    |                     |                       v
                    |                     |     +-----------------------------------+
                    +---------------------+-----| IN-PROCESS NODE WORKER (Node/TS)  |
                                          |     |  - Reads `pgmq` message           |
                                          |     |  - Assumes Customer IAM Role (STS)|
                                          +---->|  - Executes Connect Provisioning: |
                                                |    1. Delete old (if recreate)    |
                                                |    2. CreateInstance (async)      |
                                                |    3. Hours of Operation          |
                                                |    4. Queues & Routing Profiles   |
                                                |    5. Security Profiles & Users   |
                                                |    6. CreateContactFlow (JSON)    |
                                                |    7. ClaimPhoneNumber (optional) |
                                                +-----------------+-----------------+
                                                                  |
                                                                  v
                                                +-----------------------------------+
                                                |       CUSTOMER AWS ACCOUNT        |
                                                |  - Cross-Account IAM Role         |
                                                |  - Amazon Connect Instance        |
                                                +-----------------------------------+
```

---

## 2. Component-Level Design

### 2.1 Identity & Verification Layer (Firebase Auth + Express Middleware)
* **Responsibility:** Ensures every user has a verified email address AND a verified mobile phone number before accessing AWS onboarding or AI generation features.
* **Flow:**
  1. User signs up with Email & Password in React using Firebase Client SDK (`createUserWithEmailAndPassword`).
  2. Frontend triggers `sendEmailVerification(user)` and gates dashboard access until `user.emailVerified === true`.
  3. User enters phone number; Firebase `RecaptchaVerifier` + `linkWithPhoneNumber` (or `PhoneAuthProvider`) sends SMS OTP.
  4. Upon OTP confirmation, the user's Firebase JWT (`idToken`) contains both `email_verified: true` and `phone_number`.
  5. Express middleware calls `admin.auth().verifyIdToken(token)`, verifies both claims exist, and upserts the user record into Supabase `users` table.

### 2.2 Zero-Friction AWS Account Sync (CloudFormation Quick-Create + STS)
* **Responsibility:** Non-technical founders cannot write IAM trust policies. We automate IAM role creation using a 1-click AWS CloudFormation Quick-Create URL that calls back directly to your Express server.
* **Mechanics:**
  1. Express generates a cryptographically random `external_id` (UUIDv4) stored in `aws_connections` with status `PENDING_SYNC`.
  2. Frontend opens a pre-populated URL:
     `https://console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?templateURL=<S3_PUBLIC_TEMPLATE_URL>&stackName=ConnectAI-Setup&param_ExternalId=<UUID>&param_PlatformAccountId=<OUR_AWS_ACCOUNT_ID>&param_WebhookUrl=<EXPRESS_PUBLIC_WEBHOOK_URL>`
  3. CloudFormation creates an IAM Role (`ConnectAIProvisionerRole`) in the customer's AWS account trusting our AWS Account ID with condition `sts:ExternalId = <UUID>`, and triggers a CloudFormation Custom Resource that POSTs `{ externalId, roleArn, awsAccountId, region }` to `POST /api/aws/webhook` on your Express server.
  4. Express immediately runs `STS:AssumeRole` to validate credentials and runs `Connect:ListInstances` to check if the account already has an active Connect instance.
  5. React Query (`refetchInterval: 3000`) detects `status === 'VERIFIED'` and unlocks the AI Studio.
  6. *(Local Dev Convenience)* Since localhost isn't reachable by AWS webhooks without a tunnel (like ngrok/cloudflared), the UI also provides a 1-click **"Paste Role ARN"** fallback (`POST /api/aws/manual-sync`) that works seamlessly on `localhost`.

### 2.3 Conversational AI Architect & Deterministic Flow Compiler
* **Responsibility:** Translates vague natural language requests into validated Amazon Connect Flow JSON without hallucinating broken block pointers.
* **Two-Stage Pipeline:**
  * **Stage A: Gemini Conversation & Structured IR Generation (`gemini-2.5-flash`)**
    * System prompt instructs Gemini to act as a Solutions Architect. It asks concise, targeted follow-up questions covering: (1) Business use case & greeting, (2) Team roles & headcount (e.g., Admin, Senior Agents, Junior Agents), (3) Queues & Operating Hours, and (4) Phase 2 Lex Voice Bot placeholder toggle.
    * Uses Gemini's `responseSchema` (JSON Schema) so every assistant turn returns:
      ```json
      {
        "assistantMessage": "string",
        "isReadyToCompile": true,
        "missingInfoChecklist": ["string"],
        "flowBlueprintIR": {
          "instanceAliasPrefix": "acme-support",
          "timezone": "America/New_York",
          "welcomeGreeting": "Thank you for calling Acme Support.",
          "roles": [
            { "roleName": "Admin", "count": 1, "securityProfile": "Admin" },
            { "roleName": "Senior Executive", "count": 2, "securityProfile": "Agent" },
            { "roleName": "Junior Executive", "count": 7, "securityProfile": "Agent" }
          ],
          "queues": [
            { "name": "Tier1_Support", "description": "General inquiries" },
            { "name": "Escalations", "description": "Senior executive queue" }
          ],
          "routingRules": [
            { "dtmfKey": "1", "label": "General Support", "targetQueue": "Tier1_Support" },
            { "dtmfKey": "2", "label": "Billing & Escalations", "targetQueue": "Escalations" }
          ],
          "enableLexPlaceholder": false
        }
      }
      ```
  * **Stage B: Deterministic TypeScript Compiler (`flowCompiler.ts`)**
    * Takes `flowBlueprintIR` and generates:
      1. **Amazon Connect Flow JSON:** Valid AWS Connect Flow Language (`Version: "2019-10-30"`) with real UUIDv4 `Identifier` blocks (`MessageParticipant`, `GetParticipantInput`, `SetWorkingQueue`, `TransferToQueue`, `DisconnectParticipant`), guaranteeing 100% valid `Transitions` and `Metadata` coordinates.
      2. **React Flow Graph (`nodes[]`, `edges[]`):** Visual nodes and edges so the user sees an interactive diagram on screen and can click **Approve & Deploy**.

### 2.4 In-Process Asynchronous Provisioning Worker (Supabase Queue `pgmq`)
* **Responsibility:** Executes long-running AWS infrastructure creation reliably inside the Express Node.js process without blocking HTTP threads.
* **Queue Design (`pgmq`):**
  * Uses PostgreSQL extension `pgmq` (`SELECT pgmq.create('connect_provisioning');`).
  * **Enforce 1-Instance Rule:** Before enqueueing a `CREATE` job, Express checks `contact_centers` for `aws_connection_id`. If an active center exists and `action !== 'RECREATE'`, the API rejects with `409 Conflict`. If `action === 'RECREATE'`, the worker first runs `DeleteInstance` and waits until `DescribeInstance` returns `ResourceNotFoundException` before creating the new instance.
  * **Graceful Shutdown & Idempotency:** Each job stores `current_step` and `provisioned_artifacts` (JSONB) in `provisioning_jobs`. If the Node server restarts mid-provisioning, `pgmq`'s visibility timeout (`300s`) makes the message reappear and the worker resumes from the saved step.

---

## 3. Database Schema (Supabase PostgreSQL)

```sql
-- Enable required extensions
create extension if not exists "uuid-ossp";
create extension if not exists "pgmq";

-- Create queue
select pgmq.create('connect_provisioning');

-- 1. Users table (synced from Firebase Auth)
create table public.users (
  id uuid primary key default uuid_generate_v4(),
  firebase_uid text unique not null,
  email text unique not null,
  phone_number text unique not null,
  is_verified boolean not null default false,
  created_at timestamptz not null default now()
);

-- 2. Customer AWS Connections (1 active connection per user in MVP)
create table public.aws_connections (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  external_id uuid unique not null default uuid_generate_v4(),
  aws_account_id text,
  iam_role_arn text,
  aws_region text not null default 'us-east-1',
  status text not null check (status in ('PENDING_SYNC', 'VERIFIED', 'INVALID_PERMISSIONS', 'DISCONNECTED')),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  unique(user_id)
);

-- 3. Contact Centers (Enforces strictly 1 active contact center per AWS account)
create table public.contact_centers (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  aws_connection_id uuid not null references public.aws_connections(id) on delete cascade,
  connect_instance_id text,
  connect_instance_arn text,
  instance_alias text not null,
  access_url text,
  claimed_phone_number text,
  status text not null check (status in ('PROVISIONING', 'ACTIVE', 'DELETING', 'FAILED')),
  blueprint_ir jsonb not null,
  compiled_connect_flow jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(aws_connection_id)
);

-- 4. AI Chat Sessions & Draft Flows
create table public.chat_sessions (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  messages jsonb not null default '[]'::jsonb,
  latest_ir jsonb,
  compiled_flow_json jsonb,
  react_flow_graph jsonb,
  is_approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 5. Provisioning Jobs (Tracks async worker state for React Query polling)
create table public.provisioning_jobs (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  aws_connection_id uuid not null references public.aws_connections(id) on delete cascade,
  chat_session_id uuid not null references public.chat_sessions(id),
  job_type text not null check (job_type in ('CREATE', 'RECREATE', 'DELETE')),
  status text not null check (status in ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
  current_step text not null default 'QUEUED',
  progress_percent int not null default 0,
  provisioned_artifacts jsonb not null default '{}'::jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
```

---

## 4. Technical Bottlenecks & Engineering Mitigations

| # | Bottleneck / Failure Mode | Root Cause | Concrete Engineering Mitigation |
| :--- | :--- | :--- | :--- |
| **1** | **Amazon Connect `CreateInstance` takes 2–5 minutes** | AWS provisions underlying telephony, directory, and S3 storage asynchronously. HTTP requests time out at 30s. | In-process Node worker calls `CreateInstance`, stores `InstanceId` in `provisioning_jobs.provisioned_artifacts`, and polls `DescribeInstance` with exponential backoff (10s -> 20s) until `InstanceStatus === 'ACTIVE'`. Frontend uses React Query (`refetchInterval: 4000`) to display live step progress. |
| **2** | **STS Temporary Credential Expiration (15–60 mins)** | `AssumeRole` credentials expire mid-job if retries or deletion take longer than expected. | Create a helper `getConnectClientForTenant(roleArn, externalId)` that caches STS credentials with a 5-minute safety buffer and automatically refreshes them before any AWS SDK call. |
| **3** | **AWS Service Quota & Alias Collision on Recreate** | Default AWS accounts allow only 1–2 Connect instances per region. Deleting an instance takes 1–3 minutes; immediate recreation with the same alias fails with `ResourceConflictException`. | On `RECREATE`, worker calls `DeleteInstance`, polls `DescribeInstance` until `ResourceNotFoundException` is thrown, waits an additional 15-second cooldown, and appends a random 4-char suffix to `InstanceAlias` (e.g., `acme-support-x9k2`). |
| **4** | **LLM Hallucinating Invalid Connect Flow JSON** | Amazon Connect's Flow JSON requires exact UUID references in `Transitions.NextAction` and valid AWS parameter schemas. Raw LLM JSON fails `CreateContactFlow` 90% of the time. | Gemini **never** outputs AWS Connect Flow JSON directly. Gemini outputs a strict Zod-validated `FlowBlueprintIR`. Our deterministic TypeScript `FlowCompiler` builds the AWS JSON and auto-wires all UUIDs. |
| **5** | **Free Gemini SDK Rate Limits (RPM / TPM)** | Free tier Gemini API keys enforce strict Requests-Per-Minute (RPM) limits (~15 RPM on Flash). | Implement: (1) Frontend input debouncing, (2) Server-side token truncation (send only the last 10 conversation turns + current `FlowBlueprintIR` state), and (3) Exponential backoff retry on HTTP `429 RESOURCE_EXHAUSTED`. |
| **6** | **Supabase Queue (`pgmq`) Worker Polling & Concurrency** | Naive tight polling loops exhaust Postgres connections, or simultaneous jobs block the Node event loop. | Run a single sequential `while (!isShuttingDown)` async loop in Node using `pgmq.read('connect_provisioning', 300, 1)`. When queue is empty, await a 3000ms timer. Register `SIGINT`/`SIGTERM` handlers to finish current step cleanly before exit. |
| **7** | **Phone Number Claiming Restrictions by Region** | `ClaimPhoneNumber` succeeds automatically in US/UK/AU, but fails in regulated countries (e.g., India) without manual KYC documents. | Wrap `SearchAvailablePhoneNumbers` + `ClaimPhoneNumber` in a non-fatal `try/catch` block as the final provisioning step. If AWS rejects due to regulatory requirements, mark the Connect instance `ACTIVE` anyway and display a Guided Concierge notice explaining how to test via browser softphone or upload KYC in AWS Console. |
| **8** | **Localhost Webhook Unreachability During Development** | AWS CloudFormation cannot POST a webhook to `http://localhost:4000` unless exposed via a public URL/tunnel. | Support **both** automatic webhook callback (when `PUBLIC_API_URL` is configured via ngrok/production domain) AND a 1-click **"Paste Role ARN"** sync box in the UI for instant local development without tunnels. |

---

## 5. Step-by-Step Autonomous Copilot Prompts

> **Instructions for Developer:** Create an empty repository folder (e.g., `connect-ai-builder`), place this `low-level-design.md` file in the root directory, open it in your AI IDE (VS Code + Copilot Agent or Cursor), and paste **Prompts 1 through 9** sequentially.

---

### Prompt 1: Monorepo Initialization & Shared TypeScript Contracts
```text
Read `low-level-design.md` in the root directory to understand the full architecture (React + Express + Firebase Auth + Supabase Postgres/pgmq + Gemini SDK + Amazon Connect, with zero platform AWS Lambda in Phase 1).

Execute Prompt 1:
1. Create a TypeScript monorepo with root `package.json` workspaces (`apps/web`, `apps/api`, `packages/shared`) and root scripts (`dev` using `concurrently` to run both Express API and Vite web app, and `build`).
2. Inside `packages/shared/src/types.ts`, define and export strict TypeScript interfaces and Zod validation schemas for:
   - `UserProfile` (`id`, `firebaseUid`, `email`, `phoneNumber`, `isVerified`)
   - `AwsConnection` (`id`, `userId`, `externalId`, `awsAccountId`, `iamRoleArn`, `awsRegion`, `status`: `'PENDING_SYNC' | 'VERIFIED' | 'INVALID_PERMISSIONS' | 'DISCONNECTED'`)
   - `AgentRoleSpec` (`roleName`: string, `count`: number, `securityProfile`: `'Admin' | 'Agent' | 'QualityAnalyst'`)
   - `QueueSpec` (`name`: string, `description`: string)
   - `RoutingRuleSpec` (`dtmfKey`: string, `label`: string, `targetQueue`: string)
   - `FlowBlueprintIR` (`instanceAliasPrefix`: string, `timezone`: string, `welcomeGreeting`: string, `roles`: AgentRoleSpec[], `queues`: QueueSpec[], `routingRules`: RoutingRuleSpec[], `enableLexPlaceholder`: boolean)
   - `GeminiArchitectResponse` (`assistantMessage`: string, `isReadyToCompile`: boolean, `missingInfoChecklist`: string[], `flowBlueprintIR`: FlowBlueprintIR)
   - `ReactFlowGraph` (`nodes`: Array<{ id: string; type?: string; position: { x: number; y: number }; data: { label: string; details?: string } }>, `edges`: Array<{ id: string; source: string; target: string; label?: string }>)
   - `ProvisioningJob` (`id`, `jobType`: `'CREATE' | 'RECREATE' | 'DELETE'`, `status`: `'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'`, `currentStep`: string, `progressPercent`: number, `provisionedArtifacts`: Record<string, any>, `errorMessage`?: string)
3. Create `.env.example` files in both `apps/api` and `apps/web` listing all required Firebase, Supabase, Gemini API, Express `PUBLIC_API_URL`, and Platform AWS IAM credentials.
4. Install all required dependencies in `apps/api` (`express`, `cors`, `dotenv`, `zod`, `firebase-admin`, `@supabase/supabase-js`, `@google/genai`, `@aws-sdk/client-sts`, `@aws-sdk/client-connect`, `uuid`) and `apps/web` (`react`, `react-dom`, `firebase`, `@tanstack/react-query`, `@xyflow/react`, `lucide-react`, `axios`, `tailwindcss`).
```

---

### Prompt 2: Supabase Database Migration & Customer AWS CloudFormation Template
```text
Create the database migration file and the customer-side AWS CloudFormation onboarding template:

1. Create `supabase/migrations/001_initial_schema.sql` containing:
   - Extensions `uuid-ossp` and `pgmq`.
   - Queue creation: `SELECT pgmq.create('connect_provisioning');`.
   - Tables `users`, `aws_connections`, `contact_centers`, `chat_sessions`, and `provisioning_jobs` with exact foreign keys, unique constraints (enforcing 1 `aws_connection` per user and 1 `contact_center` per `aws_connection`), and check constraints.
   - Helper PostgreSQL RPC functions so the Express Node.js backend can call `pgmq` cleanly via `supabase.rpc()`:
     - `enqueue_provisioning_job(p_payload jsonb)` -> wraps `pgmq.send('connect_provisioning', p_payload)`
     - `read_provisioning_job(p_vt int)` -> wraps `pgmq.read('connect_provisioning', p_vt, 1)`
     - `archive_provisioning_job(p_msg_id bigint)` -> wraps `pgmq.archive('connect_provisioning', p_msg_id)`

2. Create `infra/aws-onboarding-cfn.yaml` (AWS CloudFormation template) that non-technical users launch in their own AWS account via 1-click Quick-Create URL:
   - Parameters: `ExternalId` (String), `PlatformAccountId` (String), `WebhookUrl` (String).
   - Resource `ConnectAIProvisionerRole` (`AWS::IAM::Role`):
     - `AssumeRolePolicyDocument` allowing `sts:AssumeRole` from `PlatformAccountId` ONLY when `sts:ExternalId` equals `ExternalId`.
     - Inline policy granting least-privilege permissions required to create and manage an Amazon Connect instance: `connect:*`, `ds:CreateDirectory`, `ds:DescribeDirectories`, `ds:DeleteDirectory`, `iam:CreateServiceLinkedRole`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`, `s3:CreateBucket`, `s3:PutBucketPolicy`, `kms:CreateKey`, `kms:DescribeKey`, `lex:GetBots` (for future Phase 2).
   - Resource `WebhookNotifier` (an AWS CloudFormation Custom Resource using Python `urllib.request`) that sends an HTTP POST to `WebhookUrl` with `{ externalId, roleArn, awsAccountId, region }` on stack `Create` and `Update`, and always outputs `RoleArn` in CloudFormation `Outputs` so users can also copy-paste it if running locally.
```

---

### Prompt 3: Standalone Express Backend Core, Firebase Auth Middleware & AWS STS Handshake
```text
Build the standalone Express backend foundation in `apps/api/src`:

1. `config/env.ts`: Validate and export environment variables using Zod (`PORT`, `PUBLIC_API_URL`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `PLATFORM_AWS_ACCESS_KEY_ID`, `PLATFORM_AWS_SECRET_ACCESS_KEY`, `PLATFORM_AWS_ACCOUNT_ID`, `CFN_TEMPLATE_S3_URL`).
2. `lib/supabase.ts`: Initialize Supabase admin client using `SUPABASE_SERVICE_ROLE_KEY`.
3. `middleware/requireVerifiedUser.ts`:
   - Extract `Authorization: Bearer <token>`.
   - Verify token via `firebase-admin`.
   - Enforce that `decodedToken.email_verified === true` and `decodedToken.phone_number` is present; otherwise return HTTP `403` with `{ code: 'VERIFICATION_REQUIRED', emailVerified, phoneVerified }`.
   - Upsert the user into `public.users` and attach `req.user` (`id`, `firebaseUid`, `email`, `phoneNumber`).
4. `services/awsStsService.ts`:
   - Implement `assumeCustomerRole(roleArn: string, externalId: string, region: string)` using `@aws-sdk/client-sts` to return temporary AWS credentials.
   - Implement `validateCustomerAwsAccess(roleArn: string, externalId: string, region: string)` which assumes the role and calls `ConnectClient.send(new ListInstancesCommand({}))` to verify permissions and check if any existing Connect instances already exist in that account.
5. `routes/awsRoutes.ts`:
   - `POST /api/aws/init-onboarding`: Creates or resets a `PENDING_SYNC` row in `aws_connections` with a fresh `external_id` UUID, and constructs the 1-click AWS CloudFormation Quick-Create URL pre-filled with `ExternalId`, `PlatformAccountId`, and `WebhookUrl` (`${PUBLIC_API_URL}/api/aws/webhook`).
   - `POST /api/aws/webhook`: Endpoint called by the customer's CloudFormation stack. Validates `externalId` exists in `aws_connections`, saves `iam_role_arn` and `aws_account_id`, runs `validateCustomerAwsAccess`, and updates status to `VERIFIED` (or `INVALID_PERMISSIONS`).
   - `POST /api/aws/manual-sync`: Endpoint allowing a user to paste a `roleArn` (and optional `region`) directly in the UI—especially useful during local development without a public webhook tunnel—running the same `validateCustomerAwsAccess` check.
   - `GET /api/aws/status`: Returns the user's current `aws_connections` record and any existing `contact_centers` record (used by React Query polling).
```

---

### Prompt 4: Gemini AI Architect Service & Deterministic Connect Flow Compiler
```text
Build the AI conversation engine and deterministic Amazon Connect Flow JSON compiler in `apps/api/src`:

1. `services/geminiArchitectService.ts`:
   - Initialize Google Gemini SDK (`@google/genai`) using `GEMINI_API_KEY` and free-tier model `gemini-2.5-flash`.
   - Write a detailed system instruction guiding the LLM to help non-technical startup founders design a customer support contact center:
     - Ask 1–2 concise questions at a time if information is missing: (a) Greeting & business purpose, (b) Team roles and user counts (e.g., Admin, Senior, Junior executives), (c) Queues and IVR menu options (e.g., Press 1 for Support, Press 2 for Billing), (d) Whether to include a Phase 2 Amazon Lex Voice Bot placeholder node (explain clearly what it does if the user asks "explain more").
     - Also support a `POST_SETUP_GUIDE` mode to answer post-deployment founder questions (testing softphone calls, inviting team members, forwarding business numbers).
     - Always return valid JSON matching `GeminiArchitectResponse` using Gemini's `responseSchema` structured output configuration.
     - Keep conversation context trimmed to the last 10 messages plus the latest `FlowBlueprintIR` to stay well within free-tier token/RPM limits, and add a retry wrapper with exponential backoff on HTTP 429 errors.

2. `services/flowCompiler.ts`:
   - Implement `compileBlueprintToConnectFlow(ir: FlowBlueprintIR)` which deterministically transforms `FlowBlueprintIR` into:
     - `connectFlowJson`: A 100% valid Amazon Connect Contact Flow JSON (`Version: "2019-10-30"`, `StartAction`, `Metadata`, and `Actions` array) using real `uuidv4()` identifiers:
       - Block 1: `MessageParticipant` playing `ir.welcomeGreeting`.
       - Block 2 (if `ir.enableLexPlaceholder` is true): `MessageParticipant` stating *"AI Voice Assistant module placeholder active - routing to menu"*.
       - Block 3: `GetParticipantInput` reading 1 DTMF digit with branches mapped to `ir.routingRules` (`Condition: Equals`, `Operand: rule.dtmfKey`) and a default timeout/error fallback to the first queue.
       - Queue Blocks: For each queue in `ir.queues`, generate `UpdateContactTargetQueue` (`SetWorkingQueue`) -> `TransferContactToQueue` -> `DisconnectParticipant`.
     - `reactFlowGraph`: Generates `nodes` (with clean auto-layout X/Y coordinates) and `edges` (with DTMF key labels) so the frontend can visually render the exact contact flow diagram.

3. `routes/chatRoutes.ts`:
   - `POST /api/chat/message`: Accepts `{ sessionId?, message, mode?: 'ARCHITECT' | 'POST_SETUP_GUIDE' }`, appends user message to `chat_sessions`, invokes `geminiArchitectService`, compiles `flowBlueprintIR` via `flowCompiler`, updates `chat_sessions`, and returns `{ sessionId, assistantMessage, isReadyToCompile, missingInfoChecklist, flowBlueprintIR, reactFlowGraph }`.
   - `POST /api/chat/approve`: Marks `chat_sessions.is_approved = true` after validating `flowBlueprintIR` with Zod.
```

---

### Prompt 5: In-Process Node Provisioning Worker (`pgmq` + Amazon Connect SDK)
```text
Build the asynchronous provisioning routes and in-process Node.js background worker in `apps/api/src`:

1. `routes/provisionRoutes.ts`:
   - `POST /api/provision/start`: Accepts `{ chatSessionId, action: 'CREATE' | 'RECREATE' }`.
     - Verify `aws_connections.status === 'VERIFIED'` and `chat_sessions.is_approved === true`.
     - Check `contact_centers` for this `aws_connection_id`. If one already exists and `action === 'CREATE'`, return HTTP `409 Conflict` (`INSTANCE_ALREADY_EXISTS`).
     - Insert a `QUEUED` row in `provisioning_jobs` and call `supabase.rpc('enqueue_provisioning_job', { p_payload: { jobId, userId, awsConnectionId, chatSessionId, action } })`.
   - `POST /api/provision/delete`: Enqueues a `DELETE` job to tear down the user's existing contact center.
   - `GET /api/provision/jobs/:jobId`: Returns current `provisioning_jobs` row (`status`, `currentStep`, `progressPercent`, `provisionedArtifacts`, `errorMessage`) for React Query polling.

2. `workers/provisioningWorker.ts`:
   - Implement a resilient in-process polling worker (`startProvisioningWorker()` and `stopProvisioningWorker()`) using `supabase.rpc('read_provisioning_job', { p_vt: 300 })`. When no message is returned, sleep 3000ms.
   - Use `assumeCustomerRole` from `awsStsService.ts` to instantiate `ConnectClient`.
   - Execute steps idempotently, updating `provisioning_jobs` (`current_step`, `progress_percent`, `provisioned_artifacts`) after each step:
     - **Step 1 (If `RECREATE` or `DELETE`):** Call `DeleteInstanceCommand`, then poll `DescribeInstanceCommand` every 10s until `ResourceNotFoundException` is caught, then wait 15s cooldown. Delete old row from `contact_centers`. (If `DELETE` only, mark job `COMPLETED` and archive message).
     - **Step 2 (`CREATE_INSTANCE` - 20%):** Call `CreateInstanceCommand` with `IdentityManagementType: 'CONNECT_MANAGED'`, unique `InstanceAlias` (`${ir.instanceAliasPrefix}-${random4Chars}`), `InboundCallsEnabled: true`, `OutboundCallsEnabled: true`. Save `InstanceId` and `InstanceArn`.
     - **Step 3 (`WAIT_INSTANCE_ACTIVE` - 45%):** Poll `DescribeInstanceCommand` every 15s (up to 6 minutes) until `Instance.InstanceStatus === 'ACTIVE'`. Save `ServiceRole` and `AccessUrl`.
     - **Step 4 (`CONFIGURE_HOURS_AND_QUEUES` - 65%):** Fetch default `HoursOfOperation` via `ListHoursOfOperationsCommand`, then create each queue in `ir.queues` via `CreateQueueCommand`, saving a map of `queueName -> queueArn`.
     - **Step 5 (`CREATE_ROUTING_AND_USERS` - 80%):** Create a `RoutingProfile` linked to the created queues via `CreateRoutingProfileCommand`. Fetch `SecurityProfiles` (`Admin`, `Agent`) via `ListSecurityProfilesCommand`. Create user accounts for each role in `ir.roles` via `CreateUserCommand` with generated temporary passwords (store generated usernames/temp passwords in `provisioned_artifacts` so the user can view them once).
     - **Step 6 (`DEPLOY_CONTACT_FLOW` - 90%):** Replace placeholder queue ARNs inside `compiled_connect_flow` with the real AWS Queue ARNs created in Step 4, then call `CreateContactFlowCommand` (`Type: 'CONTACT_FLOW'`).
     - **Step 7 (`CLAIM_PHONE_NUMBER` - 95%):** In a non-fatal `try/catch`, search a toll-free or DID number via `SearchAvailablePhoneNumbersCommand` (`PhoneNumberCountryCode: 'US'`, `PhoneNumberType: 'TOLL_FREE'`) and claim + associate it to the contact flow via `ClaimPhoneNumberCommand` + `AssociatePhoneNumberContactFlowCommand`. If region/account restricts number claiming, record a warning note in `provisioned_artifacts.phoneWarning` without failing the job.
     - **Step 8 (`FINALIZE` - 100%):** Insert active record into `contact_centers`, mark `provisioning_jobs.status = 'COMPLETED'`, and call `archive_provisioning_job`.
3. `apps/api/src/index.ts`: Start the Express HTTP server on `PORT`, call `startProvisioningWorker()`, and attach `SIGINT`/`SIGTERM` handlers for clean shutdown.
```

---

### Prompt 6: Frontend Firebase Auth (Email + SMS OTP) & Context Provider
```text
Build the authentication and global state layer in `apps/web/src`:

1. `lib/firebase.ts`: Initialize Firebase App and export `auth` (`getAuth`).
2. `lib/apiClient.ts`: Create an Axios instance pointing to `VITE_API_BASE_URL` with a request interceptor that automatically attaches the current user's fresh Firebase ID token (`await auth.currentUser?.getIdToken()`) in the `Authorization: Bearer` header.
3. `context/AppContext.tsx`: Create `AppProvider` and `useApp()` hook managing:
   - `firebaseUser`, `authLoading`, `emailVerified`, `phoneVerified`
   - `awsConnection` (synced via React Query)
   - `contactCenter` (synced via React Query)
   - `activeChatSessionId`, `setActiveChatSessionId`
   - `activeJobId`, `setActiveJobId`
4. `components/AuthGate.tsx`: A clean, multi-step Tailwind CSS authentication & verification flow:
   - **Step 1 (Sign Up / Sign In):** Email & password form with toggle between Login and Register.
   - **Step 2 (Email Verification Gate):** If `!user.emailVerified`, show a clear screen instructing the user to click the link sent to their email, with "Resend Verification Email" and "I've Verified — Check Now" (`user.reload()`) buttons.
   - **Step 3 (Phone Number & OTP Verification Gate):** If `!user.phoneNumber`, render phone input with country code, invisible Firebase `RecaptchaVerifier`, SMS OTP code input (`linkWithPhoneNumber` / `confirmationResult.confirm(otp)`), and error handling.
   - Only render `children` once both email AND phone are verified.
```

---

### Prompt 7: Frontend AWS Onboarding Wizard & React Query Polling
```text
Build the AWS Account Connection & Contact Center Status dashboard in `apps/web/src/components`:

1. `AwsOnboardingCard.tsx`:
   - Uses `@tanstack/react-query` (`useQuery`) to poll `GET /api/aws/status` every `3000ms` while `status === 'PENDING_SYNC'`, and automatically stops fast polling once `status === 'VERIFIED'`.
   - Displays a beginner-friendly 3-step guide for non-technical startup founders:
     - **Button 1 ("Generate 1-Click AWS Setup Link"):** Calls `POST /api/aws/init-onboarding` and opens the AWS CloudFormation Quick-Create URL in a new tab.
     - Visual instructions: *"1. Sign into your AWS Console -> 2. Check 'I acknowledge AWS CloudFormation might create IAM resources' -> 3. Click 'Create stack' -> 4. Return here; this page will auto-unlock automatically (or paste the RoleArn output below if testing on localhost)."*
     - Prominent **"Paste IAM Role ARN (Instant Sync / Local Dev)"** input box calling `POST /api/aws/manual-sync` with region selector (`us-east-1`, `us-west-2`, `eu-west-2`, `ap-southeast-2`).
2. `ExistingCenterBanner.tsx`:
   - Shown when `awsConnection.status === 'VERIFIED'` and an active `contactCenter` already exists.
   - Displays Instance Alias, Direct Connect Access URL (`https://<alias>.my.connect.aws`), Claimed Phone Number (or Softphone-only notice), and two action buttons:
     - **"View / Delete Contact Center"** (with confirmation modal calling `POST /api/provision/delete`)
     - **"Delete & Recreate via AI Studio"** (triggers warning that existing instance will be deleted before creating the new one).
```

---

### Prompt 8: Frontend AI Flow Studio (Gemini Chat + Interactive React Flow Diagram)
```text
Build the split-screen AI Contact Center Studio in `apps/web/src/components/FlowStudio.tsx`:

1. **Left Pane — AI Architect Chat:**
   - Displays conversation history (`assistant` and `user` bubbles) with a starter prompt chip bar (e.g., *"Customer support team with 1 admin, 2 senior & 7 junior agents"*, *"E-commerce order tracking & returns desk"*).
   - Sends user messages to `POST /api/chat/message` via React Query `useMutation`.
   - Displays a live **Readiness Checklist** badge bar showing what Gemini still needs (Greeting, Roles, Queues, Routing) vs. what is already captured.
   - Includes a toggle/explanation card for **Phase 2 Amazon Lex Voice Bot Placeholder** when discussed in chat.
2. **Right Pane — Live React Flow Visual Diagram (`@xyflow/react`):**
   - Renders `reactFlowGraph.nodes` and `reactFlowGraph.edges` in real time as the user chats with Gemini, complete with `<Background />`, `<Controls />`, and custom styled nodes for Greeting, IVR Menu, Queues, and Agent Roles.
   - Includes a **"View Raw Connect JSON"** drawer toggle for technical inspection.
   - Displays a prominent **"Approve & Build Contact Center"** button (enabled when `isReadyToCompile === true`), which calls `POST /api/chat/approve` and then `POST /api/provision/start` (`action: 'CREATE'` or `'RECREATE'`), setting `activeJobId` in `AppContext`.
```

---

### Prompt 9: Frontend Live Provisioning Tracker, Post-Setup Guided Concierge & App Assembly
```text
Build the live provisioning monitor, post-setup LLM launch concierge, and assemble the complete React application in `apps/web/src`:

1. `components/ProvisioningTracker.tsx`:
   - Uses React Query (`useQuery`) polling `GET /api/provision/jobs/:jobId` every `4000ms` until `status === 'COMPLETED' || status === 'FAILED'`.
   - Renders a vertical step-by-step progress stepper (`QUEUED` -> `CREATE_INSTANCE` -> `WAIT_INSTANCE_ACTIVE` -> `CONFIGURE_HOURS_AND_QUEUES` -> `CREATE_ROUTING_AND_USERS` -> `DEPLOY_CONTACT_FLOW` -> `CLAIM_PHONE_NUMBER` -> `COMPLETED`) with an animated progress bar (`progressPercent%`) and estimated remaining time notice (~3 minutes).
   - On `FAILED`, displays the exact error message and a **"Retry Provisioning"** button.
2. `components/LaunchConciergeModal.tsx`:
   - Displayed immediately when `status === 'COMPLETED'`.
   - Shows the generated **Admin & Agent Credentials table** (usernames, roles, temporary passwords with copy buttons) and direct Connect Access URL.
   - Embeds a **Post-Setup AI Concierge** panel where a non-technical founder can click quick-action guides or ask follow-up questions (powered by `/api/chat/message` with `mode: 'POST_SETUP_GUIDE'`):
     - *"How do I log in and test my first call in the browser?"*
     - *"How do I forward my existing business phone number to Connect?"*
     - *"How do I invite my 2 senior and 7 junior team members?"*
3. `App.tsx`:
   - Wrap the application in `QueryClientProvider` and `AppProvider` inside `AuthGate`.
   - Render a clean top navigation bar showing Verified Email/Phone badges, Connected AWS Account ID badge, and Logout button.
   - Orchestrate the seamless user journey: `AwsOnboardingCard` -> `ExistingCenterBanner` (if exists) -> `FlowStudio` -> `ProvisioningTracker` -> `LaunchConciergeModal`.
4. Verify TypeScript compilation across `packages/shared`, `apps/api`, and `apps/web` (`npm run build`) and fix any type or import errors so the project builds cleanly.
```
