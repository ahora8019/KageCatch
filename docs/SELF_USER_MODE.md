# KageCatch — Single-account Self-User mode

This guide describes the optional single-owner deployment profile. It does not describe a production-ready 1.0.0 release.

## What this profile changes

Self-User mode makes one Telegram identity the only control-bot owner and the only account allowed to create or restore a Telethon session.

- The Control Bot recognizes only `OWNER_TELEGRAM_ID` as the Owner. Other users are denied even if an old registry record says `MEMBER`.
- Invite redemption is skipped, and Owner callbacks for member administration, invitations, monitoring, and broadcasts are rejected.
- Python Core accepts account-scoped requests only for `KAGECATCH_SELF_USER_TELEGRAM_ID`.
- A successful Telegram login is not enough by itself: Core calls `get_me()` and requires the authorized MTProto account ID to equal the Telegram identity that initiated the connection.
- Session restoration is filtered to the configured identity. Existing records for other identities are left untouched, but cannot be used by this Self-User runtime.
- Catch execution remains disabled by default. This profile does not approve a target command, enable a target, or bypass manual-review and admission gates.

The Worker and Core settings must contain the same numeric Telegram user ID. Use the numeric ID of the person who will privately operate the Control Bot and whose personal Telegram account will be connected.

## Required configuration

### Cloudflare Worker

Set these Worker variables/secrets in the existing deployment environment:

| Name | Value |
|---|---|
| `SELF_USER_MODE` | `true` |
| `OWNER_TELEGRAM_ID` | The one allowed numeric Telegram user ID |
| `TELEGRAM_BOT_TOKEN` | Bot token in secret storage |
| `TELEGRAM_WEBHOOK_SECRET` | Webhook secret in secret storage |
| `CORE_API_URL` | HTTPS URL of the matching Python Core |
| `CORE_API_SECRET` | Same secret configured as `KAGECATCH_CORE_SECRET` in Core |
| `KAGECATCH_DB` | Existing D1 binding |
| `CONNECT_LINKS` | Existing Durable Object binding |

Do not create a second Worker against the same bot token as a shortcut. Telegram gives a bot one active webhook URL; any cutover must be planned and verified.

### Python Core

Configure the Core service with:

| Name | Value |
|---|---|
| `KAGECATCH_SELF_USER_TELEGRAM_ID` | The exact same numeric ID as `OWNER_TELEGRAM_ID` |
| `KAGECATCH_CORE_SECRET` | A randomly generated secret of at least 32 bytes; must match the Worker secret |
| `KAGECATCH_API_ID` | Telegram API ID |
| `KAGECATCH_API_HASH` | Telegram API hash |
| `KAGECATCH_FERNET_KEY` | Fernet key used to encrypt stored sessions |
| `KAGECATCH_SESSION_STORE_URL` | Optional authenticated D1-backed session store URL |

Generate a Fernet key locally with:

