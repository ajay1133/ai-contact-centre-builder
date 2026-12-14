import { useApp } from './context/AppContext';

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between border-b border-slate-100 py-2 text-sm">
      <span className="text-slate-500">{label}</span>
      <span className="font-medium text-slate-900">{value}</span>
    </div>
  );
}

export function App() {
  const {
    firebaseUser,
    awsConnection,
    contactCenter,
    awsStatusLoading,
    awsStatusError,
    refetchAwsStatus,
    signOutUser,
  } = useApp();

  let contactCenterValue = 'Not created';
  if (awsStatusLoading) contactCenterValue = 'Loading...';
  else if (awsStatusError) contactCenterValue = 'Unavailable';
  else if (contactCenter) contactCenterValue = contactCenter.status;

  return (
    <div className="min-h-screen bg-slate-50 p-6">
      <div className="mx-auto max-w-2xl rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-xl font-semibold text-slate-900">Contact centre builder</h1>
          <button className="text-sm text-slate-600 underline" type="button" onClick={signOutUser}>
            Sign out
          </button>
        </div>
        <p className="mb-4 text-sm text-slate-600">Signed in as {firebaseUser?.email}</p>
        <StatusRow label="AWS connection" value={awsConnection?.status ?? 'Not connected'} />
        <StatusRow label="Contact centre" value={contactCenterValue} />
        {awsStatusError && (
          <button
            className="mt-4 rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-100"
            type="button"
            onClick={() => refetchAwsStatus()}
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
}
