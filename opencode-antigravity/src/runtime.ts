export * as AntigravityRuntime from "./runtime.js"

/** The part of `process.versions` that says whether local programs can be started. */
export interface Versions {
  readonly node?: string
}

/**
 * Whether this runtime can start the Antigravity CLI.
 *
 * The CLI is a local program spoken to over stdio, so the plugin skips itself where there is no
 * Node-style `process` to spawn one from. The check reads `process.versions` instead of importing a
 * Node builtin, so the check itself runs on any runtime, and the plugin's entry library imports no
 * Node module at all.
 */
export function supportsLocalProcesses(
  versions: Versions | undefined = typeof process === "undefined" ? undefined : process.versions,
): boolean {
  return typeof versions?.node === "string"
}

export interface WhichOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
}

/**
 * Finds a program the way `which` does, without starting it.
 *
 * The plugin asks only whether the CLI is installed, to decide whether to list its models at
 * startup, so a machine without it starts silently. Node's file system is loaded on use, so a
 * runtime without it never loads it.
 */
export async function which(command: string, options: WhichOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const separator = platform === "win32" ? "\\" : "/"
  for (const directory of (env.PATH ?? "").split(platform === "win32" ? ";" : ":")) {
    if (directory.length === 0) continue
    for (const candidate of commandCandidates(command, platform, env.PATHEXT)) {
      const file = directory.endsWith(separator) ? `${directory}${candidate}` : `${directory}${separator}${candidate}`
      if (await executable(file)) return file
    }
  }
  return undefined
}

/**
 * The file names a command may have inside one directory: its own name, and on Windows the
 * executable extensions `PATHEXT` lists, in the lowercase spelling a program is usually installed as.
 */
export function commandCandidates(command: string, platform: NodeJS.Platform, pathExt: string | undefined): string[] {
  if (platform !== "win32") return [command]
  const extensions = (pathExt ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => extension.length > 0)
  const names = extensions.flatMap((extension) => [`${command}${extension.toLowerCase()}`, `${command}${extension}`])
  // The bare name is consulted too, since `PATHEXT` may not cover the file a user has.
  return [...new Set([command, ...names])]
}

async function executable(file: string): Promise<boolean> {
  const { access, constants } = await import("node:fs/promises")
  return access(file, constants.X_OK).then(
    () => true,
    () => false,
  )
}
