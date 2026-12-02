import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  acquireLock,
  agentEnv,
  buildOnce,
  firstErrorLine,
  MAX_LOCK_AGE_MS,
  NEXT_LABEL,
  NEXT_URL,
  nextPaths,
  notification,
  parseArgs,
  parseState,
  prsFromLog,
  renderNextPlist,
  report,
  stop,
  tryLines,
  work,
  type LockIo,
  type NextDeps,
  type NextOpts,
} from "./next.ts";
import { LABEL, renderPlist } from "./launchd.ts";

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const opts = (over: Partial<NextOpts> = {}): NextOpts => ({ dryRun: false, foreground: false, worker: true, stop: false, ref: "origin/next", ...over });

/** A fake machine: a real temp HOME for files, scripted children, a launchd that serves the plist's build on the port. */
interface World {
  home: string;
  calls: string[];
  logs: string[];
  notes: { title: string; body: string; url: string }[];
  loaded: boolean;
  serving: number | null;
  /** something that is not Tandem Next answers on 4318 */
  portTaken: boolean;
  /** the agent starts but never answers with its build */
  deaf: boolean;
  /** launchd's async teardown: the agent still shows as loaded for this many looks after a bootout, and the next
   * bootstraps fail with exit 5 */
  lingers: number;
  bootstrapFails: number;
  lingering: number;
  head: string;
  log: string;
  lock: string;
  fail: Record<string, string>;
  alive: Set<number>;
  onBuild?: () => void;
}

let w: World;

function deps(over: Partial<NextDeps> = {}): NextDeps {
  const p = nextPaths(w.home);
  const reject = (output: string) => Promise.reject(Object.assign(new Error("exited with 1"), { output }));
  return {
    home: w.home,
    repo: "/repo",
    env: { PATH: "/opt/bin:/usr/bin:/opt/bin" },
    pid: 4242,
    uid: 501,
    node: "/opt/node",
    logPath: "/logs/x.log",
    run: async (cmd, args, o) => {
      const line = `${cmd} ${args.join(" ")}`;
      w.calls.push(line);
      for (const [prefix, output] of Object.entries(w.fail)) if (line.startsWith(prefix)) return reject(output);
      if (cmd === "launchctl") {
        if (args[0] === "print") {
          if (w.lingering > 0) return w.lingering--, "";
          return w.loaded ? "" : reject("Could not find service");
        }
        if (args[0] === "bootout") {
          w.loaded = false;
          w.serving = null;
          w.lingering = w.lingers;
        }
        if (args[0] === "bootstrap") {
          if (w.bootstrapFails > 0) {
            w.bootstrapFails--;
            return reject("Bootstrap failed: 5: Input/output error");
          }
          w.loaded = true;
          w.serving = Number(/<key>TANDEM_NEXT_BUILD<\/key><string>(\d+)</.exec(readFileSync(p.plist, "utf8"))![1]);
        }
        return "";
      }
      if (line.startsWith("git rev-parse")) return `${w.head}\n`;
      if (line.startsWith("git log")) return w.log;
      if (line.startsWith("git merge-base")) return "";
      if (line.startsWith("gh pr view")) return JSON.stringify({ title: `PR ${args[2]} title`, body: `## Try this\n- open the board ${args[2]}\n\n## Other\n- no` });
      if (line.startsWith("git worktree add")) {
        mkdirSync(p.worktree, { recursive: true });
        writeFileSync(join(p.worktree, "package-lock.json"), w.lock);
        writeFileSync(join(p.worktree, "package.json"), "{}");
      }
      if (line.startsWith("git checkout")) writeFileSync(join(p.worktree, "package-lock.json"), w.lock);
      if (line.startsWith("npm ci")) mkdirSync(join(p.worktree, "node_modules"), { recursive: true });
      if (line.startsWith("npm run build")) {
        mkdirSync(join(p.worktree, "dist"), { recursive: true });
        writeFileSync(join(p.worktree, "dist", "marker"), w.head);
        w.onBuild?.();
      }
      if (cmd === "cp") {
        const [, from, to] = args as [string, string, string];
        mkdirSync(dirname(to), { recursive: true });
        if (from.endsWith("dist")) {
          mkdirSync(to, { recursive: true });
          writeFileSync(join(to, "marker"), readFileSync(join(from, "marker")));
        } else if (from.endsWith(".json")) writeFileSync(to, "{}");
        else mkdirSync(to, { recursive: true });
      }
      void o;
      return "";
    },
    exists: existsSync,
    read: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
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
    isAlive: (pid) => w.alive.has(pid),
    sleep: async () => {},
    now: () => 1_000_000_000_000,
    log: (l) => w.logs.push(l),
    notify: async (n) => void w.notes.push(n),
    probe: async () => (w.loaded && !w.deaf ? { build: w.serving } : w.portTaken ? { build: null } : undefined),
    ...over,
  };
}

