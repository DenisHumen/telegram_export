import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  BookmarkPlus,
  Check,
  Copy,
  CornerUpRight,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Loader2,
  Sparkles,
} from 'lucide-react';
import * as api from '../../api/client';
import type { Chat, ListMessagesParams, MessageFile, MessageRow } from '../../api/types';
import { cn } from '../../lib/cn';
import { formatBytes, formatNumber, hueFor } from '../../lib/format';
import { toast } from '../../store/ui';
import { Avatar } from '../ui/Avatar';
import { IconButton } from '../ui/Button';
import type { AnalyzeTarget } from './AnalyzeDialog';
import { Linkified } from './Linkified';
import { MediaView, telegramLink } from './MessageCard';
import { TranscriptBlock } from './TranscriptBlock';

const PAGE = 40;
const COLLAPSE_AT = 1200;
const VISUAL = new Set(['photo', 'video', 'animation', 'sticker']);
const SPEECH = new Set(['voice', 'video_note', 'audio', 'video']);

const dayFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' });
const dayYearFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });

function dayLabel(date: Date): string {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const that = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (that === today) return 'Сегодня';
  if (today - that === 86_400_000) return 'Вчера';
  return date.getFullYear() === now.getFullYear() ? dayFmt.format(date) : dayYearFmt.format(date);
}

/** Consecutive messages of one album render as a single bubble. */
interface Group {
  key: string;
  messages: MessageRow[];
  date: Date;
}

function groupAlbums(items: MessageRow[]): Group[] {
  const groups: Group[] = [];
  for (const message of items) {
    const last = groups[groups.length - 1];
    if (message.grouped_id && last && last.messages[0].grouped_id === message.grouped_id) {
      last.messages.push(message);
    } else {
      groups.push({ key: String(message.id), messages: [message], date: new Date(message.date) });
    }
  }
  return groups;
}

function senderColor(seed: number | string): string {
  return `hsl(${hueFor(seed) % 360} 55% 62%)`;
}

/* ------------------------------------------------------------------ bubble */

