#!/usr/bin/env node
// provetests: at Stop, run the tests this turn added or changed against the code from
// before the turn. A new test that still passes there can't fail, so it doesn't test the change.
//
// Hook mode (stdin is the hook's JSON): UserPromptSubmit snapshots the tree, Stop checks.
// CLI mode: `provetests --base <rev> [--json]` checks the working tree's new tests against <rev>.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
// Never break the user's turn: any crash becomes one line, and the turn ends normally.
process.on("uncaughtException", e => { console.log(JSON.stringify({ systemMessage: `provetests: skipped (${String(e.message).split("\n")[0]})` })); process.exit(0); });
const cli = argv.includes("--base");
const input = cli ? { hook_event_name: "cli", cwd: process.cwd() } : JSON.parse(fs.readFileSync(0, "utf8") || "{}");
const cwd = input.cwd || process.cwd();

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
let top, gitDir;
try { top = run("git", ["rev-parse", "--show-toplevel"]); gitDir = run("git", ["rev-parse", "--absolute-git-dir"]); }
catch { process.exit(0); } // not a git repo: nothing to compare against
const git = (args, opts) => run("git", args, { cwd: top, ...opts });
const stateDir = path.join(gitDir, "provetests");
fs.mkdirSync(stateDir, { recursive: true });
const snapFile = path.join(stateDir, String(input.session_id || "default").replace(/[^\w-]/g, ""));

// The whole working tree (tracked, untracked, minus .gitignore) as a git tree, without touching the real index.
function snapshot() {
  const idx = path.join(stateDir, `index-${process.pid}`);
  try { fs.copyFileSync(path.join(gitDir, "index"), idx); } catch {}
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  try { git(["add", "-A"], { env }); return git(["write-tree"], { env }); }
  finally { fs.rmSync(idx, { force: true }); }
}

if (input.hook_event_name === "UserPromptSubmit") {
  try { fs.writeFileSync(snapFile, snapshot()); } catch {}
  process.exit(0);
}

const before = cli ? git(["rev-parse", `${argv[argv.indexOf("--base") + 1]}^{tree}`]) : fs.existsSync(snapFile) ? fs.readFileSync(snapFile, "utf8").trim() : null;
if (!before) process.exit(0);
const after = snapshot();
if (before === after) process.exit(0);

const isTestFile = f => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f) || /[._-](test|spec)\.[cm]?[jt]sx?$/.test(f);
const isTestSide = f => isTestFile(f) || /(^|\/)(tests?|__tests__|spec|fixtures?)\//.test(f);
const changed = git(["diff", "--name-status", "--no-renames", before, after]).split("\n").filter(Boolean).map(l => { const [s, f] = l.split("\t"); return { s, f }; });
const testSide = changed.filter(c => c.s !== "D" && isTestSide(c.f)).map(c => c.f);
const testFiles = testSide.filter(isTestFile);
const sourceChanged = changed.some(c => !isTestSide(c.f));
if (!testFiles.length || !sourceChanged) process.exit(0); // no new tests, or nothing in the code for them to prove

// Each test's name and its text, so a test counts as new or changed only if its own block changed.
const TEST_RE = /^[ \t]*(?:(?:test|it)(?:\.only)?\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1|(?:async\s+)?def\s+(test_\w+))/gm;
function blocks(text) {
  const marks = [...text.matchAll(TEST_RE)].map(m => ({ name: m[2] ?? m[3], at: m.index }));
  return new Map(marks.map((m, i) => [m.name, text.slice(m.at, marks[i + 1]?.at ?? text.length).trim()]));
}
const show = (tree, f) => { try { return git(["show", `${tree}:${f}`]); } catch { return ""; } };
const targets = testFiles.map(f => {
  const now = blocks(show(after, f)), was = blocks(show(before, f));
  return { file: f, tests: [...now].filter(([n, body]) => was.get(n) !== body).map(([n]) => n) };
}).filter(t => t.tests.length);
if (!targets.length) process.exit(0);

