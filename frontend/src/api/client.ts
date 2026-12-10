/**
 * Typed fetch wrapper for the TgVault REST API (docs/CONTRACT.md §4).
 * Base URL is relative ('') — dev server proxies /api to the backend.
 */
import type {
  Account,
  AiAnalysis,
  AnalyzeRequest,
  AppUser,
  ChatOption,
  ClaudeSettings,
  ClaudeSettingsPatch,
  LibraryItem,
  Me,
  MessageFile,
  Transcript,
  UserPayload,
  ClearChatRequest,
  FsListing,
  StorageSettings,
  StorageUsage,
  AccountStats,
  AuthState,
  Chat,
  ChatStats,
  ChatSyncResult,
  CreateAccountRequest,
  CreateJobRequest,
  ExportJob,
  ExportManifest,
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
  OkResponse,
  Paginated,
  RebuildJobRequest,
  UpdateAccountRequest,
} from './types';

export const API_BASE = '';

/** Error thrown for any non-2xx response. Carries the backend `{detail, code}`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly detail: string;

  constructor(status: number, detail: string, code: string | null) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

type QueryValue = string | number | boolean | null | undefined;

export function buildQuery(params?: Record<string, QueryValue>): string {
  if (!params) return '';
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    sp.append(key, String(value));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal } = options;

  let response: Response;
  try {
    const headers: Record<string, string> = { 'X-Requested-With': 'tgvault' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    response = await fetch(`${API_BASE}${path}`, {
      method,
      signal,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'Сервер недоступен. Проверьте подключение к сети.', 'NETWORK_ERROR');
  }

  if (response.status === 204) return undefined as T;

  const raw = await response.text();
  let parsed: unknown = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const obj = (parsed ?? {}) as { detail?: unknown; code?: unknown };
    const detail =
      typeof obj.detail === 'string'
        ? obj.detail
        : raw
          ? raw.slice(0, 400)
          : `HTTP ${response.status}`;
    const code = typeof obj.code === 'string' ? obj.code : null;
    if (response.status === 401 && code === 'AUTH_REQUIRED' && !path.startsWith('/api/session/')) {
      window.dispatchEvent(new CustomEvent('tgv:unauthorized'));
    }
    throw new ApiError(response.status, detail, code);
  }

  return parsed as T;
}

/* ------------------------------------------------------------------ 4.0 */

export const getHealth = () => request<Health>('/api/health');

/* ------------------------------------------------------------------ 4.1 */

export const listAccounts = () => request<Account[]>('/api/accounts');

export const createAccount = (body: CreateAccountRequest) =>
  request<Account>('/api/accounts', { method: 'POST', body });

export const getAccount = (id: number) => request<Account>(`/api/accounts/${id}`);

export const updateAccount = (id: number, body: UpdateAccountRequest) =>
  request<Account>(`/api/accounts/${id}`, { method: 'PATCH', body });

export const deleteAccount = (id: number) =>
  request<OkResponse>(`/api/accounts/${id}`, { method: 'DELETE' });

export const logoutAccount = (id: number) =>
  request<Account>(`/api/accounts/${id}/logout`, { method: 'POST' });

export const connectAccount = (id: number) =>
  request<Account>(`/api/accounts/${id}/connect`, { method: 'POST' });

export const getAccountStats = (id: number) => request<AccountStats>(`/api/accounts/${id}/stats`);

/* ------------------------------------------------------------------ 4.2 */

export const getAuthState = (accountId: number) => request<AuthState>(`/api/auth/${accountId}/state`);

export const authSendCode = (accountId: number, phone: string) =>
  request<AuthState>(`/api/auth/${accountId}/phone/send-code`, { method: 'POST', body: { phone } });

export const authSignIn = (accountId: number, code: string) =>
  request<AuthState>(`/api/auth/${accountId}/phone/sign-in`, { method: 'POST', body: { code } });

export const authPassword = (accountId: number, password: string) =>
  request<AuthState>(`/api/auth/${accountId}/password`, { method: 'POST', body: { password } });

export const authQrStart = (accountId: number) =>
  request<AuthState>(`/api/auth/${accountId}/qr/start`, { method: 'POST' });

export const authQrRefresh = (accountId: number) =>
  request<AuthState>(`/api/auth/${accountId}/qr/refresh`, { method: 'POST' });

export const authQrStatus = (accountId: number) => request<AuthState>(`/api/auth/${accountId}/qr/status`);

export const authCancel = (accountId: number) =>
  request<AuthState>(`/api/auth/${accountId}/cancel`, { method: 'POST' });

/* ------------------------------------------------------------------ 4.3 */

