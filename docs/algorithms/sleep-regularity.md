# Sleep Regularity Index

Code: `src/core/algorithms/sleepRegularity.ts`. Tests: `sleepRegularity.test.ts`.

The Sleep Regularity Index (SRI) measures how likely you are to be in the same state, asleep or awake, at the same clock time on consecutive days. It comes from Phillips et al. (2017). It replaces noop's 1 − CV-of-duration consistency, which only sees how long you slept and not when. Windred et al. (2024) found SRI a stronger predictor of mortality than sleep duration, and Healthspan uses it as an input.

## Flow

```mermaid
flowchart LR
  S[Sleep sessions, main and naps] --> M[Minute grid over 7 noon-to-noon days: asleep or awake]
  W["Each day's night: a main sleep, or spent awake? (version 44)"] --> C{Known?}
  C -->|yes| P
  C -->|no| X[Day skipped]
  M --> P[Pairs t, t + 24 h where both days are covered]
  P --> SRI[SRI = −100 + 200 × share of pairs in the same state]
  SRI --> D[Display: max 0, SRI]
  SRI --> K[sleep.rest consistency: display / 100]
  SRI --> H[Healthspan input: raw SRI]
```

## Formula

1. Split the window into N days × 1,440 minutes, starting at `windowStart`, which is local noon at the start of the first day. Each "day" runs noon to noon, so a night's sleep sits inside one day instead of straddling two. Minute *m* starts at `windowStart + 60m` and is **asleep** when any session satisfies `start ≤ minute start < end`. Every other minute is **awake**.
2. For each day *d* from 0 to N − 2, and only when days *d* and *d* + 1 are both covered, compare each minute with the same minute 24 h later.
3. SRI = −100 + 200 × (pairs in the same state ÷ pairs compared).
4. When no pair of consecutive covered days exists, the result is null.

This is Phillips et al.'s definition, SRI = −100 + 200 / (M(N − 1)) · Σⱼ Σᵢ δ(sᵢ,ⱼ, sᵢ,ⱼ₊₁), with M = 1,440 epochs. The only change is that the denominator counts pairs actually compared, so days without data drop out.

- **Range.** SRI runs from −100 to 100. A person who keeps an identical schedule every day scores 100. A random schedule scores about 0. A schedule that alternates 12 h apart scores below 0.
- **Display.** The UI shows max(0, SRI) on a 0–100 scale.
- **Sleep performance.** `sriConsistency(sri)` returns max(0, SRI) / 100 on [0, 1], for `sleep.rest()`'s `consistency` parameter. U10 wires it in, with a `scoring_version` bump.
- **Healthspan** takes the raw SRI. Its curve is flat below 65, so the sign does not matter there.

## Inputs

| Input | Unit | Notes |
|---|---|---|
| `sessions` | `{ start, end }`, unix seconds | Every sleep session that touches the window: main sleeps **and naps**. Parts outside the window are clipped. |
| `windowStart` | unix seconds | Local noon that starts the first day. For the score on day D (the wake day), the pipeline uses noon of D − 7, so the last day ends at noon on D. |
| `covered` | `boolean[]`, one per day | Defaults to 7 × `true`. Set a day to `false` when there is no data that day (band not worn), so its pairs are skipped rather than counted as awake. |

**Naps count as sleep.** SRI is defined over every epoch of the 24 h day, and a nap is sleep at an irregular time, which is what SRI measures. UK Biobank's accelerometer SRI cannot tell naps apart either, so including them keeps us comparable to the SRI that Healthspan's curve was fitted on. The cost is that one nap lowers SRI by about (2 × nap minutes) ÷ (6 × 1,440) × 200, which is 2.8 points for a 1 h nap in a 7-day window.

