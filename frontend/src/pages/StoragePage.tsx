import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowUp,
  Brush,
  ChevronRight,
  Download,
  File as FileIcon,
  FileArchive,
  Folder,
  HardDrive,
  Home,
  Trash2,
} from 'lucide-react';
import * as api from '../api/client';
import type { StorageSettings, StorageUsage } from '../api/types';
import { cn } from '../lib/cn';
import { formatBytes, formatDate, formatNumber } from '../lib/format';
import { confirmDialog, toast } from '../store/ui';
import { PageHeader } from '../components/layout/PageHeader';
import { Avatar } from '../components/ui/Avatar';
import { Button, IconButton } from '../components/ui/Button';
import { Section } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { Segmented, Toggle } from '../components/ui/Field';
import { Modal } from '../components/ui/Modal';
import { SkeletonRows } from '../components/ui/Skeleton';

const FOLDER_LABEL: Record<string, string> = {
  exports: 'Экспорты',
  live: 'Живая лента',
  library: 'Библиотека',
  avatars: 'Аватары',
  logs: 'Логи',
};

const KIND_OPTIONS: { value: string; label: string }[] = [
  { value: 'photo', label: 'Фото' },
  { value: 'video', label: 'Видео' },
  { value: 'video_note', label: 'Кружки' },
  { value: 'voice', label: 'Голосовые' },
  { value: 'audio', label: 'Аудио' },
  { value: 'document', label: 'Документы' },
  { value: 'animation', label: 'GIF' },
  { value: 'sticker', label: 'Стикеры' },
  { value: 'thumb', label: 'Превью' },
];

/* ----------------------------------------------------------- clear dialog */

