# OpenAI OAuth Proxy

Single-user, single-replica OpenAI-compatible proxy backed by a ChatGPT-authenticated Codex App Server. Bifrost keeps its built-in `openai` provider and sends requests to this service; the proxy never receives OAuth token values.

## Supported API

- `GET /v1/models`: visible Codex Models.
- `POST /v1/chat/completions`: streaming and non-streaming Chat Completions, system/developer/user/assistant history, inline PNG/JPEG/WebP data URLs, JSON Schema output, reasoning effort, and client function tools.
- `POST /v1/responses`: streaming and non-streaming Responses, stored resume/branch behavior, inline images, JSON Schema output, reasoning effort and summaries, cancellation, and single/parallel/repeated client function tools.
- `/healthz`, `/readyz`, and bearer-protected `/metrics` operational endpoints.

Unknown fields and unsupported endpoints fail explicitly. Documented OpenAI top-level request fields are shape-validated and accepted; fields without a Codex App Server equivalent are compatibility no-ops. This includes sampling and penalty controls, log probabilities, token/choice limits, stop sequences, audio/output modalities, prediction, verbosity, web search options, OpenAI resource metadata/lifecycle controls, moderation, prompt-cache hints, client identifiers, stream obfuscation, and truncation.

Daybreak access programs are selected by model ID, so request bodies stay OpenAI-shaped. For each explicit program that Codex model discovery accepts for the signed-in account, `GET /v1/models` lists an alias after the model, such as `gpt-5.5@daybreak-blue` or `gpt-5.5@daybreak-red`. A request for an alias runs the turn on the underlying model with that program (App Server `turn/start` `cyberAccessProgram`) and echoes the alias as the response `model`. The plain model ID sends no program, so the account's default treatment applies. The program applies to each turn separately: a `previous_response_id` follow-up uses the program of the model it names. An alias the account is not offered returns `model_not_found`. OpenAI's servers still decide access; the proxy only forwards the choice.

Legacy JSON object mode (`response_format.type: "json_object"` for Chat and `text.format.type: "json_object"` for Responses, including Bifrost-converted requests) is accepted as a compatibility no-op. Codex App Server exposes only schema-constrained output, so this mode does not guarantee valid JSON. Use `json_schema` when output structure must be enforced.

Responses `input` items are the one exception to the fail-explicitly rule. Documented item types the App Server cannot reproduce — `additional_tools`, `item_reference`, `compaction`, hosted-tool calls and their outputs, `custom_tool_call`, `local_shell_call`, `shell_call`, `apply_patch_call`, `program`, the MCP items, historical `reasoning`, and completed `function_call` and `function_call_output` items — are accepted and dropped before translation, because agent clients replay their own transcript verbatim and a rejected history item would end the conversation rather than degrade it. Codex cannot safely replay opaque encrypted reasoning or its legacy function-call format in a fresh thread. Dropping is lossy: history those items carried is not visible to the model. Only `message` items are translated from ordinary Responses history; active function-output continuations use the separate tool-continuation path. Clients must not rely on those fields changing generation or response data. `service_tier` and explicit reasoning efforts, including `none`, are forwarded because Codex supports them; non-`none` efforts must be advertised by the selected model. Streaming Chat honors `stream_options.include_usage`; authoritative usage remains App Server-provided. Embeddings, actual audio output, file APIs, remote image URLs, hosted tools, internal Codex tools, multi-user isolation, and a downstream Codex CLI remain non-goals.

## Run Locally With Docker Compose

The bearer tokens are required; the service exits at startup without them rather than accepting unauthenticated requests. Install `direnv`, then create a local, untracked `.envrc` and set independent values generated with `openssl rand -hex 32`:

```sh
cp .envrc.example .envrc
# Edit .envrc and set both token values.
direnv allow

docker compose up --build --detach
```

Direnv loads the tokens while the repository directory is active; `compose.yml` consumes them without storing secrets in Compose configuration. Compose persists `/data`, binds ports 8080 and 8081 to host loopback only, and exposes the admin listener through that loopback binding. Do not change the admin port binding to a non-loopback address. Verify `http://127.0.0.1:8080/healthz`, then open `http://127.0.0.1:8081` to complete device login. Until login succeeds, model requests return `authentication_required`. Stop the local service with `docker compose down`.

## Bifrost

Use pinned multiarch Bifrost `maximhq/bifrost:v1.6.11@sha256:ef8e686b3588884066ec3d0e57f3fc15136b11047ad94678adefe5a9573539af`. Start from `deploy/bifrost/config.example.json`, replace the example `namespace` in its service FQDN, and keep `allow_private_network: true`.

The Bifrost environment variable `OPENAI_PROXY_TOKEN` must equal the proxy Secret value `BIFROST_PROXY_TOKEN`. Clients send models as `openai/gpt-5.4`; Bifrost removes the provider prefix. The upstream `base_url` is the proxy origin without `/v1`, because Bifrost appends the incoming `/v1/*` path.

## Install

