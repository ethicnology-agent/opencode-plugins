export * as AntigravityProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Model } from "@opencode/schema/model"
import { Effect, Option, Schema } from "effect"
import { AntigravityCatalog } from "./antigravity/catalog.js"

export const ID = AntigravityCatalog.ID
export const PACKAGE = "@opencode/antigravity"
/**
 * How a provider names a language model its package supplies, which the host then builds from its
 * own AI SDK hook: the module specifier the SDK hook answers for, marked as an AI SDK package.
 * The host strips `aisdk:` and hands the rest to the SDK hook.
 */
export const SPECIFIER = `aisdk:${PACKAGE}`

/**
 * The model list is kept between starts, so opencode can list the models
 * without running the CLI.
 */
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.String,
  variants: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String, name: Schema.String })),
  contextWindow: Schema.optionalKey(Schema.Number),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) })
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

// Until the CLI reports a model's context window in a usage update, borrow limits from the
// provider catalog that defines the same model ID.
const LIMIT_SOURCES: Partial<Record<string, readonly string[]>> = {
  gemini: ["google", "opencode"],
  claude: ["anthropic", "opencode"],
  gpt: ["openai", "opencode"],
}

/**
 * The models come from the account, so a model Google adds shows up without a
 * change here. Transforms are replayed on every reload, so this one reads the
 * current list instead of capturing it.
 */
export const register = Effect.fn("AntigravityProvider.register")(function* (
  ctx: Context,
  groups: () => readonly AntigravityCatalog.Group[],
) {
  yield* ctx.provider.transform((editor) => {
    if (editor.get(ID)) return
    const reference = (group: AntigravityCatalog.Group): Model.Info["limit"] | undefined => {
      const modelID = group.id
      const sources = LIMIT_SOURCES[group.family] ?? ["opencode"]
      return sources.map((source) => editor.get(source)?.models.get(modelID)?.limit).find((limit) => limit !== undefined)
    }
    editor.add({
      info: {
        id: ID,
        name: "Google Antigravity",
        activation: "auto",
        package: SPECIFIER,
      },
      models: groups().map((group) => AntigravityCatalog.toModel(group, reference(group))),
    })
  })
})

export const cached = Effect.fn("AntigravityProvider.cached")(function* (ctx: Context) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  return Option.getOrElse(saved, (): Catalog => ({ models: [] })).models
})

export const remember = Effect.fn("AntigravityProvider.remember")(function* (
  ctx: Context,
  groups: readonly AntigravityCatalog.Group[],
) {
  const catalog: Catalog = {
    models: groups.map((group) => ({
      id: group.id,
      name: group.name,
      family: group.family,
      variants: group.variants.map((variant) => ({
        id: variant.id,
        slug: variant.slug,
        name: variant.name,
      })),
      ...(group.contextWindow === undefined ? {} : { contextWindow: group.contextWindow }),
    })),
  }
  yield* ctx.storage.set(CATALOG_KEY, catalog)
})

export const groups = (models: readonly CatalogModel[]): AntigravityCatalog.Group[] =>
  models.map((model) => ({
    id: model.id,
    name: model.name,
    family: model.family,
    variants: model.variants.map((variant) => ({
      id: variant.id,
      slug: variant.slug,
      name: variant.name,
    })),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  }))
