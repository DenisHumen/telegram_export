"""Claude inside TgVault: analysis of posts, voice/video and transcript proofreading.

Settings (model, effort, limits, extra instructions, API key) live in the
``settings`` table under ``claude`` and are edited by an administrator in the
UI; the key may also come from ``TGV_ANTHROPIC_API_KEY`` / ``ANTHROPIC_API_KEY``.

What Claude gets for a request:
  * the chat title, author, date and full text of each selected message;
  * transcripts of their voice / round-video / video files (Whisper);
  * photos as images, and for videos a few frames pulled with ffmpeg.

Requests stream (long answers never hit an HTTP timeout) with adaptive
thinking and the configured effort. On models that support it, server-side
refusal fallbacks are on, so a policy decline is retried on a fallback model.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.crypto import decrypt, encrypt, mask
from app.db.base import utcnow
from app.db.models import AiAnalysis, Chat, MediaFile, Message, Setting, Transcript

log = logging.getLogger("tgvault.claude")

SETTINGS_KEY = "claude"

MODELS = [
    {"id": "claude-opus-5-5", "label": "Claude Opus 5.5 — лучший баланс (по умолчанию)"},
    {"id": "claude-fable-5-2", "label": "Claude Fable 5.2 — самый мощный, дороже"},
    {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5 — быстрее и дешевле"},
    {"id": "claude-haiku-5-5", "label": "Claude Haiku 5.5 — самый дешёвый"},
]
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
#: Models that accept the server-side ``fallbacks`` parameter.
_FALLBACK_MODELS = {"claude-opus-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-sonnet-5-5"}

DEFAULTS: dict[str, Any] = {
    "enabled": True,
    "model": "claude-opus-5-5",
    "effort": "high",
    "max_tokens": 32000,
    "fallbacks": True,
    "include_images": True,
    "video_frames": 6,
    "system_extra": "",
    "api_key_enc": None,
}

TASKS: dict[str, dict[str, str]] = {
    "summary": {
        "label": "Краткая выжимка",
        "prompt": (
            "Сделай краткую выжимку материала: 3–7 пунктов с главным, без воды. "
            "Если есть конкретные цифры, даты, ссылки, тикеры, имена — сохрани их."
        ),
    },
    "analysis": {
        "label": "Подробный анализ",
        "prompt": (
            "Сделай подробный разбор материала. Структура:\n"
            "1. О чём это (2–3 предложения).\n"
            "2. Ключевые тезисы и утверждения автора.\n"
            "3. Факты, цифры, даты, ссылки, упомянутые люди/компании/активы.\n"
            "4. Что важно или спорно, на что обратить внимание.\n"
            "5. Вывод.\n"
            "Отделяй то, что сказано в материале, от своих выводов."
        ),
    },
    "transcript_polish": {
        "label": "Вычитать расшифровку",
        "prompt": (
            "Ниже автоматическая расшифровка речи (Whisper). Исправь ошибки распознавания: "
            "пунктуацию, регистр, разбивку на абзацы, неверно услышанные слова и термины "
            "(названия, тикеры, сленг), опираясь на контекст поста. Не пересказывай, не "
            "сокращай и не добавляй ничего от себя. Если слово не разобрать — оставь как есть "
            "и пометь [неразборчиво]. Верни ТОЛЬКО исправленный текст, без пояснений."
        ),
    },
    "custom": {"label": "Свой вопрос", "prompt": ""},
}

SYSTEM_PROMPT = (
    "Ты аналитик в TgVault — архиве Telegram-каналов. Тебе передают посты из каналов и "
    "чатов: текст, расшифровки голосовых и видео, изображения и кадры из видео. "
    "Отвечай по-русски (если пользователь не попросил иначе), в Markdown, точно и по делу. "
    "Опирайся только на переданный материал; если чего-то в нём нет — так и скажи."
)


# --------------------------------------------------------------------------
# settings
# --------------------------------------------------------------------------


async def load_settings(session: AsyncSession) -> dict[str, Any]:
    row = await session.get(Setting, SETTINGS_KEY)
    data = dict(DEFAULTS)
    if row is not None and isinstance(row.svalue, dict):
        data.update({k: v for k, v in row.svalue.items() if k in DEFAULTS})
    return data


def _env_key() -> str | None:
    return os.environ.get("TGV_ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_API_KEY") or None


def api_key(cfg: dict[str, Any]) -> str | None:
    return decrypt(cfg.get("api_key_enc")) or _env_key()


def public_settings(cfg: dict[str, Any]) -> dict[str, Any]:
    stored = decrypt(cfg.get("api_key_enc"))
    key = stored or _env_key()
    return {
        **{k: v for k, v in cfg.items() if k != "api_key_enc"},
        "api_key_set": bool(key),
        "api_key_source": "settings" if stored else ("env" if key else None),
        "api_key_masked": mask(key, 4) if key else None,
        "models": MODELS,
        "efforts": EFFORTS,
        "tasks": [{"id": k, "label": v["label"]} for k, v in TASKS.items()],
    }


async def save_settings(session: AsyncSession, patch: dict[str, Any]) -> dict[str, Any]:
    cfg = await load_settings(session)
    for key, value in patch.items():
        if key == "api_key":
            if value is None:
                continue
            cfg["api_key_enc"] = encrypt(value.strip()) if value.strip() else None
        elif key in DEFAULTS and key != "api_key_enc":
            cfg[key] = value
    row = await session.get(Setting, SETTINGS_KEY)
    if row is None:
        session.add(Setting(skey=SETTINGS_KEY, svalue=cfg))
    else:
        row.svalue = cfg
    await session.flush()
    return cfg


# --------------------------------------------------------------------------
# context building
# --------------------------------------------------------------------------

_IMAGE_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif"}
_MAX_IMAGE_BYTES = 4 * 1024 * 1024
_MAX_IMAGES = 12


def _image_block(data: bytes, media_type: str) -> dict[str, Any]:
    return {
        "type": "image",
        "source": {"type": "base64", "media_type": media_type, "data": base64.standard_b64encode(data).decode("ascii")},
    }


def _video_frames(path: Path, count: int) -> list[bytes]:
    """Grab ``count`` evenly spaced JPEG frames with ffmpeg (blocking)."""
    if count <= 0 or not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        return []
    try:
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=30,
        )
        duration = float(probe.stdout.strip() or 0)
    except Exception:  # noqa: BLE001
        duration = 0
    frames: list[bytes] = []
    with tempfile.TemporaryDirectory() as tmp:
        stamps = [duration * (i + 0.5) / count for i in range(count)] if duration > 0 else [0]
        for index, ts in enumerate(stamps):
            target = Path(tmp) / f"f{index}.jpg"
            try:
                subprocess.run(
                    ["ffmpeg", "-v", "error", "-ss", f"{ts:.2f}", "-i", str(path), "-frames:v", "1",
                     "-vf", "scale='min(1280,iw)':-2", "-q:v", "4", str(target)],
                    capture_output=True, timeout=60,
                )
                if target.exists() and target.stat().st_size:
                    frames.append(target.read_bytes())
            except Exception:  # noqa: BLE001
                continue
    return frames


async def build_content(
    session: AsyncSession,
    chat: Chat,
    messages: list[Message],
    *,
    focus_media_id: int | None,
    cfg: dict[str, Any],
) -> tuple[list[dict[str, Any]], str]:
    """Content blocks for the user turn, plus the transcript text (for polish)."""
    ids = [m.id for m in messages]
    media_rows = (
        await session.execute(select(MediaFile).where(MediaFile.message_id.in_(ids)).order_by(MediaFile.id))
    ).scalars().all()
    transcripts = {
        t.media_id: t
        for t in (
            await session.execute(select(Transcript).where(Transcript.message_id.in_(ids)))
        ).scalars().all()
    }
    by_message: dict[int, list[MediaFile]] = {}
    for media in media_rows:
        if focus_media_id and media.id != focus_media_id:
            continue
        by_message.setdefault(media.message_id, []).append(media)

    text_parts = [f"Источник: «{chat.title}»" + (f" (@{chat.username})" if chat.username else "")]
    images: list[dict[str, Any]] = []
    transcript_text = ""

    for message in messages:
        header = f"\n--- Сообщение #{message.tg_message_id}, {message.date:%d.%m.%Y %H:%M} UTC"
        author = message.post_author or message.sender_name
        if author:
            header += f", автор: {author}"
        if message.views is not None:
            header += f", просмотров: {message.views}"
        text_parts.append(header + " ---")
        if message.fwd_from_name:
            text_parts.append(f"(переслано из: {message.fwd_from_name})")
        if message.text:
            text_parts.append(message.text)
        for media in by_message.get(message.id, []):
            line = f"[вложение: {media.kind}"
            if media.file_name:
                line += f", {media.file_name}"
            if media.duration:
                line += f", {media.duration} с"
            text_parts.append(line + "]")
            t = transcripts.get(media.id)
            if t is not None and t.status == "done" and t.text:
                text_parts.append(f"Расшифровка речи ({media.kind}):\n{t.text}")
                transcript_text += (("\n\n" if transcript_text else "") + t.text)
            path = Path(media.abs_path) if media.abs_path and media.status == "done" else None
            if not cfg.get("include_images") or path is None or not path.exists():
                continue
            if len(images) >= _MAX_IMAGES:
                continue
            suffix = path.suffix.lower()
            if media.kind in {"photo", "sticker"} and suffix in _IMAGE_TYPES and path.stat().st_size <= _MAX_IMAGE_BYTES:
                images.append(_image_block(path.read_bytes(), _IMAGE_TYPES[suffix]))
            elif media.kind in {"video", "video_note", "animation"}:
                frames = await asyncio.to_thread(_video_frames, path, int(cfg.get("video_frames") or 0))
                if frames:
                    text_parts.append(f"(ниже {len(frames)} кадров из этого видео по порядку)")
                for frame in frames[: max(0, _MAX_IMAGES - len(images))]:
                    images.append(_image_block(frame, "image/jpeg"))

    return images + [{"type": "text", "text": "\n".join(text_parts)}], transcript_text


# --------------------------------------------------------------------------
# the request
# --------------------------------------------------------------------------


class ClaudeError(Exception):
    pass


async def run_analysis(
    session: AsyncSession,
    *,
    chat: Chat,
    messages: list[Message],
    task: str,
    prompt: str | None,
    media_id: int | None,
    user_id: int | None,
    model: str | None = None,
    effort: str | None = None,
    library_item_id: int | None = None,
) -> AiAnalysis:
    import anthropic

    cfg = await load_settings(session)
    if not cfg.get("enabled"):
        raise ClaudeError("Интеграция с Claude выключена в настройках.")
    key = api_key(cfg)
    if not key:
        raise ClaudeError("Не задан API-ключ Claude (Настройки → Claude).")
    if task not in TASKS:
        raise ClaudeError(f"Неизвестная задача: {task}")
    instruction = (prompt or "").strip() if task == "custom" else TASKS[task]["prompt"]
    if task == "custom" and not instruction:
        raise ClaudeError("Напишите вопрос для Claude.")
    if prompt and task != "custom":
        instruction += f"\n\nДополнительно от пользователя: {prompt.strip()}"

    model = model or cfg["model"]
    effort = effort or cfg["effort"]
    content, transcript_text = await build_content(
        session, chat, messages, focus_media_id=media_id, cfg=cfg
    )
    if task == "transcript_polish" and not transcript_text:
        raise ClaudeError("У этого материала ещё нет готовой расшифровки.")
    content.append({"type": "text", "text": f"\nЗадача: {instruction}"})

    record = AiAnalysis(
        chat_id=chat.id,
        message_id=messages[0].id if len(messages) == 1 else None,
        media_id=media_id,
        library_item_id=library_item_id,
        user_id=user_id,
        task=task,
        prompt=prompt,
        model=model,
        effort=effort,
        status="running",
    )
    session.add(record)
    await session.flush()
    await session.commit()

    system = SYSTEM_PROMPT + (("\n\n" + cfg["system_extra"].strip()) if cfg.get("system_extra") else "")
    kwargs: dict[str, Any] = {
        "model": model,
        "max_tokens": int(cfg.get("max_tokens") or 32000),
        "system": system,
        "messages": [{"role": "user", "content": content}],
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": effort},
    }
    client = anthropic.AsyncAnthropic(api_key=key, timeout=900)
    try:
        if cfg.get("fallbacks") and model in _FALLBACK_MODELS:
            async with client.beta.messages.stream(
                **kwargs, betas=["server-side-fallback-2026-07-01"], fallbacks="default"
            ) as stream:
                final = await stream.get_final_message()
        else:
            async with client.messages.stream(**kwargs) as stream:
                final = await stream.get_final_message()
    except anthropic.AuthenticationError:
        record.status, record.error = "failed", "API-ключ Claude недействителен."
    except anthropic.PermissionDeniedError as exc:
        record.status, record.error = "failed", f"Нет доступа: {exc.message}"
    except anthropic.NotFoundError:
        record.status, record.error = "failed", f"Модель {model} недоступна для этого ключа."
    except anthropic.RateLimitError:
        record.status, record.error = "failed", "Превышен лимит запросов Claude, попробуйте позже."
    except anthropic.BadRequestError as exc:
        record.status, record.error = "failed", f"Запрос отклонён: {exc.message}"
    except anthropic.APIStatusError as exc:
        record.status, record.error = "failed", f"Ошибка Claude API ({exc.status_code}): {exc.message}"
    except anthropic.APIConnectionError:
        record.status, record.error = "failed", "Нет связи с Claude API."
    else:
        text = "".join(b.text for b in final.content if getattr(b, "type", None) == "text").strip()
        record.input_tokens = getattr(final.usage, "input_tokens", None)
        record.output_tokens = getattr(final.usage, "output_tokens", None)
        record.model = getattr(final, "model", None) or model
        if final.stop_reason == "refusal":
            details = getattr(final, "stop_details", None)
            record.status = "failed"
            record.error = "Claude отказался отвечать" + (
                f" ({details.category})" if details is not None and getattr(details, "category", None) else ""
            )
        else:
            record.status = "done"
            record.result = text
            if final.stop_reason == "max_tokens":
                record.result += "\n\n_(ответ обрезан по лимиту max_tokens — увеличьте его в настройках)_"
    record.finished_at = utcnow()
    await session.flush()

    if record.status == "done" and task == "transcript_polish":
        await _apply_polish(session, messages, media_id, record.result or "", record.model)
    return record


async def _apply_polish(
    session: AsyncSession, messages: list[Message], media_id: int | None, text: str, model: str
) -> None:
    """Store the proofread text; the raw Whisper output stays in ``text_raw``."""
    query = select(Transcript).where(Transcript.message_id.in_([m.id for m in messages]), Transcript.status == "done")
    if media_id:
        query = query.where(Transcript.media_id == media_id)
    rows = (await session.execute(query)).scalars().all()
    if len(rows) != 1 or not text:
        return  # ambiguous (several transcripts) — keep the result as an analysis only
    transcript = rows[0]
    if not transcript.text_raw:
        transcript.text_raw = transcript.text
    transcript.text = text
    transcript.model = f"{(transcript.model or 'whisper').split(' + ')[0]} + {model}"
    await session.flush()


def serialize(record: AiAnalysis) -> dict[str, Any]:
    return {
        "id": record.id,
        "chat_id": record.chat_id,
        "message_id": record.message_id,
        "media_id": record.media_id,
        "library_item_id": record.library_item_id,
        "task": record.task,
        "task_label": TASKS.get(record.task, {}).get("label", record.task),
        "prompt": record.prompt,
        "model": record.model,
        "effort": record.effort,
        "status": record.status,
        "result": record.result,
        "error": record.error,
        "input_tokens": record.input_tokens,
        "output_tokens": record.output_tokens,
        "created_at": record.created_at.isoformat(timespec="seconds") + "Z",
        "finished_at": record.finished_at.isoformat(timespec="seconds") + "Z" if record.finished_at else None,
    }
