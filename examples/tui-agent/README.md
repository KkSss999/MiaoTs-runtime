# miao · terminal agent example

A pixel-style, full-screen terminal coding Agent. [pi-tui](https://www.npmjs.com/package/@earendil-works/pi-tui) supplies the renderer and editor. MiaoTs runs the Agent through its public service boundary (`createAgentApplication`, `AgentServiceClient`, in-process transport).

Run from the repository root:

```sh
bun run tui
bun run tui --root ../some-project
bun run tui --new
```

The first run installs this example's own dependencies. It keeps a separate lockfile, so pi-tui never enters the framework's `bun.lock` (an architecture test forbids that).

It needs a real terminal. `bun run --filter` pipes the output, so do not start it that way.

## First use

Type `/connect` and paste a DeepSeek API key. If `DEEPSEEK_API_KEY` is set (also read from the repository's `.env.local`), Enter uses it.

The key is checked against `GET /models`. Every model the key can use is registered with the context window, output limit and input types DeepSeek reports. DeepSeek does not report prices, so they come from a built-in table (pi's DeepSeek catalog, USD per million tokens). Then you pick a default model.

## What the agent can do

- **Tools:** the four MiaoTs native tools: `file_read`, `file_write`, `file_edit`, `exec`. Default access is read-write under `--root`. `/access` switches to read-only.
- **Project instructions:** MiaoTs context discovery pins `AGENTS.md` (or `CLAUDE.md`) for every Task. It searches from `--root` up to the repository root, then reads `~/.miao-tui/AGENTS.md`.
- **Skills:** `SKILL.md` folders in `<root>/.agents/skills`, `~/.miao-tui/skills` and `~/.agents/skills`. The model sees each skill's name and description, and reads a skill with `file_read skill:///<name>` when a task matches it.

## Thinking

Levels come from `effort.supported_levels` in DeepSeek's `/models` response: `deepseek-flash` accepts `low`, `high` and `max`, and `deepseek-v4-pro` accepts `high` and `max`. The level is stored on the MiaoTs session, so a resumed session keeps it. It applies from the next request. If a newly selected model does not support the level, thinking turns off and the TUI says so. MiaoTs sends `thinking: {type: enabled}` with `reasoning_effort`, and returns the earlier reasoning to DeepSeek across tool calls.

## HUD

`MIAO  model  ◆LEVEL  RW/RO` on the left. On the right: `▲` prompt tokens, `▼` output tokens, `⚡` cache-hit tokens, `CH%` (the cache-hit share of the latest request), estimated cost, and the DeepSeek balance. The balance refreshes after each task. Cost is an estimate from the price table: cache misses at the input price, cache hits at the cache price, plus output.

## Commands and keys

| Input | What it does |
| --- | --- |
| `/connect` | Connect DeepSeek with an API key. |
| `/model` or `ctrl+l` | Pick a model; the list also offers connect and custom provider. |
| `/model add` | Custom OpenAI- or Anthropic-format provider, key read from an environment variable. |
| `/thinking` or `shift+tab` | Pick, or cycle, the thinking level of this session. |
| `ctrl+t` | Fold or show every thinking block. |
| `/balance` | DeepSeek balance: total, topped up, granted. |
| `/sessions`, `/new` | Resume a session (filterable list) or start a new one. |
| `/context`, `/skills` | AGENTS.md files and skills the agent will receive. |
| `/compact`, `/access`, `/clear`, `/help`, `/quit` | |
| `enter` / `shift+enter` or `ctrl+j` | Send / new line. Sending while a task runs queues the message. |
| `esc` | Stop the running task, or close a dialog. |
| wheel, `PageUp` / `PageDown` | Scroll the transcript; the input stays at the bottom. |

## Where state lives

`$MIAO_TUI_HOME` (default `~/.miao-tui`):

| File | Contents |
| --- | --- |
| `agent.sqlite` | MiaoTs sessions and transcripts |
| `storage.key` | Database key, mode 0600 |
| `auth.json` | API keys entered with `/connect`, mode 0600 |
| `settings.json` | Providers, model parameters, last session, access |

## Files

| File | Role |
| --- | --- |
| `src/host.ts` | Assembles MiaoTs: file authority, context discovery, skill roots, sessions, models, turns. |
| `src/providers/deepseek.ts` | `/models`, `/user/balance`, price table. |
| `src/store.ts` | Host-owned settings, keys and the database key. |
| `src/ui/theme.ts` | PICO-8 palette, chips, block glyphs. Honors `NO_COLOR`. |
| `src/ui/components.ts` | Messages, tool cards, HUD, pixel logo, picker and form dialogs. |
| `src/main.ts` | Full-screen layout, slash commands, keys. |

## Boundaries

- This example is the Host and grants file authority itself. `exec` runs with your OS permissions and can reach the network. There is no sandbox.
- `auth.json` holds keys in plain text, readable only by your user.
- `esc` sends `task.stop`. The outcome comes from the service's `task.changed` event, not from the keypress.
- Sessions cannot be deleted or renamed here.
