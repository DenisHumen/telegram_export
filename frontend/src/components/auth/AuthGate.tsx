import { useEffect, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { ApiError } from '../../api/client';
import { qk, useMe } from '../../hooks/queries';
import { wsClient } from '../../hooks/useWebSocket';
import { LoginPage } from '../../pages/LoginPage';

/** Renders the app only for a signed-in user; otherwise the login screen. */
export function AuthGate({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { data: me, isLoading, error, refetch } = useMe();

  useEffect(() => {
    const onUnauthorized = () => {
      wsClient.stop();
      queryClient.removeQueries({ queryKey: qk.me });
      void refetch();
    };
    window.addEventListener('tgv:unauthorized', onUnauthorized);
    return () => window.removeEventListener('tgv:unauthorized', onUnauthorized);
  }, [queryClient, refetch]);

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted">
        <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
      </div>
    );
  }
  const unauthorized = !me || (error instanceof ApiError && error.status === 401);
  if (unauthorized) {
    return (
      <LoginPage
        onSuccess={async () => {
          queryClient.clear();
          await refetch();
        }}
        networkError={error instanceof ApiError && error.status === 0 ? error.detail : null}
      />
    );
  }
  return <>{children}</>;
}
