# KageCatch

<p align="center">
  <strong>A Telegram-native signal-to-action system for character recognition, human review, and safety-gated execution.</strong><br/>
  Private access · Cloudflare control plane · Python execution core
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.11%2B-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.11+"/>
  <img src="https://img.shields.io/badge/Platform-Telegram-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram"/>
  <img src="https://img.shields.io/badge/Infrastructure-Cloudflare-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Cloudflare"/>
  <img src="https://img.shields.io/badge/Review-Manual%20Approval-2EA44F?style=for-the-badge" alt="Manual approval"/>
</p>

<p align="center">
  <a href="https://github.com/ahora8019/KageCatch">Repository</a> ·
  <a href="https://github.com/ahora8019/KageCatch/issues">Issues</a>
</p>

KageCatch observes configured Telegram sources, qualifies incoming events, recognizes relevant media and character context, routes uncertain results through human review, and allows downstream actions only through explicit safety gates. Its single-owner profile keeps control inside Telegram and removes multi-user administration from the owner's interface. Access is invitation-based, and privileged controls remain inside the Telegram bot.

## Core components

- **Telegram control plane:** user onboarding, Owner controls, invitations, status, and review actions.
- **Cloudflare services:** Worker-based control APIs, Durable Objects, and D1-backed state.
- **Python execution core:** recognition jobs, session handling, and integration boundaries.
- **Recognition pipeline:** media qualification, frame extraction, anime matching, and conservative character resolution.
- **Manual review:** user-scoped records, expiry, approval/rejection, and retry-safe persistence.
- **Job queue:** bounded retries, idempotency, lease recovery, and durable queue support when configured.

## Architecture

```text
Telegram
   |
   v
Cloudflare Control Plane
   |             |
   v             v
D1 / Queue   Owner & User Controls
   |
   v
Python Core
   |
   +--> Recognition pipeline
   |
   +--> Manual review records
   |
   v
Telegram result / review action
```

## Important behavior and safety boundaries

- The control surface is entirely Telegram-native: private chat messages, inline keyboards, and a persistent `پنل` reply-keyboard shortcut. No Mini App or Web App is used.
- New users require an Owner-issued invitation.
- The configured numeric Telegram user ID is the only Owner identity.
- Catch targets are registered but disabled by default.
- Recognition and manual review do not authorize a Catch command.
- No Catch target should be enabled until its exact command syntax is explicitly approved and a controlled test is separately authorized.
- Secrets and session material must remain in their designated secret stores.

## Recognition and privacy

For the approved SenpaiCatcher recognition path, only an extracted frame from a qualifying Spawn video may be sent to `trace.moe`; the full video is not uploaded through that path.

Telegram bot conversations are not end-to-end encrypted. The login flow can involve credentials passing through the bot backend, so users should only interact with the official KageCatch bot and should never share credentials with an individual or unofficial account.

## Single-account Self-User profile

KageCatch can be deployed in a single-owner mode that restricts Control Bot access and Core session operations to one configured Telegram identity. Set Worker `SELF_USER_MODE=true` and configure `OWNER_TELEGRAM_ID` plus Core `KAGECATCH_SELF_USER_TELEGRAM_ID` with the same numeric ID. The profile disables invite-based member access and verifies the connected MTProto account identity before persisting its session.

See the [Self-User deployment guide](docs/SELF_USER_MODE.md) for required settings, security limits, and checks. This mode does not enable Catch or imply production readiness. See the [1.0.0 release-readiness checklist](docs/RELEASE_READINESS.md) for the blockers and evidence required before a production tag. See [KageCatch Product Identity](docs/PRODUCT_IDENTITY.md) and the [repository audit](docs/REPOSITORY_AUDIT_2026-12-12.md) for the product's UI principles and current engineering risks.

## Development

Requirements:

- Python 3.11+
- Node.js 22

Install the API dependencies:

```bash
python -m pip install -e ".[api]"
```

Run Python tests:

```bash
python -m unittest discover -s tests -v
```

Run Worker tests:

```bash
node --test worker/*.test.mjs
```

Run the Python Core:

```bash
uvicorn kagecatch.core_api:app --host 0.0.0.0 --port 8000
```

## Operational notes

- SQLite session and queue stores are single-host fallbacks and require persistent storage.
- Do not use SQLite on ephemeral filesystems for durable production state.
- The D1-backed queue is opt-in and requires its configuration and migration to be in place.
- Check the live D1 migration ledger before applying migrations remotely.
- Keep `OWNER_TELEGRAM_ID`, `KAGECATCH_CORE_SECRET`, `KAGECATCH_FERNET_KEY`, Telegram API credentials, and bot tokens in secret storage.

## Documentation

The `docs/` directory contains project decisions and operational guidance. See [Character Recognition Evaluation](docs/CHARACTER_EVALUATION.md) for the versioned dataset format, validation/test isolation, offline scoring command, and metric definitions. Historical proposals may be retained for context; current behavior is governed by the active code and the latest accepted architecture decisions.

---

<p align="center">
  <sub>Observe precisely. Review deliberately. Execute only when authorized.</sub>
</p>
