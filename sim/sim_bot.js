// The simulated player. Shop picks: the offer with the highest value under the strategy's leanings (values per offer,
// tuned by play with sim_tune.py), plus survival rules (Repair at low lives) and artifact preferences. Optionally each
// offer is also tried with the real game on copies of the run (look-ahead rollouts). Other decisions use plain rules.
(() => {
  const SIM = window.SIM;
  const DEFAULTS = {
    // look-ahead is off by default: on the tuned leanings it did not help (it is noisy at these swings) and costs ~30x
    rollouts: { k: 0, depth: 2, lifeLoss: 1.5, death: 8, lifeValue: 0.6, continuation: "prior" },
    expedition: { pressTo: "bridge", minMargin: 1.35, minLives: 2 },
    wager: false,
    // controls (Stack the Deck / Surgical Operation / Ignite the Forge) are played by trying the options: the round is
    // played on copies for up to maxOptions choices and the best one is taken. returnPool = how many of the worst
    // drawn symbols Stack the Deck considers returning, returnSamples = redraws tried per option. Wider settings were
    // no better. "controlSearch": null falls back to fixed rules of thumb (faster, clearly weaker).
    controlSearch: { maxOptions: 8, returnPool: 3, returnSamples: 1 },
    spellValue: 1.5,          // a torn-page spell (an Artifact pick)
    // The Descent: every offer carries a corruption; its cost is taken off the offer's value (once). A number per type.
    corruption: {},
    // Hard constraints: offer ids this plan never takes while any other legal offer exists. If every offer is forbidden
    // the bot takes Double Down when it is on offer, else the forbidden offer it values most; such picks are counted.
    forbid: [],
    // Family saturation: { "expander": { "free": 2, "step": 0.4 } } = each piece of that family already in the pool
    // beyond `free` (normal and Big counted together) lowers the value of adding another by `step`.
    families: {},
    artifactPrefs: ["anvil", "ring", "midas", "stars", "hawk", "volley", "overgrowth", "can", "bell"],
    favour: {}
  };
  const CAMP_INDEX = { base: 0, bridge: 1, summit: 2, temple: 3 };
  const AVOID_BY_DEFAULT = { controlSwap: -2.5, controlStart: -1.5 };
  // A generic sense of what builds a run (log-margin units, same shape as favour). Strategies add to it with
  // `favour`, can overwrite entries with `prior`, or switch it off with "usePrior": false.
  const DEFAULT_PRIOR = {
    addCollector: { v: 1.0, to: 12, else: 0.6 }, bigCollector: 1.2,
    addDoubler: 0.9, bigDoubler: 1.4,
    addExpander: 1.0, bigExpander: 1.3,
    addRecycler: 0.7, bigRecycler: 1.2,
    addMimic: 0.8, addScanner: 0.5, bigScanner: 0.8,
    addSniper: 0.4, bigSniper: 0.7, addPayer: 0.3, bigPayer: 0.6,
    addDynamo: 0.3, bigDynamo: 0.6, addWild: 0.6, wilderSpark: 0.8,
    stickyPrimeExpansion: 1.2, stickyMimicBig: 1.0, stickySmartSpark: 1.0, stickyDividends: 0.8,
    stickyRecyclerEncore: 0.8, stickyDeadeye: 0.7, stickyEchoScan: 0.6, stickyCannon: 0.6,
    stickyCollectorReach: 0.6, stickyPrecharge: 0.4, stickyWonderChest: 0.6,
    addSilver: { v: 0.4, to: 4, else: 0 }, addGold: { v: 0.5, to: 6, else: 0.1 },
    polish: { v: 0.6, to: 8, else: 0.2 }, consolidate: 0.1, prune: 0.2,
    addTreasure: 0.3, bigTreasure: 0.5,
    controlReturn: 0.4,
    treasureMap: { v: 0.8, from: 4, to: 14, max: 1, else: 0 }, hireGuide: 0.1, lightTheWay: 0.3,
    plantSeed: { v: 0.6, max: 2, else: 0.2 }, waterGarden: 0.5, addBee: 0.3, stickyHive: 0.6, stickyQueenBee: 0.6,
    digPond: 0.8, fishingGear: 0.9, hireFisher: 0.6, rainDance: 1.0, stickyLiveBait: 0.8, stickyFishFertiliser: 0.4
  };

  function cfgOf(strategy) {
    return {
      ...DEFAULTS, ...strategy,
      rollouts: { ...DEFAULTS.rollouts, ...(strategy.rollouts || {}) },
      expedition: { ...DEFAULTS.expedition, ...(strategy.expedition || {}) },
      favour: { ...AVOID_BY_DEFAULT, ...(strategy.favour || {}) },
      prior: strategy.usePrior === false ? {} : { ...DEFAULT_PRIOR, ...(strategy.prior || {}) },
      // "modes": [{ "if": { pond: true }, "use": { ...a whole strategy... } }]: while a mode's condition holds, that
      // strategy plays instead (its leanings, expedition rule, spell value, artifact order). First match wins.
      modes: (strategy.modes || []).filter(m => m && m.use && typeof m.use === "object").map(m => ({ if: m.if || {}, cfg: cfgOf({ ...m.use, modes: [] }) }))
    };
  }
  function live(cfg, s) {
    for (const m of cfg.modes || []) if (whenHolds(m.if, s)) return m.cfg;
    return cfg;
  }
  // favour entries: a number, or { v, from, to, max } (rounds as completed-round numbers; max = times taken)
  function favourFor(cfg, offer, s) {
    let v = entryValue(cfg.favour, offer, s) + entryValue(cfg.prior, offer, s);
    // situational leanings: "when": [{ "if": { expedition: true }, "favour": { hireGuide: 2 } }, ...] add on top
    for (const w of cfg.when || []) if (whenHolds(w.if || {}, s)) v += entryValue(w.favour, offer, s);
    return v;
  }
  // conditions: expedition (on an unfinished Expedition), livesMax / livesMin, roundFrom / roundTo (completed rounds),
  // pond, garden (true/false), owns (permanent upgrades), pieces (pool counts by family), depth (pond), bigs (Big
  // modifiers owned). All listed conditions must hold.
  function whenHolds(c, s) {
    const r = Math.trunc(Number(s.round) || 0);
    if (c.expedition != null && (!!(s.expedition && !s.expedition.done)) !== !!c.expedition) return false;
    if (c.livesMax != null && s.lives > c.livesMax) return false;
    if (c.livesMin != null && s.lives < c.livesMin) return false;
    if (c.roundFrom != null && r < c.roundFrom) return false;
    if (c.roundTo != null && r > c.roundTo) return false;
    if (c.pond != null && !!s.pond !== !!c.pond) return false;
    if (c.garden != null && (Array.isArray(s.seeds) && s.seeds.length > 0) !== !!c.garden) return false;
    // expedition stage: camps passed so far (0 before Base Camp, 1 after it, 2 after the Bridge)
    const passed = s.expedition && !s.expedition.done ? (s.expedition.campsPassed || 0) : -1;
    if (c.campsMin != null && passed < c.campsMin) return false;
    if (c.campsMax != null && passed > c.campsMax) return false;
    // artifact: true/false = owns any / none; "anvil" = owns that one
    if (c.artifact != null) {
      const own = Array.isArray(s.artifacts) ? s.artifacts : [];
      if (typeof c.artifact === "string" ? !own.includes(c.artifact) : (own.length > 0) !== !!c.artifact) return false;
    }
    // owns: { stickyCollectorReach: true, stickyWonderChest: false } = permanent upgrades taken / not taken
    for (const [id, want] of Object.entries(c.owns || {})) if (!!s[id + "Taken"] !== !!want) return false;
    // pieces: { collector: { min: 1 }, chest: { max: 0 } } = how many pieces of a family are in the pool (Big ones count)
    for (const [fam, lim] of Object.entries(c.pieces || {})) {
      const n = piecesOf(s, fam);
      if (lim.min != null && n < lim.min) return false;
      if (lim.max != null && n > lim.max) return false;
    }
    // depth: { min, max } = Fish Deeper level of the pond (no pond = never holds); bigs: { min, max } = Big modifiers owned
    if (c.depth) {
      if (!s.pond) return false;
      const d = Math.trunc(Number(s.fishGear) || 0);
      if (c.depth.min != null && d < c.depth.min) return false;
      if (c.depth.max != null && d > c.depth.max) return false;
    }
    if (c.bigs) {
      const n = (s.pool || []).filter(i => i && /^big[A-Z]/.test(String(i.type))).length;
      if (c.bigs.min != null && n < c.bigs.min) return false;
      if (c.bigs.max != null && n > c.bigs.max) return false;
    }
    return true;
  }
  // offers that add one more piece of a family (Big upgrades convert a piece, so they are not here)
  const ADDS_FAMILY = { addExpander: "expander", addRecycler: "recycler", addCollector: "collector", addMimic: "mimic", addDynamo: "dynamo",
    addDoubler: "doubler", addScanner: "scanner", addSniper: "sniper", addPayer: "payer", addWild: "spark", addTreasure: "chest", hireFisher: "fisher" };
  const FAMILY = { chest: ["treasure", "wonderchest"], spark: ["wild", "smart"], sniper: ["sniper", "deadeye"], payer: ["payer", "cannon"] };
  function piecesOf(s, fam) {
    const keys = FAMILY[fam] || [String(fam).toLowerCase()];
    return (s.pool || []).filter(i => i && i.kind !== "coin" && i.type !== "coin" && keys.some(k => String(i.type).toLowerCase().includes(k))).length;
  }
  function entryValue(table, offer, s) {
    const id = offer.spellArtifact ? `artifact:${offer.spellArtifact}` : offer.id;
    const f = table && table[id];
    if (f == null) return 0;
    if (typeof f === "number") return f;
    const r = Math.trunc(Number(s.round) || 0);
    if (f.from != null && r < f.from) return f.else ?? 0;
    if (f.to != null && r > f.to) return f.else ?? 0;
    if (f.max != null && timesTaken(s, offer) >= f.max) return f.else ?? 0;
    return f.v ?? 0;
  }
  function timesTaken(s, offer) {
    const name = typeof offer.name === "function" ? offer.name(s) : offer.name;
    return (s.chosenUpgrades || []).filter(l => typeof l === "string" && name && l.includes(`· ${name}`)).length;
  }
  function margin(s) {
    try { return currentGridResult().score / Math.max(1, s.threshold); } catch (e) { return 1; }
  }

  const bot = SIM.bot = {
    cfg: cfgOf({}),
    startRun(s, strategy, seed) {
      this.cfg = cfgOf(strategy);
      this.seed = seed;
      for (const id of strategy.startArtifacts || []) if (ARTIFACTS[id]) applyArtifactWithExtras(s, id);
      for (const id of strategy.startUpgrades || []) {
        const u = upgradesCatalog.find(x => x.id === id);
        if (u && (!u.valid || u.valid(s))) { u.apply(s); if (u.sticky) markStickyInHistory(s, u.id); }
      }
    },

    async pickOffer(s, strategy, seed) {
      const cfg = live(this.cfg, s);
      const offers = (s.upgradeOffers || []).filter(o => o && (!o.valid || o.valid(s) || o.wager));
      if (!offers.length) return null;
      const round = Math.trunc(Number(s.round) || 0);
      const seedBase = SIM.hashSeed(seed, round, s.upgradeOffers.map(o => o.id).join(","));
      const scored = [];
      for (const o of offers) {
        let v = 0, parts = {};
        if (o.wager) { v = cfg.wager ? 5 : -99; parts.rule = v; }   // Double Down (offered after losing a life in round 2 or 3): "wager": true takes it
        else if (tornSpellTriggers(o)) { v = cfg.spellValue; parts.spell = v; }
        else if (offers.length > 1 && cfg.rollouts.k > 0 && (cfg.rollouts.to == null || round <= cfg.rollouts.to) && (cfg.rollouts.from == null || round >= cfg.rollouts.from)) { v = await SIM.rolloutValue(o, s, this, cfg.rollouts, seedBase); parts.roll = +v.toFixed(2); }
        const fav = favourFor(cfg, o, s); v += fav; if (fav) parts.fav = fav;
        if (o.id === "repairForge") { const r = s.lives <= 1 ? 2.5 : s.lives === 2 ? 0.6 : 0; v += r; if (r) parts.repair = r; }
        if (o.spellArtifact) { const i = cfg.artifactPrefs.indexOf(o.spellArtifact); const a = i < 0 ? 0 : 0.6 - 0.06 * i; v += a; parts.pref = +a.toFixed(2); }
        const fam = ADDS_FAMILY[o.id], sat = fam && cfg.families && cfg.families[fam];
        if (sat) { const over = Math.max(0, piecesOf(s, fam) - (sat.free ?? 0)); if (over) { const d = (sat.step ?? 0) * over; v -= d; parts.family = -d; } }
        const corruption = s.corruptionOffers && s.corruptionOffers[o.id];
        if (corruption && cfg.corruption[corruption]) { v -= cfg.corruption[corruption]; parts.corruption = -cfg.corruption[corruption]; }
        scored.push({ o, v, parts, banned: cfg.forbid.includes(o.id) });
      }
      scored.sort((a, b) => b.v - a.v);
      let best = scored.find(x => !x.banned && !(x.o.wager && !cfg.wager));
      if (!best) {   // nothing acceptable is on offer: disclose it and take the least-bad legal pick
        best = scored.find(x => x.o.wager && cfg.forbid.length) || scored[0];
        if (cfg.forbid.length) { s.simForced = (s.simForced || 0) + 1; logStrategy(s, `(sim) forced pick: ${best.o.id}, every offer was excluded by the plan`); }
      }
      const name = o => { try { return typeof o.name === "function" ? o.name(s) : o.name; } catch (e) { return o.id; } };
      return {
        offer: best.o,
        log: { round, pick: best.o.id, options: scored.map(x => ({ id: x.o.id, name: name(x.o), v: +x.v.toFixed(2), ...x.parts })) }
      };
    },

    // A fast pick without look-ahead (leanings + survival rules), used inside look-ahead copies at their own shops.
    quickPick(s, rand) {
      const cfg = live(this.cfg, s);
      const offers = (s.upgradeOffers || []).filter(o => o && !o.wager && !o.control && !tornSpellTriggers(o) && o.id !== "treasureMap" && (!o.valid || o.valid(s)));
      let best = null, bv = -1e9;
      for (const o of offers) {
        let v = favourFor(cfg, o, s) + rand() * (cfg.quickNoise ?? 0.4);
        if (o.id === "repairForge") v += s.lives <= 1 ? 2.5 : s.lives === 2 ? 0.6 : 0;
        if (v > bv) { bv = v; best = o; }
      }
      return best;
    },

    // Expedition: press on toward the strategy's camp while it's safe; otherwise collect.
    campChoice(s, idx) {
      const e = live(this.cfg, s).expedition;
      const target = CAMP_INDEX[e.pressTo] ?? 1;
      if (idx >= target) return "collect";
      // minLives / minMargin: one number for every camp, or a list per camp ([Base Camp, Bridge, Summit])
      const at = v => Array.isArray(v) ? (v[Math.min(idx, v.length - 1)] ?? 0) : v;
      if (s.lives < at(e.minLives)) return "collect";
      if (margin(s) < at(e.minMargin)) return "collect";
      return "press";
    },
    artifactChoice(s, ids) {
      const prefs = live(this.cfg, s).artifactPrefs;
      const rank = id => { const i = prefs.indexOf(id); return i < 0 ? 99 : i; };
      return rank(ids[0]) <= rank(ids[1]) ? 0 : 1;
    },
    windGrab() { return true; },

    // Stack the Deck: redraw curses/corruptions first, then the weakest coins.
    chooseReturn(s) {
      const cells = s.grid.map((c, i) => ({ c, i })).filter(({ c }) => c && c.revealed && !c.seedId && !c.bankCell && !c.pondCell);
      const bad = cells.filter(({ c }) => c.kind === "modifier" && (isCurseType(c.type) || isCorruptionType(c.type)));
      const coins = cells.filter(({ c }) => c.kind === "coin").sort((a, b) => coinValue(a.c) - coinValue(b.c));
      const avg = coins.length ? coins.reduce((t, x) => t + coinValue(x.c), 0) / coins.length : 0;
      const weak = coins.filter(x => coinValue(x.c) < avg * 0.35);
      return [...bad, ...weak].slice(0, 2).map(x => x.i);
    },
    chooseSwap() { return []; },
    chooseStart(s) {
      const order = ["bigExpander", "expander", "columnExpander", "wilder", "wild", "bigPayer", "bigCannon", "payer", "cannon", "fisher", "treasure", "wonderChest"];
      const mods = s.grid.map((c, i) => ({ c, i })).filter(({ c }) => c && c.revealed && c.kind === "modifier" && !c.chained && !isCurseType(c.type));
      for (const t of order) { const m = mods.find(x => x.c.type === t); if (m) return m.i; }
      return mods.length ? mods[0].i : 0;
    }
  };
  SIM.cfgOf = cfgOf;
})();
