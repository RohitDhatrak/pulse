# Healthspan: Pulse Age and Pace of Aging

Code:
- `src/core/algorithms/healthspan.ts`;
- the VO2max references in `fitnessLevel.ts`;
- the per-day inputs in `src/server/pipeline/scores.ts` (`scoreHealthspan`, `awakeWornMin`).

Tests:
- `healthspan.test.ts` and `fitnessLevel.test.ts`;
- "Pulse Age on the seed" in `pipeline.test.ts`, and `healthspanInputs.test.ts`;
- "getHealthspan" in `queries/health.test.ts`.

**What it is.** An estimate built from published population hazard ratios. It is not a clinical biological age, and
the UI labels it as an estimate (KTD8).

**The method** follows noop's `VitalityEngine.kt`:
1. Each input maps to an all-cause-mortality log hazard ratio against a reference person.
2. The terms are summed and shrunk for overlap.
3. The sum is turned into years with the Gompertz law.

Ours differs from noop in the inputs, the dose-response curves (pinned below from the papers), the reference and the
gates.

**Scoring version 19** reworked it after testing found 14 problems. "Why version 19" below describes them with the
before/after numbers.

## Flow

```mermaid
flowchart TB
  P[Pipeline: one row a day] --> W{"Worn ≥ 10 h awake?"}
  W -->|no| N["zone minutes and steps: null (v77: a phone's steps count on a day without any heart rate)"]
  W -->|yes| Y[zone minutes and steps]
  P --> S["strength minutes from the logs, 0 if none (v56: any wear)"]
  S --> D
  N --> D[Daily rows, 6 months to asOf]
  Y --> D
  D --> G{"≥ 14 days with zone data?"}
  G -->|no| C[calibrating]
  G -->|yes| T6[6-month terms]
  D --> T30[30-day terms; an input with no data keeps its 6-month term]
  T6 --> V["VO2max: daily mean + run offset (shrunk by count), weight 0.5 → 1 with runs"]
  T6 --> A["Zones, strength, steps: curve per rolling 7-day window, then averaged"]
  T6 --> SL["Sleep: curve per night, then averaged (v77)"]
  SL --> OV
  T6 --> O["Resting HR, SRI, lean and fat mass: window mean through the curve"]
  R[Reference: meets guidelines, at today's age] --> T6
  R --> T30
  TP[Typical profile: a missing input] --> T6
  V --> OV
  A --> OV[Steps and zone time: half each]
  O --> OV
  OV --> A6["Δage = Σ ln HR × 0.75 ÷ (ln 2 / 8)"]
  T30 --> A30[Δage 30 days, the same way]
  A6 --> PA[Pulse Age = age + clamp Δage to ±15, at least 18]
  A6 --> PACE["Pace = clamp(1 + (Δ30 − Δ6mo, beyond 1.3 × your usual variation) / 5, −1, 3)"]
  A30 --> PACE
```

## Formula (scoring version 19)

**For each of the 10 inputs *i*, in a window (6 months, or 30 days for Pace):**

- **Most inputs** (resting HR, SRI, lean and fat mass): ln HRᵢ = fᵢ(x̄ᵢ) − fᵢ(refᵢ).
  - x̄ᵢ is the window mean, and fᵢ the piecewise-linear curve below: linear between knots, flat beyond the ends.
- **Sleep** (*since version 77*): the curve is applied to each night, and the ln HR values are averaged.
- **Zone time** (*since version 77*) is moderate-equivalent: zones 1–3 plus twice zones 4–5. Its key is still `zone13`.
- **Activity inputs** (zone time, zones 4–5, strength, steps): the curve is applied to every trailing 7-day window
  ending inside the window that has at least 4 days with the input, and the ln HR values are averaged.
  - Zones and strength use the window's mean × 7 (min/week); steps use the mean, capped at the age plateau.
  - With too few days for any 7-day window, the plain window mean is used.
- **VO2max:** from the 6 months, n run readings with mean r̄, and the daily-estimate mean d̄.
  - Shrink factor s = n / (n + 3); offset = s · (r̄ − d̄); weight = 0.5 + 0.5 · s.
  - The window's value is its daily mean + offset, and ln HR = weight · (f(value) − f(ref)).
  - With no daily estimates, the window's run mean (or the 6-month one) at that weight. With no runs, the daily mean
    at 0.5.
- **A missing input** counts as the typical profile's value, marked `estimated`, at full weight.
- **Strength with no workout logged in the 6 months** is 0 years, marked `unlogged`.
- **Strength once logged** (*since version 29*) is weighted by how much is logged: its ln HR × n ÷ (n + 8), for n
  strength workouts logged in the 6 months (`strengthLogPrior`). One log counts 11 %, a weekly habit (26) 76 %.
  - The same 6-month weight applies in Pace's 30-day window.
  - While n < 24 (weight under 0.75), the strength row says "Based on n logged strength workouts in 6 months: it
    counts more fully as you log more."
  - Once one exists, days before the first logged workout are left out, and later days without one count as 0.
- **Steps and zone time count half each** (*since version 77*, `activityShare`): both measure how active you are.

**Then:**
- Δage = (Σ ln HRᵢ) × 0.75 ÷ (ln 2 / 8). Each input's contribution in years is its own share; they sum to the
  unclamped Δage.
- Pulse Age = age + clamp(Δage₆ₘₒ, −15, +15), and never under 18 (or under your own age, if you are younger than that).
- Pace of Aging = clamp(1 + sign(c) × max(0, |c| − 1.3 × U) / 5, −1, 3), where c = Δage₃₀d − Δage₆ₘₒ.
- U is your usual variation in years (*version 62*): √[(Σrᵢ² + 12 × 0.5²) ÷ (n − 2 + 12)]. The rᵢ are
  the distances of the yᵢ from their own straight-line trend (*since version 77*; they were from their mean), and the yᵢ are the 30-day Δage of
  the n windows ending each earlier week of the 6 months, scored like the current one. None overlaps the current 30 days,
  and one with under 14 activity days is left out. With none, U is the default, 0.5 years.

**Notes:**
- Both Δage values use the reference at today's age, so steady inputs give Pace 1.0.
- Pace uses the unclamped Δage values, so a change still shows while Pulse Age sits at the clamp.
- *Since version 28*, the 30-day window's **activity** inputs (zones 1–3, zones 4–5, steps, strength) depend on how
  many days in the 30 have data for them (worn ≥ 10 h awake), *n*:
  - under **14** (`paceMinActivityDays`, like the 6-month gate), the input keeps its 6-month term, so activity adds
    nothing to Pace. With no 6-month term either, it counts as typical in both windows;
  - from 14, the 30-day term is pulled toward the 6-month one: term₃₀ = term₆ₘₒ + w × (term₃₀ − term₆ₘₒ), with
    w = min(1, [n ÷ (n + 60)] ÷ [30 ÷ 90]) = 3n ÷ (n + 60). That is 0.57 at 14 days, 0.75 at 20 and 1 at 30.
  - A fully worn month counts in full.
  - *Since version 77*, the 30 days' lean and fat mass are blended with the 6 months by the number of weighings, n ÷ (n + 3), as
    one reading of a home scale moved Pace by 0.2 overnight.
  - `paceActivityDays` reports *n* for zones. Under 14 the page says "This month's activity isn't in your pace yet:
    fewer than 14 days worn 10+ hours while awake."