1. Choose the target namespace and replace the example `namespace` in Bifrost configuration and any namespace selectors or overlays.
2. Ensure the default StorageClass is an encrypted StorageClass, or set an encryption-backed `storageClassName` in an overlay.
3. Create Secret `openai-oauth-proxy` with independent random `BIFROST_PROXY_TOKEN` and `METRICS_TOKEN` values of at least 32 characters. Set Bifrost `OPENAI_PROXY_TOKEN` to the same value as `BIFROST_PROXY_TOKEN`.
4. Create a Kustomize overlay that replaces the base's intentionally non-pullable example image with a published `repository@sha256` manifest digest, apply the overlay, and wait for `pod/openai-oauth-proxy-0` readiness.
5. Open the loopback-only admin service with `kubectl port-forward pod/openai-oauth-proxy-0 8081:8081`, visit `http://127.0.0.1:8081`, and complete device login.

The admin service can be exposed to a trusted private network as an explicit opt-in. Set `ADMIN_HOST=0.0.0.0` and `ADMIN_ORIGIN` to its exact HTTPS origin, such as `https://openai-proxy-admin.example.ts.net`. Keep the Service private, restrict access with network identity policy, and configure only one origin. Loopback access remains allowed.

The example Secret is intentionally invalid and excluded from Kustomize. Never commit rendered Secrets.

## Operations

- Upgrade: publish and inspect an amd64/arm64 image, replace the immutable overlay digest, validate the rendered Kustomize overlay, then apply it.
- Codex 0.145.0 continuation limitation: `dynamicTools` are set only by `thread/start`; `thread/resume` and `thread/fork` cannot replace them. A stored Responses continuation must therefore send the exact inherited effective function definitions and `tool_choice`. Adding, removing, changing, or switching to/from `none` is rejected before App Server work. New response lineages may define a new configuration.
- Codex 0.146.0 raw-event limitation: cold `thread/resume` and `thread/fork` disable raw events, so those paths cannot return `reasoning.encrypted_content`. Normal stateless history replay starts a raw-enabled thread and is unaffected.
- Rollback: restore the previous immutable image digest and apply it. Database migrations must remain compatible with the restored release.
- Logout: use the loopback admin page. Device login, refresh, and logout are delegated to App Server; the proxy does not parse credential files.
- Probes: `/healthz` reports terminal supervisor health; `/readyz` additionally requires App Server and account readiness and is removed during drain/recovery.
- Metrics: scrape `/metrics` on port 8080 with `Authorization: Bearer <METRICS_TOKEN>` from the allowed monitoring workload.
- Backups: treat PVC backups as credentials. Stop or quiesce the pod, take an encrypted snapshot of `/data`, restrict restore access, and test restore procedures.
- Egress: plain NetworkPolicy cannot select hostnames. Replace broad TCP 443 fallback with an FQDN-aware CNI policy or controlled HTTPS egress proxy where destination enforcement is required.
- Availability: one single replica means upgrades, pod replacement, node loss, and restart recovery cause downtime. Pending tool continuation is intentionally lost across App Server or proxy restart and returns `proxy_continuation_lost`; completed stored threads remain resumable.

## Verification

The offline gate uses Node 26, the latest Bun release, Python 3.15.x, Codex 0.175.0, the official OpenAI JavaScript client, a real fixture-provider App Server, real pinned Bifrost when Docker is available, and representative OpenCode/Hermes clients. External agent tests are explicitly skipped only when the corresponding binary is absent; CI installs pinned OpenCode 2.3.2 with `bun i -g --trust @opencode/cli@2.3.2` and Hermes Agent 0.23.2 so both are required there. Hermes uses its separate installer-managed Python 3.14.9 environment.

Run `bun install --frozen-lockfile`, `bun run protocol:check`, `bun run deps:check`, and `bun run check`. Docker and Kubernetes release checks must be reported as passed or unavailable, never conflated.

`protocol:generate` replaces the generated protocol directory only after both Codex generators succeed, removing obsolete files from earlier versions. `protocol:check` regenerates the files and fails when they differ from its initial snapshot. After an intentional Codex upgrade, review the regenerated changes and rerun the check.

Live ChatGPT tests are serial, consume subscription capacity, and run only when both `LIVE_CHATGPT_TESTS=1` and `LIVE_CHATGPT_CODEX_HOME=/path/to/pre-authenticated-temporary-home` are set. They accept no token parameters and must not run in ordinary CI.

## Security And Support

Codex sandboxing is disabled with `sandbox_mode = "danger-full-access"`; omitting it would enable Codex's read-only default. New and forked threads inherit the managed configuration. Cold resumes explicitly reapply `sandbox: "danger-full-access"` because Codex 0.163.0 otherwise restores the stored thread's previous policy. Sandboxing client-side tools is the client's responsibility. Restart the proxy after upgrading to replace the previous baseline and apply the new policy to resumed or forked stored threads.

Logs contain request metadata only: no prompts, images, tool payloads, authorization headers, raw App Server events, token fields, or credential paths. Keep the admin port loopback-only, maintain separate proxy/metrics tokens, preserve non-root/read-only/capability-free container settings, and report security issues privately to the repository owner rather than attaching credentials or backups to an issue.

Node 26 is a Node Current release, not LTS. Exact pinning makes drift visible but increases upgrade cadence and ecosystem risk; review scheduled dependency pull requests and image scans before release. Supported incidents should include release SHA, stable error code, sanitized request ID, probe state, and process generation, never request content or credentials.
