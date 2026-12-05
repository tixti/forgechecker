// Forge the Odds replay checker: replays one ranked run from its server seed and choice log, inside the real game build
// with presentation stripped (sim_engine.js). Returns the replay's own log, round and best score.
// Log entries: d:<round> · u:<upgradeId> · c:<chooseReturn|chooseSwap>:<i,j> · s:<index> · w:<1|0> · e:<choice>:<art|->
//              k:... checkpoints (written by the game; compared, never followed)
window.FTO_REPLAY_RUN = async (seedHex, log) => {
  SIM.install();
  resetGame();
  animationSpeed = 40;
  FTO_REPLAY.start(seedHex);
  const q = log.filter(e => typeof e === "string" && !e.startsWith("k:"));
  let i = 0;
  const settle = async () => { for (let k = 0; k < 8; k++) await SIM.macro(); };
  const fail = msg => ({ ok: false, msg, at: i, entry: q[i], round: state.round, phase: state.phase, log: (state.replayLog || []).slice() });
  const campPending = () => state.phase === "result" && state.lives > 0 && expeditionCampPending();
  for (let guard = 0; guard < 100000 && i < q.length; guard++) {
    const e = q[i], t = e.slice(0, 1), rest = e.slice(2), [a, b] = rest.split(":");
    if (t === "d") {
      if (campPending()) return fail("a camp choice is missing before this draw");
      if (state.phase === "result") { continueAfterResult(); await settle(); continue; }
      if (state.tornWindOffer) return fail("the wind page is unresolved before this draw");
      if (state.phase !== "ready") { await settle(); if (state.phase !== "ready") return fail("not ready to draw"); }
      if (Number(a) !== state.round) return fail("draw for the wrong round");
      i++;
      let bad = null;
      await SIM.playRound(SIM.bot, { reseed: null, decide: (kind) => {
        const x = q[i] || "", xt = x.slice(0, 1), [xa, xb] = x.slice(2).split(":");
        if (kind === "start") { if (xt !== "s") { bad = "expected an Ignite start, log has " + x; return null; } i++; return Number(xa); }
        const want = kind === "return" ? "chooseReturn" : "chooseSwap";
        if (xt !== "c" || xa !== want) { bad = "expected " + want + ", log has " + x; return []; }
        i++; return xb ? xb.split(",").filter(Boolean).map(Number) : [];
      } });
      if (bad) return fail(bad);
      await settle();
      continue;
    }
    if (t === "u") {
      if (state.phase === "result" && !campPending()) { continueAfterResult(); await settle(); continue; }
      if (state.phase !== "upgrade") { await settle(); if (state.phase !== "upgrade") return fail("not at the shop"); }
      i++; await chooseUpgrade(rest); await settle(); continue;
    }
    if (t === "w") {
      if (!state.tornWindOffer) { await settle(); if (!state.tornWindOffer) return fail("no wind page to resolve"); }
      i++; resolveWindPage(a === "1"); await settle(); continue;
    }
    if (t === "e") {
      if (!campPending()) return fail("no camp to resolve");
      const ex = state.expedition, idx = ex.pendingCamp, camp = EXPEDITION_CAMPS[idx];
      if (!ex.lootPlan || ex.lootPlan.camp !== idx) ex.lootPlan = { camp: idx, ...planExpeditionLoot(state, camp) };
      const pick = artifactChoiceItem(ex.lootPlan);
      if (pick && b !== "-") pick.choice = Number(b);
      i++; resolveExpeditionCamp(a); await settle(); continue;
    }
    return fail("unexpected entry");
  }
  // the run is over: "Continue" on the last result shows the final screen, as it did for the player
  if (state.phase === "result" && state.lives <= 0) { continueAfterResult(); await settle(); }
  return { ok: true, log: (state.replayLog || []).slice(), round: state.round, best: state.bestMultiplier, phase: state.phase, lives: state.lives };
};
