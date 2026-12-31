# Energy Bank

Code:
- `src/core/algorithms/energyBank.ts`;
- the start's input `recovery.withoutSleep` in `src/server/pipeline/scores.ts` (`scoreRecovery`).

Tests:
- `energyBank.test.ts`;
- "the Energy Bank counts last night's sleep once" in `pipeline.test.ts`.

The Energy Bank is a 0–100 reserve for the waking day. It starts at wake from how well your body recovered and how
well you slept, counting the sleep once. Time awake, heart-rate load and high stress spend it. Calm, still minutes and naps put a little back. The output is the intraday curve, the current value and the three biggest drains.

It is a heuristic with no published model behind it: the shape follows another app's Energy Bank, and the constants are tuned against the seed so that a typical day ends between 15 and 40.

## Flow

```mermaid
flowchart TB
  R["Recovery from its body signals (its sleep term left out)"] --> S0["Start at wake = 0.6 × that + 0.4 × sleep performance"]
  SP[Sleep performance 0–100] --> S0
  S0 --> LOOP{Each minute from wake to until}
  LOOP --> NAP{Inside a nap?}
  NAP -->|yes| K4[+ k4]
  NAP -->|no| K0[− k0 basal]
  K0 --> K1["− k1 × Edwards zone weight, or − kStep × steps below zone 1 (v61)"]
  K1 --> ST{Stress this minute}
  ST -->|≥ 2| K2[− k2]
  ST -->|< 1| K3[+ k3]
  ST -->|1 to 2, or not scored| N[no change]
  K4 --> C[Clamp to 0–100]
  K2 --> C
  K3 --> C
  N --> C
  C --> LOOP
  K1 -.-> D[Drain episodes: workout name, Activity, Stress]
  K2 -.-> D
  D --> TOP[Top 3 by points drained]
```

## Formula

1. **Start** (*scoring version 20*). E₀ = clamp(0.6 · R_body + 0.4 · sleep performance, 0, 100) at the minute of wake,
   which is the main sleep's end (`energyStart`).
   - **R_body** is today's Recovery computed without its own sleep term: `recovery()` with no `sleepPerf` and
     `omit: ["sleep"]`. The remaining terms (HRV, resting HR, breathing, skin temperature) renormalise, and sleep is
     left out on purpose, so with every body signal there is no missing-input scaling (*version 37*;
     [recovery-missing-inputs](recovery-missing-inputs.md)). The pipeline stores it as `recovery.withoutSleep`.
   - On a night without sleep data it is the shown Recovery's body terms, scaled against the four body terms only
     (before version 37 it equalled Recovery).
   - Before version 20, E₀ used the shown Recovery, so last night's sleep counted twice (see "Why version 20").
2. **Each minute** *m* from wake until `until`:
   - **Inside a nap:** E += k₄ × the share of the nap spent asleep, until 90 minutes asleep have counted (`maxNapAsleepMin`, version 75; the whole session counted before, with no cap, so a sick afternoon in bed ended above a healthy day). Nothing else applies.
   - **Otherwise:**
     - E −= k₀, the basal drain of being awake.
     - E −= k₁ × w(m), where w(m) is the Edwards zone weight, 0–5, of the minute's mean HR (`strain.zoneWeight`, by Karvonen %HRR).
     - Where w(m) is 0, E −= kStep × the minute's steps (*version 61*). In zone minutes the heart rate already has them.
     - Below 20 (`lowFrom`), each of these drains is multiplied by E ÷ 20 (*version 61*), so a low bank keeps falling without sitting at 0.
     - If the minute's stress is ≥ 2, E −= k₂. If it is < 1 (calm and still), E += k₃. Medium stress and unscored minutes change nothing.
     - Since stress scoring version 13 ([stress](stress.md)), a "high" minute must be part of 2 or more in a row and is judged against your usual still level, so calm days drain less. In simulation, a calm desk day with everyday heart-rate changes ended at 30 instead of 25 (no stress drain at all: 36); on the demo data 96 of 170 days end inside 15–40.
   - Clamp E to [0, 100].
