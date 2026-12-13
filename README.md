<p align="center">
  <img src="assets/logo.png" width="112" height="112" alt="superkevin logo" />
</p>

<h1 align="center">Our Solution to IDE Tab Completes</h1>

<p align="center">
  <strong>superkevin — local <a href="https://github.com/Cyberistic/tinykev">tinykev</a> routing for VS Code autocomplete, background Chat, and coding Agents.</strong><br/>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/VS%20Code-%5E1.105-007acc?style=flat-square" alt="VS Code" />
  <img src="https://img.shields.io/badge/local-tinykev%200.8B-818cf8?style=flat-square" alt="local tinykev" />
  <img src="https://img.shields.io/badge/cleanup-zero%20regex-18181b?style=flat-square" alt="zero regex" />
  <img src="https://img.shields.io/badge/license-MIT-38bdf8?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <img src="assets/demo.gif" width="840" alt="superkevin demo showing tab autocomplete cleanup, inline Ask follow-up routing, and Agent refactoring" />
</p>

---

IDE tab completion shouldn't fire on every comment, leave prompt instructions behind after you press **Tab**, or make you leave your cursor to ask a quick question or spin up an agent refactor.

**superkevin** runs a local [Kev](https://github.com/jaredpalmer/kev) decision model via [tinykev](https://github.com/Cyberistic/tinykev) after debounced keystrokes and routes your intent to the right tool—Copilot remains the completion generator, VS Code Chat & Agents handle questions and edits, and normal code stays untouched.

- **Tab autocomplete + cleanup:** triggers inline suggestions on incomplete code or natural-language instructions. Pressing **Tab** accepts and deletes the instruction line; **Esc** keeps it. Minor wording tweaks reuse the previous request (`tinykev: previous`) instead of re-triggering.
- **Inline Ask & Agent tasks:** works in code and Markdown (e.g. `return x + y explain what this is?`, `explain this part`, `make this function shorter` → `and this one as well`). Tracks pre-edit line baselines to delete only the exact typed span (**zero regex**, `Cmd+Z` safe) and returns focus to your editor.
- **Cached conversation routing:** when a Chat or Agent trigger fires, scores **new** against recent workspace conversations from VS Code's `state.vscdb` (`fs.watch` + `stat`-cached, no continuous polling) and opens, continues, or steers (`steerWithMessage`) the right thread.
- **Comments stay quiet:** code comments carry a heavily raised confidence bar so ordinary notes, section labels, and `# TODO`s don't false-trigger.

<p align="center">
  <img src="assets/comment-guard.png" width="840" alt="superkevin keeping a TODO comment quiet with tinykev tooltip probabilities" />
</p>

---

## Quick Start

Requires **VS Code 1.105+**, **Python 3.11+**, your normal VS Code inline completion/Chat provider (e.g. GitHub Copilot), and a sibling [tinykev](https://github.com/Cyberistic/tinykev) checkout:

```bash
git clone --recursive https://github.com/Cyberistic/tinykev
git clone https://github.com/Cyberistic/superkevin
cd superkevin && npm install && npm run compile
```

Open `superkevin` in VS Code and press **F5**. Type and pause on any line—watch the `tinykev:` status item on the bottom-right (and **Output → Superkevin** for logs).

---

## Key Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `superkevin.tinykevPath` | `../tinykev` | Path to your local `tinykev` checkout. |
| `superkevin.keepWarm` | `true` | Keep the local `tinykev` process warm between decisions. |
| `superkevin.debounceMs` | `450` | Pause after typing before running inference. |
| `superkevin.routeConversations` | `true` | Route Chat & Agent triggers to an existing thread or a new one. |
| `superkevin.tracePath` | `""` | Optional JSONL log of decisions, routes, and accept/cancel/undo signals for evals. |

---

## Dev & Evals

```bash
npm test         # 44 Node + Python unit & ConversationStore perf tests
npm run eval     # 41-case live tinykev benchmark (Stage 1 + Stage 2 routing)
npm run package  # build a local .vsix
```

## License

[MIT](LICENSE)
