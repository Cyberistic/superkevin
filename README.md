# SuperKev

A small VS Code extension that asks local `tinykev` what action to take on the current line after debounced keystrokes—for both code and Markdown/document files:

- **Tab autocomplete** — invokes VS Code's normal inline suggestion command so the configured provider (GitHub Copilot in this setup) generates content.
- **Background question (`ask`)** — sends an inline natural-language question about existing code or document text (e.g. `explain what this is?`, `and how does it relate here?`, or `explain this part` in a `.md` file) to VS Code Chat in Ask mode, removes only the exact text typed in that edit burst, and returns focus to your editor.
- **Agent task (`agent`)** — detects editing/refactoring tasks on existing code or sections (e.g. `make this function shorter`, followed by `and this one as well` on another function), attaches the active file, runs VS Code Chat in Agent mode, and removes the inline instruction text.
- **Smart conversation routing** — once a `question` or `agent` trigger fires, Kev inspects the workspace's cached recent VS Code Chat conversations and decides whether to start a **new** conversation, **continue** an existing idle conversation, or **steer** an actively running conversation.
- **No action** — stays quiet for finished code, normal prose, and code comments (code comments are heavily disfavored with a much higher confidence bar so ordinary notes, TODOs, section labels, and inline comments don't falsely trigger).

Kev only makes routing and trigger decisions. Copilot remains the completion generator (accepted with **Tab**), and VS Code Chat / Agent handles conversations and edits.

## Behavior

1. Type or pause on a line. After the debounce, SuperKev sends nearby content, the current line, language, and any previous SuperKev request to one local tinykev process.
2. The right-hand status item shows `tinykev: loading`, `tinykev: thinking`, `tinykev: yes`, `tinykev: no`, `tinykev: previous`, `tinykev: asked (new|continued|steered)`, `tinykev: agent (new|continued|steered)`, or an error, with tinykev's probabilities in the hover tooltip.
3. On **autocomplete**, SuperKev runs `editor.action.inlineSuggest.trigger` and remembers that request's context.
   - For a comment, natural-language instruction, or obvious pseudocode, Kev also decides that the line should be replaced. SuperKev keeps that line temporarily as Copilot context and opens a blank line below it.
   - Press **Tab** to accept Copilot's ghost text. SuperKev then deletes the original instruction line. Press **Escape** to dismiss the suggestion and keep the instruction.
4. On **question** or **agent task**:
   - **Zero-regex edit-burst cleanup**: SuperKev tracks the pre-edit baseline of the line you are typing on and removes only the exact added character span (or deletes the line if it was newly created). This works for arbitrary phrasings in both code and Markdown (`return x * y and how does it relate here?`, `def parse_items(raw): make this function shorter`, `This section describes how caching works. explain this part`, etc.) without risking pre-existing code or prose.
   - **Cached conversation routing (Stage 2)**: Only after a `question` or `agent` trigger is caught, `ConversationStore` returns the workspace's recent conversations from its `fs.watch` + `stat`-cached view of VS Code's `chat.ChatSessionStore.index` in `state.vscdb` (merged with SuperKev's in-memory session overlay). No SQLite reads happen on `none`/`autocomplete` decisions or when `state.vscdb` has not changed.
   - Kev scores `new` against each recent conversation in one forward pass:
     - **new** → runs `workbench.action.chat.newChat` then `workbench.action.chat.open` (`mode: "ask"` or `"agent"`).
     - **existing (idle)** → focuses the target conversation via `vscode-chat-session://local/<base64url(sessionId)>` and continues it.
     - **existing (running)** → focuses it and steers with `workbench.action.chat.steerWithMessage`.
   - For `agent` tasks, SuperKev attaches the active file (`attachFiles`) and returns focus to your editor after dispatch.
   - **Undo guard**: `Undo` / `Redo` edits never re-trigger SuperKev, so pressing `Cmd/Ctrl+Z` cleanly restores removed text.
5. After later edits, tinykev compares the current request with the previous SuperKev request. If the previous request is semantically good enough, the status shows `tinykev: previous` and no new trigger is sent. A material change—or a follow-up on a different function or document section—overrides it with a fresh trigger.

### Examples

Agent refactoring across functions (routed to the same conversation):

```python
def parse_items(raw):
    out = []
    for x in raw:
        if x is not None:
            out.append(str(x).strip())
    return out
make this function shorter
```

SuperKev detects an `agent` task, opens a new Agent chat attached to `utils.py`, and deletes `make this function shorter`. Move to another function and write:

```python
def normalize_keys(d):
    res = {}
    for k, v in d.items():
        res[k.lower()] = v
    return res
and this one as well
```

Kev recognizes this as a follow-up `agent` task (`override` vs the previous function), routes it to the existing `"Make parse_items shorter"` conversation, and removes `and this one as well`.

Background questions in code or Markdown (`.md`):

```markdown
# Caching
This section describes how caching works. explain this part
```

SuperKev sends `explain this part` in Ask mode and restores `This section describes how caching works.` intact. Moving to `# Eviction` and writing `and how does this relate to caching?` routes back to the caching conversation. Asking an unrelated question (e.g. `is this vulnerable to SQL injection?` in `sql.py`) starts a **new** conversation.

### Semantic retriggering

Kev distinguishes material request changes from wording changes:

- `write busy beaver` → `write busy beaver, please; make no mistakes`: keep the previous request (`tinykev: previous`).
- `generate noise` → `generate noise using Perlin`: override with a new request because the algorithm changed.
- `return x + y explain what this is?` → `return x * y and how does it relate here?` (on `muk`): override with a second question.
- `make this function shorter` → `and this one as well` (on `normalize_keys`): override with a second agent task routed to the existing conversation.

## Run locally

Requirements:

- VS Code 1.105 or newer (tested on 1.147.0).
- Python 3.11 or newer.
- A tinykev checkout with its `vendor/tinygrad` submodule.
- Your normal VS Code inline completion provider and Chat (such as GitHub Copilot) enabled.

Keep `superkevin` and `tinykev` as sibling directories (the default configuration), then:

```bash
cd superkevin
npm install
npm run compile
```

Open this folder in VS Code and press **F5**. In the Extension Development Host, edit a file and pause. The first decision loads the Kev checkpoint and base model; tinykev downloads missing model files into its normal cache. Watch **Output → SuperKev** for startup and runtime diagnostics.

If tinykev is elsewhere, set `superkevin.tinykevPath` to its absolute path.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `superkevin.enabled` | `true` | Enable autocomplete, background-question, and agent decisions. |
| `superkevin.automatic` | `true` | Decide after debounced keystrokes. If off, click the status item or run **SuperKev: Ask tinykev**. |
| `superkevin.debounceMs` | `450` | Quiet period after the last keystroke before inference. Keystrokes arriving during inference are coalesced into one fresh decision. |
| `superkevin.keepWarm` | `true` | Keep Python and the model loaded between decisions. Set to `false` to unload after every decision. |
| `superkevin.routeConversations` | `true` | When a Chat question or Agent task triggers, ask Kev whether to continue/steer an existing workspace conversation or start a new one. |
| `superkevin.maxConversations` | `8` | Maximum number of recent workspace conversations considered during routing. |
| `superkevin.tinykevPath` | `../tinykev` | tinykev checkout, relative to the extension directory or absolute. |
| `superkevin.pythonPath` | `python3` | Python executable. |
| `superkevin.model` | `jaredpalmer/kev-0.8b` | Kev hub ID, `id@revision`, or local run directory. |
| `superkevin.maxContext` | `2048` | tinykev token context allocation. |
| `superkevin.contextChars` | `4000` | Maximum editor characters sent per decision; most of the budget comes from before the cursor. |
| `superkevin.threshold` | `0.38` | Minimum probability required to replace the entire current line for an instruction or standalone question. |
| `superkevin.requestTimeoutMs` | `30000` | Per-decision timeout after model startup. |
| `superkevin.tracePath` | `""` | Optional local JSONL path for logging Kev decisions, conversation routes, and implicit user outcomes (`accepted`, `cancelled`, `undone`). |

Changing SuperKev settings restarts the client configuration. **SuperKev: Restart TinyKev** does the same manually; a warm process starts again on the next decision.

## Iterating & Evals

SuperKev includes a live two-stage model eval suite in `eval/cases.json` (Stage 1: action/agent/override/cleanup) and `eval/routing_cases.json` (Stage 2: new vs continue vs steer conversation routing):

```bash
npm run eval                        # run all Stage 1 + Stage 2 cases against local tinykev
npm run eval -- --filter agent      # run agent cases
npm run eval -- --filter route      # run conversation routing cases
```

To iterate from real editing sessions:

1. Set `superkevin.tracePath` (for example `~/.superkevin/traces.jsonl`) to log real decisions, routes, and implicit signals (`accepted`, `cancelled`, `undone`).
2. Add real misses from that log into `eval/cases.json` or `eval/routing_cases.json`.
3. Re-run `npm run eval` after adjusting prompts in `bridge/tinykev_bridge.py`, calibration in `src/decision.ts` / `src/routing.ts`, or state formatting in `src/prompt.ts`.

## Development

```bash
npm run compile
npm run lint
npm test         # Node unit + ConversationStore perf tests + Python bridge tests
npm run eval     # live tinykev benchmark (Stage 1 + Stage 2)
npm run package  # creates a local .vsix
```

## Layout

- `src/extension.ts` — debounced editor events, Undo guard, status item, Copilot handoff, Ask/Agent Chat dispatch, conversation routing, and cleanup.
- `src/conversations.ts` — `fs.watch` + `stat`-cached VS Code `state.vscdb` session index reader, local session overlay, and `vscode-chat-session://local/...` URI builder.
- `src/routing.ts` — dynamic conversation-routing request builder and calibrated selector.
- `src/editBurst.ts` — pure pre-edit baseline tracker and prefix/suffix line diff (zero regex).
- `src/decision.ts` — calibrated 4-way action classification (`none` / `autocomplete` / `question` / `agent`) and semantic previous-request reuse.
- `src/questions.ts` — edit-diff prompt resolution and Ask/Agent query formatting.
- `src/prompt.ts` — bounded local editor context and request history.
- `src/protocol.ts` — JSON-lines bridge message validation (`result` and `routeResult`).
- `src/traceLog.ts` — opt-in JSONL local decision/outcome trace logger.
- `src/text.ts` — indentation and safe nearby line matching.
- `src/tinykevClient.ts` — persistent child-process transport for `decide` and `route` ops.
- `bridge/tinykev_bridge.py` — loads tinykev once per process and serves JSON-lines decisions and routing choices.
- `eval/` — live `tinykev` benchmark cases (`cases.json`, `routing_cases.json`) and runner (`run_eval.mjs`).
