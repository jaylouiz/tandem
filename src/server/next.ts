// Tandem Next (#52): the sprint test build. `npm run next` (CLI: `next-cli.ts`) builds the integration branch `next`
// in a worktree of its own, copies the build into a release folder and runs it as the launchd agent
// `dev.tandem.next` on port 4318 with its own TANDEM_HOME, beside the real Tandem (`dev.tandem.server`, 4317),
// which it never touches. Every side effect is injected (`NextDeps`), so the order, the guards and the persisted
// state are unit tested (`next.test.ts`). Reference: kan-do's `scripts/next-install/core.mjs` (kan-do#954).
//
// Persisted state, under the cache folder `~/Library/Caches/tandem-next`:
// - `state.json` `{ build, lastSha }`: the last build that answered on the port; written only then. Unreadable reads
//   as "no build yet".
// - `deps-lock-hash`: the lockfile hash `worktree/node_modules` was installed from; removed before `npm ci`, written
//   right after it succeeds.
// - `lock` (`<pid> <start ms>`) while a build runs, `pending` when a call during a build asks for one more.
// - `worktree/` (detached worktree of this repository), `app/` (the release copy launchd runs), `builds/<N>.md`, `logs/`.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { renderAgentPlist } from "./launchd.ts";

export const NEXT_LABEL = "dev.tandem.next";
export const NEXT_PORT = "4318";
export const NEXT_URL = `http://127.0.0.1:${NEXT_PORT}`;
export const DEFAULT_REF = "origin/next";
/** What the first build compares against: the sprint's work is what `next` has and `main` has not. */
export const BASE_REF = "origin/main";
/** No build runs this long: an older lock is stale whatever its PID says (reboot, kill, PID reuse). */
export const MAX_LOCK_AGE_MS = 3 * 60 * 60 * 1000;
/** How many PR titles the notification names; the report lists all. */
const NOTIFY_TITLES = 3;
/** Bounded wait for the restarted server to answer with the new build. */
const PROBE_POLLS = 40;
const PROBE_POLL_MS = 500;
/** launchd's teardown after a bootout, and bootstrap attempts while it lingers */
const TEARDOWN_POLLS = 40;
const TEARDOWN_POLL_MS = 250;
const BOOTSTRAP_TRIES = 5;
const BOOTSTRAP_RETRY_MS = 1000;

export class NextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NextError";
  }
}

export interface NextOpts {
  dryRun: boolean;
  foreground: boolean;
  worker: boolean;
  stop: boolean;
  ref: string;
}

export function parseArgs(argv: string[]): NextOpts {
  const opts: NextOpts = { dryRun: false, foreground: false, worker: false, stop: false, ref: DEFAULT_REF };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--foreground") opts.foreground = true;
    else if (arg === "--worker") opts.worker = true;
    else if (arg === "--stop") opts.stop = true;
    else if (arg === "--ref" || arg.startsWith("--ref=")) {
      const ref = arg === "--ref" ? argv[++i] : arg.slice("--ref=".length);
      if (!ref || ref.startsWith("-")) throw new NextError("--ref needs a ref, e.g. --ref origin/next");
      opts.ref = ref;
    } else throw new NextError(`unknown argument ${arg} (known: --dry-run, --foreground, --ref <ref>, --stop)`);
  }
  return opts;
}

/** Every path the command uses, from the home folder. */
export function nextPaths(home: string) {
  const cache = join(home, "Library", "Caches", "tandem-next");
  const tandemHome = join(home, ".tandem-next");
  return {
    cache,
    worktree: join(cache, "worktree"),
    app: join(cache, "app"),
    appNew: join(cache, "app.new"),
    appPrev: join(cache, "app.prev"),
    state: join(cache, "state.json"),
    deps: join(cache, "deps-lock-hash"),
    lock: join(cache, "lock"),
    pending: join(cache, "pending"),
    builds: join(cache, "builds"),
    logs: join(cache, "logs"),
    tandemHome,
    serverLog: join(tandemHome, "server.log"),
    seedFrom: join(home, ".tandem", "state.json"),
    seedTo: join(tandemHome, "state.json"),
    plist: join(home, "Library", "LaunchAgents", `${NEXT_LABEL}.plist`),
  };
}

