# KSADK Web

KSADK Web is the shared Web UI source for AgentEngine hosted UI and
the KSADK embedded static UI.

## Consumers

- `kingsoftcloud/ksadk-python` consumes a reviewed, pinned `@kingsoftcloud/ksadk-web` version and copies `dist-ksadk` into `ksadk/server/static`.
- `agentengine-hosted-ui` should pin a reviewed `@kingsoftcloud/ksadk-web` version
  and keeps private deployment shell files such as Docker, nginx, Helm, image
  tags, and runtime environment injection outside this repository.

## AG-UI attachments

A LangGraph chat uses the selected AG-UI transport when every new attachment has the matching boolean capability, `InputImage` or `InputDocument`. Hosted deployments can also advertise `InputFileReference` to receive scoped handles from UploadFile. Local deployments receive ordered, inline image and document parts. Each AG-UI turn allows up to 16 files and 20,000,000 decoded bytes in total.

An older transport keeps the visible RunAgent compatibility notice. Plan and goal modes retain their existing route. A failed upload stops the turn and keeps the draft editable. Approval and form submissions resume the original wait without re-uploading files. Never retry an accepted request through another protocol.

Run `npm run test:e2e:agui` for the browser contract. Set `KSADK_TEST_SDK_DIR` to a local Python checkout with the AG-UI extra and run `npm run build:ksadk` followed by `npm run test:e2e:a2ui-runtime` to exercise the real local runtime.

## Upgrade to 0.3.28

Install with `npm install --save-exact @kingsoftcloud/ksadk-web@0.3.28`.

While a reply is streaming, Enter keeps your text and attachments in the composer. Send the draft manually after the reply ends. If the session list fails to load, use Retry to keep your current conversation and draft. A rejected form or card submission keeps your changes for a manual retry.

Rebuild the hosted app and refresh the embedded static bundle from the same reviewed package. Existing runtimes can keep using RunAgent for attachments. Enable native AG-UI uploads only when the runtime and the server both support the advertised file types. A transport change applies to new turns only. Finish pending approvals and forms on their original runtime before rolling it back.

Verify a mixed text and image turn, a failed upload followed by a retry, and an approval across a refresh. When opening older history, check that streamed text, tools and cards appear once in the original order. Markdown emphasis next to Chinese, Japanese and Korean punctuation also works in messages containing math.

Submitted approvals stay read-only when the next decision arrives. Streamed replies, tool results and plans keep their order across reconnects and paged history. Hosts that include the submission target in the accepted command event can restore a pending decision even without tab storage.

See the [recovery checks](docs/长会话兼容验收.md) and [changelog](CHANGELOG.md) for details.

## Hosted AG-UI feedback and history

When history confirms that an approval was cancelled, the chat shows its status
on the matching tool row. If a native approval has no matching row, the same
turn shows one read-only cancellation label. Reloading the conversation does
not reopen the decision. Both Hosted UI and the embedded UI need a rebuild
with this change to display the label.

For a successful text reply, the workbench reads `metadata.response_id` from
the matching `RUN_FINISHED` and submits it as `ResponseId`. The hosted service
and SDK must support this binding. Older replies without an ID stay readable
without rating controls. If the service returns `409` with
`FEEDBACK_TARGET_PENDING`, retry the feedback on the original message once
history has caught up. A `400` marks feedback as rejected. In both cases the
previous rating is restored and the client does not resubmit automatically.

The default renderer groups reasoning from a known run under one disclosure.
History bodies load on expansion and stay open as earlier pages arrive.
Custom block renderers still receive the original ordered blocks, including tools and interaction cards.

## MCP tool outcomes

When AG-UI or RunAgent reports `MCP_TOOL_OUTCOME_UNKNOWN`, check the
execution record before trying the operation again. The tool may already
have run. The chat shows the unconfirmed outcome and, when available, a
request ID for support. Application-defined IDs are matched within the run
without displaying them. For MCP tool results, an explicit boolean
`isError` on the receipt determines the tool state. Nested business fields
such as `ok` stay available to the application. Starting a new turn keeps the earlier outcome
visible. Confirmed successes, explicit failures and pending approvals keep
their own states. Hosted UI and the embedded static UI pick up this behavior
when rebuilt with the updated Web package.

