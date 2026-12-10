"""``/api/users`` — administrator manages web-UI users and their chat access."""

from __future__ import annotations

import logging
import re

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from app.api.access import AdminPrincipal, invalidate_cache, require_admin
from app.api.deps import ApiError, CommitRoute, DbSession
from app.db.models import Account, AppSession, AppUser, AppUserChat, Chat
from app.security import hash_password

log = logging.getLogger("tgvault.api.users")

router = APIRouter(
    prefix="/api/users",
    tags=["users"],
    route_class=CommitRoute,
    dependencies=[Depends(require_admin)],
)

_USERNAME = re.compile(r"^[a-z0-9._-]{2,64}$")


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    display_name: str | None = Field(default=None, max_length=128)
    password: str = Field(min_length=8, max_length=256)
    role: str = Field(default="viewer", pattern="^(admin|editor|viewer)$")
    all_chats: bool = False
    can_export: bool = False
    chat_ids: list[int] = Field(default_factory=list)


class UserUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, min_length=8, max_length=256)
    role: str | None = Field(default=None, pattern="^(admin|editor|viewer)$")
    is_active: bool | None = None
    all_chats: bool | None = None
    can_export: bool | None = None
    chat_ids: list[int] | None = None


async def _serialize(session, user: AppUser) -> dict:
    rows = (
        await session.execute(
            select(Chat.id, Chat.title, Chat.kind, Chat.account_id, Chat.username)
            .join(AppUserChat, AppUserChat.chat_id == Chat.id)
            .where(AppUserChat.user_id == user.id)
            .order_by(Chat.title)
        )
    ).all()
    sessions = int(
        await session.scalar(
            select(func.count(AppSession.id)).where(AppSession.user_id == user.id)
        )
        or 0
    )
    return {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "role": user.role,
        "is_active": bool(user.is_active),
        "all_chats": bool(user.all_chats),
        "can_export": bool(user.can_export),
        "chats": [
            {"id": cid, "title": title, "kind": kind, "account_id": aid, "username": uname}
            for cid, title, kind, aid, uname in rows
        ],
        "sessions": sessions,
        "created_at": user.created_at.isoformat(timespec="seconds") + "Z",
        "last_login_at": (
            user.last_login_at.isoformat(timespec="seconds") + "Z" if user.last_login_at else None
        ),
    }


async def _set_chats(session, user: AppUser, chat_ids: list[int]) -> None:
    wanted = set(chat_ids)
    if wanted:
        found = set(
            (await session.execute(select(Chat.id).where(Chat.id.in_(wanted)))).scalars().all()
        )
        missing = wanted - found
        if missing:
            raise ApiError(400, f"Чаты не найдены: {sorted(missing)}", "CHAT_NOT_FOUND")
    await session.execute(delete(AppUserChat).where(AppUserChat.user_id == user.id))
    for chat_id in sorted(wanted):
        session.add(AppUserChat(user_id=user.id, chat_id=chat_id))


async def _admins_left(session, excluding: int) -> int:
    return int(
        await session.scalar(
            select(func.count(AppUser.id)).where(
                AppUser.role == "admin", AppUser.is_active.is_(True), AppUser.id != excluding
            )
        )
        or 0
    )


@router.get("")
async def list_users(session: DbSession):
    users = (await session.execute(select(AppUser).order_by(AppUser.id))).scalars().all()
    return [await _serialize(session, user) for user in users]


@router.post("", status_code=201)
async def create_user(payload: UserCreate, session: DbSession, admin: AdminPrincipal):
    username = payload.username.strip().lower()
    if not _USERNAME.match(username):
        raise ApiError(
            400, "Логин: 2–64 символа, латиница, цифры, точка, дефис, подчёркивание.", "BAD_USERNAME"
        )
    exists = await session.scalar(select(AppUser.id).where(AppUser.username == username))
    if exists:
        raise ApiError(409, "Пользователь с таким логином уже есть.", "USERNAME_TAKEN")
    user = AppUser(
        username=username,
        display_name=(payload.display_name or "").strip() or None,
        password_hash=hash_password(payload.password),
        role=payload.role,
        all_chats=payload.all_chats or payload.role == "admin",
        can_export=payload.role in {"admin", "editor"},
    )
    session.add(user)
    await session.flush()
    await _set_chats(session, user, payload.chat_ids)
    await session.flush()
    invalidate_cache()
    log.info("User %s created by %s", username, admin.username)
    return await _serialize(session, user)


