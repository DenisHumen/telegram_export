"""TgVault transcription worker — Whisper large-v3 on the GPU.

Loop:
  1. pick the next job: an explicitly queued ``transcripts`` row first
     (someone pressed «Распознать»), otherwise the newest downloaded voice /
     round-video file that has no transcript yet;
  2. transcribe it with faster-whisper (beam search, VAD, no
     previous-text conditioning — the settings that hallucinate least);
  3. store the text and publish a ``transcript`` event on the TgVault Redis
     channel, which the web app forwards to browsers.

Waits on the ``tgvault:transcribe:wake`` Redis list between polls, so a new
voice message is picked up within a second of being downloaded.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

import pymysql
import redis

log = logging.getLogger("transcriber")
logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

MODEL_NAME = os.environ.get("WHISPER_MODEL", "large-v3")
DEVICE = os.environ.get("WHISPER_DEVICE", "cuda")
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "float16")
LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "").strip() or None
BEAM_SIZE = int(os.environ.get("WHISPER_BEAM_SIZE", "5"))
AUTO_KINDS = tuple(
    k.strip() for k in os.environ.get("TRANSCRIBE_KINDS", "voice,video_note").split(",") if k.strip()
)
MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
DATA_DIR = os.environ.get("TGV_DATA_DIR", "/data")
#: Paths stored by an older install (e.g. a laptop) are remapped onto DATA_DIR.
PATH_REMAP = [
    tuple(pair.split("=>", 1))
    for pair in os.environ.get("PATH_REMAP", "").split(";")
    if "=>" in pair
]
MAX_ATTEMPTS = 3
EVENT_CHANNEL = "tgvault:events"
WAKE_KEY = "tgvault:transcribe:wake"
HEARTBEAT_KEY = "tgvault:transcriber"

_stop = False


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def connect_db():
    return pymysql.connect(
        host=os.environ.get("TGV_MYSQL_HOST", "mysql"),
        port=int(os.environ.get("TGV_MYSQL_PORT", "3306")),
        user=os.environ.get("TGV_MYSQL_USER", "tgvault"),
        password=os.environ.get("TGV_MYSQL_PASSWORD", "tgvault"),
        database=os.environ.get("TGV_MYSQL_DB", "tgvault"),
        charset="utf8mb4",
        autocommit=True,
        cursorclass=pymysql.cursors.DictCursor,
    )


def resolve_path(abs_path: str | None) -> Path | None:
    if not abs_path:
        return None
    path = Path(abs_path)
    if path.exists():
        return path
    for old, new in PATH_REMAP:
        if abs_path.startswith(old):
            candidate = Path(new + abs_path[len(old):])
            if candidate.exists():
                return candidate
    return None


class Worker:
    def __init__(self) -> None:
        self.db = None
        self.redis = redis.Redis.from_url(
            os.environ.get("TGV_REDIS_URL", "redis://redis:6379/0"), decode_responses=True
        )
        self.model = None
        self.done = 0
        self.gpu_name = None

    # -- infrastructure ----------------------------------------------------

    def cursor(self):
        for attempt in range(60):
            try:
                if self.db is None:
                    self.db = connect_db()
                self.db.ping(reconnect=True)
                return self.db.cursor()
            except Exception as exc:  # noqa: BLE001
                self.db = None
                if attempt % 10 == 0:
                    log.warning("Waiting for MySQL: %s", exc)
                time.sleep(2)
        raise RuntimeError("MySQL is unreachable")

    def wait_for_schema(self) -> None:
        while not _stop:
            with self.cursor() as cur:
                cur.execute(
                    "SELECT COUNT(*) AS n FROM information_schema.tables "
                    "WHERE table_schema = DATABASE() AND table_name = 'transcripts'"
                )
                if cur.fetchone()["n"]:
                    return
            log.info("Waiting for the web app to create the schema…")
            time.sleep(5)

    def load_model(self) -> None:
        from faster_whisper import WhisperModel

        log.info("Loading Whisper %s on %s (%s)…", MODEL_NAME, DEVICE, COMPUTE_TYPE)
        started = time.monotonic()
        self.model = WhisperModel(
            MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE, download_root=MODELS_DIR
        )
        try:
            import ctranslate2

            count = ctranslate2.get_cuda_device_count()
            self.gpu_name = f"CUDA x{count}" if count else "CPU"
        except Exception:  # noqa: BLE001
            self.gpu_name = DEVICE
        log.info("Model ready in %.1fs", time.monotonic() - started)

    def heartbeat(self, state: str, current: int | None = None) -> None:
        try:
            self.redis.set(
                HEARTBEAT_KEY,
                json.dumps(
                    {
                        "state": state,
                        "model": MODEL_NAME,
                        "device": DEVICE,
                        "compute_type": COMPUTE_TYPE,
                        "gpu": self.gpu_name,
                        "current_media_id": current,
                        "done": self.done,
                        "ts": _now_iso(),
                    }
                ),
                ex=120,
            )
        except Exception:  # noqa: BLE001
            pass

    def publish(self, payload: dict) -> None:
        try:
            self.redis.publish(
                EVENT_CHANNEL,
                json.dumps(
                    {"type": "transcript", "ts": _now_iso(), "payload": payload, "_origin": "transcriber"},
                    default=str,
                ),
            )
        except Exception as exc:  # noqa: BLE001
            log.debug("publish failed: %s", exc)

    # -- job selection -----------------------------------------------------

    def next_job(self) -> dict | None:
        with self.cursor() as cur:
            # 1) explicit requests, newest first
            cur.execute(
                "SELECT t.id AS tid, m.id AS media_id, m.message_id, m.chat_id, m.kind, "
                "m.abs_path, m.status AS media_status, m.duration "
                "FROM transcripts t JOIN media_files m ON m.id = t.media_id "
                "WHERE t.status = 'queued' AND t.attempts < %s "
                "ORDER BY t.updated_at DESC LIMIT 1",
                (MAX_ATTEMPTS,),
            )
            row = cur.fetchone()
            if row:
                return row
            # 2) discovery: downloaded speech without a transcript
            placeholders = ",".join(["%s"] * len(AUTO_KINDS))
            cur.execute(
                "SELECT NULL AS tid, m.id AS media_id, m.message_id, m.chat_id, m.kind, "
                "m.abs_path, m.status AS media_status, m.duration "
                "FROM media_files m LEFT JOIN transcripts t ON t.media_id = m.id "
                f"WHERE m.kind IN ({placeholders}) AND m.status = 'done' AND t.id IS NULL "
                "ORDER BY m.id DESC LIMIT 1",
                AUTO_KINDS,
            )
            return cur.fetchone()

    def claim(self, job: dict) -> int | None:
        now = _utcnow()
        with self.cursor() as cur:
            if job["tid"] is None:
                try:
                    cur.execute(
                        "INSERT INTO transcripts (media_id, message_id, chat_id, status, attempts, "
                        "created_at, updated_at) VALUES (%s, %s, %s, 'processing', 1, %s, %s)",
                        (job["media_id"], job["message_id"], job["chat_id"], now, now),
                    )
                    return cur.lastrowid
                except pymysql.err.IntegrityError:
                    return None  # someone else created it meanwhile
            cur.execute(
                "UPDATE transcripts SET status='processing', attempts = attempts + 1, "
                "updated_at=%s WHERE id=%s AND status='queued'",
                (now, job["tid"]),
            )
            return job["tid"] if cur.rowcount else None

    def finish(self, tid: int, job: dict, **fields) -> None:
        fields["updated_at"] = _utcnow()
        sets = ", ".join(f"{k}=%s" for k in fields)
        with self.cursor() as cur:
            cur.execute(f"UPDATE transcripts SET {sets} WHERE id=%s", (*fields.values(), tid))
        self.publish(
            {
                "chat_id": job["chat_id"],
                "message_id": job["message_id"],
                "media_id": job["media_id"],
                "transcript": {
                    "status": fields.get("status"),
                    "text": fields.get("text"),
                    "language": fields.get("language"),
                    "model": fields.get("model"),
                    "error": fields.get("error"),
                    "updated_at": _now_iso(),
                },
            }
        )

    # -- work ----------------------------------------------------------------

    @staticmethod
    def decode(path: Path):
        """16 kHz mono float32 via ffmpeg — works for any container Telegram uses."""
        import subprocess

        import numpy as np

        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", "16000",
             "-f", "f32le", "-"],
            capture_output=True,
            timeout=1800,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg: {proc.stderr.decode(errors='replace')[:300]}")
        audio = np.frombuffer(proc.stdout, dtype=np.float32)
        if audio.size == 0:
            raise RuntimeError("в файле нет звуковой дорожки")
        return audio

    def transcribe(self, path: Path) -> tuple[str, str | None, float]:
        segments, info = self.model.transcribe(
            self.decode(path),
            language=LANGUAGE,
            beam_size=BEAM_SIZE,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            temperature=(0.0, 0.2, 0.4, 0.6),
        )
        parts = [segment.text.strip() for segment in segments]
        text = " ".join(p for p in parts if p).strip()
        return text, getattr(info, "language", None), float(getattr(info, "duration", 0) or 0)

    def run_once(self) -> bool:
        job = self.next_job()
        if job is None:
            return False
        tid = self.claim(job)
        if tid is None:
            return True
        self.publish(
            {
                "chat_id": job["chat_id"],
                "message_id": job["message_id"],
                "media_id": job["media_id"],
                "transcript": {"status": "processing", "text": None, "updated_at": _now_iso()},
            }
        )
        path = resolve_path(job["abs_path"]) if job["media_status"] == "done" else None
        if path is None:
            self.finish(tid, job, status="failed", error="Файл ещё не скачан или не найден на диске.")
            return True
        self.heartbeat("working", job["media_id"])
        started = time.monotonic()
        try:
            text, language, duration = self.transcribe(path)
            self.finish(
                tid,
                job,
                status="done",
                text=text or "",
                text_raw=text or "",
                language=language,
                duration=duration,
                model=f"whisper-{MODEL_NAME}",
                error=None if text else "Речь не обнаружена.",
            )
            self.done += 1
            log.info(
                "media #%s (%s, %.0fs audio) → %d chars in %.1fs",
                job["media_id"], job["kind"], duration, len(text), time.monotonic() - started,
            )
        except Exception as exc:  # noqa: BLE001
            log.error("media #%s failed: %s\n%s", job["media_id"], exc, traceback.format_exc())
            self.finish(tid, job, status="queued" if "out of memory" in str(exc).lower() else "failed",
                        error=str(exc)[:1000])
        return True

    def loop(self) -> None:
        self.wait_for_schema()
        self.load_model()
        # Rows left 'processing' by a crash go back to the queue.
        with self.cursor() as cur:
            cur.execute("UPDATE transcripts SET status='queued' WHERE status='processing'")
        while not _stop:
            try:
                worked = self.run_once()
            except Exception as exc:  # noqa: BLE001
                log.error("Worker round failed: %s", exc)
                worked = False
                time.sleep(3)
            if not worked:
                self.heartbeat("idle")
                try:
                    self.redis.blpop(WAKE_KEY, timeout=10)
                except Exception:  # noqa: BLE001
                    time.sleep(10)


def _handle_stop(*_args) -> None:
    global _stop
    _stop = True
    log.info("Stopping…")
    sys.exit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)
    Worker().loop()
