# Forge the Odds: ranked-run checker

Every ranked run since build 235 starts from a seed that the server hands out, and the game sends its choices with the score:
each draw, shop pick, Ignite start, return/swap choice, wind page and camp choice, plus a checkpoint per round.
Every 15 minutes this checker picks up the new top scores and replays each one in the exact game build it was
played on (with the visuals stripped, so a long run takes seconds). Each run gets one of three results:

| Result | Meaning | What happens |
|---|---|---|
| **verified** | Same seed + same choices give the same rounds, the same score every round and the same best score | Nothing; the score stays |
| **rejected** | Anything differs, or the choices can't be played | The score is removed from the boards |
| **error** | The checker couldn't replay it, usually because that build isn't in `builds/` yet | Tried again (3 times), then left for you |

Scores show on the board right away and are removed if the check fails.

## One-time setup

1. **Create a GitHub repository**, e.g. `forge-the-odds-checker`.
   * **Public** is simplest: Actions minutes are free. The repo holds only the game file (already public on your site) and
     this checker; the keys live in GitHub's encrypted secrets, never in the files.
   * **Private** works too, but the free plan has 2,000 Actions minutes a month. Change the schedule line in
     `.github/workflows/verify.yml` to `"0 * * * *"` (hourly).
2. **Upload the files** (Add file → Upload files → drag in everything from this folder). Keep the folder layout:
   `verify.mjs`, `package.json`, `package-lock.json`, `README.md`, `sim/…`, `builds/…`.
   The schedule file sits in a hidden folder (`.github`), which Finder and Explorer often don't show, so add it by
   hand: Add file → Create new file → name it `.github/workflows/verify.yml` → paste the contents of that file
   (a copy, `verify.yml`, is next to this README; you can delete that copy afterwards) → Commit.
3. **Add two secrets**: Settings → Secrets and variables → Actions → New repository secret:
   * `SUPABASE_URL`: `https://sxxoafpmzgrfknpnmxic.supabase.co`
   * `SUPABASE_SERVICE_KEY`: the **secret** key from Supabase: Project Settings → API Keys → *Secret keys*
     (`sb_secret_…`), or the legacy `service_role` key. Never put this key in the game or anywhere public.
4. **Try it**: Actions tab → *Check ranked runs* → *Run workflow*. The log lists each run checked and its result.
   When there's nothing to check, the run stops after a few seconds ("Nothing to check.").

## Every new release

Before you upload a new version of the game, add its file here as **`builds/<build number>.html`**
(this update is build 235; the build number shows when you hover over the version number in the game). Use the exact file
you deploy to Netlify (the CrazyGames version runs the same game, so it's covered by the same file). Keep the old
build files: runs played on them may still be waiting.

If a build file was missing, those runs end up as *error*. Once you've added the file, put them back in the queue:

```sql
update private.coin_forge_normal_runs set verify_status = 'pending', verify_attempts = 0 where verify_status = 'error';
```

## Looking at the results (Supabase SQL editor)

```sql
select submitted_at, result_name, result_round, result_multiplier, game_build, verify_status, verify_note
from private.coin_forge_normal_runs
where verify_status is not null and verify_status <> 'skipped'
order by submitted_at desc
limit 50;
```

If a score was ever rejected by mistake, put it back with its run token (shown as `token` in the checker's log):

```sql
select public.coin_forge_restore_rejected_run('<run token>');
```

## Good to know

* GitHub may start scheduled runs a few minutes late, and it turns off schedules in a public repo after 60 days without
  any commits. Adding each new build file counts as activity; if it does get switched off, the Actions tab has an
  *Enable workflow* button.
* The checker only reads and reports through two database functions that need the secret key; the game's public
  key can't call them.
