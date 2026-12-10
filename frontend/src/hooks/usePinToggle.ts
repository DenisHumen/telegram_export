import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { Chat, Paginated } from '../api/types';
import { toast } from '../store/ui';
import { qk } from './queries';

/** Pin / unpin a chat for the current user, with an optimistic cache update. */
export function usePinToggle() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ chat, pinned }: { chat: Chat; pinned: boolean }) =>
      pinned ? api.pinChat(chat.id) : api.unpinChat(chat.id),
    onMutate: ({ chat, pinned }) => {
      queryClient.setQueryData<Chat>(qk.chat(chat.id), (prev) => (prev ? { ...prev, pinned } : prev));
      queryClient.setQueriesData<Paginated<Chat>>({ queryKey: ['chats'] }, (prev) =>
        prev ? { ...prev, items: prev.items.map((c) => (c.id === chat.id ? { ...c, pinned } : c)) } : prev,
      );
      queryClient.setQueryData<Chat[]>(qk.pins, (prev) => {
        const list = prev ?? [];
        return pinned ? [...list.filter((c) => c.id !== chat.id), { ...chat, pinned }] : list.filter((c) => c.id !== chat.id);
      });
    },
    onError: (err) => {
      toast.error('Не удалось изменить закрепление', api.errorMessage(err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.pins });
    },
  });
}