export interface NextState {
  build: number;
  lastSha: string | null;
}

/** Missing or unreadable is "no build yet"; a field of the wrong type reads as absent. */
export function parseState(text: string | null): NextState {
  const empty: NextState = { build: 0, lastSha: null };
  if (text == null) return empty;
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object") return empty;
    const r = raw as Record<string, unknown>;
    return {
      build: Number.isInteger(r.build) && (r.build as number) > 0 ? (r.build as number) : 0,
      lastSha: typeof r.lastSha === "string" && /^[0-9a-f]{40}$/.test(r.lastSha) ? r.lastSha : null,
    };
  } catch {
    return empty;
  }
}

export interface Pr {
  number: number;
  subject: string;
  /** matched as `title (#N)`: a squash merge, or a direct commit naming its issue (Tandem's commit style); only a PR
   * that `gh` finds counts */
  squash: boolean;
}

/**
 * PRs in a first-parent log (`<sha>\t<subject>` lines, newest first), oldest first: merge commits
 * (`Merge pull request #N from …`) and squash merges (`title (#N)`). Other commits are skipped.
 */
export function prsFromLog(log: string): Pr[] {
  const seen = new Set<number>();
  const prs: Pr[] = [];
  for (const line of log.split("\n").reverse()) {
    const subject = line.split("\t").slice(1).join("\t").trim();
    if (!subject) continue;
    const merge = /^Merge pull request #(\d+)\b/.exec(subject);
    const match = merge ?? /\(#(\d+)\)\s*$/.exec(subject);
    if (!match) continue;
    const number = Number(match[1]);
    if (seen.has(number)) continue;
    seen.add(number);
    prs.push({ number, subject, squash: !merge });
  }
  return prs;
}

/** The lines under a PR body's `## Try this` heading (the sprint PR convention), without their list marker. */
export function tryLines(body: string | null | undefined): string[] {
  if (!body) return [];
  const out: string[] = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (/^#{1,6}\s/.test(line)) {
      inside = /^#{1,6}\s+Try this\s*$/i.test(line.trim());
      continue;
    }
    if (!inside) continue;
    const text = line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim();
    if (text) out.push(text);
  }
  return out;
}

/** The first line of a build log that names an error (tsc, Vite, npm, git, Node), else its last non-empty line. */
export function firstErrorLine(log: string): string {
  const lines = log
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // Vite names the error on the line after "error during build:"
  const vite = lines.findIndex((l) => /^error during build:?$/i.test(l));
  if (vite >= 0 && lines[vite + 1]) return lines[vite + 1]!;
  const hit = lines.find((l) => /\berror TS\d+:|^error(\[[A-Z0-9]+\])?:|^Error:|^ERROR\b|npm ERR!|^npm error\b|^fatal:|^\S*Error:|^Bootstrap failed:/.test(l));
  return hit ?? lines.at(-1) ?? "no output";
}

export interface DescribedPr {
  number: number;
  title: string;
  tries: string[];
}

/** The build report: what came in since the last build and what to try. */
export function report({ build, sha, ref, since, prs }: { build: number; sha: string; ref: string; since: string; prs: DescribedPr[] }): string {
  const head = [`# Tandem Next build ${build}`, "", `\`${ref}\` at ${sha.slice(0, 12)}, ${prs.length} PR${prs.length === 1 ? "" : "s"} since ${since}. Open ${NEXT_URL}`, ""];
  if (!prs.length) return [...head, "No merged PR since the last build.", ""].join("\n");
  const lines = prs.flatMap((pr) => [`## #${pr.number} ${pr.title}`, ...(pr.tries.length ? pr.tries.map((t) => `- Try: ${t}`) : [`- Try: ${pr.title}`]), ""]);
  return [...head, ...lines].join("\n");
}

