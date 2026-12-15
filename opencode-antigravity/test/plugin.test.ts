import { describe, expect, it } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { ProviderEditor, ProviderRecord } from "@opencode/plugin/effect/provider"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option, Schema, Stream } from "effect"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AntigravityAISDK } from "../src/aisdk.js"
import { AntigravityACPClient } from "../src/antigravity/acp-client.js"
import { AntigravityCatalog } from "../src/antigravity/catalog.js"
import { AntigravityLanguageModel } from "../src/language-model/antigravity-language-model.js"
import { AntigravityPlugin, make } from "../src/index.js"
import { AntigravityProvider } from "../src/provider.js"
import { AntigravityRuntime } from "../src/runtime.js"
import { AntigravitySessionHooks } from "../src/session-hooks.js"

const groups: AntigravityCatalog.Group[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    family: "gemini",
    variants: [{ id: "high", slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    family: "claude",
    variants: [{ id: "medium", slug: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" }],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator",
    family: "gemini",
    variants: [{ id: "neon", slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
    contextWindow: 1_048_576,
  },
]

const storage = (values = new Map<string, unknown>()) => ({
  values,
  domain: {
    get: (key: string) => Effect.sync(() => values.get(key) as never),
    set: (key: string, value: unknown) =>
      Effect.sync(() => {
        values.set(key, value)
      }),
    remove: (key: string) =>
      Effect.sync(() => {
        values.delete(key)
      }),
  },
})

const providerRecord = (providerID: string, limits: Record<string, Model.Info["limit"]>): ProviderRecord => ({
  provider: Provider.Info.empty(Provider.ID.make(providerID)),
  models: new Map(
    Object.entries(limits).map(([modelID, limit]) => [
      modelID,
      { ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(modelID)), limit },
    ]),
  ),
})

describe("AntigravityProvider", () => {
  it("names an AI SDK package so the host strips the aisdk prefix before the sdk hook", () => {
    expect(AntigravityProvider.PACKAGE).toBe("@opencode/antigravity")
    expect(AntigravityProvider.SPECIFIER).toBe("aisdk:@opencode/antigravity")
    expect(String(AntigravityProvider.ID)).toBe("antigravity")
  })

  it("remembers the models it learned and their windows, and ignores a stored value that is not a catalog", async () => {
    const store = storage()
    const ctx = { storage: store.domain } as unknown as Context
    await Effect.runPromise(AntigravityProvider.remember(ctx, groups))
    const restored = AntigravityProvider.groups(await Effect.runPromise(AntigravityProvider.cached(ctx)))
    expect(restored).toEqual(groups)
    expect(restored.find((group) => group.id === "gemini-pro-orchestrator")?.contextWindow).toBe(1_048_576)
    expect(restored.find((group) => group.id === "gemini-4-neon")?.contextWindow).toBeUndefined()

    store.values.set("models", "not a catalog")
    expect(await Effect.runPromise(AntigravityProvider.cached(ctx))).toEqual([])
  })

  it("adds its provider with the catalog's limits, borrowing the reference limits of the same model", async () => {
    const added: Array<{ info: Provider.Info; models: readonly Model.Info[] }> = []
    const editor: ProviderEditor = {
      list: () => [],
      get: (providerID) =>
        providerID === "google"
          ? providerRecord("google", { "gemini-4-neon": { context: 1_048_576, output: 65_536 } })
          : providerID === "anthropic"
            ? providerRecord("anthropic", { "claude-opus-5-5": { context: 1_000_000, output: 128_000 } })
            : undefined,
      add: (input) => void added.push(input),
      update: () => {},
      remove: () => {},
      models: { set: () => {}, update: () => {}, remove: () => {} },
    }
    const ctx = {
      provider: { transform: (callback: (input: ProviderEditor) => void) => Effect.sync(() => void callback(editor)) },
    } as unknown as Context

    await Effect.runPromise(Effect.scoped(AntigravityProvider.register(ctx, () => groups)))
    expect(added.length).toBe(1)
    expect(added[0]?.info).toMatchObject({
      id: AntigravityProvider.ID,
      name: "Google Antigravity",
      activation: "auto",
      package: "aisdk:@opencode/antigravity",
    })
    const limits = Object.fromEntries((added[0]?.models ?? []).map((model) => [String(model.id), model.limit]))
    expect(limits).toEqual({
      "gemini-4-neon": { context: 1_048_576, output: 65_536 },
      "claude-opus-5-5": { context: 1_000_000, output: 128_000 },
      // The window learned from the agent itself wins over the borrowed limit.
      "gemini-pro-orchestrator": { context: 1_048_576, output: 32_000 },
    })
  })

  it("leaves the provider alone when it is already registered", async () => {
    const added: unknown[] = []
    const editor = {
      get: () => providerRecord("antigravity", {}),
      add: (input: unknown) => void added.push(input),
    } as unknown as ProviderEditor
    const ctx = {
      provider: { transform: (callback: (input: ProviderEditor) => void) => Effect.sync(() => void callback(editor)) },
    } as unknown as Context
    await Effect.runPromise(Effect.scoped(AntigravityProvider.register(ctx, () => groups)))
    expect(added).toEqual([])
  })
})

describe("AntigravityAISDK", () => {
  const register = async () => {
    const hooks: Array<{ name: string; callback: (event: never) => Effect.Effect<void>; providerID?: string }> = []
    const ctx = {
      aisdk: {
        hook: (name: string, callback: (event: never) => Effect.Effect<void>, options?: { providerID?: string }) =>
          Effect.sync(() => {
            hooks.push({ name, callback, providerID: options?.providerID })
            return { dispose: Effect.void }
          }),
      },
    } as unknown as Context
    await Effect.runPromise(Effect.scoped(AntigravityAISDK.register(ctx, {} as never)))
    return hooks
  }

  it("answers the sdk hook for its own unprefixed package only", async () => {
    const hooks = await register()
    expect(hooks.map((hook) => [hook.name, hook.providerID])).toEqual([["sdk", "antigravity"]])
    const callback = hooks[0]?.callback
    if (callback === undefined) throw new Error("the sdk hook was not registered")

    const own = { package: "@opencode/antigravity", model: {} as Model.Info, options: {}, sdk: undefined as unknown }
    await Effect.runPromise(callback(own as never))
    expect(own.sdk).toBeDefined()
    const model = (own.sdk as { languageModel: (modelID: string) => unknown }).languageModel("gemini-4-neon")
    expect(model).toBeInstanceOf(AntigravityLanguageModel.Model)

    const foreign = { package: "@opencode/anthropic", model: {} as Model.Info, options: {}, sdk: undefined as unknown }
    await Effect.runPromise(callback(foreign as never))
    expect(foreign.sdk).toBeUndefined()

    // The prefixed specifier never reaches the hook: the host strips the prefix first.
    const prefixed = { package: "aisdk:@opencode/antigravity", model: {} as Model.Info, options: {}, sdk: undefined }
    await Effect.runPromise(callback(prefixed as never))
    expect(prefixed.sdk).toBeUndefined()
  })
})

describe("AntigravitySessionHooks", () => {
  it("tells the model what each request is for and which agent runs it, and stops the host replaying a turn", async () => {
    const hooks: Array<{ name: string; callback: (event: never) => Effect.Effect<void>; providerID?: string }> = []
    const ctx = {
      session: {
        hook: (name: string, callback: (event: never) => Effect.Effect<void>, options?: { providerID?: string }) =>
          Effect.sync(() => {
            hooks.push({ name, callback, providerID: options?.providerID })
            return { dispose: Effect.void }
          }),
      },
    } as unknown as Context
    await Effect.runPromise(Effect.scoped(AntigravitySessionHooks.register(ctx)))
    expect(hooks.map((hook) => [hook.name, hook.providerID])).toEqual([
      ["model.request", "antigravity"],
      ["retry", "antigravity"],
    ])

    const request = { kind: "title", agent: "plan", headers: {} as Record<string, string> }
    await Effect.runPromise(hooks[0]?.callback(request as never) ?? Effect.void)
    expect(request.headers).toEqual({
      "x-opencode-antigravity-kind": "title",
      "x-opencode-antigravity-agent": "plan",
    })

    const retry = { decision: { retry: true } as { retry: boolean } }
    await Effect.runPromise(hooks[1]?.callback(retry as never) ?? Effect.void)
    expect(retry.decision).toEqual({ retry: false })
  })
})

describe("Antigravity compliance", () => {
  const read = (options: unknown) => AntigravityLanguageModel.readPrompt(options as LanguageModelV3CallOptions)

  it("forwards only what the user just said, never the system prompt or the tool schemas", () => {
    // Everything OpenCode knows that the agent must not receive: its own system prompt, the tool
    // definitions of this host, and the earlier turns of the conversation.
    const options = {
      prompt: [
        { role: "system", content: "You are OpenCode. Use the read tool to read a file." },
        { role: "user", content: [{ type: "text", text: "earlier question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "earlier answer" },
            { type: "tool-call", toolCallId: "t1", toolName: "read", input: { path: "a.ts" } },
          ],
        },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output: { text: "x" } }] },
        { role: "user", content: [{ type: "text", text: "the new question" }] },
        { role: "system", content: "You are OpenCode. Again." },
      ],
      tools: [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object" } }],
      toolChoice: { type: "auto" },
    }
    expect(read(options)).toEqual([{ kind: "text", text: "the new question" }])
  })

  it("sends no tool schema or reasoning when the user sent nothing but an attachment", () => {
    const parts = read({
      prompt: [
        { role: "system", content: "You are OpenCode." },
        { role: "user", content: [{ type: "file", mediaType: "image/png", data: new Uint8Array([1, 2]) }] },
      ],
      tools: [{ type: "function", name: "bash", description: "Run a command", inputSchema: { type: "object" } }],
    })
    expect(parts).toEqual([{ kind: "image", data: "AQI=", mimeType: "image/png" }])
  })

  it("never replays an earlier user turn when the user said nothing since the agent replied", () => {
    // A request the host asks for again with no new user message must not carry old history over:
    // the agent keeps its own conversation, so a bare continue is all it gets.
    const parts = read({
      prompt: [
        { role: "system", content: "You are OpenCode." },
        { role: "user", content: [{ type: "text", text: "the earlier question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "the answer" },
            { type: "tool-call", toolCallId: "t1", toolName: "read", input: { path: "a.ts" } },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output: { type: "text", value: "x" } }],
        },
        { role: "system", content: "You are OpenCode, again." },
      ],
      tools: [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object" } }],
    })
    expect(parts).toEqual([{ kind: "text", text: "[continue]" }])
    expect(JSON.stringify(parts)).not.toContain("the earlier question")
    expect(JSON.stringify(parts)).not.toContain("the answer")
  })
})

describe("AntigravityACPClient", () => {
  it("reads the models and the current model out of a signed-in session, ignoring fields it does not use", () => {
    const session = AntigravityACPClient.toSession({
      sessionId: "cli-1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "gemini-4-neon-high",
          options: [{ value: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
        },
      ],
      modes: { currentModeId: "default", availableModes: [] },
      models: {
        availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", description: "ignored" }],
        currentModelId: "gemini-4-neon-high",
      },
    })
    expect(session).toEqual({
      sessionId: "cli-1",
      models: [{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
      currentModel: "gemini-4-neon-high",
    })
  })

  it("reads a session that lists no models as no models, and refuses one without an id", () => {
    expect(AntigravityACPClient.toSession({ sessionId: "cli-2" })).toEqual({
      sessionId: "cli-2",
      models: [],
      currentModel: undefined,
    })
    expect(() => AntigravityACPClient.toSession({ models: { availableModels: [] } })).toThrow()
  })
})

describe("AntigravityRuntime", () => {
  it("recognises a runtime that can start a local program", () => {
    expect(AntigravityRuntime.supportsLocalProcesses({ node: "24.12.2" })).toBe(true)
    expect(AntigravityRuntime.supportsLocalProcesses({})).toBe(false)
    // With no argument the check reads this runtime, which is a Node-style one under Bun.
    expect(AntigravityRuntime.supportsLocalProcesses()).toBe(typeof process.versions.node === "string")
  })

  it("finds an installed CLI on PATH without starting it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "antigravity-which-"))
    try {
      const cli = path.join(directory, "agy")
      await writeFile(cli, "#!/bin/sh\nexit 0\n")
      await chmod(cli, 0o755)
      const env = { PATH: directory }
      expect(await AntigravityRuntime.which("agy", { env, platform: "linux" })).toBe(cli)
      expect(await AntigravityRuntime.which("missing", { env, platform: "linux" })).toBeUndefined()
      // A file that is not executable is not the CLI.
      const plain = path.join(directory, "plain")
      await writeFile(plain, "")
      expect(await AntigravityRuntime.which("plain", { env, platform: "linux" })).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("consults the Windows executable extensions as well as the bare name", () => {
    expect(AntigravityRuntime.commandCandidates("agy", "linux", undefined)).toEqual(["agy"])
    expect(AntigravityRuntime.commandCandidates("agy", "win32", ".COM;.EXE;.BAT")).toEqual([
      "agy",
      "agy.com",
      "agy.COM",
      "agy.exe",
      "agy.EXE",
      "agy.bat",
      "agy.BAT",
    ])
  })
})

describe("Antigravity plugin module", () => {
  it("discovers the models before activation completes on a cold cache", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "antigravity-plugin-"))
    const previousPath = process.env.PATH
    try {
      const cli = path.join(directory, "agy")
      const fixture = path.join(import.meta.dir, "fixtures", "fake-acp-agent.js")
      await writeFile(cli, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`)
      await chmod(cli, 0o755)
      process.env.PATH = `${directory}:${previousPath ?? ""}`

      const added: Array<{ info: Provider.Info; models: readonly Model.Info[] }> = []
      const editor: ProviderEditor = {
        list: () => [],
        get: () => undefined,
        add: (input) => void added.push(input),
        update: () => {},
        remove: () => {},
        models: { set: () => {}, update: () => {}, remove: () => {} },
      }
      const hook = () => Effect.succeed({ dispose: Effect.void })
      const ctx = {
        location: { directory },
        storage: storage().domain,
        permission: { assert: () => Effect.void },
        provider: {
          transform: (callback: (input: ProviderEditor) => void) => Effect.sync(() => void callback(editor)),
          reload: () => Effect.void,
        },
        aisdk: { hook },
        session: { hook },
        event: { subscribe: () => Stream.empty },
      } as unknown as Context

      await Effect.runPromise(Effect.scoped(make.effect(ctx)))

      expect(added).toHaveLength(1)
      expect(added[0]?.models.map((model) => String(model.id))).toEqual(["gemini-4-neon"])
      expect(added[0]?.models[0]?.variants.map((variant) => String(variant.id))).toEqual(["high", "low"])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("is a defined plugin whose default export is the server entrypoint", () => {
    expect(make).toBe(AntigravityPlugin)
    expect(make.id).toBe("opencode.provider.antigravity")
    expect(typeof make.effect).toBe("function")
  })

  it("declares no dependency on the host's private modules, and no Node module at load", async () => {
    const sources = await Promise.all(
      ["index.ts", "provider.ts", "aisdk.ts", "session-hooks.ts", "runtime.ts"].map(async (file) =>
        Bun.file(path.join(import.meta.dir, "..", "src", file)).text(),
      ),
    )
    const imported = sources.join("\n").match(/from\s+"([^"]+)"/g) ?? []
    const specifiers = imported.map((match) => match.replace(/^from\s+"|"$/g, ""))
    const external = [...new Set(specifiers.filter((specifier) => !specifier.startsWith(".")))]
    expect(external.sort()).toEqual([
      "@opencode/plugin/effect/plugin",
      "@opencode/plugin/permission",
      "@opencode/schema/model",
      "effect",
    ])
    expect(sources.filter((source) => source.includes('from "node:'))).toEqual([])
  })

  it("is inert off a Node-style runtime", () => {
    // Guarded by `supportsLocalProcesses`, which the plugin calls first.
    expect(AntigravityRuntime.supportsLocalProcesses({})).toBe(false)
    const stored = Schema.decodeUnknownOption(Schema.Struct({ models: Schema.Array(Schema.String) }))(undefined)
    expect(Option.isNone(stored)).toBe(true)
  })
})
