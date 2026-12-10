"""Live feed: new messages of followed chats land in the archive by themselves.

Two sources, both feeding :meth:`LiveService.ingest`:

* Telethon ``NewMessage`` / ``MessageEdited`` handlers on every signed-in
  account — instant when Telegram pushes the update;
* a catch-up poll every ``TGV_LIVE_POLL_SECONDS`` that asks each followed chat
  for anything newer than the newest archived message. Telegram does not push
  updates of every channel reliably (and nothing at all while the app was
  down), so the poll is what makes the feed complete.

Voice notes, round videos and photos are downloaded right away (into
``data/live/…``) so the UI can play/preview them and the GPU worker can
transcribe them; bigger attachments are only listed and fetched by the next
export. Each stored or updated message is published on the bus as
``message_new`` / ``message_update`` with its ``chat_id``.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from telethon import events

from app.bus import bus
from app.config import settings
from app.db.base import utcnow
from app.db.models import Account, Chat, MediaFile, Message, Transcript
from app.db.session import session_scope
from app.services import chats as chats_service
from app.tg.extract import extract_file_info, extract_message, safe_filename, slugify
from app.tg.manager import manager

log = logging.getLogger("tgvault.live")

#: How many messages a never-archived chat gets when it starts being followed.
_SEED_LIMIT = 30
#: Upper bound for one catch-up round per chat.
_CATCHUP_LIMIT = 500
TRANSCRIBE_WAKE_KEY = "tgvault:transcribe:wake"


class LiveService:
    def __init__(self) -> None:
        self._task: asyncio.Task | None = None
        self._attached: dict[int, Any] = {}  # account_id -> client the handlers are on
        #: (account_id, tg_chat_id) -> chat pk, for chats with live_enabled.
        self._followed: dict[tuple[int, int], int] = {}
        self._entities: dict[int, Any] = {}
        self._locks: dict[int, asyncio.Lock] = {}
        self._download_sem = asyncio.Semaphore(4)
        self._wake = asyncio.Event()
        self._bg: set[asyncio.Task] = set()
        self._last_cleanup = 0.0

    # -- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        if not settings.live_enabled or self._task is not None:
            return
        self._task = asyncio.create_task(self._loop(), name="live-feed")
        log.info("Live feed started (poll every %ss)", settings.live_poll_seconds)

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self._task
            self._task = None
        for task in list(self._bg):
            task.cancel()
        for account_id, client in list(self._attached.items()):
            self._detach(account_id, client)

    def poke(self) -> None:
        """Run a round now (a chat was just followed, an account signed in)."""
        self._wake.set()

    async def _loop(self) -> None:
        await asyncio.sleep(3)  # let the accounts reconnect first
        while True:
            try:
                await self._tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("Live feed round failed")
            self._wake.clear()
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=max(10, settings.live_poll_seconds))

    async def _tick(self) -> None:
        from app.services import library as library_service

        try:
            await library_service.sync_stale()
        except Exception as exc:  # noqa: BLE001
            log.warning("Library refresh failed: %s", exc)

        # Hourly cache cleanup (no-op unless enabled in Хранилище).
        now = asyncio.get_running_loop().time()
        if now - self._last_cleanup > 3600:
            self._last_cleanup = now
            try:
                from app.services import storage as storage_service

                # Files deleted by hand must not stay "downloaded" in the UI.
                async with session_scope() as session:
                    fixed = await storage_service.reconcile_missing(session)
                if fixed["files"]:
                    log.info("Marked %s missing file(s) as evicted", fixed["files"])
                await storage_service.auto_cleanup()
            except Exception as exc:  # noqa: BLE001
                log.warning("Cache cleanup failed: %s", exc)

        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(Chat.id, Chat.account_id, Chat.tg_chat_id)
                    .join(Account, Account.id == Chat.account_id)
                    .where(Chat.live_enabled.is_(True), Account.status == "authorized")
                )
            ).all()
        self._followed = {(aid, tg): cid for cid, aid, tg in rows}

        accounts = {aid for (aid, _tg) in self._followed}
        for account_id in accounts:
            self._attach(account_id)

        from app.services.jobs import active_job_id

        for (account_id, _tg), chat_id in list(self._followed.items()):
            async with session_scope() as session:
                if await active_job_id(session, chat_id):
                    continue  # the export is reading this chat right now
            try:
                await self.catch_up(account_id, chat_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("Live catch-up failed for chat #%s: %s", chat_id, exc)

    # -- Telegram update handlers ------------------------------------------

    def _attach(self, account_id: int) -> None:
        handle = manager.get(account_id)
        if handle is None:
            return
        client = handle.client
        if self._attached.get(account_id) is client:
            return
        old = self._attached.pop(account_id, None)
        if old is not None:
            self._detach(account_id, old)

        async def on_message(event) -> None:
            await self._on_event(account_id, event, edited=False)

        async def on_edit(event) -> None:
            await self._on_event(account_id, event, edited=True)

        client.add_event_handler(on_message, events.NewMessage())
        client.add_event_handler(on_edit, events.MessageEdited())
        client._tgv_live_handlers = (on_message, on_edit)  # type: ignore[attr-defined]
        self._attached[account_id] = client
        log.info("Live handlers attached to account #%s", account_id)

    def _detach(self, account_id: int, client: Any) -> None:
        for handler in getattr(client, "_tgv_live_handlers", ()):
            with suppress(Exception):
                client.remove_event_handler(handler)
        self._attached.pop(account_id, None)

    async def _on_event(self, account_id: int, event, *, edited: bool) -> None:
        try:
            tg_chat_id = int(event.chat_id)
        except (TypeError, ValueError):
            return
        chat_id = self._followed.get((account_id, tg_chat_id))
        if chat_id is None:
            return
        try:
            await self.ingest(account_id, chat_id, [event.message])
        except Exception:  # noqa: BLE001
            log.exception("Could not store live message in chat #%s", chat_id)

    # -- catch-up -----------------------------------------------------------

    async def _entity(self, client, chat: Chat):
        cached = self._entities.get(chat.id)
        if cached is not None:
            return cached
        last: Exception | None = None
        for candidate in [chat.tg_chat_id] + ([chat.username] if chat.username else []):
            for resolver in (client.get_input_entity, client.get_entity):
                try:
                    entity = await resolver(candidate)
                    self._entities[chat.id] = entity
                    return entity
                except Exception as exc:  # noqa: BLE001
                    last = exc
        raise RuntimeError(f"не удалось открыть чат «{chat.title}»: {last}")

    async def catch_up(self, account_id: int, chat_id: int) -> int:
        handle = manager.get(account_id)
        if handle is None or not handle.client.is_connected():
            return 0
        lock = self._locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            async with session_scope() as session:
                chat = await session.get(Chat, chat_id)
                if chat is None:
                    return 0
                newest = await session.scalar(
                    select(func.max(Message.tg_message_id)).where(Message.chat_id == chat_id)
                )
                entity = await self._entity(handle.client, chat)

            fetched: list[Any] = []
            if newest:
                async for message in handle.client.iter_messages(
                    entity, min_id=int(newest), reverse=True, limit=_CATCHUP_LIMIT
                ):
                    fetched.append(message)
            else:
                async for message in handle.client.iter_messages(entity, limit=_SEED_LIMIT):
                    fetched.append(message)
                fetched.reverse()
        if fetched:
            await self.ingest(account_id, chat_id, fetched)
            log.info("Live: %s new message(s) in chat #%s", len(fetched), chat_id)
        return len(fetched)

    async def fetch_older(self, account_id: int, chat_id: int, limit: int = 100) -> dict[str, Any]:
        """Pull the next ``limit`` messages older than the oldest archived one.

        Called by the feed when the user scrolls past the start of the local
        archive, so the history loads from Telegram on demand.
        """
        handle = manager.get(account_id)
        if handle is None or not handle.client.is_connected():
            raise RuntimeError("Аккаунт Telegram не в сети.")
        lock = self._locks.setdefault(chat_id, asyncio.Lock())
        async with lock:
            async with session_scope() as session:
                chat = await session.get(Chat, chat_id)
                if chat is None:
                    raise RuntimeError("Чат не найден.")
                oldest = await session.scalar(
                    select(func.min(Message.tg_message_id)).where(Message.chat_id == chat_id)
                )
                entity = await self._entity(handle.client, chat)
            fetched: list[Any] = []
            async for message in handle.client.iter_messages(
                entity, offset_id=int(oldest or 0), limit=limit
            ):
                fetched.append(message)
        fetched.reverse()
        added = await self.ingest(account_id, chat_id, fetched, publish=False) if fetched else 0
        return {"fetched": len(fetched), "added": added, "exhausted": len(fetched) < limit}

    # -- storing -------------------------------------------------------------

    async def ingest(
        self, account_id: int, chat_id: int, messages: list[Any], *, publish: bool = True
    ) -> int:
        stored: list[tuple[int, bool]] = []  # (message pk, is_new)
        downloads: list[tuple[int, Any]] = []  # (media pk, telethon message)

        async with session_scope() as session:
            chat = await session.get(Chat, chat_id)
            if chat is None:
                return 0
            for message in messages:
                row = extract_message(message)
                if row is None:
                    continue
                db_row = (
                    await session.execute(
                        select(Message).where(
                            Message.chat_id == chat_id,
                            Message.tg_message_id == row["tg_message_id"],
                        )
                    )
                ).scalars().first()
                is_new = db_row is None
                if is_new:
                    db_row = Message(account_id=account_id, chat_id=chat_id, **row)
                    try:
                        async with session.begin_nested():
                            session.add(db_row)
                    except IntegrityError:
                        # An export stored the same message a moment ago.
                        is_new = False
                        db_row = (
                            await session.execute(
                                select(Message).where(
                                    Message.chat_id == chat_id,
                                    Message.tg_message_id == row["tg_message_id"],
                                )
                            )
                        ).scalars().first()
                        if db_row is None:
                            continue
                if not is_new:
                    for key, value in row.items():
                        if key == "raw":
                            continue
                        setattr(db_row, key, value)
                await session.flush()

                info = extract_file_info(message, row["media_type"])
                if info:
                    media = (
                        await session.execute(
                            select(MediaFile).where(
                                MediaFile.message_id == db_row.id, MediaFile.kind == info["kind"]
                            )
                        )
                    ).scalars().first()
                    if media is None:
                        media = MediaFile(
                            account_id=account_id,
                            chat_id=chat_id,
                            message_id=db_row.id,
                            tg_message_id=db_row.tg_message_id,
                            kind=info["kind"],
                            status="pending",
                        )
                        for key in (
                            "tg_file_id", "access_hash", "file_unique", "file_name", "ext",
                            "mime_type", "size", "width", "height", "duration",
                        ):
                            setattr(media, key, info[key])
                        session.add(media)
                        await session.flush()
                    if media.status != "done" and self._wants_download(info):
                        downloads.append((media.id, message))
                stored.append((db_row.id, is_new))

                if is_new and (
                    chat.last_message_id is None or db_row.tg_message_id >= (chat.last_message_id or 0)
                ):
                    chat.last_message_id = db_row.tg_message_id
                    chat.last_message_date = db_row.date

            new_count = sum(1 for _, is_new in stored if is_new)
            if new_count:
                chat.messages_cached = (chat.messages_cached or 0) + new_count

        if not stored:
            return 0
        if publish:
            await self._publish(chat_id, stored)
        if downloads:
            task = asyncio.create_task(
                self._download_all(
                    account_id, chat_id, downloads, [pk for pk, _ in stored] if publish else []
                ),
                name=f"live-dl-{chat_id}",
            )
            self._bg.add(task)
            task.add_done_callback(self._bg.discard)
        return sum(1 for _, is_new in stored if is_new)

    @staticmethod
    def _wants_download(info: dict[str, Any]) -> bool:
        if info["kind"] not in settings.live_kinds:
            return False
        size = info.get("size") or 0
        return size <= settings.live_max_download_mb * 1024 * 1024

    async def _publish(self, chat_id: int, stored: list[tuple[int, bool]]) -> None:
        async with session_scope() as session:
            ids = [pk for pk, _ in stored]
            rows = (
                await session.execute(select(Message).where(Message.id.in_(ids)))
            ).scalars().all()
            files = await chats_service.files_for_messages(session, ids)
            new_ids = {pk for pk, is_new in stored if is_new}
            for row in sorted(rows, key=lambda r: r.tg_message_id):
                await bus.publish(
                    "message_new" if row.id in new_ids else "message_update",
                    {
                        "chat_id": chat_id,
                        "message": chats_service.serialize_message(row, files.get(row.id, [])),
                    },
                )

    # -- downloads -----------------------------------------------------------

    def _target_dir(self, account_id: int, chat: Chat, kind: str) -> Path:
        slug = slugify(chat.username or chat.title or "") or f"chat{chat.tg_chat_id}"
        return settings.data_path / "live" / str(account_id) / f"{slug}_{abs(chat.tg_chat_id)}" / kind

    async def download_media(self, account_id: int, media_id: int, message: Any | None = None) -> bool:
        """Fetch one attachment into ``data/live``. Returns True on success."""
        handle = manager.get(account_id)
        if handle is None:
            return False
        async with session_scope() as session:
            media = await session.get(MediaFile, media_id)
            if media is None:
                return False
            if media.status == "done" and media.abs_path and Path(media.abs_path).exists():
                return True
            chat = await session.get(Chat, media.chat_id)
            target_dir = self._target_dir(account_id, chat, media.kind)
            name = safe_filename(f"{media.tg_message_id}_{media.file_name or media.kind}", 200)
            tg_message_id = media.tg_message_id
            media.status = "downloading"

        async with self._download_sem:
            try:
                if message is None:
                    entity = await self._entity(handle.client, chat)
                    message = await handle.client.get_messages(entity, ids=tg_message_id)
                if message is None:
                    raise RuntimeError("сообщение удалено в Telegram")
                target_dir.mkdir(parents=True, exist_ok=True)
                target = target_dir / name
                result = await handle.client.download_media(message, file=str(target))
                if not result:
                    raise RuntimeError("Telegram не отдал файл")
                path = Path(result)
                ok = True
                error = None
            except Exception as exc:  # noqa: BLE001
                ok, error, path = False, str(exc)[:500], None

        async with session_scope() as session:
            media = await session.get(MediaFile, media_id)
            if media is None:
                return False
            media.attempts = (media.attempts or 0) + 1
            if ok and path is not None:
                media.status = "done"
                media.abs_path = str(path)
                media.rel_path = str(path.relative_to(settings.data_path))
                media.size = media.size or path.stat().st_size
                media.downloaded_at = utcnow()
                media.error = None
            else:
                media.status = "failed"
                media.error = error
                log.warning("Live download of media #%s failed: %s", media_id, error)
        if ok and media.kind in settings.transcribe_kind_set:
            await wake_transcriber(media_id)
        return ok

    async def _download_all(
        self, account_id: int, chat_id: int, items: list[tuple[int, Any]], message_ids: list[int]
    ) -> None:
        for media_id, message in items:
            await self.download_media(account_id, media_id, message)
        if message_ids:
            await self._publish(chat_id, [(pk, False) for pk in message_ids])
        else:
            # History backfill: one refresh for the whole batch.
            await bus.publish("message_update", {"chat_id": chat_id, "message": None})


async def wake_transcriber(media_id: int | None = None) -> None:
    """Nudge the GPU worker so it does not wait for its next poll."""
    redis = bus.redis
    if redis is None:
        return
    with suppress(Exception):
        await redis.lpush(TRANSCRIBE_WAKE_KEY, str(media_id or 0))
        await redis.ltrim(TRANSCRIBE_WAKE_KEY, 0, 100)


async def requeue_transcript(session, media: MediaFile) -> Transcript:
    transcript = (
        await session.execute(select(Transcript).where(Transcript.media_id == media.id))
    ).scalars().first()
    if transcript is None:
        transcript = Transcript(
            media_id=media.id, message_id=media.message_id, chat_id=media.chat_id
        )
        session.add(transcript)
    transcript.status = "queued"
    transcript.error = None
    transcript.attempts = 0
    await session.flush()
    return transcript


live = LiveService()
