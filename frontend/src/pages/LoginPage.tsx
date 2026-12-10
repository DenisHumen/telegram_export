import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, LogIn } from 'lucide-react';
import * as api from '../api/client';
import { Button } from '../components/ui/Button';
import { TextField } from '../components/ui/Field';

function Mark() {
  return (
    <svg viewBox="0 0 32 32" className="h-10 w-10" fill="none" aria-hidden>
      <path
        d="M16 3.5 27 8v6.9C27 21.8 22.6 26.4 16 28.5 9.4 26.4 5 21.8 5 14.9V8z"
        stroke="var(--accent)"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M16 12v9M11.5 16.5h9" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function LoginPage({ onSuccess, networkError }: { onSuccess: () => void; networkError: string | null }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(networkError);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(username.trim(), password);
      onSuccess();
    } catch (err) {
      setError(api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-[380px] animate-fade-in">
        <div className="mb-8 flex flex-col items-center text-center">
          <Mark />
          <h1 className="mt-4 text-[20px] font-semibold tracking-[-0.01em] text-text">TgVault</h1>
          <p className="mt-1 text-[13px] text-muted">Архив Telegram-каналов · войдите, чтобы продолжить</p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-card border border-border bg-surface p-6">
          <TextField
            label="Логин"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
          <TextField
            label="Пароль"
            type={show ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            trailing={
              <button
                type="button"
                onClick={() => setShow((value) => !value)}
                aria-label={show ? 'Скрыть пароль' : 'Показать пароль'}
                className="flex h-7 w-7 items-center justify-center rounded-control text-muted hover:text-text"
              >
                {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            }
          />
          {error ? (
            <p role="alert" className="rounded-control bg-danger/10 px-3 py-2 text-[12.5px] text-danger">
              {error}
            </p>
          ) : null}
          <Button type="submit" variant="primary" fullWidth loading={busy} icon={<LogIn className="h-4 w-4" />}>
            Войти
          </Button>
        </form>
        <p className="mt-6 text-center text-[12px] text-muted">
          Нет доступа? Попросите администратора создать учётную запись.
        </p>
      </div>
    </div>
  );
}