beforeEach(() => {
  w = {
    home: mkdtempSync(join(tmpdir(), "tandem-next-home-")),
    calls: [],
    logs: [],
    notes: [],
    loaded: false,
    serving: null,
    portTaken: false,
    deaf: false,
    lingers: 0,
    lingering: 0,
    bootstrapFails: 0,
    head: SHA1,
    log: `${SHA1}\tMerge pull request #61 from juwues/feat/61-x\n${SHA1}\tchore: no pr\n${SHA1}\tfeat: squash (#60)\n`,
    lock: '{"lockfileVersion":3}',
    fail: {},
    alive: new Set(),
  };
});

const P = () => nextPaths(w.home);
const launchctlCalls = () => w.calls.filter((c) => c.startsWith("launchctl"));

describe("parseArgs", () => {
  it("defaults to origin/next and reads every flag", () => {
    expect(parseArgs([])).toEqual(opts({ worker: false }));
    expect(parseArgs(["--dry-run", "--foreground", "--ref", "origin/main"])).toMatchObject({ dryRun: true, foreground: true, ref: "origin/main" });
    expect(parseArgs(["--ref=HEAD", "--stop"])).toMatchObject({ ref: "HEAD", stop: true });
  });
  it("refuses an unknown flag and a missing ref", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument --nope/);
    expect(() => parseArgs(["--ref"])).toThrow(/--ref needs a ref/);
    expect(() => parseArgs(["--ref", "--dry-run"])).toThrow(/--ref needs a ref/);
  });
});

describe("parseState", () => {
  it("reads missing, unreadable and mistyped state as no build yet", () => {
    expect(parseState(null)).toEqual({ build: 0, lastSha: null });
    expect(parseState("{nope")).toEqual({ build: 0, lastSha: null });
    expect(parseState('{"build":"3","lastSha":"x"}')).toEqual({ build: 0, lastSha: null });
    expect(parseState(`{"build":3,"lastSha":"${SHA1}"}`)).toEqual({ build: 3, lastSha: SHA1 });
  });
});

