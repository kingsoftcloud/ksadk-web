# Changelog

## Unreleased

## 0.3.28 - 2026-12-26

- Keep drafts and attachments in the composer when Enter is pressed during a reply. Send the next message manually after the reply ends.
- Keep early input in a new conversation while the initial session list loads. Retry failed session lists without losing the current draft or switching conversations.
- Keep form and card values available for manual retry when the service rejects a submission. Preserve the original request identity on retry.

## 0.3.27

- Bind AG-UI feedback to the confirmed reply. Show rejected or pending feedback on that reply and leave retries to the user.
- Group reasoning by run and keep expanded reasoning open as earlier history loads. Preserve links with fragments and keep session actions separate.
- Clear pending tool indicators when a stream fails. Hide raw checkpoint and A2UI validation data in historical errors.
- Identify invalid hosted attachments before uploading. Offer the saved form when local A2UI validation fails.
- Update the locked Mermaid dependency es-toolkit to 1.54.0.

- Send ordered text, images and documents through AG-UI when the selected transport supports every attachment. Show the RunAgent fallback before sending to older runtimes. Keep failed drafts in their original conversations.
- Preserve live text, tools and cards when loading older pages. Follow accepted form and approval decisions without resubmitting them or uploading the same attachments again.
- Restore editable A2UI forms when a card action is unreachable. Keep field bindings and approval actions working in standalone npm installations without consumer overrides.
- Render Markdown emphasis next to Chinese, Japanese and Korean punctuation in plain and math messages. Limit oversized card and Teams inputs before rendering.
- Support renaming conversations from the sidebar and keep authorization cards stable during status checks.

## 0.3.26 - 2026-12-14

- Restore submitted approvals without making them actionable again while a later decision is being prepared. Display bounded multi-action previews and retain reviewed decisions.
- Keep distinct reply items, tool receipts, plan updates and selected LangGraph answers consistent across reconnects and paged history.
- Batch text updates without crossing approval boundaries, discard stale events and release replaced readers. Keep the mobile history drawer open during restoration.

## 0.3.25 - 2026-12-12

- Restore long conversations across refreshes and session switches, even when the newest page contains only internal records. Keep restored messages visible while live updates reconnect.
- Preserve message, tool and remote-agent card order across partial history pages. Hide internal LangGraph snapshots and avoid duplicate attachment cards.
- Keep download links intact when rendering and copying Markdown, including fenced code blocks.
- Show when a message with an attachment, plan or goal will use RunAgent in an AG-UI conversation.

- Keep approval recovery on the original assistant turn when AG-UI request IDs differ from durable runtime IDs.
- Replace the pre-approval transcript atomically during replay, preserving tool calls, cards and other conversation turns.
- Follow the existing live stream after approval and retain recovery after refresh or a disconnected stream.

## 0.3.24 - 2026-12-11

- Keep reasoning, text and tool rows in their original order when reading grouped conversation history across pages.
- Apply authoritative AG-UI reasoning corrections to their existing blocks without duplicating thinking or replacing unrelated messages.
- Show one assistant heading for each user turn across streamed reasoning, tools, text and approval recovery.
- Keep user-input order across approval recovery and older-history pagination, including AG-UI wire IDs that differ from durable run IDs.

## 0.3.23 - 2026-12-10

- Load long conversation timelines without waiting for the full reasoning text. Open a reasoning row to read its complete text on demand.
- Show the assistant heading above the first activity in its turn and align the reasoning panel with tool rows.
- Preserve the order of user messages, assistant text and tools across timeline pages.

## 0.3.22 - 2026-12-03

- Keep user messages, assistant text and tool calls in their original order through pagination, session switches and refreshes. Failed tool results remain attached to the corresponding call.
- Resume streaming text after a connection loss or refresh and keep completed replies available to copy.
- Respect gateway retry delays when opening a chat or reading older history. Internal compaction checkpoints stay out of the conversation timeline.
- Open Teams workspaces when the group policy includes a token budget.

## 0.3.20 - 2026-11-27

- Keep the visible message and reading position steady while loading older conversation history. Prefetch older pages and use a smaller continuation page when a transfer stalls.
- Recover admitted Hosted AG-UI runs after a connection loss and restore replies without resubmitting the original input.
- Preserve the user's message and its place in the timeline when switching conversations or reconciling a live response with saved history.

