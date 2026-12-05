// Forge the Odds — headless balance simulator.
// Runs inside the real game page: every round is played by the game's own code; only presentation (waits, drawing,
// sound, network) is stubbed out. A bot makes every player decision. Each run is seeded and reproducible.
(() => {
  if (window.SIM) return;
  const SIM = window.SIM = { version: "1.0" };

  // ------------------------------------------------------------------ seeded randomness (game rolls + bot rollouts)
  let rngState = 1;
  function mulberry32() {
    let t = (rngState += 0x6D2B79F5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function hashSeed(...parts) {
    let h = 2166136261 >>> 0;
    for (const p of parts) { const s = String(p); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } h ^= 0x9e37; }
    return h >>> 0;
  }
  SIM.hashSeed = hashSeed;

  // ------------------------------------------------------------------ install: strip presentation from the real game
  const realSetTimeout = window.setTimeout.bind(window);
  SIM.install = () => {
    if (SIM.installed) return;
    SIM.installed = true;
    systemRandom = () => mulberry32();
    // render() draws the page, but it also does two pieces of game bookkeeping, which must keep happening:
    // a held shield melts once the forge is corrupted, and each plant's grid slot is remembered.
    render = () => {
      try {
        if (!state) return;
        meltCorruptedShields();
        if (Array.isArray(state.grid) && state.grid.length && !isSkippingRound()) syncPlantSlots(state.grid);
      } catch (e) { SIM.renderErrors = (SIM.renderErrors || 0) + 1; }
    };
    try { playShieldMelt = () => {}; } catch (e) {}
    waitForRoundPresentation = async (ms, generation) => generation === undefined || generation === runGeneration;
    // web animations on cells the stubbed renderer never drew: finish them at once
    try { waitForRoundAnimation = async (a, generation) => { try { a && a.finish(); } catch (e) { try { a.cancel(); } catch (_) {} } return generation === undefined || generation === runGeneration; }; } catch (e) {}
    const noop = () => {};
    for (const name of ["playSound", "playGardenSound", "playSoundSegment", "playSeedPlantSound", "playSeedWaterSound", "playCorruptSound",
      "corruptExtraSound", "playTempleCelebration", "playExpeditionCompleteFlash", "playDoubleDownScene", "playFishingCast",
      "startBackgroundMusic", "stopBackgroundMusic", "restartCorruptMusic", "stopMysteryRewardAudio", "stopFortuneAudio", "stopGameOverSound",
      "launchHiveFlights", "saveForgeJournal", "renderForgeJournal"]) {
      try { if (typeof window[name] === "function" || eval(`typeof ${name}`) === "function") eval(`${name} = noop`); } catch (e) {}
    }
    try { playTornSpell = async () => {}; } catch (e) {}
    // reward flights animate between page elements the stubbed renderer never drew: in the game a missing element
    // ends the activation (it returns false), which froze the round. Land them at once instead.
    try { rewardFly = async (from, to, text, generation) => generation === undefined || generation === runGeneration; } catch (e) {}
    try { callLeaderboardRpc = async () => null; } catch (e) {}
    try { markRunFinishedForAnalytics = noop; } catch (e) {}
    try { checkForGameUpdate = async () => {}; } catch (e) {}
    // the descent: what "Enter the depths" does, without the scene
    try {
      startCorruptedDescent = () => {
        state.corruptedForge = true;
        logStrategy(state, "Descent: entered the Corrupted Forge");
        corruptDescentActive = false;
        state.corruptShopAt = Date.now();
        continueAfterResult();
      };
    } catch (e) {}
    // every timer fires (almost) at once: scenes, payouts and cues happen in order, without real waiting
    window.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, 0, ...args);
    try { localStorage.setItem = () => {}; } catch (e) {}
  };

  // a macrotask yield without the 4 ms timer clamp
  const channel = new MessageChannel(); const waiting = [];
  channel.port1.onmessage = () => { const r = waiting.shift(); if (r) r(); };
  const macro = () => new Promise(r => { waiting.push(r); channel.port2.postMessage(0); });
  SIM.macro = macro;

  // ------------------------------------------------------------------ copying a run (for the bot's look-ahead)
  // Plain data is copied deeply, keeping shared references shared (grid cells point at pool items). Objects that
  // carry functions (catalogue entries, offers) are kept by reference.
  function cloneState(v, seen = new Map()) {
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) { const a = new Array(v.length); seen.set(v, a); for (let i = 0; i < v.length; i++) a[i] = cloneState(v[i], seen); return a; }
    if (v instanceof Set) { const s = new Set(); seen.set(v, s); v.forEach(x => s.add(cloneState(x, seen))); return s; }
    if (v instanceof Map) { const m = new Map(); seen.set(v, m); v.forEach((x, k) => m.set(k, cloneState(x, seen))); return m; }
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    for (const k in v) if (typeof v[k] === "function") return v;
    const o = {}; seen.set(v, o);
    for (const k of Object.keys(v)) o[k] = cloneState(v[k], seen);
    return o;
  }
  SIM.cloneState = cloneState;

  // ------------------------------------------------------------------ driving one round with the real code
  function clearLocks(s = state) {
    s.gardenSceneActive = false;
    s.wagerStakeAt = 0;
    if (s.tornWindOffer) resolveWindPage(SIM.bot.windGrab(s), s);
  }
  // `script` (control search only): { decide(kind, state) -> the choice to make, reseed: rng state to switch to
  // right after the choice (so a trial never sees the real run's coming rolls) }
  async function playRound(bot, script = null) {
    clearLocks();
    if (state.phase !== "ready") return false;
    let done = false, err = null;
    const p = drawRound();
    Promise.resolve(p).then(() => { done = true; }, e => { done = true; err = e; });
    const after = () => { if (script && script.reseed != null) rngState = script.reseed; };
    for (let i = 0; i < 400000 && !done; i++) {
      const ph = state.phase;
      if (ph === "chooseReturn" && pendingControlAction) { state.controlSelectedIndices = script ? script.decide("return", state) : bot.chooseReturn(state); resolveControlAction("chooseReturn"); after(); }
      else if (ph === "chooseSwap" && pendingControlAction) { state.controlSelectedIndices = script ? script.decide("swap", state) : bot.chooseSwap(state); resolveControlAction("chooseSwap"); after(); }
      else if (ph === "chooseStart" && pendingResolutionStart) { chooseResolutionStart(script ? script.decide("start", state) : bot.chooseStart(state)); after(); }
      await (i % 64 === 63 ? macro() : Promise.resolve());
    }
    if (err) throw err;
    if (!done) throw new Error(`round ${state.round} did not finish (phase ${state.phase})`);
    // the round may hand over to timers (payout scenes); let them land
    for (let i = 0; i < 6; i++) await macro();
    return true;
  }

  // ------------------------------------------------------------------ controls played by trying the options
  // Stack the Deck / Surgical Operation / Ignite the Forge: the round is played on copies, once per option, and the
  // option that does best is then played for real. A copy sees the drawn grid (as a player does) but not the real
  // run's coming rolls: after the choice it continues on its own random stream.
  const gridKey = s => s.grid.map(c => !c ? "-" : c.seedId ? "seed" : c.bankCell ? "bank" : c.pondCell ? "pond" : c.type + (c.kind === "coin" ? coinValue(c) : "")).join("|");
  function controlOptions(kind, s, bot, cfg) {
    const max = cfg.maxOptions || 12;
    const free = s.grid.map((c, i) => ({ c, i })).filter(({ c }) => c && c.revealed && !c.seedId && !c.bankCell && !c.pondCell);
    const key = o => JSON.stringify(Array.isArray(o) ? [...o].sort((a, b) => a - b) : o);
    const out = [], seen = new Set();
    const add = o => { const k = key(o); if (!seen.has(k)) { seen.add(k); out.push(o); } };
    let lcg = (s.round * 2654435761 + s.grid.length * 97) >>> 0;
    const rnd = () => { lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0; return lcg / 4294967296; };
    const sample = (list, n) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, n); };
    if (kind === "start") {
      const mods = free.filter(({ c }) => c.kind === "modifier" && !c.chained && !isCurseType(c.type)).map(x => x.i);
      add(bot.chooseStart(s));
      for (const i of sample(mods, max)) if (out.length < max) add(i);
    } else if (kind === "swap") {
      add([]);
      const sig = c => c.type + (c.kind === "coin" ? coinValue(c) : "");
      const coins = free.filter(({ c }) => c.kind === "coin").sort((a, b) => coinValue(b.c) - coinValue(a.c));
      const pairs = [];
      for (const top of coins.slice(0, 2)) for (const x of free) if (x.i !== top.i && sig(x.c) !== sig(top.c)) pairs.push([top.i, x.i]);
      const mods = free.filter(({ c }) => c.kind === "modifier" && !isCurseType(c.type));
      // which modifier sits where: every modifier with the first cell, and modifiers with each other
      for (const m of mods) if (m.i !== free[0].i && sig(m.c) !== sig(free[0].c)) pairs.push([m.i, free[0].i]);
      for (let a = 0; a < mods.length; a++) for (let b = a + 1; b < mods.length; b++) if (sig(mods[a].c) !== sig(mods[b].c)) pairs.push([mods[a].i, mods[b].i]);
      for (const pr of sample(pairs, pairs.length)) if (out.length < max) add(pr);
    } else {
      add(bot.chooseReturn(s)); add([]);
      const bad = free.filter(({ c }) => c.kind === "modifier" && (isCurseType(c.type) || isCorruptionType(c.type)));
      const coins = free.filter(({ c }) => c.kind === "coin").sort((a, b) => coinValue(a.c) - coinValue(b.c));
      const pool = [...bad, ...coins].slice(0, cfg.returnPool || 3).map(x => x.i);
      for (const i of pool) add([i]);
      for (let a = 0; a < pool.length; a++) for (let b = a + 1; b < pool.length; b++) add([pool[a], pool[b]]);
    }
    return out.slice(0, max);
  }
  async function playRoundSearched(bot) {
    const cfg = bot.cfg && bot.cfg.controlSearch;
    const s0 = state, rng0 = rngState;
    if (!cfg || s0.phase !== "ready" || !(s0.controlReturnTaken || s0.controlSwapTaken || s0.controlStartTaken)) return playRound(bot);
    let kind = null, options = null, sig = null;
    const trial = async (decide, sample) => {
      state = cloneState(s0); rngState = rng0;
      const lives = state.lives;
      try {
        await playRound(bot, { decide, reseed: hashSeed("control", s0.round, sample, rng0) });
        const score = roundScore();
        return (state.lives >= lives ? 1000 : 0) + Math.log10(Math.max(0, score) + 1);
      } catch (e) { SIM.controlErrors = (SIM.controlErrors || 0) + 1; return -1; }
    };
    let best = null;
    try {
      const samples = n => (n === "return" ? (cfg.returnSamples || 1) : 1);
      // the first copy plays the rule-of-thumb choice and notes what else could be done
      const u = [await trial((k, st) => { kind = k; sig = gridKey(st); options = controlOptions(k, st, bot, cfg); return options[0]; }, 0)];
      if (kind) {
        const n = samples(kind);
        for (let j = 1; j < n; j++) u[0] += await trial(() => options[0], j);
        for (let i = 1; i < options.length; i++) { u[i] = 0; for (let j = 0; j < n; j++) u[i] += await trial(() => options[i], j); }
        let bi = 0; for (let i = 1; i < options.length; i++) if (u[i] > u[bi] + 1e-9) bi = i;
        best = cfg.dry ? options[0] : options[bi];
        SIM.controlStats = SIM.controlStats || { rounds: 0, changed: 0 };
        SIM.controlStats.rounds++; if (bi) SIM.controlStats.changed++;
      }
    } finally { state = s0; rngState = rng0; }
    if (best == null) return playRound(bot);
    // the real round: same draw; if it somehow differs from the copies, fall back to the rule of thumb
    return playRound(bot, { decide: (k, st) => (k === kind && gridKey(st) === sig ? best : k === "return" ? bot.chooseReturn(st) : k === "swap" ? bot.chooseSwap(st) : bot.chooseStart(st)), reseed: null });
  }
  SIM.playRoundSearched = playRoundSearched;
  SIM.playRound = playRound;

  function roundScore(s = state) {
    try { return currentGridResult().score; } catch (e) { return 0; }
  }

  // After a round: through camps, the descent and payouts, to the shop (or the end of the run).
  async function afterResult(bot, { rollout = false } = {}) {
    for (let guard = 0; guard < 50; guard++) {
      if (state.phase === "result") {
        if (state.lives > 0 && expeditionCampPending()) {
          const e = state.expedition, idx = e.pendingCamp, camp = EXPEDITION_CAMPS[idx];
          if (!e.lootPlan || e.lootPlan.camp !== idx) e.lootPlan = { camp: idx, ...planExpeditionLoot(state, camp) };
          const choice = rollout ? "collect" : bot.campChoice(state, idx);
          const pick = artifactChoiceItem(e.lootPlan);
          if (pick && pick.choice == null) pick.choice = bot.artifactChoice(state, pick.ids);
          resolveExpeditionCamp(choice);
          continue;
        }
        if (state.wagerRevealing) { await macro(); continue; }
        continueAfterResult();
        for (let i = 0; i < 4; i++) await macro();
        continue;
      }
      return state.phase;
    }
    return state.phase;
  }

  const NO_UPGRADE = { id: "__simNone", name: "—", desc: "", apply: () => {} };
  // What a look-ahead copy takes at its own future shops: nothing ("none"), or a random ordinary offer ("random"),
  // so pieces that pay off as the pool keeps growing get credit for it.
  function continuationPick(cfg) {
    if (cfg.continuation === "prior") return SIM.bot.quickPick(state, mulberry32) || NO_UPGRADE;
    if (cfg.continuation !== "random") return NO_UPGRADE;
    const offers = (state.upgradeOffers || []).filter(o => o && !o.wager && !o.control && !tornSpellTriggers(o) && o.id !== "treasureMap" && (!o.valid || o.valid(state)));
    return offers.length ? offers[Math.floor(mulberry32() * offers.length)] : NO_UPGRADE;
  }

  // ------------------------------------------------------------------ look-ahead: an offer's value over the next rounds
  // Copy the run, take the offer, play `depth` rounds (no further upgrades) on shared seeds, score the margins.
  async function rolloutValue(offer, saved, bot, cfg, seedBase) {
    const { k, depth } = cfg;
    let total = 0;
    const savedRng = rngState;
    for (let r = 0; r < k; r++) {
      const s = cloneState(saved);
      state = s;
      rngState = hashSeed(seedBase, r);
      let v = 0;
      try {
        const o = s.upgradeOffers.find(x => x.id === offer.id) || offer;
        if (o === NO_UPGRADE || !tornSpellTriggers(o)) applyChosenUpgrade(o);
        clearLocks(s);
        for (let d = 0; d < depth; d++) {
          if (state.phase !== "ready") break;
          const thr = Math.max(1, state.threshold);
          const livesBefore = state.lives;
          await playRound(bot);
          const score = roundScore();
          // later rounds weigh more: what matters is keeping up with a target that keeps climbing
          // what counts is clearing the target, with some credit for room to spare (the target keeps climbing)
          v += Math.max(cfg.floor ?? -3, Math.min(cfg.cap ?? 6, Math.log(Math.max(score, 0.1) / thr))) * (1 + (cfg.later ?? 0.5) * d);
          if (state.lives < livesBefore) v -= cfg.lifeLoss;
          if (state.lives <= 0) { v -= cfg.death; break; }
          if (d < depth - 1) {
            const ph = await afterResult(bot, { rollout: true });
            if (ph !== "upgrade") break;
            applyChosenUpgrade(continuationPick(cfg));
            clearLocks();
          }
        }
        v += cfg.lifeValue * Math.max(0, state.lives);
      } catch (e) {
        v -= 2;
        SIM.rolloutErrors = (SIM.rolloutErrors || 0) + 1;
        SIM.lastRolloutError = String(e && e.stack || e).slice(0, 300);
      }
      total += v;
    }
    state = saved;
    rngState = savedRng;
    return total / k;
  }
  SIM.rolloutValue = rolloutValue;

  // ------------------------------------------------------------------ one full run
  SIM.runOne = async (strategy, seed, opts = {}) => {
    SIM.install();
    const bot = SIM.bot;
    const maxRound = opts.maxRound ?? 51;
    const t0 = performance.now();
    rngState = hashSeed("run", seed);
    globalThis.LAB = strategy.lab || null;   // rule switches read by lab builds of the game (ignored by the normal game)
    resetGame();
    animationSpeed = 40;
    state.unranked = true;
    bot.startRun(state, strategy, seed);
    const shops = [], rounds = [];
    const grants = strategy.grantArtifacts || [], granted = new Set();
    let error = null;
    try {
      for (let step = 0; step < 4000; step++) {
        if (state.phase === "done" || state.round > maxRound) break;
        if (state.phase === "ready") {
          // "what if" grants: an artifact handed over at the start of a given round (same seed = same run until then)
          for (let gi = 0; gi < grants.length; gi++) {
            const g = grants[gi];
            if (!granted.has(gi) && state.round >= (g.round || 1) && ARTIFACTS[g.id]) {
              granted.add(gi); applyArtifactWithExtras(state, g.id); logStrategy(state, `Sim grant: ${ARTIFACTS[g.id].name || g.id}`);
            }
          }
          // "what if" pool grants: { round, type, radiant } adds one piece to the pool at the start of that round
          const poolGrants = strategy.grantPool || [];
          for (let gi = 0; gi < poolGrants.length; gi++) {
            const g = poolGrants[gi];
            if (!granted.has("p" + gi) && state.round >= (g.round || 1)) {
              granted.add("p" + gi); state.pool.push(g.radiant ? { type: g.type, radiant: true } : { type: g.type });
              logStrategy(state, `Sim grant: ${g.radiant ? "Radiant " : ""}${g.type}`);
            }
          }
          // "what if" Dragon grant: { round, stage, path } hands the run a Dragon at that stage (Dragon lab builds only)
          const dragonGrant = strategy.grantDragon;
          if (dragonGrant && !granted.has("dragon") && state.round >= (dragonGrant.round || 1) && typeof applyDragonPath === "function") {
            granted.add("dragon");
            if (!state.pool.some(item => item && item.type === "dragon")) state.pool.push({ type: "dragon" });
            state.dragon = { stage: dragonGrant.stage || "egg", cracks: dragonGrant.stage === "egg" ? 0 : 3, hoard: 0, path: null, lastBuyRound: null };
            if (dragonGrant.path) applyDragonPath(state, dragonGrant.path);
            logStrategy(state, `Sim grant: Dragon (${dragonGrant.stage}${dragonGrant.path ? " · " + dragonGrant.path : ""})`);
          }
          const r = state.round, thr = state.threshold;
          await playRoundSearched(bot);
          rounds.push([r, thr, roundScore()]);
          continue;
        }
        if (state.phase === "result") { await afterResult(bot); continue; }
        if (state.phase === "upgrade") {
          const pick = await bot.pickOffer(state, strategy, seed);
          if (!pick) { error = "no offer to pick"; break; }
          shops.push(pick.log);
          const before = state.upgradeOffers;
          await chooseUpgrade(pick.offer.id);
          for (let i = 0; i < 4; i++) await macro();
          // a torn spell turns the shop into artifact offers: pick again
          if (state.phase === "upgrade" && state.upgradeOffers !== before) continue;
          clearLocks();
          continue;
        }
        await macro();
      }
    } catch (e) {
      error = String(e && e.stack || e).slice(0, 400);
    }
    // a run that stopped mid-round (not finished, not capped) is a harness stall: report it as an error
    if (!error && state.phase !== "done" && state.round <= maxRound) error = `stalled in round ${state.round} (phase ${state.phase})`;
    const reached = Math.min(state.round, maxRound);
    return {
      seed, strategy: strategy.name, reached,
      capped: state.round > maxRound - 1 && state.phase !== "done",
      descent: !!state.corruptedForge,
      lives: state.lives,
      ms: Math.round(performance.now() - t0),
      error,
      expedition: state.expedition ? { steps: state.expedition.steps, collected: state.expedition.collected == null ? null : state.expedition.collected, bought: state.expedition.boughtRound } : null,
      fishing: state.pond ? { depth: state.fishGear || 0, catches: state.fishStats?.catches || 0, caskets: state.fishStats?.caskets || 0, best: state.fishStats?.bestName || "" } : null,
      artifacts: Array.isArray(state.artifacts) ? state.artifacts.slice() : [],
      forced: state.simForced || 0,            // shop picks where every offer was excluded by the plan (see "forbid")
      garden: (() => { try { return gardenSeeds(state).length > 0; } catch (e) { return false; } })(),
      stickies: (typeof ownedStickyInfos === "function" ? ownedStickyInfos(state).map(i => i.id) : []),
      poolSize: state.pool.length,
      lab: state.labLog || null,
      rounds,
      strategyLines: (state.chosenUpgrades || []).slice(),
      shops
    };
  };

  function artifactOwned(id) { return Array.isArray(state.artifacts) && state.artifacts.includes(id); }
  SIM.artifactOwned = artifactOwned;
  SIM.afterResult = afterResult;
  SIM.NO_UPGRADE = NO_UPGRADE;
})();

// many quick runs in one call (for tuning a strategy's leanings): returns compact results
(() => {
  SIM.runMany = async (strategy, seeds, opts = {}) => {
    const out = [];
    for (const seed of seeds) {
      const r = await SIM.runOne(strategy, seed, opts);
      out.push([r.reached, r.descent ? 1 : 0, r.error ? 1 : 0, r.expedition ? (r.expedition.collected == null ? -1 : r.expedition.collected) : -2, r.artifacts.length, r.fishing ? r.fishing.depth : -1, r.forced, r.garden ? 1 : 0]);
    }
    return out;
  };
})();
