# Recognition Human Test Lab — Design

## Intent
Provide a private browser workflow for a human to submit real anime-character images to the existing Cloudflare Workers AI vision model, inspect its suggestion, and record a human decision. Model output remains untrusted until a human reviews it.

## Goals
- Persian, right-to-left responsive page at the dedicated Worker root.
- Private bearer-token gate for inference, history, and review APIs.
- Real image inference through the existing Workers AI vision model.
- Human decisions: confirmed, corrected, rejected, or unknown.
- Durable decision history in an isolated EU Production D1 database.
- Image bytes held in memory only; persist SHA-256, media type, byte size, suggestion and review metadata, never the image itself.
- No confidence display until calibration evidence exists.

## Non-goals
- No Telegram login, bot webhook, session storage, or Telegram API calls.
- No Catch dispatch or enabling Catch targets.
- No automatic acceptance of a model suggestion.
- No public user registration or multi-user role system.
- No long-term image storage or dataset export in this increment.

## Approaches
1. Add the page to the existing kagecatch-control Worker. Rejected because its production configuration currently mixes Preview state and a live Telegram bot; this would couple image testing to bot operations.
2. Run a small separate Worker backed by isolated Production D1 and the existing Workers AI binding. Selected because the lab can be deployed and tested independently without changing the existing bot, webhook, Preview database, or durable-object namespace.
3. Build a full external web application plus API. Rejected for this increment because it introduces hosting, deployment, and authentication surfaces that are unnecessary for a single-owner evaluation loop.

## Architecture
A dedicated Worker named kagecatch-human-test serves an embedded Persian UI and same-origin APIs: health, inference, runs, and review. The UI holds the bearer token in memory only. The Worker validates image type, signature, and size; calls the vision model; and stores only an image digest and the pending model suggestion in D1. A human review updates the record once with an atomic pending-state condition.

## Security and privacy
- Worker access is gated by a randomly generated secret stored only as HUMAN_TEST_TOKEN.
- Secrets are never embedded in HTML, query strings, source code, or logs.
- Accept only JPEG, PNG, and WebP images no larger than 5 MiB.
- Reject invalid file signatures before inference.
- Never store uploaded image content or base64 payloads.
- Use no-store responses, restrictive CSP, frame-ancestors none, and no external page dependencies.
- All model output begins as a pending suggestion; there is no confidence claim and no Catch side effect.

## Infrastructure
- Dedicated Worker: kagecatch-human-test.
- Dedicated D1: kagecatch-production in EU jurisdiction, separate from Preview.
- AI binding only; no Telegram token, Core secret, webhook, or Durable Object binding.
- Observability enabled.
- Dedicated Wrangler config: wrangler.human-test.toml.

## Acceptance
A human can open the dedicated URL, enter the private token, upload a valid image, receive a model suggestion, and record one review action. Unauthorized calls never invoke AI. Repeated review of the same item is rejected. Production D1 contains the full review record but no image bytes.