3. **Curve.** `curve[m]` is E at the end of minute *m*, and is `null` before wake and from `until` on. `current` is the last computed level.
4. **Drains.** Every k₁, kStep or k₂ deduction is attributed to an episode:
   - HR load inside a workout goes to that workout's label, for example "Tempo run";
   - other HR load, and steps, go to "Activity";
   - high stress goes to "Stress".

   Minutes with the same label join one episode when the gap between them is at most 5 minutes. `topDrains` is the three episodes with the most points drained, largest first. The basal drain is not an episode, since it would top the list every day.

**The basal drain k₀ is not in the plan's spec.** Without it, a weekend rest day has almost no HR load and no stress, and it recharges all day from calm minutes, so it ends *above* where it started. That is the opposite of what a reserve should do. One extra constant fixes it.

## Inputs

| Input | Unit | Notes |
|---|---|---|
| `start` | unix seconds | Local midnight; the same minute grid as `stress()`. |
| `wake` | unix seconds | The main sleep's end. |
| `until` | unix seconds | `bankUntil` (version 54): the next main sleep's start, before or after midnight, at most 24 h after wake. With no next sleep synced yet while the next day is the live one, on past midnight while you are moving: to 30 minutes after the last step, and no further than the latest heart rate + 60 s. A past day with no next sleep (the band off that night) ends at its last heart rate + 60 s, or midnight. The grid runs on into the next day's minutes when `until` is past midnight. |
| `recoveryWithoutSleep` | 0–100 | Today's Recovery from its body signals only (`recovery.withoutSleep`). Without a Recovery, the pipeline gives the Energy Bank a reason code. |
| `sleepPerformance` | 0–100 | Last night's sleep performance (since version 58 limited on short nights, so the bank starts lower after one). |
| `unplacedSteps` | `{ count, end }` | Steps known only from the day's total (version 64); none on a day with its minute steps. |
| `steps` | per minute | Stage 1's `steps` series, the same minutes Stress uses (version 61). |
| `load` | zone weight 0–5 per minute, or null | `minuteLoad(minuteMeanHr(hr, start, end), restingHR, maxHR)`, with the same resting HR and HRmax as Strain. |
| `stress` | 0–3 per minute, or null | `stress(...).minutes`. |
| `naps` | `{ start, end }[]` | Non-main sleep sessions after wake: the session's start and end, and its minutes asleep (`asleepMin`; unknown counts as all asleep). Since version 53 a session within 2 h of the night is part of it, not a nap (§ Why version 53). |
| `workouts` | `{ start, end, label }[]` | Optional; only for drain labels. |

## Constants

All of these live in `energyBankConfig`.

| Constant | Value | Kind |
|---|---|---|
| `wRecovery`, `wSleep` | 0.6, 0.4 | spec. Since version 20, wRecovery applies to Recovery without its sleep term |
| `k0` | 0.025 per awake minute | *tunable*: 16 h awake costs 24 points (38 before version 61) |
| `kStep` | 0.0015 per step below zone 1 | version 61, *tunable*: 8,000 everyday steps cost 12 |
| `k1` | 0.12 per minute per zone weight | *tunable*: a 45 min tempo run at about zone 3 costs 16 (0.08 before version 61) |
| `lowFrom` | 20 | version 61, *tunable*: below it every drain shrinks in proportion |
| `k2` | 0.08 per high-stress minute | *tunable*: an hour of high stress costs 4.8 |
| `k3` | 0.01 per calm still minute | *tunable*: 400 calm minutes give back 4 |
| `maxHoursAwake` | 24 h | version 54: the longest a bank runs after wake |
| `awakeAfterStepMin` | 30 min | version 54: past midnight, before a sleep syncs, the live bank runs this long after the last step |
| `k4` | 0.25 per minute asleep in a nap | *tunable*: 30 minutes asleep give back 7.5, plus the basal the nap skips |
| `maxNapAsleepMin` | 90 | version 75; *tunable*: one sleep cycle, at most 22.5 points a bank |
| `stressGapMin` / `workoutTailMin` | 60 / 30 | version 75; *tunable*: stress minutes this close are one drain, and load this soon after a workout is the workout's |
| `episodeGapMin` | 5 | *tunable* |
| Stress thresholds | 1, 2 | from `stressConfig` |

