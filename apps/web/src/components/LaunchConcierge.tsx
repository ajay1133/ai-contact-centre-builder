import { useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';

const buttonClass = 'rounded-md px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;
const secondaryButtonClass = `${buttonClass} border border-slate-300 text-slate-700 hover:bg-slate-100`;

const CHECKLIST = [
  'Sign in to Amazon Connect with your admin username and the password you saved.',
  'Change your temporary password when prompted.',
  'Open the softphone in your browser and make a test call to your claimed number.',
  'Check that calls reach the contact flow and that a queue rings the agent profile.',
  'Invite your team members and assign each person to their routing profile.',
];

const QUICK_QUESTIONS = [
  'How do I log in and test my first call in the browser?',
  'How do I forward my existing business phone number to Connect?',
  'How do I invite my team members?',
];

interface ConciergeTurn {
  role: 'user' | 'assistant';
  content: string;
}

interface ConciergeResponse {
  sessionId: string;
  assistantMessage: string;
}

interface LaunchConciergeProps {
  activeChatSessionId: string | null;
}

export function LaunchConcierge({ activeChatSessionId }: LaunchConciergeProps) {
  const [conciergeSessionId, setConciergeSessionId] = useState<string | null>(activeChatSessionId);
  const [transcript, setTranscript] = useState<ConciergeTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [checked, setChecked] = useState<boolean[]>(() => CHECKLIST.map(() => false));

  const ask = useMutation({
    mutationFn: async (question: string) => {
      const { data } = await apiClient.post<ConciergeResponse>('/api/chat/message', {
        sessionId: conciergeSessionId ?? undefined,
        message: question,
        mode: 'POST_SETUP_GUIDE',
      });
      return data;
    },
    onSuccess: (data, question) => {
      setConciergeSessionId(data.sessionId);
      setTranscript((previous) => [
        ...previous,
        { role: 'user', content: question },
        { role: 'assistant', content: data.assistantMessage },
      ]);
    },
  });

  function toggleItem(index: number) {
    setChecked((previous) => previous.map((value, i) => (i === index ? !value : value)));
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || ask.isPending) return;
    setDraft('');
    ask.mutate(text, { onError: () => setDraft(text) });
  }

  return (
    <section className="rounded-md border border-slate-200 p-4">
      <h3 className="text-sm font-semibold text-slate-900">Post-setup launch concierge</h3>

      <ol className="mt-3 flex flex-col gap-2">
        {CHECKLIST.map((item, index) => (
          <li key={item} className="flex items-start gap-3 text-sm">
            <input
              id={`checklist-${index}`}
              type="checkbox"
              className="mt-1"
              checked={checked[index]}
              onChange={() => toggleItem(index)}
            />
            <label htmlFor={`checklist-${index}`} className={checked[index] ? 'text-slate-400 line-through' : 'text-slate-700'}>
              {item}
            </label>
          </li>
        ))}
      </ol>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {QUICK_QUESTIONS.map((question) => (
          <button
            key={question}
            className={secondaryButtonClass}
            type="button"
            disabled={ask.isPending}
            onClick={() => ask.mutate(question)}
          >
            {question}
          </button>
        ))}
      </div>

      <div className="mt-3 flex max-h-64 flex-col gap-3 overflow-y-auto rounded-md bg-slate-50 p-3">
        {transcript.length === 0 && (
          <p className="text-sm text-slate-500">Choose a guide above or ask a follow-up question.</p>
        )}
        {transcript.map((turn, index) => (
          <div
            key={`${turn.role}-${index}`}
            className={`whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${
              turn.role === 'user'
                ? 'ml-auto max-w-[80%] bg-slate-900 text-white'
                : 'max-w-[90%] bg-white text-slate-800 ring-1 ring-slate-200'
            }`}
          >
            {turn.content}
          </div>
        ))}
        {ask.isPending && <p className="text-sm text-slate-500">Thinking...</p>}
      </div>

      {ask.error && <p className="mt-2 text-sm text-red-600">{describeApiError(ask.error)}</p>}

      <form className="mt-3 flex gap-2" onSubmit={handleSubmit}>
        <input
          className="flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Ask a follow-up question"
          maxLength={4000}
          aria-label="Ask the launch concierge"
        />
        <button className={primaryButtonClass} type="submit" disabled={ask.isPending || !draft.trim()}>
          Ask
        </button>
      </form>
    </section>
  );
}