export const syncChats = (accountId: number, body: { archived?: boolean; limit?: number } = {}) =>
  request<ChatSyncResult>(`/api/accounts/${accountId}/chats/sync`, { method: 'POST', body });

export const listChats = (accountId: number, params: ListChatsParams = {}) =>
  request<Paginated<Chat>>(`/api/accounts/${accountId}/chats${buildQuery({ ...params })}`);

export const getChat = (chatId: number) => request<Chat>(`/api/chats/${chatId}`);

export const getChatStats = (chatId: number) => request<ChatStats>(`/api/chats/${chatId}/stats`);

export const listMessages = (chatId: number, params: ListMessagesParams = {}) =>
  request<Paginated<MessageRow>>(`/api/chats/${chatId}/messages${buildQuery({ ...params })}`);

/* ------------------------------------------------------------------ 4.4 */

export const createJob = (body: CreateJobRequest) =>
  request<ExportJob>('/api/export/jobs', { method: 'POST', body });

export const listJobs = (params: ListJobsParams = {}) =>
  request<Paginated<ExportJob>>(`/api/export/jobs${buildQuery({ ...params })}`);

export const getJob = (id: number) => request<ExportJob>(`/api/export/jobs/${id}`);

export const cancelJob = (id: number) =>
  request<ExportJob>(`/api/export/jobs/${id}/cancel`, { method: 'POST' });

export const pauseJob = (id: number) =>
  request<ExportJob>(`/api/export/jobs/${id}/pause`, { method: 'POST' });

export const resumeJob = (id: number) =>
  request<ExportJob>(`/api/export/jobs/${id}/resume`, { method: 'POST' });

export const deleteJob = (id: number) =>
  request<OkResponse>(`/api/export/jobs/${id}`, { method: 'DELETE' });

export const getJobEvents = (id: number, params: { after_id?: number; limit?: number } = {}) =>
  request<JobEvent[]>(`/api/export/jobs/${id}/events${buildQuery({ ...params })}`);

export const rebuildJob = (id: number, body: RebuildJobRequest = {}) =>
  request<ExportJob>(`/api/export/jobs/${id}/rebuild`, { method: 'POST', body });

export const getJobManifest = (id: number) => request<ExportManifest>(`/api/export/jobs/${id}/manifest`);

/** Per-job media browser (§4.4 addendum). Older backends answer 404 — callers show an inline notice. */
export const listJobFiles = (id: number, params: ListJobFilesParams = {}) =>
  request<Paginated<MediaFileRow>>(`/api/export/jobs/${id}/files${buildQuery({ ...params })}`);

/* ------------------------------------------------------------------ 4.5 */

export const listLogs = (params: ListLogsParams = {}) =>
  request<LogRow[]>(`/api/logs${buildQuery({ ...params })}`);

export const listLogFiles = () => request<LogFile[]>('/api/logs/files');

export const tailLogFile = (name: string, tail = 500) =>
  request<LogFileTail>(`/api/logs/files/${encodeURIComponent(name)}${buildQuery({ tail })}`);

export const openFolder = (path: string) =>
  request<OkResponse>('/api/system/open-folder', { method: 'POST', body: { path } });

/** Direct URLs — used as href/src, not fetched through the wrapper. */
export const fileDownloadUrl = (mediaId: number) => `${API_BASE}/api/files/download?media_id=${mediaId}`;
export const fileThumbUrl = (mediaId: number) => `${API_BASE}/api/files/thumb?media_id=${mediaId}`;
export const chatPhotoUrl = (path: string) => `${API_BASE}/api/files/photo?path=${encodeURIComponent(path)}`;

/* ------------------------------------------------------- session & users */

export const getMe = () => request<Me>('/api/session/me');
export const login = (username: string, password: string) =>
  request<OkResponse>('/api/session/login', { method: 'POST', body: { username, password } });
export const logout = () => request<OkResponse>('/api/session/logout', { method: 'POST' });
export const changePassword = (current_password: string, new_password: string) =>
  request<OkResponse>('/api/session/password', { method: 'POST', body: { current_password, new_password } });

export const listUsers = () => request<AppUser[]>('/api/users');
export const createUser = (body: UserPayload) => request<AppUser>('/api/users', { method: 'POST', body });
export const updateUser = (id: number, body: UserPayload) =>
  request<AppUser>(`/api/users/${id}`, { method: 'PATCH', body });
export const deleteUser = (id: number) => request<OkResponse>(`/api/users/${id}`, { method: 'DELETE' });
export const logoutUserEverywhere = (id: number) =>
  request<OkResponse>(`/api/users/${id}/logout-all`, { method: 'POST' });
export const listChatOptions = (search?: string) =>
  request<ChatOption[]>(`/api/users/chat-options${buildQuery({ search })}`);

