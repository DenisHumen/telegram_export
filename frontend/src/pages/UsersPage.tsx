import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, LogOut, Pencil, Search, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import * as api from '../api/client';
import type { AppUser, UserPayload, UserRole } from '../api/types';
import { qk, useMe, useUsers } from '../hooks/queries';
import { useDebounce } from '../hooks/useDebounce';
import { cn } from '../lib/cn';
import { formatDate, formatNumber } from '../lib/format';
import { CHAT_KIND_LABEL } from '../lib/labels';
import { ROLE_HINT, ROLE_LABEL, ROLE_TONE } from '../lib/roles';
import { confirmDialog, toast } from '../store/ui';
import { PageHeader } from '../components/layout/PageHeader';
import { Avatar } from '../components/ui/Avatar';
import { Badge } from '../components/ui/Badge';
import { Button, IconButton } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { TextField, Toggle } from '../components/ui/Field';
import { Modal } from '../components/ui/Modal';
import { SkeletonRows } from '../components/ui/Skeleton';

const ROLES: UserRole[] = ['viewer', 'editor', 'admin'];

function ChatPicker({ value, onChange }: { value: number[]; onChange: (next: number[]) => void }) {
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 250);
  const { data: options, isLoading } = useQuery({
    queryKey: ['chat-options', debounced],
    queryFn: () => api.listChatOptions(debounced || undefined),
  });
  const selected = new Set(value);
  const toggle = (id: number) => onChange(selected.has(id) ? value.filter((v) => v !== id) : [...value, id]);

  return (
    <div className="rounded-control border border-border">
      <div className="relative border-b border-border">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Найти канал или чат"
          className="h-9 w-full bg-transparent pl-9 pr-3 text-[13px] text-text outline-none placeholder:text-muted"
        />
      </div>
      <div className="scroll-thin max-h-[260px] overflow-y-auto p-1">
        {isLoading ? <p className="px-3 py-3 text-[12.5px] text-muted">Загрузка…</p> : null}
        {(options ?? []).map((chat) => (
          <label
            key={chat.id}
            className={cn(
              'flex cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 transition-colors hover:bg-veil',
              selected.has(chat.id) && 'bg-accent-soft/60',
            )}
          >
            <input
              type="checkbox"
              checked={selected.has(chat.id)}
              onChange={() => toggle(chat.id)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] text-text">{chat.title}</span>
              <span className="block truncate text-[11.5px] text-muted">
                {CHAT_KIND_LABEL[chat.kind]} · {chat.username ? `@${chat.username}` : `#${chat.id}`} · акк. {chat.account_label}
              </span>
            </span>
            {chat.messages_cached > 0 ? (
              <span className="tnum shrink-0 font-mono text-[11px] text-muted">{formatNumber(chat.messages_cached)}</span>
            ) : null}
          </label>
        ))}
        {!isLoading && (options ?? []).length === 0 ? (
          <p className="px-3 py-3 text-[12.5px] text-muted">Ничего не найдено</p>
        ) : null}
      </div>
      <p className="border-t border-border px-3 py-1.5 text-[11.5px] text-muted">Выбрано: {value.length}</p>
    </div>
  );
}

function UserDialog({ user, open, onClose }: { user: AppUser | null; open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const creating = user === null;
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('viewer');
  const [allChats, setAllChats] = useState(false);
  const [chatIds, setChatIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setUsername(user?.username ?? '');
    setDisplayName(user?.display_name ?? '');
    setPassword('');
    setRole(user?.role ?? 'viewer');
    setAllChats(user?.all_chats ?? false);
    setChatIds(user?.chats.map((c) => c.id) ?? []);
  }, [open, user]);

  const submit = async () => {
    if (creating && (!username.trim() || password.length < 8)) {
      toast.error('Заполните логин и пароль (минимум 8 символов)');
      return;
    }
    const body: UserPayload = {
      display_name: displayName.trim() || null,
      role,
      all_chats: role === 'admin' ? true : allChats,
      chat_ids: chatIds,
    };
    if (password) body.password = password;
    setBusy(true);
    try {
      if (creating) await api.createUser({ ...body, username: username.trim() });
      else await api.updateUser(user.id, body);
      toast.success(creating ? 'Пользователь создан' : 'Изменения сохранены');
      void queryClient.invalidateQueries({ queryKey: qk.users });
      onClose();
    } catch (err) {
      toast.error('Не удалось сохранить', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={creating ? 'Новый пользователь' : `Пользователь ${user?.username}`}
      subtitle="Доступ к веб-интерфейсу TgVault"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>
            {creating ? 'Создать' : 'Сохранить'}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Логин"
          value={username}
          disabled={!creating}
          onChange={(e) => setUsername(e.target.value.toLowerCase())}
          hint={creating ? 'латиница, цифры, . _ -' : undefined}
          autoComplete="off"
        />
        <TextField label="Имя" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Иван Петров" />
        <TextField
          label={creating ? 'Пароль' : 'Новый пароль'}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          hint={creating ? 'минимум 8 символов' : 'оставьте пустым, чтобы не менять (смена разлогинит пользователя)'}
          autoComplete="new-password"
        />
      </div>

      <div className="mt-5">
        <p className="label">Роль</p>
        <div className="grid gap-2 sm:grid-cols-3">
          {ROLES.map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => setRole(item)}
              className={cn(
                'rounded-control border px-3 py-2.5 text-left transition-colors',
                role === item ? 'border-accent/60 bg-accent-soft' : 'border-border hover:border-border-strong',
              )}
            >
              <span className={cn('block text-[13px] font-medium', role === item ? 'text-accent' : 'text-text')}>
                {ROLE_LABEL[item]}
              </span>
              <span className="mt-0.5 block text-[11.5px] leading-snug text-muted">{ROLE_HINT[item]}</span>
            </button>
          ))}
        </div>
      </div>

      {role !== 'admin' ? (
        <div className="mt-5 space-y-3">
          <Toggle
            checked={allChats}
            onChange={setAllChats}
            label="Доступ ко всем чатам"
            description="Иначе — только к выбранным ниже"
          />
          {!allChats ? <ChatPicker value={chatIds} onChange={setChatIds} /> : null}
        </div>
      ) : null}
    </Modal>
  );
}

