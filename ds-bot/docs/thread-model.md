# Thread model and approval isolation

The Anchors table points to the current implementation. Limits are labelled **DOCUMENTED** when stated
in a comment or **IMPLEMENTED** when enforced by code.

## 1. Ownership by class

### 1.1 Per Bot / per Session

- Thread rows and the Main thread id: the Main id is derived from the Bot id (`src/host/constants.js:13-18`,
  `MAIN_THREAD_ID`); `src/host/bot-store.js:155` documents the Main row field set.
- The Session-to-Thread index is `bySessionIdFullMap`, filled at `src/host/store.js:1203` and `:1235`.
- Session owners are indexed by `chatOwners` and `groupOwners`.
- Pending approval entries, each keyed by id and carrying the `sessionId` that owns it
  (`src/host/approvals.js:100`, stored at `:356`). The owner is resolved by `ownerOf` (`:189`).
- Inflight notes `turns` and `queued` are keyed by Session id (`src/host/resume.js:292`, `:295`).
- The per-Bot gate slot and its FIFO queue are owned by `slots` and `slotOf(botId)` in `src/host/thread-queue.js`.

### 1.2 Thread-scoped

- The sidebar opens a local Bot's Main or a node Bot's mirrored Main directly from its row.
  Use the row's actions menu to open available legacy threads and work history.
- At most `MAX_THREADS_PER_BOT = 10` Threads per Bot, Main included (`src/host/constants.js:22-23`). **IMPLEMENTED**:
  `createThread` refuses the eleventh Thread with `bot/refused` (`src/host/roster.js:828-830`), reached by the
  `thread-create` route (`src/host/channel.js:1663-1668`) and tested by `test/thread-t2-api.test.js:55-65`.
- One turn per Bot runs at a time across its Threads (section 4.5).

### 1.3 Process / profile-wide

- Each approval installation owns its pending Map and listener set (`src/host/approvals.js:100-103`).
- `inflight.json` uses one write chain and skips writes in read-only mode (`src/host/resume.js:280`, `:298`, `:306`).
- `state.json` and `state.lock`: the first host to load takes the lock, a second only reads
  (`src/host/home-lock.js:3`).
- The read-only channel checks `rt.readOnly()` and its `READS` allow-set
  (`src/host/channel.js:955`, `:1213-1218`). Approval answers also check Session ownership.

## 4. Concurrency

### 4.5 One turn per Bot

- **DOCUMENTED**: the header comment of `src/host/thread-queue.js:1-11` says at most one running turn per Bot
  (`maxParallelThreads = 1`, a comment at `:5`, not a variable) and that the rest wait FIFO in memory.
- **IMPLEMENTED**: the per-Bot slot. A turn starts only when `slot.running === null`; otherwise it is pushed on
  `slot.queue` (`src/host/thread-queue.js:339-366`). The gate keys on `owner.botId`, so two Threads of one
  Bot share a slot.
- The send endpoint reaches the gate through `rt.sendThreadTurn` (`src/host/channel.js:2265-2279`).
- A turn accepted but never started is let go after `ACCEPT_WAIT_MS = 60_000` (`src/host/thread-queue.js:17`).

### Approval answers

- `answerApproval` checks that the decision is still open, validates any supplied binding, and requires
  the owning Session (`src/host/approvals.js:455-464`). A decision being saved is marked as settling
  (`:477`). Settlement removes the pending entry (`:279-281`).
- The desktop channel passes the Session and optional binding (`src/host/channel.js:1835`).
  An IM approval card requires a stored Session and fingerprint and waits for the decision to settle
  (`src/host/im/index.js:1403-1421`).
- `cancelApprovals(sessionId)` cancels pending approvals whose Session lineage includes that Session
  (`src/host/approvals.js:540-544`).

## 5. Limits

| Limit | Class | Source |
|---|---|---|
| one running turn per Bot | IMPLEMENTED (slot) / DOCUMENTED (`maxParallelThreads = 1`) | `src/host/thread-queue.js:5`, `:339` |
| Threads per Bot = 10 | IMPLEMENTED | `src/host/constants.js:22-23`, `src/host/roster.js:828` |
| accept wait 60 s | IMPLEMENTED | `src/host/thread-queue.js:17` |
| one active answer per approval | IMPLEMENTED | `src/host/approvals.js:455-477` |

Not verified in DS-3 (plan section 10 items 7-8): `taken` dedup, codex/acp resume classes, tasks and
remote-tasks isolation. `src/host/joined-prompt.js:32` cites section 10 A2 of this document; no such section
exists here and none is invented.

## Restart

- Pending approval requests live in memory. Waiting local user text can survive a restart in
  `thread-queue.json` (`src/host/thread-queue.js:9`, `:354-364`).
- The recovery note in `inflight.json` describes the approval without restoring an open approval ID
  (`src/host/approvals.js:351`, `src/host/resume.js:636`).

## Owners

Approvals own `pending` and the answer; resume owns `inflight.json`; the thread queue owns slots. DS-3 adds no
owner, no ledger and no new endpoint.

## Rollback

Delete this file and the two client edits (`src/client/team-actions.js`, `src/client/member-status.js`), then
rebuild `client.js`. No data and no migration are involved.

## Anchors

Checked by `test/thread-model-anchors.test.js`: each row's line must contain its token.

| Anchor | Token |
|---|---|
| `src/host/bot-store.js:155` | `thread-model.md §1.1` |
| `src/host/executor.js:223` | `thread-model §4.5` |
| `src/host/store.js:1558` | `chatOwners` |
| `src/host/store.js:1580` | `groupOwners` |
| `src/host/store.js:1589` | `thread-model.md §1.2` |
| `src/host/store.js:1590` | `bySessionIdFullMap` |
| `src/host/store.js:1673` | `bySessionIdFullMap.set` |
| `src/host/store.js:1717` | `bySessionIdFullMap.set` |
| `src/host/store.js:1941` | `thread-model.md §1.3` |
| `src/host/channel.js:955` | `READS` |
| `src/host/channel.js:1663` | `thread-create` |
| `src/host/channel.js:1829` | `approval-answer` |
| `src/host/channel.js:2269` | `sendThreadTurn` |
| `src/host/delivery.js:727` | `thread-model §4.5` |
| `src/host/thread-queue.js:5` | `maxParallelThreads` |
| `src/host/thread-queue.js:35` | `slots` |
| `src/host/thread-queue.js:37` | `slotOf` |
| `src/host/thread-queue.js:339` | `slotOf(owner.botId)` |
| `src/host/thread-queue.js:366` | `slot.queue.push` |
| `src/host/roster.js:828` | `MAX_THREADS_PER_BOT` |
| `src/host/constants.js:23` | `MAX_THREADS_PER_BOT` |
| `test/thread-t2-api.test.js:55` | `eleventh` |
| `src/client/sidebar.js:220` | `botRowClick` |
| `src/client/context-menu.js:136` | `historyItems` |
