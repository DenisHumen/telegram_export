"""ORM models — the schema described in ``docs/CONTRACT.md`` §2.

Multi-account is the core constraint: every row that comes from Telegram
carries ``account_id`` so two accounts can archive the same public channel
without colliding, and deleting an account cascades its whole archive away.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import BIG, LONGTEXT, PK, TS, Base, utcnow


class Account(Base):
    """A Telegram user account connected to TgVault."""

    __tablename__ = "accounts"
    __table_args__ = (
        UniqueConstraint("tg_user_id", name="uq_accounts_tg_user_id"),
        Index("ix_accounts_status", "status"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    label: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    phone: Mapped[str | None] = mapped_column(String(32))
    tg_user_id: Mapped[int | None] = mapped_column(BIG)
    username: Mapped[str | None] = mapped_column(String(64))
    first_name: Mapped[str | None] = mapped_column(String(128))
    last_name: Mapped[str | None] = mapped_column(String(128))
    is_premium: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    api_id: Mapped[int] = mapped_column(Integer, nullable=False)
    api_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    session_enc: Mapped[str | None] = mapped_column(Text)
    dc_id: Mapped[int | None] = mapped_column(Integer)

    status: Mapped[str] = mapped_column(String(24), default="new", nullable=False)
    last_error: Mapped[str | None] = mapped_column(Text)
    proxy: Mapped[str | None] = mapped_column(String(255))

    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)
    last_seen_at: Mapped[datetime | None] = mapped_column(TS)

    chats: Mapped[list["Chat"]] = relationship(
        back_populates="account", cascade="all, delete-orphan", passive_deletes=True
    )

    @property
    def display_name(self) -> str:
        parts = [p for p in (self.first_name, self.last_name) if p]
        return " ".join(parts) or self.label or (self.phone or f"account #{self.id}")


class Chat(Base):
    """A dialog (channel / supergroup / group / private chat) of one account."""

    __tablename__ = "chats"
    __table_args__ = (
        UniqueConstraint("account_id", "tg_chat_id", name="uq_chats_account_chat"),
        Index("ix_chats_account_kind", "account_id", "kind"),
        Index("ix_chats_account_last_msg", "account_id", "last_message_date"),
        Index("ix_chats_title", "title", mysql_length=191),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    tg_chat_id: Mapped[int] = mapped_column(BIG, nullable=False)
    access_hash: Mapped[int | None] = mapped_column(BIG)
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="channel")

    title: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    username: Mapped[str | None] = mapped_column(String(64))
    about: Mapped[str | None] = mapped_column(Text)
    participants_count: Mapped[int | None] = mapped_column(Integer)

    is_broadcast: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_megagroup: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_verified: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_scam: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_creator: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_pinned: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    photo_path: Mapped[str | None] = mapped_column(String(768))
    last_message_id: Mapped[int | None] = mapped_column(BIG)
    last_message_date: Mapped[datetime | None] = mapped_column(TS)
    unread_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    messages_cached: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    media_cached: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    bytes_cached: Mapped[int] = mapped_column(BIG, default=0, nullable=False)
    last_synced_at: Mapped[datetime | None] = mapped_column(TS)
    #: Follow new messages in real time (Telegram updates + periodic catch-up).
    live_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    raw: Mapped[dict | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)

    account: Mapped[Account] = relationship(back_populates="chats")


class Message(Base):
    """One archived Telegram message."""

    __tablename__ = "messages"
    __table_args__ = (
        UniqueConstraint("chat_id", "tg_message_id", name="uq_messages_chat_msg"),
        Index("ix_messages_chat_date", "chat_id", "date"),
        Index("ix_messages_chat_media", "chat_id", "media_type"),
        Index("ix_messages_chat_group", "chat_id", "grouped_id"),
        Index("ix_messages_sender", "sender_id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )
    tg_message_id: Mapped[int] = mapped_column(BIG, nullable=False)

    date: Mapped[datetime] = mapped_column(TS, nullable=False)
    edit_date: Mapped[datetime | None] = mapped_column(TS)

    sender_id: Mapped[int | None] = mapped_column(BIG)
    sender_name: Mapped[str | None] = mapped_column(String(255))
    sender_username: Mapped[str | None] = mapped_column(String(64))
    post_author: Mapped[str | None] = mapped_column(String(128))

    text: Mapped[str | None] = mapped_column(LONGTEXT)
    text_html: Mapped[str | None] = mapped_column(LONGTEXT)
    entities: Mapped[list | None] = mapped_column(JSON)

    media_type: Mapped[str] = mapped_column(String(16), default="none", nullable=False)
    has_media: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    grouped_id: Mapped[int | None] = mapped_column(BIG)
    reply_to_msg_id: Mapped[int | None] = mapped_column(BIG)

    fwd_from_name: Mapped[str | None] = mapped_column(String(255))
    fwd_from_id: Mapped[int | None] = mapped_column(BIG)
    fwd_from_date: Mapped[datetime | None] = mapped_column(TS)
    fwd_from_post_id: Mapped[int | None] = mapped_column(BIG)

    views: Mapped[int | None] = mapped_column(Integer)
    forwards: Mapped[int | None] = mapped_column(Integer)
    replies_count: Mapped[int | None] = mapped_column(Integer)
    reactions: Mapped[list | None] = mapped_column(JSON)

    is_service: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    service_action: Mapped[str | None] = mapped_column(String(64))
    is_pinned: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_outgoing: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    raw: Mapped[dict | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)

    files: Mapped[list["MediaFile"]] = relationship(
        back_populates="message", cascade="all, delete-orphan", passive_deletes=True
    )


class MediaFile(Base):
    """A downloadable attachment belonging to a message."""

    __tablename__ = "media_files"
    __table_args__ = (
        Index("ix_media_message", "message_id"),
        Index("ix_media_chat_kind", "chat_id", "kind"),
        Index("ix_media_status", "status"),
        Index("ix_media_chat_unique", "chat_id", "file_unique"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )
    message_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("messages.id", ondelete="CASCADE"), nullable=False
    )
    tg_message_id: Mapped[int] = mapped_column(BIG, nullable=False)

    kind: Mapped[str] = mapped_column(String(24), nullable=False)
    tg_file_id: Mapped[int | None] = mapped_column(BIG)
    access_hash: Mapped[int | None] = mapped_column(BIG)
    file_unique: Mapped[str | None] = mapped_column(String(96))

    file_name: Mapped[str | None] = mapped_column(String(512))
    ext: Mapped[str | None] = mapped_column(String(16))
    mime_type: Mapped[str | None] = mapped_column(String(128))
    size: Mapped[int | None] = mapped_column(BIG)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    duration: Mapped[int | None] = mapped_column(Integer)

    rel_path: Mapped[str | None] = mapped_column(String(768))
    abs_path: Mapped[str | None] = mapped_column(String(1024))
    sha256: Mapped[str | None] = mapped_column(String(64))

    status: Mapped[str] = mapped_column(String(16), default="pending", nullable=False)
    error: Mapped[str | None] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    downloaded_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)

    message: Mapped[Message] = relationship(back_populates="files")


class ExportJob(Base):
    """A single export run over one chat."""

    __tablename__ = "export_jobs"
    __table_args__ = (
        Index("ix_jobs_account_status", "account_id", "status"),
        Index("ix_jobs_chat", "chat_id"),
        Index("ix_jobs_status", "status"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )

    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)
    phase: Mapped[str] = mapped_column(String(16), default="init", nullable=False)
    options: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    output_dir: Mapped[str | None] = mapped_column(String(1024))

    total_messages: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    processed_messages: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    total_files: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    downloaded_files: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    failed_files: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    skipped_files: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    bytes_total: Mapped[int] = mapped_column(BIG, default=0, nullable=False)
    bytes_downloaded: Mapped[int] = mapped_column(BIG, default=0, nullable=False)

    min_id: Mapped[int | None] = mapped_column(BIG)
    max_id: Mapped[int | None] = mapped_column(BIG)
    last_processed_id: Mapped[int | None] = mapped_column(BIG)

    speed_bps: Mapped[int] = mapped_column(BIG, default=0, nullable=False)
    eta_seconds: Mapped[int | None] = mapped_column(Integer)
    error: Mapped[str | None] = mapped_column(Text)

    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(TS)
    finished_at: Mapped[datetime | None] = mapped_column(TS)


class JobEvent(Base):
    """Human-readable timeline of a job (shown in the UI under each job)."""

    __tablename__ = "job_events"
    __table_args__ = (
        Index("ix_job_events_job", "job_id", "id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    job_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("export_jobs.id", ondelete="CASCADE"), nullable=False
    )
    ts: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    level: Mapped[str] = mapped_column(String(8), default="info", nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    data: Mapped[dict | None] = mapped_column(JSON)


class AppLog(Base):
    """Application log mirrored into the database for the UI log viewer."""

    __tablename__ = "app_logs"
    __table_args__ = (
        Index("ix_app_logs_ts", "ts"),
        Index("ix_app_logs_level", "level"),
        Index("ix_app_logs_account", "account_id"),
        Index("ix_app_logs_job", "job_id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    level: Mapped[str] = mapped_column(String(8), default="INFO", nullable=False)
    logger: Mapped[str] = mapped_column(String(64), default="app", nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    account_id: Mapped[int | None] = mapped_column(BIG)
    job_id: Mapped[int | None] = mapped_column(BIG)
    data: Mapped[dict | None] = mapped_column(JSON)


class Setting(Base):
    """Small key/value store for UI preferences and schema bookkeeping."""

    __tablename__ = "settings"
    __table_args__ = (
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    skey: Mapped[str] = mapped_column(String(64), primary_key=True)
    svalue: Mapped[dict | None] = mapped_column(JSON)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)


# --------------------------------------------------------------------------
# web-UI users, access control and sessions
# --------------------------------------------------------------------------


class AppUser(Base):
    """A person who signs in to the TgVault web UI (not a Telegram account).

    Roles:
      * ``admin``  — everything: Telegram accounts, users, settings, logs;
      * ``editor`` — works with the chats granted: export, download, save to
        the library, Claude analyses, follow live;
      * ``viewer`` — reads the chats granted (messages, transcripts, library).
    Non-admins see only the chats in ``app_user_chats`` (or all with ``all_chats``).
    """

    __tablename__ = "app_users"
    __table_args__ = (
        UniqueConstraint("username", name="uq_app_users_username"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(64), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(128))
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(16), default="viewer", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    all_chats: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    can_export: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)
    last_login_at: Mapped[datetime | None] = mapped_column(TS)

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


class AppUserChat(Base):
    """Grants one user access to one chat."""

    __tablename__ = "app_user_chats"
    __table_args__ = (
        UniqueConstraint("user_id", "chat_id", name="uq_app_user_chats"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("app_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False, index=True
    )


class AppSession(Base):
    """A signed-in browser. Only the SHA-256 of the cookie token is stored."""

    __tablename__ = "app_sessions"
    __table_args__ = (
        UniqueConstraint("token_hash", name="uq_app_sessions_token"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("app_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(TS, nullable=False)
    ip: Mapped[str | None] = mapped_column(String(64))
    user_agent: Mapped[str | None] = mapped_column(String(255))


# --------------------------------------------------------------------------
# speech-to-text
# --------------------------------------------------------------------------


class Transcript(Base):
    """Speech-to-text result for one voice / video-note file.

    Rows are produced by the GPU worker (``transcriber/worker.py``), which
    discovers downloaded voice files on its own; the API only reads them and
    can re-queue one (``status='queued'``).
    """

    __tablename__ = "transcripts"
    __table_args__ = (
        UniqueConstraint("media_id", name="uq_transcripts_media"),
        Index("ix_transcripts_status", "status"),
        Index("ix_transcripts_chat", "chat_id"),
        Index("ix_transcripts_message", "message_id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    media_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("media_files.id", ondelete="CASCADE"), nullable=False
    )
    message_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("messages.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )

    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)
    #: Current text — Whisper output, or Claude's proofread of it.
    text: Mapped[str | None] = mapped_column(LONGTEXT)
    #: Original Whisper output, kept when the text is proofread.
    text_raw: Mapped[str | None] = mapped_column(LONGTEXT)
    language: Mapped[str | None] = mapped_column(String(8))
    duration: Mapped[float | None] = mapped_column(Float)
    model: Mapped[str | None] = mapped_column(String(64))
    error: Mapped[str | None] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)


# --------------------------------------------------------------------------
# saved materials and Claude analyses
# --------------------------------------------------------------------------


class LibraryItem(Base):
    """A message (and optionally one of its files) saved to ``data/library``.

    Each item is a folder: the media file, ``message.md`` (text + metadata),
    ``transcript.txt`` once speech is recognised and ``analysis-*.md`` for
    Claude analyses — laid out so Claude Code can read it straight from disk.
    """

    __tablename__ = "library_items"
    __table_args__ = (
        Index("ix_library_chat", "chat_id"),
        Index("ix_library_message", "message_id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )
    message_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("messages.id", ondelete="CASCADE"), nullable=False
    )
    media_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("media_files.id", ondelete="SET NULL")
    )
    user_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("app_users.id", ondelete="SET NULL")
    )
    title: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    note: Mapped[str | None] = mapped_column(Text)
    tags: Mapped[list | None] = mapped_column(JSON)
    rel_dir: Mapped[str] = mapped_column(String(768), nullable=False)
    files: Mapped[list | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(TS, default=utcnow, onupdate=utcnow, nullable=False)


class AiAnalysis(Base):
    """One Claude request over a message / file / library item."""

    __tablename__ = "ai_analyses"
    __table_args__ = (
        Index("ix_ai_chat", "chat_id"),
        Index("ix_ai_message", "message_id"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )
    message_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("messages.id", ondelete="CASCADE")
    )
    media_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("media_files.id", ondelete="SET NULL")
    )
    library_item_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("library_items.id", ondelete="SET NULL")
    )
    user_id: Mapped[int | None] = mapped_column(
        BIG, ForeignKey("app_users.id", ondelete="SET NULL")
    )
    task: Mapped[str] = mapped_column(String(32), default="analyze", nullable=False)
    prompt: Mapped[str | None] = mapped_column(Text)
    model: Mapped[str] = mapped_column(String(64), nullable=False)
    effort: Mapped[str | None] = mapped_column(String(16))
    status: Mapped[str] = mapped_column(String(16), default="running", nullable=False)
    result: Mapped[str | None] = mapped_column(LONGTEXT)
    error: Mapped[str | None] = mapped_column(Text)
    input_tokens: Mapped[int | None] = mapped_column(Integer)
    output_tokens: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
    finished_at: Mapped[datetime | None] = mapped_column(TS)


class AppUserPin(Base):
    """A chat one user pinned for themselves (each user has their own list)."""

    __tablename__ = "app_user_pins"
    __table_args__ = (
        UniqueConstraint("user_id", "chat_id", name="uq_app_user_pins"),
        {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_unicode_ci"},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("app_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    chat_id: Mapped[int] = mapped_column(
        BIG, ForeignKey("chats.id", ondelete="CASCADE"), nullable=False
    )
    position: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(TS, default=utcnow, nullable=False)