function FileChip({ file, chatId, canEdit }: { file: MessageFile; chatId: number; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const done = file.status === 'done';
  const fetchFile = async () => {
    setBusy(true);
    try {
      await api.downloadMediaNow(chatId, file.id);
      void queryClient.invalidateQueries({ queryKey: ['messages', chatId] });
    } catch (err) {
      toast.error('Не удалось скачать файл', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2.5 py-1">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent/90 text-white">
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : done ? <FileText className="h-4 w-4" /> : <Download className="h-4 w-4" />}
      </span>
      <div className="min-w-0 flex-1">
        {done ? (
          <a href={api.fileDownloadUrl(file.id)} download className="block truncate text-[13px] font-medium text-text hover:text-accent">
            {file.file_name ?? file.kind}
          </a>
        ) : canEdit ? (
          <button type="button" onClick={() => void fetchFile()} className="block max-w-full truncate text-left text-[13px] font-medium text-text hover:text-accent">
            {file.file_name ?? file.kind}
          </button>
        ) : (
          <span className="block truncate text-[13px] text-text">{file.file_name ?? file.kind}</span>
        )}
        <span className="text-[11.5px] text-muted">
          {file.size ? formatBytes(file.size) : ''}
          {!done ? (file.status === 'evicted' ? ' · очищен, нажмите чтобы скачать' : ' · не скачан') : ''}
        </span>
      </div>
    </div>
  );
}

function AlbumGrid({ files, message }: { files: MessageFile[]; message: MessageRow }) {
  if (files.length === 1) {
    return (
      <div className="tg-media overflow-hidden">
        <MediaView file={files[0]} message={message} />
      </div>
    );
  }
  return (
    <div className={cn('grid gap-0.5 overflow-hidden', files.length === 2 ? 'grid-cols-2' : 'grid-cols-3')}>
      {files.map((file) => (
        <a key={file.id} href={api.fileDownloadUrl(file.id)} target="_blank" rel="noreferrer" className="block aspect-square overflow-hidden bg-black/20">
          <img src={api.fileThumbUrl(file.id)} alt="" loading="lazy" className="h-full w-full object-cover" />
        </a>
      ))}
    </div>
  );
}

function Bubble({
  group,
  chat,
  canEdit,
  showSender,
  highlighted,
  selectable,
  selected,
  onToggleSelect,
  onAnalyze,
  onSave,
}: {
  group: Group;
  chat: Chat | undefined;
  canEdit: boolean;
  showSender: boolean;
  highlighted: boolean;
  selectable: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onAnalyze: (target: AnalyzeTarget) => void;
  onSave: (message: MessageRow, file?: MessageFile) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const head = group.messages[0];
  const textMessage = group.messages.find((m) => m.text) ?? head;
  const text = textMessage.text ?? '';
  const files = group.messages.flatMap((m) => m.files.filter((f) => f.kind !== 'thumb'));
  const visual = files.filter((f) => VISUAL.has(f.kind) && f.status === 'done' && f.kind !== 'video');
  const videos = files.filter((f) => (f.kind === 'video' || f.kind === 'video_note') && f.status === 'done');
  const audio = files.filter((f) => (f.kind === 'voice' || f.kind === 'audio') && f.status === 'done');
  const others = files.filter((f) => !visual.includes(f) && !videos.includes(f) && !audio.includes(f));
  const speech = files.filter((f) => SPEECH.has(f.kind));
  const long = text.length > COLLAPSE_AT;
  const shown = long && !expanded ? `${text.slice(0, COLLAPSE_AT).trimEnd()}…` : text;
  const link = telegramLink(chat, head);
  const author = head.post_author || head.sender_name || chat?.title || '';
  const isVideoNoteOnly = files.length === 1 && files[0].kind === 'video_note' && !text;
  const title = text.split('\n')[0]?.slice(0, 80) || `Сообщение #${head.tg_message_id}`;
  const ids = group.messages.map((m) => m.id);

  const copy = async () => {
    const transcripts = speech.map((f) => f.transcript?.text).filter(Boolean).join('\n\n');
    await navigator.clipboard.writeText([text, transcripts].filter(Boolean).join('\n\n'));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const footer = (
    <span className="tg-meta float-right ml-3 mt-1.5 flex select-none items-center gap-1.5 text-[11px] text-muted">
      {chat?.kind === 'channel' && head.post_author ? <span className="max-w-[140px] truncate">{head.post_author},</span> : null}
      {head.edit_date ? <span>изменено</span> : null}
      {head.views !== null ? (
        <span className="tnum inline-flex items-center gap-0.5">
          <Eye className="h-3 w-3" /> {formatNumber(head.views)}
        </span>
      ) : null}
      <span className="tnum">{timeFmt.format(group.date)}</span>
    </span>
  );

  return (
    <div className={cn('group/msg relative flex items-end gap-2 px-2 py-[3px]', selected && 'rounded-[14px] bg-accent-soft/40')}>
      {selectable ? (
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelect}
          aria-label={`Выбрать сообщение #${head.tg_message_id}`}
          className="mb-3 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
        />
      ) : null}
      {chat?.kind === 'channel' ? null : showSender ? (
        <Avatar name={author} seed={head.sender_id ?? chat?.id ?? head.id} size={34} className="mb-0.5 shrink-0" />
      ) : (
        <span className="w-[34px] shrink-0" />
      )}

      <div
        className={cn(
          isVideoNoteOnly ? '' : 'tg-bubble',
          'relative min-w-[120px] max-w-[min(560px,86%)] overflow-hidden',
          highlighted && 'tg-bubble-fresh',
        )}
      >
        {isVideoNoteOnly ? (
          <>
            <MediaView file={files[0]} message={head} />
            <div className="mt-1 flex justify-end">{footer}</div>
            <TranscriptBlock chatId={head.chat_id} messageId={head.id} file={files[0]} canEdit={canEdit} />
          </>
        ) : (
          <>
            {visual.length ? <AlbumGrid files={visual} message={head} /> : null}
            {videos.map((file) => (
              <div key={file.id} className={cn(file.kind === 'video_note' ? 'flex justify-center p-2' : 'tg-media')}>
                <MediaView file={file} message={head} />
              </div>
            ))}
            <div className="px-3 pb-1.5 pt-1.5">
              {showSender && chat?.kind !== 'channel' ? (
                <p className="mb-0.5 text-[13px] font-medium" style={{ color: senderColor(head.sender_id ?? head.id) }}>
                  {author}
                </p>
              ) : null}
              {head.fwd_from_name ? (
                <p className="mb-1 flex items-center gap-1 text-[12px] text-accent">
                  <CornerUpRight className="h-3 w-3" /> Переслано от {head.fwd_from_name}
                </p>
              ) : null}
              {audio.map((file) => (
                <div key={file.id} className="py-1">
                  <MediaView file={file} message={head} />
                </div>
              ))}
              {others.map((file) => (
                <FileChip key={file.id} file={file} chatId={head.chat_id} canEdit={canEdit} />
              ))}
              {speech.map((file) => (
                <TranscriptBlock
                  key={`tr-${file.id}`}
                  chatId={head.chat_id}
                  messageId={head.id}
                  file={file}
                  canEdit={canEdit}
                  onPolish={() =>
                    onAnalyze({
                      chatId: head.chat_id,
                      messageIds: [head.id],
                      mediaId: file.id,
                      title: `Вычитка расшифровки · ${title}`,
                      task: 'transcript_polish',
                    })
                  }
                />
              ))}
              {text ? (
                <div className="whitespace-pre-line break-words text-[14px] leading-[1.45] text-text">
                  <Linkified text={shown} />
                  {long ? (
                    <button type="button" onClick={() => setExpanded((v) => !v)} className="ml-1 text-[13px] font-medium text-accent hover:underline">
                      {expanded ? 'Свернуть' : 'Показать полностью'}
                    </button>
                  ) : null}
                  {footer}
                </div>
              ) : (
                <div className="flex justify-end">{footer}</div>
              )}
              <div className="clear-both" />
            </div>
          </>
        )}
      </div>

      {/* actions on hover, next to the bubble like Telegram's quick actions */}
      <div className="mb-1 flex flex-col gap-0.5 opacity-0 transition-opacity duration-120 focus-within:opacity-100 group-hover/msg:opacity-100">
        <IconButton label={copied ? 'Скопировано' : 'Копировать текст'} size="sm" onClick={() => void copy()}>
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
        </IconButton>
        {link ? (
          <a href={link} target="_blank" rel="noreferrer" title="Открыть в Telegram" aria-label="Открыть в Telegram" className="flex h-8 w-8 items-center justify-center rounded-control text-dim hover:bg-veil hover:text-text">
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
        {canEdit ? (
          <>
            <IconButton label="Сохранить в библиотеку" size="sm" onClick={() => onSave(head, files.length === 1 ? files[0] : undefined)}>
              <BookmarkPlus className="h-3.5 w-3.5" />
            </IconButton>
            <IconButton label="Анализ с Claude" size="sm" onClick={() => onAnalyze({ chatId: head.chat_id, messageIds: ids, title })}>
              <Sparkles className="h-3.5 w-3.5 text-accent" />
            </IconButton>
          </>
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------- feed */

export function TelegramFeed({
  chat,
  params,
  canEdit,
  selectable,
  selected,
  onToggleSelect,
  onAnalyze,
  onSave,
  emptyText,
}: {
  chat: Chat | undefined;
  params: Omit<ListMessagesParams, 'page' | 'page_size' | 'order' | 'sort'>;
  canEdit: boolean;
  selectable: boolean;
  selected: Set<number>;
  onToggleSelect: (ids: number[]) => void;
  onAnalyze: (target: AnalyzeTarget) => void;
  onSave: (message: MessageRow, file?: MessageFile) => void;
  emptyText: string;
}) {
  const chatId = chat?.id ?? null;
  const scrollRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const stickToBottom = useRef(true);
  const lastNewest = useRef<number | null>(null);
  const [unseen, setUnseen] = useState(0);
  // Telegram history beyond the local archive: loaded on demand.
  const [remote, setRemote] = useState<'idle' | 'loading' | 'exhausted' | 'error'>('idle');
  const remoteBusy = useRef(false);
  const filtered = Boolean(params.search || params.media_type || params.date_from || params.date_to);
  const [atBottom, setAtBottom] = useState(true);
  const [fresh, setFresh] = useState<Set<number>>(new Set());

  const query = useInfiniteQuery({
    queryKey: ['messages', chatId ?? 0, 'feed', params],
    queryFn: ({ pageParam }) =>
      api.listMessages(chatId as number, { ...params, sort: 'date', order: 'desc', page: pageParam, page_size: PAGE }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < last.pages ? last.page + 1 : undefined),
    enabled: chatId !== null,
  });

  // Oldest at the top, newest at the bottom — like Telegram.
  const items = useMemo(() => {
    const seen = new Set<number>();
    const list: MessageRow[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        list.push(item);
      }
    }
    return list.reverse();
  }, [query.data]);
  const groups = useMemo(() => groupAlbums(items), [items]);
  const total = query.data?.pages[0]?.total ?? 0;

  // Reset when the chat or the filters change.
  useEffect(() => {
    stickToBottom.current = true;
    lastNewest.current = null;
    setUnseen(0);
    setRemote('idle');
  }, [chatId, params]);

  const loadRemote = async () => {
    const box = scrollRef.current;
    if (!box || chatId === null || remoteBusy.current) return;
    remoteBusy.current = true;
    setRemote('loading');
    try {
      const result = await api.loadOlderHistory(chatId, 100);
      anchor.current = { height: box.scrollHeight, top: box.scrollTop };
      await query.refetch();
      setRemote(result.exhausted || result.fetched === 0 ? 'exhausted' : 'idle');
    } catch (err) {
      setRemote('error');
      toast.error('Не удалось загрузить историю', api.errorMessage(err));
    } finally {
      remoteBusy.current = false;
    }
  };

  // Keep the reading position when older messages are prepended, follow the
  // bottom when the user is there, otherwise count unseen new posts.
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box || items.length === 0) return;
    const newest = items[items.length - 1].tg_message_id;
    if (anchor.current) {
      box.scrollTop = anchor.current.top + (box.scrollHeight - anchor.current.height);
      anchor.current = null;
    } else if (stickToBottom.current) {
      box.scrollTop = box.scrollHeight;
    } else if (lastNewest.current !== null && newest !== lastNewest.current) {
      const added = items.filter((m) => m.tg_message_id > (lastNewest.current as number)).length;
      setUnseen((n) => n + Math.max(1, added));
    }
    if (lastNewest.current !== null && newest !== lastNewest.current) {
      const freshIds = new Set(items.filter((m) => m.tg_message_id > (lastNewest.current as number)).map((m) => m.id));
      setFresh(freshIds);
      window.setTimeout(() => setFresh(new Set()), 4000);
    }
    lastNewest.current = newest;
  }, [items]);

  // Load older messages when the top sentinel becomes visible.
  useEffect(() => {
    const box = scrollRef.current;
    const sentinel = topRef.current;
    if (!box || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting || items.length === 0 || query.isFetching) return;
        if (query.hasNextPage && !query.isFetchingNextPage) {
          anchor.current = { height: box.scrollHeight, top: box.scrollTop };
          void query.fetchNextPage();
        } else if (!query.hasNextPage && !filtered && remote === 'idle') {
          void loadRemote();
        }
      },
      { root: box, rootMargin: '400px 0px 0px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [query, items.length, remote, filtered]);

  const onScroll = () => {
    const box = scrollRef.current;
    if (!box) return;
    const bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    stickToBottom.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    if (bottom && unseen) setUnseen(0);
  };

  const jumpToBottom = () => {
    const box = scrollRef.current;
    if (!box) return;
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    stickToBottom.current = true;
    setAtBottom(true);
    setUnseen(0);
  };

  let lastDay = '';
  let lastSender: number | string | null = null;

  return (
    <div className="tg-wallpaper relative overflow-hidden rounded-card border border-border">
      <div ref={scrollRef} onScroll={onScroll} className="scroll-thin h-[calc(100vh-250px)] min-h-[420px] overflow-y-auto">
        <div className="mx-auto max-w-[760px] px-2 pb-4 pt-2">
          <div ref={topRef} className="h-1" />
          {query.isFetchingNextPage ? (
            <div className="flex justify-center py-3 text-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : remote === 'loading' ? (
            <div className="flex items-center justify-center gap-2 py-3 text-[12px] text-muted">
              <Loader2 className="h-4 w-4 animate-spin" /> Загружаю историю из Telegram…
            </div>
          ) : !query.hasNextPage && items.length > 0 ? (
            <div className="flex justify-center py-3">
              {remote === 'exhausted' ? (
                <span className="tg-service">Начало чата · {formatNumber(total)} сообщений</span>
              ) : filtered ? (
                <span className="text-[11.5px] text-muted">Найдено в архиве: {formatNumber(total)}</span>
              ) : (
                <button type="button" onClick={() => void loadRemote()} className="tg-service hover:text-accent">
                  {remote === 'error' ? 'Повторить загрузку истории' : 'Загрузить более ранние сообщения'}
                </button>
              )}
            </div>
          ) : null}

          {query.isLoading ? (
            <div className="flex h-[300px] items-center justify-center text-muted">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : items.length === 0 ? (
            <div className="flex h-[300px] items-center justify-center">
              <span className="tg-service">{emptyText}</span>
            </div>
          ) : (
            groups.map((group) => {
              const day = dayLabel(group.date);
              const showDay = day !== lastDay;
              lastDay = day;
              const head = group.messages[0];
              const senderKey = head.sender_id ?? head.post_author ?? 'channel';
              const showSender = showDay || senderKey !== lastSender || chat?.kind === 'channel';
              lastSender = senderKey;
              const groupIds = group.messages.map((m) => m.id);
              return (
                <div key={group.key}>
                  {showDay ? (
                    <div className="sticky top-2 z-10 flex justify-center py-2">
                      <span className="tg-service">{day}</span>
                    </div>
                  ) : null}
                  <Bubble
                    group={group}
                    chat={chat}
                    canEdit={canEdit}
                    showSender={showSender}
                    highlighted={groupIds.some((id) => fresh.has(id))}
                    selectable={selectable}
                    selected={groupIds.every((id) => selected.has(id))}
                    onToggleSelect={() => onToggleSelect(groupIds)}
                    onAnalyze={onAnalyze}
                    onSave={onSave}
                  />
                </div>
              );
            })
          )}
        </div>
      </div>

      {!atBottom || unseen ? (
        <button
          type="button"
          onClick={jumpToBottom}
          aria-label="К последним сообщениям"
          className="absolute bottom-4 right-4 flex h-10 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-[12.5px] text-text shadow-lg transition-colors hover:border-accent/50"
        >
          {unseen ? <span className="tnum rounded-full bg-accent px-1.5 text-[11px] text-white">{unseen}</span> : null}
          <ArrowDown className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
}
