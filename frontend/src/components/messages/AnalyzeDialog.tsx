import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Sparkles, Trash2 } from 'lucide-react';
import * as api from '../../api/client';
import type { AiAnalysis, AiTask, Effort } from '../../api/types';
import { useAnalyses, useClaudeSettings } from '../../hooks/queries';
import { formatDate, formatNumber } from '../../lib/format';
import { toast } from '../../store/ui';
import { Badge } from '../ui/Badge';
import { Button, IconButton } from '../ui/Button';
import { SelectField, TextArea } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Markdown } from './Markdown';

const EFFORT_LABEL: Record<Effort, string> = {
  low: 'low — быстро',
  medium: 'medium',
  high: 'high — глубоко',
  xhigh: 'xhigh — очень глубоко',
  max: 'max — максимум',
};

export interface AnalyzeTarget {
  chatId: number;
  messageIds: number[];
  mediaId?: number | null;
  title: string;
  task?: AiTask;
}

function AnalysisView({ analysis, onDelete }: { analysis: AiAnalysis; onDelete?: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-control border border-border bg-surface-2/50 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
        <Badge tone="accent">{analysis.task_label}</Badge>
        <span>{analysis.model}</span>
        {analysis.effort ? <span>· effort {analysis.effort}</span> : null}
        <span>· {formatDate(analysis.created_at)}</span>
        {analysis.input_tokens !== null ? (
          <span className="tnum">
            · {formatNumber(analysis.input_tokens)} → {formatNumber(analysis.output_tokens ?? 0)} ток.
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-0.5">
          {analysis.result ? (
            <IconButton
              label={copied ? 'Скопировано' : 'Копировать'}
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(analysis.result ?? '');
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
            </IconButton>
          ) : null}
          {onDelete ? (
            <IconButton label="Удалить анализ" size="sm" onClick={onDelete}>
              <Trash2 className="h-3.5 w-3.5" />
            </IconButton>
          ) : null}
        </span>
      </div>
      {analysis.prompt ? <p className="mb-2 text-[12.5px] italic text-dim">«{analysis.prompt}»</p> : null}
      {analysis.status === 'done' && analysis.result ? (
        <Markdown text={analysis.result} />
      ) : (
        <p className="text-[12.5px] text-danger">{analysis.error ?? 'Ошибка'}</p>
      )}
    </div>
  );
}

export function AnalyzeDialog({ target, onClose }: { target: AnalyzeTarget | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: settings } = useClaudeSettings(Boolean(target));
  const single = target && target.messageIds.length === 1 ? target.messageIds[0] : undefined;
  const { data: history } = useAnalyses(target ? target.chatId : null, single);

  const [task, setTask] = useState<AiTask>('analysis');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<Effort | ''>('');
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState<AiAnalysis | null>(null);

  useEffect(() => {
    if (!target) return;
    setTask(target.task ?? 'analysis');
    setPrompt('');
    setResult(null);
  }, [target]);

  const run = useMutation({
    mutationFn: () =>
      api.analyze({
        chat_id: target!.chatId,
        message_ids: target!.messageIds,
        media_id: target!.mediaId ?? undefined,
        task,
        prompt: prompt.trim() || undefined,
        model: model || undefined,
        effort: effort || undefined,
      }),
    onSuccess: (data) => {
      setResult(data);
      void queryClient.invalidateQueries({ queryKey: ['analyses', target!.chatId] });
      void queryClient.invalidateQueries({ queryKey: ['messages', target!.chatId] });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      if (data.status === 'failed') toast.error('Claude не справился', data.error ?? undefined);
      else if (task === 'transcript_polish') toast.success('Расшифровка вычитана', 'Исправленный текст сохранён.');
    },
    onError: (err) => toast.error('Ошибка запроса к Claude', api.errorMessage(err)),
  });

  const remove = async (id: number) => {
    await api.deleteAnalysis(id);
    if (result?.id === id) setResult(null);
    void queryClient.invalidateQueries({ queryKey: ['analyses', target!.chatId] });
  };

  const notConfigured = settings && (!settings.enabled || !settings.api_key_set);
  const previous = (history ?? []).filter((item) => item.id !== result?.id).slice(0, 10);

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-accent" aria-hidden /> Claude
        </span>
      }
      subtitle={target?.title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Закрыть
          </Button>
          <Button
            variant="primary"
            loading={run.isPending}
            disabled={Boolean(notConfigured) || (task === 'custom' && !prompt.trim())}
            icon={<Sparkles className="h-4 w-4" />}
            onClick={() => run.mutate()}
          >
            {run.isPending ? 'Claude думает…' : 'Запустить'}
          </Button>
        </>
      }
    >
      {notConfigured ? (
        <p className="mb-4 rounded-control bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
          Claude не настроен: администратор должен включить интеграцию и указать API-ключ в «Настройках».
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <SelectField label="Задача" value={task} onChange={(e) => setTask(e.target.value as AiTask)}>
          {(settings?.tasks ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </SelectField>
        <SelectField label="Модель" value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">По умолчанию ({settings?.model ?? '…'})</option>
          {(settings?.models ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </SelectField>
        <SelectField label="Усилие (effort)" value={effort} onChange={(e) => setEffort(e.target.value as Effort | '')}>
          <option value="">По умолчанию ({settings?.effort ?? '…'})</option>
          {(settings?.efforts ?? []).map((item) => (
            <option key={item} value={item}>
              {EFFORT_LABEL[item]}
            </option>
          ))}
        </SelectField>
      </div>
      <div className="mt-3">
        <TextArea
          label={task === 'custom' ? 'Ваш вопрос' : 'Дополнительные указания (необязательно)'}
          placeholder={
            task === 'custom'
              ? 'Например: какие активы упоминаются и с какими целями по цене?'
              : 'Например: сделай акцент на цифрах'
          }
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          className="min-h-[72px]"
        />
      </div>
      <p className="mt-2 text-[11.5px] text-muted">
        Claude получит текст{target && target.messageIds.length > 1 ? ` ${target.messageIds.length} сообщений` : ''},
        расшифровки речи, фото и кадры из видео. Результат сохраняется и попадает в библиотеку, если материал там.
      </p>

      {result ? (
        <div className="mt-5">
          <AnalysisView analysis={result} onDelete={() => void remove(result.id)} />
        </div>
      ) : null}

      {previous.length > 0 ? (
        <div className="mt-6">
          <h3 className="mb-2 text-[12.5px] font-medium text-dim">Ранее</h3>
          <div className="space-y-3">
            {previous.map((item) => (
              <AnalysisView key={item.id} analysis={item} onDelete={() => void remove(item.id)} />
            ))}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
