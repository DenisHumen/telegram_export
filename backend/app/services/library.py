"""Library: hand-picked messages and files, saved as tidy folders on disk.

Layout (``data/library``)::

    README.md                         how the library is organised
    index.json                        every item: ids, chat, paths, flags
    <chat-slug>/
      2026-12-09_1478_photo/          one item = one message (+ chosen file)
        photo_1478.jpg                the media (hard link to the archive copy)
        message.md                    text, author, date, views, link
        transcript.txt                speech recognised in voice/video (if any)
        analysis-12-summary.md        each Claude analysis of this item
        meta.json                     machine-readable metadata

The folders are regenerated from the database (``sync_item``), so a
transcript or analysis that finishes later lands next to the media by itself.
That makes the library the hand-off point for Claude Code: point it at
``data/library`` and everything it needs is plain files.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models import AiAnalysis, Chat, LibraryItem, MediaFile, Message, Transcript
from app.db.session import session_scope
from app.tg.extract import safe_filename, slugify

log = logging.getLogger("tgvault.library")

README = """# TgVault — библиотека сохранённых материалов

Каждая папка — один сохранённый пост (и выбранный файл из него).

    <канал>/<дата>_<id сообщения>_<тип>/
        <медиафайл>          оригинал из Telegram
        message.md           текст поста, автор, дата, просмотры, ссылка
        transcript.txt       расшифровка речи (голосовые, кружки, видео, аудио)
        analysis-*.md        анализы Claude, по одному файлу на запрос
        meta.json            метаданные для программ

`index.json` в корне — список всех материалов. Папки обновляются автоматически:
когда готова расшифровка или анализ, файл появляется рядом с медиа.
"""


def library_root() -> Path:
    root = settings.data_path / "library"
    root.mkdir(parents=True, exist_ok=True)
    readme = root / "README.md"
    if not readme.exists():
        readme.write_text(README, encoding="utf-8")
    return root


def _chat_dir(chat: Chat) -> str:
    slug = slugify(chat.username or chat.title or "") or "chat"
    return f"{slug}_{abs(chat.tg_chat_id)}"


def _public_link(chat: Chat, message: Message) -> str | None:
    if chat.username:
        return f"https://t.me/{chat.username}/{message.tg_message_id}"
    tg = abs(chat.tg_chat_id)
    if str(tg).startswith("100") and chat.kind in {"channel", "supergroup"}:
        return f"https://t.me/c/{str(tg)[3:]}/{message.tg_message_id}"
    return None


def _place(source: Path, target: Path) -> None:
    """Hard-link when possible (no extra disk space), copy otherwise."""
    if target.exists():
        return
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


async def create_item(
    session: AsyncSession,
    *,
    chat: Chat,
    message: Message,
    media: MediaFile | None,
    user_id: int | None,
    note: str | None,
    tags: list[str] | None,
) -> LibraryItem:
    query = select(LibraryItem).where(LibraryItem.message_id == message.id)
    query = query.where(
        LibraryItem.media_id == media.id if media is not None else LibraryItem.media_id.is_(None)
    )
    item = (await session.execute(query)).scalars().first()
    if item is None:
        suffix = media.kind if media is not None else (message.media_type if message.has_media else "text")
        rel_dir = f"{_chat_dir(chat)}/{message.date:%Y-%m-%d}_{message.tg_message_id}_{suffix}"
        if media is not None:
            rel_dir += f"_{media.id}"
        title = (message.text or "").strip().split("\n", 1)[0][:200] or (
            f"{media.kind} #{message.tg_message_id}" if media is not None else f"Сообщение #{message.tg_message_id}"
        )
        item = LibraryItem(
            chat_id=chat.id,
            message_id=message.id,
            media_id=media.id if media is not None else None,
            user_id=user_id,
            title=title,
            rel_dir=rel_dir,
        )
        session.add(item)
    if note is not None:
        item.note = note.strip() or None
    if tags is not None:
        item.tags = [t.strip() for t in tags if t.strip()][:20] or None
    await session.flush()
    await sync_item(session, item)
    return item


async def sync_item(session: AsyncSession, item: LibraryItem) -> list[str]:
    """(Re)write the item's folder from the database. Returns its file names."""
    chat = await session.get(Chat, item.chat_id)
    message = await session.get(Message, item.message_id)
    if chat is None or message is None:
        return []
    folder = library_root() / item.rel_dir
    folder.mkdir(parents=True, exist_ok=True)

    media_query = select(MediaFile).where(MediaFile.message_id == message.id, MediaFile.kind != "thumb")
    if item.media_id:
        media_query = media_query.where(MediaFile.id == item.media_id)
    media_rows = (await session.execute(media_query)).scalars().all()

    files: list[str] = []
    for media in media_rows:
        if media.status != "done" or not media.abs_path or not Path(media.abs_path).exists():
            continue
        name = safe_filename(media.file_name or Path(media.abs_path).name, 180)
        _place(Path(media.abs_path), folder / name)
        files.append(name)

    link = _public_link(chat, message)
    lines = [
        f"# {item.title or 'Сообщение'}",
        "",
        f"- Канал/чат: {chat.title}" + (f" (@{chat.username})" if chat.username else ""),
        f"- Сообщение: #{message.tg_message_id}",
        f"- Дата: {message.date:%Y-%m-%d %H:%M} UTC",
    ]
    if message.post_author or message.sender_name:
        lines.append(f"- Автор: {message.post_author or message.sender_name}")
    if message.views is not None:
        lines.append(f"- Просмотры: {message.views}")
    if message.fwd_from_name:
        lines.append(f"- Переслано из: {message.fwd_from_name}")
    if link:
        lines.append(f"- Ссылка: {link}")
    if files:
        lines.append("- Файлы: " + ", ".join(files))
    if item.tags:
        lines.append("- Теги: " + ", ".join(item.tags))
    if item.note:
        lines += ["", "## Заметка", "", item.note]
    lines += ["", "## Текст", "", message.text or "_(без текста)_", ""]
    (folder / "message.md").write_text("\n".join(lines), encoding="utf-8")
    files.append("message.md")

    transcripts = (
        await session.execute(
            select(Transcript, MediaFile)
            .join(MediaFile, MediaFile.id == Transcript.media_id)
            .where(Transcript.message_id == message.id, Transcript.status == "done")
        )
    ).all()
    if item.media_id:
        transcripts = [(t, m) for t, m in transcripts if m.id == item.media_id]
    if transcripts:
        chunks = []
        for t, m in transcripts:
            header = f"# {m.kind} · {m.file_name or m.id}" if len(transcripts) > 1 else None
            chunks.append(((header + "\n") if header else "") + (t.text or ""))
        (folder / "transcript.txt").write_text("\n\n".join(chunks).strip() + "\n", encoding="utf-8")
        files.append("transcript.txt")
        raw = [t.text_raw for t, _ in transcripts if t.text_raw and t.text_raw != t.text]
        if raw:
            (folder / "transcript.raw.txt").write_text("\n\n".join(raw).strip() + "\n", encoding="utf-8")
            files.append("transcript.raw.txt")

    analyses_query = select(AiAnalysis).where(AiAnalysis.status == "done")
    analyses_query = analyses_query.where(
        (AiAnalysis.library_item_id == item.id) | (AiAnalysis.message_id == message.id)
    )
    for analysis in (await session.execute(analyses_query.order_by(AiAnalysis.id))).scalars().all():
        if item.media_id and analysis.media_id and analysis.media_id != item.media_id:
            continue
        name = f"analysis-{analysis.id}-{analysis.task}.md"
        body = [
            f"# Анализ Claude — {analysis.task}",
            "",
            f"- Модель: {analysis.model}, effort: {analysis.effort}",
            f"- Дата: {analysis.created_at:%Y-%m-%d %H:%M} UTC",
        ]
        if analysis.prompt:
            body.append(f"- Запрос: {analysis.prompt}")
        body += ["", analysis.result or "", ""]
        (folder / name).write_text("\n".join(body), encoding="utf-8")
        files.append(name)

    meta = {
        "id": item.id,
        "chat": {"id": chat.id, "title": chat.title, "username": chat.username, "tg_chat_id": chat.tg_chat_id},
        "message": {
            "id": message.id,
            "tg_message_id": message.tg_message_id,
            "date": message.date.isoformat() + "Z",
            "author": message.post_author or message.sender_name,
            "views": message.views,
            "media_type": message.media_type,
            "link": link,
        },
        "media_id": item.media_id,
        "title": item.title,
        "note": item.note,
        "tags": item.tags or [],
        "files": files,
        "saved_at": item.created_at.isoformat() + "Z",
    }
    (folder / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    files.append("meta.json")

    if item.files != files:
        item.files = files
        await session.flush()
    return files


async def write_index() -> None:
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(LibraryItem, Chat.title).join(Chat, Chat.id == LibraryItem.chat_id).order_by(LibraryItem.id)
            )
        ).all()
        index = [
            {
                "id": item.id,
                "chat_id": item.chat_id,
                "chat": title,
                "message_id": item.message_id,
                "media_id": item.media_id,
                "title": item.title,
                "tags": item.tags or [],
                "dir": item.rel_dir,
                "files": item.files or [],
                "saved_at": item.created_at.isoformat() + "Z",
            }
            for item, title in rows
        ]
    target = library_root() / "index.json"
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(target)


