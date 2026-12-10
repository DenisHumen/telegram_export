"""Disk usage, cache eviction and the server-side file browser helpers.

"Cache" here means downloaded media files (``data/exports`` and
``data/live``). Evicting a file deletes it from disk and marks its
``media_files`` row ``evicted``: the message, its text and transcript stay,
and the file can be fetched again from Telegram with one click. Library items
are hard links, so their copies survive eviction of the original.

Automatic cleanup (settings key ``storage``) runs hourly from the live-feed
loop and applies, in order:
  * ``live_max_age_days`` — drop live-feed files older than N days;
  * ``max_cache_gb`` — keep the media cache under N GB (oldest first);
  * ``min_free_gb`` — keep at least N GB free on the data disk.
Voice notes / round videos can be exempted (``keep_speech``).
"""

from __future__ import annotations

import io
import logging
import os
import shutil
import time
import zipfile
from datetime import timedelta
from pathlib import Path
from typing import Any, Iterator

from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.base import utcnow
from app.db.models import Chat, MediaFile, Setting
from app.db.session import session_scope

log = logging.getLogger("tgvault.storage")

SETTINGS_KEY = "storage"
DEFAULTS: dict[str, Any] = {
    "auto_enabled": False,
    "live_max_age_days": 0,
    "max_cache_gb": 0,
    "min_free_gb": 20,
    "keep_speech": True,
    "last_run_at": None,
    "last_run_result": None,
}
SPEECH = ("voice", "video_note")
#: Never listed, downloaded or deleted through the file browser.
PROTECTED_NAMES = {"secret.key", "admin_password.txt"}
TOP_DIRS = ("exports", "live", "library", "avatars", "logs")


# --------------------------------------------------------------------------
# settings
# --------------------------------------------------------------------------


async def load_settings(session: AsyncSession) -> dict[str, Any]:
    row = await session.get(Setting, SETTINGS_KEY)
    data = dict(DEFAULTS)
    if row is not None and isinstance(row.svalue, dict):
        data.update({k: v for k, v in row.svalue.items() if k in DEFAULTS})
    return data


async def save_settings(session: AsyncSession, patch: dict[str, Any]) -> dict[str, Any]:
    data = await load_settings(session)
    data.update({k: v for k, v in patch.items() if k in DEFAULTS})
    row = await session.get(Setting, SETTINGS_KEY)
    if row is None:
        session.add(Setting(skey=SETTINGS_KEY, svalue=data))
    else:
        row.svalue = data
    await session.flush()
    return data


# --------------------------------------------------------------------------
# usage
# --------------------------------------------------------------------------

_dir_cache: dict[str, tuple[float, int, int]] = {}


def dir_size(path: Path) -> tuple[int, int]:
    """(bytes, files) of a directory tree, cached for a minute."""
    key = str(path)
    cached = _dir_cache.get(key)
    if cached and time.monotonic() - cached[0] < 60:
        return cached[1], cached[2]
    total = count = 0
    if path.exists():
        for root, _dirs, files in os.walk(path):
            for name in files:
                try:
                    total += os.lstat(os.path.join(root, name)).st_size
                    count += 1
                except OSError:
                    continue
    _dir_cache[key] = (time.monotonic(), total, count)
    return total, count


async def usage(session: AsyncSession) -> dict[str, Any]:
    root = settings.data_path
    disk = shutil.disk_usage(root)
    folders = []
    for name in TOP_DIRS:
        size, files = dir_size(root / name)
        folders.append({"name": name, "bytes": size, "files": files})

    rows = (
        await session.execute(
            select(
                MediaFile.chat_id,
                func.count(MediaFile.id),
                func.coalesce(func.sum(MediaFile.size), 0),
            )
            .where(MediaFile.status == "done")
            .group_by(MediaFile.chat_id)
        )
    ).all()
    chat_ids = [r[0] for r in rows]
    titles = {}
    if chat_ids:
        titles = {
            c.id: c
            for c in (await session.execute(select(Chat).where(Chat.id.in_(chat_ids)))).scalars().all()
        }
    evicted = dict(
        (
            await session.execute(
                select(MediaFile.chat_id, func.count(MediaFile.id))
                .where(MediaFile.status == "evicted")
                .group_by(MediaFile.chat_id)
            )
        ).all()
    )
    chats = sorted(
        [
            {
                "chat_id": chat_id,
                "title": titles[chat_id].title if chat_id in titles else f"#{chat_id}",
                "username": titles[chat_id].username if chat_id in titles else None,
                "photo_path": titles[chat_id].photo_path if chat_id in titles else None,
                "files": int(count),
                "bytes": int(size or 0),
                "evicted": int(evicted.get(chat_id, 0)),
            }
            for chat_id, count, size in rows
        ],
        key=lambda item: item["bytes"],
        reverse=True,
    )
    return {
        "disk": {"total": disk.total, "used": disk.used, "free": disk.free},
        "data_dir": str(root),
        "folders": folders,
        "chats": chats,
        "settings": await load_settings(session),
    }