## Public Demo

The GitHub Pages demo is published from the reviewed `build:demo` output and uses local sample data:

https://kingsoftcloud.github.io/ksadk-web/

## Development

The npm library compiles A2UI and the math plugins using the same dependency
constraints as the hosted app. A2UI 0.13 uses the Zod 4 package's `zod/v3`
entry for child links, field bindings and approvals. Other code uses Zod 4.
Consumers do not need a global Zod override or the repository's Vite plugin.
Keep React shared with the host and retain the input limits before validation.
After building the library, run `node scripts/verify-packed-a2ui.mjs` to
exercise a clean npm install, audit, form bindings and both decision events.

```bash
npm ci
npm run dev
npm test
```

## Builds

```bash
npm run build:ksadk
npm run build:hosted
npm run build:lib
npm run build:all
```

`build:ksadk` uses relative assets for the SDK embedded UI. `build:hosted`
uses the `/chat/` base path for the hosted UI bundle. `build:lib` emits the
package entrypoints under `dist-lib`.

## Package Exports

The npm package exposes these stable entrypoints:

- `@kingsoftcloud/ksadk-web/components`
- `@kingsoftcloud/ksadk-web/chat/timeline`
- `@kingsoftcloud/ksadk-web/chat/composer`
- `@kingsoftcloud/ksadk-web/conversation` (headless, Node/SSR-safe)
- `@kingsoftcloud/ksadk-web/runtime`
- `@kingsoftcloud/ksadk-web/capabilities`
- `@kingsoftcloud/ksadk-web/hooks`
- `@kingsoftcloud/ksadk-web/styles`
- `@kingsoftcloud/ksadk-web/types`

Hosted UI should import the shared shell from the package and keep private
auth, routing, feature flags, Docker, nginx, and Helm logic in its own repo.

### Embedded conversation composition

Studio and custom hosts can keep their own navigation and layout while using
the same conversation behavior and components as Hosted UI:

```tsx
import {
  AgentConversationTimeline,
} from '@kingsoftcloud/ksadk-web/chat/timeline'
import {
  AgentConversationComposer,
} from '@kingsoftcloud/ksadk-web/chat/composer'
import { useAgentChat } from '@kingsoftcloud/ksadk-web/hooks'
import { ApiFacadeImpl } from '@kingsoftcloud/ksadk-web/runtime'
import '@kingsoftcloud/ksadk-web/styles'

const api = new ApiFacadeImpl({ fetch: authenticatedFetch, agentId })
const chat = useAgentChat({ api, agentId, conversationClient: null })
```

Use `conversationClient: null` when the host intentionally exposes only the
AgentEngine action API. Omit it for capability-driven Conversation v1 with the
historical Responses / AG-UI fallback. Wrap the surface in `.ksadk-web`; set
the documented CSS variables on that wrapper, pass `className` to the main
components, or target their `data-slot` attributes from CSS loaded after the
package stylesheet. The embeddable stylesheet scopes its utility selectors to
that wrapper and does not reset `html`, `body`, or the host application's root.

### Headless conversation client

`@kingsoftcloud/ksadk-web/conversation` provides strict
`ConversationSurface/Input/Item` decoders, the identity reducer, passive
renderer data, and a small HTTP/SSE reference client. It has no React or DOM
runtime dependency and can be imported by Node/SSR applications.

```ts
import {
  HttpConversationClient,
  buildConversationInput,
} from '@kingsoftcloud/ksadk-web/conversation'

const client = new HttpConversationClient()
const bootstrap = await client.getSurface('agent-id', 'session-id')
const result = await client.streamTurn({
  bootstrap,
  input: buildConversationInput({
    inputId: 'input-id',
    sessionId: 'session-id',
    idempotencyKey: 'turn-id',
    parts: [{ kind: 'text', text: 'Hello' }],
  }),
  onUpdate(snapshot) {
    // Render snapshot.presentation. It is already reduced by canonical item
    // identity and is safe to replace after a reconnect or replay.
    renderConversation(snapshot.presentation)
  },
})
```

