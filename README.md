# Mind

Mind observes how you use Chrona, advances explicit goals, and checks results against evidence. See `plans/029-mind-redesign/design.md` and `contracts.md` for the product and interface design. Mind runs as a regular app. Authority comes from the host, independently of installed pages, source text, and model output.

## Workbench

`browser-entry.tsx` exports a `defineChronaPage` page that Web mounts in its React tree. `ui-views/` uses `@chrona/web-ui`, and Web scopes `mind.css` by app and revision. The entry point registers the workbench and embedded settings through `page-set`. Components call Mind tools through the host. `mind.updated` refreshes queries, and changes to tasks, approvals, or results also refresh Today.

`bun run build` uses `@chrona/web-ui/build-page` to write `dist/workspace.js` and `dist/workspace.css`. Browser dependencies come from Web's import map. `bunx tsc --noEmit` reads shared SDK types from the parent `node_modules` in development and `.chrona/web-ui` in Author exports.

- **Workbench** shows up to three items each for decisions, improvements in progress, and recent results. Open Improvements for the full list.
- **Improvements** manages changes to existing apps and the creation of new apps. Filter by state, pause, add context, end an item, or inspect candidate material and the original receipt.
- **Memory** lets you search sourced preferences and inferences, correct them, or forget them. App feedback can identify the app and affected page.
- **Settings** covers learning and background scope, triage and main models, budgets, and notifications. Source and technical authorization details are fetched when expanded.

Web's page feedback sends the app, revision, and path to Mind so the user can write and confirm feedback. Page content, query parameters, and unsent drafts stay local. Feedback tracks an ongoing improvement. Choosing Still Unresolved after completion reopens the original item with the new evidence.

### Prompts and observation gaps

Runtime prompts in `prompts/` cover shared guidance, understanding, triage, continuation, verification, and semantic admission. Prompts ship with Mind. `bun run debug-prompt list` shows replay scenarios. Run a scenario to print its final prompt, or add `--model provider/model` to run an isolated replay through a configured Provider. Replay uses local fixtures and leaves Mind and other apps untouched.

Mind classifies foreground Chat runs as active, ended, or unknown. Unknown or persistently missing end signals appear in `health.observationGaps`. Other apps can report successful, failed, or unknown operations through `mind.observe`. Mind uses those reports alongside user feedback and runtime state to decide whether to advance an improvement.

### Triage and app observations

`mainModel` and `mainProviderId` select the main model for work and independent semantic verification. Empty values inherit the defaults.

Mind deduplicates events by source ID and batches them. User messages and corrections go directly to the main model. The triage model reviews app operation records and returns summaries, source evidence references, and `investigate/defer/uncertain`. A valid result must come from a successful tool receipt from the current run. If it is unavailable, Mind uses the main model. Deferred batches are reviewed daily and can be reviewed manually. Turning off triage stops filtering. Triage runs for up to three minutes. An unknown stop retains the execution slot. Both models share the background execution budget and queue. Run counts are visible and cost stays unknown without reliable metering. Native Provider permissions remain in effect regardless of tool selection.

An app with `mind.observe` declared in its approved revision can report its own bounded operation as `{input: JSON.stringify({eventId,operation,outcome:'succeeded'|'failed'|'unknown',detail?,page?})}`. Identity and revision come from the actual caller. Apps report only their own activity and cannot assert user authorization. A stable `eventId` deduplicates reports. Pausing learning rejects new reports. Source events follow the standard retention and forgetting rules. Triage summaries are used for later routing and removed after 30 days or when their source is withdrawn. Apps must integrate explicitly to have their activity observed.

### Updating existing apps

For an update, `delivery.prepare.items[]` includes `baseline:{moduleId,expectedActiveHash}`. Omit the baseline for a new app. Admission evidence, the pre-submit directory, and the original receipt must identify the same target and revision. This prevents a stale candidate from overwriting a later revision. Mind, Chat, Web, Author, and other regular apps are eligible update targets. The kernel is outside this scope.

The current Agent exports the source, edits it, and runs checks. Author transports the exact material, and the existing lifecycle coordinator handles approval, draining, and activation. Before updating itself, Mind must finish its current execution and hand off to the external lifecycle. Self-update acceptance requires test evidence. `autoSubmit` submits candidates automatically. Approval and installation still follow the normal lifecycle, and Mind continues to reconcile the original target.

### Continuing work and verifying results

Background development has a ten-minute active window. Triage stays at three minutes. Before a Run ends, it can use `mind.action` to save the actual working directory, modified material, checks, and next step, then publish progress with result references and `nextStep`. The runtime restores context from earlier results and candidates, including the last failure reason and original effect identity. New progress that still needs work or a failed independent check can trigger another attempt on the same goal. Identical inputs get at most three attempts, with one- and five-minute waits. A different result ID with identical content counts as the same progress. User decisions, permissions, and external waits still require resolution. Unknown effects are reconciled using the original receipt.