- ln 2 / 8 = 0.0866 per year, so one unit of ln HR is 1 / 0.0866 = 11.54 years before the shrink, and 11.54 × 0.75 = 8.66 years after it (`toYears` in `deltaAge`).

## Inputs

`HealthspanDay` holds one row per local day. A null or absent field means there is no data that day.

| Input | Day field | Unit | Window value | Pipeline source |
|---|---|---|---|---|
| Sleep duration | `sleepHours` | h | curve per night, averaged | the night's `creditedMin` / 60: main sleep plus the naps since the night before, as sleep debt counts them (version 77; main sleep only before). A night spent awake is 0 |
| Sleep regularity | `sri` | SRI, −100..100 | mean | `sleepRegularityIndex` over the 7 days ending that day |
| Zone time | `zone13Min` + 2 × `zone45Min` | min/day | rolling 7-day windows, min/week | Pulse's `timeInZone`, zones 1–3: 40–80% of heart-rate reserve (from 50% before version 59) (`zones.ts`, as Strain). **Null unless the day was worn ≥ 10 h awake** |
| Zones 4–5 | `zone45Min` | min/day | rolling 7-day windows, min/week | the same, 80% of heart-rate reserve and above |
| Strength | `strengthMin` | min/day | rolling 7-day windows, min/week | `exercises` with a strength type, one per session (since version 51 the band's and an app's copy of the same session count once; `data-notes.md`). Since version 56 every day counts, worn or not: its logged minutes, else 0 (today, still in progress, is null until worn ≥ 10 h awake or logged). Days before the first log are unknown |
| Steps | `steps` | steps/day | rolling 7-day windows, capped | `daily_metrics.steps`. **Since version 77, null unless the day was worn ≥ 10 h awake**, or is over and has no heart rate at all (its steps came from a phone) |
| VO2max | `vo2maxRun`, `vo2maxDaily` | mL/kg/min | the calibrated blend above | `daily_metrics.vo2max_run`, `vo2max_daily` |
| Resting HR | `restingHr` | bpm | mean | `daily_metrics.rhr_bpm` |
| Lean mass | `weightKg`, `bodyFatPct` | kg, % | mean FFMI = weight × (1 − fat/100) / height² | `daily_metrics`; height from the profile |
| Body fat | `weightKg`, `bodyFatPct` | kg, % | mean FMI = weight × fat/100 / height², shown as a % at your lean mass | the same readings (version 77) |

**Awake wear** (`awakeWornMin`): `hrMinutesAm + hrMinutesPm` minus the minutes of sleep sessions inside the day.
- A day with less than 600 minutes has null zone minutes, as a day with the band off does.
- On the demo database, every day worn around the clock passes. The three band-off days (540, 8 and 0 worn minutes)
  and today in progress do not.

## Dose-response curves

Each row is [x, HR]; the code stores ln HR. Approximations are marked.