## 0.3.19 - 2026-11-26

- Page through long conversations while preserving the order of messages and the pairing of tool calls with their results.
- Load large tool inputs and outputs on demand, and resume an interrupted read from the last confirmed chunk.
- Restore the selected conversation and recover replies after a refresh or connection loss.

## 0.3.18 - 2026-11-11

- Keep reasoning, tool calls and text in stream order, including when late reasoning snapshots arrive. Show one active thinking indicator.
- Restore DSH replies after refreshing during a stream and show rejected tool calls correctly in history.
- Send MCP authorization controls only when a LangGraph runtime advertises support.

## 0.3.17 - 2026-11-08

- Show MCP OAuth requests in the original conversation and follow the same run after authorization, including after reconnecting.
- Keep answers in unsupported question cards, and clear execution modes when the runtime withdraws them.
- Restore completed tool calls, form responses and assistant messages in their original turn when loading chat history.

## 0.3.16 - 2026-11-03

### Execution tiers and runtime questions

- Render the runtime-declared execution tiers as the single permission control, so the admitted mode stays visible and can be changed without a separate settings dialog.
- Render Codex user questions as a structured-input card with typed options and a free-text answer, and keep the answered card in restored history.

## 0.3.15 - 2026-11-02

### Structured form submissions

- Adapt unambiguous numeric and boolean control values to the saved business JSON Schema before client validation and dispatch, including A2UI, default forms and legacy AG-UI continuation.
- Preserve valid JSON values, string identifiers and valid union answers. Keep empty numeric input, ambiguous alternatives and lossy numeric conversions as correctable validation errors.
- Isolate independent local Git worktrees from Vitest discovery while retaining its default exclusions and all current-source tests.

## 0.3.14 - 2026-11-02

### A2UI and structured input

- Render validated A2UI v0.9.1 surfaces with the official renderer, incremental updates, local icon assets and application-registered component catalogs. Keep the legacy catalog path and fall back to the saved business Schema when a presentation cannot be rendered.
- Support nested JSON forms without losing false, zero, null, empty arrays or objects. Keep correctable validation errors editable and wait for the Runtime to confirm answer consumption before completing an interaction.
- Preserve submitted input, selections and checked values in read-only history, redact sensitive fields, and keep large forms scrollable on narrow or short screens.

### Conversations and compatibility

- Reconcile live cards and restored history without duplicate surfaces or tool results. Isolate recreated cards and delayed callbacks by their owning run and surface generation.
- Apply authoritative streamed text replacements while retaining tool, reasoning and card history. Show waiting and uncertain connection states without reporting a normal input interrupt as an execution failure.
- Preserve existing library entrypoints and host presentation hooks, add catalog registration exports, and keep Node/SSR imports usable. Interactive continuation and other advanced controls require matching Runtime capabilities; updating the UI does not upgrade the backend.

## 0.3.13 - 2026-10-15

### History and live conversations

- Preserve the original order of user inputs, interleaved assistant output, and native tool results across streaming, refresh, and history pagination. Keep live turns and local drafts while a history page is loading.
- Negotiate bounded history reads with compatible runtimes, preserve history provenance, recover stale cursors, and retain readable pages when supplemental details time out. Older runtimes retain their advertised pagination behavior.
- Render canonical child scopes and A2A text artifacts without replacing the root transcript. Scoped cancellation is enabled only when the runtime advertises support.

### Approvals and input

- Present tool approval above the composer and restore native LangGraph approval history after refresh. Preserve rejected, cancelled, unknown, and asynchronously rejected delivery states.
- Wait for HTTP admission before resolving an approval, and stop retrying cancelled subscriptions or permanent subscription errors.
- Keep input-method confirmation Enter from submitting a message, and isolate queued inputs, history requests, and delayed updates when switching Agents or drafts.

### Consumers and validation

- Fix strict TypeScript and React lint errors while preserving Teams schema validation and current-session cancellation checks. CI checks types, lint, Node tests, builds, and browser interaction ownership on feature branches.

- Companion UI for KsADK 0.8.6; production consumers should pin this exact npm version. The package includes the reusable React library and SDK static UI; Hosted UI deployment remains owned by its host.
- The formal release preflight runs frontend and Node tests, lint, all four builds, conversation/demo browser tests, provenance checks, and an isolated packed-package import check. Demo fixtures are sample data and do not prove a deployed backend integration.