**Calibration.** Version 61's are in § Why version 61. The first constants were swept on `data/demo.db` with Recovery fixed at 60, because the demo DB had no `daily_scores` yet. Sleep performance came from `restFromTotals` on each main sleep. Over 178 scored days, the end-of-day level was:

| p10 | p25 | median | p75 | p90 | in [15, 40] |
|---|---|---|---|---|---|
| 14.2 | 20.9 | 27.2 | 31.3 | 36.8 | 152 of 178 |

The days below 15 are the training block (two sessions or long rides), the short-sleep week and the hardest weekday sessions. The days above 40 are the illness week, with naps and no workouts, and quiet weekend days. With real Recovery, the training block and illness days start lower, so their ends drop further. Re-check this table once U10 writes real Recovery.

## Edge rules

- **Wake before `start`** starts the curve at minute 0. **`until` before wake** gives an empty curve, and `current` is the start level.
- **A nap overlapping a workout** counts as a nap.
- **Clamping** applies each minute, so a drained bank recharges from 0, not from a negative value. Drain amounts are what the level lost.
- **Missing minute steps** (*version 64*). A day whose per-minute steps are incomplete has no Stress
  ([stress](stress.md) § Why version 64), so its bank has no stress drain and no calm recharge. Its missing steps
  (daily total − minute steps) are spread evenly over the minutes from wake to midnight that have no steps, zone load or nap
  (`unplacedSteps`); they are in no drain episode, since their time is unknown. The bank keeps its value, the row is
  marked `stepsMissing`, and Home says so. A bank that runs past midnight into such a day is marked too, without
  spreading that day's steps. Checked by deleting the steps from 56 complete real days: the bank ends 3.6 points off on
  average (1.9 high, 9.9 at most). Leaving the missing steps out was 9.1 off, and version 63 3.8 (13.8 at most).

## Worked examples

1. **The test day.** Recovery from its body signals 70 and sleep performance 80 give E₀ = **74**. Awake 07:00–23:00 at medium stress with no load, it ends at 74 − 960 × 0.025 = **50**. A workout at zone weight 3 for 18:00–19:00 costs another 60 × 3 × 0.12 = 21.6, ending at **28.4**, and tops the drains as its own label.
2. **Seeded Wednesday, 2026-09-30, a rest day** (version 20).
   - Recovery is 91.9, or 94.0 from its body signals alone. Sleep performance is 90.4.
   - E₀ = 0.6 × 94.0 + 0.4 × 90.4 = **92.5**, and it ends at **54.0**.
   - Top drains: Activity 3.0, Stress 2.6, Activity 2.3.
   - Here the sleep term was *below* the other terms' average, so leaving it out raises the body-signal Recovery (see
     "Why version 20").
3. **Seeded Saturday, 2026-09-26, with a ride.**
   - Recovery is 56.6, or 55.0 from its body signals. Sleep performance is 90.9.
   - E₀ = **69.9**, and it ends at **39.1**.
   - Top drains: Ride 13.9, Activity 1.7.

## Why version 70: minute steps added up to too much

Each minute keeps the larger of band and phone, which are slightly out of step, so the minutes add up to 17 % more than Google's total on the
owner's days (8 to 35 %). `stepsToTotal` scales them down to the total, but never below 0.7 of the minutes (`minStepScale`), since early in the day the total can lag.
The owner's bank ends 0.9 points higher on average, 2.7 at most. Strain reads the unscaled minutes: a pace is true whichever device
measured it.

## Why version 61: the bank mostly counted hours

**The problem.** On the owner's data, being awake cost 39 points a day, stress 7 and heart-rate load 1. The end of the day
was close to "the morning's level minus a constant", whatever the day held. And a low start reached 0 by the afternoon
and stayed there: 5 of 68 evenings, up to 8 hours on a simulated sick day.