# --------------------------------------------------------------------------
# eviction
# --------------------------------------------------------------------------


def _unlink(path_str: str | None) -> int:
    if not path_str:
        return 0
    path = Path(path_str)
    try:
        size = path.stat().st_size
        path.unlink()
        return size
    except FileNotFoundError:
        return 0
    except OSError as exc:
        log.warning("Could not delete %s: %s", path, exc)
        return 0


def _prune_empty_dirs(start: Path) -> None:
    """Remove now-empty directories up to (not including) the data root."""
    root = settings.data_path.resolve()
    current = start
    while True:
        try:
            current = current.resolve()
        except OSError:
            return
        if current == root or root not in current.parents:
            return
        try:
            current.rmdir()
        except OSError:
            return
        current = current.parent


async def evict(session: AsyncSession, rows: list[MediaFile]) -> dict[str, int]:
    freed = files = 0
    parents: set[Path] = set()
    for media in rows:
        if media.abs_path:
            parents.add(Path(media.abs_path).parent)
        freed += _unlink(media.abs_path)
        files += 1
        media.status = "evicted"
        media.abs_path = None
        media.downloaded_at = None
    await session.flush()
    for parent in parents:
        _prune_empty_dirs(parent)
    _dir_cache.clear()
    return {"files": files, "bytes": freed}


def _cache_query(
    *,
    chat_id: int | None = None,
    kinds: list[str] | None = None,
    older_than_days: int | None = None,
    keep_speech: bool = False,
    only_live: bool = False,
):
    query = select(MediaFile).where(MediaFile.status == "done", MediaFile.abs_path.is_not(None))
    if chat_id:
        query = query.where(MediaFile.chat_id == chat_id)
    if kinds:
        query = query.where(MediaFile.kind.in_(kinds))
    if keep_speech:
        query = query.where(MediaFile.kind.not_in(SPEECH))
    if older_than_days:
        cutoff = utcnow() - timedelta(days=older_than_days)
        query = query.where(or_(MediaFile.downloaded_at.is_(None), MediaFile.downloaded_at < cutoff))
    if only_live:
        query = query.where(MediaFile.abs_path.like(f"{settings.data_path / 'live'}/%"))
    return query


async def clear_chat_files(
    session: AsyncSession,
    chat_id: int,
    *,
    kinds: list[str] | None = None,
    older_than_days: int | None = None,
    keep_speech: bool = False,
) -> dict[str, int]:
    rows = (
        await session.execute(
            _cache_query(
                chat_id=chat_id, kinds=kinds, older_than_days=older_than_days, keep_speech=keep_speech
            )
        )
    ).scalars().all()
    result = await evict(session, list(rows))
    if chat_id:
        from app.services.chats import refresh_counters

        chat = await session.get(Chat, chat_id)
        if chat is not None:
            await refresh_counters(session, chat)
    log.info("Cleared %s file(s), %s bytes for chat #%s", result["files"], result["bytes"], chat_id)
    return result


async def _evict_oldest_until(session: AsyncSession, enough, keep_speech: bool) -> dict[str, int]:
    """Evict oldest files (non-speech first) until ``await enough()`` is true."""
    total = {"files": 0, "bytes": 0}
    passes = [True, False] if keep_speech is False else [True]
    for skip_speech in passes:
        while not await enough():
            batch = (
                await session.execute(
                    _cache_query(keep_speech=skip_speech)
                    .order_by(MediaFile.downloaded_at.is_(None).desc(), MediaFile.downloaded_at.asc(), MediaFile.id.asc())
                    .limit(200)
                )
            ).scalars().all()
            if not batch:
                break
            result = await evict(session, list(batch))
            total["files"] += result["files"]
            total["bytes"] += result["bytes"]
            await session.commit()
    return total