describe("texts", () => {
  it("finds merge and squash PRs, oldest first, once each", () => {
    expect(prsFromLog(w.log).map((p) => p.number)).toEqual([60, 61]);
    expect(prsFromLog(`${SHA1}\tfix (#5)\n${SHA1}\tMerge pull request #5 from x`)).toHaveLength(1);
  });
  it("counts a `(#n)` subject only when gh knows it as a PR: Tandem's commits end with their issue number", async () => {
    w.log = `${SHA1}\tMerge pull request #61 from juwues/x\n${SHA1}\tfeat(next): a direct commit (#52)\n${SHA1}\tfeat: squash (#60)\n`;
    const d = deps();
    const run = d.run;
    await buildOnce(opts({ dryRun: true }), {
      ...d,
      run: (cmd, args, o) => (cmd === "gh" && args[2] !== "60" ? Promise.reject(new Error("no pull requests found")) : run(cmd, args, o)),
    });
    // #52 is an issue: dropped; #60 is a squash-merged PR; #61 a merge commit, its subject standing in for the title
    expect(w.logs.join("\n")).toContain("2 PR(s) since origin/main");
    const r = await buildOnce(opts(), { ...d, run: (cmd, args, o) => (cmd === "gh" && args[2] !== "60" ? Promise.reject(new Error("no")) : run(cmd, args, o)) });
    expect("prs" in r && r.prs.map((p) => [p.number, p.title])).toEqual([
      [60, "PR 60 title"],
      [61, "Merge pull request #61 from juwues/x"],
    ]);
  });

  it("reads the Try this lines without list markers, and only them", () => {
    expect(tryLines("Intro\n## Try this\n- open a Card\n2. press f\n\n## Deferred to hardening\n- e2e")).toEqual(["open a Card", "press f"]);
    expect(tryLines("## Summary\n- x")).toEqual([]);
    expect(tryLines(undefined)).toEqual([]);
  });
  it("names the first error line of tsc, Vite, npm and git output", () => {
    expect(firstErrorLine("> tandem@0.1.0 build\nsrc/web/App.tsx(3,1): error TS2304: Cannot find name 'x'.\nnpm error code 2")).toBe("src/web/App.tsx(3,1): error TS2304: Cannot find name 'x'.");
    expect(firstErrorLine("vite v7\nerror during build:\n[vite:esbuild] Transform failed with 1 error\n    at x")).toBe("[vite:esbuild] Transform failed with 1 error");
    expect(firstErrorLine("added 3\nnpm error code ERESOLVE\nnpm error more")).toBe("npm error code ERESOLVE");
    expect(firstErrorLine("fatal: couldn't find remote ref next\n")).toBe("fatal: couldn't find remote ref next");
    expect(firstErrorLine("just this\nand the last line")).toBe("and the last line");
    expect(firstErrorLine("")).toBe("no output");
  });
  it("words the notification: up to three titles, the rest counted, none said so", () => {
    expect(notification({ build: 4, prs: [] })).toEqual({ title: "Tandem Next build 4 ready", body: "No new PR since the last build." });
    expect(notification({ build: 2, prs: [{ title: "A" }] }).body).toBe("1 PR: A");
    expect(notification({ build: 2, prs: ["A", "B", "C", "D", "E"].map((title) => ({ title })) }).body).toBe("5 PRs: A; B; C and 2 more");
  });
  it("reports every PR with its Try lines, or its title, and the URL", () => {
    const text = report({ build: 3, sha: SHA1, ref: "origin/next", since: "build 2", prs: [{ number: 7, title: "Seven", tries: ["press s"] }, { number: 8, title: "Eight", tries: [] }] });
    expect(text).toContain("# Tandem Next build 3");
    expect(text).toContain(`2 PRs since build 2. Open ${NEXT_URL}`);
    expect(text).toContain("## #7 Seven\n- Try: press s");
    expect(text).toContain("## #8 Eight\n- Try: Eight");
    expect(report({ build: 1, sha: SHA1, ref: "r", since: "origin/main", prs: [] })).toContain("No merged PR since the last build.");
  });
});

describe("plist", () => {
  it("differs from the real agent only in label, paths and env", () => {
    const d = deps();
    const next = renderNextPlist(d, 7);
    expect(next).toContain(`<string>${NEXT_LABEL}</string>`);
    expect(next).not.toContain(`<string>${LABEL}</string>`);
    expect(next).toContain(`<string>${join(P().app, "dist", "server", "server", "main.js")}</string>`);
    expect(next).toContain(`<key>StandardOutPath</key><string>${P().serverLog}</string>`);
    for (const [k, v] of Object.entries({ TANDEM_PORT: "4318", TANDEM_HOME: P().tandemHome, TANDEM_INSTANCE: "next", TANDEM_NEXT_BUILD: "7", TANDEM_NOTIFY: "0", PATH: "/opt/bin:/usr/bin" })) {
      expect(next).toContain(`<key>${k}</key><string>${v}</string>`);
    }
    // same skeleton as the real agent's plist
    const real = renderPlist({ home: w.home, node: "/opt/node", root: "/r", path: "/p", port: "4317" });
    const shape = (s: string) => s.replace(/<string>[^<]*<\/string>/g, "<string/>").replace(/\n {4}<key>[A-Z_]+<\/key><string\/>/g, "");
    expect(shape(next)).toBe(shape(real));
    expect(agentEnv(d, 1).TANDEM_HOME).toBe(join(w.home, ".tandem-next"));
  });
});