/** Title and text of the build notification. */
export function notification({ build, prs }: { build: number; prs: { title: string }[] }): { title: string; body: string } {
  const title = `Tandem Next build ${build} ready`;
  if (!prs.length) return { title, body: "No new PR since the last build." };
  const names = prs
    .slice(0, NOTIFY_TITLES)
    .map((p) => p.title)
    .join("; ");
  const more = prs.length > NOTIFY_TITLES ? ` and ${prs.length - NOTIFY_TITLES} more` : "";
  return { title, body: `${prs.length} PR${prs.length === 1 ? "" : "s"}: ${names}${more}` };
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export interface RunOpts {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export interface NextDeps {
  home: string;
  /** the main checkout of this repository (git and gh run there, never in the calling worktree) */
  repo: string;
  env: NodeJS.ProcessEnv;
  pid: number;
  uid: number;
  /** absolute node binary for the launch agent */
  node: string;
  logPath?: string;
  /** resolves stdout; rejects with an Error carrying `output` (stdout + stderr) */
  run(cmd: string, args: string[], opts: RunOpts): Promise<string>;
  exists(path: string): boolean;
  /** null when missing or unreadable */
  read(path: string): string | null;
  write(path: string, text: string): void;
  /** creates `path` with `text` only when it does not exist; false when it does */
  createExclusive(path: string, text: string): boolean;
  mkdir(path: string): void;
  remove(path: string): void;
  rename(from: string, to: string): void;
  isAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  notify(note: { title: string; body: string; url: string; group: string }): Promise<void>;
  /** GET /api/version on the port: its `build` (null when absent), or undefined when nothing answers */
  probe(port: string): Promise<{ build: number | null } | undefined>;
}

const domain = (d: NextDeps) => `gui/${d.uid}`;
const agent = (d: NextDeps) => `${domain(d)}/${NEXT_LABEL}`;
/** Every launchctl call of this module goes through here and names only `dev.tandem.next` (or its plist). */
const launchctl = (d: NextDeps, verb: "print" | "bootout" | "bootstrap") =>
  d.run("launchctl", verb === "bootstrap" ? [verb, domain(d), nextPaths(d.home).plist] : [verb, agent(d)], { cwd: d.home, env: d.env });
const loaded = (d: NextDeps) => launchctl(d, "print").then(
  () => true,
  () => false,
);

/** The launch agent's environment: Next's own home and port, the build number, no server notifications. */
export function agentEnv(d: Pick<NextDeps, "home" | "env">, build: number): Record<string, string> {
  const path = [...new Set((d.env.PATH ?? "").split(":").filter(Boolean))].join(":");
  return { PATH: path, TANDEM_PORT: NEXT_PORT, TANDEM_HOME: nextPaths(d.home).tandemHome, TANDEM_INSTANCE: "next", TANDEM_NEXT_BUILD: String(build), TANDEM_NOTIFY: "0" };
}

export function renderNextPlist(d: Pick<NextDeps, "home" | "env" | "node">, build: number): string {
  const p = nextPaths(d.home);
  return renderAgentPlist({ label: NEXT_LABEL, node: d.node, main: join(p.app, "dist", "server", "server", "main.js"), workdir: p.app, env: agentEnv(d, build), log: p.serverLog });
}

async function isAncestor(git: (args: string[]) => Promise<string>, ancestor: string, sha: string) {
  try {
    await git(["merge-base", "--is-ancestor", ancestor, sha]);
    return true;
  } catch {
    return false; // not an ancestor (next was recreated), or the commit is gone
  }
}

/** Title and Try lines per PR from `gh`; for a merge commit gh cannot read, the subject stands in; a `(#N)` subject gh
 * does not know as a PR is dropped (an issue number). */
async function describePrs(prs: Pr[], d: NextDeps): Promise<DescribedPr[]> {
  const out: DescribedPr[] = [];
  for (const pr of prs) {
    try {
      const raw = JSON.parse(await d.run("gh", ["pr", "view", String(pr.number), "--json", "title,body"], { cwd: d.repo, env: d.env })) as { title?: string; body?: string };
      out.push({ number: pr.number, title: raw.title || pr.subject, tries: tryLines(raw.body) });
    } catch {
      if (!pr.squash) out.push({ number: pr.number, title: pr.subject, tries: [] });
    }
  }
  return out;
}

/** Restart the agent on the current plist and wait until the port answers with `build`. */
async function restart(d: NextDeps, build: number) {
  const p = nextPaths(d.home);
  d.mkdir(join(d.home, "Library", "LaunchAgents"));
  d.mkdir(p.tandemHome);
  d.write(p.plist, renderNextPlist(d, build));
  if (await loaded(d)) {
    await launchctl(d, "bootout");
    // launchd tears the service down after bootout returns; a bootstrap before that fails with exit 5
    for (let poll = 0; poll < TEARDOWN_POLLS && (await loaded(d)); poll++) await d.sleep(TEARDOWN_POLL_MS);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await launchctl(d, "bootstrap");
      break;
    } catch (e) {
      if (attempt >= BOOTSTRAP_TRIES) throw e;
      await d.sleep(BOOTSTRAP_RETRY_MS);
    }
  }
  for (let poll = 0; poll < PROBE_POLLS; poll++) {
    if ((await d.probe(NEXT_PORT))?.build === build) return;
    await d.sleep(PROBE_POLL_MS);
  }
  throw new NextError(`Tandem Next did not answer on port ${NEXT_PORT} with build ${build}; log: ${p.serverLog}`);
}

export type BuildResult = { build: number; sha: string; prs: DescribedPr[] } | { dryRun: true; plan: string[] };

/** One build, swap and restart. Throws on any failure; the state and, where it can, the running build stay as they were. */
export async function buildOnce(opts: NextOpts, d: NextDeps): Promise<BuildResult> {
  const p = nextPaths(d.home);
  const git = (args: string[], cwd = d.repo) => d.run("git", args, { cwd, env: d.env });
  const state = parseState(d.read(p.state));
  const build = state.build + 1;

  if (!opts.dryRun && opts.ref.startsWith("origin/")) {
    const branches = [...new Set([opts.ref.slice("origin/".length), BASE_REF.slice("origin/".length)])];
    d.log(`fetching ${branches.join(", ")}`);
    await git(["fetch", "origin", ...branches]);
  }
  let sha: string;
  try {
    sha = (await git(["rev-parse", "--verify", "--quiet", `${opts.ref}^{commit}`])).trim();
  } catch {
    throw new NextError(`${opts.ref} does not exist (is the next branch pushed?)`);
  }
  const since = state.lastSha && (await isAncestor(git, state.lastSha, sha)) ? `build ${state.build}` : BASE_REF;
  const range = since === BASE_REF ? `${BASE_REF}..${sha}` : `${state.lastSha}..${sha}`;
  const prs = await describePrs(prsFromLog(await git(["log", "--first-parent", "--format=%H%x09%s", range]).catch(() => "")), d);

  if (opts.dryRun) {
    const plan = [
      `ref ${opts.ref} at ${sha} (no fetch in a dry run)`,
      `worktree ${p.worktree} (${d.exists(p.worktree) ? "checkout --force" : "git worktree add --detach"})`,
      `npm ci: ${d.exists(join(p.worktree, "node_modules")) ? "when package-lock.json changed" : "yes"}`,
      `build: npm run build in ${p.worktree}`,
      `swap: dist, package.json, node_modules into ${p.app}`,
      `seed: ${d.exists(p.seedTo) ? "no (Tandem Next has a state)" : d.exists(p.seedFrom) ? `copy ${p.seedFrom} to ${p.seedTo}` : "no (nothing to copy)"}`,
      `plist: ${p.plist} (${NEXT_LABEL}, port ${NEXT_PORT}, TANDEM_HOME ${p.tandemHome}, build ${build})`,
      `restart: launchctl bootout + bootstrap ${NEXT_LABEL}, wait for ${NEXT_URL}`,
      `notify: Tandem Next build ${build} ready, ${prs.length} PR(s) since ${since}`,
    ];
    for (const line of plan) d.log(`[dry-run] ${line}`);
    return { dryRun: true, plan };
  }

  // Port guard: something else on 4318 would leave the agent in a crash loop
  if (!(await loaded(d)) && (await d.probe(NEXT_PORT)) !== undefined) {
    throw new NextError(`port ${NEXT_PORT} is taken by another process; Tandem Next did not start`);
  }

  // The worktree is this command's own: local changes and untracked files go, ignored caches (node_modules) stay
  if (!d.exists(p.worktree)) {
    d.mkdir(p.cache);
    await git(["worktree", "prune"]); // a purged cache folder leaves the worktree registered
    await git(["worktree", "add", "--detach", p.worktree, sha]);
  } else {
    await git(["checkout", "--detach", "--force", sha], p.worktree);
    await git(["clean", "-fd"], p.worktree);
  }

  const lockHash = sha256(d.read(join(p.worktree, "package-lock.json")) ?? "");
  if (lockHash !== d.read(p.deps)?.trim() || !d.exists(join(p.worktree, "node_modules"))) {
    d.log("npm ci");
    d.remove(p.deps);
    await d.run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: p.worktree, env: d.env });
    d.write(p.deps, `${lockHash}\n`);
  }
  d.log(`building Tandem Next from ${sha.slice(0, 12)}`);
  await d.run("npm", ["run", "build"], { cwd: p.worktree, env: d.env });

  // The release copy: complete before it replaces anything (APFS clones, so node_modules costs no space)
  d.remove(p.appNew);
  try {
    d.mkdir(p.appNew);
    for (const part of ["dist", "package.json", "node_modules"]) await d.run("cp", ["-cR", join(p.worktree, part), join(p.appNew, part)], { cwd: p.cache, env: d.env });
  } catch (e) {
    d.remove(p.appNew);
    throw e;
  }
  d.remove(p.appPrev);
  const hadApp = d.exists(p.app);
  if (hadApp) d.rename(p.app, p.appPrev);
  d.rename(p.appNew, p.app);

  if (!d.exists(p.seedTo) && d.exists(p.seedFrom)) {
    const text = d.read(p.seedFrom); // read-only: ~/.tandem is the real instance's
    if (text !== null) {
      d.mkdir(p.tandemHome);
      d.write(p.seedTo, text);
      d.log(`seeded ${p.seedTo} from ${p.seedFrom}`);
    }
  }

  try {
    await restart(d, build);
  } catch (e) {
    // Put the previous build back, so a failed start leaves Tandem Next as it was
    if (hadApp && state.build > 0) {
      d.remove(p.app);
      d.rename(p.appPrev, p.app);
      await restart(d, state.build).catch((again: unknown) => d.log(`could not restart build ${state.build}: ${again instanceof Error ? again.message : String(again)}`));
    } else {
      // No earlier build to go back to: no agent either, now or (RunAtLoad, KeepAlive) from the next login on
      if (await loaded(d)) await launchctl(d, "bootout").catch(() => "");
      d.remove(p.plist);
    }
    throw e;
  }
  d.remove(p.appPrev);

  d.mkdir(p.builds);
  const text = report({ build, sha, ref: opts.ref, since, prs });
  d.write(join(p.builds, `${build}.md`), text);
  d.write(p.state, `${JSON.stringify({ build, lastSha: sha }, null, 2)}\n`);
  d.log(text);
  d.log(`report: ${join(p.builds, `${build}.md`)}`);
  const note = notification({ build, prs });
  await d.notify({ ...note, url: NEXT_URL, group: "tandem-next" }).catch(() => {});
  return { build, sha, prs };
}

