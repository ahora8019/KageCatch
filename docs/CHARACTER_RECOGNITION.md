# Character Recognition and Catch Safety

## Recognition path

1. KageCatch accepts only a spawn message from the configured SenpaiCatcher sender that contains the expected spawn phrase and video media.
2. The Telegram video download is size-bounded. KageCatch extracts one frame rather than forwarding the complete video.
3. trace.moe may provide anime and scene metadata. Its similarity score is anime/scene evidence, never character identity confidence.
4. The Core sends the extracted frame to the authenticated Cloudflare Worker endpoint. The request uses the existing Core HMAC secret, timestamp, nonce, and D1-backed replay ledger.
5. The Worker calls the Workers AI vision model and returns only a proposed character name or null. It does not return a confidence score and has no access to the Catch command path.
6. CharacterModelAdapter deliberately marks this provider as review-only. A non-empty suggestion becomes a candidate in the owner's manual-review queue. An empty or invalid result remains unknown/review; it is not guessed.

The image is sent to Cloudflare Workers AI for inference. The current model is Meta Llama 4 Scout, model ID @cf/meta/llama-4-scout-17b-16e-instruct. The provider accepts JPEG, PNG, and WebP frames up to 5 MiB. Requests are authenticated and replay-protected; image bytes, prompts, and model output are not written to application logs.

## Free-tier behavior

Workers AI has a daily free allocation of 10,000 Neurons per day on the Workers Free plan, according to Cloudflare's pricing documentation. The allocation resets daily. Requests fail when the free allowance is exhausted; KageCatch does not upgrade the account or fall back to paid inference.

- Pricing: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Model: https://developers.cloudflare.com/ai/models/@cf/meta/llama-4-scout-17b-16e-instruct/
- Binding setup: https://developers.cloudflare.com/workers-ai/configuration/bindings/

The application treats quota exhaustion, model errors, malformed output, timeouts, missing bindings, and missing configuration as an unavailable suggestion. These failures never grant Catch permission.

## Catch Engine status

The Core composes a CatchPipeline when the recognition and review components are available. The CatchEngine is initialized with enabled = false, and the default user opt-in check always returns false. The default adapter factory refuses live dispatch. All incoming detections therefore fall back to manual review.

Catch dispatch remains a release blocker until all of these conditions are independently satisfied:

- A curated, versioned character catalog is populated and collision-checked.
- Character-level model performance is evaluated on representative images and a calibrated confidence threshold is established.
- The owner explicitly enables Catch for the intended account and target.
- Each target bot's command grammar is verified and approved.
- A target-specific response verifier can confirm a real Catch receipt.
- Atomic admission, deduplication, quotas, retry policy, and controlled-account tests pass.

Approving a manual-review item records the owner's decision. It does not send a command to a target bot and does not enable automatic Catch.
