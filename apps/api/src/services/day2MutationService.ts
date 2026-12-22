import { randomInt, randomUUID } from 'node:crypto';
import {
  DescribeContactFlowCommand,
  UpdateContactFlowContentCommand,
  UpdateContactFlowNameCommand,
  UpdateHoursOfOperationCommand,
  AssociateRoutingProfileQueuesCommand,
  CreateQueueCommand,
  CreateUserCommand,
  AssociatePhoneNumberContactFlowCommand,
  type HoursOfOperationConfig,
} from '@aws-sdk/client-connect';
import type { ApplyChangePlanResponse, ChangePlan, ChangePlanAction, ContactCenterSnapshot } from '@connect-ai/shared';
import { prisma } from '../lib/prisma.js';
import { decryptSecret, encryptSecret } from '../lib/secretBox.js';
import {
  createConnectClientForConnection,
  fetchContactCenterSnapshot,
  saveSnapshot,
  type VerifiedConnection,
} from './awsConnectInspectorService.js';
import { compileBlueprintToConnectFlow, parseQueuePlaceholder } from './flowCompiler.js';
import { ROLE_SECURITY_PROFILE_NAME, validateChangePlan, InvalidChangePlanError } from './day2ArchitectService.js';

export type ActionStatus = 'COMPLETED' | 'FAILED' | 'SKIPPED';

export interface ActionResult {
  index: number;
  type: ChangePlanAction['type'];
  status: ActionStatus;
  detail: string;
  error?: string;
}

export interface CreatedUserCredential {
  username: string;
  temporaryPassword: string;
}

export type ApplyChangePlanResult = ApplyChangePlanResponse;

const PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PASSWORD_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const PASSWORD_DIGITS = '23456789';
const PASSWORD_SYMBOLS = '!@#$%^*_-+=';
const PASSWORD_ALL = PASSWORD_UPPER + PASSWORD_LOWER + PASSWORD_DIGITS + PASSWORD_SYMBOLS;
const PASSWORD_LENGTH = 16;

const pickFrom = (alphabet: string): string => alphabet[randomInt(alphabet.length)]!;

