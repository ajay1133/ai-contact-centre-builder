import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApplyChangePlanResponse,
  AuditSeverity,
  ChangePlan,
  ChangePlanAction,
  ContactCenterSnapshot,
  ReactFlowGraph,
} from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';
import { downloadCsv } from '../lib/csv';
import { Day2FlowCanvas } from './Day2FlowCanvas';

interface ImportResponse {
  instanceId: string;
  instanceAlias: string;
  snapshot: ContactCenterSnapshot;
  graphs: Record<string, ReactFlowGraph>;
}

interface PlanResponse {
  plan: ChangePlan;
  previewGraphs: Record<string, ReactFlowGraph>;
}

interface RevisionRow {
  id: string;
  contact_flow_id: string;
  change_summary: string;
  created_at: string;
}

const buttonClass = 'rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;
const secondaryButtonClass = `${buttonClass} border border-slate-300 text-slate-700 hover:bg-slate-100`;
const chipClass =
  'rounded-full border border-slate-300 px-3 py-1 text-xs text-slate-700 hover:bg-slate-100 disabled:opacity-50';
const panelClass = 'rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200';

const QUICK_ACTIONS = [
  'Audit this contact centre and fix any critical or warning issues',
  'Add a new queue with 2 agents and attach it to the existing routing profile',
  'Update business hours to Monday to Friday, 9am to 6pm',
  'Add a VIP greeting to the main flow',
];

const SEVERITY_STYLES: Record<AuditSeverity, string> = {
  CRITICAL: 'bg-red-100 text-red-800',
  WARNING: 'bg-amber-100 text-amber-800',
  INFO: 'bg-slate-100 text-slate-700',
};

function describeAction(action: ChangePlanAction): string {
  switch (action.type) {
    case 'CREATE_QUEUE':
      return `Create queue "${action.name}"`;
    case 'UPDATE_HOURS':
      return `Update hours "${action.name}"`;
    case 'CREATE_USERS':
      return `Create ${action.users.length} user(s)`;
    case 'UPDATE_CONTACT_FLOW':
      return `Update flow "${action.flowName}"`;
    case 'ASSOCIATE_PHONE_FLOW':
      return 'Attach phone number to a flow';
  }
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex flex-col">
      <span className="text-xs text-slate-500">{label}</span>
      <span className="text-sm font-semibold text-slate-900">{value}</span>
    </div>
  );
}

