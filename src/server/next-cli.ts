// `npm run next` (#52): build Tandem Next from `origin/next` and run it on http://127.0.0.1:4318 beside the real
// Tandem. The coordinator runs it after a merge into `next`. Logic and guards: `next.ts`.
//
//   npm run next                    detached: returns at once with the log path; a notification follows
//   npm run next -- --foreground    in this process (output on the terminal and in the log)
//   npm run next -- --dry-run       prints the plan; fetches, builds, starts and writes nothing
//   npm run next -- --ref <ref>     another ref (a proof before `next` exists); default origin/next
//   npm run next -- --stop          stops Tandem Next (removes its launch agent; its home and cache stay)
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOnce, NextError, nextPaths, parseArgs, stop, work, type NextDeps } from "./next.ts";
import { macSend } from "./notifier.ts";

const self = fileURLToPath(import.meta.url);
// git and gh run in the main checkout: the worktree this command was started from may be removed mid-build
const repo = dirname(
  execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: resolve(dirname(self), "..", ".."), encoding: "utf8" })
    .trim()
    .replace(/\/+$/, ""),
);
const home = process.env.HOME ?? homedir();
const p = nextPaths(home);

function read(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Runs a child; its output goes to the log line by line and comes back as stdout. Rejects with `output` attached. */
function run(cmd: string, args: string[], { cwd, env }: { cwd: string; env?: NodeJS.ProcessEnv }, logLine?: (l: string) => void) {
  return new Promise<string>((done, fail) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let output = "";
    const quiet = cmd === "launchctl" || ["rev-parse", "log", "merge-base", "pr"].includes(args[0] ?? "");
    const take = (chunk: Buffer, isStdout: boolean) => {
      const text = chunk.toString();
      if (isStdout) stdout += text;
      output += text;
      if (logLine && !quiet) for (const line of text.split("\n")) if (line.trim()) logLine(line);
    };
    child.stdout.on("data", (c: Buffer) => take(c, true));
    child.stderr.on("data", (c: Buffer) => take(c, false));
    child.on("error", (e) => fail(Object.assign(e, { output })));
    child.on("close", (code) => (code === 0 ? done(stdout) : fail(Object.assign(new Error(`${cmd} ${args[0] ?? ""} exited with ${code}`), { output }))));
  });
}

function makeDeps({ logPath, echo }: { logPath?: string; echo: boolean }): NextDeps {
  const log = (line: string) => {
    if (echo) console.log(line);
    if (logPath) writeFileSync(logPath, `${line}\n`, { flag: "a" });
  };
  const send = macSend();
  return {
    home,
    repo,
    env: process.env,
    pid: process.pid,
    uid: process.getuid?.() ?? 501,
    node: process.execPath,
    logPath,
    run: (cmd, args, opts) => run(cmd, args, opts, log),
    exists: existsSync,
    read,
    write: (path, text) => writeFileSync(path, text),
    createExclusive: (path, text) => {
      try {
        writeFileSync(path, text, { flag: "wx" });
        return true;
      } catch {
        return false;
      }
    },
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    remove: (path) => rmSync(path, { recursive: true, force: true }),
    rename: renameSync,
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    log,
    notify: send,
    probe: (port) =>
      fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(1500) }).then(
        async (r) => {
          const v = (await r.json().catch(() => ({}))) as { build?: unknown };
          return { build: typeof v.build === "number" ? v.build : null };
        },
        () => undefined,
      ),
  };
}

const iso = () => new Date().toISOString().replace(/[:.]/g, "-");

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }

  if (opts.stop) {
    await stop(opts, makeDeps({ echo: true }));
    return;
  }

  if (opts.dryRun) {
    const noop = () => {};
    try {
      await buildOnce(opts, { ...makeDeps({ echo: true }), write: noop, mkdir: noop, remove: noop, rename: noop, createExclusive: () => false });
    } catch (e) {
      console.error(e instanceof NextError ? e.message : String(e));
      process.exit(1);
    }
    return;
  }

  mkdirSync(p.logs, { recursive: true });
  if (opts.worker || opts.foreground) {
    const logPath = process.env.TANDEM_NEXT_LOG || join(p.logs, `${iso()}.log`);
    const result = await work(opts, makeDeps({ logPath, echo: opts.foreground }));
    if (opts.foreground) console.log(`log: ${logPath}`);
    process.exit(result === "failed" ? 1 : 0);
  }

  // Detached: the worker outlives this process and its caller; tsx's loader comes along in execArgv
  const logPath = join(p.logs, `${iso()}.log`);
  const fd = openSync(logPath, "a");
  const child = spawn(process.execPath, [...process.execArgv, self, "--worker", "--ref", opts.ref], {
    cwd: repo,
    env: { ...process.env, TANDEM_NEXT_LOG: logPath },
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  closeSync(fd);
  console.log(`Tandem Next build started in the background (${opts.ref}); a notification follows. Log: ${logPath}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