The client submits a turn once and only reconnects through the canonical Run
event endpoint. `onUpdate` and the final result use the same reducer: equal text
from different item identities is retained, replayed `(itemId, sourceEventId)`
pairs are idempotent, and a terminal item never regresses. It does not accept
tokens, cookies, credential modes, or provider-specific request fields;
applications keep authentication at their same-origin server boundary or in
an injected transport.

The bundled Hosted UI uses this same client and reducer when the server returns
a valid `ConversationSurface`. HTTP 404 is the compatibility signal for the
existing Responses / AG-UI / legacy path. A declared but invalid or unavailable
surface fails closed, and unknown item kinds or schema versions render as
passive fallback cards rather than provider-specific UI.

Approval and structured-input items are actionable only when their canonical
payload carries the server's durable, non-negative `revision`. Without that
value the shared Hosted UI intentionally renders the item read-only: it never
guesses revision `0` or bypasses the Interaction API's revision-CAS contract.
Likewise, unknown payloads and unsafe artifact URIs remain passive content.

## Release Contract

Consumers should record the resolved KSADK Web package version and lockfile
integrity they build from. KSADK release notes must mention the KSADK Web
release used to generate
`ksadk/server/static`.

Npm releases are published by GitHub Actions using npm Trusted Publishing.
The workflow is `.github/workflows/publish-npm.yml` and is triggered by a
published GitHub Release or manual `workflow_dispatch`. Do not store npm tokens
in repository secrets for the normal release path.

GitHub Release notes are entered manually and must use normal Markdown, not a
JSON-style escaped string. Do not paste text containing literal `\n` sequences
into the release body. Follow the existing `v0.2.10` / `v0.2.11` structure:

```md
## What's New

- **Area name**: User-facing behavior change.
- **Area name**: User-facing behavior change.

## Full Changelog
https://github.com/kingsoftcloud/ksadk-web/compare/<previous-tag>...<new-tag>
```

Release notes should stay concise and product-facing:

- Use `## What's New` and `## Full Changelog`.
- Prefer short bullets that describe shipped behavior, not CI narration.
- Put verification details in the PR, workflow run, or changelog review notes,
  not in the GitHub Release body.
- Keep the release title in the form `ksadk-web vX.Y.Z`.

Before creating a release or dispatching the workflow, verify the payload:

```bash
npm ci
npx playwright install chromium
npm run release:preflight
```

The preflight is intentionally stricter than a development build: it requires
a clean worktree, checks the frozen Git source recorded in
`RELEASE_PROVENANCE.json`, rejects content changes under an already tagged
version, runs the canonical Conversation browser flow, creates the real npm
tarball, installs it into a disposable consumer, and imports the public
`@kingsoftcloud/ksadk-web/conversation` API. During development only, use
`npm run release:preflight -- --allow-unreleased --allow-dirty` to rehearse the
same tests without claiming the current commit is a releasable source.

After the next version is set and all code is committed, freeze its provenance
from that clean commit before the final attestation commit:

```bash
npm run release:provenance -- generate
git add RELEASE_PROVENANCE.json
git commit -m "chore(release): attest ksadk-web source"
npm run release:preflight
```

The generator refuses dirty worktrees and versions whose `vX.Y.Z` tag already
exists. Never edit `source_commit` by hand or regenerate provenance for an
already published version.

The publish workflow checks whether `package.json`'s exact version is already
present on npm. Existing versions are skipped because npm packages are
immutable; publish a new patch version for any package-content change.

Hosted UI and KSADK static sync consume the latest released
`@kingsoftcloud/ksadk-web` package by default. Release builds should record the
resolved package version and lockfile integrity; set an explicit version only
when rollback or release-freeze requires it.