export function Day2ManagementStudio({ onBack }: { onBack: () => void }) {
  const queryClient = useQueryClient();
  const [selectedFlowId, setSelectedFlowId] = useState<string | null>(null);
  const [request, setRequest] = useState('');
  const [includeLogs, setIncludeLogs] = useState(false);
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [previewOn, setPreviewOn] = useState(false);
  const [applyResult, setApplyResult] = useState<ApplyChangePlanResponse | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const importQuery = useQuery({
    queryKey: ['day2-import'],
    queryFn: async (): Promise<ImportResponse> => {
      const { data } = await apiClient.post<ImportResponse>('/api/manage/import');
      return data;
    },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const data = importQuery.data;
  const instanceId = data?.instanceId;
  const flows = data?.snapshot.contactFlows ?? [];
  const activeFlowId = selectedFlowId ?? flows[0]?.id ?? null;
  const activeGraph = activeFlowId ? (data?.graphs[activeFlowId] ?? null) : null;
  const previewGraph = plan && activeFlowId ? (plan.previewGraphs[activeFlowId] ?? null) : null;
  const showPreview = previewOn && previewGraph !== null;

  const planMutation = useMutation({
    mutationFn: async (text: string): Promise<PlanResponse> => {
      if (!instanceId) {
        throw new Error('Load the contact centre before planning changes');
      }
      const { data: body } = await apiClient.post<PlanResponse>('/api/manage/plan', {
        instanceId,
        request: text,
        includeRecentLogs: includeLogs,
      });
      return body;
    },
    onSuccess: (result) => {
      setPlan(result);
      setApplyResult(null);
      setPreviewOn(false);
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (changePlan: ChangePlan): Promise<ApplyChangePlanResponse> => {
      const { data: body } = await apiClient.post<ApplyChangePlanResponse>('/api/manage/apply', {
        instanceId,
        plan: changePlan,
      });
      return body;
    },
    onSuccess: (result) => {
      setApplyResult(result);
      setPlan(null);
      setPreviewOn(false);
      void importQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ['day2-revisions'] });
    },
  });

  const revisionsQuery = useQuery({
    queryKey: ['day2-revisions', instanceId],
    enabled: historyOpen && Boolean(instanceId),
    queryFn: async (): Promise<RevisionRow[]> => {
      const { data: body } = await apiClient.get<{ revisions: RevisionRow[] }>(
        `/api/manage/revisions/${instanceId}`,
      );
      return body.revisions;
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: async (revisionId: string) => {
      await apiClient.post(`/api/manage/rollback/${revisionId}`, { instanceId });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['day2-revisions'] });
      void importQuery.refetch();
    },
  });

  function submitRequest(text: string) {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    setRequest(trimmed);
    planMutation.mutate(trimmed);
  }

  function handlePlanSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitRequest(request);
  }

  function dismissCredentials() {
    setApplyResult((current) => (current ? { ...current, createdUsers: undefined } : current));
  }

  const createdUsers = applyResult?.createdUsers ?? [];
  const planFlowActions = plan
    ? plan.plan.actions.filter(
        (action): action is Extract<ChangePlanAction, { type: 'UPDATE_CONTACT_FLOW' }> =>
          action.type === 'UPDATE_CONTACT_FLOW',
      )
    : [];

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4">
      <header className={`${panelClass} flex flex-wrap items-center justify-between gap-3`}>
        <div className="flex flex-col">
          <span className="text-base font-semibold text-slate-900">Day-2 management studio</span>
          <span className="font-mono text-xs text-slate-500">{data?.instanceAlias ?? 'Loading...'}</span>
        </div>
        <button className={secondaryButtonClass} type="button" onClick={onBack}>
          Back to home
        </button>
      </header>

      {importQuery.isPending && <p className="text-sm text-slate-600">Importing your contact centre...</p>}
      {importQuery.isError && (
        <div className={`${panelClass} flex flex-col gap-3`}>
          <p className="text-sm text-red-600">{describeApiError(importQuery.error)}</p>
          <button className={`${primaryButtonClass} self-start`} type="button" onClick={() => importQuery.refetch()}>
            Try again
          </button>
        </div>
      )}

      {data && (
        <>
          <section className={`${panelClass} flex flex-wrap items-center gap-x-8 gap-y-3`}>
            <Stat label="Region" value={data.snapshot.region} />
            <Stat label="Queues" value={data.snapshot.queues.length} />
            <Stat label="Routing profiles" value={data.snapshot.routingProfiles.length} />
            <Stat label="Agents" value={data.snapshot.users.length} />
            <Stat label="Hours of operation" value={data.snapshot.hoursOfOperation.length} />
            <Stat
              label="Phone numbers"
              value={data.snapshot.phoneNumbers.map((phone) => phone.phoneNumber).join(', ') || 'None'}
            />
            <button
              className={`${secondaryButtonClass} ml-auto`}
              type="button"
              onClick={() => importQuery.refetch()}
              disabled={importQuery.isFetching}
            >
              {importQuery.isFetching ? 'Refreshing...' : 'Refresh Snapshot'}
            </button>
          </section>

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="flex flex-col gap-4 lg:col-span-2">
              <section className={`${panelClass} flex flex-col gap-3`}>
                <div className="flex flex-wrap gap-2">
                  {flows.length === 0 && <p className="text-sm text-slate-500">No contact flows found.</p>}
                  {flows.map((flow) => (
                    <button
                      key={flow.id}
                      type="button"
                      className={`${chipClass} ${flow.id === activeFlowId ? 'bg-slate-900 text-white' : ''}`}
                      onClick={() => setSelectedFlowId(flow.id)}
                    >
                      {flow.name}
                      {flow.parsedBlueprint ? '' : ' (raw)'}
                    </button>
                  ))}
                </div>
                {planFlowActions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <span>Proposed changes:</span>
                    {planFlowActions.map((action) => (

                      <button
                        key={action.contactFlowId}
                        type="button"
                        className={chipClass}
                        onClick={() => setSelectedFlowId(action.contactFlowId)}
                      >
                        {action.flowName}
                      </button>
                    ))}
                    {previewGraph && (
                      <button className={chipClass} type="button" onClick={() => setPreviewOn((on) => !on)}>
                        {showPreview ? 'Show current flow' : 'Preview proposed flow'}
                      </button>
                    )}
                  </div>
                )}
                <p className="text-xs text-slate-500">
                  {showPreview
                    ? 'Amber nodes are proposed additions. Nothing changes until you apply the plan.'
                    : 'Live flow from your contact centre.'}
                </p>
                <Day2FlowCanvas graph={showPreview ? previewGraph : activeGraph} baseGraph={showPreview ? activeGraph : null} />
              </section>

              <section className={panelClass}>
                <button
                  className={secondaryButtonClass}
                  type="button"
                  onClick={() => setHistoryOpen((open) => !open)}
                  aria-expanded={historyOpen}
                >
                  {historyOpen ? 'Hide Flow History & Undo' : 'Flow History & Undo'}
                </button>
                {historyOpen && (
                  <div className="mt-4 flex flex-col gap-2">
                    {revisionsQuery.isPending && <p className="text-sm text-slate-600">Loading history...</p>}
                    {revisionsQuery.isError && (
                      <p className="text-sm text-red-600">{describeApiError(revisionsQuery.error)}</p>
                    )}
                    {revisionsQuery.data?.length === 0 && (
                      <p className="text-sm text-slate-500">No flow changes recorded yet.</p>
                    )}
                    {revisionsQuery.data?.map((revision) => (
                      <div
                        key={revision.id}
                        className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 py-2 text-sm"
                      >
                        <div className="flex flex-col">
                          <span className="text-slate-900">{revision.change_summary}</span>
                          <span className="text-xs text-slate-500">
                            {new Date(revision.created_at).toLocaleString()}
                          </span>
                        </div>
                        <button
                          className={secondaryButtonClass}
                          type="button"
                          onClick={() => rollbackMutation.mutate(revision.id)}
                          disabled={rollbackMutation.isPending}
                        >
                          Restore this version
                        </button>
                      </div>
                    ))}
                    {rollbackMutation.isError && (
                      <p className="text-sm text-red-600">{describeApiError(rollbackMutation.error)}</p>
                    )}
                    <p className="text-xs text-slate-500">
                      Restoring stores the current version as a new revision, so a restore can be undone.
                    </p>
                  </div>
                )}
              </section>
            </div>

            <aside className="flex flex-col gap-4">
              <section className={`${panelClass} flex flex-col gap-3`}>
                <h2 className="text-sm font-semibold text-slate-900">Copilot</h2>
                <form className="flex flex-col gap-3" onSubmit={handlePlanSubmit}>
                  <textarea
                    className="min-h-24 rounded-md border border-slate-300 p-2 text-sm text-slate-900"
                    maxLength={2000}
                    placeholder="Describe what you want to change"
                    value={request}
                    onChange={(event) => setRequest(event.target.value)}
                  />
                  <label className="flex items-center gap-2 text-xs text-slate-600">
                    <input
                      type="checkbox"
                      checked={includeLogs}
                      onChange={(event) => setIncludeLogs(event.target.checked)}
                    />
                    Include recent flow log messages
                  </label>
                  <button
                    className={primaryButtonClass}
                    type="submit"
                    disabled={planMutation.isPending || !instanceId || request.trim().length === 0}
                  >
                    {planMutation.isPending ? 'Planning...' : 'Plan changes'}
                  </button>
                </form>
                <div className="flex flex-wrap gap-2">
                  {QUICK_ACTIONS.map((text) => (
                    <button
                      key={text}
                      type="button"
                      className={chipClass}
                      disabled={planMutation.isPending || !instanceId}
                      onClick={() => submitRequest(text)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
                {planMutation.isError && <p className="text-sm text-red-600">{describeApiError(planMutation.error)}</p>}
              </section>

              {plan && (
                <section className={`${panelClass} flex flex-col gap-3`}>
                  <h2 className="text-sm font-semibold text-slate-900">Proposed plan</h2>
                  <p className="text-sm text-slate-700">{plan.plan.summary}</p>

                  {plan.plan.auditFindings.length > 0 && (
                    <ul className="flex flex-col gap-2">
                      {plan.plan.auditFindings.map((finding) => (
                        <li key={`${finding.severity}-${finding.issue}`} className="text-sm">
                          <span className={`mr-2 rounded-full px-2 py-0.5 text-xs font-medium ${SEVERITY_STYLES[finding.severity]}`}>
                            {finding.severity}
                          </span>
                          <span className="text-slate-900">{finding.issue}</span>
                          <p className="text-xs text-slate-600">{finding.fixDescription}</p>
                        </li>
                      ))}
                    </ul>
                  )}

                  {plan.plan.actions.length > 0 ? (
                    <ol className="list-decimal pl-5 text-sm text-slate-800">
                      {plan.plan.actions.map((action, index) => (
                        <li key={`${action.type}-${index}`}>{describeAction(action)}</li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-sm text-slate-500">No changes to apply. The findings above are advisory.</p>
                  )}

                  <div className="flex flex-col gap-2 sm:flex-row">
                    <button
                      className={primaryButtonClass}
                      type="button"
                      onClick={() => applyMutation.mutate(plan.plan)}
                      disabled={applyMutation.isPending || plan.plan.actions.length === 0}
                    >
                      {applyMutation.isPending ? 'Applying...' : 'Approve & Apply Changes'}
                    </button>
                    <button className={secondaryButtonClass} type="button" onClick={() => setPlan(null)}>
                      Discard
                    </button>
                  </div>
                  {applyMutation.isError && (
                    <p className="text-sm text-red-600">{describeApiError(applyMutation.error)}</p>
                  )}
                </section>
              )}

              {applyResult && (
                <section className={`${panelClass} flex flex-col gap-3`}>
                  <h2 className="text-sm font-semibold text-slate-900">
                    Apply result: {applyResult.status.replace('_', ' ').toLowerCase()}
                  </h2>
                  <ul className="flex flex-col gap-1 text-sm">
                    {applyResult.actionResults.map((result, index) => (
                      <li key={`${result.type}-${index}`} className={result.status === 'FAILED' ? 'text-red-700' : 'text-slate-800'}>
                        {result.type}: {result.status === 'SUCCESS' ? 'done' : `failed (${result.error ?? 'unknown error'})`}
                      </li>
                    ))}
                  </ul>
                  {applyResult.warnings.map((warning) => (
                    <p key={warning} className="text-xs text-amber-700">
                      {warning}
                    </p>
                  ))}

                  {createdUsers.length > 0 && (
                    <div className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 p-3">
                      <p className="text-xs text-amber-900">
                        Temporary passwords are shown once. Download or record them before dismissing.
                      </p>
                      <ul className="flex flex-col gap-1 font-mono text-xs text-slate-900">
                        {createdUsers.map((user) => (
                          <li key={user.username}>
                            {user.username}: {user.temporaryPassword}
                          </li>
                        ))}
                      </ul>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <button
                          className={secondaryButtonClass}
                          type="button"
                          onClick={() =>
                            downloadCsv(`day2-credentials-${applyResult.applyId.slice(0, 8)}.csv`, [
                              ['username', 'temporary_password'],
                              ...createdUsers.map((user) => [user.username, user.temporaryPassword]),
                            ])
                          }
                        >
                          Download CSV
                        </button>
                        <button className={primaryButtonClass} type="button" onClick={dismissCredentials}>
                          Dismiss & clear
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
