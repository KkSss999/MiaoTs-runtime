# MiaoTs

MiaoTs is an embeddable TypeScript runtime for agents that need to resume work after a restart. It provides the execution loop, context management and durable service interfaces. The host application supplies the model endpoint, tools, authorization and product workflows.

It originated in Vendlinc, an independently developed application, and builds and runs on its own.

## What the runtime handles

- **Durable sessions and inputs.** Queue, steer or interrupt turns over a typed service. A host can reconcile a command by request ID after a lost acknowledgement instead of assuming it is safe to send again.
- **Context preparation.** Assemble model requests, compact context without overwriting the original transcript, and keep large results recoverable where the host supplies a result store.
- **Model protocols.** Native adapters for OpenAI Chat Completions, OpenAI Responses and Anthropic Messages.
- **Child agents and plugins.** Child agents have separate sessions and queues. Hosts decide which tools and extensions to load, and what each agent may do.

The workspace package is `@miao/agent`. Use its root, `/client` and `/service` entries for embedding. The [package manifest](packages/agent/package.json) lists all supported entry points. Install from source for now; this README does not assume a public registry release.

## Advanced: real providers

To run a live model smoke test, configure a supported provider key and explicitly invoke `bun run model:smoke --require-live`. The script reads environment variables and local environment files, sends a real request, and may incur charges. Without `--require-live`, `model:smoke` also sends a request when a key is configured; otherwise it skips. A host application must configure its own provider, credentials and authorization policy.

## Example: terminal agent

`bun run tui` starts a terminal coding agent built only on the public service boundary. `/connect` asks for a DeepSeek API key, then loads the models and the account balance. The agent uses the four native tools, project `AGENTS.md` files and local skills. See [examples/tui-agent](examples/tui-agent/README.md).

## Development

Use Bun 1.4.4 and Node.js 24. From a source checkout:

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test
bun run build
```

The tests do not require model-provider credentials. Live checks are separate. Contributions should use synthetic fixtures and preserve the boundary between the runtime and host-owned application workflows.

## Security and licensing

The host authenticates callers and grants tool permissions. Plugins are trusted in-process code. Tool policies are not an OS sandbox: the native exec adapter runs with the host user's permissions, inherits its environment, and can access paths, processes and networks allowed by the OS. File path checks do not provide isolation against concurrent processes. The adapter cannot enforce network denial for exec and observes only the direct child; descendants may remain after cancellation. A timeout or lost acknowledgement does not prove a write failed: reconcile its receipt before retrying.

Do not publish credentials, private transcripts, databases or storage keys in issues. Report sensitive security concerns privately to the maintainer or through the repository's private vulnerability reporting when available.

MiaoTs is licensed under the [Apache License 2.0](LICENSE). Third-party components retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).
