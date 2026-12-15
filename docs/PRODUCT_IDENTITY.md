# KageCatch — Product Identity

**Status:** Product direction for the single-owner Telegram-native profile  
**Audience:** Owner-operated KageCatch deployments  
**Rule:** The reference screenshots are interaction/layout inspiration only. KageCatch must not reproduce another product's name, copy, visual identity, feature taxonomy, or decorative assets.

## Product definition

KageCatch is a Telegram-native signal-to-action system. It observes configured sources, qualifies incoming events, recognizes relevant character/media context, routes uncertain outcomes through human review, and permits downstream execution only when explicit safety gates are satisfied.

The single-owner profile changes the access model, not the product's identity or engineering standards. It removes member administration, invitations, and broadcast controls from the owner's everyday interface; it does not turn KageCatch into a generic automation dashboard.

## KageCatch's operating model

The product is organized around its own operational lifecycle:

1. **Connect** — authorize the owner's Telegram account and protect the session.
2. **Observe** — monitor only explicitly configured sources.
3. **Qualify** — reject irrelevant, malformed, duplicate, or unsafe events.
4. **Recognize** — resolve media and character candidates with bounded confidence.
5. **Review** — present uncertain results for a human decision.
6. **Authorize** — apply explicit owner consent, quotas, and target-specific policy.
7. **Execute** — perform only an approved action and verify the target response.
8. **Account** — preserve an auditable result without exposing secrets.

A successful earlier step never implies that a later step is ready. In particular, recognition is not authorization, and a queued action is not a successful execution.

## Product vocabulary

Use these terms consistently in Persian UI and documentation:

| Domain | KageCatch term | Meaning |
|---|---|---|
| Home | مرکز عملیات | Current system state and navigation |
| Account | حساب و نشست | Authorized Telegram identity and session lifecycle |
| Health | سلامت هسته | Worker, Core, and storage availability |
| Observation | دیدبان منابع | Configured sources and incoming-event state |
| Recognition | موتور تشخیص | Media qualification and candidate recognition |
| Review | صف بازبینی | Human decisions on uncertain results |
| Safety | دروازه ایمنی | Consent, quotas, deduplication, and target policy |
| Execution | اجرای کنترل‌شده | Approved action plus target receipt verification |
| Evidence | گزارش عملیات | Traceable state transitions and outcomes |

Do not label unavailable capabilities as active. A section that is not connected must say exactly what is missing and must not offer a button that implies it works.

## Interface direction

- **Surface:** Telegram private chat only; native messages, inline keyboards, and a persistent reply-keyboard shortcut. No Mini App or Web App.
- **Layout:** compact operational cards expressed as readable Telegram messages; grouped inline buttons; predictable Back and Home navigation.
- **Palette:** graphite/near-black foundation, Kage cyan for system identity, electric violet for recognition/analysis, and restrained amber/red for warnings and blocked actions. Telegram chooses actual button colors for supported button styles; arbitrary colors are not guaranteed.
- **Iconography:** original geometric K-mark, frame corners, signal pulse, and target brackets. Do not reuse another bot's logo, background, GIF, illustrations, or icon set.
- **Typography and language:** concise Persian-first RTL copy, with stable English identifiers only where useful for technical clarity.
- **Tone:** precise, calm, technical, and honest. Avoid another product's slogans, emoji patterns, button labels, and sales language.

## Native Telegram navigation

The owner menu should expose KageCatch domains, not a generic list of unrelated bot features:

- حساب و نشست
- سلامت هسته
- موتور Catch
- مقصدها و منابع
- صف بازبینی
- ایمنی و حریم خصوصی
- گزارش عملیات
- تنظیمات

A menu destination must route to a real page or show a clear unavailable-state explanation. In the current Self-User branch, the review destination lists only the configured owner's pending items and records an explicit approve/reject decision in D1. Approval records a human decision only; it does not dispatch a Catch command. The UI must keep that distinction visible.

## Single-owner boundaries

- The Worker must require the configured `OWNER_TELEGRAM_ID` for every owner-only message and callback.
- The Core must independently enforce the configured single-account Telegram identity.
- No member-management, invitations, or broadcast UI in the single-owner profile.
- Never print full phone numbers, login codes, 2FA passwords, bot tokens, API credentials, or Telethon session strings.
- Bot chats are not end-to-end encrypted. Message deletion is best-effort and is not a substitute for secret handling.
- Catch remains disabled until target-specific command grammar, explicit consent, idempotent admission, quotas, and response verification pass.

## Honest status and metrics

Do not invent coins, credit balances, subscription time, energy consumption, or activation costs. Those concepts require a real entitlement/billing model and authoritative data source. Until then, show actual connected-account status, Core health, enabled/disabled state, queue counts when available, and timestamps from the backend.

The “enable all” concept must not activate a bundle of unverified features. Use a safety-gated action only when every included capability has an implemented backend, explicit owner consent, and passing tests.

## Acceptance criteria for new UI work

- The KageCatch name and visual language are used throughout; no Safir/Self Saz naming or copied assets remain.
- Every visible button has an implemented, tested action or a clearly disabled explanation.
- Navigation is owner-only and rechecks authorization on every callback.
- The dashboard displays backend-derived state only.
- The UI distinguishes connected, available, ready, enabled, queued, and completed states.
- No action is described as successful before the backend confirms it.
- The complete Worker and Python test suites pass.
