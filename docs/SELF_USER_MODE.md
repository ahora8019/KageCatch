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


## Persian Self-User chat dashboard and Mini App

The Worker serves the dark Persian RTL Mini App at `/miniapp` and its same-origin API at `POST /miniapp/api`. The chat dashboard is owner-only and includes the following optional Worker variables:

| Variable | Purpose |
|---|---|
| `SELF_USER_MINIAPP_URL` | Public HTTPS URL ending in `/miniapp`; used by the Telegram Web App button |
| `SELF_USER_GUIDE_MEDIA_URL` | Optional HTTPS image or GIF shown with the short panel guide |
| `SELF_USER_MESSENGER_URL` | Optional HTTPS link for the dedicated messenger |
| `SELF_USER_CHANNEL_URL` | Optional HTTPS channel link |
| `SELF_USER_GROUP_URL` | Optional HTTPS group link |
| `SELF_USER_CATCH_ENABLE_APPROVED` | Must remain unset/false until Catch execution is separately approved |

Configure the Mini App domain with the bot through BotFather and use an HTTPS Worker URL. The Mini App submits the raw `Telegram.WebApp.initData`; the Worker validates its HMAC using the bot token, enforces a five-minute freshness window, and compares the verified Telegram user ID with `OWNER_TELEGRAM_ID`. It never trusts `initDataUnsafe` or a user ID supplied separately by the browser. The Worker derives the account ID itself and signs the internal Core request.

The Mini App supports the existing Core phone, OTP, and 2FA authorization endpoints. Phone numbers, OTPs, and 2FA passwords are sent only in HTTPS request bodies to the Worker and signed Core requests; they are not included in URLs, chat messages, browser storage, or application logs. Telegram's bot and Mini App surfaces are not end-to-end encrypted, so use only the official bot and a trusted deployment.

### UI capability boundaries

- The dashboard and Mini App show the real connection and Catch flags returned by Core.
- The current Core does not persist a displayable masked phone, coin balance, time balance, consumption rates, or activation price. Those values are explicitly shown as unavailable rather than fabricated.
- The eight category tiles are UI placeholders until their corresponding backend modules exist.
- The “روشن کردن ۲۰ بخش” action is intentionally disabled because twenty executable modules do not yet exist.
- Catch activation is denied unless `SELF_USER_CATCH_ENABLE_APPROVED=true`; do not set it until the command grammar, target verification, quotas, and controlled test are explicitly approved.
- Member management, invitations, monitoring other users, and broadcasts are not present in this Self-User keyboard or Mini App.

Inline keyboard colors use Telegram Bot API 9.4's `InlineKeyboardButton.style` values: `success`, `danger`, and `primary`. Telegram chooses the actual themed colors; arbitrary pink shades are available only in the Mini App CSS, not the native inline keyboard style field.
