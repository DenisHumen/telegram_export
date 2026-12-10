"""``/api/accounts`` — CRUD plus connect/logout/sync."""

from __future__ import annotations

import logging

from fastapi import APIRouter

from app.api.access import AdminPrincipal, CurrentPrincipal
from app.api.deps import ApiError, CommitRoute, CurrentAccount, DbSession
from app.api.schemas import AccountCreate, AccountUpdate, SyncRequest
from app.bus import bus
from app.services import accounts as accounts_service
from app.services import chats as chats_service
from app.tg import auth as auth_service
from app.tg import dialogs as dialogs_service
from app.tg.manager import manager

log = logging.getLogger("tgvault.api.accounts")

router = APIRouter(prefix="/api", tags=["accounts"], route_class=CommitRoute)


@router.get("/accounts")
async def list_accounts(session: DbSession, principal: CurrentPrincipal):
    items = await accounts_service.list_accounts(session)
    if principal.sees_all:
        return items
    from sqlalchemy import select

    from app.db.models import Chat

    visible = set(
        (
            await session.execute(
                select(Chat.account_id).where(Chat.id.in_(principal.chat_ids or {0}))
            )
        ).scalars().all()
    )
    return [_restricted_view(item) for item in items if item["id"] in visible]


def _restricted_view(item: dict) -> dict:
    """What a non-admin may know about an account: who it is, not its secrets."""
    hidden = {"phone": None, "api_id": None, "proxy": None, "last_error": None}
    return {**item, **hidden}


@router.post("/accounts", status_code=201)
async def create_account(payload: AccountCreate, session: DbSession, _admin: AdminPrincipal):
    try:
        account = await accounts_service.create_account(
            session,
            label=payload.label,
            api_id=payload.api_id,
            api_hash=payload.api_hash,
            proxy=payload.proxy,
        )
    except ValueError as exc:
        raise ApiError(400, str(exc), "API_CREDENTIALS_REQUIRED") from exc
    data = await accounts_service.serialize(session, account)
    await bus.publish("account", data)
    return data


@router.get("/accounts/{account_id}")
async def get_account(account: CurrentAccount, session: DbSession, principal: CurrentPrincipal):
    data = await accounts_service.serialize(session, account)
    return data if principal.is_admin else _restricted_view(data)


@router.patch("/accounts/{account_id}")
async def update_account(payload: AccountUpdate, account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    if payload.label is not None:
        account.label = payload.label.strip() or account.label
    if payload.proxy is not None:
        account.proxy = payload.proxy.strip() or None
        # The proxy is baked into the client at construction time.
        await manager.disconnect(account.id)
    await session.flush()
    data = await accounts_service.serialize(session, account)
    await bus.publish("account", data)
    return data


@router.delete("/accounts/{account_id}")
async def delete_account(account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    account_id = account.id
    await accounts_service.delete_account(session, account)
    await bus.publish("account", {"id": account_id, "deleted": True})
    return {"ok": True}


@router.post("/accounts/{account_id}/connect")
async def connect_account(account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    """Bring the client online from the stored session."""
    if not account.session_enc:
        raise ApiError(400, "Для этого аккаунта ещё нет сохранённой сессии.", "NO_SESSION")
    handle = await manager.get_or_create(account)
    if await handle.client.is_user_authorized():
        await auth_service.finalize_login(session, account, handle)
    else:
        account.status = "unauthorized"
        account.last_error = "Сессия недействительна — требуется повторный вход."
        await session.flush()
    data = await accounts_service.serialize(session, account)
    await bus.publish("account", data)
    return data


@router.post("/accounts/{account_id}/logout")
async def logout_account(account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    await auth_service.logout(session, account)
    data = await accounts_service.serialize(session, account)
    await bus.publish("account", data)
    return data


@router.get("/accounts/{account_id}/stats")
async def account_stats(account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    return await accounts_service.stats(session, account)


@router.post("/accounts/{account_id}/chats/sync")
async def sync_chats(payload: SyncRequest, account: CurrentAccount, session: DbSession, _admin: AdminPrincipal):
    if account.status != "authorized":
        raise ApiError(400, "Аккаунт не авторизован.", "NOT_AUTHORIZED")
    try:
        result = await dialogs_service.sync_dialogs(
            session,
            account,
            archived=payload.archived,
            limit=payload.limit,
            with_avatars=payload.with_avatars,
        )
    except PermissionError as exc:
        raise ApiError(401, str(exc), "NOT_AUTHORIZED") from exc
    except Exception as exc:  # noqa: BLE001
        log.exception("Chat sync failed for account #%s", account.id)
        raise ApiError(502, f"Не удалось синхронизировать чаты: {exc}", "SYNC_FAILED") from exc
    return result


@router.get("/accounts/{account_id}/chats")
async def list_chats(
    account: CurrentAccount,
    session: DbSession,
    principal: CurrentPrincipal,
    search: str | None = None,
    kind: str = "all",
    sort: str = "last_message",
    order: str = "desc",
    page: int = 1,
    page_size: int = 50,
    only_cached: bool = False,
):
    result = await chats_service.list_chats(
        session,
        account.id,
        search=search,
        kind=kind,
        sort=sort,
        order=order,
        page=page,
        page_size=page_size,
        only_cached=only_cached,
        chat_ids=None if principal.sees_all else principal.chat_ids,
    )
    from app.api.routes_pins import pinned_ids

    mine = await pinned_ids(session, principal.user_id)
    for item in result["items"]:
        item["pinned"] = item["id"] in mine
    return result
