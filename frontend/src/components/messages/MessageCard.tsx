import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  BookmarkPlus,
  Check,
  Copy,
  CornerUpRight,
  Download,
  ExternalLink,
  Eye,
  FileDown,
  Loader2,
  Paperclip,
  Pencil,
  Sparkles,
} from 'lucide-react';
import * as api from '../../api/client';
import type { Chat, MessageFile, MessageRow } from '../../api/types';
import { cn } from '../../lib/cn';
import { formatBytes, formatDate, formatDuration, formatNumber } from '../../lib/format';
import { MESSAGE_MEDIA_TYPE_LABEL } from '../../lib/labels';
import { toast } from '../../store/ui';
import { Avatar } from '../ui/Avatar';
import { Badge } from '../ui/Badge';
import { IconButton } from '../ui/Button';
import type { AnalyzeTarget } from './AnalyzeDialog';
import { Linkified } from './Linkified';
import { TranscriptBlock } from './TranscriptBlock';

const IMAGE_KINDS = new Set(['photo', 'sticker']);
const SPEECH_KINDS = new Set(['voice', 'video_note', 'audio', 'video']);
const COLLAPSE_AT = 700;

export function telegramLink(chat: Chat | undefined, message: MessageRow): string | null {
  if (!chat) return null;
  if (chat.username) return `https://t.me/${chat.username}/${message.tg_message_id}`;
  const raw = String(Math.abs(chat.tg_chat_id));
  if (raw.startsWith('100') && (chat.kind === 'channel' || chat.kind === 'supergroup')) {
    return `https://t.me/c/${raw.slice(3)}/${message.tg_message_id}`;
  }
  return null;
}

export function MediaView({ file, message }: { file: MessageFile; message: MessageRow }) {
  const [broken, setBroken] = useState(false);
  if (file.status !== 'done' || broken) return null;
  const src = api.fileDownloadUrl(file.id);

  if (IMAGE_KINDS.has(file.kind)) {
    return (
      <a href={src} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-control border border-border hover:border-border-strong">
        <img
          src={api.fileThumbUrl(file.id)}
          alt={file.file_name ?? ''}
          loading="lazy"
          onError={() => setBroken(true)}
          className={cn('object-cover', file.kind === 'sticker' ? 'h-28 w-28 object-contain' : 'max-h-72 max-w-[360px]')}
        />
      </a>
    );
  }
  if (file.kind === 'voice' || file.kind === 'audio') {
    return (
      <div className="flex min-w-[280px] max-w-[420px] items-center gap-2">
        <audio controls preload="none" src={src} className="h-9 w-full" onError={() => setBroken(true)} />
        {file.duration ? <span className="tnum shrink-0 text-[11.5px] text-muted">{formatDuration(file.duration)}</span> : null}
      </div>
    );
  }
  if (file.kind === 'video_note') {
    return (
      <video
        controls
        preload="metadata"
        src={src}
        className="h-48 w-48 rounded-full border border-border bg-black object-cover"
        onError={() => setBroken(true)}
      />
    );
  }
  if (file.kind === 'video' || file.kind === 'animation') {
    return (
      <video
        controls
        preload="metadata"
        src={src}
        muted={file.kind === 'animation'}
        loop={file.kind === 'animation'}
        className="max-h-80 max-w-[480px] rounded-control border border-border bg-black"
        onError={() => setBroken(true)}
        aria-label={`Видео сообщения #${message.tg_message_id}`}
      />
    );
  }
  return null;
}

