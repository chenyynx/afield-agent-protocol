# @anywhere-labs/aap-adapter-codex

First-party native AAP adapter for Codex, driven through the `codex app-server` JSON-RPC protocol (not ACP).

- Threads are sessions: the session id is the Codex thread id, so sessions started by the Codex CLI or app show up and their history replays
- Send / queue / steer / interrupt, fork, rename, delete
- Hosts can opt in with `shouldAutoTitle(sessionId)`. After a new unnamed session's first successful turn, `thread/sample` makes one extra request with the current model and context, without adding a turn. The adapter checks the host preference and existing name before saving with `thread/name/set`. Manual names take precedence. If sampling is unavailable or fails, the preview stays in place.
- Command and file-change approvals become AAP interactions
- Input requests respect Codex's `isBlocking` flag. Non-blocking RPCs remain answerable after the turn ends until Codex resolves the request or closes the thread.
- Async messages with questions appear as non-blocking forms. A reply steers a running turn or starts a new one. History restores unanswered questions and shows readable answers.
- Skipping an async question closes the form locally. Hosts can supply `hasInteractionReceipt(sessionId, interactionId)` to remember handled questions across restarts without storing answers.
- A context compaction notice reports its own progress in `ext["aap/status"]`. It switches to `completed` as soon as Codex finishes compacting, even if the turn continues.
- Model, effort and permission-mode selections, applied per turn
- `sessions.create` retries with the same `client_request_id` reuse the original thread. The adapter retains up to 128 recent request records in memory, plus any requests still in progress.

```ts
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";

const adapter = await CodexAdapter.connect({ defaultCwd: process.cwd() });
```

The `aap-adapter-codex` binary serves the adapter over MeshCall. Requires the `codex` CLI on `PATH`.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/codex`).
