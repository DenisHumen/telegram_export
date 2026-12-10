import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthGate } from './components/auth/AuthGate';
import { AppLayout } from './components/layout/AppLayout';
import { ConfirmRoot } from './components/ui/ConfirmRoot';
import { Toaster } from './components/ui/Toaster';
import { useMe } from './hooks/queries';
import { AccountsPage } from './pages/AccountsPage';
import { AddAccountWizard } from './pages/AddAccountWizard';
import { ChatDetailPage } from './pages/ChatDetailPage';
import { ChatsPage } from './pages/ChatsPage';
import { DashboardPage } from './pages/DashboardPage';
import { JobsPage } from './pages/JobsPage';
import { LibraryPage } from './pages/LibraryPage';
import { LogsPage } from './pages/LogsPage';
import { SettingsPage } from './pages/SettingsPage';
import { StoragePage } from './pages/StoragePage';
import { UsersPage } from './pages/UsersPage';

/** Routes a non-admin must not reach (the API refuses them anyway). */
function AdminOnly({ children }: { children: ReactNode }) {
  const { data: me } = useMe();
  return me?.is_admin ? <>{children}</> : <Navigate to="/" replace />;
}

function EditorOnly({ children }: { children: ReactNode }) {
  const { data: me } = useMe();
  return me?.can_export ? <>{children}</> : <Navigate to="/" replace />;
}

export default function App() {
  return (
    <>
      <AuthGate>
        <Routes>
          <Route element={<AppLayout />}>
            <Route index element={<DashboardPage />} />
            <Route path="accounts" element={<AdminOnly><AccountsPage /></AdminOnly>} />
            <Route path="accounts/new" element={<AdminOnly><AddAccountWizard /></AdminOnly>} />
            <Route path="accounts/:id/chats" element={<ChatsPage />} />
            <Route path="chats/:chatId" element={<ChatDetailPage />} />
            <Route path="library" element={<LibraryPage />} />
            <Route path="jobs" element={<EditorOnly><JobsPage /></EditorOnly>} />
            <Route path="users" element={<AdminOnly><UsersPage /></AdminOnly>} />
            <Route path="logs" element={<AdminOnly><LogsPage /></AdminOnly>} />
            <Route path="storage" element={<AdminOnly><StoragePage /></AdminOnly>} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </AuthGate>
      <Toaster />
      <ConfirmRoot />
    </>
  );
}
