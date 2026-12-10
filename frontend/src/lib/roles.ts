import type { Me, UserRole } from '../api/types';

export const ROLE_LABEL: Record<UserRole, string> = {
  admin: 'Администратор',
  editor: 'Редактор',
  viewer: 'Наблюдатель',
};

export const ROLE_HINT: Record<UserRole, string> = {
  admin: 'Всё: Telegram-аккаунты, пользователи, настройки, логи и все чаты.',
  editor: 'Выданные чаты: чтение, экспорт, скачивание, библиотека, Claude, живая лента.',
  viewer: 'Выданные чаты: только чтение сообщений, расшифровок и библиотеки.',
};

export const ROLE_TONE: Record<UserRole, 'accent' | 'success' | 'neutral'> = {
  admin: 'accent',
  editor: 'success',
  viewer: 'neutral',
};

export const canEdit = (me: Me | undefined | null): boolean => Boolean(me?.can_export);
export const isAdmin = (me: Me | undefined | null): boolean => Boolean(me?.is_admin);
