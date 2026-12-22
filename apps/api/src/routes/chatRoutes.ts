import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  CompilableBlueprintSchema,
  type FlowBlueprintIR,
  type ReactFlowGraph,
} from '@connect-ai/shared';
import { Prisma } from '@prisma/client';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { prisma } from '../lib/prisma.js';
import {
  AiInvalidResponseError,
  AiRateLimitError,
  CHAT_MODES,
  generateArchitectTurn,
  type ChatTurn,
} from '../services/geminiArchitectService.js';
import {
  compileBlueprintToConnectFlow,
  FlowCompileError,
  type ConnectFlowJson,
} from '../services/flowCompiler.js';

const messageSchema = z.object({
  sessionId: z.uuid().optional(),
  message: z.string().trim().min(1).max(4000),
  mode: z.enum(CHAT_MODES).optional(),
});

const approveSchema = z.object({
  sessionId: z.uuid(),
});

interface StoredChatMessage extends ChatTurn {
  createdAt: string;
}

interface ChatSessionRow {
  id: string;
  userId: string;
  messages: StoredChatMessage[];
  latestIr: FlowBlueprintIR | null;
  compiledFlowJson: ConnectFlowJson | null;
  reactFlowGraph: ReactFlowGraph | null;
  isApproved: boolean;
  isReadyToCompile: boolean;
}

// Nullable Json columns must be written as SQL NULL (DbNull), not JSON null.
function toNullableJson(value: Prisma.InputJsonValue | null) {
  return value === null ? Prisma.DbNull : value;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseBody<T extends z.ZodType>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    res.status(400).json({
      code: 'INVALID_REQUEST',
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return undefined;
  }
  return result.data;
}

async function loadOwnedSession(sessionId: string, userId: string) {
  let row;
  try {
    row = await prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
  } catch (err) {
    throw new Error(`Failed to load chat session: ${errorMessage(err)}`);
  }
  return row as ChatSessionRow | null;
}

function tryCompile(ir: FlowBlueprintIR) {
  try {
    return { compiled: compileBlueprintToConnectFlow(ir), compileError: null };
  } catch (err) {
    if (err instanceof FlowCompileError) {
      return { compiled: null, compileError: err.message };
    }
    throw err;
  }
}

export const chatRouter = Router();

chatRouter.post('/message', requireVerifiedUser, async (req: Request, res: Response) => {
  const body = parseBody(messageSchema, req, res);
  if (!body) return;

  const userId = req.user!.id;
  const mode = body.mode ?? 'ARCHITECT';
  const now = new Date().toISOString();

  let session: ChatSessionRow | null = null;
  if (body.sessionId) {
    session = await loadOwnedSession(body.sessionId, userId);
    if (!session) {
      res.status(404).json({ code: 'SESSION_NOT_FOUND' });
      return;
    }
  } else {
    try {
      session = (await prisma.chatSession.create({
        data: { userId, messages: [] },
      })) as unknown as ChatSessionRow;
    } catch (err) {
      throw new Error(`Failed to create chat session: ${errorMessage(err)}`);
    }
  }

  const storedMessages = Array.isArray(session.messages) ? session.messages : [];
  const history: ChatTurn[] = [
    ...storedMessages.map(({ role, content }) => ({ role, content })),
    { role: 'user', content: body.message },
  ];

  let turn;
  try {
    turn = await generateArchitectTurn({ mode, history, latestIr: session.latestIr });
  } catch (err) {
    if (err instanceof AiRateLimitError) {
      res.status(429).json({ code: 'AI_RATE_LIMITED' });
      return;
    }
    if (err instanceof AiInvalidResponseError) {
      res.status(502).json({ code: 'AI_INVALID_RESPONSE', message: err.message });
      return;
    }
    throw err;
  }

  // POST_SETUP_GUIDE answers do not change the blueprint, so the stored design is kept as-is.
  let latestIr = session.latestIr;
  let compiledFlow = session.compiledFlowJson;
  let reactFlowGraph = session.reactFlowGraph;
  let isApproved = session.isApproved;
  let isReadyToCompile = session.isReadyToCompile;
  let compileError: string | null = null;

  if (turn.flowBlueprintIR) {
    latestIr = turn.flowBlueprintIR;
    const result = tryCompile(latestIr);
    compiledFlow = result.compiled?.connectFlowJson ?? null;
    reactFlowGraph = result.compiled?.reactFlowGraph ?? null;
    compileError = result.compileError;
    // Readiness is only granted when the model agrees and the blueprint passes the same checks as approval.
    isReadyToCompile =
      turn.isReadyToCompile && compileError === null && CompilableBlueprintSchema.safeParse(latestIr).success;
    // Any design change invalidates a previous approval.
    isApproved = false;
  }

  const updatedMessages: StoredChatMessage[] = [
    ...storedMessages,
    { role: 'user', content: body.message, createdAt: now },
    { role: 'assistant', content: turn.assistantMessage, createdAt: new Date().toISOString() },
  ];

  try {
    // updateMany keeps the original behaviour: a missing row is not an error.
    await prisma.chatSession.updateMany({
      where: { id: session.id },
      data: {
        messages: updatedMessages as unknown as Prisma.InputJsonValue,
        latestIr: toNullableJson(latestIr as Prisma.InputJsonValue | null),
        compiledFlowJson: toNullableJson(compiledFlow as Prisma.InputJsonValue | null),
        reactFlowGraph: toNullableJson(reactFlowGraph as Prisma.InputJsonValue | null),
        isApproved,
        isReadyToCompile,
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    throw new Error(`Failed to update chat session: ${errorMessage(err)}`);
  }

  res.status(200).json({
    sessionId: session.id,
    assistantMessage: turn.assistantMessage,
    isReadyToCompile,
    missingInfoChecklist: turn.missingInfoChecklist,
    flowBlueprintIR: latestIr,
    reactFlowGraph,
    isApproved,
    compileError,
  });
});

chatRouter.post('/approve', requireVerifiedUser, async (req: Request, res: Response) => {
  const body = parseBody(approveSchema, req, res);
  if (!body) return;

  const session = await loadOwnedSession(body.sessionId, req.user!.id);
  if (!session) {
    res.status(404).json({ code: 'SESSION_NOT_FOUND' });
    return;
  }
  if (!session.latestIr) {
    res.status(409).json({ code: 'NO_BLUEPRINT' });
    return;
  }
  if (!session.isReadyToCompile) {
    res.status(409).json({ code: 'NOT_READY_TO_COMPILE' });
    return;
  }

  const validation = CompilableBlueprintSchema.safeParse(session.latestIr);
  if (!validation.success) {
    res.status(422).json({
      code: 'INVALID_BLUEPRINT',
      issues: validation.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  let compiled;
  try {
    compiled = compileBlueprintToConnectFlow(validation.data);
  } catch (err) {
    if (err instanceof FlowCompileError) {
      res.status(422).json({ code: 'INVALID_BLUEPRINT', message: err.message });
      return;
    }
    throw err;
  }

  try {
    // updateMany keeps the original behaviour: a missing row is not an error.
    await prisma.chatSession.updateMany({
      where: { id: session.id },
      data: {
        compiledFlowJson: compiled.connectFlowJson as unknown as Prisma.InputJsonValue,
        reactFlowGraph: compiled.reactFlowGraph as unknown as Prisma.InputJsonValue,
        isApproved: true,
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    throw new Error(`Failed to approve chat session: ${errorMessage(err)}`);
  }

  res.status(200).json({
    sessionId: session.id,
    isApproved: true,
    flowBlueprintIR: validation.data,
    reactFlowGraph: compiled.reactFlowGraph,
  });
});
