# @afield/aap-adapter-claude

First-party native AAP adapter for Claude Code, driven through the Claude Agent SDK (not ACP).

- Sessions, timeline, tool calls, permission and question interactions, plan approval
- Send / queue / steer / interrupt, fork, rewind (conversation and files), rename, delete
- Model, effort and permission-mode selections
- Optional model-driven session titles (`shouldAutoTitle`): an in-process `change_title` tool (empty / duplicate /
  8s-throttle guards) whose accepted title is written through `renameSession` into Claude Code's transcript; the
  call is auto-allowed and never appears on the timeline

```ts
import { ClaudeAgentAdapter } from "@afield/aap-adapter-claude";
```

## Adapter-owned extension keys

The adapter writes a few namespaced `ext` keys and one structured tool output. A client that does not know them
can ignore them.

| Where | Key | Meaning |
| --- | --- | --- |
| message / thinking / tool item | `afield/native_message_id` | the API message the block belongs to |
| message / thinking / tool item | `afield/content_block_index` with `afield/content_block_index_source: "message"` | the block's absolute index in that message; only declared when it is known |
| tool item | `afield/line_stat` | `{kind:"counted",added,removed}`, `{kind:"skipped",reason}` or `{kind:"uncounted",reason}` |
| tool item | `claude/structured_patch`, `claude/file_write_kind` | the runtime's patch, and whether a Write created or updated the file |
| tool item (AskUserQuestion) | `output` | `{questions, answers}` or `{questions, declined}`, plus the runtime's `text` |
| subagent slot | `claude/dispatch_item_id`, `claude/parent_slot_id` | the tool call that started it, and the slot it runs inside (a top-level subagent has no `parent_item_id`) |
| turn | `claude/interrupted` | the turn was stopped by the user |
| session | `afield/per_task_stop_affordance` | a running task can be stopped on its own with `sessions.interrupt({slot_id})` |


The `aap-adapter-claude` binary serves the adapter over MeshCall.

Source and tests: <https://github.com/chenyynx/afield-agent-protocol> (`adapters/claude`).
