import { define } from "@opencode/plugin/effect/plugin"
import type { AssertInput } from "@opencode/plugin/permission"
import { Effect, Exit, Stream } from "effect"
import { AntigravityAISDK } from "./aisdk.js"
import { AntigravitySession } from "./antigravity/session.js"
import { AntigravityProvider } from "./provider.js"
import { supportsLocalProcesses, which } from "./runtime.js"
import { AntigravitySessionHooks } from "./session-hooks.js"

export const ID = "opencode.provider.antigravity"

export const make = define({
  id: ID,
  effect: Effect.fn("Antigravity.Plugin")(function* (ctx) {
    // The Antigravity CLI runs locally, so skip it where this runtime cannot start local programs.
    if (!supportsLocalProcesses()) return

    const context = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(context)
    const known = AntigravityProvider.groups(yield* AntigravityProvider.cached(ctx))
    const session = AntigravitySession.make({
      directory: ctx.location.directory,
      initial: known,
      assert: (check) =>
        run(Effect.exit(ctx.permission.assert(check as AssertInput))).then(Exit.isSuccess, () => false),
      onModels: (groups) =>
        void run(
          Effect.gen(function* () {
            yield* AntigravityProvider.remember(ctx, groups)
            yield* ctx.provider.reload()
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("Antigravity: could not update the models", cause))),
        ),
      store: {
        get: (sessionID) =>
          run(ctx.storage.get(conversationKey(sessionID))).then((saved) =>
            typeof saved === "string" ? saved : undefined,
          ),
        set: (sessionID, conversationID) => run(ctx.storage.set(conversationKey(sessionID), conversationID)),
        remove: (sessionID) => run(ctx.storage.remove(conversationKey(sessionID))),
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => session.close()))

    // OpenCode selects a session's model only after every plugin's effect has returned. Discover the
    // models before registering the provider, rather than letting a background refresh lose that race.
    // A failed discovery keeps the remembered catalog, and a released refresh never leaves the CLI running.
    const installed = yield* Effect.promise(() => which("agy").catch(() => undefined))
    if (installed !== undefined) {
      yield* Effect.tryPromise(() => session.refresh({ release: true })).pipe(
        Effect.catch((error) => Effect.logWarning("Antigravity: could not list the models", error)),
      )
    }

    yield* AntigravityProvider.register(ctx, session.groups)
    yield* AntigravityAISDK.register(ctx, session)
    yield* AntigravitySessionHooks.register(ctx)
    yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
      Stream.runForEach((event) => Effect.promise(() => session.remove(event.data.sessionID))),
      Effect.forkScoped({ startImmediately: true }),
    )
    // The agent runs its own tools, so a turn has no step boundary where OpenCode could deliver a steer.
    yield* ctx.event.subscribe({ types: ["session.inbox.enqueued"] }).pipe(
      Stream.runForEach((event) => {
        const item = event.data.item
        if (item.type !== "user" || item.delivery !== "steer") return Effect.void
        return Effect.promise(() => session.steer(event.data.sessionID, item.payload.text))
      }),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

export const AntigravityPlugin = make

export default make

const conversationKey = (sessionID: string) => `sessions/${sessionID}`
