"""Authenticated HTTP boundary between the Cloudflare Worker and Python Core.

Account identifiers are derived by the Worker from the authenticated Telegram
webhook identity and sent over HMAC-authenticated internal requests. Login codes and
2FA passwords are accepted only on these signed, non-logged request paths;
raw session material is never accepted from or returned to the Worker.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hashlib
import importlib.util
import logging
import hmac
import os
import re
import time
from typing import Protocol

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse


async def _stop_recognition_worker(
    stop_event: asyncio.Event | None,
    worker_task: asyncio.Task | None,
    *,
    grace_seconds: float = 10.0,
) -> None:
    """Drain the background worker before cancelling it at a bounded deadline."""
    if stop_event is not None:
        stop_event.set()
    if worker_task is None:
        return
    done, _ = await asyncio.wait({worker_task}, timeout=grace_seconds)
    if not done:
        logging.getLogger("kagecatch.core").warning(
            "Recognition worker did not drain before shutdown deadline; cancelling it"
        )
        worker_task.cancel()
    try:
        await worker_task
    except asyncio.CancelledError:
        pass
    except Exception:
        logging.getLogger("kagecatch.core").exception(
            "Recognition worker exited with an error during shutdown"
        )


class NonceStore(Protocol):
    async def claim(self, nonce: str, expires_at: float) -> bool: ...


class InMemoryNonceStore:
    """Single-process replay guard; use a shared store before multi-instance deploy."""

    def __init__(self, *, clock=time.time) -> None:
        self._clock = clock
        self._values: dict[str, float] = {}
        self._lock = asyncio.Lock()

    async def claim(self, nonce: str, expires_at: float) -> bool:
        async with self._lock:
            now = self._clock()
            self._values = {key: expiry for key, expiry in self._values.items() if expiry > now}
            if nonce in self._values:
                return False
            self._values[nonce] = expires_at
            return True



def _validate_self_user_telegram_id(value: str | None) -> str | None:
    """Normalize the optional single-account Self-User restriction."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(
            "KAGECATCH_SELF_USER_TELEGRAM_ID must be a positive Telegram user ID"
        )
    if not value.strip():
        return None
    normalized = value.strip()
    if (
        not re.fullmatch(r"[1-9][0-9]{0,15}", normalized)
        or int(normalized) > (2**52 - 1)
    ):
        raise ValueError(
            "KAGECATCH_SELF_USER_TELEGRAM_ID must be a positive Telegram user ID"
        )
    return normalized


def _configuration_presence(
    core_secret: str | None = None,
    self_user_telegram_id: str | None = None,
) -> dict[str, bool]:
    """Return safe configuration presence flags without exposing secret values."""
    secret = core_secret if core_secret is not None else os.getenv("KAGECATCH_CORE_SECRET", "")
    self_user_id = (
        self_user_telegram_id
        if self_user_telegram_id is not None
        else os.getenv("KAGECATCH_SELF_USER_TELEGRAM_ID", "")
    )
    return {
        "core_auth_configured": bool(secret),
        "self_user_mode_enabled": bool(str(self_user_id).strip()),
        "telegram_api_id_configured": bool(os.getenv("KAGECATCH_API_ID")),
        "telegram_api_hash_configured": bool(os.getenv("KAGECATCH_API_HASH")),
        "session_encryption_key_configured": bool(os.getenv("KAGECATCH_FERNET_KEY")),
        "session_store_url_configured": bool(os.getenv("KAGECATCH_SESSION_STORE_URL")),
        "telethon_available": importlib.util.find_spec("telethon") is not None,
    }