async def auto_cleanup(force: bool = False) -> dict[str, Any] | None:
    async with session_scope() as session:
        cfg = await load_settings(session)
        if not cfg["auto_enabled"] and not force:
            return None
        report = {"age": {"files": 0, "bytes": 0}, "size": {"files": 0, "bytes": 0}, "free": {"files": 0, "bytes": 0}}

        days = int(cfg.get("live_max_age_days") or 0)
        if days > 0:
            rows = (
                await session.execute(
                    _cache_query(older_than_days=days, keep_speech=bool(cfg["keep_speech"]), only_live=True)
                )
            ).scalars().all()
            report["age"] = await evict(session, list(rows))
            await session.commit()

        limit_gb = float(cfg.get("max_cache_gb") or 0)
        if limit_gb > 0:
            limit = limit_gb * 1024**3

            async def cache_bytes() -> int:
                return int(
                    await session.scalar(
                        select(func.coalesce(func.sum(MediaFile.size), 0)).where(MediaFile.status == "done")
                    )
                    or 0
                )

            async def under_limit() -> bool:
                return await cache_bytes() <= limit

            if not await under_limit():
                report["size"] = await _evict_oldest_until(session, under_limit, bool(cfg["keep_speech"]))

        min_free_gb = float(cfg.get("min_free_gb") or 0)
        if min_free_gb > 0:
            need = min_free_gb * 1024**3
            async def enough_free() -> bool:
                return shutil.disk_usage(settings.data_path).free >= need

            report["free"] = await _evict_oldest_until(session, enough_free, bool(cfg["keep_speech"]))

        # Rows whose files vanished from disk (deleted by hand) are evicted too.
        report["missing"] = await reconcile_missing(session)

        cfg["last_run_at"] = utcnow().isoformat(timespec="seconds") + "Z"
        cfg["last_run_result"] = {
            "files": sum(v["files"] for k, v in report.items() if isinstance(v, dict)),
            "bytes": sum(v["bytes"] for k, v in report.items() if isinstance(v, dict)),
        }
        await save_settings(session, cfg)
        if cfg["last_run_result"]["files"]:
            log.info("Auto cleanup: %s", cfg["last_run_result"])
        return cfg["last_run_result"]


async def reconcile_missing(session: AsyncSession) -> dict[str, int]:
    rows = (
        await session.execute(
            select(MediaFile.id, MediaFile.abs_path, MediaFile.chat_id).where(
                MediaFile.status == "done", MediaFile.abs_path.is_not(None)
            )
        )
    ).all()
    missing = [mid for mid, path, _ in rows if not Path(path).exists()]
    affected = {chat_id for mid, path, chat_id in rows if mid in set(missing)}
    if missing:
        for chunk in range(0, len(missing), 500):
            await session.execute(
                update(MediaFile)
                .where(MediaFile.id.in_(missing[chunk : chunk + 500]))
                .values(status="evicted", abs_path=None, downloaded_at=None)
            )
        await session.flush()
        from app.services.chats import refresh_counters

        for chat_id in affected:
            chat = await session.get(Chat, chat_id)
            if chat is not None:
                await refresh_counters(session, chat)
    return {"files": len(missing), "bytes": 0}


# --------------------------------------------------------------------------
# file browser
# --------------------------------------------------------------------------


def resolve_in_data(rel: str | None) -> Path:
    root = settings.data_path.resolve()
    target = (root / (rel or "").lstrip("/")).resolve()
    if target != root and root not in target.parents:
        raise PermissionError("Путь вне каталога данных")
    if target.name in PROTECTED_NAMES:
        raise PermissionError("Этот файл недоступен")
    return target


def rel_of(path: Path) -> str:
    return str(path.resolve().relative_to(settings.data_path.resolve()))


def list_dir(path: Path) -> list[dict[str, Any]]:
    entries = []
    for entry in os.scandir(path):
        if entry.name in PROTECTED_NAMES or entry.name.startswith("."):
            continue
        try:
            stat = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        is_dir = entry.is_dir(follow_symlinks=False)
        entries.append(
            {
                "name": entry.name,
                "path": rel_of(Path(entry.path)),
                "is_dir": is_dir,
                "size": None if is_dir else stat.st_size,
                "modified": stat.st_mtime,
            }
        )
    entries.sort(key=lambda e: (not e["is_dir"], e["name"].lower()))
    return entries


class _Sink(io.RawIOBase):
    def __init__(self) -> None:
        self.buffer = bytearray()

    def writable(self) -> bool:
        return True

    def write(self, data) -> int:  # type: ignore[override]
        self.buffer += data
        return len(data)


def zip_stream(folder: Path, arc_root: str) -> Iterator[bytes]:
    """Stream a folder as a ZIP without building it on disk (works for GBs)."""
    sink = _Sink()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as archive:
        for root, dirs, files in os.walk(folder):
            dirs.sort()
            for name in sorted(files):
                if name in PROTECTED_NAMES:
                    continue
                path = Path(root) / name
                arcname = f"{arc_root}/{path.relative_to(folder)}"
                try:
                    info = zipfile.ZipInfo.from_file(path, arcname)
                    with archive.open(info, "w", force_zip64=True) as dest, open(path, "rb") as src:
                        while chunk := src.read(1024 * 1024):
                            dest.write(chunk)
                            if len(sink.buffer) >= 1024 * 1024:
                                yield bytes(sink.buffer)
                                sink.buffer.clear()
                except OSError:
                    continue
                if sink.buffer:
                    yield bytes(sink.buffer)
                    sink.buffer.clear()
    if sink.buffer:
        yield bytes(sink.buffer)