**The change.** Three constants and one rule:
- time awake costs less (`k0` 0.04 → 0.025) and heart-rate load more (`k1` 0.08 → 0.12);
- everyday steps, too gentle for zone 1, cost a little (`kStep`);
- below 20 every drain shrinks in proportion to the level.

**Swept** on the owner's days, the demo user and generated days (`__sim__/days.ts`), for a median day still ending at 15–40, a
rest day ending below its start, time awake under half of a training day's drain, and no evening at 0. The first
`kStep` tried, 0.001, left the owner's median at 41.8, so 0.0015.

| | v60 | v61 |
|---|---|---|
| Owner: median end of day; evenings at 0 | 34; 5 of 68 | **38; 0** |
| Demo: median end of day; evenings at 0 | 30; 5 of 170 | **31; 0** |
| Time awake's share of the drain, demo's 10 hardest days / owner's | 63 % / 76 % | **35 % / 54 %** |
| Generated, a calm desk day: end; time awake's share | 35; all of it | 36; 67 % |
| Generated, a day with a run | 18; 76 % | **16; 44 %** |
| Generated, two workouts | 8; 58 % | **7; 31 %** |
| Generated, illness: longest time under 1 | 491 min | **0** |

**Limits:**
- **On a quiet day the hours awake are still most of the drain.** Nothing else happened, so that is right. The owner is lightly
  active, so even their hardest days sit just above half.
- **The morning still decides much of the evening:** the correlation of start and end went only from 0.85 to 0.84 for the
  owner and from 0.82 to 0.73 for the demo user.
- **A quiet desk day can end just above 40** (30–45 in `stress.test.ts`; it was inside 15–40): nothing was spent. The 15–40
  target is for the median day.
- One owner day ends above its start (78 → 80): it has a two-hour nap.
- The constants are still tuned, not validated; outcome data would be needed for that.

## Version 59: load from 40 % of reserve

Zone weight 1 starts at 40 % of heart-rate reserve (was 50 %), so easy activity drains a little. `k1` is unchanged: the
average end of day went from 31.1 to 30.3 on the owner's data (version 57 to 59, so it includes version 58's shorter-night
starts), and the median from 30.0 to 29.6 on the demo user. Days ending at 0–1 did not change (5 and 7).

## Why version 54: the bank stopped at midnight

**The problem.** The bank ran on the calendar day's minutes and stopped at tonight's bedtime only when that was before
midnight; otherwise at midnight. Two groups lost part of their day:
- **After-midnight sleepers:** the time from midnight to bed was in no bank, and the day's value was read at midnight.
  The owner went to bed after midnight on 7 of the first 10 band nights (00:08 to 02:23, 8 to 143 minutes unseen).
  At midnight Home moved to the new date, which has no sleep yet, so the card read "awaiting sleep sync" until
  morning.
- **Night-shift workers** (asleep 08:00–16:00): each bank ran 16:00–24:00, so the shift, half of the waking hours,
  was in none, and nothing showed during it (audit E5, a simulation).

**The fix.**
- **The window (`bankUntil`):** day D's bank runs from D's wake to the next main sleep's start, across midnight, at
  most 24 hours. With no next sleep synced yet while D+1 is the live day, it runs on past midnight while you are
  moving: to 30 minutes after the last step (`awakeAfterStepMin`), and no further than the latest heart rate. Someone
  already asleep takes no steps after midnight, so their bank isn't drained on through the night before the sleep
  syncs. A past night with no sleep (the band off) still stops at the day's last heart rate, so no drain is invented
  after the band comes off.
- **The pipeline:** stage 2 scores D's bank once D+1's stress is scored, on a grid of D's minutes followed by D+1's.
  D+1's workouts and naps before `until` count. The bank is a leaf, so scoring it a day later changes nothing else.
- **Home:** before today's sleep has synced, the card shows yesterday's bank while it is still running past midnight,
  "Started at … yesterday".

**On the demo database:**
- 40 days (its weekend late nights, 2–69 minutes past midnight) now end at bed, up to 2.4 points lower; nothing else
  moved.
- A copy with five nights replaced by day sleeps 08:00–16:00: every waking minute is in a bank (version 53: half),
  each bank running 16:00 to 08:00.
