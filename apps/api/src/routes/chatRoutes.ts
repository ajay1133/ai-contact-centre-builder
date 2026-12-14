import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  FlowBlueprintIRSchema,
  type FlowBlueprintIR,
  type ReactFlowGraph,
} from '@connect-ai/shared';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { supabase } from '../lib/supabase.js';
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
  user_id: string;
  messages: StoredChatMessage[];
  latest_ir: FlowBlueprintIR | null;
  compiled_flow_json: ConnectFlowJson | null;
  react_flow_graph: ReactFlowGraph | null;
  is_approved: boolean;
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
  const { data, error } = await supabase
    .from('chat_sessions')
    .select('*')
    .eq('id', sessionId)
    .eq('user_id', userId)
    .maybeSingle<ChatSessionRow>();

  if (error) {
    throw new Error(`Failed to load chat session: ${error.message}`);
  }
  return data;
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
    const { data, error } = await supabase
      .from('chat_sessions')
      .insert({ user_id: userId, messages: [] })
      .select('*')
      .single<ChatSessionRow>();
    if (error) {
      throw new Error(`Failed to create chat session: ${error.message}`);
    }
    session = data;
  }

  const storedMessages = Array.isArray(session.messages) ? session.messages : [];
  const history: ChatTurn[] = [
    ...storedMessages.map(({ role, content }) => ({ role, content })),
    { role: 'user', content: body.message },
  ];

  let turn;
  try {
    turn = await generateArchitectTurn({ mode, history, latestIr: session.latest_ir });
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
  let latestIr = session.latest_ir;
  let compiledFlow = session.compiled_flow_json;
  let reactFlowGraph = session.react_flow_graph;
  let isApproved = session.is_approved;
  let compileError: string | null = null;

  if (turn.flowBlueprintIR) {
    latestIr = turn.flowBlueprintIR;
    const result = tryCompile(latestIr);
    compiledFlow = result.compiled?.connectFlowJson ?? null;
    reactFlowGraph = result.compiled?.reactFlowGraph ?? null;
    compileError = result.compileError;
    // Any design change invalidates a previous approval.
    isApproved = false;
  }

  const updatedMessages: StoredChatMessage[] = [
    ...storedMessages,
    { role: 'user', content: body.message, createdAt: now },
    { role: 'assistant', content: turn.assistantMessage, createdAt: new Date().toISOString() },
  ];

  const { error: updateError } = await supabase
    .from('chat_sessions')
    .update({
      messages: updatedMessages,
      latest_ir: latestIr,
      compiled_flow_json: compiledFlow,
      react_flow_graph: reactFlowGraph,
      is_approved: isApproved,
      updated_at: new Date().toISOString(),
    })
    .eq('id', session.id);

  if (updateError) {
    throw new Error(`Failed to update chat session: ${updateError.message}`);
  }

  res.status(200).json({
    sessionId: session.id,
    assistantMessage: turn.assistantMessage,
    isReadyToCompile: turn.isReadyToCompile,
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
  if (!session.latest_ir) {
    res.status(409).json({ code: 'NO_BLUEPRINT' });
    return;
  }

  const validation = FlowBlueprintIRSchema.safeParse(session.latest_ir);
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

  const { error } = await supabase
    .from('chat_sessions')
    .update({
      compiled_flow_json: compiled.connectFlowJson,
      react_flow_graph: compiled.reactFlowGraph,
      is_approved: true,
      updated_at: new Date().toISOString(),
    })
    .eq('id', session.id);

  if (error) {
    throw new Error(`Failed to approve chat session: ${error.message}`);
  }

  res.status(200).json({
    sessionId: session.id,
    isApproved: true,
    flowBlueprintIR: validation.data,
    reactFlowGraph: compiled.reactFlowGraph,
  });
});