## 0.3.8 - 2026-09-11

- Add the componentized Agent Teams contracts, client, workspace components,
  execution types, and stylesheet as additive public exports.
- Keep existing Hosted UI and conversation exports unchanged.

## 0.3.7 - 2026-09-09

- Isolate page state, cached sessions, drafts, and delayed callbacks by the
  authenticated principal so switching identities cannot reveal or mutate the
  previous identity's conversation state.
- Restore scoped semantic styles in the standalone workbench and keep the
  full-screen initialization shell correctly sized.
- Hide context percentages and provenance labels when the runtime does not
  supply authoritative usage metadata.
- Resume the same run's event subscription after an accepted or duplicate
  interaction receipt, so approval results and tool output appear without a
  manual page reload.

## 0.3.6 - 2026-09-08

- Restore full-screen sidebar and conversation layout in Hosted UI and embedded
  workbenches by placing layout utilities beneath the stylesheet scope wrapper.
- Give assistant responses more reading space on wide screens.
- Render inline code without decorative borders or backgrounds, and wrap long
  code fragments without overflowing the conversation.
- Improve Markdown table sizing, cell wrapping, and horizontal scrolling.

## 0.3.5 - 2026-09-07

- Add an instance-scoped `AgentEngineClient` and `ApiFacadeImpl` so Studio and
  other embedded hosts can inject their authenticated fetch function and bind
  every action, stream, upload, and replay request to one Agent without global
  fetch mutation or cookie-based target selection.
- Export `useAgentChat`, `AgentConversationTimeline`, and
  `AgentConversationComposer` as the shared conversation composition layer.
  Local Studio Agents, Studio cloud Agents, remote LangGraph deployments, and
  Hosted UI now reuse the same session replay, streaming, reasoning, approval,
  HITL, and composer behavior while keeping their own outer product shell.
- Export fine-grained message, processing, interaction, Markdown, attachment,
  and composer controls. The main composition surfaces accept `className` and
  expose stable `data-slot` selectors for consumer styling.
- Scope the library stylesheet under `.ksadk-web` and remove document-level
  resets from the embeddable CSS entrypoint, allowing consumer theme variables
  and later CSS rules to override the shared defaults safely.
- Preserve historical Hosted Agents through the existing capability-driven
  transport negotiation: canonical Conversation v1 is used when advertised,
  while a missing surface keeps the Responses / AG-UI compatibility path.

- Restore paginated durable conversation history, native tool results and question answers across refreshes.
- Show runtime context usage with model-catalog window metadata, hover and click disclosure, and manual compaction progress.
- Use neutral cancellation and waiting surfaces, visible thinking animations, and host-provided welcome content.

## 0.3.4 - 2026-08-31

- Normalize the real RuntimeEvent/v2 wire shape before presentation: consume
  `item.updated.update` as a named content part, retain stable
  `run_id / scope_id / item_id / part_id` identity, apply append versus
  replace semantics, handle atomic `item.snapshot_replaced`, and settle failed
  tool items instead of leaving them visibly running.
- Give each canonical run exactly one transcript owner. Live canonical items
  replace the same run's legacy replay projection, while reconnect rebuilds the
  complete durable item timeline. Distinct reasoning items, repeated calls to
  the same tool, commentary messages, and the final answer no longer collapse
  into one row or render twice.
- Rebuild refreshed sessions from the complete persisted RuntimeEvent/v2 log
  instead of rendering every cumulative `ListSessionMessages` snapshot as a
  separate answer. Canonical runs retain item identity across reload, while
  historical runtimes without canonical events continue to use the projected
  message API as a compatibility fallback.
- Repair the legacy runtime shape that streamed an answer through the
  reasoning channel and repeated it as a terminal snapshot. When no text
  delta was received and the exact terminal answer is mirrored only at the
  tail of the final thinking block, the renderer removes that run-local mirror
  before presenting the authoritative answer; unrelated or repeated text is
  never deduplicated by content.
- Keep a conversation turn active until an explicit run-level terminal status
  arrives. Completed user messages, tools, approvals, usage reports, and
  provider notifications no longer unlock the composer or trigger duplicate
  submissions while the agent is still running.
