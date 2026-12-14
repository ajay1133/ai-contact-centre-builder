import { useState, type FormEvent, type ReactNode } from 'react';
import {
  createUserWithEmailAndPassword,
  linkWithPhoneNumber,
  RecaptchaVerifier,
  sendEmailVerification,
  signInWithEmailAndPassword,
  type ConfirmationResult,
} from 'firebase/auth';
import { auth } from '../lib/firebase';
import { useApp } from '../context/AppContext';

const E164_PATTERN = /^\+[1-9]\d{7,14}$/;
const DIAL_CODE_PATTERN = /^\+\d{1,3}$/;

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/missing-password': 'Enter your password.',
  'auth/weak-password': 'Use at least 6 characters for your password.',
  'auth/email-already-in-use': 'An account already exists for this email. Try signing in.',
  'auth/invalid-credential': 'Email or password is incorrect.',
  'auth/user-not-found': 'Email or password is incorrect.',
  'auth/wrong-password': 'Email or password is incorrect.',
  'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
  'auth/network-request-failed': 'Network error. Check your connection and try again.',
  'auth/invalid-phone-number': 'Enter a valid phone number, including the country code.',
  'auth/invalid-verification-code': 'The verification code is incorrect.',
  'auth/code-expired': 'The verification code has expired. Request a new one.',
  'auth/captcha-check-failed': 'The reCAPTCHA check failed. Reload the page and try again.',
  'auth/credential-already-in-use': 'This phone number is already linked to another account.',
  'auth/quota-exceeded': 'SMS quota exceeded. Try again later.',
};

function describeError(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code: unknown }).code);
    return AUTH_ERROR_MESSAGES[code] ?? 'Something went wrong. Please try again.';
  }
  return 'Something went wrong. Please try again.';
}

function Spinner({ label }: { label: string }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 text-slate-600">
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-slate-300 border-t-slate-900" />
      <p className="text-sm">{label}</p>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <h1 className="mb-4 text-xl font-semibold text-slate-900">{title}</h1>
        {children}
      </div>
    </div>
  );
}

const inputClass =
  'w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none';
const buttonClass =
  'w-full rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButtonClass =
  'w-full rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50';

function SignInForm() {
  const [mode, setMode] = useState<'signIn' | 'register'>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'register') {
        const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
        await sendEmailVerification(credential.user);
        setNotice('Account created. We sent a verification link to your email.');
      } else {
        await signInWithEmailAndPassword(auth, email.trim(), password);
      }
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card title={mode === 'signIn' ? 'Sign in' : 'Create your account'}>
      <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
        <input
          className={inputClass}
          type="email"
          placeholder="Email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <input
          className={inputClass}
          type="password"
          placeholder="Password"
          autoComplete={mode === 'signIn' ? 'current-password' : 'new-password'}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        {notice && <p className="text-sm text-green-700">{notice}</p>}
        <button className={buttonClass} type="submit" disabled={submitting}>
          {submitting ? 'Please wait...' : mode === 'signIn' ? 'Sign in' : 'Register'}
        </button>
      </form>
      <button
        type="button"
        className="mt-4 text-sm text-slate-600 underline"
        onClick={() => {
          setMode(mode === 'signIn' ? 'register' : 'signIn');
          setError(null);
          setNotice(null);
        }}
      >
        {mode === 'signIn' ? 'New here? Create an account' : 'Already have an account? Sign in'}
      </button>
    </Card>
  );
}

function EmailVerificationStep() {
  const { firebaseUser, refreshUser, signOutUser } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function resend() {
    if (!firebaseUser) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await sendEmailVerification(firebaseUser);
      setNotice('Verification email sent. Check your inbox and spam folder.');
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await refreshUser();
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Verify your email">
      <p className="mb-4 text-sm text-slate-600">
        We sent a verification link to <strong>{firebaseUser?.email}</strong>. Open it, then come back here.
      </p>
      <div className="flex flex-col gap-2">
        <button className={buttonClass} type="button" onClick={check} disabled={busy}>
          I've verified, check now
        </button>
        <button className={secondaryButtonClass} type="button" onClick={resend} disabled={busy}>
          Resend verification email
        </button>
        <button className="mt-2 text-sm text-slate-600 underline" type="button" onClick={signOutUser}>
          Sign out
        </button>
      </div>
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      {notice && <p className="mt-3 text-sm text-green-700">{notice}</p>}
    </Card>
  );
}

function PhoneVerificationStep() {
  const { refreshUser, signOutUser } = useApp();
  const [dialCode, setDialCode] = useState('+1');
  const [nationalNumber, setNationalNumber] = useState('');
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(null);
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const user = auth.currentUser;
    if (!user) return;

    const normalizedCode = dialCode.trim();
    const digits = nationalNumber.replace(/[\s()-]/g, '');
    if (!DIAL_CODE_PATTERN.test(normalizedCode)) {
      setError('Enter a country code such as +1 or +44.');
      return;
    }
    const e164 = `${normalizedCode}${digits}`;
    if (!E164_PATTERN.test(e164)) {
      setError('Enter a valid phone number, including the country code.');
      return;
    }

    setBusy(true);
    setError(null);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container', { size: 'invisible' });
    try {
      const result = await linkWithPhoneNumber(user, e164, verifier);
      setConfirmation(result);
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      verifier.clear();
      setBusy(false);
    }
  }

  async function verifyCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirmation) return;
    setBusy(true);
    setError(null);
    try {
      await confirmation.confirm(otp.trim());
      await refreshUser();
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Verify your phone">
      {!confirmation ? (
        <form className="flex flex-col gap-3" onSubmit={sendCode}>
          <p className="text-sm text-slate-600">
            Enter your mobile number. We will text you a one-time code.
          </p>
          <div className="flex gap-2">
            <input
              className={`${inputClass} w-24`}
              aria-label="Country code"
              value={dialCode}
              onChange={(event) => setDialCode(event.target.value)}
              required
            />
            <input
              className={inputClass}
              aria-label="Phone number"
              type="tel"
              placeholder="Mobile number"
              autoComplete="tel-national"
              value={nationalNumber}
              onChange={(event) => setNationalNumber(event.target.value)}
              required
            />
          </div>
          <button className={buttonClass} type="submit" disabled={busy}>
            {busy ? 'Sending code...' : 'Send code'}
          </button>
        </form>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={verifyCode}>
          <p className="text-sm text-slate-600">Enter the 6-digit code we sent to your phone.</p>
          <input
            className={inputClass}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            value={otp}
            onChange={(event) => setOtp(event.target.value)}
            required
          />
          <button className={buttonClass} type="submit" disabled={busy}>
            {busy ? 'Verifying...' : 'Verify code'}
          </button>
          <button
            className={secondaryButtonClass}
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirmation(null);
              setOtp('');
            }}
          >
            Use a different number
          </button>
        </form>
      )}
      <div id="recaptcha-container" />
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      <button className="mt-4 text-sm text-slate-600 underline" type="button" onClick={signOutUser}>
        Sign out
      </button>
    </Card>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const { authLoading, firebaseUser, emailVerified, phoneVerified } = useApp();

  if (authLoading) {
    return <Spinner label="Loading..." />;
  }
  if (!firebaseUser) {
    return <SignInForm />;
  }
  if (!emailVerified) {
    return <EmailVerificationStep />;
  }
  if (!phoneVerified) {
    return <PhoneVerificationStep />;
  }
  return <>{children}</>;
}