@router.patch("/{user_id}")
async def update_user(user_id: int, payload: UserUpdate, session: DbSession, admin: AdminPrincipal):
    user = await session.get(AppUser, user_id)
    if user is None:
        raise ApiError(404, "Пользователь не найден.", "USER_NOT_FOUND")

    demoting = (payload.role is not None and payload.role != "admin" and user.role == "admin") or (
        payload.is_active is False and user.role == "admin"
    )
    if demoting and await _admins_left(session, user.id) == 0:
        raise ApiError(400, "Нельзя убрать последнего активного администратора.", "LAST_ADMIN")

    if payload.display_name is not None:
        user.display_name = payload.display_name.strip() or None
    if payload.role is not None:
        user.role = payload.role
        user.can_export = payload.role in {"admin", "editor"}
    if payload.is_active is not None:
        user.is_active = payload.is_active
    if payload.all_chats is not None:
        user.all_chats = payload.all_chats
    if payload.chat_ids is not None:
        await _set_chats(session, user, payload.chat_ids)
    if payload.password:
        user.password_hash = hash_password(payload.password)
        await session.execute(delete(AppSession).where(AppSession.user_id == user.id))
    if payload.is_active is False:
        await session.execute(delete(AppSession).where(AppSession.user_id == user.id))
    await session.flush()
    invalidate_cache()
    log.info("User %s updated by %s", user.username, admin.username)
    return await _serialize(session, user)


@router.delete("/{user_id}")
async def delete_user(user_id: int, session: DbSession, admin: AdminPrincipal):
    user = await session.get(AppUser, user_id)
    if user is None:
        raise ApiError(404, "Пользователь не найден.", "USER_NOT_FOUND")
    if user.id == admin.user_id:
        raise ApiError(400, "Нельзя удалить самого себя.", "SELF_DELETE")
    if user.role == "admin" and await _admins_left(session, user.id) == 0:
        raise ApiError(400, "Нельзя удалить последнего администратора.", "LAST_ADMIN")
    await session.delete(user)
    await session.flush()
    invalidate_cache()
    log.info("User %s deleted by %s", user.username, admin.username)
    return {"ok": True}


@router.post("/{user_id}/logout-all")
async def logout_everywhere(user_id: int, session: DbSession):
    await session.execute(delete(AppSession).where(AppSession.user_id == user_id))
    invalidate_cache()
    return {"ok": True}


@router.get("/chat-options")
async def chat_options(session: DbSession, search: str | None = None, limit: int = 300):
    """Chats an administrator can grant, archived ones first."""
    query = (
        select(
            Chat.id, Chat.title, Chat.kind, Chat.username, Chat.messages_cached,
            Account.id, Account.label, Account.username,
        )
        .join(Account, Account.id == Chat.account_id)
    )
    if search:
        pattern = f"%{search.strip()}%"
        query = query.where((Chat.title.like(pattern)) | (Chat.username.like(pattern)))
    query = query.order_by(Chat.messages_cached.desc(), Chat.title).limit(max(1, min(1000, limit)))
    rows = (await session.execute(query)).all()
    return [
        {
            "id": cid,
            "title": title,
            "kind": kind,
            "username": uname,
            "messages_cached": cached,
            "account_id": aid,
            "account_label": alabel or (f"@{ausername}" if ausername else f"#{aid}"),
        }
        for cid, title, kind, uname, cached, aid, alabel, ausername in rows
    ]
