import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Sparkles } from 'lucide-react';
import * as api from '../../api/client';
import type { ClaudeSettingsPatch, Effort } from '../../api/types';
import { qk, useClaudeSettings } from '../../hooks/queries';
import { toast } from '../../store/ui';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { SelectField, Slider, TextArea, TextField, Toggle } from '../ui/Field';
import { Section } from '../ui/Card';
import { Skeleton } from '../ui/Skeleton';

const EFFORT_HINT: Record<Effort, string> = {
  low: 'быстро и дёшево — короткие выжимки',
  medium: 'баланс для простых задач',
  high: 'глубокий разбор (рекомендуется)',
  xhigh: 'очень глубоко — сложные материалы',
  max: 'максимум качества, дольше и дороже',
};

/** Admin-only: model, effort, limits, extra instructions and the API key. */
export function ClaudeSettingsSection() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useClaudeSettings();
  const [draft, setDraft] = useState<ClaudeSettingsPatch>({});
  const [apiKey, setApiKey] = useState('');

  useEffect(() => {
    if (!data) return;
    setDraft({
      enabled: data.enabled,
      model: data.model,
      effort: data.effort,
      max_tokens: data.max_tokens,
      fallbacks: data.fallbacks,
      include_images: data.include_images,
      video_frames: data.video_frames,
      system_extra: data.system_extra ?? '',
    });
  }, [data]);

  const save = useMutation({
    mutationFn: (patch: ClaudeSettingsPatch) => api.updateClaudeSettings(patch),
    onSuccess: (next) => {
      queryClient.setQueryData(qk.claude, next);
      setApiKey('');
      toast.success('Настройки Claude сохранены');
    },
    onError: (err) => toast.error('Не удалось сохранить', api.errorMessage(err)),
  });

  const set = <K extends keyof ClaudeSettingsPatch>(key: K, value: ClaudeSettingsPatch[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  return (
    <Section
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-accent" /> Claude
        </span>
      }
      description="Анализ постов, выжимки, вычитка расшифровок. Модель и усилие можно поменять и при каждом запросе."
      action={
        data ? (
          data.api_key_set ? (
            <Badge tone="success">
              ключ {data.api_key_source === 'env' ? 'из окружения' : 'задан'} · {data.api_key_masked}
            </Badge>
          ) : (
            <Badge tone="warning">ключ не задан</Badge>
          )
        ) : null
      }
    >
      {isLoading || !data ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div className="space-y-5">
          <Toggle
            checked={Boolean(draft.enabled)}
            onChange={(v) => set('enabled', v)}
            label="Интеграция включена"
            description="Редакторы и администраторы смогут запускать анализ"
          />
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField label="Модель по умолчанию" value={draft.model} onChange={(e) => set('model', e.target.value)}>
              {data.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Усилие (effort) по умолчанию"
              value={draft.effort}
              onChange={(e) => set('effort', e.target.value as Effort)}
              hint={draft.effort ? EFFORT_HINT[draft.effort] : undefined}
            >
              {data.efforts.map((e) => (
                <option key={e} value={e}>
                  {e}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <Slider
              label="Лимит ответа (max_tokens)"
              value={draft.max_tokens ?? 32000}
              min={4000}
              max={128000}
              step={4000}
              onChange={(v) => set('max_tokens', v)}
              format={(v) => `${Math.round(v / 1000)}K`}
            />
            <Slider
              label="Кадров из видео для Claude"
              value={draft.video_frames ?? 6}
              min={0}
              max={12}
              step={1}
              onChange={(v) => set('video_frames', v)}
              format={(v) => (v === 0 ? 'не отправлять' : String(v))}
            />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <Toggle
              checked={Boolean(draft.include_images)}
              onChange={(v) => set('include_images', v)}
              label="Отправлять фото и кадры"
              description="Claude видит изображения поста"
            />
            <Toggle
              checked={Boolean(draft.fallbacks)}
              onChange={(v) => set('fallbacks', v)}
              label="Резервная модель при отказе"
              description="Если модель отклонит запрос, его повторит другая"
            />
          </div>
          <TextArea
            label="Дополнительные инструкции для Claude"
            placeholder="Например: канал о криптотрейдинге, сохраняй тикеры как есть, валюта — USDT"
            value={draft.system_extra ?? ''}
            onChange={(e) => set('system_extra', e.target.value)}
          />
          <TextField
            label="API-ключ Anthropic"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={data.api_key_set ? 'задан — введите новый, чтобы заменить' : 'sk-ant-…'}
            leading={<KeyRound className="h-3.5 w-3.5" />}
            hint="Хранится в базе в зашифрованном виде. Можно задать и переменной TGV_ANTHROPIC_API_KEY."
            autoComplete="off"
          />
          <div className="flex gap-2">
            <Button
              variant="primary"
              loading={save.isPending}
              onClick={() => save.mutate({ ...draft, ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}) })}
            >
              Сохранить
            </Button>
            {data.api_key_source === 'settings' ? (
              <Button variant="ghost" onClick={() => save.mutate({ api_key: '' })}>
                Удалить сохранённый ключ
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </Section>
  );
}