def _configured_spawn_recognition(*, core_secret: str | None = None):
    """Build inbound spawn detection and optional review-only visual suggestions."""
    from .character_resolver import CharacterResolver
    from .spawn_detector import SpawnDetector
    from .targets.senpai_catcher import SenpaiCatcherAdapter

    secret = core_secret if core_secret is not None else os.getenv("KAGECATCH_CORE_SECRET", "")
    worker_url = (
        os.getenv("KAGECATCH_CHARACTER_RECOGNITION_URL", "").strip()
        or os.getenv("KAGECATCH_PANEL_QUEUE_URL", "").strip()
        or os.getenv("KAGECATCH_SESSION_STORE_URL", "").strip()
    )
    character_recognizer = None
    if worker_url and secret:
        from .recognition.character_catalog import CharacterRecognitionEngine, load_character_catalog
        from .recognition.model_adapter import CharacterModelAdapter
        from .recognition.worker_ai import WorkerBoundCharacterVisionModel

        catalog_path = os.getenv("KAGECATCH_CHARACTER_CATALOG_PATH", "").strip() or None
        catalog = load_character_catalog(catalog_path)
        vision_model = WorkerBoundCharacterVisionModel(worker_url, secret, timeout=12.0)
        character_recognizer = CharacterModelAdapter(
            CharacterRecognitionEngine(catalog),
            vision_model,
            timeout_seconds=13.0,
        )

    sender_id_raw = os.getenv("KAGECATCH_SENPAI_BOT_ID", "").strip()
    if sender_id_raw:
        try:
            sender_id = int(sender_id_raw)
        except ValueError as exc:
            raise ValueError("KAGECATCH_SENPAI_BOT_ID must be a positive integer") from exc
        if sender_id <= 0:
            raise ValueError("KAGECATCH_SENPAI_BOT_ID must be a positive integer")
        adapter = SenpaiCatcherAdapter(
            sender_id=sender_id, character_recognizer=character_recognizer,
        )
    else:
        sender_username = os.getenv(
            "KAGECATCH_SENPAI_BOT_USERNAME", "SenpaiCatcherBot"
        ).strip()
        if not sender_username:
            raise ValueError("KAGECATCH_SENPAI_BOT_USERNAME must not be empty")
        adapter = SenpaiCatcherAdapter(
            sender_username=sender_username, character_recognizer=character_recognizer,
        )

    # The adapter only calls trace.moe after an exact sender/video/spawn-phrase
    # match. It sends the extracted first frame, never the full Telegram video.
    # Catch command grammar remains unconfigured and therefore disabled.
    return SpawnDetector(adapters=(adapter,)), CharacterResolver()


def _configured_runtime(*, self_user_telegram_id: str | None = None):
    api_id = os.getenv("KAGECATCH_API_ID")
    api_hash = os.getenv("KAGECATCH_API_HASH")
    fernet_key = os.getenv("KAGECATCH_FERNET_KEY")
    if not all((api_id, api_hash, fernet_key)):
        return None, None, None

    from .session_manager import SessionManager
    from .session_runtime import SessionRuntime, TelethonSessionClientFactory
    if os.getenv("KAGECATCH_SESSION_STORE_URL"):
        from .d1_session_store import D1SessionStore
        store = D1SessionStore(
            os.environ["KAGECATCH_SESSION_STORE_URL"],
            os.getenv("KAGECATCH_CORE_SECRET", ""),
        )
    else:
        from .sqlite_session_store import SQLiteSessionStore
        store = SQLiteSessionStore(os.getenv("KAGECATCH_DB_PATH", "./data/kagecatch-sessions.sqlite3"))
    manager = SessionManager(fernet_key=fernet_key, store=store)
    factory = TelethonSessionClientFactory(api_id=int(api_id), api_hash=api_hash)
    from .telegram_selfbot import TelegramSelfbotController
    panel_requester = None
    panel_queue_url = os.getenv("KAGECATCH_PANEL_QUEUE_URL") or os.getenv("KAGECATCH_SESSION_STORE_URL")
    if panel_queue_url:
        from .panel_queue_client import PanelQueueClient
        panel_queue = PanelQueueClient(panel_queue_url, os.getenv("KAGECATCH_CORE_SECRET", ""))
        panel_requester = panel_queue.enqueue
    selfbot = TelegramSelfbotController(
        panel_image_url=os.getenv("KAGECATCH_PANEL_IMAGE_URL") or None,
        panel_requester=panel_requester,
    )
    runtime = SessionRuntime(
        session_manager=manager,
        client_factory=factory,
        handler_registrar=selfbot.attach,
        allowed_user_ids=(
            {self_user_telegram_id} if self_user_telegram_id is not None else None
        ),
    )
    runtime._selfbot_controller = selfbot
    runtime._panel_queue_client = panel_queue if panel_requester is not None else None
    runtime._spawn_detector, runtime._character_resolver = _configured_spawn_recognition(
        core_secret=os.getenv("KAGECATCH_CORE_SECRET", "")
    )
    runtime._character_recognizer = next((
        getattr(adapter, "character_recognizer", None)
        for adapter in getattr(runtime._spawn_detector, "adapters", ())
        if getattr(adapter, "character_recognizer", None) is not None
    ), None)
    from .telegram_auth_flow import TelegramAuthorizationFlow
    auth_flow = TelegramAuthorizationFlow(client_factory=lambda session_string="": factory(session_string), session_manager=manager)
    return manager, runtime, auth_flow


