"""``/api/ai`` — Claude settings and analyses."""

from __future__ import annotations

import logging

from fastapi import APIRouter
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.api.access import AdminPrincipal, CurrentPrincipal, ensure_chat_access, ensure_export_allowed
from app.api.deps import ApiError, CommitRoute, DbSession
from app.db.models import AiAnalysis, Chat, LibraryItem, MediaFile, Message
from app.services import claude_ai
from app.services import library as library_service

log = logging.getLogger("tgvault.api.ai")

router = APIRouter(prefix="/api/ai", tags=["ai"], route_class=CommitRoute)


class SettingsPatch(BaseModel):
    enabled: bool | None = None
    model: str | None = Field(default=None, max_length=64)
    effort: str | None = Field(default=None, pattern="^(low|medium|high|xhigh|max)$")
    max_tokens: int | None = Field(default=None, ge=1024, le=128000)
    fallbacks: bool | None = None
    include_images: bool | None = None
    video_frames: int | None = Field(default=None, ge=0, le=12)
    system_extra: str | None = Field(default=None, max_length=4000)
    api_key: str | None = Field(default=None, max_length=300)


class AnalyzeRequest(BaseModel):
    chat_id: int
    message_ids: list[int] = Field(min_length=1, max_length=100)
    media_id: int | None = None
    task: str = "analysis"
    prompt: str | None = Field(default=None, max_length=8000)
    model: str | None = Field(default=None, max_length=64)
    effort: str | None = Field(default=None, pattern="^(low|medium|high|xhigh|max)$")
    library_item_id: int | None = None


@router.get("/settings")
async def get_settings(session: DbSession, principal: CurrentPrincipal):
    data = claude_ai.public_settings(await claude_ai.load_settings(session))
    if not principal.is_admin:
        data.pop("system_extra", None)
        data.pop("api_key_masked", None)
    return data


@router.patch("/settings")
async def patch_settings(payload: SettingsPatch, session: DbSession, _admin: AdminPrincipal):
    patch = payload.model_dump(exclude_none=True)
    if "model" in patch and patch["model"] not in {m["id"] for m in claude_ai.MODELS}:
        raise ApiError(400, "Неизвестная модель.", "BAD_MODEL")
    cfg = await claude_ai.save_settings(session, patch)
    return claude_ai.public_settings(cfg)


@router.post("/analyze")
async def analyze(payload: AnalyzeRequest, session: DbSession, principal: CurrentPrincipal):
    ensure_chat_access(principal, payload.chat_id)
    ensure_export_allowed(principal)
    if payload.model and payload.model not in {m["id"] for m in claude_ai.MODELS}:
        raise ApiError(400, "Неизвестная модель.", "BAD_MODEL")
    chat = await session.get(Chat, payload.chat_id)
    if chat is None:
        raise ApiError(404, "Чат не найден.", "CHAT_NOT_FOUND")
    messages = (
        await session.execute(
            select(Message)
            .where(Message.chat_id == chat.id, Message.id.in_(payload.message_ids))
            .order_by(Message.date, Message.id)
        )
    ).scalars().all()
    if not messages:
        raise ApiError(404, "Сообщения не найдены.", "MESSAGE_NOT_FOUND")
    if payload.media_id:
        media = await session.get(MediaFile, payload.media_id)
        if media is None or media.chat_id != chat.id:
            raise ApiError(404, "Файл не найден.", "FILE_NOT_FOUND")
    try:
        record = await claude_ai.run_analysis(
            session,
            chat=chat,
            messages=list(messages),
            task=payload.task,
            prompt=payload.prompt,
            media_id=payload.media_id,
            user_id=principal.user_id,
            model=payload.model,
            effort=payload.effort,
            library_item_id=payload.library_item_id,
        )
    except claude_ai.ClaudeError as exc:
        raise ApiError(400, str(exc), "CLAUDE_ERROR") from exc

    # Saved items of these messages get the new analysis file right away.
    items = (
        await session.execute(
            select(LibraryItem).where(LibraryItem.message_id.in_([m.id for m in messages]))
        )
    ).scalars().all()
    for item in items:
        await library_service.sync_item(session, item)
    await session.commit()
    if items:
        await library_service.write_index()
    return claude_ai.serialize(record)


@router.get("/analyses")
async def list_analyses(
    session: DbSession,
    principal: CurrentPrincipal,
    chat_id: int,
    message_id: int | None = None,
    limit: int = 50,
):
    ensure_chat_access(principal, chat_id)
    query = select(AiAnalysis).where(AiAnalysis.chat_id == chat_id)
    if message_id:
        query = query.where(AiAnalysis.message_id == message_id)
    query = query.order_by(AiAnalysis.id.desc()).limit(max(1, min(200, limit)))
    return [claude_ai.serialize(r) for r in (await session.execute(query)).scalars().all()]


@router.delete("/analyses/{analysis_id}")
async def delete_analysis(analysis_id: int, session: DbSession, principal: CurrentPrincipal):
    record = await session.get(AiAnalysis, analysis_id)
    if record is None or not principal.can_see_chat(record.chat_id):
        raise ApiError(404, "Анализ не найден.", "NOT_FOUND")
    ensure_export_allowed(principal)
    await session.delete(record)
    return {"ok": True}
