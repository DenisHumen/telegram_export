import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  Bar,
  BarChart,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip as ReTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowDownUp,
  ArrowLeft,
  BadgeCheck,
  BarChart3,
  Download,
  ListChecks,
  MessagesSquare,
  Pin,
  PinOff,
  Radio,
  Search,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { cn } from '../lib/cn';
import * as api from '../api/client';
import type { Chat, ListMessagesParams, MessageSortField, SortOrder } from '../api/types';
import { qk, useChat, useChatStats, useMe, useMessages } from '../hooks/queries';
import { usePinToggle } from '../hooks/usePinToggle';
import { toast } from '../store/ui';
import { useDebounce } from '../hooks/useDebounce';
import { chartSeries, useTokenColors } from '../store/theme';
import { CHAT_KIND_LABEL, CHAT_KIND_TONE, MESSAGE_MEDIA_TYPES, MESSAGE_MEDIA_TYPE_LABEL } from '../lib/labels';
import { formatBytes, formatDate, formatMonth, formatNumber, truncate } from '../lib/format';
import { PageHeader } from '../components/layout/PageHeader';
import { Avatar } from '../components/ui/Avatar';
import { Badge } from '../components/ui/Badge';
import { Button, IconButton } from '../components/ui/Button';
import { Section, SectionHeading } from '../components/ui/Card';
import { Segmented, SelectField, TextField } from '../components/ui/Field';
import { EmptyState, ErrorState } from '../components/ui/EmptyState';
import { Pagination } from '../components/ui/Pagination';
import { SkeletonRows } from '../components/ui/Skeleton';
import { StatTile } from '../components/ui/StatTile';
import { ExportConfigurator } from '../components/export/ExportConfigurator';
import { AnalyzeDialog, type AnalyzeTarget } from '../components/messages/AnalyzeDialog';
import { MessageCard } from '../components/messages/MessageCard';
import { TelegramFeed } from '../components/messages/TelegramFeed';
import { SaveDialog, type SaveTarget } from '../components/messages/SaveDialog';