async def sync_stale() -> int:
    """Refresh items whose transcript or analysis appeared after they were saved."""
    changed = 0
    async with session_scope() as session:
        items = (await session.execute(select(LibraryItem))).scalars().all()
        for item in items:
            files = set(item.files or [])
            has_transcript = await session.scalar(
                select(Transcript.id).where(
                    Transcript.message_id == item.message_id,
                    Transcript.status == "done",
                    *( [Transcript.media_id == item.media_id] if item.media_id else [] ),
                ).limit(1)
            )
            pending_media = await session.scalar(
                select(MediaFile.id).where(
                    MediaFile.message_id == item.message_id,
                    MediaFile.status == "done",
                    *( [MediaFile.id == item.media_id] if item.media_id else [] ),
                ).limit(1)
            )
            media_missing = pending_media is not None and len(
                [f for f in files if f not in {"message.md", "meta.json"} and not f.startswith(("transcript", "analysis-"))]
            ) == 0
            if (has_transcript and "transcript.txt" not in files) or media_missing:
                before = list(item.files or [])
                await sync_item(session, item)
                if item.files != before:
                    changed += 1
    if changed:
        await write_index()
    return changed


def serialize(item: LibraryItem, chat: Chat | None = None) -> dict[str, Any]:
    return {
        "id": item.id,
        "chat_id": item.chat_id,
        "chat_title": chat.title if chat else None,
        "message_id": item.message_id,
        "media_id": item.media_id,
        "title": item.title,
        "note": item.note,
        "tags": item.tags or [],
        "dir": item.rel_dir,
        "abs_dir": str(settings.data_path / "library" / item.rel_dir),
        "files": item.files or [],
        "created_at": item.created_at.isoformat(timespec="seconds") + "Z",
        "updated_at": item.updated_at.isoformat(timespec="seconds") + "Z",
    }


def remove_dir(item: LibraryItem) -> None:
    folder = (library_root() / item.rel_dir).resolve()
    if library_root().resolve() in folder.parents and folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)