- Synced to 01:00 with steps until 00:40, Home shows the previous day's bank still running (to the latest heart rate,
  00:50). Without those steps (asleep since 23:10) it stops at midnight and the card waits for the sleep. Once the
  night syncs, the bank ends at the bedtime and Home shows today's.

**On the owner's data:** of the 3 days with a bank so far, Oct 11 (bed 00:10) ends at 69.7 instead of 70.1 at
midnight; Oct 12 (bed 22:33) and Oct 13 are unchanged.

**Not covered:**
- Until a sleep syncs, the live bank drains on through the 30 minutes after the last step, even if you fell asleep in
  them; the synced sleep then corrects it.
- Sitting still for over 30 minutes after midnight pauses the live bank until the next step.
- The Recovery and Sleep cards still move to the new date at midnight, since last night hasn't happened yet.

## Why version 53: a broken night read as a night and a nap

**The problem.** Google can return one night as two or three sleep sessions, for instance when someone wakes at 04:30,
is up for an hour and sleeps again until 08:00. Only one session is main (`map.ts`), so the rest were naps. The bank
started at the first piece's end and recharged through the second at k₄, with no drain. The night's sleep performance
saw only the first piece, so it was low, but the "nap" outweighed that. A broken night ended the day with a fuller
bank than an unbroken one. The same split halved Sleep's night (audit S2): sleep performance, the hypnogram, the
ledger (the piece was credited to the next day as a nap) and the planner's nap offset.

Re-measured on version 52 (a calm day, Recovery 60, need 7.5 h; the night 00:30–08:00 with 04:30–05:30 awake):

| Read as | Sleep performance | Bank 08:00 | Bank 23:00 |
|---|---|---|---|
| one night (version 53) | 79 | 67.5 | 40.5 |
| main 00:30–04:30 + "nap" 05:30–08:00 (version 52) | 66 | **98.0** | **71.0** |
| an unbroken night, for comparison | 86 | 70.3 | 43.3 |

**The fix.** `joinNight` (`src/core/scoring/sleep.ts`): a non-main session starting within 2 h after the night's end,
or ending within 2 h before its start, is part of the night, and the night extends to it. This repeats, so three
pieces chain, and it works across midnight. The pipeline's main session then spans every piece:
- asleep minutes are summed;
- the gaps are awake;
- stages count only when every piece has them, with each gap an awake segment.

The bank starts at the last piece's end. The pieces are no longer naps anywhere (the bank, the ledger, the planner's
nap offset, the timeline). The regularity index still reads the raw sessions, so a gap stays awake there.

**The threshold.** The owner's history (local copy, Mar–Oct, Health Connect before the band) had 35 non-main
sessions after a main sleep. The gap to the second sleep:

| Gap | Sessions |
|---|---|
| under 30 min | 7 |
| 30–60 min | 9 |
| 1–2 h | 8 |
| 2–3 h | 4 |
| over 3 h, or an afternoon | 7 |

Five more sessions sat *before* a main, for example 01:07–02:43, then the main from 03:08. Joining at each gap:

| Gap | Nights joined | Left as naps |
|---|---|---|
| 1 h | 19 | 19 |
| **2 h** | **27** (30 pieces, 41.9 h of sleep) | 10: six afternoon or late-morning naps, and four after 2–3 h awake |
| 3 h | 30 | 8; a piece can then chain to the wrong night |

2 h joins every back-to-bed piece under 2 h, and leaves every afternoon nap a nap. None of the band's 10 nights since
Oct 4 changes. The one nap (Oct 11, 16:00–17:57) stays a nap.

**On the demo database** nothing moved but the version stamps (golden test): its naps are all afternoons. A copy with
night 120 split by an hour awake:
- the day ended at 24.0, against the unsplit night's 25.4 (version 52: 73.8);
- sleep performance was 86.2, against 90.9 (version 52: 63.7);
- the piece is not a nap, so the planner's nap offset is 0 (version 52: 33 minutes);
- the hypnogram shows the whole night with the hour awake.