describe("buildOnce", () => {
  it("builds, swaps, seeds, starts and notifies the first build, in that order", async () => {
    mkdirSync(join(w.home, ".tandem"));
    const real = join(w.home, ".tandem", "state.json");
    writeFileSync(real, '{"repos":["juwues/tandem"]}');
    const before = statSync(real).mtimeMs;

    const r = await buildOnce(opts(), deps());

    expect(r).toMatchObject({ build: 1, sha: SHA1 });
    const order = w.calls.map((c) => c.split(" ").slice(0, 3).join(" "));
    expect(order).toEqual([
      "git fetch origin",
      "git rev-parse --verify",
      "git log --first-parent",
      "gh pr view",
      "gh pr view",
      "launchctl print gui/501/dev.tandem.next",
      "git worktree prune",
      "git worktree add",
      "npm ci --no-audit",
      "npm run build",
      "cp -cR " + join(P().worktree, "dist"),
      "cp -cR " + join(P().worktree, "package.json"),
      "cp -cR " + join(P().worktree, "node_modules"),
      "launchctl print gui/501/dev.tandem.next",
      "launchctl bootstrap gui/501",
    ]);
    expect(w.calls[0]).toBe("git fetch origin next main");
    expect(w.calls[2]).toBe(`git log --first-parent --format=%H%x09%s origin/main..${SHA1}`);
    expect(readFileSync(join(P().app, "dist", "marker"), "utf8")).toBe(SHA1);
    expect(existsSync(P().appNew) || existsSync(P().appPrev)).toBe(false);
    expect(parseState(readFileSync(P().state, "utf8"))).toEqual({ build: 1, lastSha: SHA1 });
    expect(readFileSync(join(P().builds, "1.md"), "utf8")).toContain("## #60 PR 60 title\n- Try: open the board 60");
    expect(w.notes).toEqual([{ title: "Tandem Next build 1 ready", body: "2 PRs: PR 60 title; PR 61 title", url: NEXT_URL, group: "tandem-next" }]);
    // seed: a copy; the real state is untouched
    expect(readFileSync(P().seedTo, "utf8")).toBe('{"repos":["juwues/tandem"]}');
    expect(readFileSync(real, "utf8")).toBe('{"repos":["juwues/tandem"]}');
    expect(statSync(real).mtimeMs).toBe(before);
    expect(w.serving).toBe(1);
  });

  it("builds again since the last build, skips npm ci for an unchanged lockfile and restarts the agent", async () => {
    await buildOnce(opts(), deps());
    writeFileSync(P().seedTo, '{"repos":["mine"]}');
    w.calls = [];
    w.head = SHA2;
    w.log = `${SHA2}\tMerge pull request #62 from juwues/x\n`;

    const r = await buildOnce(opts(), deps());

    expect(r).toMatchObject({ build: 2, sha: SHA2 });
    expect(w.calls).toContain(`git log --first-parent --format=%H%x09%s ${SHA1}..${SHA2}`);
    expect(w.calls).toContain(`git checkout --detach --force ${SHA2}`);
    expect(w.calls.some((c) => c.startsWith("npm ci"))).toBe(false);
    expect(launchctlCalls()).toEqual([
      "launchctl print gui/501/dev.tandem.next",
      "launchctl print gui/501/dev.tandem.next",
      "launchctl bootout gui/501/dev.tandem.next",
      "launchctl print gui/501/dev.tandem.next",
      `launchctl bootstrap gui/501 ${P().plist}`,
    ]);
    expect(readFileSync(join(P().builds, "2.md"), "utf8")).toContain("1 PR since build 1");
    expect(readFileSync(P().seedTo, "utf8")).toBe('{"repos":["mine"]}'); // seeded once only
    expect(w.serving).toBe(2);
  });

  it("runs npm ci again when the lockfile changed, with the hash removed before and written after", async () => {
    await buildOnce(opts(), deps());
    w.calls = [];
    w.lock = '{"lockfileVersion":3,"x":1}';
    await buildOnce(opts(), deps());
    expect(w.calls.some((c) => c.startsWith("npm ci"))).toBe(true);
    w.calls = [];
    w.lock = '{"lockfileVersion":3,"x":2}';
    w.fail = { "npm ci": "npm error code E1" };
    await expect(buildOnce(opts(), deps())).rejects.toThrow();
    expect(existsSync(P().deps)).toBe(false); // a failed install leaves no stale hash
  });

  it("waits for launchd's teardown after a bootout and retries a bootstrap that fails meanwhile", async () => {
    await buildOnce(opts(), deps());
    w.head = SHA2;
    w.lingers = 3;
    w.bootstrapFails = 2;
    w.calls = [];
    expect(await buildOnce(opts(), deps())).toMatchObject({ build: 2 });
    expect(launchctlCalls().filter((c) => c.startsWith("launchctl print"))).toHaveLength(2 + 3 + 1); // guard, restart, three lingering looks, the one that sees it gone
    expect(launchctlCalls().filter((c) => c.startsWith("launchctl bootstrap"))).toHaveLength(3);
    expect(w.serving).toBe(2);
  });

  it("gives up on a bootstrap that keeps failing, and says why", async () => {
    await buildOnce(opts(), deps());
    w.head = SHA2;
    w.bootstrapFails = 99;
    expect(await work(opts(), deps())).toBe("failed");
    expect(w.logs).toContain("FAILED: Bootstrap failed: 5: Input/output error");
  });

  it("names only dev.tandem.next in every launchctl call, also on --stop", async () => {
    await buildOnce(opts(), deps());
    await buildOnce(opts(), deps());
    await stop({ dryRun: false }, deps());
    expect(launchctlCalls().length).toBeGreaterThan(4);
    for (const c of launchctlCalls()) expect(c.endsWith(`/${NEXT_LABEL}`) || c.endsWith(`${NEXT_LABEL}.plist`)).toBe(true);
    expect(w.calls.join("\n")).not.toContain(LABEL);
  });

  it("refuses when another process holds port 4318, before any launchctl write or build", async () => {
    w.portTaken = true;
    await expect(buildOnce(opts(), deps())).rejects.toThrow(/port 4318 is taken/);
    expect(launchctlCalls()).toEqual(["launchctl print gui/501/dev.tandem.next"]);
    expect(w.calls.some((c) => c.startsWith("npm"))).toBe(false);
  });

  it("says a missing ref plainly", async () => {
    w.fail = { "git rev-parse": "" };
    await expect(buildOnce(opts({ ref: "origin/main" }), deps())).rejects.toThrow("origin/main does not exist (is the next branch pushed?)");
    expect(w.calls[0]).toBe("git fetch origin main");
  });

  it("puts the previous build back when the new one does not answer", async () => {
    await buildOnce(opts(), deps());
    w.head = SHA2;
    w.deaf = true;
    let restarted = 0;
    await expect(
      buildOnce(
        opts(),
        deps({
          probe: async () => {
            if (w.serving === 1) restarted++;
            return w.loaded && w.serving === 1 ? { build: 1 } : undefined;
          },
        }),
      ),
    ).rejects.toThrow(/did not answer on port 4318 with build 2/);
    expect(readFileSync(join(P().app, "dist", "marker"), "utf8")).toBe(SHA1);
    expect(w.serving).toBe(1);
    expect(restarted).toBeGreaterThan(0);
    expect(parseState(readFileSync(P().state, "utf8")).build).toBe(1);
    expect(existsSync(join(P().builds, "2.md"))).toBe(false);
  });

  it("boots the agent out when a first build does not answer (no crash loop)", async () => {
    w.deaf = true;
    await expect(buildOnce(opts(), deps())).rejects.toThrow(/did not answer/);
    expect(w.loaded).toBe(false);
    expect(existsSync(P().state)).toBe(false);
    expect(existsSync(P().plist)).toBe(false); // RunAtLoad + KeepAlive would crash-loop it from the next login on
  });

  it("leaves the running build as it was when the copy fails", async () => {
    await buildOnce(opts(), deps());
    w.head = SHA2;
    w.calls = [];
    w.fail = { [`cp -cR ${join(P().worktree, "node_modules")}`]: "cp: no space" };
    await expect(buildOnce(opts(), deps())).rejects.toThrow();
    expect(readFileSync(join(P().app, "dist", "marker"), "utf8")).toBe(SHA1);
    expect(existsSync(P().appNew)).toBe(false);
    expect(launchctlCalls()).toEqual(["launchctl print gui/501/dev.tandem.next"]); // only the port guard's look
    expect(w.serving).toBe(1);
  });

  it("dry run: prints the plan, writes nothing, fetches nothing, calls no launchctl", async () => {
    const r = await buildOnce(opts({ dryRun: true }), deps());
    expect(r).toMatchObject({ dryRun: true });
    expect(w.calls.some((c) => c.startsWith("git fetch") || c.startsWith("launchctl") || c.startsWith("npm") || c.startsWith("cp"))).toBe(false);
    expect(readdirSync(w.home)).toEqual([]);
    expect(w.logs.join("\n")).toContain("[dry-run] notify: Tandem Next build 1 ready, 2 PR(s) since origin/main");
    expect(w.logs.join("\n")).toContain("[dry-run] npm ci: yes");
  });
});

