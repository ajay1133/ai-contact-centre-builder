import { prisma } from './prisma.js';

export interface ConsumedProvisioningSecret {
  username: string;
  encryptedPassword: string;
}

// Returns each unconsumed secret for a job exactly once and overwrites the stored ciphertext.
// FOR UPDATE makes concurrent callers wait; they then find consumed_at set and receive nothing.
export async function consumeProvisioningSecrets(jobId: string): Promise<ConsumedProvisioningSecret[]> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string; username: string; encryptedPassword: string }>>`
      SELECT id, username, encrypted_password AS "encryptedPassword"
      FROM provisioning_secrets
      WHERE job_id = ${jobId}::uuid AND consumed_at IS NULL
      FOR UPDATE`;

    if (rows.length > 0) {
      await tx.provisioningSecret.updateMany({
        where: { id: { in: rows.map((row) => row.id) } },
        data: { consumedAt: new Date(), encryptedPassword: 'REDACTED' },
      });
    }

    return rows.map(({ username, encryptedPassword }) => ({ username, encryptedPassword }));
  });
}