/** Builds a password that always contains each character class, then shuffles it. */
export function generateTemporaryPassword(): string {
  const chars = [pickFrom(PASSWORD_UPPER), pickFrom(PASSWORD_LOWER), pickFrom(PASSWORD_DIGITS), pickFrom(PASSWORD_SYMBOLS)];
  while (chars.length < PASSWORD_LENGTH) {
    chars.push(pickFrom(PASSWORD_ALL));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function queueArn(instanceArn: string, queueId: string): string {
  return `${instanceArn}/queue/${queueId}`;
}

/** Replaces {{QUEUE_ARN:name}} placeholders in a compiled flow with real queue ARNs. */
function resolveQueuePlaceholders(flowJson: unknown, arnByName: Map<string, string>): string {
  return JSON.stringify(flowJson, (key, value: unknown) => {
    if (key !== 'QueueId' || typeof value !== 'string') {
      return value;
    }
    const name = parseQueuePlaceholder(value);
    if (!name) {
      return value;
    }
    const arn = arnByName.get(name);
    if (!arn) {
      throw new Error(`Queue "${name}" is referenced by the flow but does not exist in the instance`);
    }
    return arn;
  });
}

function toHoursConfig(schedule: Extract<ChangePlanAction, { type: 'UPDATE_HOURS' }>['schedule']): HoursOfOperationConfig[] {
  return schedule.map((entry) => ({
    Day: entry.day as HoursOfOperationConfig['Day'],
    StartTime: { Hours: entry.startHour, Minutes: entry.startMinute },
    EndTime: { Hours: entry.endHour, Minutes: entry.endMinute },
  }));
}

export interface ApplyChangePlanInput {
  userId: string;
  connection: VerifiedConnection;
  snapshot: ContactCenterSnapshot;
  plan: ChangePlan;
}

/**
 * Executes a validated change plan. Actions run in order and stop at the first failure.
 * Always resolves (never throws for AWS errors) so that any credentials already created are returned.
 */
export async function applyChangePlan({
  userId,
  connection,
  snapshot,
  plan,
}: ApplyChangePlanInput): Promise<ApplyChangePlanResult> {
  const issues = validateChangePlan(plan, snapshot);
  if (issues.length > 0) {
    throw new InvalidChangePlanError(issues);
  }

  const applyId = randomUUID();
  const client = createConnectClientForConnection(connection);
  const instanceArn = snapshot.instanceArn;
  const arnByName = new Map(snapshot.queues.map((queue) => [queue.name, queueArn(instanceArn, queue.id)]));
  const securityProfileIdByName = new Map(snapshot.securityProfiles.map((profile) => [profile.name, profile.id]));
  const warnings: string[] = [];
  const results: ActionResult[] = [];
  const createdUsers: CreatedUserCredential[] = [];
  let failed = false;

  const runAction = async (action: ChangePlanAction): Promise<{ detail: string }> => {
    switch (action.type) {
      case 'CREATE_QUEUE': {
        const created = await client.send(
          new CreateQueueCommand({
            InstanceId: snapshot.instanceId,
            Name: action.name,
            Description: action.description ?? action.name,
            HoursOfOperationId: action.hoursOfOperationId,
          }),
        );
        if (created.QueueArn) {
          arnByName.set(action.name, created.QueueArn);
        }
        if (!created.QueueId) {
          throw new Error(`Queue "${action.name}" was created but AWS did not return its id, so it could not be attached to a routing profile`);
        }
        const profileIds = action.routingProfileIds ?? (snapshot.routingProfiles[0] ? [snapshot.routingProfiles[0].id] : []);
        for (const routingProfileId of profileIds) {
          try {
            await client.send(
              new AssociateRoutingProfileQueuesCommand({
                InstanceId: snapshot.instanceId,
                RoutingProfileId: routingProfileId,
                QueueConfigs: [
                  {
                    QueueReference: { QueueId: created.QueueId, Channel: 'VOICE' },
                    Priority: 1,
                    Delay: 0,
                  },
                ],
              }),
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Unknown error';
            throw new Error(`Queue "${action.name}" was created but could not be attached to routing profile ${routingProfileId}: ${message}`);
          }
        }
        return { detail: `Created queue "${action.name}"` };
      }

      case 'UPDATE_HOURS': {
        await client.send(
          new UpdateHoursOfOperationCommand({
            InstanceId: snapshot.instanceId,
            HoursOfOperationId: action.hoursOfOperationId,
            Name: action.name,
            TimeZone: action.timeZone,
            Config: toHoursConfig(action.schedule),
          }),
        );
        return { detail: `Updated hours "${action.name}"` };
      }

      case 'CREATE_USERS': {
        const routingProfileId = snapshot.routingProfiles[0]?.id;
        if (!routingProfileId) {
          throw new Error('The instance has no routing profile to assign');
        }
        const details: string[] = [];
        for (const user of action.users) {
          const securityProfileId = securityProfileIdByName.get(ROLE_SECURITY_PROFILE_NAME[user.roleType]);
          if (!securityProfileId) {
            throw new Error(`Security profile "${ROLE_SECURITY_PROFILE_NAME[user.roleType]}" is missing`);
          }
          const password = generateTemporaryPassword();
          try {
            await prisma.day2UserSecret.create({
              data: {
                userId,
                applyId,
                username: user.username,
                encryptedPassword: encryptSecret(password),
              },
            });
          } catch (storeError) {
            const storeMessage = storeError instanceof Error ? storeError.message : 'Unknown error';
            throw new Error(`Could not store the temporary password for ${user.username}: ${storeMessage}`);
          }
          try {
            await client.send(
              new CreateUserCommand({
                InstanceId: snapshot.instanceId,
                Username: user.username,
                Password: password,
                IdentityInfo: { FirstName: user.firstName, LastName: user.lastName },
                PhoneConfig: { PhoneType: 'SOFT_PHONE', AutoAccept: false, AfterContactWorkTimeLimit: 0 },
                SecurityProfileIds: [securityProfileId],
                RoutingProfileId: routingProfileId,
              }),
            );
          } catch (err) {
            await prisma.day2UserSecret
              .deleteMany({ where: { applyId, username: user.username } })
              .catch(() => undefined);
            throw err;
          }
          createdUsers.push({ username: user.username, temporaryPassword: password });
          details.push(user.username);
        }
        return { detail: `Created ${details.length} user(s): ${details.join(', ')}` };
      }

      case 'UPDATE_CONTACT_FLOW': {
        const current = await client.send(
          new DescribeContactFlowCommand({ InstanceId: snapshot.instanceId, ContactFlowId: action.contactFlowId }),
        );
        const currentContent = current.ContactFlow?.Content;
        if (!currentContent) {
          throw new Error('Could not read the current flow content');
        }
        // The revision must be stored before the flow changes, so a failed insert never leaves an unrecoverable edit.
        try {
          await prisma.flowRevision.create({
            data: {
              userId,
              instanceId: snapshot.instanceId,
              contactFlowId: action.contactFlowId,
              previousContentJson: currentContent,
              changeSummary: `Updated flow "${action.flowName}"`,
            },
          });
        } catch (revisionError) {
          const revisionMessage = revisionError instanceof Error ? revisionError.message : 'Unknown error';
          throw new Error(`Could not store the flow revision: ${revisionMessage}`);
        }

        const compiled = compileBlueprintToConnectFlow(action.updatedBlueprint);
        const content = resolveQueuePlaceholders(compiled.connectFlowJson, arnByName);
        await client.send(
          new UpdateContactFlowContentCommand({
            InstanceId: snapshot.instanceId,
            ContactFlowId: action.contactFlowId,
            Content: content,
          }),
        );
        const currentName = current.ContactFlow?.Name;
        if (currentName !== action.flowName) {
          await client.send(
            new UpdateContactFlowNameCommand({
              InstanceId: snapshot.instanceId,
              ContactFlowId: action.contactFlowId,
              Name: action.flowName,
            }),
          );
        }
        return { detail: `Updated flow "${action.flowName}"` };
      }

      case 'ASSOCIATE_PHONE_FLOW': {
        await client.send(
          new AssociatePhoneNumberContactFlowCommand({
            InstanceId: snapshot.instanceId,
            PhoneNumberId: action.phoneNumberId,
            ContactFlowId: action.contactFlowId,
          }),
        );
        return { detail: 'Associated phone number with contact flow' };
      }
    }
  };

  for (const [index, action] of plan.actions.entries()) {
    if (failed) {
      results.push({ index, type: action.type, status: 'SKIPPED', detail: 'Skipped after an earlier failure' });
      continue;
    }
    try {
      const { detail } = await runAction(action);
      results.push({ index, type: action.type, status: 'COMPLETED', detail });
    } catch (err) {
      failed = true;
      const message = err instanceof Error ? err.message : 'Unknown error';
      results.push({ index, type: action.type, status: 'FAILED', detail: 'Action failed', error: message });
    }
  }

  try {
    const rows = await prisma.day2UserSecret.findMany({
      where: { applyId },
      select: { username: true, encryptedPassword: true },
    });
    const decrypted = new Map(rows.map((row) => [row.username, decryptSecret(row.encryptedPassword)]));
    for (const credential of createdUsers) {
      credential.temporaryPassword = decrypted.get(credential.username) ?? credential.temporaryPassword;
    }
  } catch {
    warnings.push('Temporary passwords could not be read back; reset them in the Connect console.');
  } finally {
    await prisma.day2UserSecret.deleteMany({ where: { applyId } }).catch(() => undefined);
  }

  try {
    const { snapshot: refreshed } = await fetchContactCenterSnapshot(connection, {
      instanceId: snapshot.instanceId,
      instanceAlias: snapshot.instanceAlias,
      instanceArn: snapshot.instanceArn,
    });
    await saveSnapshot(userId, connection.id, refreshed);
  } catch {
    warnings.push('The contact centre snapshot could not be refreshed after the change. Run a new import to see current state.');
  }

  const succeeded = results.filter((result) => result.status === 'COMPLETED').length;
  const failedCount = results.length - succeeded;
  const status: ApplyChangePlanResponse['status'] =
    failedCount === 0 ? 'COMPLETED' : succeeded === 0 ? 'FAILED' : 'PARTIAL_FAILURE';

  return {
    applyId,
    status,
    actionResults: results.map((result) => ({
      type: result.type,
      status: result.status === 'COMPLETED' ? 'SUCCESS' : 'FAILED',
      ...(result.error ? { error: result.error } : result.status === 'SKIPPED' ? { error: result.detail } : {}),
    })),
    createdUsers,
    warnings,
  };
}

export interface RevisionSummary {
  id: string;
  contact_flow_id: string;
  change_summary: string | null;
  created_at: string;
}

export async function listRevisions(userId: string, instanceId: string): Promise<RevisionSummary[]> {
  let rows;
  try {
    rows = await prisma.flowRevision.findMany({
      where: { userId, instanceId },
      select: { id: true, contactFlowId: true, changeSummary: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    throw new Error(`Failed to list flow revisions: ${message}`);
  }
  // The web client reads snake_case keys, so the response shape is kept as-is.
  return rows.map((row) => ({
    id: row.id,
    contact_flow_id: row.contactFlowId,
    change_summary: row.changeSummary,
    created_at: row.createdAt.toISOString(),
  }));
}

export interface RollbackResult {
  contactFlowId: string;
  restoredRevisionId: string;
}

/**
 * Restores a flow to the content stored in a revision. The current content is saved as a new revision first,
 * so the rollback itself can be undone. Returns null when the revision is not found for this user and instance.
 */
export async function rollbackFlowRevision(
  userId: string,
  connection: VerifiedConnection,
  instanceId: string,
  revisionId: string,
): Promise<RollbackResult | null> {
  let revision;
  try {
    revision = await prisma.flowRevision.findFirst({
      where: { id: revisionId, userId, instanceId },
      select: { id: true, contactFlowId: true, previousContentJson: true },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    throw new Error(`Failed to load flow revision: ${message}`);
  }
  if (!revision) {
    return null;
  }

  const client = createConnectClientForConnection(connection);
  const current = await client.send(
    new DescribeContactFlowCommand({ InstanceId: instanceId, ContactFlowId: revision.contactFlowId }),
  );
  const currentContent = current.ContactFlow?.Content;
  if (!currentContent) {
    throw new Error('Could not read the current flow content');
  }

  try {
    await prisma.flowRevision.create({
      data: {
        userId,
        instanceId,
        contactFlowId: revision.contactFlowId,
        previousContentJson: currentContent,
        changeSummary: `Rollback of revision ${revision.id}`,
      },
    });
  } catch (insertError) {
    const insertMessage = insertError instanceof Error ? insertError.message : 'Unknown error';
    throw new Error(`Could not store the flow revision: ${insertMessage}`);
  }

  await client.send(
    new UpdateContactFlowContentCommand({
      InstanceId: instanceId,
      ContactFlowId: revision.contactFlowId,
      Content: revision.previousContentJson,
    }),
  );

  return { contactFlowId: revision.contactFlowId, restoredRevisionId: revision.id };
}
