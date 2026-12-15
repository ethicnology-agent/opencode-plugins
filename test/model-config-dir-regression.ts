/**
 * Regression: two OpenCode agents in the same project select different Claude
 * accounts through model settings. The built-in model keeps the default login;
 * the aliased model resolves its canonical model ID and its isolated config.
 *
 * Run: bun test/model-config-dir-regression.ts
 */
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "./helpers.ts";

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "opencode-claude-model-project-"));
  const defaultConfig = mkdtempSync(join(tmpdir(), "opencode-claude-model-default-"));
  const otherConfig = join(homedir(), ".claude-o");
  process.env.CLAUDE_CONFIG_DIR = defaultConfig;
  process.env.PATH = "/usr/bin:/bin";

  const { ClaudeCodePlugin } = await import("../src/index.ts");
  const { CONFIG_DIR_HEADER } = await import("../src/constants.ts");
  const { decodeClaudeModelSelection, EFFORT_HEADER } = await import("../src/model-selection.ts");
  const models = [
    { providerID: "claude-code", id: "claude-opus-5-5", modelID: "claude-opus-5-5" },
    {
      providerID: "claude-code",
      id: "opus-o",
      modelID: "claude-opus-5-5",
      settings: { configDir: "~/.claude-o" },
    },
  ];
  let modelRequest: ((request: any) => Promise<void>) | undefined;
  const stop = new AbortController();
  const ctx = {
    options: {},
    location: { directory },
    provider: {
      transform: async (fn: (p: { add: (x: unknown) => void }) => void) => fn({ add: () => {} }),
      reload: async () => {},
    },
    model: { list: async () => ({ data: models }) },
    session: {
      hook: async (name: string, callback: (request: any) => Promise<void>) => {
        if (name === "model.request") modelRequest = callback;
      },
      switchModel: async () => {},
    },
    integration: {
      transform: async (fn: (i: unknown) => void) =>
        fn({ method: { update: () => {} }, update: () => {} }),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) =>
        (async function* () {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
        })(),
    },
  } as any;

  const dispose = await ClaudeCodePlugin.setup(ctx);
  try {
    assert.ok(modelRequest, "model.request hook registered");
    const request = (id: string) => ({
      sessionID: "chat",
      agent: id === "opus-o" ? "claude-o" : "claude-a",
      model: { id, providerID: "claude-code" },
      kind: "primary",
      headers: {} as Record<string, string>,
    });

    const home = request("claude-opus-5-5");
    await modelRequest(home);
    assert.equal(home.headers[CONFIG_DIR_HEADER], undefined, "Claude A keeps the default account");
    assert.equal(decodeClaudeModelSelection(home.headers[EFFORT_HEADER])?.modelId, "claude-opus-5-5");

    const other = request("opus-o");
    await modelRequest(other);
    assert.equal(
      other.headers[CONFIG_DIR_HEADER],
      encodeURIComponent(otherConfig),
      "Claude O selects ~/.claude-o in the same project",
    );
    assert.equal(
      decodeClaudeModelSelection(other.headers[EFFORT_HEADER])?.modelId,
      "claude-opus-5-5",
      "the alias resolves to the canonical Claude model",
    );
  } finally {
    stop.abort();
    await (dispose as () => Promise<void>)();
  }
  console.log("ok — model config dir regression passed");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
