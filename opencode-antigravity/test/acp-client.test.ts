import { describe, expect, it } from "bun:test"
import path from "node:path"
import type { AntigravityACP } from "../src/antigravity/acp.js"
import { AntigravityACPClient } from "../src/antigravity/acp-client.js"

// A real child process speaking ACP over newline-delimited JSON-RPC on stdio, standing in for the
// CLI. These tests exercise the client itself: spawning, the SDK connection, the session methods and
// the translation of the agent's updates.
const fixture = path.join(import.meta.dir, "fixtures", "fake-acp-agent.js")

const start = (options: AntigravityACP.Options = {}) =>
  AntigravityACPClient.Client.start({
    command: process.execPath,
    args: [fixture],
    clientInfo: { name: "opencode-test", version: "1.0.0" },
    ...options,
  })

const stop = async (client: AntigravityACPClient.Client) => {
  await client.close()
  await client.closed
}

describe("AntigravityACPClient", () => {
  it("spawns the CLI, reads what it advertises and streams its turn", async () => {
    const client = await start()
    try {
      expect(client.agent).toEqual({ name: "Fake Antigravity", version: "0.0.1" })

      const session = await client.newSession("/repo")
      expect(session).toEqual({
        sessionId: "fake-1",
        models: [
          { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        ],
        currentModel: "gemini-4-neon-high",
      })

      await client.setModel(session.sessionId, "gemini-4-neon-low")

      const updates: AntigravityACP.Update[] = []
      const turn = await client.prompt(
        session.sessionId,
        [
          { kind: "text", text: "hi" },
          { kind: "image", data: "AQI=", mimeType: "image/png" },
        ],
        (update) => updates.push(update),
      )

      expect(updates).toEqual([
        // The image reaches the agent because it advertised `promptCapabilities.image`.
        { kind: "message", text: "prompt: text(hi) image(image/png,AQI=)" },
        { kind: "thought", text: "thinking" },
        {
          kind: "tool-call",
          call: {
            toolCallId: "call-1",
            toolName: "read_file",
            args: { Path: "/repo/a.ts" },
            status: "pending",
            title: "Read a.ts",
          },
        },
        {
          kind: "tool-call-update",
          call: { toolCallId: "call-1", toolName: undefined, args: undefined, status: "completed", title: undefined },
        },
        // The model switch reached the agent before the turn ran.
        { kind: "message", text: "session: fake-1 model: gemini-4-neon-low" },
        // No permission handler was given, so the request was refused outright.
        { kind: "message", text: 'permission: {"outcome":"selected","optionId":"reject"}' },
      ])
      expect(turn).toEqual({
        stopReason: "end_turn",
        usage: { input: 100, output: 20, thought: 5, cacheRead: 50, cacheWrite: 0, total: 175 },
        context: 1234,
        contextWindow: 1_048_576,
      })
    } finally {
      await stop(client)
    }
  })

  it("sends an image as a note when the agent does not advertise image support", async () => {
    process.env.FAKE_ACP_IMAGES = "0"
    const client = await start()
    try {
      const session = await client.newSession("/repo")
      const updates: AntigravityACP.Update[] = []
      await client.prompt(session.sessionId, [{ kind: "image", data: "AQI=", mimeType: "image/png" }], (update) =>
        updates.push(update),
      )
      expect(updates[0]).toEqual({
        kind: "message",
        text: "prompt: text([an image was attached, but this agent does not accept images])",
      })
    } finally {
      await stop(client)
      delete process.env.FAKE_ACP_IMAGES
    }
  })

  it("passes the agent's permission request to the handler it was given", async () => {
    const requests: Parameters<NonNullable<AntigravityACP.Options["permission"]>>[0][] = []
    const client = await start({
      permission: (request) => {
        requests.push(request)
        return { outcome: { outcome: "selected", optionId: "allow" } }
      },
    })
    try {
      const session = await client.newSession("/repo")
      const updates: AntigravityACP.Update[] = []
      await client.prompt(session.sessionId, [{ kind: "text", text: "run" }], (update) => updates.push(update))

      expect(requests.length).toBe(1)
      expect(requests[0]?.toolCall).toMatchObject({ title: "Write a.ts", kind: "edit" })
      expect(requests[0]?.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"])
      expect(updates.at(-1)).toEqual({ kind: "message", text: 'permission: {"outcome":"selected","optionId":"allow"}' })
    } finally {
      await stop(client)
    }
  })

  it("resumes a session, closes it and stops the CLI", async () => {
    const client = await start()
    const session = await client.resume("fake-session-1", "/repo")
    expect(session).toEqual({
      sessionId: "fake-session-1",
      models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" }],
      currentModel: "claude-sonnet-4-6",
    })
    await client.closeSession("fake-session-1")
    await stop(client)
  })
})