export function ChatDetailPage() {
  const params = useParams<{ chatId: string }>();
  const chatId = params.chatId ? Number(params.chatId) : null;
  const tokens = useTokenColors();
  const series = useMemo(() => chartSeries(tokens), [tokens]);

  const [exportOpen, setExportOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [mediaType, setMediaType] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sort, setSort] = useState<MessageSortField>('date');
  const [order, setOrder] = useState<SortOrder>('desc');
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState<'feed' | 'stats'>('feed');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [analyzeTarget, setAnalyzeTarget] = useState<AnalyzeTarget | null>(null);
  const [saveTarget, setSaveTarget] = useState<SaveTarget | null>(null);
  const [freshIds, setFreshIds] = useState<Set<number>>(new Set());
  const seenIds = useRef<Set<number> | null>(null);

  const { data: me } = useMe();
  const editor = Boolean(me?.can_export);
  const queryClient = useQueryClient();
  const pinToggle = usePinToggle();
  const liveMutation = useMutation({
    mutationFn: (enabled: boolean) => api.setChatLive(chatId as number, enabled),
    onSuccess: (data: Chat) => {
      queryClient.setQueryData<Chat>(qk.chat(data.id), (prev) => (prev ? { ...prev, ...data } : data));
      void queryClient.invalidateQueries({ queryKey: qk.pins });
      toast.success(data.live_enabled ? 'Живая лента включена' : 'Живая лента выключена');
    },
    onError: (err) => toast.error('Не удалось переключить', api.errorMessage(err)),
  });

  const debouncedSearch = useDebounce(search, 300);
  const filtersActive = Boolean(debouncedSearch || mediaType || dateFrom || dateTo);
  const resetFilters = () => {
    setSearch('');
    setMediaType('');
    setDateFrom('');
    setDateTo('');
  };

  const { data: chat, isLoading: chatLoading, isError: chatError, error: chatErrorValue, refetch } = useChat(chatId);
  const { data: stats, isLoading: statsLoading } = useChatStats(chatId);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, mediaType, dateFrom, dateTo, sort, order]);

  const messageParams: ListMessagesParams = useMemo(
    () => ({
      search: debouncedSearch || undefined,
      media_type: mediaType || undefined,
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      sort,
      order,
      page,
      page_size: 50,
    }),
    [debouncedSearch, mediaType, dateFrom, dateTo, sort, order, page],
  );

  const { data: messages, isLoading: messagesLoading, isFetching } = useMessages(
    sort === 'date' ? null : chatId,
    messageParams,
  );
  const feedParams = useMemo(
    () => ({
      search: debouncedSearch || undefined,
      media_type: mediaType || undefined,
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
    }),
    [debouncedSearch, mediaType, dateFrom, dateTo],
  );

  // Briefly highlight messages that arrived through the live feed.
  useEffect(() => {
    seenIds.current = null;
  }, [chatId, messageParams]);
  useEffect(() => {
    if (!messages) return;
    const ids = messages.items.map((m) => m.id);
    if (seenIds.current === null) {
      seenIds.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seenIds.current!.has(id));
    ids.forEach((id) => seenIds.current!.add(id));
    if (fresh.length === 0) return;
    setFreshIds(new Set(fresh));
    const timer = window.setTimeout(() => setFreshIds(new Set()), 5000);
    return () => window.clearTimeout(timer);
  }, [messages]);

  const monthData = useMemo(
    () => (stats?.by_month ?? []).map((item) => ({ ...item, label: formatMonth(item.month) })),
    [stats],
  );

  const mediaData = useMemo(
    () =>
      Object.entries(stats?.by_media_type ?? {})
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => ({ key, name: MESSAGE_MEDIA_TYPE_LABEL[key] ?? key, value: count })),
    [stats],
  );

  const tooltipStyle = {
    background: tokens.surface,
    border: `1px solid ${tokens['border']}`,
    borderRadius: 10,
    fontSize: 12,
    color: tokens.text,
    padding: '6px 9px',
  };

  if (chatError) {
    return (
      <>
        <PageHeader title="Чат" subtitle="Не удалось загрузить" />
        <ErrorState description={api.errorMessage(chatErrorValue)} onRetry={() => void refetch()} />
      </>
    );
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title={chatLoading ? 'Загрузка…' : (chat?.title ?? 'Чат')}
        subtitle={
          chat
            ? [
                CHAT_KIND_LABEL[chat.kind],
                chat.username ? `@${chat.username}` : `id ${chat.tg_chat_id}`,
                chat.participants_count !== null ? `${formatNumber(chat.participants_count)} участников` : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : 'Статистика и сообщения'
        }
      >
        <Link to={chat ? `/accounts/${chat.account_id}/chats` : '/accounts'}>
          <IconButton label="Назад к списку чатов" size="sm">
            <ArrowLeft className="h-4 w-4" />
          </IconButton>
        </Link>
        {chat ? (
          <IconButton
            label={chat.pinned ? 'Открепить' : 'Закрепить в боковом меню'}
            size="sm"
            variant="secondary"
            onClick={() => pinToggle.mutate({ chat, pinned: !chat.pinned })}
          >
            {chat.pinned ? <PinOff className="h-4 w-4 text-accent" /> : <Pin className="h-4 w-4" />}
          </IconButton>
        ) : null}
        {chat && editor ? (
          <Button
            variant={chat.live_enabled ? 'success' : 'secondary'}
            size="sm"
            loading={liveMutation.isPending}
            icon={<Radio className="h-3.5 w-3.5" />}
            onClick={() => liveMutation.mutate(!chat.live_enabled)}
          >
            {chat.live_enabled ? 'Живая лента: вкл' : 'Живая лента'}
          </Button>
        ) : null}
        {editor ? (
          <Button
            variant="primary"
            size="sm"
            icon={<Download className="h-3.5 w-3.5" />}
            disabled={!chat}
            onClick={() => setExportOpen(true)}
          >
            Экспорт
          </Button>
        ) : null}
      </PageHeader>

      {chat ? (
        <div className="flex flex-wrap items-center gap-2">
          <Avatar
            name={chat.title}
            seed={chat.id}
            src={chat.photo_path ? api.chatPhotoUrl(chat.photo_path) : null}
            size={32}
          />
          <Badge tone={CHAT_KIND_TONE[chat.kind]}>{CHAT_KIND_LABEL[chat.kind]}</Badge>
          {chat.is_verified ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-accent">
              <BadgeCheck className="h-3.5 w-3.5" aria-hidden /> верифицирован
            </span>
          ) : null}
          {chat.is_scam ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-danger">
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden /> scam
            </span>
          ) : null}
          {chat.participants_count !== null ? (
            <span className="tnum inline-flex items-center gap-1 text-[12px] text-muted">
              <Users className="h-3.5 w-3.5" aria-hidden /> {formatNumber(chat.participants_count)}
            </span>
          ) : null}
          {stats?.active_job_id ? (
            <Link
              to="/jobs"
              className="ml-auto inline-flex items-center gap-2 rounded-pill bg-accent-soft px-3 py-1 text-[12px] text-accent"
            >
              <span className="h-1.5 w-1.5 animate-soft-pulse rounded-pill bg-accent" />
              Идёт экспорт · задача #{stats.active_job_id}
            </Link>
          ) : null}
          {chat.live_enabled ? (
            <span className="inline-flex items-center gap-1.5 rounded-pill bg-success/12 px-2 py-0.5 text-[11.5px] text-success">
              <span className="h-1.5 w-1.5 animate-soft-pulse rounded-pill bg-success" /> live
            </span>
          ) : null}
          <div className={cn('flex items-center gap-2', !stats?.active_job_id && 'ml-auto')}>
            <Segmented<'feed' | 'stats'>
              value={tab}
              onChange={setTab}
              options={[
                { value: 'feed', label: 'Лента', icon: <MessagesSquare className="h-3.5 w-3.5" /> },
                { value: 'stats', label: 'Статистика', icon: <BarChart3 className="h-3.5 w-3.5" /> },
              ]}
            />
          </div>
        </div>
      ) : null}

      {tab === 'stats' ? (
        <>
          {chat?.about ? (
            <p className="max-w-3xl whitespace-pre-line text-[13px] leading-relaxed text-dim">
              {truncate(chat.about, 600)}
            </p>
          ) : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <StatTile
          label="Сообщений"
          value={formatNumber(stats?.messages ?? chat?.messages_cached ?? 0)}
          loading={statsLoading}
          accent
        />
        <StatTile
          label="Медиафайлов"
          value={formatNumber(stats?.media_files ?? chat?.media_cached ?? 0)}
          loading={statsLoading}
        />
        <StatTile
          label="Объём"
          value={formatBytes(stats?.bytes ?? chat?.bytes_cached ?? 0)}
          loading={statsLoading}
        />
        <StatTile
          label="Первое сообщение"
          value={<span className="text-[16px]">{formatDate(stats?.first_message_date, false)}</span>}
          loading={statsLoading}
        />
        <StatTile
          label="Последнее сообщение"
          value={<span className="text-[16px]">{formatDate(stats?.last_message_date, false)}</span>}
          loading={statsLoading}
        />
      </div>

      {/* ----------------------------------------------------------- charts */}
      <div className="grid gap-8 border-t border-border pt-6 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <section>
          <SectionHeading title="Активность по месяцам" />
          <div className="mt-3 h-[240px]">
            {monthData.length === 0 ? (
              <p className="flex h-full items-center justify-center text-[13px] text-muted">Данных пока нет</p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={monthData} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                  <XAxis
                    dataKey="label"
                    tick={{ fill: tokens['text-muted'], fontSize: 11 }}
                    axisLine={{ stroke: tokens['border'] }}
                    tickLine={false}
                    interval="preserveStartEnd"
                  />
                  <YAxis tick={{ fill: tokens['text-muted'], fontSize: 11 }} axisLine={false} tickLine={false} width={52} />
                  <ReTooltip
                    contentStyle={tooltipStyle}
                    cursor={{ fill: tokens['surface-2'], opacity: 0.5 }}
                    formatter={(value: number) => [formatNumber(value), 'сообщений']}
                  />
                  {/* isAnimationActive=false: the grow-in animation leaves bars at zero
                      height in non-compositing contexts (headless screenshots), and the
                      design calls for no decorative motion here anyway. */}
                  <Bar
                    dataKey="count"
                    fill={tokens.accent}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={34}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        <section>
          <SectionHeading title="Типы медиа" />
          <div className="mt-3 grid gap-3 sm:grid-cols-[150px_minmax(0,1fr)]">
            <div className="h-[150px]">
              {mediaData.length === 0 ? (
                <p className="flex h-full items-center justify-center text-[13px] text-muted">Нет данных</p>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={mediaData}
                      dataKey="value"
                      nameKey="name"
                      innerRadius={40}
                      outerRadius={68}
                      paddingAngle={2}
                      stroke="none"
                      isAnimationActive={false}
                    >
                      {mediaData.map((entry, index) => (
                        <Cell key={entry.key} fill={series[index % series.length]} />
                      ))}
                    </Pie>
                    <ReTooltip contentStyle={tooltipStyle} formatter={(value: number) => formatNumber(value)} />
                  </PieChart>
                </ResponsiveContainer>
              )}
            </div>
            <ul className="space-y-1 self-center">
              {mediaData.slice(0, 8).map((entry, index) => (
                <li key={entry.key} className="flex items-center gap-2 text-[12.5px]">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{ background: series[index % series.length] }}
                  />
                  <span className="min-w-0 flex-1 truncate text-dim">{entry.name}</span>
                  <span className="tnum font-mono text-text">{formatNumber(entry.value)}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      </div>

      {(stats?.top_senders?.length ?? 0) > 0 ? (
        <Section title="Топ отправителей">
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
            {stats?.top_senders.slice(0, 9).map((sender, index) => (
              <div key={`${sender.sender_id}-${index}`} className="flex items-center gap-2.5 border-b border-border py-2">
                <span className="tnum w-4 shrink-0 font-mono text-[11.5px] text-muted">{index + 1}</span>
                <Avatar name={sender.name} seed={sender.sender_id} size={26} />
                <span className="min-w-0 flex-1 truncate text-[13px] text-text">{sender.name || 'Без имени'}</span>
                <span className="tnum font-mono text-[12.5px] text-dim">{formatNumber(sender.count)}</span>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

        </>
      ) : (
        <>
      {/* --------------------------------------------------------- messages */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden
            />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Поиск по тексту и расшифровкам"
              aria-label="Поиск по сообщениям"
              className="field h-9 pl-9"
            />
          </div>
          <SelectField
            aria-label="Тип медиа"
            value={mediaType}
            onChange={(event) => setMediaType(event.target.value)}
            wrapClassName="w-[170px]"
            className="h-9 py-0"
          >
            <option value="">Любой тип</option>
            <option value="speech">Голос и кружки</option>
            <option value="any">Любое медиа</option>
            {MESSAGE_MEDIA_TYPES.map((type) => (
              <option key={type} value={type}>
                {MESSAGE_MEDIA_TYPE_LABEL[type]}
              </option>
            ))}
          </SelectField>
          <TextField
            type="date"
            aria-label="Дата с"
            title="Дата с"
            value={dateFrom}
            onChange={(event) => setDateFrom(event.target.value)}
            wrapClassName="w-[150px]"
            className="h-9 py-0"
          />
          <TextField
            type="date"
            aria-label="Дата по"
            title="Дата по"
            value={dateTo}
            onChange={(event) => setDateTo(event.target.value)}
            wrapClassName="w-[150px]"
            className="h-9 py-0"
          />
          <SelectField
            aria-label="Сортировка"
            value={sort}
            onChange={(event) => setSort(event.target.value as MessageSortField)}
            wrapClassName="w-[200px]"
            className="h-9 py-0"
          >
            <option value="date">Лента (как в Telegram)</option>
            <option value="size">По размеру</option>
            <option value="views">По просмотрам</option>
            <option value="type">По типу</option>
          </SelectField>
          {sort !== 'date' ? (
          <IconButton
            label={order === 'asc' ? 'Сначала старые' : 'Сначала новые'}
            variant="secondary"
            onClick={() => setOrder((value) => (value === 'asc' ? 'desc' : 'asc'))}
          >
            <ArrowDownUp className={cn('h-4 w-4 transition-transform duration-150', order === 'asc' && 'rotate-180')} />
          </IconButton>
          ) : null}
          {filtersActive ? (
            <Button variant="ghost" size="sm" className="h-9" onClick={resetFilters}>
              Сбросить
            </Button>
          ) : null}
          {editor ? (
            <Button
              size="sm"
              className="h-9"
              variant={selecting ? 'primary' : 'secondary'}
              icon={<ListChecks className="h-3.5 w-3.5" />}
              onClick={() => {
                setSelecting((value) => !value);
                setSelected(new Set());
              }}
            >
              {selecting ? 'Отменить' : 'Выбрать'}
            </Button>
          ) : null}
        </div>

        {selecting && selected.size > 0 ? (
          <div className="flex items-center gap-3 rounded-control border border-accent/30 bg-accent-soft px-3 py-2 text-[13px] text-text">
            <span>
              Выбрано: <b className="tnum">{selected.size}</b>
            </span>
            <Button
              size="sm"
              variant="primary"
              icon={<Sparkles className="h-3.5 w-3.5" />}
              onClick={() =>
                chat &&
                setAnalyzeTarget({
                  chatId: chat.id,
                  messageIds: Array.from(selected),
                  title: `${selected.size} сообщений · ${chat.title}`,
                  task: 'summary',
                })
              }
            >
              Сводка с Claude
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Снять выбор
            </Button>
          </div>
        ) : null}

        {sort === 'date' ? (
          <TelegramFeed
            chat={chat}
            params={feedParams}
            canEdit={editor}
            selectable={selecting}
            selected={selected}
            onToggleSelect={(ids) =>
              setSelected((prev) => {
                const next = new Set(prev);
                const all = ids.every((id) => next.has(id));
                ids.forEach((id) => (all ? next.delete(id) : next.add(id)));
                return next;
              })
            }
            onAnalyze={setAnalyzeTarget}
            onSave={(m, file) => setSaveTarget({ message: m, file })}
            emptyText={filtersActive ? 'Ничего не найдено' : 'Сообщений пока нет — запустите экспорт или живую ленту'}
          />
        ) : (
          <>
            {messagesLoading ? (
          <SkeletonRows rows={6} className="mt-4" />
        ) : (messages?.items.length ?? 0) === 0 ? (
          <EmptyState
            title={filtersActive ? 'Ничего не найдено' : 'Сообщений пока нет'}
            description={
              filtersActive
                ? 'Попробуйте изменить запрос или сбросить фильтры.'
                : 'Запустите экспорт или включите живую ленту — новые посты появятся здесь.'
            }
          />
        ) : (
          <div className={cn('mt-1 divide-y divide-border transition-opacity duration-150', isFetching && 'opacity-80')}>
            {messages?.items.map((message) => (
              <MessageCard
                key={message.id}
                message={message}
                chat={chat}
                canEdit={editor}
                highlighted={freshIds.has(message.id)}
                selectable={selecting}
                selected={selected.has(message.id)}
                onToggleSelect={() =>
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(message.id)) next.delete(message.id);
                    else next.add(message.id);
                    return next;
                  })
                }
                onAnalyze={setAnalyzeTarget}
                onSave={(m, file) => setSaveTarget({ message: m, file })}
              />
            ))}
          </div>
        )}

          </>
        )}

        {sort !== 'date' && (messages?.pages ?? 0) > 1 ? (
          <Pagination
            page={messages?.page ?? page}
            pages={messages?.pages ?? 1}
            total={messages?.total ?? 0}
            unitLabel="сообщений"
            onPage={(next) => {
              setPage(next);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="border-t border-border"
          />
        ) : null}
      </div>

      <AnalyzeDialog target={analyzeTarget} onClose={() => setAnalyzeTarget(null)} />
      <SaveDialog target={saveTarget} onClose={() => setSaveTarget(null)} />

        </>
      )}

      {chat ? (
        <ExportConfigurator open={exportOpen} onClose={() => setExportOpen(false)} chat={chat} stats={stats} />
      ) : null}
    </div>
  );
}