export function MessageCard({
  message,
  chat,
  canEdit,
  highlighted,
  selectable,
  selected,
  onToggleSelect,
  onAnalyze,
  onSave,
}: {
  message: MessageRow;
  chat: Chat | undefined;
  canEdit: boolean;
  highlighted?: boolean;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  onAnalyze: (target: AnalyzeTarget) => void;
  onSave: (message: MessageRow, file?: MessageFile) => void;
}) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState<number | null>(null);

  const author = message.post_author || message.sender_name || chat?.title || 'Без отправителя';
  const text = message.text ?? '';
  const long = text.length > COLLAPSE_AT;
  const shown = long && !expanded ? `${text.slice(0, COLLAPSE_AT).trimEnd()}…` : text;
  const link = telegramLink(chat, message);
  const media = message.files.filter((file) => file.kind !== 'thumb');

  const copy = async () => {
    const transcripts = media.map((f) => f.transcript?.text).filter(Boolean).join('\n\n');
    await navigator.clipboard.writeText([text, transcripts].filter(Boolean).join('\n\n'));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const fetchFile = async (file: MessageFile) => {
    setDownloading(file.id);
    try {
      await api.downloadMediaNow(message.chat_id, file.id);
      void queryClient.invalidateQueries({ queryKey: ['messages', message.chat_id] });
      toast.success('Файл скачан', file.file_name ?? undefined);
    } catch (err) {
      toast.error('Не удалось скачать файл', api.errorMessage(err));
    } finally {
      setDownloading(null);
    }
  };

  const title = text.split('\n')[0]?.slice(0, 80) || `Сообщение #${message.tg_message_id}`;

  return (
    <article
      className={cn(
        'group relative flex gap-3 rounded-control px-2 py-3 transition-colors duration-300',
        highlighted && 'animate-fade-in bg-accent-soft/60',
        selected && 'bg-accent-soft/40',
      )}
    >
      {selectable ? (
        <input
          type="checkbox"
          checked={Boolean(selected)}
          onChange={onToggleSelect}
          aria-label={`Выбрать сообщение #${message.tg_message_id}`}
          className="mt-1.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
        />
      ) : null}
      <Avatar name={author} seed={message.sender_id ?? chat?.id ?? message.id} size={30} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 pr-36">
          <span className="text-[13px] font-medium text-text">{author}</span>
          <span className="tnum text-[11.5px] text-muted">{formatDate(message.date)}</span>
          {message.media_type && message.media_type !== 'none' ? (
            <Badge tone="accent">{MESSAGE_MEDIA_TYPE_LABEL[message.media_type] ?? message.media_type}</Badge>
          ) : null}
          {message.is_service ? <Badge>служебное</Badge> : null}
          {message.edit_date ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted" title={`Изменено ${formatDate(message.edit_date)}`}>
              <Pencil className="h-3 w-3" aria-hidden /> изменено
            </span>
          ) : null}
          {message.views !== null ? (
            <span className="tnum inline-flex items-center gap-1 text-[11.5px] text-muted">
              <Eye className="h-3 w-3" aria-hidden /> {formatNumber(message.views)}
            </span>
          ) : null}
          <span className="tnum font-mono text-[11px] text-muted/70">#{message.tg_message_id}</span>
        </div>

        {message.fwd_from_name ? (
          <p className="mt-0.5 flex items-center gap-1 text-[12px] text-muted">
            <CornerUpRight className="h-3 w-3" aria-hidden /> Переслано из {message.fwd_from_name}
          </p>
        ) : null}

        {text ? (
          <div className="mt-1 whitespace-pre-line break-words text-[13.5px] leading-relaxed text-dim">
            <Linkified text={shown} />
            {long ? (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="ml-1 text-[12.5px] font-medium text-accent hover:underline"
              >
                {expanded ? 'Свернуть' : 'Показать полностью'}
              </button>
            ) : null}
          </div>
        ) : null}

        {media.some((f) => f.status === 'done' && f.kind !== 'document') ? (
          <div className="mt-2 flex flex-wrap items-start gap-2">
            {media.map((file) => (
              <MediaView key={`view-${file.id}`} file={file} message={message} />
            ))}
          </div>
        ) : null}

        {media
          .filter((file) => SPEECH_KINDS.has(file.kind))
          .map((file) => (
            <TranscriptBlock
              key={`tr-${file.id}`}
              chatId={message.chat_id}
              messageId={message.id}
              file={file}
              canEdit={canEdit}
              onPolish={() =>
                onAnalyze({
                  chatId: message.chat_id,
                  messageIds: [message.id],
                  mediaId: file.id,
                  title: `Вычитка расшифровки · ${title}`,
                  task: 'transcript_polish',
                })
              }
            />
          ))}

        {media.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {media.map((file) => {
              const done = file.status === 'done';
              const body = (
                <>
                  <Paperclip className="h-3 w-3 shrink-0" aria-hidden />
                  <span className="max-w-[240px] truncate">{file.file_name ?? file.kind}</span>
                  {file.size ? <span className="tnum text-muted">{formatBytes(file.size)}</span> : null}
                </>
              );
              return done ? (
                <a
                  key={file.id}
                  href={api.fileDownloadUrl(file.id)}
                  download
                  className="inline-flex items-center gap-1.5 rounded-control border border-border px-2 py-1 font-mono text-[11.5px] text-dim transition-colors duration-120 hover:border-accent/45 hover:text-accent"
                >
                  {body}
                  <FileDown className="h-3 w-3 shrink-0" aria-hidden />
                </a>
              ) : (
                <span
                  key={file.id}
                  className="inline-flex items-center gap-1.5 rounded-control border border-dashed border-border px-2 py-1 font-mono text-[11.5px] text-muted"
                >
                  {body}
                  {canEdit ? (
                    <button
                      type="button"
                      onClick={() => void fetchFile(file)}
                      disabled={downloading !== null}
                      className="ml-1 inline-flex items-center gap-1 font-sans text-accent hover:underline disabled:opacity-50"
                    >
                      {downloading === file.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                      скачать
                    </button>
                  ) : (
                    <span className="font-sans">не скачан</span>
                  )}
                </span>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* hover actions */}
      <div className="absolute right-1 top-2 flex items-center gap-0.5 rounded-control bg-bg/90 opacity-0 shadow-sm backdrop-blur transition-opacity duration-120 focus-within:opacity-100 group-hover:opacity-100">
        <IconButton label={copied ? 'Скопировано' : 'Копировать текст'} size="sm" onClick={() => void copy()}>
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
        </IconButton>
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noreferrer"
            aria-label="Открыть в Telegram"
            title="Открыть в Telegram"
            className="flex h-8 w-8 items-center justify-center rounded-control text-dim hover:bg-veil hover:text-text"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
        {canEdit ? (
          <>
            <IconButton label="Сохранить в библиотеку" size="sm" onClick={() => onSave(message, media.length === 1 ? media[0] : undefined)}>
              <BookmarkPlus className="h-3.5 w-3.5" />
            </IconButton>
            <IconButton
              label="Анализ с Claude"
              size="sm"
              onClick={() => onAnalyze({ chatId: message.chat_id, messageIds: [message.id], title })}
            >
              <Sparkles className="h-3.5 w-3.5 text-accent" />
            </IconButton>
          </>
        ) : null}
      </div>
    </article>
  );
}
