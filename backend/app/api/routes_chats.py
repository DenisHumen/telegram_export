"""``/api/chats`` — chat details, statistics and the archived message browser."""

from __future__ import annotations

import logging
from datetime import datetime

from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel

from app.api.access import CurrentPrincipal, ensure_export_allowed
from app.api.deps import ApiError, CommitRoute, CurrentChat, DbSession
from app.db.models import Account, MediaFile
from app.services import chats as chats_service
from app.services.live import live, requeue_transcript, wake_transcriber
from app.tg import dialogs as dialogs_service

log = logging.getLogger("tgvault.api.chats")

router = APIRouter(prefix="/api/chats", tags=["chats"], route_class=CommitRoute)


@router.get("/{chat_id}")
async def get_chat(
    chat: CurrentChat, session: DbSession, principal: CurrentPrincipal, enrich: bool = False
):
    """Chat card. ``enrich=true`` also pulls the description/member count."""
    if enrich and principal.is_admin:
        account = await session.get(Account, chat.account_id)
        if account is not None and account.status == "authorized":
            await dialogs_service.enrich_chat(session, account, chat)
    await chats_service.refresh_counters(session, chat)
    from app.api.routes_pins import pinned_ids

    data = chats_service.serialize_chat(chat)
    data["pinned"] = chat.id in await pinned_ids(session, principal.user_id)
    return data


@router.get("/{chat_id}/stats")
async def get_stats(chat: CurrentChat, session: DbSession):
    return await chats_service.chat_stats(session, chat)


@router.get("/{chat_id}/messages")
async def list_messages(
    chat: CurrentChat,
    session: DbSession,
    search: str | None = None,
    media_type: str | None = None,
    sender_id: int | None = None,
    date_from: datetime | None = None,
    date_to: datetime | None = None,
    sort: str = "date",
    order: str = "desc",
    page: int = 1,
    page_size: int = 50,
):
    return await chats_service.list_messages(
        session,
        chat.id,
        search=search,
        media_type=media_type,
        sender_id=sender_id,
        date_from=date_from,
        date_to=date_to,
        sort=sort,
        order=order,
        page=page,
        page_size=page_size,
    )


class LiveToggle(BaseModel):
    enabled: bool


@router.post("/{chat_id}/live")
async def set_live(payload: LiveToggle, chat: CurrentChat, session: DbSession, principal: CurrentPrincipal):
    """Follow (or stop following) new messages of this chat in real time."""
    ensure_export_allowed(principal)
    chat.live_enabled = payload.enabled
    await session.flush()
    live.poke()
    return chats_service.serialize_chat(chat)


@router.post("/{chat_id}/media/{media_id}/transcribe")
async def transcribe_media(
    media_id: int, chat: CurrentChat, session: DbSession, principal: CurrentPrincipal
):
    """(Re)transcribe one voice / round-video file — downloads it first if needed."""
    media = await session.get(MediaFile, media_id)
    if media is None or media.chat_id != chat.id:
        raise ApiError(404, "Файл не найден.", "FILE_NOT_FOUND")
    if media.kind not in {"voice", "video_note", "audio", "video"}:
        raise ApiError(400, "Распознавать можно только голосовые, кружки, аудио и видео.", "BAD_KIND")

    transcript = await requeue_transcript(session, media)
    await session.flush()
    needs_download = not (media.status == "done" and media.abs_path and Path(media.abs_path).exists())
    if needs_download:
        account = await session.get(Account, chat.account_id)
        if account is None or account.status != "authorized":
            raise ApiError(400, "Файл не скачан, а аккаунт не в сети — скачать его нечем.", "NOT_AUTHORIZED")
        await session.commit()
        ok = await live.download_media(chat.account_id, media.id)
        if not ok:
            raise ApiError(502, "Не удалось скачать файл из Telegram.", "DOWNLOAD_FAILED")
    else:
        await session.commit()
    await wake_transcriber(media.id)
    from app.services.chats import serialize_transcript

    await session.refresh(transcript)
    return {"media_id": media.id, "transcript": serialize_transcript(transcript)}


@router.post("/{chat_id}/media/{media_id}/download")
async def download_media_now(
    media_id: int, chat: CurrentChat, session: DbSession, principal: CurrentPrincipal
):
    """Fetch one attachment that the export skipped (any size, any type)."""
    ensure_export_allowed(principal)
    media = await session.get(MediaFile, media_id)
    if media is None or media.chat_id != chat.id:
        raise ApiError(404, "Файл не найден.", "FILE_NOT_FOUND")
    if not (media.status == "done" and media.abs_path and Path(media.abs_path).exists()):
        account = await session.get(Account, chat.account_id)
        if account is None or account.status != "authorized":
            raise ApiError(400, "Аккаунт не в сети — скачать файл нечем.", "NOT_AUTHORIZED")
        await session.commit()
        if not await live.download_media(chat.account_id, media.id):
            raise ApiError(502, "Не удалось скачать файл из Telegram.", "DOWNLOAD_FAILED")
        await session.refresh(media)
    return chats_service.serialize_file(media)


@router.post("/{chat_id}/history/older")
async def load_older_history(chat: CurrentChat, session: DbSession, limit: int = 100):
    """Fetch the next page of older messages from Telegram into the archive."""
    account = await session.get(Account, chat.account_id)
    if account is None or account.status != "authorized":
        raise ApiError(400, "Аккаунт Telegram не в сети — историю загрузить нельзя.", "NOT_AUTHORIZED")
    await session.commit()
    try:
        return await live.fetch_older(chat.account_id, chat.id, max(10, min(200, limit)))
    except RuntimeError as exc:
        raise ApiError(502, str(exc), "HISTORY_FAILED") from exc
