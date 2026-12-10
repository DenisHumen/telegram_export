"""``/api/pins`` — each user's own pinned chats (shown in the sidebar)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel
from sqlalchemy import delete, func, select

from app.api.access import CurrentPrincipal, ensure_chat_access
from app.api.deps import ApiError, CommitRoute, DbSession
from app.db.models import AppUserPin, Chat
from app.services import chats as chats_service

router = APIRouter(prefix="/api/pins", tags=["pins"], route_class=CommitRoute)


class ReorderRequest(BaseModel):
    chat_ids: list[int]


async def pinned_ids(session, user_id: int) -> set[int]:
    return set(
        (await session.execute(select(AppUserPin.chat_id).where(AppUserPin.user_id == user_id))).scalars().all()
    )


@router.get("")
async def list_pins(session: DbSession, principal: CurrentPrincipal):
    rows = (
        await session.execute(
            select(Chat)
            .join(AppUserPin, AppUserPin.chat_id == Chat.id)
            .where(AppUserPin.user_id == principal.user_id)
            .order_by(AppUserPin.position, AppUserPin.id)
        )
    ).scalars().all()
    return [
        {**chats_service.serialize_chat(chat), "pinned": True}
        for chat in rows
        if principal.can_see_chat(chat.id)
    ]


@router.put("/{chat_id}")
async def pin_chat(chat_id: int, session: DbSession, principal: CurrentPrincipal):
    ensure_chat_access(principal, chat_id)
    if await session.get(Chat, chat_id) is None:
        raise ApiError(404, "Чат не найден.", "CHAT_NOT_FOUND")
    exists = await session.scalar(
        select(AppUserPin.id).where(AppUserPin.user_id == principal.user_id, AppUserPin.chat_id == chat_id)
    )
    if not exists:
        last = await session.scalar(
            select(func.coalesce(func.max(AppUserPin.position), 0)).where(AppUserPin.user_id == principal.user_id)
        )
        session.add(AppUserPin(user_id=principal.user_id, chat_id=chat_id, position=int(last or 0) + 1))
    return {"ok": True, "pinned": True}


@router.delete("/{chat_id}")
async def unpin_chat(chat_id: int, session: DbSession, principal: CurrentPrincipal):
    await session.execute(
        delete(AppUserPin).where(AppUserPin.user_id == principal.user_id, AppUserPin.chat_id == chat_id)
    )
    return {"ok": True, "pinned": False}


@router.post("/reorder")
async def reorder(payload: ReorderRequest, session: DbSession, principal: CurrentPrincipal):
    pins = (
        await session.execute(select(AppUserPin).where(AppUserPin.user_id == principal.user_id))
    ).scalars().all()
    order = {chat_id: index for index, chat_id in enumerate(payload.chat_ids)}
    for pin in pins:
        pin.position = order.get(pin.chat_id, len(order) + pin.position)
    return {"ok": True}