- Make active reasoning visibly animated with a motion-safe text shimmer,
  matching WeWork's low-noise thinking treatment across both canonical and
  legacy rows while preserving the compact, collapsible completed state.
- Follow new output only while the reader remains near the bottom. Replayed
  snapshots and terminal layout changes preserve an intentionally scrolled-up
  viewport instead of pulling it back to the latest token.
- Publish a dedicated interactive GitHub Pages demo that exercises the shared
  reasoning, tool, approval tray, token-by-token Markdown, feedback, and
  composer components entirely in the browser. It is explicitly labelled as
  local sample data instead of attempting to connect to a nonexistent Agent
  backend.

## 0.3.3 - 2026-08-28

### Headless conversation surface

- Add the Node/SSR-safe `@kingsoftcloud/ksadk-web/conversation` entrypoint with
  strict ConversationSurface/Input/Item v1 decoders, input preflight, bounded
  HTTP/SSE reconnect, passive renderer data, and the shared identity reducer.
- Route the bundled Hosted UI through the same conversation client and reducer
  when a valid Surface is advertised. A Surface HTTP 404 keeps the existing
  Responses / AG-UI / legacy path; malformed surfaces and server failures do
  not silently bypass the declared contract.
- Preserve different item identities even when their text is equal, ignore
  replayed `(itemId, sourceEventId)` pairs, keep terminal items monotonic, and
  retain additive unknown item kinds for replay/audit without rendering a
  repeated transcript card; newer schemas on known kinds safely downgrade to
  one passive fallback card.
- Preserve the canonical item timeline for renderers: a separate native tool
  result enriches its original `callId` tool card rather than rendering a
  duplicate card, while reasoning, tools and answers keep their original
  interleaving. Add an immutable exact `kind + payloadSchemaRef` trusted
  renderer catalog; providers cannot supply executable UI code in event
  payloads or claim a future schema version.
- Keep `output` and `reasoning` summaries as a compatibility view beside the
  canonical timeline, so Studio can adopt the shared reducer without a second
  text aggregation implementation during the 0.8.3 transition.
- Keep canonical approvals without a durable `revision` read-only. Consumers
  must not guess a revision or submit them through the revision-CAS Interaction
  API until the server supplies an authoritative value.
- Make attachment upload and model selection first-class canonical inputs in
  Hosted UI. Unsupported inputs and oversized files fail before upload or turn
  submission instead of silently degrading to legacy `RunAgent` behavior.
- Prove the headless entrypoint from a minimal independent consumer across two
  turns, cursor reconnect, text/tool/approval/unknown-item rendering, and
  revision-CAS approval submission.
- Add a repeatable release preflight that runs unit, Node contract, lint, all
  production builds, canonical Conversation browser E2E, provenance checks,
  npm packing, and a clean tarball-install public API smoke test.

## 0.3.2 - 2026-08-21

Release candidate for the durable Interaction/v1 web experience. This is the
reviewed source that replaces the internal beta sequence. Publication remains
blocked on the current-digest cross-repository preproduction gate and uses the
protected release workflow only after that gate is green.

- Unify the Hosted UI composer with Studio's compact attachment, approval,
  model, Goal, and Plan controls. The runtime's ordinary agent loop remains
  internal rather than appearing as a third user-selectable mode; a future
  eval-driven improvement loop must advertise its own honest capability.
- Simplify the session list: completed runs no longer expose raw status text;
  active sessions use a small activity ring and subtle background, while failed
  sessions use a restrained error dot.
- Keep RuntimeCapabilityMatrix decoding executable before the TypeScript build,
  so the same fail-closed contract projection is covered by both browser tests
  and the npm publication workflow's Node compatibility gate.

## 0.3.2-beta.5 - 2026-08-21

When the composer Interaction tray owns a pending approval, its tool-history
row is now strictly read-only. This removes the second legacy approve/reject
entry point while preserving the command arguments and terminal audit result.

## 0.3.2-beta.4 - 2026-08-21

Fixes the legacy Responses approval bridge: a pending approval is retained in
the read-only tool history and also normalized into the unified Interaction
tray immediately above the composer.  The submit still uses the compatible
Responses approval transport when Interaction/v1 is unavailable.

