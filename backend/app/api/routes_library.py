"""``/api/library`` — save single posts / files with transcripts and analyses."""

from __future__ import annotations

import logging
import tempfile
import zipfile
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from starlette.background import BackgroundTask

from app.api.access import CurrentPrincipal, ensure_chat_access, ensure_export_allowed
from app.api.deps import ApiError, CommitRoute, DbSession
from app.db.models import Account, Chat, LibraryItem, MediaFile, Message
from app.services import library as library_service
from app.services.live import live

log = logging.getLogger("tgvault.api.library")

router = APIRouter(prefix="/api/library", tags=["library"], route_class=CommitRoute)


class SaveRequest(BaseModel):
    message_id: int
    media_id: int | None = None
    note: str | None = Field(default=None, max_length=4000)
    tags: list[str] | None = None


class UpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    note: str | None = Field(default=None, max_length=4000)
    tags: list[str] | None = None


async def _item(session, principal, item_id: int) -> LibraryItem:
    item = await session.get(LibraryItem, item_id)
    if item is None or not principal.can_see_chat(item.chat_id):
        raise ApiError(404, "Материал не найден.", "NOT_FOUND")
    return item


@router.get("")
async def list_items(
    session: DbSession,
    principal: CurrentPrincipal,
    chat_id: int | None = None,
    search: str | None = None,
    page: int = 1,
    page_size: int = 50,
):
    query = select(LibraryItem, Chat).join(Chat, Chat.id == LibraryItem.chat_id)
    if not principal.sees_all:
        query = query.where(LibraryItem.chat_id.in_(principal.chat_ids or {0}))
    if chat_id:
        query = query.where(LibraryItem.chat_id == chat_id)
    if search:
        pattern = f"%{search.strip()}%"
        query = query.where(or_(LibraryItem.title.like(pattern), LibraryItem.note.like(pattern)))
    total = int(await session.scalar(select(func.count()).select_from(query.subquery())) or 0)
    page = max(1, page)
    page_size = max(1, min(200, page_size))
    rows = (
        await session.execute(
            query.order_by(LibraryItem.id.desc()).offset((page - 1) * page_size).limit(page_size)
        )
    ).all()
    return {
        "items": [library_service.serialize(item, chat) for item, chat in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
        "pages": (total + page_size - 1) // page_size,
    }


@router.post("", status_code=201)
async def save_item(payload: SaveRequest, session: DbSession, principal: CurrentPrincipal):
    ensure_export_allowed(principal)
    message = await session.get(Message, payload.message_id)
    if message is None:
        raise ApiError(404, "Сообщение не найдено.", "MESSAGE_NOT_FOUND")
    ensure_chat_access(principal, message.chat_id)
    chat = await session.get(Chat, message.chat_id)

    media = None
    if payload.media_id:
        media = await session.get(MediaFile, payload.media_id)
        if media is None or media.message_id != message.id:
            raise ApiError(404, "Файл не найден.", "FILE_NOT_FOUND")
        targets = [media]
    else:
        targets = (
            await session.execute(
                select(MediaFile).where(MediaFile.message_id == message.id, MediaFile.kind != "thumb")
            )
        ).scalars().all()

    # Fetch whatever is not on disk yet — saving means "I want this file".
    missing = [m.id for m in targets if not (m.status == "done" and m.abs_path and Path(m.abs_path).exists())]
    if missing:
        account = await session.get(Account, chat.account_id)
        if account is None or account.status != "authorized":
            raise ApiError(400, "Файл не скачан, а аккаунт не в сети — скачать его нечем.", "NOT_AUTHORIZED")
        await session.commit()
        for media_id in missing:
            if not await live.download_media(chat.account_id, media_id):
                raise ApiError(502, "Не удалось скачать файл из Telegram.", "DOWNLOAD_FAILED")
        if media is not None:
            await session.refresh(media)

    item = await library_service.create_item(
        session,
        chat=chat,
        message=message,
        media=media,
        user_id=principal.user_id,
        note=payload.note,
        tags=payload.tags,
    )
    await session.commit()
    await library_service.write_index()
    return library_service.serialize(item, chat)


@router.patch("/{item_id}")
async def update_item(item_id: int, payload: UpdateRequest, session: DbSession, principal: CurrentPrincipal):
    ensure_export_allowed(principal)
    item = await _item(session, principal, item_id)
    if payload.title is not None:
        item.title = payload.title.strip() or item.title
    if payload.note is not None:
        item.note = payload.note.strip() or None
    if payload.tags is not None:
        item.tags = [t.strip() for t in payload.tags if t.strip()][:20] or None
    await session.flush()
    await library_service.sync_item(session, item)
    await session.commit()
    await library_service.write_index()
    return library_service.serialize(item, await session.get(Chat, item.chat_id))


@router.post("/{item_id}/refresh")
async def refresh_item(item_id: int, session: DbSession, principal: CurrentPrincipal):
    item = await _item(session, principal, item_id)
    await library_service.sync_item(session, item)
    await session.commit()
    await library_service.write_index()
    return library_service.serialize(item, await session.get(Chat, item.chat_id))


@router.delete("/{item_id}")
async def delete_item(item_id: int, session: DbSession, principal: CurrentPrincipal):
    ensure_export_allowed(principal)
    item = await _item(session, principal, item_id)
    library_service.remove_dir(item)
    await session.delete(item)
    await session.commit()
    await library_service.write_index()
    return {"ok": True}


@router.get("/{item_id}/file")
async def item_file(item_id: int, name: str, session: DbSession, principal: CurrentPrincipal):
    item = await _item(session, principal, item_id)
    folder = (library_service.library_root() / item.rel_dir).resolve()
    target = (folder / name).resolve()
    if folder not in target.parents or not target.is_file():
        raise ApiError(404, "Файл не найден.", "FILE_NOT_FOUND")
    return FileResponse(target, filename=target.name)


@router.get("/{item_id}/zip")
async def item_zip(item_id: int, session: DbSession, principal: CurrentPrincipal):
    item = await _item(session, principal, item_id)
    folder = (library_service.library_root() / item.rel_dir).resolve()
    if not folder.is_dir():
        raise ApiError(404, "Папка материала не найдена.", "NOT_FOUND")
    tmp = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    tmp.close()
    with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(folder.iterdir()):
            if path.is_file():
                archive.write(path, arcname=f"{folder.name}/{path.name}")
    return FileResponse(
        tmp.name,
        filename=f"{folder.name}.zip",
        media_type="application/zip",
        background=BackgroundTask(lambda: Path(tmp.name).unlink(missing_ok=True)),
    )
