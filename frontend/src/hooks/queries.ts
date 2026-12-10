import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import * as api from '../api/client';
import type {
  AiAnalysis,
  AppUser,
  ClaudeSettings,
  LibraryItem,
  Me,
  Account,
  AccountStats,
  AuthState,
  Chat,
  ChatStats,
  ExportJob,
  Health,
  JobEvent,
  ListChatsParams,
  ListJobFilesParams,
  ListJobsParams,
  ListLogsParams,
  ListMessagesParams,
  LogFile,
  LogFileTail,
  LogRow,
  MediaFileRow,
  MessageRow,
  Paginated,
} from '../api/types';

export const qk = {
  health: ['health'] as const,
  accounts: ['accounts'] as const,
  account: (id: number) => ['account', id] as const,
  accountStats: (id: number) => ['account-stats', id] as const,
  authState: (id: number) => ['auth-state', id] as const,
  chats: (accountId: number, params: ListChatsParams) => ['chats', accountId, params] as const,
  chat: (id: number) => ['chat', id] as const,
  chatStats: (id: number) => ['chat-stats', id] as const,
  messages: (chatId: number, params: ListMessagesParams) => ['messages', chatId, params] as const,
  jobs: (params: ListJobsParams) => ['jobs', params] as const,
  job: (id: number) => ['job', id] as const,
  jobEvents: (id: number) => ['job-events', id] as const,
  jobFiles: (id: number, params: ListJobFilesParams) => ['job-files', id, params] as const,
  logs: (params: ListLogsParams) => ['logs', params] as const,
  logFiles: ['log-files'] as const,
  logFile: (name: string, tail: number) => ['log-file', name, tail] as const,
  me: ['me'] as const,
  pins: ['pins'] as const,
  users: ['users'] as const,
  claude: ['claude-settings'] as const,
  library: (params: object) => ['library', params] as const,
  analyses: (chatId: number, messageId?: number) => ['analyses', chatId, messageId ?? 0] as const,
};

export function useMe(): UseQueryResult<Me> {
  return useQuery({ queryKey: qk.me, queryFn: api.getMe, retry: false, staleTime: 60_000 });
}

export function usePins(enabled = true): UseQueryResult<Chat[]> {
  return useQuery({ queryKey: qk.pins, queryFn: api.listPins, enabled, staleTime: 30_000 });
}

export function useUsers(): UseQueryResult<AppUser[]> {
  return useQuery({ queryKey: qk.users, queryFn: api.listUsers });
}

export function useClaudeSettings(enabled = true): UseQueryResult<ClaudeSettings> {
  return useQuery({ queryKey: qk.claude, queryFn: api.getClaudeSettings, enabled, staleTime: 60_000 });
}

export function useLibrary(params: { chat_id?: number; search?: string; page?: number; page_size?: number }): UseQueryResult<Paginated<LibraryItem>> {
  return useQuery({
    queryKey: qk.library(params),
    queryFn: () => api.listLibrary(params),
    placeholderData: (previous) => previous,
  });
}

export function useAnalyses(chatId: number | null, messageId?: number): UseQueryResult<AiAnalysis[]> {
  return useQuery({
    queryKey: qk.analyses(chatId ?? 0, messageId),
    queryFn: () => api.listAnalyses(chatId as number, messageId),
    enabled: chatId !== null,
  });
}

export function useHealth(): UseQueryResult<Health> {
  return useQuery({
    queryKey: qk.health,
    queryFn: api.getHealth,
    refetchInterval: 15000,
    retry: false,
  });
}

export function useAccounts(): UseQueryResult<Account[]> {
  return useQuery({ queryKey: qk.accounts, queryFn: api.listAccounts });
}

export function useAccount(id: number | null): UseQueryResult<Account> {
  return useQuery({
    queryKey: qk.account(id ?? 0),
    queryFn: () => api.getAccount(id as number),
    enabled: id !== null,
  });
}

export function useAccountStats(id: number | null): UseQueryResult<AccountStats> {
  return useQuery({
    queryKey: qk.accountStats(id ?? 0),
    queryFn: () => api.getAccountStats(id as number),
    enabled: id !== null,
  });
}

export function useAuthState(id: number | null, pollMs: number | false): UseQueryResult<AuthState> {
  return useQuery({
    queryKey: qk.authState(id ?? 0),
    queryFn: () => api.getAuthState(id as number),
    enabled: id !== null,
    refetchInterval: pollMs,
    retry: false,
  });
}

export function useChats(accountId: number | null, params: ListChatsParams): UseQueryResult<Paginated<Chat>> {
  return useQuery({
    queryKey: qk.chats(accountId ?? 0, params),
    queryFn: () => api.listChats(accountId as number, params),
    enabled: accountId !== null,
    placeholderData: (previous) => previous,
  });
}

export function useChat(chatId: number | null): UseQueryResult<Chat> {
  return useQuery({
    queryKey: qk.chat(chatId ?? 0),
    queryFn: () => api.getChat(chatId as number),
    enabled: chatId !== null,
  });
}

export function useChatStats(chatId: number | null): UseQueryResult<ChatStats> {
  return useQuery({
    queryKey: qk.chatStats(chatId ?? 0),
    queryFn: () => api.getChatStats(chatId as number),
    enabled: chatId !== null,
  });
}

export function useMessages(
  chatId: number | null,
  params: ListMessagesParams,
): UseQueryResult<Paginated<MessageRow>> {
  return useQuery({
    queryKey: qk.messages(chatId ?? 0, params),
    queryFn: () => api.listMessages(chatId as number, params),
    enabled: chatId !== null,
    placeholderData: (previous) => previous,
  });
}

export function useJobs(params: ListJobsParams, pollMs: number | false = 2000): UseQueryResult<Paginated<ExportJob>> {
  return useQuery({
    queryKey: qk.jobs(params),
    queryFn: () => api.listJobs(params),
    refetchInterval: pollMs,
    placeholderData: (previous) => previous,
  });
}

export function useJobEvents(jobId: number | null, enabled: boolean): UseQueryResult<JobEvent[]> {
  return useQuery({
    queryKey: qk.jobEvents(jobId ?? 0),
    queryFn: () => api.getJobEvents(jobId as number, { limit: 300 }),
    enabled: jobId !== null && enabled,
  });
}

/** Per-job media browser. `enabled` keeps it idle until the section is opened. */
export function useJobFiles(
  jobId: number | null,
  params: ListJobFilesParams,
  enabled: boolean,
): UseQueryResult<Paginated<MediaFileRow>> {
  return useQuery({
    queryKey: qk.jobFiles(jobId ?? 0, params),
    queryFn: () => api.listJobFiles(jobId as number, params),
    enabled: jobId !== null && enabled,
    placeholderData: (previous) => previous,
    retry: false,
  });
}

export function useLogs(params: ListLogsParams, pollMs: number | false): UseQueryResult<LogRow[]> {
  return useQuery({
    queryKey: qk.logs(params),
    queryFn: () => api.listLogs(params),
    refetchInterval: pollMs,
    placeholderData: (previous) => previous,
  });
}

export function useLogFiles(): UseQueryResult<LogFile[]> {
  return useQuery({ queryKey: qk.logFiles, queryFn: api.listLogFiles });
}

export function useLogFile(name: string | null, tail: number): UseQueryResult<LogFileTail> {
  return useQuery({
    queryKey: qk.logFile(name ?? '', tail),
    queryFn: () => api.tailLogFile(name as string, tail),
    enabled: !!name,
  });
}
