import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Archive,
  BookMarked,
  Check,
  Copy,
  FileAudio,
  FileText,
  FileVideo,
  Image as ImageIcon,
  MessageSquare,
  Pencil,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import * as api from '../api/client';
import type { LibraryItem } from '../api/types';
import { useLibrary, useMe } from '../hooks/queries';
import { useDebounce } from '../hooks/useDebounce';
import { cn } from '../lib/cn';
import { formatDate, formatNumber } from '../lib/format';
import { confirmDialog, toast } from '../store/ui';
import { PageHeader } from '../components/layout/PageHeader';
import { Badge } from '../components/ui/Badge';
import { Button, IconButton } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { TextArea, TextField } from '../components/ui/Field';
import { Modal } from '../components/ui/Modal';
import { Pagination } from '../components/ui/Pagination';
import { SkeletonRows } from '../components/ui/Skeleton';
import { AnalyzeDialog, type AnalyzeTarget } from '../components/messages/AnalyzeDialog';

function fileIcon(name: string) {
  const lower = name.toLowerCase();
  if (/\.(jpe?g|png|webp|gif)$/.test(lower)) return ImageIcon;
  if (/\.(mp4|mov|webm|mkv)$/.test(lower)) return FileVideo;
  if (/\.(ogg|oga|mp3|m4a|wav|opus)$/.test(lower)) return FileAudio;
  return FileText;
}