export function UsersPage() {
  const { data: users, isLoading } = useUsers();
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<AppUser | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const sorted = useMemo(
    () => [...(users ?? [])].sort((a, b) => ROLES.indexOf(b.role) - ROLES.indexOf(a.role) || a.username.localeCompare(b.username)),
    [users],
  );

  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.users });

  const toggleActive = async (user: AppUser) => {
    try {
      await api.updateUser(user.id, { is_active: !user.is_active });
      toast.success(user.is_active ? 'Пользователь отключён' : 'Пользователь включён');
      refresh();
    } catch (err) {
      toast.error('Не удалось', api.errorMessage(err));
    }
  };

  const remove = async (user: AppUser) => {
    const ok = await confirmDialog({
      title: `Удалить пользователя ${user.username}?`,
      description: 'Учётная запись, её сессии и закреплённые чаты будут удалены. Данные архива не затрагиваются.',
      confirmLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteUser(user.id);
      refresh();
    } catch (err) {
      toast.error('Не удалось удалить', api.errorMessage(err));
    }
  };

  const kick = async (user: AppUser) => {
    await api.logoutUserEverywhere(user.id);
    toast.success('Все сессии завершены');
    refresh();
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Пользователи" subtitle="Кто может входить в TgVault и что ему доступно">
        <Button
          variant="primary"
          size="sm"
          icon={<UserPlus className="h-3.5 w-3.5" />}
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
        >
          Добавить
        </Button>
      </PageHeader>

      <div className="grid gap-3 sm:grid-cols-3">
        {ROLES.slice().reverse().map((role) => (
          <div key={role} className="rounded-control border border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-muted" />
              <span className="text-[13px] font-medium text-text">{ROLE_LABEL[role]}</span>
              <span className="tnum ml-auto font-mono text-[12px] text-muted">
                {(users ?? []).filter((u) => u.role === role).length}
              </span>
            </div>
            <p className="mt-1 text-[12px] leading-snug text-muted">{ROLE_HINT[role]}</p>
          </div>
        ))}
      </div>

      {isLoading ? (
        <SkeletonRows rows={4} />
      ) : sorted.length === 0 ? (
        <EmptyState title="Пользователей нет" description="Добавьте первого пользователя." />
      ) : (
        <div className="divide-y divide-border border-y border-border">
          {sorted.map((user) => (
            <div key={user.id} className={cn('flex flex-wrap items-center gap-3 py-3', !user.is_active && 'opacity-55')}>
              <Avatar name={user.display_name || user.username} seed={user.id + 1000} size={34} />
              <div className="min-w-[180px] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-medium text-text">{user.display_name || user.username}</span>
                  <span className="font-mono text-[12px] text-muted">@{user.username}</span>
                  <Badge tone={ROLE_TONE[user.role]}>{ROLE_LABEL[user.role]}</Badge>
                  {!user.is_active ? <Badge tone="danger">отключён</Badge> : null}
                  {me?.id === user.id ? <Badge>это вы</Badge> : null}
                </div>
                <p className="mt-0.5 text-[12px] text-muted">
                  {user.role === 'admin' || user.all_chats
                    ? 'Все чаты'
                    : user.chats.length === 0
                      ? 'Нет доступа ни к одному чату'
                      : user.chats.slice(0, 4).map((c) => c.title).join(', ') +
                        (user.chats.length > 4 ? ` и ещё ${user.chats.length - 4}` : '')}
                  {' · '}
                  {user.last_login_at ? `вход ${formatDate(user.last_login_at)}` : 'ещё не входил'}
                  {user.sessions ? ` · сессий: ${user.sessions}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-0.5">
                <IconButton
                  label="Изменить"
                  size="sm"
                  onClick={() => {
                    setEditing(user);
                    setDialogOpen(true);
                  }}
                >
                  <Pencil className="h-4 w-4" />
                </IconButton>
                {user.sessions > 0 && me?.id !== user.id ? (
                  <IconButton label="Завершить все сессии" size="sm" onClick={() => void kick(user)}>
                    <LogOut className="h-4 w-4" />
                  </IconButton>
                ) : null}
                {me?.id !== user.id ? (
                  <>
                    <IconButton
                      label={user.is_active ? 'Отключить вход' : 'Включить вход'}
                      size="sm"
                      onClick={() => void toggleActive(user)}
                    >
                      <KeyRound className={cn('h-4 w-4', !user.is_active && 'text-success')} />
                    </IconButton>
                    <IconButton label="Удалить" size="sm" onClick={() => void remove(user)}>
                      <Trash2 className="h-4 w-4" />
                    </IconButton>
                  </>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}

      <UserDialog user={editing} open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </div>
  );
}
