"""Who is calling, and what may they see.

Every ``/api``, ``/ws`` and ``/docs`` request goes through
:class:`AuthMiddleware`, which turns the session cookie into a
:class:`Principal` (or answers 401). Routes then ask the principal:

* ``require_admin`` — accounts, Telegram sign-in, logs, users;
* ``principal.can_see_chat(chat_id)`` — everything that belongs to a chat
  (messages, files, stats, export jobs, live events).

The principal is cached for a few seconds per token so a busy page does not
hit MySQL on every request; any change to users/sessions clears the cache.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Annotated, Any

from fastapi import Depends, Request
from sqlalchemy import select

from app.config import settings
from app.db.base import utcnow
from app.db.models import AppSession, AppUser, AppUserChat
from app.db.session import session_scope
from app.security import CSRF_HEADER, SESSION_COOKIE, token_hash

log = logging.getLogger("tgvault.access")

_CACHE_TTL = 5.0
_TOUCH_EVERY = timedelta(minutes=5)


@dataclass
class Principal:
    user_id: int
    session_id: int
    username: str
    display_name: str | None
    role: str
    all_chats: bool
    can_export: bool
    chat_ids: frozenset[int] = field(default_factory=frozenset)

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"

    @property
    def is_editor(self) -> bool:
        """May export, download, save to the library and run Claude."""
        return self.role in {"admin", "editor"} or self.can_export

    @property
    def sees_all(self) -> bool:
        return self.is_admin or self.all_chats

    def can_see_chat(self, chat_id: int | None) -> bool:
        if chat_id is None:
            return self.sees_all
        return self.sees_all or chat_id in self.chat_ids

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.user_id,
            "username": self.username,
            "display_name": self.display_name,
            "role": self.role,
            "is_admin": self.is_admin,
            "all_chats": self.sees_all,
            "can_export": self.is_editor,
            "chat_ids": sorted(self.chat_ids),
        }


_cache: dict[str, tuple[float, Principal | None]] = {}


def invalidate_cache() -> None:
    _cache.clear()


async def load_principal(token: str | None) -> Principal | None:
    if not token:
        return None
    digest = token_hash(token)
    now_mono = time.monotonic()
    cached = _cache.get(digest)
    if cached and now_mono - cached[0] < _CACHE_TTL:
        return cached[1]

    principal: Principal | None = None
    async with session_scope() as session:
        row = (
            await session.execute(
                select(AppSession, AppUser)
                .join(AppUser, AppUser.id == AppSession.user_id)
                .where(AppSession.token_hash == digest)
            )
        ).first()
        if row is not None:
            app_session, user = row
            now = utcnow()
            if app_session.expires_at > now and user.is_active:
                if now - app_session.last_seen_at > _TOUCH_EVERY:
                    # Sliding expiry: an active browser stays signed in.
                    app_session.last_seen_at = now
                    app_session.expires_at = now + timedelta(days=settings.session_days)
                chat_ids: frozenset[int] = frozenset()
                if not (user.is_admin or user.all_chats):
                    chat_ids = frozenset(
                        (
                            await session.execute(
                                select(AppUserChat.chat_id).where(AppUserChat.user_id == user.id)
                            )
                        ).scalars().all()
                    )
                principal = Principal(
                    user_id=user.id,
                    session_id=app_session.id,
                    username=user.username,
                    display_name=user.display_name,
                    role=user.role,
                    all_chats=bool(user.all_chats),
                    can_export=bool(user.can_export),
                    chat_ids=chat_ids,
                )
    if len(_cache) > 2000:
        _cache.clear()
    _cache[digest] = (now_mono, principal)
    return principal


def _cookie_from_scope(scope: dict) -> str | None:
    for name, value in scope.get("headers") or []:
        if name == b"cookie":
            for part in value.decode("latin-1").split(";"):
                key, _, val = part.strip().partition("=")
                if key == SESSION_COOKIE:
                    return val
    return None


def _header(scope: dict, wanted: bytes) -> str | None:
    for name, value in scope.get("headers") or []:
        if name == wanted:
            return value.decode("latin-1")
    return None


_PUBLIC_PREFIXES = ("/api/session/",)
_UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}


def _protected(path: str) -> bool:
    return (
        path.startswith("/api/")
        or path == "/ws"
        or path.startswith("/docs")
        or path == "/openapi.json"
    )


class AuthMiddleware:
    """Pure ASGI middleware (works for HTTP and WebSocket alike)."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        kind = scope.get("type")
        if kind not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        path: str = scope.get("path", "")
        if not _protected(path):
            return await self.app(scope, receive, send)

        method = scope.get("method", "GET")
        if kind == "http" and method in _UNSAFE and _header(scope, CSRF_HEADER.encode()) is None:
            return await _json(send, 403, "Запрос отклонён (нет заголовка X-Requested-With).", "CSRF")

        if any(path.startswith(prefix) for prefix in _PUBLIC_PREFIXES):
            principal = await load_principal(_cookie_from_scope(scope))
            scope.setdefault("state", {})["principal"] = principal
            return await self.app(scope, receive, send)

        principal = await load_principal(_cookie_from_scope(scope))
        if principal is None:
            if kind == "websocket":
                await send({"type": "websocket.close", "code": 4401})
                return
            return await _json(send, 401, "Требуется вход в систему.", "AUTH_REQUIRED")

        if (path.startswith("/docs") or path == "/openapi.json") and not principal.is_admin:
            return await _json(send, 403, "Только для администратора.", "FORBIDDEN")

        scope.setdefault("state", {})["principal"] = principal
        return await self.app(scope, receive, send)


async def _json(send, status: int, detail: str, code: str) -> None:
    body = json.dumps({"detail": detail, "code": code}, ensure_ascii=False).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json; charset=utf-8"),
                (b"content-length", str(len(body)).encode()),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


# --------------------------------------------------------------------------
# FastAPI dependencies
# --------------------------------------------------------------------------


def get_principal(request: Request) -> Principal:
    from app.api.deps import ApiError

    principal = getattr(request.state, "principal", None)
    if principal is None:
        raise ApiError(401, "Требуется вход в систему.", "AUTH_REQUIRED")
    return principal


CurrentPrincipal = Annotated[Principal, Depends(get_principal)]


def require_admin(principal: CurrentPrincipal) -> Principal:
    from app.api.deps import ApiError

    if not principal.is_admin:
        raise ApiError(403, "Это действие доступно только администратору.", "FORBIDDEN")
    return principal


AdminPrincipal = Annotated[Principal, Depends(require_admin)]


def ensure_chat_access(principal: Principal, chat_id: int | None) -> None:
    from app.api.deps import ApiError

    if not principal.can_see_chat(chat_id):
        # 404, not 403: do not reveal which chats exist.
        raise ApiError(404, "Чат не найден или нет доступа.", "CHAT_NOT_FOUND")


def ensure_export_allowed(principal: Principal) -> None:
    from app.api.deps import ApiError

    if not principal.is_editor:
        raise ApiError(
            403, "Ваша роль — наблюдатель: экспорт, сохранение и Claude недоступны.", "FORBIDDEN"
        )