## 0.3.2-beta.3 - 2026-08-20

Adds package-internal release provenance. Hosted UI and the preproduction gate
can verify the resolved tarball's source basis and Interaction/v1 contract
digest instead of trusting an external evidence label.

## 0.3.2-beta.2 - 2026-08-20

Rebuilt the immutable beta artifact from the complete Interaction/v1 source.
This supersedes `0.3.2-beta.1`, whose vendored Hosted UI tarball predated the
two fixes below.

- Treat a successful `SubmitInteraction` receipt as durable acceptance, not as
  proof that the framework execution has already completed its resolution.
- Add the queue tray and read-only historical interaction anchors to the
  published artifact, rather than leaving them only on the Web source branch.

## 0.3.2-beta.1 - 2026-08-19

> Unifies durable human-in-the-loop decisions behind one `Interaction/v1`
> client. Counterpart of the agent-kernel Interaction/v1 contract: pending
> approvals, structured inputs, and AG-UI interrupts normalize to a single
> Interaction shape with one submit path (`SubmitInteraction`) with
> revision CAS, idempotency keys, and first-wins terminal semantics.

### Interaction/v1 (headless core)

- New `src/core/interaction/` module: `InteractionClientImpl` + shared
  `InteractionStore` with strict first-wins semantics (a terminal record
  never regresses to pending), revision-based optimistic concurrency, and
  an idempotency-key double-submit guard.
- Transport adapters normalize three sources into the same Interaction:
  Interaction/v1 SessionEvents (`interaction.requested` / `.resolved`,
  rejection is `resolved.outcome="rejected"`, not a fifth event type),
  Responses `mcp_approval_request`, and AG-UI interrupts. Components never
  branch on the approval protocol.
- New public API: `POST /agentengine/api/v1/SubmitInteraction`
  (`submitInteraction` on `ApiFacade`), receipt decoded with the canonical
  agent-kernel/v1 strict decoder. Pure `/v1/responses` clients keep the
  official `mcp_approval_response` path.
- Refresh/replay: session load replays recent durable SessionEvents into
  the store so a pending Interaction is restored without creating a second
  request; a double click, a stale tab, or a replayed history can never
  duplicate a decision.

### UI

- `InteractionTray` renders above the composer with the current pending
  item, pending count, and queue navigation; the composer input is
  visually subordinated while a decision is pending.
- `InteractionHistoryAnchor` replaces interactive historical approval
  buttons with a read-only status retaining actor, decision time,
  outcome, and a redacted response summary.
- A2UI production wire locked to `0.9.1` with catalog digest validation
  (`validateA2uiPresentation`). Unknown wire versions or catalog
  mismatches fall back to the canonical JSON schema form, then to plain
  approve/reject controls. A validation failure is never mapped to an
  approval.
- Expiry: interactions with a past `expires_at` disable submission
  client-side and surface an expired notice.

### Compatibility

- Old servers without the `interaction_v1` capability keep the 0.3.1
  Responses (`mcp_approval_response`) and AG-UI (`resumeAguiInterrupt`)
  callbacks; the fallback is isolated in the adapters and the shared UI is
  unchanged.
- Public runtime bundle exports `InteractionClientImpl`, `Interaction`,
  adapters, and `interactionIdempotencyKey`.

### Supply chain

- Refresh the lockfile's production transitive dependencies for the `0.3.2`
  candidate: Mermaid/DOMPurify and PostCSS/nanoid now resolve to the patched
  releases verified by `npm audit --omit=dev`.

## 0.3.1 - 2026-08-12

> Identity-aware runtime item reducer. Counterpart of the KsADK `0.8.1`
> canonical RuntimeEvent(schema_version=2) release. Hosted UI and Studio must
> ship this version (or later) to keep stream/replay output consistent with the
> Python canonical pipeline.

### Stream / session reducer

- Introduce `RuntimeItemReducer` (`src/core/stream/runtime-items.ts`) as the
  single canonical store for streaming output. It reduces identity-addressed
  item operations into a per-run projection keyed by
  `runId / scopeId / itemId / partId`, replacing the legacy v1 heuristic dedup
  (`lastText` / per-agent accumulator / `startswith` / suffix overlap /
  text hash).