| Input (unit) | Knots [x, HR] | Source | Notes |
|---|---|---|---|
| VO2max (mL/kg/min) | [10, 1], [80, 0.87²⁰] | Kodama 2009: RR 0.87 (0.84–0.90) per 1 MET higher | Exact log-linear per MET (3.5 mL/kg/min) |
| Resting HR (bpm) | [45, 1], [105, 1.09⁶] | Zhang 2016: RR 1.09 (1.07–1.12) per 10 bpm | Exact log-linear, flat outside 45–105 |
| Steps (steps/day) | [2000, 1.22], [3553, 1], [5801, 0.60], [7842, 0.55], [10901, 0.47] | Paluch 2022: quartile medians and HRs vs Q1 | From quartiles; capped at the plateau (10,000, ramping to 8,000 between 55 and 65). **Version 77:** below 3,553, Jayedi 2022's 0.88 per 1,000 steps, down to 2,000 (was flat) |
| Sleep duration (h) | [3, 1.26], [5, 1.12], [7, 1], [8, 1], flat above | Cappuccio 2010: short RR 1.12 (1.06–1.18) | **Version 19: no long-sleep penalty** (was [9, 1.30]). **Version 77:** below 5 h, Yin 2017's 1.06 per hour lost, down to 3 h (was flat) |
| SRI | [50, 1.38], [65.10, 1], [75.62, 0.80], [80.99, 0.75], [85.22, 0.72], [89.80, 0.70] | Windred 2024, Tables 1–2 | Quintile medians. **Version 19:** the Q1–Q2 slope continued down to 50 (was flat below 65.1) |
| Zone time, zones 4–5 double (min/week) | [0, 1], [75, 0.77], [150, 0.69], [300, 0.66], flat above | Garcia 2023, Table 1: 4.375, 8.75 and 17.5 mMET-hours/week | **Version 76** (was Ekelund 2019: 0.40 at 150). 8.75 mMET-hours is 150 min of moderate activity; the others scale from it |
| Zones 4–5 (min/week) | [0, 1], [112, 0.81], [225, 0.81 × 0.97] | Lee 2022: vigorous, adjusted for moderate | At category midpoints |
| Strength (min/week) | [0, 1], [40, 0.83], flat above | Momma 2022: nadir RR 0.83 at 40 min/week | **Version 19: no J-shaped upturn** (was back to RR 1 at 140) |
| Lean mass, FFMI (kg/m²) | per sex: [ref − 2.9, 0.70^−½], [ref + 2.9, 0.70^½] | Sedlmeier 2021: FFMI 21.9 vs 16.1 → HR 0.70 | **Version 19:** Sedlmeier's slope over ±half its span around each sex's reference (was one curve from 16.1, so women's low lean mass never counted) |
| Body fat, FMI (kg/m²) | [7.3, 1], [13.0, 1.56], flat outside | Sedlmeier 2021, the same model: FMI 13.0 vs 7.3 → HR 1.56 (1.30–1.87) | **Version 77.** The study's curve is J-shaped, so no credit below its reference |

**Notes on the choices:**
- **Zones 1–3 against Garcia's activity volume.**
  - Garcia's exposure is self-reported activity outside work, as energy above rest. Zones 1–3 start at 40% of heart-rate
    reserve, about where moderate activity starts. Before version 59 they started at 50% and the reference was 100 min/week.
  - The curve ends at 300 min/week, the last amount Garcia tabulates.
- **Zones 4–5 against Lee 2022.** Lee's vigorous HRs are adjusted for moderate activity, so this term is the extra
  benefit of vigorous time on top of total zone time (§ Why version 77 checks it isn't counted twice).
- **Strength.** Momma's authors call the high-volume upturn "unclear". Under the J-shape, 140+ min/week scored exactly
  like no strength at all (+1.6 years). WHOOP stops counting at 2 hours with no penalty.
- **Sleep duration.**
  - The long-sleep association is widely attributed to reverse causation: illness causes long sleep.
  - Cappuccio's durations were also self-reported, which reads 0.5–1 h longer than a wearable's time asleep.
  - Under the old curve, 9 h asleep cost +2.3 years against +0.5 for 6 h.
- **Lean mass needs height.** The cohorts index lean mass by height² (FFMI).

## Reference profile: a person who meets health guidelines (version 19)

The reference profile maps to Pulse Age = chronological age.

| Input | Reference (v19) | Was (v18) | Basis |
|---|---|---|---|
| VO2max | FRIEND **median** for age and sex; past 75, the 65 → 75 slope continued, floored at 15 | FRIEND 75th percentile, frozen after 75 | Kaminsky 2015; WHOOP's published VO2max targets sit near the median |
| Steps | **8,000**, ramping to **6,000** between 55 and 65 | 10,000; 8,000 from 60 (a step on the birthday) | Paluch 2022: the lower ends of the plateaus (8–10k under 60, 6–8k at 60+) |
| Resting HR | **60 men, 64 women** | 60 | Women's resting HR runs 3–5 bpm higher at the same fitness (WHOOP also uses 60 / 64) |
| Sleep duration | 7.5 h | 7.5 h | The middle of Cappuccio's 7–8 h band |
| SRI | **81.0** | 86.3 (UK Biobank 75th percentile) | Windred 2024's median |
| Zone time | **150 min/week**, zones 4–5 double | 150 | WHO's 150 min of moderate activity or 75 of vigorous, counted from 40% of reserve (version 59; 100, from 50%, in versions 19–58) |
| Zones 4–5 | **15 min/week** | 75 | Ahmadi 2022: 15–20 min/week of vigorous activity is the smallest dose with lower mortality. The old 75 asked for *both* WHO options (150 moderate and 75 vigorous) |
| Strength | **0** (version 68; 40 before) | 40 | Bennie 2018: 57.8 % of US adults do none (§ Why version 68) |
| Lean mass (FFMI) | men 18.9, women 15.4 | the same | Schutz 2002 medians |
| Body fat (FMI) | **7.3** (version 77) | not counted | Sedlmeier 2021's reference: 28 % body fat for a man and 32 % for a woman at the reference lean mass |

**Steps can now earn.** The reference (8,000) is below the cap (10,000), so 10,000 a day is worth about −0.45 years (−0.9 before version 77 halved it).
Before, the reference *was* the cap, and steps could only add years.

## VO2max calibration (version 19)

**Before:** if any run VO2max existed in the last 90 days, the 6-month VO2max was the mean of the run readings alone,
at full weight; otherwise the daily estimate at half weight.
- One run reading therefore replaced six months of estimates and doubled their weight. A run of 38 against a daily
  42 added **+2.2 years overnight**, and that reversed 90 days later.

**Now** the runs calibrate the daily estimate:
- the offset is the run mean's gap from the daily mean, shrunk by n / (n + 3);
- the weight grows from 0.5 towards 1 as runs accumulate (0.625 with one run, 0.75 with three, 0.99 with 100).

| One run reading on day 100 (daily 42) | v18 | v19 |
|---|---|---|
| Run reads 46 | −0.51 years overnight, back after 90 days | **−0.30**, no cliff |
| Run reads 38 | **+2.24** overnight, back after 90 days | **+0.14**, no cliff |

- **The 30-day window** (Pace) uses the same 6-month offset and weight. That window holds fewer runs, so its own count
  would weaken the term and push Pace above 1.0 for steady fitness (1.19 in a test).
- **A 30-day window with no daily estimate** (version 55; Google stopped sending them) takes the 6-month daily mean in
  their place and calibrates it the same way: daily₆ + n / (n + 3) · (its own run mean, else the 6-month one − daily₆).
  With no run in the 30 days that is the 6-month value, so Pace stays 1.0.
- **k = 3, not 2:** with 2, one low reading moved Pulse Age 0.6 years.

## Gates and edge rules

- **No result before 14 days with zone data** in the 6 months (`minActivityDays`). The pipeline stores
  `calibrating` with `activityDays`, and the screen counts down 14 − that.
  - Version 18 showed a number from day 1. One day's workout became "315 min/week", and one rest day "0 zone
    minutes".
- **Provisional** with fewer than 20 days with any input; **Pace provisional** until the data spans 6 months.
- **No result** below 5 measured inputs (lean mass and body fat count as one), or for an invalid date.
- **Impossible readings are left out** (version 77, `plausible`): sleep over 20 h, a resting HR outside 25–130, a VO2max outside
  10–95, negative or over 100,000 steps, and more than 1,440 zone or strength minutes in a day.
- **Missing inputs** count as the typical profile, marked `estimated`. Their row says how many years that adds or takes off.
- **A wrong unit is left out** (version 75): lean mass needs a body fat of 3 to 70 % and an index of 8 to 35 kg/m².
- **Under 20** the studies and the VO2max table don't reach, so a person is compared with 20-year-olds, and the page says so.
- **The 30-day window** keeps an input's 6-month term when it has no data in the last 30 days. VO2max with runs but no
  daily estimate is calibrated against the 6-month daily mean (§ Why version 55).
- Days after `asOf`, and days 180 or more days before it, are ignored.

## Typical profile

A missing input counts as a typical person of your age and sex:

| Input | Typical value |
|---|---|
| VO2max | FRIEND median (now = the reference, so a missing VO2max is 0 years) |
| Resting HR | 65 men, 68 women |
| Steps | 6,800, but never more than the reference (6,000 from 65; version 77) |
| Sleep | 7.0 h |
| SRI | 81.0 |
| Zones and strength | the reference (zones are missing only when the band was never worn ≥ 10 h awake; strength when no workout is logged) |
| Lean mass | the Schutz median (= the reference) |
| Body fat | the reference |

Version 14's reasoning (missing = typical, not scaled up or treated as the reference) still holds; see "Why missing
inputs changed (version 14)" below.

## Why version 19

The real `healthspan()` was tested: probes, simulated people with realistic day-to-day noise, a simulated population,
and the demo database.

Every candidate fix was prototyped first. The prototype was a copy of the function with options; in "old" mode it
matched the real one exactly on 120 random cases. Then the final code was re-run through the same tests.

**Population assumptions.** The population is assumption-based, so its numbers show the shape, not exact real-world
values:
- VO2max around the FRIEND median, with the FRIEND spread;
- resting HR 63 / 66 ± 8; steps median 6,800 (5,500 at 60+);
- sleep 6.8 ± 0.6 h, SRI 78 ± 9;
- zones 1–3 median 60 min/week from 50% of reserve (30% none; since version 59 the test uses 90, from 40%), zones 4–5 median 15 (50% none);
- 65% log no strength; 40% have a smart scale.

| Test | v18 | v19 |
|---|---|---|
| Population: median Δ (ages 25–85, both sexes) | +9.6 to +10.4 | **+4.3 to +5.2** |
| Population: share younger than their age | 0–1% | **8–14%** |
| Population: P10 / P90 | +5 / +14 | about −0.6 / +9 |
| Very active man of 40 (10,500 steps, 180 + 60 zone min, 60 min strength), VO2max P25 / P50 / P90 | +2.4 / +1.3 / −1.1 | **−2.5 / −3.6 / −6.0** |
| Sedentary man of 40 (3,000 steps, no exercise, resting HR 72, VO2max P25) | +15 (clamped) | +12.0 |
| WHOOP white paper's people, age 30 (WHOOP's own result): meets WHOOP's targets, man / woman (0 / 0) | +5.2 / +4.1 | **+0.2 / −1.3** |
| Typical WHOOP member, man / woman (−1.6 / −1.6) | +3.5 / +2.4 | **−2.4 / −4.2** |
| Typical US adult, man / woman (+6 / +7.5) | +11.9 / +14.1 | **+7.1 / +9.0** |
| One run VO2max reading (46 / 38 against daily 42) | −0.51 / +2.24 overnight, reversed after 90 days | **−0.30 / +0.14**, no cliff |
| First weeks: largest gap from the settled value (200 people) | median 3.4, P90 10.0, worst 11.5 (shown from day 1) | **0.4 / 0.7 / 1.1** (shown from day 14) |
| Active → sedentary: Δ change after 30 / 60 days | +0.3 / +0.5 | **+2.3 / +3.5** |
| Sedentary → active: Δ change after 30 / 60 days | −2.4 / −4.7 | −1.3 / −2.8 |
| Night-only wear on half the days, real activity unchanged | +2.1 years | **0** (those days are not activity days) |
| Lifting 60 min/week without logging it | +1.3 years | **0** (unknown) |
| Stable habits: SD / largest daily move / Pace range | 0.11 / 0.06 / 0.90–1.18 | **0.07–0.12 / 0.04 / 0.93–1.17** |
| Turning 60 (fixed habits) | −0.45 step | continuous |
| Demo user, latest day | +1.32 (jumps of 1.3, 1.0, 1.4, 0.6 years in week 1) | **−3.76**, no day-to-day move above 0.3 years |

**What changed and why:**
1. **The reference (the biggest change).**
   - Version 18 compared everyone with a fit person (VO2max P75, 10,000 steps, 150 + 75 zone minutes, SRI 86.3).
     Almost nobody scored younger, and the number told most people little.
   - **Fixing the curves alone with the fit reference left the population median at about +10 and 0–1% younger**, so
     the reference had to change.
   - The guidelines reference puts WHOOP's own example people within about 3 years of WHOOP's published values.
2. **VO2max calibration:** see above.
3. **Rolling 7-day windows for activity.**
   - The 6-month *mean* went into a concave curve, so a month without exercise barely moved it: a 150 → 125 min/week
     mean is still on the flat part.
   - Per-week curves see the bad weeks.
   - **Non-overlapping weekly blocks were rejected:** they raised the largest daily move to 0.16 years, against 0.04
     with rolling windows.
   - A weekend warrior (one long session a week) scores the same as daily sessions, since every 7-day window holds one.
   - Alternating good and bad weeks score worse than steady ones, which the per-week curve implies.
4. **The 14-day gate:** see "Gates".
5. **Wear.** Any heart rate used to make a day "worn", so a night-only day recorded 0 exercise.
6. **Strength unknown until logged** (the owner's decision, 2026-10-08).
   - There's no way to tell "doesn't lift" from "doesn't log it", so the term is 0 until a workout is logged, and days
     before the first one are left out.
   - Without that last rule, starting to log made the earlier months count as 0, cancelling a month of improvement
     (found in testing).
7. **Curves:** strength, sleep, lean mass, SRI, the resting-HR reference for women, and the VO2max reference past 75.
8. **Steps:** a ramp between 55 and 65 replaces the step at 60.

**Unchanged:**
- the ±15 clamp (1 of 4,000 simulated people reaches it now);
- Pace's formula;
- the 0.75 overlap shrink;
- the 8-year doubling;
- missing = typical.

## Why version 77: a review with simulated people

Ten problems, each found by running made-up people through the algorithm. All else is at the reference unless named.

| Problem | Example | Version 76 | Version 77 |
|---|---|---|---|
| Only the larger of the steps and zone penalties counted, so cardio could count for nothing | 4,000 steps; 0 → 150 min of cycling a week | +4.6 → +4.6 | +4.0 → **+2.4** |
| Lean mass earned years, and body fat was ignored | BMI 40 at 42 % fat | −1.5 | **+2.3** |
| Vigorous minutes didn't count towards the 150 | 75 vigorous a week and no moderate | +2.2 | **−1.0** |
| No lower limit | a very fit 18-year-old | Pulse Age 8.7 | **18** |
| Steps from part of a day read as inactivity | band off by day on half the days, 600 steps | +3.8 | those days are **left out** |
| Very few steps all scored alike | 3,500 and 500 steps | +5.2, +5.2 | **+2.7, +3.5** |
| Sleep was scored on its mean, without naps, and flat below 5 h | 5 and 9 h in turn; 3 h | 0; as 5 h | **+0.5**; 1.0 worse than 5 h |
| Pace took a steady trend for usual variation | every habit improving for 6 months | 0.96 | **0.70** |
| Missing steps took years off from age 65 | no steps recorded at 70 | −0.3 | **0** |
| Impossible readings were scored | a VO2max of 0 | +5.2 | **left out** |

**Steps and zone time, half each.** They measure the same activity. In 14,399 women with accelerometers they predicted
mortality equally well (Hamaya 2024), so neither should decide alone. Bonuses are halved as well as penalties.

**Zones 4–5 count twice towards the 150, and keep their own term.** That isn't counting them twice over: at the same total
activity, people who did more than half of it vigorously still had 17 % lower mortality (Wang 2021). Against no activity,
75 vigorous minutes give a risk of 0.72 here (half of the zone term, and the zones 4–5 term), next to 0.69 for the
equivalent 150 moderate minutes in Garcia 2023.

**Body fat** comes from the same model as lean mass, where each is adjusted for the other. A meta-analysis of 35 cohorts agrees on
the shape: the lowest risk is at about 25 % body fat (Jayedi 2022).

**Pace.** The default variation is halved with the weight of steps and zone time, and your own is measured around your trend.
Median Pace, and the share outside 0.9–1.1, for 120 simulated people each:

| | Version 76 | Version 77 |
|---|---|---|
| Unchanged habits: light, regular, inactive | 6, 0, 3 % outside | 3, 0, 5 % outside |
| Every habit improves over 6 months | 0.96 | 0.70 |
| Steps and walking minutes rise over 6 months | 1.00 | 0.90 |
| Only steps rise, 4,000 → 9,000 over 6 months | 1.00 | 0.96 |
| A light exerciser starts three runs a week | 0.74 | 0.69 |
| A regular exerciser stops | 1.45 | 1.54 |
| Half as active | 1.03 | 1.08 |

**Simulated population:** median +1.1 to +1.9 (version 76: +2.2 to +3.0), and 19–32 % younger than their age (12–22 %). WHOOP's six
example people are all within 2.8 years of its values.

**Limits:**
- Body fat matters less after 60 (Jayedi 2022 found no clear link there), and this curve doesn't change with age.
- One habit alone moves Pace little when it is steps: half of a curve that is already flat above 8,000.
- Night-only wear with a phone in the pocket loses that day's steps, because a day's total doesn't say what counted it.
- The studies ask about usual sleep, not single nights.

## Why version 76: no moderate activity cost too much

**The problem.** The zones 1–3 curve came from Ekelund 2019: 36,383 people with a mean age of 63. Its spline gives a risk of
0.40 at 150 min a week against none, 2.5 times lower. Larger studies find about 0.7:

| Risk of death at 150 min/week of moderate activity, against none | | |
|---|---|---|
| Garcia 2023 | 0.69 (0.65–0.73) | self-reported, 94 cohorts, over 30 million people |
| Stein 2026 | 0.70 (0.67–0.72) | accelerometers, 147,414 people |
| Ekelund 2019, spline (used until version 75) | 0.40 | accelerometers, 36,383 people |
| Ekelund 2019, most active quarter, fully adjusted | 0.61 (0.50–0.75) | the same people |

**The fix.** The curve is Garcia's. The reference (150 min/week) and every other curve stay. Steps were checked at the same
time and kept: 8,000 against 4,000 a day is 0.60 here, about 0.60 from Jayedi 2022 (0.88 per 1,000 steps) and 0.52 from Banach
2023 (0.85 per 1,000).

| Δage | Version 75 | Version 76 |
|---|---|---|
| No zone 1–3 time, all else at the reference | +7.9 | +3.2 |
| Sedentary (3,000 steps, 10 min, resting HR 74) | +13.5 | +11.5 |
| Meets the guidelines | 0 | 0 |
| Simulated population: median (ages 25–85, both sexes) | +4.2 to +5.5 | **+2.2 to +3.0** |
| Simulated population: younger than their age | 8–14% | **12–22%** |
| Typical US adult, man / woman (WHOOP: +6 / +7.5) | +6.5 / +8.6 | +5.5 / +6.4 |
| Typical WHOOP member, man / woman (WHOOP: −1.6 / −1.6) | −2.8 / −4.6 | −2.7 / −4.5 |

- **At few steps, steps are now the larger penalty,** so an inactive person's Pulse Age rests on them.
- **A change in steps now shows in Pace** for someone whose zones penalty used to be the larger one: it hid the change.

**Pace of Aging moves less for a change in zone minutes,** because the change is worth fewer years. Median Pace after 30 days:

| | Version 75 | Version 76 |
|---|---|---|
| Active → sedentary, fully worn | 2.26 | 1.67 |
| A regular exerciser stops | 1.99 | 1.48 |
| A light exerciser starts three runs a week | 0.75 | 0.83 |
| Half as active | 1.32 | 1.05 |

So halving activity for one month now mostly stays within usual variation. **Making Pace more sensitive was tried and rejected**
(÷ 2.75 instead of 5, and a default variation of 0.5 years): those settings apply to every input, so ordinary changes in steps,
resting heart rate and sleep counted about double. (Version 77 halves the default variation alone, with the weight of steps and
zone time.)

**Compared with Google's Health Age.** The check was prompted by Google's published formula (Lee 2026, a preprint). It sums risks
the same way, from resting heart rate, steps, sleep and Active Zone Minutes, with optional VO2max, sleep timing and predicted
insulin resistance. It was not adopted:
- It mixes outcomes (heart failure, diabetes, cardiovascular disease), where every curve here is death from any cause.
- It leaves out strength, lean mass and a pace. Nothing between 6 and 9 hours of sleep, or under 115 zone minutes a week, counts.
- It has been tested against new illness, which Pulse Age has not. The gain over age, sex and BMI was small (C-index 0.649 → 0.654),
  and that test used each day's lowest heart rate in place of resting heart rate.

**Limits:**
- Self-reports can understate the benefit of activity. Stein's accelerometers agreeing at 150 min is the reason to trust the size.
- The studies measure activity by questionnaire or movement, and Pulse by heart rate.
- Pulse Age is still an estimate from published studies, not a validated biological age.

## Why version 68: strength could only add years

**The problem.** The reference (40 min a week) was the best point on the curve, so strength was never worth anything, and "not logged"
(0 years) beat any habit under it. The owner's 14 logged sessions added 0.33 years; seven weekly sessions and then none added
0.55 compared with never logging.

**The fix.** The reference is no strength work, what most adults do (57.8 % of 397,423, Bennie 2018), which is also what "not logged"
stands for. The curve, the 7-day windows and the n / (n + 8) weight are unchanged. A weekly habit now earns about a year, stopping
fades back to 0, and no pattern of logging scores worse than never logging (a test tries 63).

**It is a bonus on top of the guidelines profile:** someone who meets every guideline and lifts reads up to about 1.4 years younger. Pulse Age moves
by −0.8 years on the owner's data and −0.9 on the demo's. Pace of Aging is unchanged on both.

## Why version 62: Pace was mostly ordinary variation

**The problem.** For someone whose exercise isn't regular, one month's activity differs from the 6 months by chance. Resampling the
owner's own weeks, with nothing changed, put Pace outside 0.9–1.1 in 68 % of histories (5th to 95th percentile 0.71–1.51), and the
page said "Aging faster" or "Aging slower".

**The change.** Pace counts only the part of the change beyond 1.3 × the person's own usual variation (`paceNoiseK`). Someone whose
months always varied needs a larger change than someone whose months are alike. The default variation counts as 12 earlier
windows, because the real ones overlap and are few. Pulse Age is untouched.

**Chosen by sweeping** 1.0–2.0 on 500–1,000 histories per case, for at most 15 % outside 0.9–1.1 with unchanged habits:

| Share outside 0.9–1.1 (median Pace) | Version 61 | × 1.2 | **× 1.3** | × 1.6 |
|---|---|---|---|---|
| Unchanged: the owner's weeks | 68 % | 14–16 % | **12–14 %** | 10 % |
| Unchanged: light / regular exerciser | 59 / 44 % | 10 / 3 % | **8 / 3 %** | 4 / 2 % |
| 30 days after starting 3 runs a week, owner | 100 % (0.50) | 77–82 % (0.77) | **75–77 % (0.79)** | 62 % (0.85) |
| The same, light exerciser | 100 % (0.50) | 93 % (0.73) | **91–92 % (0.75)** | 80 % (0.81) |
| 21 days after a regular exerciser stops | 100 % (1.77) | 100 % (1.58) | **100 % (1.56)** | 100 % (1.51) |

**On real and demo data:** the owner's Pace was outside 0.9–1.1 on 20 of 63 days and is now 1.0 on all of them. Pulse Age is the same
on every day.

**Limits:**
- **Real changes read smaller**, and at 21 days new runs usually don't show yet (31–34 % for the owner).
- **Halving activity** reads at least 1.2, where it was over 1.3.
- A new habit fades from Pace after about two months, as it always did: by then it is part of the 6 months.

## Why version 59: moderate minutes were undercounted

**The problem.** Zones 1–3 started at 50 % of heart-rate reserve. The curve is for moderate activity, which starts at
about 40 %. The reference was lowered to 100 min/week to make up for it, which assumes 1.5 times fewer minutes. On the
owner's data, 40 % counts about **3 times** as many. That is close to Google's Active Zone Minutes (86 a week).

**The fix.** Zones 1–3 start at 40 % (`zoneEdges`, shared with Strain) and the reference is WHO's 150 min/week.

| | Version 58 | Version 59 |
|---|---|---|
| Owner: zones 1–3 a week | 27 min | 82 min |
| Owner: zones 1–3 term | +4.87 | +2.72 |
| Owner: Δage | +6.34 | **+4.19** |
| Owner: Pace | 1.11 | 1.13 |
| Demo user (regular trainer): zones 1–3 a week | 215 min | 259 min |
| Demo user: Δage | −3.81 | −2.76 |

- **No zone time at all** costs about a year more than before, because the reference is higher.
- **Known limit, slightly worse.** For a lightly active person Pace is mostly week-to-week noise: resampling the
  owner's own weeks puts it outside 0.9–1.1 in 60 % of runs (version 58: 54 %). Fixed in version 62.

## Why version 56: wearing the band less made strength look better

**The problem (audit P5).** The pipeline counted a logged strength workout on every day, but a day without one as 0
only when the band was worn 10 h awake; otherwise the day was null and left out. The term is the mean of the days
kept × 7. So lightly worn rest days dropped out while every lifting day stayed, and the less you wore the band,
the more you seemed to lift.

**The fix.** Strength comes from the logs, not the band. From the first logged workout on, every day counts: its
logged minutes, else 0, whatever the wear. The term is logged minutes ÷ days covered. Today, still in progress, stays
unknown until it is worn ≥ 10 h awake or has a log, so the morning isn't a zero day before tonight's session. Days
before the first log, and the n / (n + 8) weight (version 29), are unchanged.

**Simulated** (40 people, 200 days, one session a week, wear independent of the lifting day; `healthspan.test.ts`
§ strength from the logs). Each cell shows min/week shown and years:

| True min/week, wear | v55 | v56 |
|---|---|---|
| 20, 100 % | 20.2, +0.62 | 20.2, +0.62 |
| 20, 70 % | 27.1, +0.41 | 20.2, +0.62 |
| 20, 50 % | 35.2, +0.30 | 20.2, +0.62 |
| 30, 100 % | 30.3, +0.31 | 30.3, +0.31 |
| 30, 70 % | 40.7, +0.09 | 30.3, +0.31 |
| 30, 50 % | **52.8**, +0.03 | 30.3, +0.31 |

**On the demo database:** its three band-off days now count as 0, so its strength reads 43.1 min/week instead of
43.9.

**Trade-off:** a session that isn't logged (lifting with the band off and no app entry) now reads as no strength. The
strength row already asks you to log your workouts.

## Why version 55: daily VO2max stopping moved Pace

**The problem (audit P3).** When a window had no daily VO2max, it fell back to the run readings:
`value = runs ?? runMean`. That is right for someone with no daily estimates at all, since both windows are then raw
runs. But the 6-month window can hold daily estimates while the last 30 days hold none, for example after Google
stopped sending them because of reduced wear. Then Pace compared:
- the 6 months, calibrated: daily₆ + n / (n + 3) · (run mean − daily₆);
- the 30 days, the **raw** run mean.

Runs usually sit away from the daily estimate, so that gap read as a change in fitness. One run 8 above the daily
values, half a year earlier, gave **Pace 0.75**, and one 8 below gave **1.26**, with fitness unchanged.

**The fix.** A window with no daily estimate, while the 6 months have some, takes the 6-month daily mean in their place
and calibrates it as the 6 months do: daily₆ + n / (n + 3) · (r − daily₆). Here r is the window's own run mean, else
the 6-month one, and n is the 6-month count. The weight is unchanged.
- With no run in the 30 days, the term equals the 6-month one, so Pace is 1.0, as for any input with no recent data.
- A run in the 30 days still moves Pace, by the same share as in the 6 months: one of 52 against daily 40 (two runs
  in the 6 months) reads 0.92 (the raw mean would have read 0.58).
- With no daily estimates anywhere, both windows keep the raw run mean, as before.

**Simulated** (`healthspan.pace.sim.test.ts`: 60 people with daily estimates 45 ± 1, steady habits, one run on day
150, daily estimates gone for the last 30 days). The table shows min / median / max:

| One run of | v54 | v55 |
|---|---|---|
| 53 | 0.62 / 0.75 / 0.83 | 0.88 / 1.00 / 1.09 |
| 37 | 1.14 / 1.26 / 1.35 | 0.88 / 1.00 / 1.09 |

The demo database never goes 30 days without a daily estimate, so none of its scores moved.

## Why version 29: one logged strength workout added 1.5 years

**The problem (a version 19 rule).**
- With no strength workout logged in 6 months, strength is unknown (0 years).
- Once one is logged, every worn day from it on counts as 0 minutes unless it has a logged workout.

The reference (40 min/week) is the curve's lowest-risk point, so the term can only add years. Consequences:
- one logged session added about **1.5 years**;
- 180 days later, when it left the window, the term flipped back to unknown and Pulse Age fell **1.6 years
  overnight**;
- people who lift but log only some sessions read as barely lifting.

It punished exactly the logging the strength row asks for.

**How it was tested.** A copy of `healthspan.ts` with the rule switchable, piped to esbuild in memory. Every input is
at the reference except strength; a man of 40; days 150–419 scored daily. Strength years at days 200 / 330 / 419,
and the largest one-day move in Δage:

| Pattern | Version 28 | Gate (unknown until 4 logs) | n / (n + 4) | **n / (n + 8)** | n / (n + 12) |
|---|---|---|---|---|---|
| Never logs | 0 | 0 | 0 | **0** | 0 |
| One 45-min log, never again | +1.48; 1-day move 1.58 | 0 | +0.30; 0.32 | **+0.16; 0.18** | +0.11 |
| One 45-min log a month | +1.23 | +1.23 | +0.74 | **+0.53** | +0.41 |
| Regular 2 × 30 min a week | 0 | 0 | 0 | **0** | 0 |
| Regular 1 × 20 min a week (low, logged) | +0.81 | +0.81 | +0.70 | **+0.62** | +0.55 |
| 2 × 30 a week, then stops (2 / 4 months later) | +0.24 / +1.06 | same | +0.22 / +0.85 | **+0.21 / +0.72** | +0.19 / +0.62 |
| Starts 2 × 30 a week | 0 | 0 | 0 | **0** | 0 |

**Why weighting, and why 8:**
- A missing strength input counts as typical, which here is the reference (0 years). So weighting by the evidence
  pulls a few logs toward "unknown" rather than toward "no strength".
- The gate still gave a monthly logger the full +1.23, and would jump when the 4th log arrived.
- 4 left one log at +0.3.
- 12 weakened a genuinely low but regularly logged habit to +0.55.

**Trade-off.** Someone who stops lifting reads a smaller penalty as their old logs age out of the 6 months (+0.72
rather than +1.06 four months on). That is the price of not over-reading a few logs.

**On the seed** the latest day has 23 logged workouts in its 6 months (weight 0.74). Strength goes from +0.19 to
+0.14 years, and Pulse Age's Δ from −3.76 to −3.81.

## Why version 28: a sparsely worn month swung Pace

**The problem.** Activity is scored per 7-day window with at least 4 worn days, and the 6-month window needs 14
activity days. The 30-day window had no gate. With too few days for any window it fell back to the plain mean × 7,
so **one worn day became the month's weekly activity**: a rest day read as about 0 min a week (aging fast), a
workout day as 300+ (aging slowly). A month of night-only wear (a trip, another watch by day) swung Pace with nothing
changed.

**How it was tested.** A copy of `healthspan.ts` with the rule switchable, piped to esbuild in memory; its "version
27" mode matched the real function on every case. The setup:
- 60 simulated people per row, 250 days;
- zones 1–3 150 and zones 4–5 30 min a week over 4 workouts, and 8,500 steps;
- the first 220 days fully worn, and the last 30 worn ≥ 10 h awake only on the days named (others night-only).

Median Pace [P10–P90] and the share outside 0.9–1.1:

| Case | Version 27 | Gate 14 only | Gate 14 + shrinkage, k = 20 / 30 / **60** |
|---|---|---|---|
| Steady, 1 random worn day | 1.15 [0.74–2.73] 78 % | 0 % | 0 % / 0 % / **0 %** |
| Steady, 8 / 12 random days | 37 % / 57 % | 0 % / 0 % | **0 % / 0 %** for all k |
| Steady, 14 random days | 33 % | 33 % | 17 % / 17 % / **12 %** |
| Steady, 16 random days | 43 % | 43 % | 27 % / 23 % / **18 %** |
| Steady, 20 random days | 28 % | 28 % | 20 % / 15 % / **15 %** |
| Steady, fully worn / weekends off | 2 % / 3 % | same | **same** |
| Steady, every other day worn | 1.22, 93 % | 1.22, 93 % | 1.15 / 1.14 / **1.13**, 67 % |
| Became sedentary, fully worn | 2.36 | 2.36 | **2.36** |
| Became sedentary, weekends off | 2.36 | 2.36 | 2.18 / 2.14 / **2.08** |
| Became sedentary, 15 alternate days worn | 2.51 | 2.51 | 2.07 / 2.00 / **1.89** |
| Became sedentary, 8 random days worn | 2.69 | 1.00 | **1.00** (too little data to say) |
| Half as active, fully worn / weekends off | 1.49 / 1.46 | same | 1.49 / **1.37** |
| Sedentary → active, fully worn | −0.46 | −0.46 | **−0.46** |

**Options compared:**
- **Fall back to the 6-month term only when no 7-day window qualifies:** fixed 1–3 days, but 8 and 12 random days
  were still 33 % and 57 % outside.
- **A gate alone (8 or 14 days):** moves the problem to just above the gate.
- **Plain shrinkage n ÷ (n + k):** also damped real changes in fully worn months (becoming sedentary 2.36 → 1.79 at
  k = 20).
- **Chosen: gate 14 plus shrinkage normalised to count a fully worn month in full, k = 60.** It removes the noise
  below 14 days and halves it between 14 and 20, and every real change in the table is still clearly shown.

**Known limit (not fixed).** Wearing exactly every other day still reads 1.13. Each 7-day window then holds 4 days,
and the curves' shape turns that extra noise into a worse average. Fixing it means changing the window rule for both
windows.

**On the seed** 41 of 167 days have fewer than 30 activity days in their last 30, so their Pace is shrunk a little
toward the 6 months; none is under 14. Seed Pace runs 0.80–1.45 (median 1.00).

## Why missing inputs and activity changed (version 14)

**Missing inputs.**
- Version 13 scaled the present terms by 9 / n. Counting a missing input as **a typical person** removed most of the
  bias when lean mass is missing (+1.3 → +0.2 ± 1.1 years).
- Treating missing as the reference read 2–3 years young.

**Steps and zones 1–3** both measure how active you are, so only the larger penalty counts. Counting both gave an
inactive person +14.1 years.

## Constants

| Constant | Value | Kind |
|---|---|---|
| `overlapShrink` | 0.75 | *tunable* (noop) |
| `doublingYears` | 8 | Finch 1990 |
| `clampYears` | 15 | *tunable* |
| `paceScaleYears`, `paceMin`, `paceMax` | 5, −1, 3 | *tunable* |
| `paceNoiseK` | 1.3 | v62, *tunable*: change under this many times your usual variation reads as 1.0 |
| `activityShare` | 0.5 | v77: the weight of steps and of zone time |
| `vigorousFactor` | 2 | v77: zones 4–5 minutes towards the weekly 150 (WHO) |
| `minPulseAge` | 18 | v77 |
| `plausible` | see "Gates and edge rules" | v77 |
| `paceNoiseYears`, `paceNoisePrior` | 0.5, 12 | v62 (1 until v77), *tunable*: default variation, and the earlier windows it counts as |
| `paceNoiseStepDays` | 7 | v62: an earlier window every week |
| `dailyVo2maxWeight` | 0.5 | *tunable* |
| `vo2maxRunPrior` (k) | 3 | v19; *tunable* |
| `ageWindowDays`, `paceWindowDays` | 180, 30 | |
| `activityWindowDays`, `minWindowDays` | 7, 4 | v19 |
| `minDays` | 20 | provisional below |
| `minActivityDays` | 14 | v19 |
| `paceMinActivityDays` | 14 | v28: the 30-day window's activity gate (as `minActivityDays`) |
| `paceShrinkDays` | 60 | v28: shrinkage of a partly worn month's activity toward the 6 months; normalised so 30 days count in full |
| `paceWeighingPrior` | 3 | v77: the 30 days' lean and fat mass count n / (n + 3) for n weighings |
| `strengthLogPrior` | 8 | v29: strength's term × n / (n + 8) for n logged workouts in 6 months |
| `minTerms` | 5 | |
| `steps` | cap 10,000 → 8,000; reference 8,000 → 6,000; ramp 55–65 | v19 (Paluch 2022) |
| `reference` | see the table above | v19 |
| `typical` | see "Typical profile" | v19: women's resting HR 68 |
| `healthspanWornAwakeMin` (pipeline) | 600 min | v19 |
| `fitnessLevelConfig.referencePercentile`, `minVo2max` | 50, 15 | v19 |

## Worked examples (each is a test, or uses numbers a test checks)

All examples are for a man of 35 at 1.80 m. His reference: VO2max 42.4, resting HR 60, 8,000 steps, 7.5 h, SRI 81,
150 / 15 / 0 min a week of zone time, zones 4–5 and strength (so 120 in zones 1–3), FFMI 18.9, FMI 7.3.

1. **The reference profile:** every contribution is 0, Pulse Age is 35.0, and Pace is 1.0. The same holds at every age
   from 20 to 95, for both sexes.
2. **Resting HR 70:** +1 × ln 1.09 = 0.0862 ln HR, so +0.0862 × 0.75 ÷ 0.0866 = **+0.75 years**. A woman is +0.75 at
   74 bpm (her reference is 64).
3. **VO2max 49.4** (2 METs above the reference):
   - from daily estimates only: 2 × ln 0.87 × 0.5 → **−1.21 years**;
   - with daily 42.4 and six monthly runs at 49.4:
     - s = 6/9, so the value is 42.4 + ⅔ × 7 = 47.07;
     - the weight is 0.833;
     - **−1.34 years**, with Pace 1.00.
4. **A typical week:**
   - Inputs: daily VO2max 44, resting HR 62, 8,500 steps, 6.8 h, SRI 78, 120 / 30 / 60 min a week, 80 kg at 18% fat
     (FFMI 20.25).

     | Input | Years |
     |---|---|
     | Zone time (120 + 2 × 30 = 180 vs 150, half weight) | −0.04 |
     | Body fat (FMI 4.4, under 7.3) | 0.00 |
     | Lean mass (20.25 vs 18.9) | −0.72 |
     | VO2max (44 vs 42.4, half weight) | −0.28 |
     | Zones 4–5 (30 vs 15) | −0.24 |
     | Steps (8,500 vs 8,000, half weight) | −0.11 |
     | SRI (78 vs 81) | +0.31 |
     | Resting HR (62) | +0.15 |
     | Sleep (6.8 h) | +0.10 |
     | Strength (one 60-minute session a week, 26 logs) | −1.23 |
     | **Δage** | **−2.06**, so Pulse Age is 32.9 |

   - Without a height, lean mass counts as typical (0): **−1.34**.
5. **Pace:** take example 4, but for the last 30 days resting HR 58 and zones 4–5 at 75 min/week. Δ −2.24, and the 30 days are
   0.83 years younger than the 6 months. With flat earlier months U is 0.33, so up to 0.43 is within usual variation: Pace
   **0.92**.

## Sources

- Kodama S, et al. Cardiorespiratory fitness as a quantitative predictor of all-cause mortality and cardiovascular events in healthy men and women: a meta-analysis. *JAMA* 2009;301(19):2024–2035. doi:10.1001/jama.2009.681
- Zhang D, Shen X, Qi X. Resting heart rate and all-cause and cardiovascular mortality in the general population: a meta-analysis. *CMAJ* 2016;188(3):E53–E63. doi:10.1503/cmaj.150535
- Paluch AE, et al. Daily steps and all-cause mortality: a meta-analysis of 15 international cohorts. *Lancet Public Health* 2022;7(3):e219–e228. doi:10.1016/S2468-2667(21)00302-9
- Cappuccio FP, et al. Sleep duration and all-cause mortality: a systematic review and meta-analysis of prospective studies. *Sleep* 2010;33(5):585–592. doi:10.1093/sleep/33.5.585
- Windred DP, et al. Sleep regularity is a stronger predictor of mortality risk than sleep duration: a prospective cohort study. *Sleep* 2024;47(1):zsad253. doi:10.1093/sleep/zsad253 (Tables 1–2)
- Ekelund U, et al. Dose-response associations between accelerometry measured physical activity and sedentary time and all cause mortality: systematic review and harmonised meta-analysis. *BMJ* 2019;366:l4570. doi:10.1136/bmj.l4570 (Supplementary Tables 3 and 5; the zones 1–3 curve until version 75)
- Garcia L, et al. Non-occupational physical activity and risk of cardiovascular disease, cancer and mortality outcomes: a dose–response meta-analysis of large prospective studies. *Br J Sports Med* 2023;57(15):979–989. doi:10.1136/bjsports-2022-105669 (Table 1)
- Stein MJ, et al. Intensity-specific physical activity and mortality in 147,414 adults: a pooled accelerometer analysis. *Int J Behav Nutr Phys Act* 2026;23(1):85. doi:10.1186/s12966-026-01980-3 (checks the zones 1–3 curve)
- Jayedi A, Gohari A, Shab-Bidar S. Daily step count and all-cause mortality: a dose-response meta-analysis of prospective cohort studies. *Sports Med* 2022;52(1):89–99. doi:10.1007/s40279-021-01536-4 (checks the steps curve, and gives it below 3,553 steps since version 77)
- Stens NA, et al. Relationship of daily step counts to all-cause mortality and cardiovascular events. *J Am Coll Cardiol* 2023;82(15):1483–1494. doi:10.1016/j.jacc.2023.07.029 (risk still falls from 2,000 steps, version 77)
- Hamaya R, et al. Time- vs step-based physical activity metrics for health. *JAMA Intern Med* 2024. doi:10.1001/jamainternmed.2024.0892 (steps and zone time count half each, version 77)
- Wang Y, et al. Association of physical activity intensity with mortality: a national cohort study of 403 681 US adults. *JAMA Intern Med* 2021;181(2):203–211. doi:10.1001/jamainternmed.2020.6331 (vigorous time beyond total activity, version 77)
- Yin J, et al. Relationship of sleep duration with all-cause mortality and cardiovascular events. *J Am Heart Assoc* 2017;6(9):e005947. doi:10.1161/JAHA.117.005947 (sleep under 5 h, version 77)
- Jayedi A, et al. Body fat and risk of all-cause mortality: a systematic review and dose-response meta-analysis of prospective cohort studies. *Int J Obes* 2022;46(9):1573–1581. doi:10.1038/s41366-022-01165-5 (checks the body fat curve, version 77)
- Banach M, et al. The association between daily step count and all-cause and cardiovascular mortality: a meta-analysis. *Eur J Prev Cardiol* 2023;30(18):1975–1985. doi:10.1093/eurjpc/zwad229 (checks the steps curve)
- Lee SA, et al. Personalized health coaching via coachable health age and counterfactual wearable trajectories. arXiv:2611.08568, 2026 (preprint; Google's Health Age, compared in version 76, not used)
- Lee DH, et al. Long-term leisure-time physical activity intensity and all-cause and cause-specific mortality: a prospective cohort of US adults. *Circulation* 2022;146(7):523–534. doi:10.1161/CIRCULATIONAHA.121.058162 (abstract figures)
- Bennie JA, et al. Muscle-strengthening exercise among 397,423 U.S. adults: prevalence, correlates, and associations with health conditions. *Am J Prev Med* 2018;55(6):864–874.
- Momma H, et al. Muscle-strengthening activities are associated with lower risk and mortality in major non-communicable diseases: a systematic review and meta-analysis of cohort studies. *Br J Sports Med* 2022;56(13):755–763. doi:10.1136/bjsports-2021-105061
- Sedlmeier AM, et al. Relation of body fat mass and fat-free mass to total mortality: results from 7 prospective cohort studies. *Am J Clin Nutr* 2021;113(3):639–646. doi:10.1093/ajcn/nqaa339
- Schutz Y, Kyle UUG, Pichard C. Fat-free mass index and fat mass index percentiles in Caucasians aged 18–98 y. *Int J Obes* 2002;26(7):953–960. doi:10.1038/sj.ijo.0802037
- Lee DH, et al. Predicted lean body mass, fat mass, and all cause and cause specific mortality in men. *BMJ* 2018;362:k2575. doi:10.1136/bmj.k2575 (considered, not used)
- Finch CE, Pike MC, Witten M. Slow mortality rate accelerations during aging in some animals approximate that of humans. *Science* 1990;249(4971):902–905. doi:10.1126/science.2392680
- Bull FC, et al. World Health Organization 2020 guidelines on physical activity and sedentary behaviour. *Br J Sports Med* 2020;54(24):1451–1462. doi:10.1136/bjsports-2020-102955
- noop `android/app/src/main/java/com/noop/analytics/VitalityEngine.kt` (ryanbr/noop, PolyForm Noncommercial 1.0.0): the overlap shrink and the ln 2 / 8 conversion.
- Ahmadi MN, et al. Vigorous physical activity, incident heart disease, and cancer: how little is enough? *Eur Heart J* 2022;43(46):4801–4814. doi:10.1093/eurheartj/ehac572 (the zones 4–5 reference, version 19)
- WHOOP. The WHOOP Healthspan Feature (white paper, revised 2025-09-04): its guideline-based referent and targets, used as a cross-check (`docs/handoff/whoop-healthspan-white-paper.md`).
