// A stand-in for `agy acp`, meant to be spawned as a child process by the ACP client tests.
//
// It is the agent side of ACP over newline-delimited JSON-RPC on stdio, built from the SDK's own
// server connection, and it answers every turn with the same script so a test can assert the exact
// stream the client translates. Nothing here touches the network, a real credential, or another
// process.
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"
import { Readable, Writable } from "node:stream"

// The fake agent advertises image support by default; a test can turn it off to check the client's
// fallback for an agent that accepts text only.
const images = process.env.FAKE_ACP_IMAGES !== "0"

const sessions = new Map()
let opened = 0

const text = (value) => ({ type: "text", text: value })

/** The prompt as the agent saw it, without depending on the order a JSON object is written in. */
const describe = (part) =>
  part.type === "text" ? `text(${part.text})` : `${part.type}(${part.mimeType},${part.data ?? ""})`

const models = {
  availableModels: [
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  ],
  currentModelId: "gemini-4-neon-high",
}

const resumedModels = {
  availableModels: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" }],
  currentModelId: "claude-sonnet-4-6",
}

const agent = (connection) => ({
  initialize: async () => ({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: images, audio: false, embeddedContext: false },
    },
    agentInfo: { name: "Fake Antigravity", version: "0.0.1" },
    authMethods: [],
  }),

  newSession: async (params) => {
    opened += 1
    const sessionId = `fake-${opened}`
    sessions.set(sessionId, { cwd: params.cwd, modelId: params.models?.currentModelId ?? models.currentModelId })
    return { sessionId, models }
  },

  resumeSession: async (params) => {
    sessions.set(params.sessionId, { cwd: params.cwd, modelId: resumedModels.currentModelId })
    return { sessionId: params.sessionId, models: resumedModels }
  },

  closeSession: async (params) => {
    if (!sessions.delete(params.sessionId)) throw new Error(`no session ${params.sessionId}`)
    return {}
  },

  cancel: async () => {},

  // `session/set_model` is the CLI's own extension, so it arrives here rather than as a spec method.
  extMethod: async (method, params) => {
    if (method === "session/set_model") {
      const session = sessions.get(params.sessionId)
      if (!session) throw new Error(`no session ${params.sessionId}`)
      session.modelId = params.modelId
      return {}
    }
    throw new Error(`unsupported method ${method}`)
  },

  prompt: async (params) => {
    const session = sessions.get(params.sessionId)
    if (!session) throw new Error(`no session ${params.sessionId}`)
    const update = (value) => connection.sessionUpdate({ sessionId: params.sessionId, update: value })

    await update({
      sessionUpdate: "agent_message_chunk",
      content: text(`prompt: ${params.prompt.map(describe).join(" ")}`),
    })
    await update({ sessionUpdate: "agent_thought_chunk", content: text("thinking") })
    await update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      name: "read_file",
      title: "Read a.ts",
      kind: "read",
      status: "pending",
      rawInput: { Path: "/repo/a.ts" },
    })
    await update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" })
    await update({ sessionUpdate: "usage_update", used: 1234, size: 1048576 })
    await update({
      sessionUpdate: "agent_message_chunk",
      content: text(`session: ${params.sessionId} model: ${session.modelId}`),
    })

    const permission = await connection.requestPermission({
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: "call-2",
        name: "write_file",
        title: "Write a.ts",
        kind: "edit",
        status: "pending",
        locations: [{ path: "/repo/a.ts" }],
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    })
    await update({ sessionUpdate: "agent_message_chunk", content: text(`permission: ${JSON.stringify(permission.outcome)}`) })

    return {
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        thoughtTokens: 5,
        cachedReadTokens: 50,
        cachedWriteTokens: 0,
        totalTokens: 175,
      },
    }
  },
})

const connection = new AgentSideConnection(
  agent,
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
)

connection.signal.addEventListener("abort", () => process.exit(0))
