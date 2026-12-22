import { useState } from 'react';
import { useApp } from './context/AppContext';
import { AwsOnboardingCard } from './components/AwsOnboardingCard';
import { Day2ManagementStudio } from './components/Day2ManagementStudio';
import { ExistingCenterBanner } from './components/ExistingCenterBanner';
import { FlowStudio } from './components/FlowStudio';
import { ProvisioningPage } from './pages/ProvisioningPage';

function Badge({ tone, children }: { tone: 'green' | 'amber' | 'slate'; children: string }) {
  const toneClass = {
    green: 'bg-green-100 text-green-800',
    amber: 'bg-amber-100 text-amber-800',
    slate: 'bg-slate-100 text-slate-700',
  }[tone];
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${toneClass}`}>{children}</span>;
}

function NavBar() {
  const { firebaseUser, emailVerified, phoneVerified, awsConnection, signOutUser } = useApp();
  const awsAccountId = awsConnection?.awsAccountId;

  return (
    <nav className="mx-auto mb-4 flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl bg-white px-6 py-4 shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-col">
        <span className="text-base font-semibold text-slate-900">Contact centre builder</span>
        <span className="text-xs text-slate-500">{firebaseUser?.email}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={emailVerified ? 'green' : 'amber'}>{emailVerified ? 'Email verified' : 'Email unverified'}</Badge>
        <Badge tone={phoneVerified ? 'green' : 'amber'}>{phoneVerified ? 'Phone verified' : 'Phone unverified'}</Badge>
        <Badge tone={awsAccountId ? 'slate' : 'amber'}>
          {awsAccountId ? `AWS ${awsAccountId}` : 'AWS not connected'}
        </Badge>
        <button
          className="rounded-md border border-slate-300 px-3 py-1 text-sm text-slate-700 hover:bg-slate-100"
          type="button"
          onClick={signOutUser}
        >
          Logout
        </button>
      </div>
    </nav>
  );
}

export function App() {
  const [view, setView] = useState<'home' | 'day2'>('home');

  if (view === 'day2') {
    return (
      <div className="min-h-screen bg-slate-50 p-6">
        <NavBar />
        <Day2ManagementStudio onBack={() => setView('home')} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 p-6">
      <NavBar />
      <div className="mx-auto max-w-2xl">
        <AwsOnboardingCard />
        <ExistingCenterBanner onManage={() => setView('day2')} />
        <FlowStudio />
        <ProvisioningPage />
      </div>
    </div>
  );
}

