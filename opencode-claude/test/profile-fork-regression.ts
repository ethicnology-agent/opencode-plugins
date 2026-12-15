/**
 * Persistent forks must read and write the selected Claude account's transcript,
 * not the OpenCode server's default Claude profile.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "opencode-claude-profile-fork-"));
const originalProfile = process.env.CLAUDE_CONFIG_DIR;
const defaultProfile = join(root, "default");
const profiles = [defaultProfile, join(root, "a"), join(root, "b")];
const session = randomUUID();
const leaf = randomUUID();
const project = (profile: string) => join(profile, "projects", "fixture");
const source = (profile: string) => join(project(profile), `${session}.jsonl`);

try {
  process.env.CLAUDE_CONFIG_DIR = defaultProfile;
  // The same session UUID in each profile makes an accidental fallback
  // detectable even if the default store also has a resumable transcript.
  for (const [i, profile] of profiles.entries()) {
    mkdirSync(project(profile), { recursive: true });
    writeFileSync(source(profile), JSON.stringify({
      type: "user", uuid: leaf, parentUuid: null, sessionId: session,
      isSidechain: false, timestamp: "2026-01-01T00:00:00.000Z",
      cwd: root, message: { role: "user", content: `fixture-profile-${i}` },
    }) + "\n");
  }

  const { forkClaudeSession } = await import("../src/query.ts");
  const forks = await Promise.all(profiles.slice(1).map((profile) =>
    forkClaudeSession(session, leaf, profile),
  ));
  assert.equal(process.env.CLAUDE_CONFIG_DIR, defaultProfile, "the parent profile did not change");
  assert.deepEqual(readdirSync(project(defaultProfile)), [`${session}.jsonl`], "no fork was written to the default profile");
  assert.notEqual(forks[0], forks[1]);
  for (const [i, fork] of forks.entries()) {
    const file = join(project(profiles[i + 1]!), `${fork}.jsonl`);
    const transcript = readFileSync(file, "utf8");
    assert.match(transcript, new RegExp(`fixture-profile-${i + 1}`));
    assert.doesNotMatch(transcript, new RegExp(`fixture-profile-(0|${2 - i})`));
  }
  console.log("ok — concurrent Claude forks remain in their selected profiles");
} finally {
  if (originalProfile === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalProfile;
  rmSync(root, { recursive: true });
}
