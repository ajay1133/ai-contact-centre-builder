import { useState } from 'react';
import type { RevealCredentialsResponse } from '@connect-ai/shared';
import { describeApiError } from '../lib/awsApi';
import { downloadCsv } from '../lib/csv';
import { useRevealCredentials } from '../hooks/useProvisioningJob';

const buttonClass = 'rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;
const secondaryButtonClass = `${buttonClass} border border-slate-300 text-slate-700 hover:bg-slate-100`;


interface CredentialVaultProps {
  jobId: string;
}

export function CredentialVault({ jobId }: CredentialVaultProps) {
  const reveal = useRevealCredentials(jobId);
  const [credentials, setCredentials] = useState<RevealCredentialsResponse | null>(null);
  const [copiedUser, setCopiedUser] = useState<string | null>(null);

  function copyPassword(username: string, password: string) {
    void navigator.clipboard.writeText(password).then(() => setCopiedUser(username));
  }

  if (!credentials) {
    return (
      <section className="rounded-md border border-slate-200 p-4">
        <h3 className="text-sm font-semibold text-slate-900">Admin and agent credentials</h3>
        <p className="mt-1 text-sm text-slate-600">
          Temporary passwords are encrypted and can be revealed once. Save them somewhere safe as soon as they appear.
        </p>
        <button
          className={`${primaryButtonClass} mt-3`}
          type="button"
          onClick={() =>
            reveal.mutate(undefined, {
              onSuccess: (data) => setCredentials(data),
            })
          }
          disabled={reveal.isPending}
        >
          {reveal.isPending ? 'Revealing...' : 'Reveal & Download One-Time Admin Credentials'}
        </button>
        {reveal.isError && <p className="mt-2 text-sm text-red-600">{describeApiError(reveal.error)}</p>}
      </section>
    );
  }

  return (
    <section className="rounded-md border border-amber-300 bg-amber-50 p-4">
      <h3 className="text-sm font-semibold text-amber-950">One-time admin credentials</h3>
      <p className="mt-1 text-sm text-amber-900">
        Save these passwords now. The platform has permanently redacted them from its database, so they cannot be
        shown again. Each user must change their password at first sign-in.
      </p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-amber-200 text-amber-900">
            <tr>
              <th className="py-2 pr-4 font-medium">Username</th>
              <th className="py-2 pr-4 font-medium">Role</th>
              <th className="py-2 pr-4 font-medium">Temporary password</th>
            </tr>
          </thead>
          <tbody>
            {credentials.users.map((user) => (
              <tr key={user.username} className="border-b border-amber-100">
                <td className="py-2 pr-4 font-mono text-slate-900">{user.username}</td>
                <td className="py-2 pr-4 text-slate-700">{user.roleName}</td>
                <td className="py-2 pr-4">
                  {user.tempPassword ? (
                    <div className="flex items-center gap-2">
                      <code className="rounded bg-white px-2 py-1 text-slate-900">{user.tempPassword}</code>
                      <button
                        className={secondaryButtonClass}
                        type="button"
                        onClick={() => copyPassword(user.username, user.tempPassword!)}
                      >
                        {copiedUser === user.username ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  ) : (
                    <span className="text-slate-400">Not available</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        className={`${primaryButtonClass} mt-4`}
        type="button"
        onClick={() =>
          downloadCsv(`contact-centre-credentials-${jobId.slice(0, 8)}.csv`, [
            ['username', 'role', 'temporary_password'],
            ...credentials.users.map((user) => [user.username, user.roleName, user.tempPassword ?? '']),
          ])
        }
      >
        Download CSV
      </button>
    </section>
  );
}
