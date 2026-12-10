import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AudioLines, Check, Copy, Loader2, RotateCcw, Sparkles, TriangleAlert } from 'lucide-react';
import * as api from '../../api/client';
import type { MessageFile } from '../../api/types';
import { toast } from '../../store/ui';
import { IconButton } from '../ui/Button';

const SPEECH = new Set(['voice', 'video_note']);

/**
 * Speech recognised from a voice / round-video / video file.
 * States: waiting for the worker → processing → text (with copy, retry and
 * "proofread with Claude"), or an error with a retry.
 */
export function TranscriptBlock({
  chatId,
  messageId,
  file,
  canEdit,
  onPolish,
}: {
  chatId: number;
  messageId: number;
  file: MessageFile;
  canEdit: boolean;
  onPolish?: () => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const t = file.transcript;
  const downloaded = file.status === 'done';

  const requeue = async () => {
    setBusy(true);
    try {
      await api.transcribeMedia(chatId, file.id);
      toast.info('Отправлено на распознавание', 'Расшифровка появится здесь автоматически.');
      void queryClient.invalidateQueries({ queryKey: ['messages', chatId] });
    } catch (err) {
      toast.error('Не удалось поставить в очередь', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!t?.text) return;
    await navigator.clipboard.writeText(t.text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  // Nothing yet: speech is picked up automatically once downloaded.
  if (!t) {
    if (SPEECH.has(file.kind) && downloaded) {
      return (
        <p className="mt-2 flex items-center gap-2 text-[12px] text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> В очереди на распознавание…
        </p>
      );
    }
    if (!canEdit) return null;
    return (
      <button
        type="button"
        onClick={() => void requeue()}
        disabled={busy}
        className="mt-2 inline-flex items-center gap-1.5 rounded-control border border-dashed border-border-strong px-2.5 py-1 text-[12px] text-dim transition-colors hover:border-accent/50 hover:text-accent disabled:opacity-50"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <AudioLines className="h-3.5 w-3.5" />}
        {downloaded ? 'Распознать речь' : 'Скачать и распознать речь'}
      </button>
    );
  }

  if (t.status === 'queued' || t.status === 'processing') {
    return (
      <p className="mt-2 flex items-center gap-2 text-[12px] text-muted">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
        {t.status === 'processing' ? 'Распознаётся на GPU…' : 'В очереди на распознавание…'}
      </p>
    );
  }

  if (t.status === 'failed') {
    return (
      <div className="mt-2 flex items-center gap-2 text-[12px] text-danger">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">Не удалось распознать: {t.error ?? 'ошибка'}</span>
        {canEdit ? (
          <IconButton label="Повторить" size="sm" loading={busy} onClick={() => void requeue()}>
            <RotateCcw className="h-3.5 w-3.5" />
          </IconButton>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-2 rounded-control border border-border bg-surface-2/60 px-3 py-2">
      <div className="mb-1 flex items-center gap-2 text-[11px] uppercase tracking-[0.05em] text-muted">
        <AudioLines className="h-3 w-3" aria-hidden />
        <span>Расшифровка</span>
        {t.language ? <span className="normal-case tracking-normal">· {t.language}</span> : null}
        {t.polished ? (
          <span className="inline-flex items-center gap-1 normal-case tracking-normal text-accent">
            <Sparkles className="h-3 w-3" aria-hidden /> вычитано Claude
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-0.5 normal-case tracking-normal">
          <IconButton label={copied ? 'Скопировано' : 'Копировать текст'} size="sm" onClick={() => void copy()}>
            {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          </IconButton>
          {canEdit && onPolish ? (
            <IconButton label="Вычитать с Claude (исправить ошибки распознавания)" size="sm" onClick={onPolish}>
              <Sparkles className="h-3.5 w-3.5" />
            </IconButton>
          ) : null}
          {canEdit ? (
            <IconButton label="Распознать заново" size="sm" loading={busy} onClick={() => void requeue()}>
              <RotateCcw className="h-3.5 w-3.5" />
            </IconButton>
          ) : null}
        </span>
      </div>
      <p className="whitespace-pre-line break-words text-[13px] leading-relaxed text-text" data-message={messageId}>
        {t.text || <span className="text-muted">Речь не обнаружена.</span>}
      </p>
    </div>
  );
}