- Ingress adapters normalize three sources into the same item operations:
  Responses SSE output item ids, session events `Metadata.RuntimeItem`, and
  legacy server events (no identity) via synthesized
  `${invocationId}:legacy-assistant`. `assistant_stream_snapshot` maps to
  replace, `assistant_message` maps to complete. Nothing inspects body text
  to decide identity.

### Compatibility

- Consumers tracking the KsADK `0.8.1` canonical RuntimeEvent must use this
  identity-aware version. `0.3.0` used the v1 heuristic reducer and will
  duplicate or drop output when paired with canonical v2 producers.

## 0.3.0 - 2026-07-29

> Published baseline for Hosted runtime transport and the KsADK `0.8.0`
> web integration.

### Hosted runtime transport

- Add the official `@ag-ui/client` transport and capability-driven runtime
  dispatcher for Hosted Chat. The existing OpenAI Responses stream remains the
  default compatibility path whenever AG-UI is unavailable or not negotiated.
- Make the transport choice a run concern instead of a second page or client:
  session restoration, composer state, streaming state, and the API facade
  stay shared across Responses and AG-UI.

### A2UI and approvals

- Render RuntimeEvent-projected A2UI activities through
  `@copilotkit/a2ui-renderer`, with a bounded activity surface that works in
  the message timeline and on compact viewports.
- Persist and replay activity/approval state with session history. A pending
  card can appear after a reload without a manual refresh; an answered card is
  terminal and does not submit the same approval again.
- Route approval answers through the existing resume contract and expose
  explicit pending, responding, resolved, and error UI states. UI actions do
  not replace backend approval or tool policy enforcement.

### Session and UI fixes

- Repair restored-session history projection, event cursor merging, and active
  approval hydration so a switch/reload does not erase messages or leave a
  stale interactive card above the current run.
- Refine expandable activity layout and mobile spacing so A2UI content remains
  within the chat flow instead of overlaying neighboring messages.

### Tooling and compatibility

- Migrate the app styling pipeline to Tailwind CSS v4.
- Update the locked DOMPurify transitive dependency security patch.
- This candidate requires the corresponding Hosted runtime capability. It does
  not make a new npm package available to `ksadk-python`; Python remains pinned
  to the currently published web package until a reviewed npm publication
  occurs.

## 0.2.18 - 2026-07-08

- Load restored sessions through the server-projected `ListSessionMessages`
  response so long conversations open on the latest message window instead of
  rebuilding history from raw events on the client.
- Restore active run reconnects by unwrapping `GetSession.Session` before
  reading `ActiveRunStatus` and `ActiveInvocationId`.
- Keep older-history pagination working by preserving the latest event cache
  offset after the projected message load.
- Preserve response feedback metadata (`responseId`, `eventId`, trace ids) when
  mapping projected backend messages into the chat transcript.
- Keep session token usage out of the sidebar while showing low-noise estimated
  context tokens inside the active run capsule.

## 0.2.17 - 2026-07-06

- Treat `interrupted` and `resume_failed` as terminal run states when restoring
  or streaming sessions, so background resume failures do not leave the UI in a
  permanently running state.
- Show explicit stopped/failed text for interrupted and resume-failed restore
  paths instead of falling through to generic running state handling.

## 0.2.16 - 2026-07-03

- Keep the conversation transcript scrolled to the latest message after a page
  refresh or session switch instead of jumping to the top, by resetting the
  stickiness state on session change and pinning to the bottom past the
  virtualization measurement window.
- Send a runtime cancel request when stopping a run that has an active
  invocation id, so cooperative cancellation reaches the backend instead of
  only aborting the local stream.
- Treat `running`, `resuming`, `starting`, `queued`, and `pending` run statuses
  as active subscriptions so resumed or just-started runs stay connected.
- Normalize numeric session timestamps that arrive in seconds into
  milliseconds, and fall back to `LastPrompt`/`Summary` for session titles when
  the first prompt is unavailable.
- Tighten TypeScript declarations across the run dispatcher, session event
  record, and message virtualization helper so the package type-checks cleanly
  for consumers.
- Add regression coverage for initial scroll pinning, active run status
  detection, and session state helpers.

## 0.2.15 - 2026-06-29

- Restore complete session event history when switching sessions instead of
  rebuilding the transcript from only the newest event page, preventing older
  turns and tool calls from disappearing until a manual refresh or top-scroll.
