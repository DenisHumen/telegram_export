"""``/api/session`` — sign in / sign out of the web UI, and "who am I"."""

from __future__ import annotations

import logging
import time
from collections import deque
from datetime import timedelta

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.api.access import CurrentPrincipal, invalidate_cache
from app.api.deps import ApiError, CommitRoute, DbSession
from app.config import settings
from app.db.base import utcnow
from app.db.models import AppSession, AppUser
from app.security import SESSION_COOKIE, hash_password, new_token, token_hash, verify_password

log = logging.getLogger("tgvault.api.session")

router = APIRouter(prefix="/api/session", tags=["session"], route_class=CommitRoute)

#: Failed logins per client IP within the window before answering 429.
_MAX_FAILURES = 8
_WINDOW = 600.0
_failures: dict[str, deque[float]] = {}


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def _throttled(ip: str) -> bool:
    now = time.monotonic()
    bucket = _failures.setdefault(ip, deque())
    while bucket and now - bucket[0] > _WINDOW:
        bucket.popleft()
    return len(bucket) >= _MAX_FAILURES


def _record_failure(ip: str) -> None:
    _failures.setdefault(ip, deque()).append(time.monotonic())
    if len(_failures) > 5000:
        _failures.clear()


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=8, max_length=256)


@router.post("/login")
async def login(payload: LoginRequest, request: Request, response: Response, session: DbSession):
    ip = _client_ip(request)
    if _throttled(ip):
        raise ApiError(429, "Слишком много неудачных попыток. Подождите 10 минут.", "TOO_MANY_ATTEMPTS")

    user = (
        await session.execute(
            select(AppUser).where(AppUser.username == payload.username.strip().lower())
        )
    ).scalars().first()
    if user is None or not verify_password(payload.password, user.password_hash):
        _record_failure(ip)
        log.warning("Failed web login for %r from %s", payload.username[:64], ip)
        raise ApiError(401, "Неверный логин или пароль.", "BAD_CREDENTIALS")
    if not user.is_active:
        raise ApiError(403, "Учётная запись отключена администратором.", "USER_DISABLED")

    token = new_token()
    now = utcnow()
    session.add(
        AppSession(
            user_id=user.id,
            token_hash=token_hash(token),
            created_at=now,
            last_seen_at=now,
            expires_at=now + timedelta(days=settings.session_days),
            ip=ip[:64],
            user_agent=(request.headers.get("user-agent") or "")[:255] or None,
        )
    )
    user.last_login_at = now
    # Housekeeping: drop this user's expired sessions.
    await session.execute(
        delete(AppSession).where(AppSession.user_id == user.id, AppSession.expires_at < now)
    )
    await session.flush()

    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=settings.session_days * 86400,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )
    log.info("Web login: %s from %s", user.username, ip)
    return {"ok": True}


@router.post("/logout")
async def logout(request: Request, response: Response, session: DbSession):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        await session.execute(delete(AppSession).where(AppSession.token_hash == token_hash(token)))
        invalidate_cache()
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@router.get("/me")
async def me(request: Request):
    principal = getattr(request.state, "principal", None)
    if principal is None:
        raise ApiError(401, "Требуется вход в систему.", "AUTH_REQUIRED")
    return principal.to_dict()


@router.post("/password")
async def change_password(
    payload: ChangePasswordRequest, principal: CurrentPrincipal, session: DbSession
):
    user = await session.get(AppUser, principal.user_id)
    if user is None or not verify_password(payload.current_password, user.password_hash):
        raise ApiError(400, "Текущий пароль указан неверно.", "BAD_CREDENTIALS")
    user.password_hash = hash_password(payload.new_password)
    # Sign out every other browser of this user.
    await session.execute(
        delete(AppSession).where(
            AppSession.user_id == user.id, AppSession.id != principal.session_id
        )
    )
    invalidate_cache()
    return {"ok": True}