def create_app(
    *,
    core_secret: str | None = None,
    runtime=None,
    session_manager=None,
    auth_flow=None,
    nonce_store: NonceStore | None = None,
    clock=time.time,
    review_store=None,
    review_queue=None,
    review_pipeline=None,
    catch_pipeline=None,
    spawn_detector=None,
    character_resolver=None,
    job_queue=None,
    catch_admission=None,
    self_user_telegram_id: str | None = None,
) -> FastAPI:
    configured_self_user_id = (
        self_user_telegram_id
        if self_user_telegram_id is not None
        else os.getenv("KAGECATCH_SELF_USER_TELEGRAM_ID", "")
    )
    self_user_id = _validate_self_user_telegram_id(configured_self_user_id)
    secret = core_secret if core_secret is not None else os.getenv("KAGECATCH_CORE_SECRET", "")
    previous_secret = os.getenv("KAGECATCH_CORE_SECRET_PREVIOUS", "")
    logging.getLogger("kagecatch.core").info("Core configuration presence: %s", _configuration_presence(secret, self_user_id))
    if secret and len(secret.encode("utf-8")) < 32:
        raise ValueError("KAGECATCH_CORE_SECRET must contain at least 32 bytes")
    if previous_secret and len(previous_secret.encode("utf-8")) < 32:
        raise ValueError("KAGECATCH_CORE_SECRET_PREVIOUS must contain at least 32 bytes")
    verification_secrets = tuple(dict.fromkeys(
        candidate for candidate in (secret, previous_secret) if candidate
    ))

    if runtime is None and session_manager is None:
        configured_manager, configured_runtime, configured_auth_flow = _configured_runtime(
            self_user_telegram_id=self_user_id
        )
        session_manager = configured_manager
        runtime = configured_runtime
        auth_flow = configured_auth_flow
    elif session_manager is None and runtime is not None:
        session_manager = getattr(runtime, "_session_manager", None)

    if runtime is not None:
        if spawn_detector is None:
            spawn_detector = getattr(runtime, "_spawn_detector", None)
        if character_resolver is None:
            character_resolver = getattr(runtime, "_character_resolver", None)

    replay_guard = nonce_store or InMemoryNonceStore(clock=clock)
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        try:
            await initialize_review_runtime()
            await restore_authorized_sessions()
            yield
        finally:
            await close_review_runtime()

    app = FastAPI(
        title="KageCatch Core",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    # Review persistence is an independent resource from Telegram sessions.
    # Construct the network client during startup, never at module import time.
    app.state.review_store = review_store
    app.state.review_queue = review_queue
    app.state.review_pipeline = review_pipeline
    app.state.catch_pipeline = catch_pipeline
    app.state.job_queue = job_queue
    app.state.catch_admission = catch_admission
    app.state.catch_engine = getattr(catch_pipeline, "catch_engine", None)
    app.state.recognition_producer = None
    app.state.recognition_worker = None
    app.state.recognition_worker_task = None
    app.state.recognition_worker_stop = None

    async def require_core_auth(request: Request) -> None:
        if not secret:
            raise HTTPException(status_code=503, detail="core_auth_not_configured")
        timestamp_raw = request.headers.get("X-KageCatch-Timestamp", "")
        nonce = request.headers.get("X-KageCatch-Nonce", "")
        supplied = request.headers.get("X-KageCatch-Signature", "")
        if not timestamp_raw.isdigit() or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", nonce):
            raise HTTPException(status_code=401, detail="invalid_auth_headers")
        if not re.fullmatch(r"[a-f0-9]{64}", supplied):
            raise HTTPException(status_code=401, detail="invalid_signature")
        timestamp = int(timestamp_raw)
        now = clock()
        if abs(now - timestamp) > 60:
            raise HTTPException(status_code=401, detail="request_expired")

        body = await request.body()
        if len(body) > 64 * 1024:
            raise HTTPException(status_code=413, detail="request_too_large")
        body_hash = hashlib.sha256(body).hexdigest()
        signing_text = f"{timestamp}\n{nonce}\n{request.method.upper()}\n{request.url.path}\n{body_hash}"
        signature_valid = False
        for candidate in verification_secrets:
            expected = hmac.new(
                candidate.encode("utf-8"),
                signing_text.encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            signature_valid = hmac.compare_digest(expected, supplied) | signature_valid
        if not signature_valid:
            raise HTTPException(status_code=401, detail="invalid_signature")
        account_match = re.match(
            r"^/v1/accounts/([0-9]+)(?:/|$)", request.url.path
        )
        if (
            self_user_id is not None
            and account_match is not None
            and account_match.group(1) != self_user_id
        ):
            raise HTTPException(
                status_code=403, detail="self_user_account_mismatch"
            )
        if not await replay_guard.claim(nonce, now + 120):
            raise HTTPException(status_code=409, detail="request_replayed")

    async def initialize_review_runtime() -> None:
        if app.state.catch_admission is None:
            admission_url = os.getenv("KAGECATCH_CATCH_ADMISSION_URL", "").strip()
            if admission_url and secret:
                from .d1_catch_admission import D1CatchAdmissionStore
                app.state.catch_admission = D1CatchAdmissionStore(
                    admission_url,
                    secret,
                    max_attempts=int(os.getenv("KAGECATCH_CATCH_MAX_ATTEMPTS", "5")),
                    window_seconds=float(os.getenv("KAGECATCH_CATCH_QUOTA_WINDOW_SECONDS", "3600")),
                )
        catch_engine = getattr(app.state.catch_pipeline, "catch_engine", None)
        if catch_engine is None and app.state.catch_engine is None:
            from .engine import CatchEngine
            app.state.catch_engine = CatchEngine(
                confidence_threshold=0.92,
                admission=app.state.catch_admission,
                enabled=False,
            )
        elif catch_engine is not None:
            app.state.catch_engine = catch_engine
        if (
            catch_engine is not None
            and getattr(catch_engine, "admission", None) is None
            and getattr(catch_engine, "quota", None) is None
            and getattr(catch_engine, "deduplicator", None) is None
            and app.state.catch_admission is not None
        ):
            catch_engine.admission = app.state.catch_admission

        if app.state.job_queue is None:
            queue_url = os.getenv("KAGECATCH_JOB_QUEUE_URL", "").strip()
            if queue_url and secret:
                from .d1_job_queue import D1JobQueue
                app.state.job_queue = D1JobQueue(queue_url, secret)
            else:
                queue_path = os.getenv("KAGECATCH_JOB_QUEUE_PATH", "").strip()
                if queue_path:
                    from .job_queue import SQLiteJobQueue
                    app.state.job_queue = SQLiteJobQueue(queue_path)
        if app.state.review_store is None:
            store_url = os.getenv("KAGECATCH_SESSION_STORE_URL", "").strip()
            store_secret = secret
            if store_url and store_secret:
                from .d1_manual_review_store import D1ManualReviewStore
                app.state.review_store = D1ManualReviewStore(store_url, store_secret)
        if app.state.review_queue is None and app.state.review_store is not None:
            from .persistent_manual_review_queue import PersistentManualReviewQueue
            app.state.review_queue = PersistentManualReviewQueue(store=app.state.review_store)
        if (
            app.state.review_pipeline is None
            and app.state.review_queue is not None
            and spawn_detector is not None
            and character_resolver is not None
        ):
            from .review_pipeline import ReviewPipeline
            app.state.review_pipeline = ReviewPipeline(
                detector=spawn_detector,
                resolver=character_resolver,
                review_queue=app.state.review_queue,
            )

        controller = getattr(runtime, "_selfbot_controller", None) if runtime is not None else None
        catch_opt_in = getattr(controller, "is_enabled", None)
        if (
            app.state.catch_pipeline is None
            and app.state.review_pipeline is not None
            and callable(getattr(spawn_detector, "detect", None))
            and callable(getattr(app.state.review_pipeline, "process_spawn", None))
        ):
            from .catch_pipeline import CatchPipeline

            def unavailable_catch_adapter(*_args, **_kwargs):
                raise RuntimeError("live_catch_adapter_not_configured")

            app.state.catch_pipeline = CatchPipeline(
                detector=spawn_detector,
                catch_engine=app.state.catch_engine,
                adapter_factory=unavailable_catch_adapter,
                catch_is_enabled=(
                    lambda user_id: catch_opt_in(user_id) is True
                    if callable(catch_opt_in) else False
                ),
                review_pipeline=app.state.review_pipeline,
            )

        if (
            app.state.job_queue is not None
            and app.state.review_queue is not None
            and spawn_detector is not None
            and character_resolver is not None
        ):
            from .recognition_job_producer import RecognitionJobProducer
            from .recognition_worker import RecognitionWorker
            app.state.recognition_producer = RecognitionJobProducer(
                detector=spawn_detector,
                queue=app.state.job_queue,
            )
            if app.state.review_pipeline is not None:
                app.state.review_pipeline.recognition_producer = app.state.recognition_producer
            app.state.recognition_worker = RecognitionWorker(
                queue=app.state.job_queue,
                resolver=character_resolver,
                review_queue=app.state.review_queue,
                worker_id=os.getenv("KAGECATCH_RECOGNITION_WORKER_ID", "core-recognition"),
                lease_seconds=float(os.getenv("KAGECATCH_RECOGNITION_LEASE_SECONDS", "120")),
                retry_delay=float(os.getenv("KAGECATCH_RECOGNITION_RETRY_DELAY", "5")),
            )
            stop_event = asyncio.Event()
            app.state.recognition_worker_stop = stop_event
            app.state.recognition_worker_task = asyncio.create_task(
                app.state.recognition_worker.run_forever(stop_event=stop_event),
                name="kagecatch-recognition-worker",
            )

        # Bind only after the review pipeline exists. SessionRuntime attaches
        # the controller to each authorized account, and its incoming callback
        # reads this handler dynamically.
        controller = getattr(runtime, "_selfbot_controller", None) if runtime is not None else None
        set_handler = getattr(controller, "set_incoming_handler", None)
        incoming_pipeline = app.state.catch_pipeline or app.state.review_pipeline
        if incoming_pipeline is not None and callable(set_handler):
            async def process_incoming(user_id: str, event) -> None:
                await incoming_pipeline.process(event=event, user_id=user_id)
            set_handler(process_incoming)

    async def close_review_runtime() -> None:
        await _stop_recognition_worker(
            app.state.recognition_worker_stop,
            app.state.recognition_worker_task,
        )
        admission = app.state.catch_admission
        admission_close = getattr(admission, "close", None) if admission is not None else None
        if callable(admission_close):
            try:
                await admission_close()
            except Exception:
                logging.getLogger("kagecatch.core").exception(
                    "Catch admission store shutdown failed"
                )
        queue = app.state.job_queue
        queue_close = getattr(queue, "close", None) if queue is not None else None
        if callable(queue_close):
            try:
                await queue_close()
            except Exception:
                logging.getLogger("kagecatch.core").exception(
                    "Recognition job queue shutdown failed"
                )
        store = app.state.review_store
        close = getattr(store, "close", None) if store is not None else None
        if close is not None:
            try:
                await close()
            except Exception:
                logging.getLogger("kagecatch.core").exception(
                    "Manual review store shutdown failed"
                )
        panel_client = getattr(runtime, "_panel_queue_client", None) if runtime is not None else None
        panel_close = getattr(panel_client, "close", None)
        if panel_close is not None:
            try:
                await panel_close()
            except Exception:
                logging.getLogger("kagecatch.core").exception(
                    "Panel queue client shutdown failed"
                )
        recognizer = getattr(runtime, "_character_recognizer", None) if runtime is not None else None
        vision_model = getattr(recognizer, "model", None)
        vision_close = getattr(vision_model, "close", None)
        if callable(vision_close):
            try:
                await vision_close()
            except Exception:
                logging.getLogger("kagecatch.core").exception(
                    "Character vision client shutdown failed"
                )

    async def restore_authorized_sessions() -> None:
        restore = getattr(runtime, "restore_saved_sessions", None) if runtime is not None else None
        if restore is None:
            return
        try:
            result = await restore()
            logging.getLogger("kagecatch.core").info(
                "Startup session restoration completed: connected=%s failed=%s",
                result.get("connected", 0),
                result.get("failed", 0),
            )
        except Exception:
            logging.getLogger("kagecatch.core").exception(
                "Startup session restoration could not enumerate saved sessions"
            )

    @app.get("/healthz")
    async def liveness():
        # Liveness says only that the process is responding.
        return {"service": "KageCatch Core", "status": "alive"}

    @app.get("/readyz")
    async def readiness():
        # Readiness is distinct from liveness and never returns secret values.
        checks = {
            "core_auth": bool(secret),
            "session_manager": session_manager is not None,
            "execution_runtime": runtime is not None,
        }
        ready = all(checks.values())
        return JSONResponse(
            status_code=200 if ready else 503,
            content={
                "service": "KageCatch Core",
                "status": "ready" if ready else "degraded",
                "checks": checks,
            },
        )

    @app.get("/v1/health", dependencies=[Depends(require_core_auth)])
    async def core_health():
        if runtime is None or session_manager is None:
            return JSONResponse(
                status_code=503,
                content={"service": "KageCatch Core", "status": "degraded", "execution_configured": False, "active_clients": 0},
            )
        return {
            "service": "KageCatch Core",
            "status": "ready",
            "execution_configured": True,
            "active_clients": int(getattr(runtime, "active_user_count", 0)),
        }

    @app.get("/v1/accounts/{telegram_user_id}", dependencies=[Depends(require_core_auth)])
    async def account_status(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if session_manager is None:
            raise HTTPException(status_code=503, detail="session_store_not_configured")
        user_id = str(telegram_user_id)
        saved_session = await session_manager.load_session(user_id)
        client = await runtime.get_client(user_id) if runtime is not None else None
        connected = client is not None
        session_saved = bool(saved_session)
        status = "connected" if connected else "authorized" if session_saved else "not_connected"
        return {
            "telegram_user_id": telegram_user_id,
            "status": status,
            "session_saved": session_saved,
            "connected": connected,
        }

    def catch_engine_snapshot() -> dict:
        engine = app.state.catch_engine
        pipeline = app.state.catch_pipeline
        admission = app.state.catch_admission or getattr(engine, "admission", None)
        adapters = tuple(getattr(spawn_detector, "adapters", ()) or ())
        configured_sources = sorted({
            str(getattr(adapter, "target_name", ""))
            for adapter in adapters
            if getattr(adapter, "target_name", None)
        })
        from .adapters import TARGETS
        targets = [
            {
                "source": target.source,
                "username": target.username,
                "media_kind": target.media_kind,
                "command": target.command,
                "enabled": bool(target.enabled),
                "listener_configured": target.source in configured_sources,
            }
            for target in TARGETS.values()
        ]
        enabled_targets = [target for target in targets if target["enabled"]]
        engine_enabled = getattr(engine, "enabled", False) is True
        admission_ready = admission is not None and callable(getattr(admission, "reserve", None))
        review_ready = callable(getattr(app.state.review_pipeline, "process_spawn", None))
        detector_ready = callable(getattr(spawn_detector, "detect", None))
        factory = getattr(pipeline, "adapter_factory", None)
        adapter_factory_ready = callable(factory) and getattr(factory, "__name__", "") != "unavailable_catch_adapter"
        response_verifier_ready = getattr(factory, "response_verifier_configured", False) is True
        catalog_size = 0
        character_model_configured = False
        for spawn_adapter in adapters:
            recognizer = getattr(spawn_adapter, "character_recognizer", None)
            recognition_engine = getattr(recognizer, "engine", None)
            catalog = getattr(recognition_engine, "catalog", None)
            model = getattr(recognizer, "model", None)
            character_model_configured = character_model_configured or (
                recognizer is not None and callable(getattr(recognizer, "recognize", None))
                and callable(getattr(model, "predict", None))
            )
            try:
                catalog_size = max(catalog_size, len(catalog) if catalog is not None else 0)
            except (TypeError, ValueError):
                continue
        # Dispatch requires known identities, atomic admission, an enabled and
        # approved target, and a factory explicitly marked as using a target-
        # specific response verifier. The Telegram adapter independently checks
        # the verifier again before sending.
        dispatch_ready = bool(
            engine_enabled and admission_ready and enabled_targets
            and detector_ready and adapter_factory_ready
            and catalog_size > 0 and response_verifier_ready
        )
        if dispatch_ready:
            mode = "dispatch"
        elif review_ready and detector_ready:
            mode = "review_only"
        elif detector_ready:
            mode = "detection_only"
        else:
            mode = "unavailable"
        worker_task = app.state.recognition_worker_task
        return {
            "mode": mode,
            "engine_enabled": engine_enabled,
            "pipeline_configured": pipeline is not None,
            "detector_configured": detector_ready,
            "review_ready": review_ready,
            "admission_configured": admission_ready,
            "adapter_factory_configured": adapter_factory_ready,
            "character_catalog_size": catalog_size,
            "character_model_configured": character_model_configured,
            "response_verifier_configured": response_verifier_ready,
            "dispatch_ready": dispatch_ready,
            "enabled_targets": [target["source"] for target in enabled_targets],
            "configured_sources": configured_sources,
            "targets": targets,
            "recognition_worker_running": bool(worker_task is not None and not worker_task.done()),
        }

    @app.get("/v1/catch/engine", dependencies=[Depends(require_core_auth)])
    async def catch_engine_status():
        return catch_engine_snapshot()

    @app.get("/v1/accounts/{telegram_user_id}/catch", dependencies=[Depends(require_core_auth)])
    async def catch_status(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if runtime is None or await runtime.get_client(str(telegram_user_id)) is None:
            raise HTTPException(status_code=409, detail="telegram_account_not_connected")
        controller = getattr(runtime, "_selfbot_controller", None)
        if controller is None or not callable(getattr(controller, "is_enabled", None)):
            raise HTTPException(status_code=503, detail="catch_controller_not_configured")
        snapshot = catch_engine_snapshot()
        return {
            "telegram_user_id": telegram_user_id,
            "enabled": bool(controller.is_enabled(str(telegram_user_id))),
            "mode": snapshot["mode"],
            "execution_ready": snapshot["dispatch_ready"],
            "review_ready": snapshot["review_ready"],
        }

    @app.put("/v1/accounts/{telegram_user_id}/catch", dependencies=[Depends(require_core_auth)])
    async def set_catch_status(telegram_user_id: int, request: Request):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if runtime is None or await runtime.get_client(str(telegram_user_id)) is None:
            raise HTTPException(status_code=409, detail="telegram_account_not_connected")
        controller = getattr(runtime, "_selfbot_controller", None)
        setter = getattr(controller, "set_enabled", None) if controller is not None else None
        if not callable(setter):
            raise HTTPException(status_code=503, detail="catch_controller_not_configured")
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_request") from exc
        enabled = payload.get("enabled") if isinstance(payload, dict) else None
        if not isinstance(enabled, bool):
            raise HTTPException(status_code=400, detail="enabled_boolean_required")
        result = bool(setter(str(telegram_user_id), enabled))
        snapshot = catch_engine_snapshot()
        return {
            "telegram_user_id": telegram_user_id,
            "enabled": result,
            "mode": snapshot["mode"],
            "execution_ready": snapshot["dispatch_ready"],
            "review_ready": snapshot["review_ready"],
        }

    @app.post("/v1/accounts/{telegram_user_id}/connect", dependencies=[Depends(require_core_auth)])
    async def connect_account(telegram_user_id: int, request: Request):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if auth_flow is None:
            raise HTTPException(status_code=503, detail="telegram_auth_flow_not_configured")
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_request") from exc
        phone = payload.get("phone") if isinstance(payload, dict) else None
        if not isinstance(phone, str):
            raise HTTPException(status_code=400, detail="phone_required")
        try:
            result = await auth_flow.start(user_id=str(telegram_user_id), phone=phone)
            return {"status": result}
        except RuntimeError as exc:
            if "already_authorized" in str(exc):
                return {"status": "already_authorized"}
            raise HTTPException(status_code=409, detail="authorization_already_pending") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid_phone") from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail="telegram_code_request_failed") from exc

    @app.post("/v1/accounts/{telegram_user_id}/connect/code", dependencies=[Depends(require_core_auth)])
    async def submit_connect_code(telegram_user_id: int, request: Request):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if auth_flow is None:
            raise HTTPException(status_code=503, detail="telegram_auth_flow_not_configured")
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_request") from exc
        code = payload.get("code") if isinstance(payload, dict) else None
        if not isinstance(code, str) or not code.strip():
            raise HTTPException(status_code=400, detail="code_required")
        try:
            result = await auth_flow.submit_code(user_id=str(telegram_user_id), code=code)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail="authorization_not_pending") from exc
        except TimeoutError as exc:
            raise HTTPException(status_code=410, detail="authorization_expired") from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_telegram_code") from exc
        if result == "connected" and runtime is not None:
            try:
                await runtime.connect_user(str(telegram_user_id))
            except Exception:
                return {"status": "authorized"}
        return {"status": result}

    @app.post("/v1/accounts/{telegram_user_id}/connect/password", dependencies=[Depends(require_core_auth)])
    async def submit_connect_password(telegram_user_id: int, request: Request):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if auth_flow is None:
            raise HTTPException(status_code=503, detail="telegram_auth_flow_not_configured")
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_request") from exc
        password = payload.get("password") if isinstance(payload, dict) else None
        if not isinstance(password, str) or not password:
            raise HTTPException(status_code=400, detail="password_required")
        try:
            result = await auth_flow.submit_password(user_id=str(telegram_user_id), password=password)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail="authorization_not_pending") from exc
        except TimeoutError as exc:
            raise HTTPException(status_code=410, detail="authorization_expired") from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid_2fa_password") from exc
        if result == "connected" and runtime is not None:
            try:
                await runtime.connect_user(str(telegram_user_id))
            except Exception:
                return {"status": "authorized"}
        return {"status": result}

    @app.get("/v1/accounts/{telegram_user_id}/connect/status", dependencies=[Depends(require_core_auth)])
    async def connect_status(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if auth_flow is None:
            raise HTTPException(status_code=503, detail="telegram_auth_flow_not_configured")
        status = await auth_flow.get_status(user_id=str(telegram_user_id))
        if status.get("status") == "connected" and runtime is not None:
            try:
                await runtime.connect_user(str(telegram_user_id))
            except Exception:
                return {"status": "authorized"}
        if status.get("status") == "not_pending" and session_manager is not None:
            saved = await session_manager.load_session(str(telegram_user_id))
            return {"status": "authorized" if saved else "not_connected"}
        return status

    @app.post("/v1/accounts/{telegram_user_id}/connect/cancel", dependencies=[Depends(require_core_auth)])
    async def cancel_connect(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if auth_flow is None:
            raise HTTPException(status_code=503, detail="telegram_auth_flow_not_configured")
        result = await auth_flow.cancel(user_id=str(telegram_user_id))
        if result in {"connected", "persistence_pending"}:
            return {"status": result}
        return {"status": "cancelled"}

    @app.post("/v1/accounts/{telegram_user_id}/reconnect", dependencies=[Depends(require_core_auth)])
    async def reconnect_account(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if session_manager is None or runtime is None:
            raise HTTPException(status_code=503, detail="execution_runtime_not_configured")
        if not await session_manager.load_session(str(telegram_user_id)):
            raise HTTPException(status_code=404, detail="authorized_session_not_found")
        try:
            await runtime.connect_user(str(telegram_user_id))
        except PermissionError as exc:
            raise HTTPException(status_code=409, detail="reauthorization_required") from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail="telegram_connection_failed") from exc
        return {"telegram_user_id": telegram_user_id, "status": "connected"}

    @app.post("/v1/accounts/{telegram_user_id}/disconnect", dependencies=[Depends(require_core_auth)])
    async def disconnect_account(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if runtime is None:
            raise HTTPException(status_code=503, detail="execution_runtime_not_configured")
        await runtime.disconnect_user(str(telegram_user_id))
        return {"telegram_user_id": telegram_user_id, "status": "disconnected"}

    @app.delete("/v1/accounts/{telegram_user_id}", dependencies=[Depends(require_core_auth)])
    async def revoke_account(telegram_user_id: int):
        if telegram_user_id <= 0 or telegram_user_id > (2**52 - 1):
            raise HTTPException(status_code=400, detail="invalid_telegram_user_id")
        if runtime is None:
            raise HTTPException(status_code=503, detail="execution_runtime_not_configured")
        await runtime.revoke_user(str(telegram_user_id))
        return {"telegram_user_id": telegram_user_id, "status": "revoked"}

    return app


app = create_app()