- Add guarded paginated event-history loading so stale session switches cannot
  apply partial history to the active transcript.
- Add regression coverage for long sessions whose newest event page starts in
  the middle of a later turn.

## 0.2.14 - 2026-06-29

- Restore persisted `stage_tool_call` and `stage_tool_result` events as visible
  tool calls/results when rebuilding session history, matching KSADK runtime
  background stage activity events.
- Add regression coverage for DeepResearch-style persisted stage tool activity
  so tool progress remains visible after refresh or session switching.

## 0.2.13 - 2026-06-24

- Prevent just-finished streamed messages from disappearing after a follow-up
  turn by avoiding stale session-event replay on run settlement and clearing
  the affected session event cache before sidebar refresh.
- Guard restored run subscriptions and asynchronous session loads so delayed
  events from a previous session cannot overwrite the currently visible
  transcript after switching or creating sessions.
- Repair GFM table rendering when streamed Markdown inserts a blank line between
  a table header and its alignment separator.
- Add regression coverage for stale transcript overwrite prevention and delayed
  Markdown table separators.

## 0.2.12 - 2026-06-24

- Forward the selected model metadata in hosted `RunAgent` requests so the
  runtime can preserve per-model capabilities such as image input and reasoning
  support after model hot switching.
- Keep the selected model lookup stable before run engine creation, avoiding a
  stale metadata payload when the user changes models and immediately submits a
  new message.
- Add regression coverage for `Model` and `ModelMetadata` propagation through
  the Responses-format run request path.

## 0.2.11 - 2026-06-22

- Reuse native terminal sessions by conversation/session id so reopening the
  hosted TUI reconnects to the existing session instead of silently creating a
  duplicate terminal.
- Add explicit `force_new` support for manual terminal creation while preserving
  automatic reuse for existing TUI sessions.
- Exclude generated distribution directories from lint so release checks remain
  stable after `build:all` regenerates `dist-ksadk`, `dist-hosted`, and
  `dist-lib`.

## 0.2.10 - 2026-06-18

- Add session list pagination support for `ListSessions`, including `Total`,
  `Page`, and `PageSize` metadata passthrough in the shared API facade.
- Add session event windowing support for `ListSessionEvents`, including
  `Offset`, `Limit`, and `Total`, then load older events on demand when the
  message view scrolls near the top.
- Cache restored session events in the shared session store so resumed sessions
  can prepend older history without losing checkpoint or feedback state.
- Add incremental sidebar loading for long session lists and allow manual pinning
  of important sessions so pinned items stay above recency sorting.
- Virtualize long message transcripts in `ChatMessageList` to avoid rendering
  the full message array at once during long-running or attachment-heavy chats.
- Add regression coverage for facade pagination payloads, sidebar prefetch,
  pinned sessions, top-of-history loading, and message virtualization contracts.

## 0.2.9 - 2026-06-16

- Treat `save_memory` results with `status: accepted_not_extracted` as an
  accepted intermediate state instead of rendering them as failed tool calls.
- Preserve the same non-failed rendering when restoring tool results from
  persisted session history.

## 0.2.8 - 2026-06-15

- Stop the active session activity banner when the user stops generation, so
  completed foreground UI no longer leaves a session marked as still running.
- Use the session-scoped run id when cancelling a background long task, then
  settle that session activity instead of leaving it in a waiting state.
- Add regression coverage for session-scoped streaming activity cleanup.

## 0.2.7 - 2026-06-15

- Prepare the public `@kingsoftcloud/ksadk-web` package for shared consumption
  by KSADK embedded UI and AgentEngine hosted UI.
- Add checkpoint resume UI support for long-running AgentEngine sessions.
- Preserve active run subscriptions across session restore and session switch
  flows.
- Render explicit failed tool payloads such as `ok: false` as tool errors in
  live streams and restored session history.
- Improve Markdown preprocessing for malformed model-generated GFM tables,
  including isolated pipe noise before table headers.
- Build release artifacts for `dist-ksadk`, `dist-hosted`, and `dist-lib`.
- Add GitHub Actions npm publishing through Trusted Publishing so releases can
  be pushed without long-lived npm tokens.
- Make the npm publish workflow idempotent when the exact version already
  exists on npm.
