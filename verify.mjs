// Forge the Odds replay checker.
// Fetches ranked runs waiting for a check, replays each one from its server seed and choice log in the exact game
// build it was played on (builds/<build>.html), and reports the verdict:
//   verified  the replay reaches the same round and best score, with the same checkpoint every round
//   rejected  it does not: the score is removed from the boards
//   error     the checker could not replay it (e.g. that build is missing here): retried later, 3 times at most
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (service role key; never the public key). Optional: LIMIT (default 20).
// Optional: CHROMIUM_PATH (use an installed Chromium instead of Playwright's own).
// Local testing: CHECKER_SOURCE=file:pending.json writes verdicts to verdicts.json instead of calling the server.
import { chromium } from "playwright";
import { readFile, writeFile, access } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const URL_ = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const KEY = process.env.SUPABASE_SERVICE_KEY || "";
const LIMIT = Number(process.env.LIMIT || 20);
const SOURCE = process.env.CHECKER_SOURCE || "";
const REPLAY_TIMEOUT_MS = 180000;

async function rpc(name, body) {
  const res = await fetch(`${URL_}/rest/v1/rpc/${name}`, {
    method: "POST",
    // a secret key (sb_secret_…) goes on the apikey header only; a legacy service_role key (a JWT) on both
    headers: { apikey: KEY, ...(KEY.startsWith("eyJ") ? { Authorization: `Bearer ${KEY}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const verdicts = [];
async function fetchPending() {
  if (SOURCE.startsWith("file:")) return JSON.parse(await readFile(SOURCE.slice(5), "utf8"));
  return rpc("coin_forge_pending_verifications", { p_limit: LIMIT });
}
async function report(run, result, note, round = null, multiplier = null) {
  verdicts.push({ token: run.token, name: run.name, result, note, round, multiplier });
  console.log(`${result.toUpperCase().padEnd(8)} ${run.name || "???"} R${run.round} x${run.multiplier} (build ${run.build}) ${note}`);
  if (SOURCE.startsWith("file:")) return;
  await rpc("coin_forge_report_verification", {
    p_run_token: run.token, p_result: result, p_note: note,
    p_replay_round: round, p_replay_multiplier: multiplier == null ? null : String(multiplier)
  });
}

const exists = p => access(p).then(() => true, () => false);
const ENGINE = await readFile(path.join(HERE, "sim", "sim_engine.js"), "utf8");
const BOT = await readFile(path.join(HERE, "sim", "sim_bot.js"), "utf8");
const REPLAY = await readFile(path.join(HERE, "sim", "replay.js"), "utf8");

async function replayOne(browser, run) {
  const build = path.join(HERE, "builds", `${run.build}.html`);
  if (!(await exists(build))) return { error: `build ${run.build} is not in the checker's builds folder` };
  const ctx = await browser.newContext({ viewport: { width: 430, height: 932 } });
  await ctx.route("**/*", route => /^(file|data|blob):/.test(route.request().url()) ? route.continue() : route.abort());
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", e => pageErrors.push(String(e).slice(0, 200)));
  try {
    await page.goto(pathToFileURL(build).href);
    await page.waitForTimeout(1000);
    await page.click("#startGameBtn", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    await page.addScriptTag({ content: ENGINE });
    await page.addScriptTag({ content: BOT });
    await page.addScriptTag({ content: REPLAY });
    const out = await Promise.race([
      page.evaluate(([seed, log]) => window.FTO_REPLAY_RUN(seed, log), [run.seed, run.log]),
      new Promise((_, reject) => setTimeout(() => reject(new Error("replay timed out")), REPLAY_TIMEOUT_MS).unref())
    ]);
    return { out, pageErrors };
  } catch (e) {
    return { error: `replay failed: ${String(e && e.message || e).slice(0, 200)}`, pageErrors };
  } finally {
    await ctx.close();
  }
}

function judge(run, out) {
  const log = Array.isArray(run.log) ? run.log : [];
  if (!out.ok) return { result: "rejected", note: `the log does not replay: ${out.msg} (entry ${out.at}: ${out.entry || "-"}, round ${out.round})` };
  const n = Math.min(log.length, out.log.length);
  let diff = -1;
  for (let j = 0; j < n; j++) if (log[j] !== out.log[j]) { diff = j; break; }
  if (diff < 0 && log.length !== out.log.length) diff = n;
  const best = Math.trunc(Number(out.best));
  if (diff >= 0) return { result: "rejected", note: `replay differs at entry ${diff}: run says ${log[diff] || "(end)"}, replay gives ${out.log[diff] || "(end)"}`, round: out.round, best };
  if (out.round !== Number(run.round)) return { result: "rejected", note: `replay ends in round ${out.round}, the score claims ${run.round}`, round: out.round, best };
  if (out.phase !== "done") return { result: "rejected", note: `the replayed run has not ended (phase ${out.phase}, round ${out.round})`, round: out.round, best };
  const claimed = Number(run.multiplier);
  if (!(Math.abs(best - claimed) <= Math.max(0.5, Math.abs(best) * 1e-12)))
    return { result: "rejected", note: `replay's best score is ${best}, the score claims ${run.multiplier}`, round: out.round, best };
  return { result: "verified", note: `replayed ${out.log.filter(e => e.startsWith("k:")).length} rounds identically`, round: out.round, best };
}

const pending = await fetchPending();
console.log(`${pending.length} run(s) waiting for a check`);
if (pending.length) {
  const browser = await chromium.launch({ args: ["--mute-audio"], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  for (const run of pending) {
    const r = await replayOne(browser, run);
    if (r.error) { await report(run, "error", r.error); continue; }
    const v = judge(run, r.out);
    await report(run, v.result, v.note, v.round ?? null, v.best ?? null);
  }
  await browser.close();
}
if (SOURCE.startsWith("file:")) await writeFile(path.join(HERE, "verdicts.json"), JSON.stringify(verdicts, null, 2));