describe("stop", () => {
  it("boots out and removes the plist; home and cache stay; idempotent", async () => {
    await buildOnce(opts(), deps());
    await stop({ dryRun: false }, deps());
    expect(w.loaded).toBe(false);
    expect(existsSync(P().plist)).toBe(false);
    expect(existsSync(P().tandemHome) && existsSync(P().app)).toBe(true);
    await stop({ dryRun: false }, deps());
    expect(w.logs.at(-1)).toBe("Tandem Next is not running.");
  });
  it("--stop --dry-run changes nothing", async () => {
    await buildOnce(opts(), deps());
    w.calls = [];
    await stop({ dryRun: true }, deps());
    expect(launchctlCalls()).toEqual(["launchctl print gui/501/dev.tandem.next"]);
    expect(existsSync(P().plist)).toBe(true);
  });
});

describe("lock", () => {
  const io = (state: { lock: string | null; aside?: string | null }, alive: number[] = []): LockIo => ({
    readLock: () => state.lock,
    writeLock: (text) => (state.lock === null ? ((state.lock = text), true) : false),
    moveAside: () => {
      if (state.lock === null) return null;
      state.aside = state.lock;
      state.lock = null;
      return state.aside;
    },
    restoreAside: () => {
      if (state.lock === null) state.lock = state.aside ?? null;
      state.aside = null;
    },
    dropAside: () => void (state.aside = null),
    isAlive: (pid) => alive.includes(pid),
  });
  const now = 1_000_000_000_000;

  it("takes a free lock, is busy for a live holder, takes over a dead or too old one", () => {
    const s1 = { lock: null };
    expect(acquireLock(1, io(s1), now)).toBe("acquired");
    expect(s1.lock).toBe(`1 ${now}`);
    expect(acquireLock(2, io({ lock: `7 ${now}` }, [7]), now)).toBe("busy");
    const dead = { lock: `7 ${now}` };
    expect(acquireLock(2, io(dead), now)).toBe("acquired");
    expect(dead.lock).toBe(`2 ${now}`);
    const old = { lock: `7 ${now - MAX_LOCK_AGE_MS - 1}` };
    expect(acquireLock(2, io(old, [7]), now)).toBe("acquired");
    const junk = { lock: "garbage" };
    expect(acquireLock(2, io(junk), now)).toBe("acquired");
  });

  it("puts back a lock a live caller took between the stale read and the move", () => {
    const s: { lock: string | null; aside?: string | null } = { lock: `7 ${now}` };
    const base = io(s, [8]);
    const racy: LockIo = {
      ...base,
      moveAside: () => {
        s.lock = `8 ${now}`; // another caller replaced the stale lock just now
        return base.moveAside();
      },
    };
    expect(acquireLock(2, racy, now)).toBe("busy");
    expect(s.lock).toBe(`8 ${now}`);
  });
});

