"""``/api/storage`` and ``/api/fs`` — disk usage, cache cleanup, file browser (admin)."""

from __future__ import annotations

import logging
import shutil
from pathlib import Path

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update

from app.api.access import require_admin
from app.api.deps import ApiError, CommitRoute, DbSession
from app.config import settings
from app.db.models import Chat, MediaFile, Message
from app.services import storage

log = logging.getLogger("tgvault.api.storage")

router = APIRouter(tags=["storage"], route_class=CommitRoute, dependencies=[Depends(require_admin)])


class StorageSettingsPatch(BaseModel):
    auto_enabled: bool | None = None
    live_max_age_days: int | None = Field(default=None, ge=0, le=3650)
    max_cache_gb: float | None = Field(default=None, ge=0, le=100000)
    min_free_gb: float | None = Field(default=None, ge=0, le=100000)
    keep_speech: bool | None = None


class ClearChatRequest(BaseModel):
    kinds: list[str] | None = None
    older_than_days: int | None = Field(default=None, ge=0)
    keep_speech: bool = False
    delete_messages: bool = False


def _path(rel: str | None) -> Path:
    try:
        return storage.resolve_in_data(rel)
    except PermissionError as exc:
        raise ApiError(403, str(exc), "PATH_FORBIDDEN") from exc


@router.get("/api/storage")
async def get_usage(session: DbSession):
    return await storage.usage(session)


@router.patch("/api/storage/settings")
async def patch_settings(payload: StorageSettingsPatch, session: DbSession):
    return await storage.save_settings(session, payload.model_dump(exclude_none=True))


@router.post("/api/storage/cleanup")
async def run_cleanup():
    result = await storage.auto_cleanup(force=True)
    return {"ok": True, "result": result}


@router.post("/api/storage/chats/{chat_id}/clear")
async def clear_chat(chat_id: int, payload: ClearChatRequest, session: DbSession):
    chat = await session.get(Chat, chat_id)
    if chat is None:
        raise ApiError(404, "Чат не найден.", "CHAT_NOT_FOUND")
    result = await storage.clear_chat_files(
        session,
        chat_id,
        kinds=payload.kinds or None,
        older_than_days=payload.older_than_days or None,
        keep_speech=payload.keep_speech,
    )
    if payload.delete_messages:
        # Everything else of the chat (evicted rows, thumbs) goes with the messages.
        leftover = (
            await session.execute(select(MediaFile).where(MediaFile.chat_id == chat_id, MediaFile.abs_path.is_not(None)))
        ).scalars().all()
        await storage.evict(session, list(leftover))
        deleted = (await session.execute(delete(Message).where(Message.chat_id == chat_id))).rowcount
        chat.messages_cached = chat.media_cached = chat.bytes_cached = 0
        chat.live_enabled = False
        result["messages"] = int(deleted or 0)
        log.warning("Deleted the whole archive of chat #%s (%s messages)", chat_id, deleted)
    return result


# --------------------------------------------------------------------------
# file browser
# --------------------------------------------------------------------------


@router.get("/api/fs/list")
async def fs_list(path: str = ""):
    target = _path(path)
    if not target.is_dir():
        raise ApiError(404, "Папка не найдена.", "NOT_FOUND")
    rel = "" if target == settings.data_path.resolve() else storage.rel_of(target)
    size = None
    if rel:
        size, files = storage.dir_size(target)
    return {"path": rel, "entries": storage.list_dir(target), "size": size}


@router.get("/api/fs/download")
async def fs_download(path: str):
    target = _path(path)
    if not target.is_file():
        raise ApiError(404, "Файл не найден.", "NOT_FOUND")
    return FileResponse(target, filename=target.name)


@router.get("/api/fs/zip")
async def fs_zip(path: str = ""):
    target = _path(path)
    if not target.is_dir():
        raise ApiError(404, "Папка не найдена.", "NOT_FOUND")
    name = target.name or "tgvault-data"
    return StreamingResponse(
        storage.zip_stream(target, name),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{name}.zip"'},
    )


@router.delete("/api/fs")
async def fs_delete(path: str, session: DbSession):
    target = _path(path)
    root = settings.data_path.resolve()
    if target == root or target.parent == root:
        raise ApiError(400, "Корень и основные папки удалять нельзя — удаляйте содержимое.", "PROTECTED")
    if not target.exists():
        raise ApiError(404, "Не найдено.", "NOT_FOUND")
    if target.is_dir():
        shutil.rmtree(target)
        prefix = f"{target}/%"
        await session.execute(
            update(MediaFile)
            .where(MediaFile.abs_path.like(prefix))
            .values(status="evicted", abs_path=None, downloaded_at=None)
        )
    else:
        target.unlink()
        await session.execute(
            update(MediaFile)
            .where(MediaFile.abs_path == str(target))
            .values(status="evicted", abs_path=None, downloaded_at=None)
        )
    storage._dir_cache.clear()
    log.info("Deleted %s via the file browser", target)
    return {"ok": True}
