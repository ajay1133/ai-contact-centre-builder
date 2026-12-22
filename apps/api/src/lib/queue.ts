import { prisma } from './prisma.js';

const PROVISIONING_QUEUE = 'connect_provisioning';

export interface QueueMessageRow {
  msg_id: number;
  read_ct: number;
  enqueued_at: Date;
  vt: Date;
  message: unknown;
}

interface RawQueueMessageRow {
  msg_id: bigint;
  read_ct: number;
  enqueued_at: Date;
  vt: Date;
  message: unknown;
}

export async function sendProvisioningMessage(payload: unknown): Promise<number> {
  const rows = await prisma.$queryRaw<{ msg_id: bigint }[]>`
    SELECT pgmq.send(${PROVISIONING_QUEUE}::text, ${JSON.stringify(payload)}::jsonb) AS msg_id`;
  return Number(rows[0].msg_id);
}

export async function readProvisioningMessage(visibilitySeconds: number): Promise<QueueMessageRow | undefined> {
  const rows = await prisma.$queryRaw<RawQueueMessageRow[]>`
    SELECT msg_id, read_ct, enqueued_at, vt, message
    FROM pgmq.read(${PROVISIONING_QUEUE}::text, ${visibilitySeconds}::int, 1)`;
  const row = rows[0];
  return row === undefined ? undefined : { ...row, msg_id: Number(row.msg_id) };
}

export async function archiveProvisioningMessage(msgId: number): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ archived: boolean }[]>`
    SELECT pgmq.archive(${PROVISIONING_QUEUE}::text, ${msgId}::bigint) AS archived`;
  return rows[0].archived;
}
