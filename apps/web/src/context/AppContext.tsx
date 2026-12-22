import { createContext, use, useEffect, useState, type ReactNode } from 'react';
import { onAuthStateChanged, reload, signOut, type User } from 'firebase/auth';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AwsConnection } from '@connect-ai/shared';
import { auth } from '../lib/firebase';
import { apiClient } from '../lib/apiClient';

export interface ContactCenterSummary {
  id: string;
  status: string;
  instanceAlias: string;
  connectInstanceId: string | null;
  accessUrl: string | null;
  claimedPhoneNumber: string | null;
  updatedAt: string;
}

interface AwsStatusResponse {
  connection: AwsConnection | null;
  contactCenter: ContactCenterSummary | null;
}

export interface AppContextValue {
  firebaseUser: User | null;
  authLoading: boolean;
  emailVerified: boolean;
  phoneVerified: boolean;
  isFullyVerified: boolean;
  refreshUser: () => Promise<void>;
  signOutUser: () => Promise<void>;
  activeChatSessionId: string | null;
  setActiveChatSessionId: (id: string | null) => void;
  activeJobId: string | null;
  setActiveJobId: (id: string | null) => void;
  pendingChatPrompt: string | null;
  setPendingChatPrompt: (prompt: string | null) => void;
  awsConnection: AwsConnection | null;
  contactCenter: ContactCenterSummary | null;
  awsStatusLoading: boolean;
  awsStatusError: Error | null;
  refetchAwsStatus: () => Promise<unknown>;
}

const AppContext = createContext<AppContextValue | null>(null);

const AWS_STATUS_POLL_MS = 3000;

function hasPhoneNumber(user: User | null): boolean {
  return Boolean(user?.phoneNumber);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [, setUserRevision] = useState(0);
  const [authLoading, setAuthLoading] = useState(true);
  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthLoading(false);
      if (!user) {
        setActiveChatSessionId(null);
        setActiveJobId(null);
        setPendingChatPrompt(null);
      }
    });
    return unsubscribe;
  }, []);

  const emailVerified = Boolean(firebaseUser?.emailVerified);
  const phoneVerified = hasPhoneNumber(firebaseUser);
  const isFullyVerified = emailVerified && phoneVerified;
  const uid = firebaseUser?.uid ?? null;

  // reload() mutates the same User object, so the reference alone does not
  // trigger a re-render; bumping the revision does. Forcing a token refresh
  // makes the new phone_number and email_verified claims reach the API's
  // requireVerifiedUser middleware.
  async function refreshUser() {
    const user = auth.currentUser;
    if (!user) return;
    await reload(user);
    await user.getIdToken(true);
    setFirebaseUser(auth.currentUser);
    setUserRevision((revision) => revision + 1);
  }

  async function signOutUser() {
    await signOut(auth);
    queryClient.removeQueries({ queryKey: ['aws-status'] });
  }

  const awsStatusQuery = useQuery({
    queryKey: ['aws-status', uid],
    enabled: Boolean(uid) && isFullyVerified,
    queryFn: async (): Promise<AwsStatusResponse> => {
      const { data } = await apiClient.get<AwsStatusResponse>('/api/aws/status');
      return data;
    },
    // Poll only while the CloudFormation callback is pending; stops once VERIFIED.
    refetchInterval: (query) =>
      query.state.data?.connection?.status === 'PENDING_SYNC' ? AWS_STATUS_POLL_MS : false,
  });

  return (
    <AppContext
      value={{
        firebaseUser,
        authLoading,
        emailVerified,
        phoneVerified,
        isFullyVerified,
        refreshUser,
        signOutUser,
        activeChatSessionId,
        setActiveChatSessionId,
        activeJobId,
        setActiveJobId,
        pendingChatPrompt,
        setPendingChatPrompt,
        awsConnection: awsStatusQuery.data?.connection ?? null,
        contactCenter: awsStatusQuery.data?.contactCenter ?? null,
        awsStatusLoading: awsStatusQuery.isLoading,
        awsStatusError: awsStatusQuery.error,
        refetchAwsStatus: awsStatusQuery.refetch,
      }}
    >
      {children}
    </AppContext>
  );
}

export function useApp(): AppContextValue {
  const context = use(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
}
