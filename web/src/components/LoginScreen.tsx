import { useState, type FormEvent } from "react";
import { ApiError, login } from "../api";

interface LoginScreenProps {
  onSuccess: () => void | Promise<void>;
}

export function LoginScreen({ onSuccess }: LoginScreenProps) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    if (password.length === 0) {
      setError("Enter the password.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await login(password);
      await onSuccess();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        if (err.status === 401) setError("Incorrect password.");
        else if (err.status === 429) setError("Too many failed attempts. Try again in a few minutes.");
        else setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : "Sign in failed.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={(event) => void handleSubmit(event)}>
        <div className="login-brand">
          <img className="brand-logo brand-logo-lg" src="/icon.svg" alt="" width={40} height={40} aria-hidden />
          <span className="login-title">mind</span>
        </div>

        <label className="login-label" htmlFor="mind-password">
          Password
        </label>
        <input
          id="mind-password"
          className="login-input"
          type="password"
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          disabled={submitting}
        />

        {error !== null ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="login-submit" type="submit" disabled={submitting}>
          {submitting ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
