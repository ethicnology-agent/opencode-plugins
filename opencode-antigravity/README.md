# OpenCode Antigravity provider

Google Antigravity as an OpenCode provider, over the Agent Client Protocol.

OpenCode runs the user's own `agy` CLI as an ACP server and talks to it over JSON-RPC on stdio. The provider is copied from the Antigravity provider staged in [anomalyco/opencode#65489](https://github.com/anomalyco/opencode/pull/65489) and repackaged as an external plugin; see [NOTICE](./NOTICE) for the exact revision, the two post-revision upstream fixes, and the local corrections.

## Requirements

- OpenCode 2.4.3 or newer (`@opencode/plugin` and `@opencode/schema` are the host's, and `effect` 4 is remapped to the host's instance).
- The Antigravity CLI, `agy` 1.5.x, on `PATH`, signed in with `agy` in a terminal. The plugin never reads its credentials and never signs in for you.
- A runtime able to start local processes (Node or Bun, which is what OpenCode uses). Where there is no Node-style `process`, the plugin returns immediately and registers nothing.

## Install

Install the runtime dependency once, next to the plugin:

```sh
cd opencode-antigravity && bun install --frozen-lockfile --ignore-scripts
```

Then enable the plugin in OpenCode's configuration. `plugins` takes a package spec or a local path; an absolute path (or a `file://` URL) is unambiguous, and a relative one resolves against the directory OpenCode loads that configuration from:

```json
{
  "plugins": ["./opencode-antigravity"]
}
```

The plugin declares no global install and needs no `opencode` configuration beyond that entry. The provider appears as `Google Antigravity` (id `antigravity`, provider package `aisdk:@opencode/antigravity`). Its models are read from the CLI: the plugin waits for discovery at startup when `agy` is installed, so a model is routable on the first cold-cache invocation, and remembers the list in plugin storage as a fallback if a later discovery fails.

## How it works

- One `agy acp` process serves the plugin, started on first use. Each OpenCode session gets its own CLI conversation, resumed through plugin storage after the CLI or OpenCode restarts, and deleted with the session.
- A title or summary request never continues the session's conversation: it runs in a throwaway CLI conversation that is closed afterwards.
- The agent's stream is translated to AI SDK v3 parts: text, reasoning, tool calls and their results. Tool calls are `providerExecuted` display: OpenCode has no tools with those names, so it records them and never runs them.
- Permission requests that the agent emits are answered through OpenCode's permission rules for the OpenCode agent running the turn (`read`, `grep`, `edit`, `shell`, `webfetch`, or `antigravity` for anything else). A request from a conversation no turn owns is refused.
- `agy` retries its own API failures; the provider turns off the host's retry so a turn's tools are never replayed.
- The model's context window comes from the CLI's own `usage_update.size`, is remembered between starts, and otherwise borrows the limit of the same model in the provider catalog that defines it.

## What is deliberately not forwarded

The agent is a coding agent with its own tools, its own context and its own history, so OpenCode only sends it what the user just said:

- OpenCode's system prompt is not sent. It describes OpenCode's tools, which the agent does not have; the agent reads the project's instruction files itself.
- No tool schema, tool choice or reasoning settings are sent.
- No earlier turns are sent: only the user messages since the agent last replied (several when steers were delivered together), plus image attachments.
- No credentials, tokens, cloud HTTP calls or model proxying. The plugin never sits between the CLI and Google, never adds `--dangerously-skip-permissions`, and the CLI's model list is never hardcoded.

`test/plugin.test.ts` holds this as a regression: a prompt with a system message, earlier turns, tool results and tool definitions yields only the new user text.

## Limits

- The checked-in tests use a fake ACP agent: they do not start the real `agy`, sign in, or call Google. Separate smoke tests with the official `agy` 1.5.28 verified signed-out initialization and its expected `Authentication required` response, then authenticated discovery, `session/set_model`, resume, a direct `ACP_OK` turn, and the model's 1,048,576-token context window.
- Loading was checked structurally with the host's own loader (`Host.resolve` then `Host.load`), and with OpenCode 2.4.3 in an isolated configuration. Real runs passed with Neon `low`, `medium`, `high`, and `xhigh`; a session resumed across separate OpenCode invocations with its earlier context; a real `write_file` call created the requested file; an attached red image was identified; and a configured shell denial rejected `run_command` without creating its target file. The active OpenCode configuration was not changed.
- The model list needs a signed-in CLI. An unauthenticated `session/new` fails, and the plugin keeps the remembered list rather than learning models from a failed session.
- **OpenCode cannot enforce its `edit` rules on `agy` 1.5.28 workspace writes.** The CLI executes `write_file` directly without emitting ACP `session/request_permission`, even in explicit `default` mode. The plugin does not advertise the optional ACP `fs.readTextFile` or `fs.writeTextFile` capabilities; a separate probe that advertised `fs.writeTextFile` did not intercept the write either. A configured OpenCode edit denial therefore does not stop the file being written, and `delete` or `move` may have the same limitation. Configure [Antigravity's own file permissions](https://antigravity.google/docs/permissions/) as well—its `~/.gemini/antigravity-cli/settings.json` supports `allow`, `ask`, and `deny` rules for targets such as `write_file(*)`—and do not treat this plugin as a filesystem sandbox. Shell requests that the CLI does emit are checked against OpenCode's `shell` rules.
- Discovery and switching retain the PR's `models` response field and `session/set_model` extension. Both were verified against the authenticated CLI, whose current response also carries `configOptions`; the plugin deliberately ignores that duplicate configuration representation.
- Images are forwarded only when the agent advertises `promptCapabilities.image`; otherwise the attachment is replaced by a note that the agent cannot take images.
- The CLI is `agy` on `PATH`. The upstream specification on the PR mentions an `OPENCODE_ANTIGRAVITY_PATH` override, but the copied revision does not read it and this port keeps the copied behaviour.
- Titles and summaries are asked of a fresh conversation, so they see only that request's text. The alternative reported upstream on the PR forwards the session transcript, which this plugin does not do.
- The CLI names one model per effort level; the plugin groups them into one model with effort variants, reading the split off the CLI's own names. A name whose bracket is not an effort level keeps its own model.

## Development

```sh
bun install --ignore-scripts
bun run check   # tsc --noEmit && bun test
```

The type check was run against `@opencode/plugin` and `@opencode/schema` 2.4.3 and 2.5.1, both with a single deduped `effect` 4.1.0.

## Licence

MIT, from OpenCode. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