**What counts as covered** (*since version 44*, `nightCovered`). The pipeline (`sleepRegularity` in `src/server/pipeline/scores.ts`) marks a noon-to-noon day covered when we know how its night went:
- a **main sleep** overlaps it (a day sleeper's main sleep crossing noon covers both days it touches); or
- its night was **spent awake**: no session, and the band showed you up and about from midnight to 06:00 (`awakeAllNight`, version 25; [sleep-need](sleep-need.md) § A night spent awake).

Naps alone don't cover a day, since the night is still unknown. Daytime wear doesn't matter: unworn daytime minutes count as awake, as they would anyway (a nap taken without the band is missed). *Before version 44* a day was covered at 720+ minutes with heart rate (`hrMinutesPm` + the next `hrMinutesAm`), see § Why version 44.

## Why version 44: coverage asked about the day, not the night (audit S9)

**The problem.** A day was covered at 720+ minutes with heart rate, half of the noon-to-noon day.
- Someone who wears the band only in bed (about 22:30–07:00, around 510 minutes) was never covered, so their SRI was always null and Sleep Performance used the neutral 0.5 for consistency.
- That made a missing SRI score better than an irregular one (the audit: 88.2 against 83.2 at SRI 0), so an irregular sleeper gained by taking the band off in the day.
- A day worn 12 h whose night the band missed read as a whole night awake: 100 → **77.8** for a week.

**The change.** Coverage asks whether we know how the night went: a main sleep overlaps the day, or the night was spent awake (§ What counts as covered).

**Measured** (`sleepRegularity.coverage.sim.test.ts`, 40 people per case, 60 nights):

| Case | Version 43 | Version 44 |
|---|---|---|
| Regular sleeper (bedtime ± 20 min), band only in bed | no SRI, ever | SRI every day, mean 92: identical to wearing it all day |
| Irregular sleeper (bedtime ± 3.5 h) | band off by day: Sleep Performance 87.4 against 86.4 worn (consistency 0.5 against an SRI of 40) | the same either way |
| A night the band missed, schedule otherwise identical | 77.8 for the week it is in | 100 |
| A night spent awake | counted | counted, unchanged |

In the pipeline (`pipeline.test.ts`), the seed with the band off from 30 minutes after waking to 30 minutes before sleep for 8 days (under 720 minutes a day) keeps every SRI and Sleep Performance exactly; version 43 dropped those days and the SRI moved. The seed itself (a main sleep every night, worn all day) and the owner's data didn't move.

**Still open.** When the SRI is null (the first days, or after a wear gap), consistency is still the neutral 0.5 (fix 2 of the audit, a usual SRI, was not taken). It can no longer be reached by taking the band off by day, only by not wearing it at night, which loses the night's score too.

## Constants

| Constant | Value | Kind |
|---|---|---|
| `sleepRegularityConfig.windowDays` | 7 | *tunable*: the plan's "last 7 days". UK Biobank's SRI, the basis for Healthspan's curve, also uses 7 days. |
| Minute epoch | 60 s | choice: finer than wearable session boundaries need |
| −100, 200 | | cited: Phillips 2017 |

## Edge rules

- **DST.** Since version 75 minutes are clock minutes: each day's first 12 hours count from its own noon and its last 12 back from the next one. Unchanged bedtimes score the same through a clock change (they lost 2.8 points for a week). The hour added or skipped falls at midnight.
- **Granularity.** Wearable sessions are smoothed and contain no brief wakes. Our SRI therefore reads somewhat higher than an accelerometer SRI for the same person.

## Worked examples

All of these are tests, except example 4, which was computed with the code.

1. **Identical schedule.** Asleep 23:00–07:00 every night gives **SRI = 100**, shown as 100, and 1.0 for `rest()`.
2. **12 h apart on alternate days.** Even days are asleep 00:00–08:00 and odd days 12:00–20:00. Each consecutive pair agrees only when both are awake, 08:00–12:00 and 20:00–24:00, which is 8 h of 24. P = 1/3, so **SRI = −33.3**, shown as 0.
3. **A missing day.** The same schedule as example 1, with no data on day 4. With day 4 marked uncovered, its two pairs are skipped and **SRI = 100**. Marked covered, day 4 counts as awake all night, two of six pairs disagree for 8 h, and SRI = −100 + 200 × (1 − 960 / 8,640) = **77.8**. Since version 44 a night without a main sleep that wasn't spent awake is uncovered, so a night the band missed gives 100; before, a day worn 12 h gave 77.8.
4. **Weekend shift.** Weekdays 23:00–07:00, Friday and Saturday nights 01:00–09:00, Monday to Sunday. The result depends on where the days are cut:
   - **Midnight to midnight: SRI = 93.1.** The schedule changes across three pairs (Thursday → Friday 60 min, Friday → Saturday 180 min, Saturday → Sunday 60 min), so −100 + 200 × (1 − 300 / 8,640) = 93.1.
   - **Noon to noon, as the pipeline cuts them: SRI = 88.9.** Each night now sits whole inside one day, so there are two transitions of 240 min (into and out of the late nights): −100 + 200 × (1 − 480 / 8,640) = 88.9.

   Midnight days split each night in two and spread the same shift over more pairs, which here understates it. This is one reason the pipeline uses noon-to-noon days.
5. **A nap.** Example 1 plus a 1 h nap on day 4 gives SRI = −100 + 200 × (1 − 120 / 8,640) = **97.2**.

## Sources

- Phillips AJK, Clerx WM, O'Brien CS, et al. Irregular sleep/wake patterns are associated with poorer academic performance and delayed circadian and sleep/wake timing. *Sci Rep* 2017;7:3216. doi:10.1038/s41598-017-03171-4
- Windred DP, Burns AC, Lane JM, et al. Sleep regularity is a stronger predictor of mortality risk than sleep duration: a prospective cohort study. *Sleep* 2024;47(1):zsad253. doi:10.1093/sleep/zsad253 (UK Biobank, 7-day accelerometer SRI, median 81.0, IQR 73.8–86.3)
