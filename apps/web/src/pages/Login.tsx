import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';

export default function LoginPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(registering ? '/auth/register' : '/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email, password }),
      });
      if (!response.ok) {
        setError(
          registering
            ? response.status === 409
              ? 'An account with that email already exists.'
              : 'The account could not be created.'
            : 'Email or password was not accepted.',
        );
        return;
      }
      if (registering) {
        setRegistering(false);
        setError('Account created. Sign in with your new account.');
        return;
      }
      navigate('/');
    } catch {
      setError('The server could not be reached. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <h1>{registering ? 'Create a DoggoCam account' : 'Sign in to DoggoCam'}</h1>
      <p className="muted">
        {registering
          ? 'Create an account to receive camera access shared by another user.'
          : 'Sign-in protects account features. Room-code monitoring remains available.'}
      </p>
      <form className="card" onSubmit={submit}>
        <label>
          Email
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete={registering ? 'new-password' : 'current-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            minLength={12}
            required
          />
        </label>
        {error && <span style={{ color: 'var(--bad)', fontSize: '0.85rem' }}>{error}</span>}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Please wait…' : registering ? 'Create account' : 'Sign in'}
        </button>
        <button type="button" onClick={() => { setRegistering((value) => !value); setError(null); }}>
          {registering ? 'I already have an account' : 'Create a viewer account'}
        </button>
      </form>
      <Link to="/">Back to DoggoCam</Link>
    </div>
  );
}