**Not covered:** a back-to-bed sleep after more than 2 h awake still reads as a nap. Nap recharge itself is still
uncapped and counts time in bed (audit E4).

## Version 21: stress no longer drains for coffee, heat, illness or exercise

The Energy Bank code is unchanged, but it reads the corrected stress minutes (`stress.md` § "Why version 21"). On
generated days (median end of day):

| Day | v20 | v21 |
|---|---|---|
| Calm desk day | 30 | 30 |
| Stressful workday | 25 | 27 |
| Heavy coffee | 13 | 28 |
| Illness: reaches 0 at / minutes at 0 | 13:36 / 566 | 19:24 / 200 |
| Hangover: minutes at 0 | 493 | 43 |
| Two workouts | 0 | 2 |

A low start still empties the bank on a sick day by evening. That comes from Recovery and the basal drain, not from
"stress".

## Why version 20: sleep counted twice

**The problem.** E₀ was 0.6 × Recovery + 0.4 × sleep performance, but Recovery already has a sleep term (weight 0.15,
against your usual night since version 17). With the real `recovery()` at typical baselines:
- one sleep-performance point moved E₀ by **0.69, not 0.4**. 42% of that came through Recovery;
- a bad night (88 → 60, normal HRV) cost **19.5** points of starting energy;
- sleep explained a third or more of E₀'s night-to-night variation in simulation (0.33–0.43, depending on the noise
  assumed).

**Three designs tested.** Simulated nights, and all 170 seed days replayed through the real `energyBank()` (the replay
matched the stored results to within 0.4 points):

| | v19: 0.6 × Recovery + 0.4 × sleep | Fix list: Recovery alone | **v20: 0.6 × Recovery without its sleep term + 0.4 × sleep** |
|---|---|---|---|
| Bad night (88 → 60), normal HRV | −19.5 | −13.9 | **−11.2** |
| The same bad night at HRV −2 … +2 SD | varies with HRV | −8.7 … −13.9 | **−11.2 every time** |
| HRV dip (−2 SD, resting HR up) with normal sleep | −24.6 | −41.1 | −27.2 |
| A chronic poor sleeper's usual night (78 vs 88) | −4.0 | 0 | −4.0 |
| Sleep's share of the variation (simulated nights) | 0.33–0.43 | 0.21 | 0.21–0.25 |
| Seed: mean start | 70.9 | 57.1 | **70.7** |
| Seed: days ending in 15–40 / at 0 (of 170) | 95 / 7 | 64 / **42** | 90 / 9 |

**Why "Recovery alone" was rejected** (the fix list's suggestion):
- **Sleep would count only relative to your usual.** Recovery's sleep term is relative to your own average, so a
  chronic poor sleeper's starting energy would never show their poor sleep.
- **The cost of a bad night would depend on HRV.** The logistic squashes the sleep term when HRV is far from usual.
- **The start would become mostly an HRV score.** An HRV dip with normal sleep would cost 41 points.
- **The scale would drop about 14 points.** 42 of 170 seed days would end at 0, and the drain constants would need
  re-tuning with nothing to tune them against.

**Why version 20:**
- Sleep counts once, at the intended 0.4 weight, linearly and whatever the HRV.
- The physiology part keeps the 0.6.
- The scale, and so the calibration of k₀–k₄, is unchanged.

**The cost of this design:**
- **E₀ uses a Recovery the app doesn't show.** `withoutSleep` is the weighted average of the body terms. It is not
  "Recovery minus sleep": when last night's sleep term was below the body terms' average, leaving it out *raises* the
  value (2026-09-30: 91.9 → 94.0). On the seed the two differ by 2.3 points on average, 6.7 at most.
- **Neither 0.4 nor 0.69 is validated.** Version 20 implements the intended weights; only outcome data (the planned
  "How do you feel? 1–5" check-in, fix #29) could show whether they are right.

## Sources

- Edwards S. *The Heart Rate Monitor Book*. 1993. Zone weights 1–5 by %HRR, ported in `src/core/scoring/strain.ts`.
- Another app Energy Bank: the design target only; no coefficients are used.