describe("work", () => {
  it("queues one more build while another live build holds the lock", async () => {
    mkdirSync(P().cache, { recursive: true });
    writeFileSync(P().lock, `77 ${Date.now()}`);
    w.alive.add(77);
    expect(await work(opts(), deps())).toBe("queued");
    expect(existsSync(P().pending)).toBe(true);
    expect(w.calls).toEqual([]);
  });

  it("takes over the lock of a crashed build and unlocks at the end", async () => {
    mkdirSync(P().cache, { recursive: true });
    writeFileSync(P().lock, "77 1");
    expect(await work(opts(), deps())).toBe("built");
    expect(existsSync(P().lock)).toBe(false);
  });

  it("builds once more for a request that came in during the build", async () => {
    let builds = 0;
    w.onBuild = () => {
      if (++builds === 1) writeFileSync(P().pending, "x");
    };
    expect(await work(opts(), deps())).toBe("built");
    expect(builds).toBe(2);
    expect(parseState(readFileSync(P().state, "utf8")).build).toBe(2);
    expect(existsSync(P().pending)).toBe(false);
  });

  it("builds a request that landed between the last look and the unlock", async () => {
    let builds = 0;
    w.onBuild = () => void builds++;
    let looks = 0;
    const d = deps();
    const exists = (path: string) => {
      if (path === P().pending && ++looks === 1) {
        writeFileSync(P().pending, "x"); // lands after the do-while's look reads false
        return false;
      }
      return existsSync(path);
    };
    expect(await work(opts(), { ...d, exists })).toBe("built");
    expect(builds).toBe(2);
  });

  it.each([
    ["fetch", "git fetch", "fatal: couldn't find remote ref next"],
    ["npm ci", "npm ci", "npm error code ERESOLVE"],
    ["build", "npm run build", "src/web/App.tsx(3,1): error TS2304: Cannot find name 'x'."],
  ])("a failed %s notifies its first error line and keeps the state", async (_name, prefix, line) => {
    await work(opts(), deps());
    const state = readFileSync(P().state, "utf8");
    w.head = SHA2;
    w.lock = "changed";
    w.notes = [];
    w.fail = { [prefix]: `noise\n${line}\nmore` };
    expect(await work(opts(), deps())).toBe("failed");
    expect(w.logs).toContain(`FAILED: ${line}`);
    expect(w.notes).toEqual([{ title: "Tandem Next build failed", body: `${line} (log: /logs/x.log)`, url: NEXT_URL, group: "tandem-next" }]);
    expect(readFileSync(P().state, "utf8")).toBe(state);
    expect(w.serving).toBe(1);
    expect(existsSync(P().lock)).toBe(false);
  });

  it("a taken port and a start that never answers fail with a notification too", async () => {
    w.portTaken = true;
    expect(await work(opts(), deps())).toBe("failed");
    expect(w.notes[0]?.body).toMatch(/^port 4318 is taken/);
    w.portTaken = false;
    w.deaf = true;
    w.notes = [];
    expect(await work(opts(), deps())).toBe("failed");
    expect(w.notes[0]?.body).toMatch(/did not answer on port 4318/);
  });
});
