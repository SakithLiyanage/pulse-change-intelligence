import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { CapabilitiesDto, UserDto } from '@pulse/shared';
import { api } from '../api';
import { Field as Landscape } from '../field';
import { Button, Delta, Field, LevelPill } from '../ui';

function AuthLayout({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · PULSE`;
  }, [title]);
  return (
    <div className="auth">
      <main className="auth-form">
        <Link to="/" className="brand"><img src="/icon.svg" alt="" />PULSE</Link>
        <div className="stack tight"><h1>{title}</h1>{sub && <p className="muted">{sub}</p>}</div>
        {children}
      </main>
      <aside className="auth-side">
        <Landscape horizon={0.52} />
        <div>
          <h2>The page changed overnight. This is all you need to read.</h2>
          <div className="card stack tight">
            <LevelPill level="high" />
            <strong>The deadline moved earlier by 5 days.</strong>
            <Delta before="Applications close on January 20." after="Final application deadline: January 15." />
            <span className="muted small">Example alert</span>
          </div>
        </div>
      </aside>
    </div>
  );
}

/** Submit state shared by the account forms: errors stay next to the form. */
function useSubmit() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = (fn: () => Promise<unknown>) => async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };
  return { busy, submit, setError, errorBox: error && <div className="banner error" role="alert">{error}</div> };
}

export function AuthPage({ mode, caps, onUser }: { mode: 'login' | 'register'; caps: CapabilitiesDto; onUser: (u: UserDto) => void }) {
  const [form, setForm] = useState({ email: '', password: '', displayName: '' });
  const { busy, submit, setError, errorBox } = useSubmit();
  const register = mode === 'register';
  useEffect(() => setError(null), [register]);
  const bind = (k: keyof typeof form) => ({ value: form[k], onChange: (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value }), required: true });
  const send = async () => {
    const { displayName, ...login } = form;
    onUser((await api<{ user: UserDto }>(`/auth/${mode}`, { method: 'POST', body: register ? { ...login, displayName } : login })).user);
  };
  return (
    <AuthLayout title={register ? 'Create your account' : 'Welcome back'} sub={register ? 'Your first monitor takes about a minute.' : undefined}>
      <form onSubmit={submit(send)}>
        {errorBox}
        {register && <Field label="Name"><input {...bind('displayName')} autoComplete="name" maxLength={80} autoFocus /></Field>}
        <Field label="Email"><input type="email" {...bind('email')} autoComplete="email" autoFocus={!register} /></Field>
        <Field label="Password" hint={register ? 'At least 10 characters.' : undefined}><input type="password" {...bind('password')} minLength={register ? 10 : 1} autoComplete={register ? 'new-password' : 'current-password'} /></Field>
        <Button variant="primary" type="submit" className="lg" disabled={busy}>{register ? 'Create account' : 'Sign in'}</Button>
        {register && <p className="muted small">The <a className="link" href="/privacy">privacy policy</a> explains what PULSE stores.</p>}
      </form>
      <div className="row between muted">
        <span>{register ? 'Already have an account?' : 'New to PULSE?'} <Link className="link" to={register ? '/login' : '/register'}>{register ? 'Sign in' : 'Create an account'}</Link></span>
        {!register && caps.email && <Link className="link" to="/forgot-password" state={{ email: form.email }}>Forgot password?</Link>}
      </div>
    </AuthLayout>
  );
}

export function ForgotPassword({ caps }: { caps: CapabilitiesDto }) {
  const typed = (useLocation().state as { email?: string } | null)?.email;
  const [email, setEmail] = useState(typed ?? '');
  const [sent, setSent] = useState(false);
  const { busy, submit, errorBox } = useSubmit();
  const back = <Link className="link" to="/login">Back to sign in</Link>;
  if (!caps.email) return <AuthLayout title="Password reset is not available" sub="This server is not set up to send email. Ask the person who runs it to reset your password.">{back}</AuthLayout>;
  if (sent) return <AuthLayout title="Check your inbox" sub={`If ${email} has an account, a reset link is on its way. It works for one hour.`}>{back}</AuthLayout>;
  return (
    <AuthLayout title="Reset your password" sub="Enter your email and we will send you a link.">
      <form onSubmit={submit(async () => { await api('/auth/forgot-password', { method: 'POST', body: { email } }); setSent(true); })}>
        {errorBox}
        <Field label="Email"><input type="email" required autoFocus autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Button variant="primary" type="submit" className="lg" disabled={busy}>Send reset link</Button>
      </form>
      {back}
    </AuthLayout>
  );
}

const tokenFromHash = () => new URLSearchParams(location.hash.slice(1)).get('token') ?? '';

export function ResetPassword({ onDone }: { onDone: () => void }) {
  const [token] = useState(tokenFromHash);
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const { busy, submit, errorBox } = useSubmit();
  if (done) return <AuthLayout title="Password changed" sub="You were signed out on every device."><Link className="btn primary lg" to="/login">Sign in</Link></AuthLayout>;
  if (!token) return <AuthLayout title="This link is incomplete" sub="Open the link from the email again, or request a new one."><Link className="btn" to="/forgot-password">Request a new link</Link></AuthLayout>;
  return (
    <AuthLayout title="Choose a new password">
      <form onSubmit={submit(async () => { await api('/auth/reset-password', { method: 'POST', body: { token, password } }); setDone(true); onDone(); })}>
        {errorBox}
        <Field label="New password" hint="At least 10 characters."><input type="password" required autoFocus minLength={10} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <Button variant="primary" type="submit" className="lg" disabled={busy}>Change password</Button>
      </form>
      <Link className="link" to="/forgot-password">Request a new link</Link>
    </AuthLayout>
  );
}

export function VerifyEmail({ signedIn, onVerified }: { signedIn: boolean; onVerified: () => void }) {
  const [state, setState] = useState<{ ok?: boolean; error?: string }>({});
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // the link works once
    started.current = true;
    const token = tokenFromHash();
    if (!token) return setState({ error: 'This link is incomplete. Open it from the email again.' });
    api('/auth/verify-email', { method: 'POST', body: { token } }).then(() => (setState({ ok: true }), onVerified()), (e: Error) => setState({ error: e.message }));
  }, []);
  const title = state.ok ? 'Email confirmed' : state.error ? 'Could not confirm your email' : 'Confirming your email';
  return (
    <AuthLayout title={title} sub={state.ok ? 'Email alerts and summaries can now reach you.' : (state.error ?? 'One moment.')}>
      {(state.ok || state.error) && <Link className="btn primary lg" to={signedIn ? '/app/settings/notifications' : '/login'}>{signedIn ? 'Open notification settings' : 'Sign in'}</Link>}
    </AuthLayout>
  );
}
