import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { ChangePlanSchema, type ReactFlowGraph } from '@connect-ai/shared';
import { compileBlueprintToConnectFlow } from '../services/flowCompiler.js';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { AiInvalidResponseError, AiRateLimitError } from '../services/geminiArchitectService.js';
import {
  createChangePlan,
  InvalidChangePlanError,
} from '../services/day2ArchitectService.js';
import {
  applyChangePlan,
  listRevisions,
  rollbackFlowRevision,
} from '../services/day2MutationService.js';
import {
  createConnectClientForConnection,
  discoverActiveInstance,
  fetchContactCenterSnapshot,
  loadSnapshot,
  loadVerifiedConnection,
  saveSnapshot,
} from '../services/awsConnectInspectorService.js';

const instanceIdSchema = z.string().trim().min(1).max(100);

const planSchema = z.object({
  instanceId: instanceIdSchema,
  request: z.string().trim().min(1).max(2000),
  includeRecentLogs: z.boolean().optional(),
});

const applySchema = z.object({
  instanceId: instanceIdSchema,
  plan: ChangePlanSchema,
});

const rollbackSchema = z.object({
  instanceId: instanceIdSchema,
});

const revisionIdSchema = z.uuid();

function parseBody<T extends z.ZodType>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | null {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ code: 'INVALID_REQUEST' });
    return null;
  }
  return parsed.data;
}

/** Maps AI and plan-validation errors shared by the planning and apply endpoints. Returns true when handled. */
function handleAiOrPlanError(err: unknown, res: Response): boolean {
  if (err instanceof AiRateLimitError) {
    res.status(429).json({ code: 'AI_RATE_LIMITED' });
    return true;
  }
  if (err instanceof AiInvalidResponseError) {
    res.status(502).json({ code: 'AI_INVALID_RESPONSE', message: err.message });
    return true;
  }
  if (err instanceof InvalidChangePlanError) {
    res.status(422).json({ code: 'INVALID_CHANGE_PLAN', issues: err.issues });
    return true;
  }
  return false;
}

export const manageRouter = Router();

manageRouter.post('/import', requireVerifiedUser, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  const client = createConnectClientForConnection(connection);
  const instance = await discoverActiveInstance(client);
  if (!instance) {
    res.status(404).json({ code: 'CONTACT_CENTER_NOT_FOUND' });
    return;
  }

  const { snapshot, fallbackGraphs } = await fetchContactCenterSnapshot(connection, instance);
  await saveSnapshot(userId, connection.id, snapshot);

  const graphs: Record<string, ReactFlowGraph> = { ...fallbackGraphs };
  for (const flow of snapshot.contactFlows) {
    if (flow.parsedBlueprint) {
      graphs[flow.id] = compileBlueprintToConnectFlow(flow.parsedBlueprint).reactFlowGraph;
    }
  }
  // `graphs` covers every flow for the canvas; `fallbackGraphs` is kept for existing clients.

  res.json({
    instanceId: instance.instanceId,
    instanceAlias: instance.instanceAlias,
    snapshot,
    fallbackGraphs,
    graphs,
  });
});

manageRouter.post('/plan', requireVerifiedUser, async (req: Request, res: Response) => {
  const body = parseBody(planSchema, req, res);
  if (!body) return;

  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  const snapshot = await loadSnapshot(userId, body.instanceId);
  if (!snapshot) {
    res.status(404).json({ code: 'SNAPSHOT_NOT_FOUND' });
    return;
  }

  try {
    const plan = await createChangePlan({
      connection,
      snapshot,
      request: body.request,
      includeRecentLogs: body.includeRecentLogs ?? false,
    });
    const previewGraphs: Record<string, ReactFlowGraph> = {};
    for (const action of plan.actions) {
      if (action.type === 'UPDATE_CONTACT_FLOW') {
        previewGraphs[action.contactFlowId] = compileBlueprintToConnectFlow(action.updatedBlueprint).reactFlowGraph;
      }
    }
    res.json({ plan, previewGraphs });
  } catch (err) {
    if (handleAiOrPlanError(err, res)) return;
    throw err;
  }
});

manageRouter.post('/apply', requireVerifiedUser, async (req: Request, res: Response) => {
  const body = parseBody(applySchema, req, res);
  if (!body) return;

  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  const snapshot = await loadSnapshot(userId, body.instanceId);
  if (!snapshot) {
    res.status(404).json({ code: 'SNAPSHOT_NOT_FOUND' });
    return;
  }

  try {
    // Failed actions are reported inside the 200 body so credentials already created still reach the user.
    const result = await applyChangePlan({ userId, connection, snapshot, plan: body.plan });
    res.json(result);
  } catch (err) {
    if (handleAiOrPlanError(err, res)) return;
    throw err;
  }
});

manageRouter.get('/revisions/:instanceId', requireVerifiedUser, async (req: Request, res: Response) => {
  const instanceId = instanceIdSchema.safeParse(req.params.instanceId);
  if (!instanceId.success) {
    res.status(400).json({ code: 'INVALID_REQUEST' });
    return;
  }

  const revisions = await listRevisions(req.user!.id, instanceId.data);
  res.json({ revisions });
});

manageRouter.post('/rollback/:revisionId', requireVerifiedUser, async (req: Request, res: Response) => {
  const revisionId = revisionIdSchema.safeParse(req.params.revisionId);
  if (!revisionId.success) {
    res.status(400).json({ code: 'INVALID_REQUEST' });
    return;
  }
  const body = parseBody(rollbackSchema, req, res);
  if (!body) return;

  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  const result = await rollbackFlowRevision(userId, connection, body.instanceId, revisionId.data);
  if (!result) {
    res.status(404).json({ code: 'REVISION_NOT_FOUND' });
    return;
  }
  res.json(result);
});