```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Keep every secret in the hosting provider's secret store. Never paste values into chat, issues, commits, or logs.

## Local checks

Python 3.11+ and Node.js 22 are required.

```bash
python -m pip install -e ".[api]"
python -m unittest discover -s tests -v
node --test worker/*.test.mjs
```

The Core environment variable can be set locally before starting the API:

```bash
export KAGECATCH_SELF_USER_TELEGRAM_ID="YOUR_NUMERIC_TELEGRAM_ID"
uvicorn kagecatch.core_api:app --host 127.0.0.1 --port 8000
```

The Worker variable is set in the Cloudflare Worker environment as `SELF_USER_MODE=true`; it is intentionally not enabled in the repository's shared default configuration.

## Security and operational limits

- Telegram Bot chats are not end-to-end encrypted. The native login flow sends the phone number, one-time code, and—only if Telegram requests it—the 2FA password through the bot backend. Message deletion is best-effort and does not turn the chat into an E2E-encrypted channel. Use only the official, trusted bot and do not share login credentials with anyone.
- Core checks the signed Worker request and then enforces the single configured account ID. This is an additional boundary, not a substitute for keeping the Worker secret private.
- SQLite session storage is suitable only on a single host with a persistent disk. Do not treat local SQLite on an ephemeral hosting filesystem as durable. Prefer the configured D1-backed store for deployments where the Core host has ephemeral storage.
- The existing repository architecture notes describe Preview-oriented infrastructure; the presence of this code does not provision isolated Production resources or verify a production webhook cutover.
- No real Telegram account login, live target-bot command, remote migration, or production deployment is part of this change.
- Keep all Catch targets disabled until character-level identification, exact target command syntax, target-response verification, quotas, and the separately approved controlled test are complete.

## Release status

This branch adds a fail-closed single-account profile and automated tests for its identity boundaries. It is a Self-User implementation increment, not a claim that all KageCatch components are production-ready or that version 1.0.0 has been released.




## Telegram-native Self-User interface

The Self-User control surface is entirely inside the Telegram chat. The Worker serves no Mini App or Web App route. A persistent reply-keyboard button labelled `پنل` and the `/panel` command open the KageCatch operations menu. The connected personal account can also send `.panel` or `.پنل` from Saved Messages; the command is delivered through the signed Worker queue and the panel is sent to that same owner chat. In a group, the command keeps the panel in that group. Private destinations are accepted only when the chat ID equals the connected owner ID; commands addressed to another person's private chat are rejected. The owner must have started the Control Bot before requesting a private Saved Messages panel.

The dashboard uses KageCatch's own operating vocabulary: start/stop observation, account and session management, operation status, connection recovery, and the operations center. Optional messenger, channel, and group links are shown only when their HTTPS URLs are configured; unconfigured promotional buttons are hidden.

The eight native categories are:
- حساب و نشست
- سلامت هسته
- موتور Catch
- مقصدها و منابع
- صف بازبینی
- ایمنی و حریم خصوصی
- گزارش عملیات
- تنظیمات و راهنما

Account, health, Catch, target, security, statistics, and settings routes use existing Core/Worker status surfaces. The review queue lists the configured owner's pending D1 items, then permits the owner to approve one candidate or reject the item. These decisions are owner-scoped and use an atomic pending-state transition. Approval records a human decision only; it does not enable or send a Catch command.

The optional `SELF_USER_GUIDE_MEDIA_URL` (or legacy `KAGECATCH_PANEL_IMAGE_URL`) may point to an HTTPS image or GIF sent with the `/start` guide. Optional `SELF_USER_MESSENGER_URL`, `SELF_USER_CHANNEL_URL`, and `SELF_USER_GROUP_URL` values configure external HTTPS links.

Phone, OTP, and 2FA authorization remain in the Telegram chat flow backed by the existing Core authorization endpoints. Secrets must never be placed in chat status messages, callback data, URLs, or application logs. Telegram chats are not end-to-end encrypted.

Inline keyboard styles use Telegram Bot API 9.4's `InlineKeyboardButton.style` values `success`, `danger`, and `primary`. Telegram chooses the actual themed colors; arbitrary pink shades cannot be set on native inline keyboard buttons.

The product's terminology, navigation, visual direction, and interaction rules are defined in [PRODUCT_IDENTITY.md](PRODUCT_IDENTITY.md). Reference screenshots are not copied as a product template.

## Recognition catalog and safe engine smoke test

The repository ships a small starter identity catalog in `kagecatch/data/anime_character_map.json`. Core loads it at startup (or uses `KAGECATCH_CHARACTER_CATALOG_PATH` when an explicit file is configured). The Cloudflare Workers AI vision endpoint returns a name suggestion only; the current provider is deliberately marked as requiring human review and its output is not treated as a calibrated confidence score or an execution authorization.

Run the end-to-end smoke test with:

```bash
python -m unittest tests.test_runtime_engine_smoke -v
```

This test exercises the actual spawn detector, image-recognition adapter, local identity catalog, CatchPipeline, CatchEngine, and atomic admission contract using a deterministic fake model and a dry-run target adapter. It does not send messages to Telegram or any target bot. Production Catch dispatch remains fail-closed until a verified target-specific adapter and response verifier are configured, and a target is explicitly enabled.