function ClearChatDialog({
  chat,
  onClose,
}: {
  chat: StorageUsage['chats'][number] | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [kinds, setKinds] = useState<string[]>([]);
  const [olderThan, setOlderThan] = useState(0);
  const [keepSpeech, setKeepSpeech] = useState(true);
  const [deleteMessages, setDeleteMessages] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setKinds([]);
    setOlderThan(0);
    setKeepSpeech(true);
    setDeleteMessages(false);
  }, [chat]);

  const run = async () => {
    if (!chat) return;
    if (deleteMessages) {
      const ok = await confirmDialog({
        title: `Удалить весь архив «${chat.title}»?`,
        description: 'Сообщения, файлы, расшифровки и материалы библиотеки этого чата будут удалены. Отменить нельзя.',
        confirmLabel: 'Удалить всё',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const result = await api.clearChatCache(chat.chat_id, {
        kinds: kinds.length ? kinds : undefined,
        older_than_days: olderThan || undefined,
        keep_speech: keepSpeech,
        delete_messages: deleteMessages,
      });
      toast.success(
        'Кэш очищен',
        `Удалено файлов: ${formatNumber(result.files)}, освобождено ${formatBytes(result.bytes)}` +
          (result.messages ? `, сообщений: ${formatNumber(result.messages)}` : ''),
      );
      void queryClient.invalidateQueries();
      onClose();
    } catch (err) {
      toast.error('Не удалось очистить', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={chat !== null}
      onClose={onClose}
      title={`Очистить кэш · ${chat?.title ?? ''}`}
      subtitle={chat ? `${formatNumber(chat.files)} файлов · ${formatBytes(chat.bytes)} на диске` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button variant={deleteMessages ? 'danger' : 'primary'} loading={busy} icon={<Brush className="h-4 w-4" />} onClick={() => void run()}>
            {deleteMessages ? 'Удалить архив' : 'Очистить файлы'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <p className="text-[12.5px] leading-relaxed text-muted">
          Файлы удаляются с диска сервера. Сообщения, тексты и расшифровки остаются — любой файл можно скачать снова
          кнопкой «скачать» в ленте. Материалы библиотеки не затрагиваются.
        </p>
        <div>
          <p className="label">Какие файлы</p>
          <div className="flex flex-wrap gap-1.5">
            {KIND_OPTIONS.map((kind) => {
              const on = kinds.includes(kind.value);
              return (
                <button
                  key={kind.value}
                  type="button"
                  onClick={() => setKinds((prev) => (on ? prev.filter((k) => k !== kind.value) : [...prev, kind.value]))}
                  className={cn(
                    'rounded-pill border px-2.5 py-1 text-[12px] transition-colors',
                    on ? 'border-accent/50 bg-accent-soft text-accent' : 'border-border text-dim hover:border-border-strong',
                  )}
                >
                  {kind.label}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted">{kinds.length ? 'Только выбранные типы' : 'Все типы'}</p>
        </div>
        <div>
          <p className="label">Старше чем</p>
          <Segmented<string>
            value={String(olderThan)}
            onChange={(v) => setOlderThan(Number(v))}
            options={[
              { value: '0', label: 'любые' },
              { value: '7', label: '7 дней' },
              { value: '30', label: '30 дней' },
              { value: '90', label: '90 дней' },
              { value: '365', label: 'год' },
            ]}
          />
        </div>
        <Toggle checked={keepSpeech} onChange={setKeepSpeech} label="Оставить голосовые и кружки" description="Они небольшие и нужны для повторной расшифровки" />
        <Toggle
          checked={deleteMessages}
          onChange={setDeleteMessages}
          label="Удалить весь архив чата"
          description="Вместе с сообщениями, расшифровками и библиотекой. Живая лента отключится."
        />
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------- overview */

function Overview() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['storage'], queryFn: api.getStorage });
  const [draft, setDraft] = useState<Partial<StorageSettings>>({});
  const [clearing, setClearing] = useState<StorageUsage['chats'][number] | null>(null);

  useEffect(() => {
    if (data) setDraft(data.settings);
  }, [data]);

  const save = useMutation({
    mutationFn: () =>
      api.updateStorageSettings({
        auto_enabled: draft.auto_enabled,
        live_max_age_days: Number(draft.live_max_age_days) || 0,
        max_cache_gb: Number(draft.max_cache_gb) || 0,
        min_free_gb: Number(draft.min_free_gb) || 0,
        keep_speech: draft.keep_speech,
      }),
    onSuccess: () => {
      toast.success('Правила очистки сохранены');
      void queryClient.invalidateQueries({ queryKey: ['storage'] });
    },
    onError: (err) => toast.error('Не удалось сохранить', api.errorMessage(err)),
  });

  const runNow = useMutation({
    mutationFn: async () => {
      await save.mutateAsync();
      return api.runCleanup();
    },
    onSuccess: (res) => {
      toast.success(
        'Очистка выполнена',
        res.result ? `Удалено файлов: ${formatNumber(res.result.files)}, освобождено ${formatBytes(res.result.bytes)}` : undefined,
      );
      void queryClient.invalidateQueries();
    },
    onError: (err) => toast.error('Очистка не удалась', api.errorMessage(err)),
  });

  if (isLoading || !data) return <SkeletonRows rows={6} />;
  const usedPct = Math.round((data.disk.used / data.disk.total) * 100);
  const ours = data.folders.reduce((sum, f) => sum + f.bytes, 0);

  const numberField = (key: 'live_max_age_days' | 'max_cache_gb' | 'min_free_gb', label: string, hint: string, unit: string) => (
    <label className="block">
      <span className="label">{label}</span>
      <div className="relative">
        <input
          type="number"
          min={0}
          value={draft[key] ?? 0}
          onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value === '' ? 0 : Number(e.target.value) }))}
          className="field pr-14"
        />
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-muted">{unit}</span>
      </div>
      <span className="mt-1 block text-[11.5px] text-muted">{hint}</span>
    </label>
  );

  return (
    <div className="space-y-8">
      <div className="rounded-card border border-border p-5">
        <div className="flex items-center gap-3">
          <HardDrive className="h-5 w-5 text-muted" />
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] text-text">
              Диск сервера: свободно <b>{formatBytes(data.disk.free)}</b> из {formatBytes(data.disk.total)}
            </p>
            <p className="truncate font-mono text-[11.5px] text-muted">{data.data_dir}</p>
          </div>
          <span className="tnum font-mono text-[13px] text-dim">{usedPct}%</span>
        </div>
        <div className="mt-3 h-2 overflow-hidden rounded-pill bg-surface-2">
          <div className="h-full bg-border-strong" style={{ width: `${usedPct}%` }}>
            <div className="h-full bg-accent" style={{ width: `${Math.min(100, (ours / Math.max(1, data.disk.used)) * 100)}%` }} />
          </div>
        </div>
        <p className="mt-1.5 text-[11.5px] text-muted">Оранжевым — TgVault ({formatBytes(ours)}), серым — остальные проекты сервера.</p>
        <div className="mt-4 grid gap-2 sm:grid-cols-5">
          {data.folders.map((folder) => (
            <div key={folder.name} className="rounded-control bg-surface-2/60 px-3 py-2">
              <p className="text-[12px] text-muted">{FOLDER_LABEL[folder.name] ?? folder.name}</p>
              <p className="tnum font-mono text-[13px] text-text">{formatBytes(folder.bytes)}</p>
              <p className="tnum text-[11px] text-muted">{formatNumber(folder.files)} файлов</p>
            </div>
          ))}
        </div>
      </div>

      <Section
        title="Автоматическая очистка"
        description="Проверяется раз в час. Удаляются только файлы — сообщения и расшифровки остаются, файлы можно скачать заново."
        action={
          data.settings.last_run_at ? (
            <span className="text-[12px] text-muted">
              последний запуск {formatDate(data.settings.last_run_at)}
              {data.settings.last_run_result ? ` · −${formatBytes(data.settings.last_run_result.bytes)}` : ''}
            </span>
          ) : null
        }
      >
        <div className="space-y-4">
          <Toggle
            checked={Boolean(draft.auto_enabled)}
            onChange={(v) => setDraft((prev) => ({ ...prev, auto_enabled: v }))}
            label="Включить автоочистку"
            description="Без этого правила ниже применяются только по кнопке «Очистить сейчас»"
          />
          <div className="grid gap-4 md:grid-cols-3">
            {numberField('live_max_age_days', 'Файлы живой ленты хранить', '0 — без ограничения по возрасту', 'дней')}
            {numberField('max_cache_gb', 'Лимит кэша медиа', 'при превышении удаляются самые старые; 0 — без лимита', 'ГБ')}
            {numberField('min_free_gb', 'Держать свободным на диске', 'защищает другие проекты сервера; 0 — выкл.', 'ГБ')}
          </div>
          <Toggle
            checked={Boolean(draft.keep_speech)}
            onChange={(v) => setDraft((prev) => ({ ...prev, keep_speech: v }))}
            label="Не удалять голосовые и кружки"
          />
          <div className="flex gap-2">
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
              Сохранить правила
            </Button>
            <Button variant="secondary" loading={runNow.isPending} icon={<Brush className="h-4 w-4" />} onClick={() => runNow.mutate()}>
              Очистить сейчас по правилам
            </Button>
          </div>
        </div>
      </Section>

      <Section title="Кэш по чатам" description="Сколько места занимают скачанные файлы каждого чата">
        {data.chats.length === 0 ? (
          <EmptyState title="Кэш пуст" description="Скачанных файлов пока нет." />
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {data.chats.map((chat) => (
              <div key={chat.chat_id} className="flex items-center gap-3 py-2.5">
                <Avatar name={chat.title} seed={chat.chat_id} size={30} src={chat.photo_path ? api.chatPhotoUrl(chat.photo_path) : null} />
                <Link to={`/chats/${chat.chat_id}`} className="min-w-0 flex-1 hover:text-accent">
                  <span className="block truncate text-[13px] text-text">{chat.title}</span>
                  <span className="block text-[11.5px] text-muted">
                    {formatNumber(chat.files)} файлов
                    {chat.evicted ? ` · ${formatNumber(chat.evicted)} очищено ранее` : ''}
                  </span>
                </Link>
                <span className="tnum w-24 text-right font-mono text-[13px] text-text">{formatBytes(chat.bytes)}</span>
                <Button size="sm" variant="secondary" icon={<Brush className="h-3.5 w-3.5" />} onClick={() => setClearing(chat)}>
                  Очистить
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>

      <ClearChatDialog chat={clearing} onClose={() => setClearing(null)} />
    </div>
  );
}

/* ------------------------------------------------------------ file browser */

function FileBrowser({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ['fs', path], queryFn: () => api.fsList(path) });
  const parts = path ? path.split('/') : [];

  const remove = async (target: string, isDir: boolean) => {
    const ok = await confirmDialog({
      title: isDir ? 'Удалить папку целиком?' : 'Удалить файл?',
      description: `${target}\nФайлы исчезнут с диска сервера; в ленте их можно будет скачать заново из Telegram.`,
      confirmLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.fsDelete(target);
      toast.success('Удалено');
      void queryClient.invalidateQueries({ queryKey: ['fs'] });
      void queryClient.invalidateQueries({ queryKey: ['storage'] });
    } catch (err) {
      toast.error('Не удалось удалить', api.errorMessage(err));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1 text-[13px]">
        <button type="button" onClick={() => onNavigate('')} className="flex items-center gap-1 rounded-control px-1.5 py-1 text-dim hover:bg-veil hover:text-text">
          <Home className="h-3.5 w-3.5" /> data
        </button>
        {parts.map((part, index) => (
          <span key={index} className="flex items-center gap-1">
            <ChevronRight className="h-3.5 w-3.5 text-muted" />
            <button
              type="button"
              onClick={() => onNavigate(parts.slice(0, index + 1).join('/'))}
              className="max-w-[260px] truncate rounded-control px-1.5 py-1 text-dim hover:bg-veil hover:text-text"
            >
              {part}
            </button>
          </span>
        ))}
        <span className="ml-auto flex items-center gap-2">
          {data?.size != null ? <span className="tnum font-mono text-[12px] text-muted">{formatBytes(data.size)}</span> : null}
          <a href={api.fsZipUrl(path)} download>
            <Button size="sm" variant="secondary" icon={<FileArchive className="h-3.5 w-3.5" />} tabIndex={-1}>
              Скачать папку (ZIP)
            </Button>
          </a>
        </span>
      </div>

      {isLoading ? (
        <SkeletonRows rows={8} />
      ) : error ? (
        <EmptyState title="Не удалось открыть" description={api.errorMessage(error)} />
      ) : (
        <div className="overflow-hidden rounded-card border border-border">
          {path ? (
            <button
              type="button"
              onClick={() => onNavigate(parts.slice(0, -1).join('/'))}
              className="flex w-full items-center gap-2.5 border-b border-border px-3 py-2 text-left text-[13px] text-dim hover:bg-veil"
            >
              <ArrowUp className="h-4 w-4" /> ..
            </button>
          ) : null}
          {(data?.entries ?? []).length === 0 ? (
            <p className="px-3 py-6 text-center text-[12.5px] text-muted">Папка пуста</p>
          ) : null}
          {(data?.entries ?? []).map((entry) => (
            <div key={entry.path} className="group flex items-center gap-2.5 border-b border-border px-3 py-1.5 last:border-b-0 hover:bg-veil">
              {entry.is_dir ? <Folder className="h-4 w-4 shrink-0 text-accent" /> : <FileIcon className="h-4 w-4 shrink-0 text-muted" />}
              {entry.is_dir ? (
                <button type="button" onClick={() => onNavigate(entry.path)} className="min-w-0 flex-1 truncate text-left text-[13px] text-text hover:text-accent">
                  {entry.name}
                </button>
              ) : (
                <a href={api.fsDownloadUrl(entry.path)} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-[13px] text-text hover:text-accent">
                  {entry.name}
                </a>
              )}
              <span className="tnum hidden w-36 text-right text-[11.5px] text-muted sm:block">
                {formatDate(new Date(entry.modified * 1000).toISOString())}
              </span>
              <span className="tnum w-20 text-right font-mono text-[12px] text-dim">{entry.size != null ? formatBytes(entry.size) : ''}</span>
              <span className="flex w-[68px] justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                <a href={entry.is_dir ? api.fsZipUrl(entry.path) : api.fsDownloadUrl(entry.path)} download>
                  <IconButton label={entry.is_dir ? 'Скачать ZIP' : 'Скачать'} size="sm" tabIndex={-1}>
                    <Download className="h-3.5 w-3.5" />
                  </IconButton>
                </a>
                {path ? (
                  <IconButton label="Удалить" size="sm" onClick={() => void remove(entry.path, entry.is_dir)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </IconButton>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function StoragePage() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as 'overview' | 'files') || 'overview';
  const path = params.get('path') ?? '';

  return (
    <div className="space-y-6">
      <PageHeader title="Хранилище" subtitle="Место на сервере, очистка кэша и файлы" />
      <Segmented<'overview' | 'files'>
        value={tab}
        onChange={(next) => setParams(next === 'files' ? { tab: 'files', path } : {})}
        options={[
          { value: 'overview', label: 'Обзор и очистка', icon: <HardDrive className="h-3.5 w-3.5" /> },
          { value: 'files', label: 'Файлы', icon: <Folder className="h-3.5 w-3.5" /> },
        ]}
      />
      {tab === 'files' ? (
        <FileBrowser path={path} onNavigate={(next) => setParams({ tab: 'files', path: next })} />
      ) : (
        <Overview />
      )}
    </div>
  );
}
