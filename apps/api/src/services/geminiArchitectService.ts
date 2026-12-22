import { ApiError, GoogleGenAI, type Content } from '@google/genai';
import { z } from 'zod';
import { GeminiArchitectResponseSchema, type FlowBlueprintIR } from '@connect-ai/shared';
import { env } from '../config/env.js';

export const CHAT_MODES = ['ARCHITECT', 'POST_SETUP_GUIDE'] as const;
export type ChatMode = (typeof CHAT_MODES)[number];

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ArchitectTurnResult {
  assistantMessage: string;
  isReadyToCompile: boolean;
  missingInfoChecklist: string[];
  /** Null in POST_SETUP_GUIDE mode, where the blueprint is not changed. */
  flowBlueprintIR: FlowBlueprintIR | null;
}

export class AiRateLimitError extends Error {
  constructor() {
    super('Gemini rate limit exceeded after retries');
    this.name = 'AiRateLimitError';
  }
}

export class AiInvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiInvalidResponseError';
  }
}

const MAX_HISTORY_MESSAGES = 10;
const MAX_RETRY_ATTEMPTS = 4;
const BASE_RETRY_DELAY_MS = 1000;

const GuideResponseSchema = z.object({
  assistantMessage: z.string().min(1),
});

const ARCHITECT_SYSTEM_INSTRUCTION = `
You are an expert Amazon Connect contact centre architect. You help non-technical startup founders design a customer support contact centre.

Gather the following information, asking at most 2 concise questions per reply:
(a) Greeting and business purpose: what callers hear first, and what the business does.
(b) Team roles and headcount: for example Admin, Senior and Junior executives. Map each role to a securityProfile of Admin, Agent or QualityAnalyst.
(c) Queues and IVR menu: for example "Press 1 for Support" and "Press 2 for Billing". Each menu key routes to one queue.
(d) Whether to include a Phase 2 Amazon Lex Voice Bot placeholder (enableLexPlaceholder). If the user asks for more detail, explain that it adds a placeholder prompt in the call flow where a future AI voice assistant (Amazon Lex) will be connected. For now it only announces that the assistant is a placeholder and then routes to the menu.

Rules:
- Always return the complete current blueprint in flowBlueprintIR. Start from the current blueprint provided below and change only what the user asked to change.
- Each routingRules.dtmfKey must be a single digit 0-9, "#" or "*", and each dtmfKey must be unique.
- Each routingRules.targetQueue must exactly match the name of a queue in queues.
- Queue names must be unique.
- instanceAliasPrefix must use lowercase letters, digits and hyphens only, with at most 40 characters.
- timezone must be an IANA timezone name such as "America/New_York". Ask for it if unknown.
- Set isReadyToCompile to true only when the greeting, roles, and at least one queue are known and the user has confirmed the design.
- missingInfoChecklist lists the remaining missing items as short phrases. Use an empty array when nothing is missing.
- Respond only with JSON that matches the required schema.
`.trim();

const POST_SETUP_SYSTEM_INSTRUCTION = `
You are a helpful Amazon Connect support assistant. The founder's contact centre has already been deployed. Help them with:
- Testing a softphone call through the Connect access URL.
- Inviting team members. Accounts are created with temporary passwords that users must change at first sign-in.
- Forwarding their business phone number to the claimed number of the contact centre.

Keep answers short and practical. If the founder wants to change the call flow or team design, tell them to return to the design chat before provisioning again.
Respond only with JSON that matches the required schema.
`.trim();

/** Gemini's responseJsonSchema must not contain the $schema meta key that Zod emits. */
export function toGeminiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return jsonSchema;
}

const architectJsonSchema = toGeminiJsonSchema(GeminiArchitectResponseSchema);
const guideJsonSchema = toGeminiJsonSchema(GuideResponseSchema);

export const genAI = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Keeps the last N messages and drops leading assistant turns so the history starts with a user turn. */
export function trimHistory(history: ChatTurn[]): ChatTurn[] {
  const trimmed = history.slice(-MAX_HISTORY_MESSAGES);
  const firstUserIndex = trimmed.findIndex((turn) => turn.role === 'user');
  return firstUserIndex === -1 ? [] : trimmed.slice(firstUserIndex);
}

function toContents(history: ChatTurn[]): Content[] {
  return history.map((turn) => ({
    role: turn.role === 'user' ? 'user' : 'model',
    parts: [{ text: turn.content }],
  }));
}

export async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (err) {
      const isRateLimited = err instanceof ApiError && err.status === 429;
      if (!isRateLimited) {
        throw err;
      }
      if (attempt >= MAX_RETRY_ATTEMPTS) {
        throw new AiRateLimitError();
      }
      const jitterMs = Math.random() * 250;
      await sleep(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1) + jitterMs);
    }
  }
}

export interface ArchitectTurnInput {
  mode: ChatMode;
  history: ChatTurn[];
  latestIr: FlowBlueprintIR | null;
}

/**
 * Runs one conversational turn. `history` must already include the newest user message as its last entry.
 */
export async function generateArchitectTurn({
  mode,
  history,
  latestIr,
}: ArchitectTurnInput): Promise<ArchitectTurnResult> {
  const isGuide = mode === 'POST_SETUP_GUIDE';
  const blueprintContext = latestIr
    ? `\n\nCurrent blueprint (JSON):\n${JSON.stringify(latestIr, null, 2)}`
    : '\n\nCurrent blueprint: none yet.';
  const systemInstruction =
    (isGuide ? POST_SETUP_SYSTEM_INSTRUCTION : ARCHITECT_SYSTEM_INSTRUCTION) + blueprintContext;

  const response = await withRetry(() =>
    genAI.models.generateContent({
      model: env.GEMINI_MODEL,
      contents: toContents(trimHistory(history)),
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseJsonSchema: isGuide ? guideJsonSchema : architectJsonSchema,
      },
    }),
  );

  const text = response.text;
  if (!text) {
    throw new AiInvalidResponseError('Gemini returned an empty response');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new AiInvalidResponseError('Gemini returned non-JSON output');
  }

  if (isGuide) {
    const guide = GuideResponseSchema.safeParse(parsedJson);
    if (!guide.success) {
      throw new AiInvalidResponseError('Gemini guide response failed schema validation');
    }
    return {
      assistantMessage: guide.data.assistantMessage,
      isReadyToCompile: false,
      missingInfoChecklist: [],
      flowBlueprintIR: null,
    };
  }

  const architect = GeminiArchitectResponseSchema.safeParse(parsedJson);
  if (!architect.success) {
    throw new AiInvalidResponseError('Gemini architect response failed schema validation');
  }
  return architect.data;
}