function command(file) {
  if (process.env.PROVETESTS_CMD) return process.env.PROVETESTS_CMD.replace("{file}", file);
  if (file.endsWith(".py")) return `python -m pytest -rA -q ${file}`;
  const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(top, "package.json"), "utf8")); } catch { return {}; } })();
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.vitest) return `npx vitest run --reporter=verbose ${file}`;
  if (deps.jest) return `npx jest --verbose ${file}`;
  return `node --test --test-reporter=tap ${file}`;
}

// Per-test pass/fail from TAP, pytest -rA, or vitest/jest verbose output.
function results(out) {
  const r = new Map();
  for (const m of out.matchAll(/^\s*(not ok|ok) \d+ - (.+?)(?:\s+#\s.*)?$/gm)) r.set(m[2], m[1] === "ok");
  for (const m of out.matchAll(/^(PASSED|FAILED|ERROR) \S+::(\w+)/gm)) r.set(m[2], m[1] === "PASSED");
  for (const m of out.matchAll(/^\s*([✓√×✕])\s+(.+?)(?:\s+\d+\s*m?s)?$/gm)) r.set(m[2].split(" > ").pop(), m[1] === "✓" || m[1] === "√");
  return r;
}

// The code from before the turn, plus this turn's test files, in a throwaway worktree.
const wt = fs.mkdtempSync(path.join(os.tmpdir(), "provetests-"));
const report = [];
const started = Date.now();
try {
  const who = { ...process.env, GIT_AUTHOR_NAME: "provetests", GIT_AUTHOR_EMAIL: "provetests@localhost", GIT_COMMITTER_NAME: "provetests", GIT_COMMITTER_EMAIL: "provetests@localhost" };
  git(["worktree", "add", "--detach", "-f", wt, git(["commit-tree", before, "-m", "provetests: code before the turn"], { env: who })]);
  for (const f of testSide) { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.copyFileSync(path.join(top, f), path.join(wt, f)); }
  for (const d of ["node_modules", ".venv", "venv"]) if (fs.existsSync(path.join(top, d))) fs.symlinkSync(path.join(top, d), path.join(wt, d));
  for (const t of targets) {
    const p = spawnSync("sh", ["-c", command(t.file)], { cwd: wt, encoding: "utf8", timeout: 120_000, env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" } });
    const r = results(`${p.stdout}\n${p.stderr}`);
    for (const name of t.tests) {
      const passed = r.get(name);
      report.push({ file: t.file, test: name, onOldCode: passed === true ? "passes" : passed === false ? "fails" : "did not run" });
    }
  }
} finally {
  try { git(["worktree", "remove", "--force", wt]); } catch {}
  fs.rmSync(wt, { recursive: true, force: true });
}

const cantFail = report.filter(r => r.onOldCode === "passes");
const unproven = report.filter(r => r.onOldCode === "did not run");
const proven = report.filter(r => r.onOldCode === "fails");
const secs = ((Date.now() - started) / 1000).toFixed(1);

if (argv.includes("--json")) { console.log(JSON.stringify({ proven: proven.length, cantFail, unproven, report, seconds: +secs }, null, 2)); process.exit(cantFail.length ? 1 : 0); }

const list = rs => rs.map(r => `  · "${r.test}" (${r.file})`).join("\n");
const summary = `provetests: ${proven.length} of ${report.length} new tests fail on the code from before this turn` +
  (cantFail.length ? `, ${cantFail.length} pass there and can't catch this change` : "") +
  (unproven.length ? `, ${unproven.length} couldn't run there (unproven)` : "") + ` · ${secs}s`;

if (cli) { console.log(summary); if (cantFail.length) console.log(list(cantFail)); process.exit(cantFail.length ? 1 : 0); }

if (cantFail.length && !input.stop_hook_active) {
  console.log(JSON.stringify({
    decision: "block",
    systemMessage: summary,
    reason: `These tests you added or changed this turn also pass on the code from before your change, so they would not catch it if it were reverted:\n${list(cantFail)}\n` +
      `Make each one fail on the old code (test the exact behavior you changed), or delete it if it adds nothing. If it is meant to cover behavior that didn't change, say so in one line.` +
      (unproven.length ? `\nThese couldn't run on the old code at all (usually an import of something you added), so they're unproven, not failing:\n${list(unproven)}` : ""),
  }));
} else {
  console.log(JSON.stringify({ systemMessage: summary }));
}