function EditDialog({ item, onClose }: { item: LibraryItem | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  if (item && loadedFor !== item.id) {
    setLoadedFor(item.id);
    setTitle(item.title);
    setNote(item.note ?? '');
    setTags(item.tags.join(', '));
  }
  const save = async () => {
    if (!item) return;
    setBusy(true);
    try {
      await api.updateLibraryItem(item.id, {
        title,
        note,
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      onClose();
    } catch (err) {
      toast.error('Не удалось сохранить', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={item !== null}
      onClose={onClose}
      title="Изменить материал"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            Сохранить
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <TextField label="Название" value={title} onChange={(e) => setTitle(e.target.value)} />
        <TextArea label="Заметка" value={note} onChange={(e) => setNote(e.target.value)} />
        <TextField label="Теги" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="через запятую" />
      </div>
    </Modal>
  );
}

function ItemRow({
  item,
  canEdit,
  onEdit,
  onAnalyze,
}: {
  item: LibraryItem;
  canEdit: boolean;
  onEdit: () => void;
  onAnalyze: () => void;
}) {
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const media = item.files.filter((f) => !f.endsWith('.md') && !f.endsWith('.json') && !f.endsWith('.txt'));
  const texts = item.files.filter((f) => f.endsWith('.md') || f.endsWith('.txt'));
  const hasTranscript = item.files.includes('transcript.txt');
  const analyses = item.files.filter((f) => f.startsWith('analysis-')).length;

  const refresh = async () => {
    await api.refreshLibraryItem(item.id);
    void queryClient.invalidateQueries({ queryKey: ['library'] });
    toast.success('Папка обновлена');
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: 'Удалить из библиотеки?',
      description: 'Папка материала будет удалена. Сообщение и файлы в архиве чата останутся.',
      confirmLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return;
    await api.deleteLibraryItem(item.id);
    void queryClient.invalidateQueries({ queryKey: ['library'] });
  };

  return (
    <article className="group py-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[14px] font-medium text-text">{item.title || 'Без названия'}</h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-muted">
            <Link to={`/chats/${item.chat_id}`} className="hover:text-accent">
              {item.chat_title}
            </Link>
            <span>· сохранено {formatDate(item.created_at)}</span>
            {hasTranscript ? <Badge tone="success">расшифровка</Badge> : null}
            {analyses ? <Badge tone="accent">анализов: {analyses}</Badge> : null}
            {item.tags.map((tag) => (
              <Badge key={tag}>#{tag}</Badge>
            ))}
          </p>
          {item.note ? <p className="mt-1.5 whitespace-pre-line text-[13px] text-dim">{item.note}</p> : null}
        </div>
        <div className="flex items-center gap-0.5">
          <a href={api.libraryZipUrl(item.id)} download>
            <IconButton label="Скачать папкой (ZIP)" size="sm">
              <Archive className="h-4 w-4" />
            </IconButton>
          </a>
          <Link to={`/chats/${item.chat_id}`}>
            <IconButton label="Открыть чат" size="sm">
              <MessageSquare className="h-4 w-4" />
            </IconButton>
          </Link>
          {canEdit ? (
            <>
              <IconButton label="Анализ с Claude" size="sm" onClick={onAnalyze}>
                <Sparkles className="h-4 w-4 text-accent" />
              </IconButton>
              <IconButton label="Изменить" size="sm" onClick={onEdit}>
                <Pencil className="h-4 w-4" />
              </IconButton>
            </>
          ) : null}
          <IconButton label="Обновить папку" size="sm" onClick={() => void refresh()}>
            <RefreshCw className="h-4 w-4" />
          </IconButton>
          {canEdit ? (
            <IconButton label="Удалить" size="sm" onClick={() => void remove()}>
              <Trash2 className="h-4 w-4" />
            </IconButton>
          ) : null}
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {[...media, ...texts].map((name) => {
          const Icon = fileIcon(name);
          return (
            <a
              key={name}
              href={api.libraryFileUrl(item.id, name)}
              target="_blank"
              rel="noreferrer"
              className={cn(
                'inline-flex items-center gap-1.5 rounded-control border px-2 py-1 font-mono text-[11.5px] transition-colors',
                media.includes(name)
                  ? 'border-accent/30 text-text hover:border-accent/60'
                  : 'border-border text-dim hover:border-border-strong hover:text-text',
              )}
            >
              <Icon className="h-3 w-3" aria-hidden />
              <span className="max-w-[260px] truncate">{name}</span>
            </a>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(item.abs_dir);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }}
        title="Скопировать путь к папке (для Claude Code)"
        className="mt-2 inline-flex max-w-full items-center gap-1.5 font-mono text-[11px] text-muted hover:text-dim"
      >
        {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
        <span className="truncate">{item.abs_dir}</span>
      </button>
    </article>
  );
}

export function LibraryPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<LibraryItem | null>(null);
  const [analyzeTarget, setAnalyzeTarget] = useState<AnalyzeTarget | null>(null);
  const debounced = useDebounce(search, 300);
  const { data: me } = useMe();
  const { data, isLoading } = useLibrary({ search: debounced || undefined, page, page_size: 30 });
  const canEdit = Boolean(me?.can_export);
  const root = data?.items[0]?.abs_dir.replace(/\/[^/]+\/[^/]+$/, '');

  return (
    <div className="space-y-6">
      <PageHeader
        title="Библиотека"
        subtitle={`Сохранённые посты, медиа, расшифровки и анализы · ${formatNumber(data?.total ?? 0)}`}
      />

      <div className="rounded-control border border-border bg-surface px-4 py-3 text-[12.5px] leading-relaxed text-dim">
        <BookMarked className="mr-1.5 inline h-4 w-4 align-[-3px] text-accent" />
        Каждый материал — отдельная папка: оригинал медиа, <code>message.md</code>, <code>transcript.txt</code>,{' '}
        <code>analysis-*.md</code> и <code>meta.json</code>. Общий список — <code>index.json</code>.
        {root ? (
          <>
            {' '}
            Папка на сервере: <code className="break-all">{root}</code> — её удобно отдавать Claude Code.
          </>
        ) : null}
        <span className="block text-muted">
          Сохранить пост: откройте чат и нажмите <BookMarked className="inline h-3 w-3" /> у сообщения.
        </span>
      </div>

      <TextField
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
        placeholder="Поиск по названию и заметкам"
        leading={<Search className="h-3.5 w-3.5" />}
      />

      {isLoading ? (
        <SkeletonRows rows={5} />
      ) : (data?.items.length ?? 0) === 0 ? (
        <EmptyState
          title={debounced ? 'Ничего не найдено' : 'Библиотека пуста'}
          description={
            debounced
              ? 'Измените запрос.'
              : 'Сохраняйте отдельные посты, видео и голосовые из ленты чата — они появятся здесь вместе с расшифровкой.'
          }
        />
      ) : (
        <div className="divide-y divide-border border-y border-border">
          {data?.items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              canEdit={canEdit}
              onEdit={() => setEditing(item)}
              onAnalyze={() =>
                setAnalyzeTarget({
                  chatId: item.chat_id,
                  messageIds: [item.message_id],
                  mediaId: item.media_id,
                  title: item.title,
                })
              }
            />
          ))}
        </div>
      )}

      {(data?.pages ?? 0) > 1 ? (
        <Pagination page={data?.page ?? page} pages={data?.pages ?? 1} total={data?.total ?? 0} unitLabel="материалов" onPage={setPage} />
      ) : null}

      <EditDialog item={editing} onClose={() => setEditing(null)} />
      <AnalyzeDialog target={analyzeTarget} onClose={() => setAnalyzeTarget(null)} />
    </div>
  );
}