/** `--stop`: boots out `dev.tandem.next` and removes its plist; Tandem Next's home and the cache stay. */
export async function stop(opts: Pick<NextOpts, "dryRun">, d: NextDeps) {
  const p = nextPaths(d.home);
  const isLoaded = await loaded(d);
  if (!isLoaded && !d.exists(p.plist)) return d.log("Tandem Next is not running.");
  if (opts.dryRun) {
    if (isLoaded) d.log(`[dry-run] launchctl bootout ${agent(d)}`);
    d.log(`[dry-run] remove ${p.plist}`);
    return;
  }
  if (isLoaded) await launchctl(d, "bootout");
  d.remove(p.plist);
  d.log(`Stopped Tandem Next; its home ${p.tandemHome} and the cache ${p.cache} stay.`);
}

const holderAlive = (text: string | null, pid: number, isAlive: (pid: number) => boolean, now: number) => {
  const [holder, started] = (text ?? "")
    .trim()
    .split(/\s+/)
    .map((part) => Number.parseInt(part, 10));
  if (!Number.isInteger(holder) || holder! <= 0 || holder === pid) return false;
  if (Number.isInteger(started) && now - started! > MAX_LOCK_AGE_MS) return false;
  return isAlive(holder!);
};

export interface LockIo {
  readLock(): string | null;
  /** creates the lock exclusively with `text`; false when it exists */
  writeLock(text: string): boolean;
  /** renames the lock to a name of this caller and returns its content (null when there was nothing to move) */
  moveAside(): string | null;
  /** puts the moved lock back unless a lock exists again */
  restoreAside(): void;
  dropAside(): void;
  isAlive(pid: number): boolean;
}