/* ------------------------------------------------------------- pins */

export const listPins = () => request<Chat[]>('/api/pins');
export const pinChat = (chatId: number) => request<OkResponse>(`/api/pins/${chatId}`, { method: 'PUT' });
export const unpinChat = (chatId: number) => request<OkResponse>(`/api/pins/${chatId}`, { method: 'DELETE' });
export const reorderPins = (chat_ids: number[]) =>
  request<OkResponse>('/api/pins/reorder', { method: 'POST', body: { chat_ids } });

/* ------------------------------------------------------- live & media */

export const loadOlderHistory = (chatId: number, limit = 100) =>
  request<{ fetched: number; added: number; exhausted: boolean }>(
    `/api/chats/${chatId}/history/older${buildQuery({ limit })}`,
    { method: 'POST' },
  );
export const setChatLive = (chatId: number, enabled: boolean) =>
  request<Chat>(`/api/chats/${chatId}/live`, { method: 'POST', body: { enabled } });
export const transcribeMedia = (chatId: number, mediaId: number) =>
  request<{ media_id: number; transcript: Transcript }>(`/api/chats/${chatId}/media/${mediaId}/transcribe`, {
    method: 'POST',
  });
export const downloadMediaNow = (chatId: number, mediaId: number) =>
  request<MessageFile>(`/api/chats/${chatId}/media/${mediaId}/download`, { method: 'POST' });

/* ------------------------------------------------------------- Claude */

export const getClaudeSettings = () => request<ClaudeSettings>('/api/ai/settings');
export const updateClaudeSettings = (body: ClaudeSettingsPatch) =>
  request<ClaudeSettings>('/api/ai/settings', { method: 'PATCH', body });
export const analyze = (body: AnalyzeRequest) => request<AiAnalysis>('/api/ai/analyze', { method: 'POST', body });
export const listAnalyses = (chatId: number, messageId?: number) =>
  request<AiAnalysis[]>(`/api/ai/analyses${buildQuery({ chat_id: chatId, message_id: messageId })}`);
export const deleteAnalysis = (id: number) => request<OkResponse>(`/api/ai/analyses/${id}`, { method: 'DELETE' });

/* ------------------------------------------------------------- library */

export const listLibrary = (params: { chat_id?: number; search?: string; page?: number; page_size?: number } = {}) =>
  request<Paginated<LibraryItem>>(`/api/library${buildQuery({ ...params })}`);
export const saveToLibrary = (body: { message_id: number; media_id?: number | null; note?: string; tags?: string[] }) =>
  request<LibraryItem>('/api/library', { method: 'POST', body });
export const updateLibraryItem = (id: number, body: { title?: string; note?: string; tags?: string[] }) =>
  request<LibraryItem>(`/api/library/${id}`, { method: 'PATCH', body });
export const refreshLibraryItem = (id: number) =>
  request<LibraryItem>(`/api/library/${id}/refresh`, { method: 'POST' });
export const deleteLibraryItem = (id: number) => request<OkResponse>(`/api/library/${id}`, { method: 'DELETE' });
export const libraryFileUrl = (id: number, name: string) =>
  `${API_BASE}/api/library/${id}/file?name=${encodeURIComponent(name)}`;
export const libraryZipUrl = (id: number) => `${API_BASE}/api/library/${id}/zip`;

/* ------------------------------------------------------------- storage */

export const getStorage = () => request<StorageUsage>('/api/storage');
export const updateStorageSettings = (body: Partial<StorageSettings>) =>
  request<StorageSettings>('/api/storage/settings', { method: 'PATCH', body });
export const runCleanup = () =>
  request<{ ok: boolean; result: { files: number; bytes: number } | null }>('/api/storage/cleanup', { method: 'POST' });
export const clearChatCache = (chatId: number, body: ClearChatRequest) =>
  request<{ files: number; bytes: number; messages?: number }>(`/api/storage/chats/${chatId}/clear`, {
    method: 'POST',
    body,
  });
export const fsList = (path = '') => request<FsListing>(`/api/fs/list${buildQuery({ path })}`);
export const fsDelete = (path: string) => request<OkResponse>(`/api/fs${buildQuery({ path })}`, { method: 'DELETE' });
export const fsDownloadUrl = (path: string) => `${API_BASE}/api/fs/download?path=${encodeURIComponent(path)}`;
export const fsZipUrl = (path: string) => `${API_BASE}/api/fs/zip?path=${encodeURIComponent(path)}`;
export const jobZipUrl = (jobId: number) => `${API_BASE}/api/export/jobs/${jobId}/zip`;

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.detail;
  if (err instanceof Error) return err.message;
  return 'Неизвестная ошибка';
}
