import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, FolderOpen } from 'lucide-react';
import { Link } from 'react-router-dom';
import * as api from '../../api/client';
import type { LibraryItem, MessageFile, MessageRow } from '../../api/types';
import { toast } from '../../store/ui';
import { Button } from '../ui/Button';
import { SelectField, TextArea, TextField } from '../ui/Field';
import { Modal } from '../ui/Modal';

export interface SaveTarget {
  message: MessageRow;
  file?: MessageFile;
}

/** Save one post (or one of its files) to the library, with a note and tags. */
export function SaveDialog({ target, onClose }: { target: SaveTarget | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [mediaId, setMediaId] = useState<string>('');
  const [note, setNote] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<LibraryItem | null>(null);

  useEffect(() => {
    if (!target) return;
    setMediaId(target.file ? String(target.file.id) : '');
    setNote('');
    setTags('');
    setSaved(null);
  }, [target]);

  const files = (target?.message.files ?? []).filter((f) => f.kind !== 'thumb');

  const save = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const item = await api.saveToLibrary({
        message_id: target.message.id,
        media_id: mediaId ? Number(mediaId) : null,
        note: note.trim() || undefined,
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      });
      setSaved(item);
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      void queryClient.invalidateQueries({ queryKey: ['messages', target.message.chat_id] });
      toast.success('Сохранено в библиотеку', item.dir);
    } catch (err) {
      toast.error('Не удалось сохранить', api.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title="Сохранить в библиотеку"
      subtitle="Медиа, текст, расшифровка и анализы Claude лягут в отдельную папку"
      footer={
        saved ? (
          <>
            <Link to="/library" onClick={onClose}>
              <Button variant="secondary" icon={<FolderOpen className="h-4 w-4" />}>
                Открыть библиотеку
              </Button>
            </Link>
            <Button variant="primary" onClick={onClose}>
              Готово
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Отмена
            </Button>
            <Button variant="primary" loading={busy} icon={<BookmarkPlus className="h-4 w-4" />} onClick={() => void save()}>
              Сохранить
            </Button>
          </>
        )
      }
    >
      {saved ? (
        <div className="space-y-2 text-[13px]">
          <p className="text-text">Готово. Папка материала:</p>
          <code className="block break-all rounded-control bg-surface-2 px-3 py-2 font-mono text-[12px] text-dim">
            {saved.abs_dir}
          </code>
          <p className="text-muted">Файлы: {saved.files.join(', ')}</p>
          <p className="text-[12px] text-muted">
            Расшифровка и анализы, которые будут готовы позже, появятся в этой папке автоматически.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {files.length > 0 ? (
            <SelectField label="Что сохранить" value={mediaId} onChange={(e) => setMediaId(e.target.value)}>
              <option value="">Весь пост со всеми файлами</option>
              {files.map((f) => (
                <option key={f.id} value={f.id}>
                  Только {f.file_name ?? f.kind}
                </option>
              ))}
            </SelectField>
          ) : null}
          <TextArea label="Заметка" placeholder="Зачем сохраняем, на что обратить внимание" value={note} onChange={(e) => setNote(e.target.value)} />
          <TextField label="Теги" placeholder="через запятую: btc, разбор, важно" value={tags} onChange={(e) => setTags(e.target.value)} />
          <p className="text-[12px] text-muted">Если файл ещё не скачан, он будет скачан из Telegram.</p>
        </div>
      )}
    </Modal>
  );
}