/**
 * Takes the lock for `pid`: free, or stale (its PID is gone, or it is older than any build). `busy` while another
 * live build holds it. A stale lock is never deleted by name (two callers that both saw the dead PID would delete each
 * other's fresh lock): it is moved aside atomically, and when the moved file is not the one read as stale and its
 * holder lives, it goes back.
 */
export function acquireLock(pid: number, io: LockIo, now: number): "acquired" | "busy" {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (io.writeLock(`${pid} ${now}`)) return "acquired";
    const seen = io.readLock();
    if (holderAlive(seen, pid, io.isAlive, now)) return "busy";
    const moved = io.moveAside();
    if (moved === null) continue; // gone already: try to create it again
    if (moved !== seen && holderAlive(moved, pid, io.isAlive, now)) {
      io.restoreAside();
      return "busy";
    }
    io.dropAside();
  }
  return "busy";
}

/**
 * The worker loop: takes the lock (or queues one rebuild for the build that holds it), builds until no rebuild is
 * pending, reports a failure by its first error line and leaves the state as it was.
 */
export async function work(opts: NextOpts, d: NextDeps): Promise<"built" | "queued" | "failed"> {
  const p = nextPaths(d.home);
  d.mkdir(p.cache);
  const aside = `${p.lock}.stale-${d.pid}`;
  const io: LockIo = {
    readLock: () => d.read(p.lock),
    writeLock: (text) => d.createExclusive(p.lock, text),
    moveAside: () => {
      try {
        d.rename(p.lock, aside);
      } catch {
        return null;
      }
      return d.read(aside) ?? "";
    },
    restoreAside: () => {
      const text = d.read(aside);
      if (text !== null) d.createExclusive(p.lock, text);
      d.remove(aside);
    },
    dropAside: () => d.remove(aside),
    isAlive: d.isAlive,
  };
  if (acquireLock(d.pid, io, d.now()) === "busy") {
    d.write(p.pending, `${new Date(d.now()).toISOString()}\n`);
    d.log("a Tandem Next build is running: it builds once more when it is done");
    return "queued";
  }
  let result: "built" | "failed" = "failed";
  for (;;) {
    try {
      do {
        d.remove(p.pending);
        try {
          await buildOnce(opts, d);
          result = "built";
        } catch (e) {
          const err = e as { output?: string; message?: string };
          const line = firstErrorLine(`${err?.output ?? ""}\n${err?.message ?? String(e)}`);
          d.log(`FAILED: ${line}`);
          await d.notify({ title: "Tandem Next build failed", body: `${line} (log: ${d.logPath ?? p.logs})`, url: NEXT_URL, group: "tandem-next" }).catch(() => {});
          result = "failed";
        }
      } while (d.exists(p.pending));
    } finally {
      d.remove(p.lock);
    }
    // A request that landed after the last look but before the unlock found the lock held and left: build it here,
    // unless another worker has taken the lock meanwhile (it sees the flag itself)
    if (!d.exists(p.pending) || acquireLock(d.pid, io, d.now()) === "busy") return result;
  }
}