The eight-per-day automatic improvement limit applies only to automatic improvements. All background work shares the 24-start daily budget. Turning off `autoSubmit` stops new automatic submissions and keeps tracking ones already sent with their original receipts. A confirmed pre-send failure or explicit candidate rejection unblocks the item and preserves the reason. A lost response or unproven submission stays unknown.

The Agent's `detail` tool returns a result index. Small documents have an `artifact` response with the full body. Large ones return `artifact-manifest`. Read from `{ref,offset:0}` and follow `nextOffset` until it is `null`. Offsets use UTF-16 code units and chunk boundaries preserve surrogate pairs. Independent verification checks each actual tool response against the durable body. Verification requires the full content, including when a digest is available. Reads and verdicts share the verification's tool-call budget. If it is exceeded, the reason explains why the candidate's scope needs to shrink.

Results render a Markdown subset as escaped React text, including headings, lists, code blocks, emphasis, and safe links. Raw HTML stays inert and a plain-text view is available. The page and owner can still read the full `body` and `format`.

## Host tool contract

Successful responses use `{ json: string }`, which decodes to an object. Errors can return `{error:{code,message}}`, and transport failures can throw. Tool names are relative to the current Mind app.

| Tool | UI parameters |
| --- | --- |
| `overview` | `{}` on the first request, `{after}` for another page |
| `detail` | `{id}`. The coordinator resolves the kind and adds evidence and documents. |
| `settings` | `{}` to read, `{patch: JSON.stringify(changes), revision}` to save |
| `context` | `{query, scope:{projectId?,sessionId?}, limit:50, maxBytes:32768}` |
| `control` | `{input: JSON.stringify({kind,id,expectedRevision,operation,value?,completionCriteria?,...mutation})}` |
| `feedback` | `{input: JSON.stringify({targetKind,targetId,expectedRevision,value,scope,...mutation})}` |
| `forget` | `{input: JSON.stringify({target:{kind:'understanding'|'evidence',id},...mutation})}` |
| `remember` | `{input: JSON.stringify({expectedRevision:0,kind:'preference',value,scope:{},explicitness:'explicit',supportingRefs:[],opposingRefs:[],...mutation})}` |
| `pursue` | `{input: JSON.stringify({semanticKey,expectedRevision:0,goal,completionCriteria,scope:{},reason:'explicit-goal',evidenceRefs:[],understandingRefs:[],...mutation})}` |
| `check` | `{}` |

`mutation` is `{actionKey, expectedVisibilityRevision}`. The UI takes the revocation revision from the overview and the object revision from its details. User identity and authority come from the host. The control operations are `pause/resume/end/correct`, with pause represented by its own `paused` field.

## Coordinator integration

- The public `settings` input contains only `patch/revision`. The coordinator supplies a stable idempotency identity and the current revocation revision before calling Core. A retry of the same patch and revision after an unknown outcome must keep its identity.
- `CoreSettings` has no `dailyRunLimit/dailyOpportunityLimit/dailyNotificationLimit`. If budget editing is exposed, the coordinator projects the actual settings and routes changes to the executor configuration. The UI indicates when editable budgets are unavailable.
- Preserve known error codes such as `CONFLICT/FORBIDDEN/INVALID_INPUT`. If the host converts an error to a generic `Error` without a code, the UI treats the result as unknown.
- The overview can return Core's `items/next/settings/visibilityRevision` directly and add `health/budget/sources/capabilities`. Details accept the original object or `{item|pursuit|understanding,evidence,artifacts,unknowns}`. Missing evidence bodies are fetched by reference. Partial failures appear in the UI.

## Local verification

```sh
bun run packages/engine/src/modules/steward/applications/mind/build.ts
bun test packages/engine/src/modules/steward/applications/mind/workspace-ui.bun.test.ts
```

The tests use Chat's Happy DOM dependency. The build uses the workspace's React and ReactDOM. DOM tests cover loading, empty states, recovery from read failures, Markdown and plain text, document fields, controls and feedback, forget confirmation and focus, stale responses, same-key retry after an unknown outcome, conflicts, settings revisions, project and conversation search, adding goal context, and cleanup on unmount. One case uses the real Core service with temporary SQLite to submit a goal, pause it, save an understanding, and forget it. The suite uses no live models, external services, accounts, or notifications.

The page coordinator verifies the actual browser experience. Suggested viewports are 1440×900, 1024×768, and 390×844. Check horizontal overflow, readable results, settings, and mobile confirmation dialogs. Browser visuals, live models, and deployment are outside the DOM and build checks.
