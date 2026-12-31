// "How Pulse works" (More): one explainer per score, written from src/core and docs/algorithms. Every number here
// is the code's; when the code changes, change this file.
export type HowRow = { term: string; detail: string }
export type HowSection = { title: string; paragraphs?: string[]; rows?: HowRow[] }
export type ScoreDoc = {
  /** URL segment: /more/how-it-works/<slug>. */
  slug: string
  /** Display name, e.g. "Recovery", "Pulse Age". */
  name: string
  /** One short sentence (max ~70 characters) shown as the page intro and as a caption. */
  summary: string
  /** The in-app screen where the score lives, e.g. "/recovery", "/health/healthspan"; null if none. */
  href: string | null
  /** In this order: "What goes in", "How it is weighted", "What the bands mean", "Limits". Omit a section only if it truly does not apply (say so in Limits instead). */
  sections: HowSection[]
}
export const SCORE_DOCS: ScoreDoc[] = [
  {
    slug: "recovery",
    name: "Recovery",
    summary: "How ready your body is to take on strain today, from 0 to 100%.",
    href: "/recovery",
    sections: [
      {
        title: "What goes in",
        paragraphs: [
          "Pulse scores Recovery each morning from last night’s main sleep, comparing each vital with your own baseline: a running average of recent nights that leans on the last two weeks and clips extreme nights.",
        ],
        rows: [
          { term: "Heart rate variability", detail: "Fitbit’s nightly HRV, in ms. Higher is better." },
          { term: "Resting heart rate", detail: "Fitbit’s sleeping heart rate (its non-REM heart rate) once 14\u00a0nights of it make a steady baseline; until then, and on a night without it, Fitbit’s daily resting heart rate from Google. On a night Google has none, the sleeping heart rate is used as soon as it has 4\u00a0nights of history; otherwise resting heart rate is left out that night. Each is compared only with its own history, never mixed. In bpm; lower is better." },
          { term: "Sleep performance", detail: "Last night’s Sleep Performance against your own average over the last 28\u00a0nights (85% until you have 7)." },
          { term: "Respiratory rate", detail: "Breaths per minute asleep, in rpm. Higher counts against you." },
          { term: "Skin temperature", detail: "Distance from Google’s skin-temperature baseline (your 30-night median), in °C; Pulse’s own baseline only when Google gives none. Only a night outside your usual spread counts against you, in either direction." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Each input is measured in units of your usual night-to-night swing from baseline. Sleep moves one unit per 12\u00a0points away from your own average, and skin temperature costs nothing within your usual spread (about ±0.25\u00a0°C for many people), then one unit for each further spread, up to 4. A missing input’s weight is shared among the rest, and because fewer signals mean less evidence, the score then leans a little toward the middle: a night with only HRV swings as much as one with every input, not more.",
        ],
        rows: [
          { term: "HRV", detail: "55%" },
          { term: "Resting heart rate", detail: "20%" },
          { term: "Sleep performance", detail: "15%" },
          { term: "Respiratory rate", detail: "5%" },
          { term: "Skin temperature", detail: "5%" },
        ],
      },
      {
        title: "What the bands mean",
        paragraphs: [
          "The weighted average goes through an S-shaped curve (slope 1.6). Every input at baseline lands at about 58%; a quarter of a swing above reaches green, 0.6 below drops into red.",
        ],
        rows: [
          { term: "67-100%", detail: "Green: your body is primed for strain." },
          { term: "34-66%", detail: "Yellow: you are maintaining; moderate strain fits." },
          { term: "0-33%", detail: "Red: your body needs rest." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Recovery needs 7\u00a0nights of HRV before the first score and is Provisional until 14. The other vitals join once each has 4\u00a0nights of baseline. A night Fitbit could not stage has no HRV, so it gets no score rather than a guess, and after more than 14\u00a0nights without HRV the first night back is not scored. After a new device, Settings › Count my data from starts every baseline again on the day you pick, so the old device’s readings don’t blend in. Recovery is an estimate from a wrist sensor: it reads your body, not your plans or how you feel.",
          "Small day-to-day changes mean little. Heart rate variability shifts from one 5-minute reading to the next, so one night’s Recovery is typically off by about 7\u00a0points, and a change of about 10 from one day to the next can be noise, sometimes more. Several days moving the same way tell you more than one.",
        ],
      },
    ],
  },
  {
    slug: "strain",
    name: "Strain",
    summary: "The cardiovascular load of your day, on a scale from 0 to 21.",
    href: "/strain",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Heart rate", detail: "Every reading from local midnight to midnight, sleep included. Each reading covers the gap to the next one, up to 2\u00a0minutes." },
          { term: "Resting heart rate", detail: "Fitbit’s daily value from Google. On a day without one, the last value from the previous 30\u00a0days; else last night’s lowest sleeping heart rate plus 10\u00a0bpm (it runs about that much lower); else 60\u00a0bpm." },
          { term: "Max heart rate", detail: "The value in Settings; else 208 − 0.7 × your age." },
          { term: "Steps", detail: "Your steps each minute, to count brisk walking that stays under Zone 1." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Each minute earns points by how hard your heart works, as a share of your heart-rate reserve: the gap between your resting and max heart rate.",
        ],
        rows: [
          { term: "Below 40%", detail: "0\u00a0points a minute, or up to half a point while walking briskly: from 80\u00a0steps a minute, in full from 100, and more the closer your heart rate is to 40%" },
          { term: "40-59%", detail: "1\u00a0point a minute" },
          { term: "60-69%", detail: "2\u00a0points a minute" },
          { term: "70-79%", detail: "3\u00a0points a minute" },
          { term: "80-89%", detail: "4\u00a0points a minute" },
          { term: "90% and up", detail: "5\u00a0points a minute" },
        ],
      },
      {
        title: "What the bands mean",
        paragraphs: [
          "The day’s points go on a log scale: Strain = 21 × ln(points + 1) ÷ ln(7,201), where 7,201 is a whole day at 5\u00a0points a minute, plus one. An hour at 70-79% with nothing else gives about 12.3. Doubling your points adds only about 1.6, so each point of Strain is harder to earn than the last.",
        ],
        rows: [
          { term: "0-9.9", detail: "Light" },
          { term: "10.0-13.9", detail: "Moderate" },
          { term: "14.0-17.9", detail: "Strenuous" },
          { term: "18.0-21.0", detail: "All out" },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Strain needs at least 600 heart-rate readings, or 20 spread over at least 10\u00a0minutes; otherwise the day shows Not enough data. Today’s Strain is a running total until midnight. Each activity also gets its own Strain from the heart rate during it.",
          "Heart rate misses effort that barely raises it, such as heavy lifting with long rests. The zone chart and Strain use the same five zones on your heart-rate reserve (max minus resting heart rate): Zone 1 starts at resting + 40% of the reserve, then 60, 70, 80 and 90%. Below Zone 1 is not counted as a zone, so a brisk walk there adds Strain but no zone time. On a day when Google has no minute-by-minute steps, that walking is missing from Strain.",
        ],
      },
    ],
  },
  {
    slug: "strain-target",
    name: "Strain Target",
    summary: "A Strain range for today, set by your Recovery and recent load.",
    href: "/strain",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Your typical session", detail: "The middle of your training days over the last 28\u00a0days (rest days left out), measured in heart-rate load. It can rise at most 10% a month. Until you have training days of your own, a starter session of about Strain 8 (half an hour in heart-rate zone 1; a brisk walk that stays below zone 1 earns less, about 6.5 at most in the same time) stands in, marked as an estimate." },
          { term: "Today’s Recovery, against your usual", detail: "Compared with your own last 28\u00a0days of Recovery. Without a Recovery score there is no target." },
          { term: "Training load (ACWR)", detail: "Your recent heart-rate load (a weighted average, most of it the last week or two) against your longer-term load, up to yesterday." },
        ],
      },
      {
        title: "How it is weighted",
        rows: [
          { term: "Your usual Recovery", detail: "About your typical session, give or take 25%." },
          { term: "Better than usual", detail: "Up to about 1.4× your typical session." },
          { term: "Worse than usual", detail: "Down to about 0.35× your typical session." },
        ],
        paragraphs: [
          "The amount changes smoothly with Recovery, with no jump at the colour edges, and is worked out in heart-rate load before it is shown on the 0 to 21 Strain scale, where the range is about 1 point wide. If your training load is above 1.3, or you have had no session for 5\u00a0days (illness, a holiday), the top of the range is held at your typical session. Some days call for rest instead: when the Health Monitor sees signs of illness, or you logged feeling unwell the day before, the range stops below a training day, and never above Strain 8. If your sessions are light (near the starter), a red Recovery keeps the range at your average day’s Strain, and that hold fades out by a Recovery of 58. On these days Pulse shows only the top (“Up to 6.5”): doing less is fine and counts as on target. With a typical session of Strain 11.3 and an average Recovery, the range is 10.8 - 11.8.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Below the range", detail: "A lighter day than your body can take today." },
          { term: "Inside the range", detail: "Training builds fitness without digging a recovery hole." },
          { term: "Above the range", detail: "More strain than today’s Recovery suggests; expect it to show tomorrow." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "The target needs 7\u00a0days of heart-rate data; with fewer than 14 it is built from the days you have and marked as an estimate. The target does not know your training plan, races or injuries. It is a guide, not a prescription.",
        ],
      },
    ],
  },
  {
    slug: "sleep",
    name: "Sleep Performance",
    summary: "How well last night’s sleep met your need, from 0 to 100%.",
    href: "/sleep",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Hours asleep", detail: "Your main sleep against your sleep need. Naps are not counted here." },
          { term: "Sleep efficiency", detail: "Time asleep as a share of time in bed." },
          { term: "Restorative sleep", detail: "Deep and REM sleep as a share of time asleep." },
          { term: "Sleep consistency", detail: "Your Sleep Regularity over the last 7\u00a0days." },
        ],
        paragraphs: [
          "Your sleep need is the median of your last 28\u00a0nights, at least 7\u00a0hours asleep (8 for teens, easing down to 7 between 17 and 19) and at most 9.5. Until you have 7\u00a0nights, it is 7.5\u00a0hours. It rises as soon as you sleep longer, but drops by at most about 15\u00a0minutes a month, so weeks of short nights show up as debt instead of quietly becoming your new normal.",
          "The Sleep page also shows Disturbances: Fitbit’s brief awakenings, moments of waking too short to count as awake time, marked on the stage chart. They are shown, not scored. Last night’s overnight HRV and blood oxygen readings sit under the heart-rate chart.",
        ],
      },
      {
        title: "How it is weighted",
        rows: [
          { term: "Hours vs. usual need, 50%", detail: "Full marks at 100% of your need." },
          { term: "Efficiency, 20%", detail: "Scored as the percentage itself." },
          { term: "Restorative, 20%", detail: "Full marks when deep plus REM reach 50% of your sleep and deep alone reaches 13%. Deep sleep naturally declines with age, so from 40 these ease to 42% and 9% at 60. Less deep sleep scales this part down, to half at none." },
          { term: "Consistency, 10%", detail: "Scored as the consistency percentage." },
        ],
        paragraphs: [
          "A short night can’t be made up by good quality: the score is never more than 5\u00a0points above your hours vs. need. Sleep 60% of your need and it stops at 65.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "85-100%", detail: "Optimal" },
          { term: "70-84%", detail: "Sufficient" },
          { term: "0-69%", detail: "Poor" },
        ],
        paragraphs: [
          "The key statistics use their own marks for optimal and sufficient: hours vs. needed 85% and 70%, efficiency 85% and 75%, restorative 40% and 30%, consistency 80% and 70%.",
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Sleep Performance scores the main sleep only, once Fitbit has processed it. A night without sleep stages scores its restorative part at your usual (the middle of your last 28 staged nights); with fewer than 5 staged nights to go on, that part is left out and the rest is scaled up. Without a consistency reading, that part counts as 50%. Sleep stages come from a wrist sensor and are an estimate.",
        ],
      },
    ],
  },
  {
    slug: "sleep-planner",
    name: "Sleep Planner",
    summary: "Tonight’s sleep need, and the bedtimes that meet it.",
    href: "/sleep",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Your sleep need", detail: "The median of your last 28\u00a0nights, between 7 and 9.5\u00a0hours asleep (at least 8 for teens). It rises at once but drops slowly, about 15\u00a0minutes a month at most." },
          { term: "Today’s Strain", detail: "Strain above your typical training session adds to the need." },
          { term: "Sleep debt", detail: "What you owe from recent nights." },
          { term: "Naps", detail: "Today’s naps take off the extra time from strain and debt, never your baseline need." },
          { term: "Your last 14 main sleeps", detail: "Your usual wake time and sleep efficiency." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Tonight’s need = your sleep need + 3\u00a0minutes for each Strain point today goes above your typical training session (up to 30\u00a0minutes) + 20% of your sleep debt, less today’s nap time; a nap can cancel those extras but never takes the need below your baseline. A rest day or a usual session adds nothing; twice your usual session adds about 5\u00a0minutes.",
          "Sleep debt runs over your last 14\u00a0nights with sleep. Each night, 60% of the debt so far carries over and what the night fell short beyond the first 30\u00a0minutes is added. Extra sleep pays debt off, and up to an hour of it is kept as credit against later short nights, fading the same way. The previous day’s naps count as sleep, and anything under 10\u00a0minutes clears to zero. An hour short every night builds to about 1\u00a0hour 15\u00a0minutes. A night you stayed up through counts as no sleep, when the band shows you awake and moving from midnight to 6 am; a night with no sleep and no data is skipped.",
          "Bedtimes count back from your typical wake time on recent weekday or weekend mornings, to match tomorrow, taken from the mornings like your last one (so a shift worker's plan follows the current shift) and worked out on the 24-hour clock (so waking around midnight works), allowing for your median efficiency (90% until known). A need of 8\u00a0hours, a 07:00 wake and 90% efficiency give a Peak bedtime of 22:07.",
          "If your wake times vary by an hour or more, the planner also shows the range you usually wake in: the middle 80% of up to 28\u00a0recent nights, counting only the weekday or weekend mornings that match tomorrow. Bedtimes still use the typical time.",
          "Bedtimes never plan on less than 85% efficiency. If you've been awake in bed for much of the night, going to bed even earlier mostly adds more time awake, so the planner assumes 85%: the same 8\u00a0hours at 65% efficiency gives 21:35, not 18:42. Time in bed is also capped for your age, at the most sleep the National Sleep Foundation says may be appropriate: 12\u00a0hours under 14, 11 to age 25, 10 to 64, and 9 from 65. When the cap applies, each band shows the share of your need it actually leaves room for.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Peak", detail: "100% of tonight’s need." },
          { term: "Perform", detail: "85% of tonight’s need." },
          { term: "Get by", detail: "70% of tonight’s need." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "The planner needs 7 main sleeps before it gives bedtimes. It assumes tomorrow looks like your recent mornings and cannot see alarms or plans. Strain and naps later today change tonight’s need. It is a guide, not a prescription.",
        ],
      },
    ],
  },
  {
    slug: "pulse-age",
    name: "Pulse Age",
    summary: "How old your body behaves, and how fast that is changing.",
    href: "/health/healthspan",
    sections: [
      {
        title: "What goes in",
        paragraphs: ["Ten habits and vitals, averaged over 6\u00a0months, each against a reference: a person of your age and sex who meets health guidelines."],
        rows: [
          { term: "VO2 max", detail: "Fitbit’s daily estimate at half weight; each run’s VO2 max pulls it toward the run value and adds weight, so many runs count almost fully. Reference: the median for your age and sex." },
          { term: "Resting heart rate", detail: "Fitbit’s daily value from Google. Reference 60\u00a0bpm for men, 64 for women." },
          { term: "Steps", detail: "Reference 8,000 a day, more steps count up to 10,000. From 55 to 65 both ease down by 2,000. Days you wore Pulse for only part of are left out." },
          { term: "Sleep hours", detail: "Reference 7.5\u00a0hours; 7\u00a0hours or more scores the same. Each night is scored on its own, naps included. Short sleep adds years; long sleep doesn’t." },
          { term: "Sleep consistency", detail: "Reference 81, the median in a large UK study." },
          { term: "Heart rate zones 1-5", detail: "Time from 40% of your heart-rate reserve up, on days you wore Pulse at least 10\u00a0hours awake. Minutes in zones 4-5 count double. Reference 150\u00a0minutes a week." },
          { term: "Heart rate zones 4-5", detail: "Time at 80% of your heart-rate reserve and above, on the same days: what hard minutes add beyond your total. Reference 15\u00a0minutes a week." },
          { term: "Strength activity", detail: "Logged strength workouts. It can only take years off: most adults do none, so none counts as zero. The most comes at 40\u00a0minutes a week; more adds nothing. It counts more fully the more workouts you log (a single one counts for little)." },
          { term: "Lean body mass", detail: "Fat-free mass for your height. Needs weight, body fat and height; without them it counts as typical for your age." },
          { term: "Body fat", detail: "Fat mass for your height, from the same measurements. It adds years above about 28% body fat for most men and 32% for most women; lower is neutral." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Each input maps to a change in mortality risk from a published study. The changes are added, shrunk by 25% for overlap, and turned into years on the rule that mortality risk doubles about every 8\u00a0years. Activity is scored week by week (every 7-day stretch) and averaged, so a few inactive weeks show up straight away. A missing input counts as a typical person of your age and sex. Steps and time in zones both measure how active you are, so each counts half. A resting heart rate of 70\u00a0bpm, all else at reference, adds about 0.75\u00a0years.",
          "Pace of Aging repeats this for your last 30\u00a0days: 1 + (30-day years − 6-month years) ÷ 5. Only the part of the change beyond your own usual month-to-month variation counts, so ordinary ups and downs read as 1.0x and a new habit takes about a month to show. Activity only counts in it with 14 or more of those days worn 10\u00a0hours or more while awake, and a partly worn month counts for less, so a few days of wear can’t swing it.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Younger than your age", detail: "Your inputs beat the reference on balance." },
          { term: "Older than your age", detail: "They fall short of the guidelines on balance. Most people start a year or two older." },
          { term: "Pace below 1.0x", detail: "Your last 30\u00a0days look younger than your 6\u00a0months." },
          { term: "Pace above 1.0x", detail: "They look older. Pace runs from −1.0x to 3.0x." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Time in zones is counted by Pulse from your heart rate, on the same five zones as Strain. Pulse Age appears after 14\u00a0days with activity data, needs at least 5 of the inputs, is Provisional until 20\u00a0days have data, stays within 15\u00a0years of your age, never reads below 18 and updates weekly. Pace of Aging is provisional until your data spans 6\u00a0months. Both rest on population studies, not a clinical test of your body.",
        ],
      },
    ],
  },
  {
    slug: "stress",
    name: "Stress Monitor",
    summary: "How far your heart rate sits above your usual still level, from 0 to 3.",
    href: "/health/stress",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Minute heart rate", detail: "The average heart rate of each minute." },
          { term: "Steps", detail: "Only still minutes count: no steps in that minute or the 2 either side." },
          { term: "Workouts, exercise and sleep", detail: "Minutes inside them are left out, and so are minutes at 40% or more of your heart-rate reserve and the 30\u00a0minutes after a workout or 10+ minutes of exercise, while your heart rate comes down." },
          { term: "Lighter activity", detail: "Housework, errands or a walk (8 or more minutes with steps in 15, with your heart rate up) is left out too, including the still moments in between, and so are the minutes after it while your heart rate is still coming down, for up to 30\u00a0minutes." },
          { term: "Your usual still level", detail: "The typical heart rate of your still minutes, from earlier days." },
        ],
        paragraphs: [
          "Each day’s still level is the median heart rate of its still minutes between 06:00 and 22:00 (at least 60 of them). It feeds the next day’s baseline, unless it sits well above it (a sick day, for example), so one bad week doesn’t change your baseline.",
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Each still minute’s distance above your usual still level is measured in your usual spread, never less than 3.76\u00a0bpm, and mapped onto 0 to 3 on an S-shaped curve. At your usual level it reads 0.4, 1.5 spreads above reads 1.8, and 3 spreads above reads 2.8. A single high minute counts as medium: high needs 2 minutes in a row. When your still heart rate has been raised for hours (heat, coffee through the day, getting ill), that becomes the day’s level, so only what rises above it counts. Today Pulse shows the latest scored minute; past days show the day’s average.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "0-0.9", detail: "Low: calm." },
          { term: "1.0-1.9", detail: "Medium: heart rate above your usual still level." },
          { term: "2.0-3.0", detail: "High: well above your usual still level for at least 2 minutes while you are still. Stress does this, but so can standing still, talking, a meal or caffeine." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Stress is Provisional until your baseline has 28\u00a0days: before that, the minutes of high stress can be off by half an hour a day. For the first 4\u00a0days it uses a fixed spread of 7.65\u00a0bpm and today’s own still level, so 13\u00a0bpm above it reads 2.0. In your first 4\u00a0weeks, days far from your usual still level (a start while ill, say) are left out of the baseline once ordinary days outnumber them. It reads heart rate alone, so standing still, talking, meals or a quick coffee can still raise it for a while; slow, hours-long rises and exercise are filtered out. It is not a measure of how you feel.",
          "Sometimes Google has a day’s step total but not the steps minute by minute. When more than 10% of them (and at least 300) are missing, walking can’t be told apart from stress, so that day shows Steps missing instead of a score. When Google has no total either, 4\u00a0hours of sitting still without a single step mean the same.",
        ],
      },
    ],
  },
  {
    slug: "energy-bank",
    name: "Energy Bank",
    summary: "An estimate of how much energy you have left today, 0 to 100%.",
    href: "/",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Recovery’s body signals and Sleep Performance", detail: "Set the starting level when you wake. The body signals are heart rate variability, resting heart rate, breathing and temperature." },
          { term: "Heart-rate load", detail: "Each minute’s heart-rate points, as in Strain, brisk walking included." },
          { term: "Steps", detail: "Everyday walking below Zone 1, matched to your day’s step total." },
          { term: "Stress", detail: "High-stress minutes drain; calm, still minutes recharge." },
          { term: "Naps", detail: "Recharge." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: ["At wake you start at 60% of your Recovery from its body signals plus 40% of Sleep Performance: body signals 70% and sleep 80% start you at 74%. Recovery’s own sleep part is left out here, so a bad night counts once, not twice. Then, minute by minute until bedtime:"],
        rows: [
          { term: "Awake", detail: "−0.025 a minute, 24 over 16\u00a0hours." },
          { term: "Heart-rate load", detail: "−0.12 a minute for each heart-rate point, 1 to 5. An hour at 70-79% of your reserve costs 21.6." },
          { term: "Steps", detail: "−0.15 for every 100\u00a0steps in minutes without heart-rate points: 8,000 cost 12." },
          { term: "High stress", detail: "−0.08 a minute." },
          { term: "Low stress, still", detail: "+0.01 a minute." },
          { term: "Napping", detail: "+0.25 for each minute asleep, up to 90\u00a0minutes, with no drain. Going back to sleep within 2\u00a0hours of waking is part of your night, not a nap." },
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "67-100%", detail: "Plenty in reserve." },
          { term: "34-66%", detail: "Pace yourself." },
          { term: "0-33%", detail: "Running low." },
        ],
        paragraphs: ["The level stays between 0 and 100%. Below 20% every drain slows down, so it falls ever more gently instead of stopping at 0. The three biggest drains are listed by name."],
      },
      {
        title: "Limits",
        paragraphs: [
          "Energy Bank needs today’s Recovery and last night’s main sleep; without them it shows no value, and it is Provisional while Recovery is. It runs from when you wake until you next fall asleep, past midnight too, for at most 24\u00a0hours; after midnight, Home keeps showing it while you’re still up. It is a model with tuned constants and no published validation, set so a typical day ends between 15% and 40%. On a quiet day most of the drain is still the hours you were awake. It cannot see mental effort that leaves heart rate unchanged, food or caffeine. It is an estimate, not a measurement.",
          "On a day with missing step data, stress is left out and the missing steps are taken from Google’s daily total, spread over the time you were awake. The level is then usually within about 4\u00a0points of what full data would give, but can be 10 off. The card says so.",
        ],
      },
    ],
  },
  {
    slug: "health-monitor",
    name: "Health Monitor",
    summary: "Last night’s five vitals against your own normal ranges.",
    href: "/health/monitor",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Resting heart rate", detail: "Fitbit’s sleeping heart rate (non-REM) once it has 14\u00a0nights of history, shown as Sleeping heart rate; before that Fitbit’s daily resting heart rate from Google. In bpm." },
          { term: "Heart rate variability", detail: "Fitbit’s nightly HRV, in ms. Its sheet also draws last night’s readings, about every 5\u00a0minutes asleep." },
          { term: "Respiratory rate", detail: "Breaths per minute asleep, in rpm." },
          { term: "SpO2", detail: "Blood oxygen overnight, in %. Its sheet also draws last night’s readings and marks the lowest." },
          { term: "Skin temperature", detail: "Last night against Google’s skin-temperature baseline, in °C." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Resting heart rate and HRV use Google’s personal ranges when Google gives them, and skin temperature uses ± 2 of Google’s 30-night standard deviation around its baseline. Otherwise, and always for respiratory rate and SpO2, a normal range is your baseline ± 2.5 of your usual night-to-night swings, built from earlier nights only. Pulse’s narrowest ranges are about ±3.1\u00a0bpm of resting heart rate, ±16% of your usual HRV, ±1.6\u00a0rpm, ±1.6\u00a0points of SpO2 and ±0.94\u00a0°C, and they are wider for your first 2\u00a0weeks. SpO2 is one-sided and compared with your own normal: 2\u00a0points below it, or below 92%, is low, and a high value is never flagged. Overnight averages run a little lower than daytime readings, so many healthy people sit at 94-96% at night. Home only mentions SpO2 when it is below 92% or 3\u00a0points below your normal.",
          "The illness signal compares resting heart rate, HRV, skin temperature and respiratory rate with your 30\u00a0nights before. A vital fires at 2 standard deviations in the unwell direction and adds 22\u00a0points per extra deviation, up to 40. With at least 2 vitals firing, 25\u00a0points is mild and 50 is raised. If you logged alcohol or sauna the day before or travel in the last 4\u00a0days, or had a hard or unusually late workout, Pulse takes that as the likely cause instead. A logged illness counts from the first day.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Within range", detail: "Inside your normal range." },
          { term: "Elevated or Low", detail: "Outside it; the chip names the bound you crossed." },
          { term: "Below your usual", detail: "SpO2 at least 2 points under your own normal." },
          { term: "Below 92%", detail: "SpO2 under 92%, whatever your normal." },
          { term: "Illness signal", detail: "Several vitals moved together, a pattern often seen early in illness." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "A range from Google is there as soon as Google sends one. Pulse’s own range needs 4 earlier nights and lapses after 14\u00a0nights without a value; without Google’s baseline, skin temperature needs Pulse’s own first, so it takes about 8\u00a0nights. The illness signal stays quiet until 14 of your last 30\u00a0nights have resting heart rate or HRV. A flagged vital is a prompt to notice, not a diagnosis.",
        ],
      },
    ],
  },
  {
    slug: "fitness",
    name: "Fitness level",
    summary: "Your VO2 max compared with people of your age and sex.",
    href: "/health/fitness",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "VO2 max", detail: "Your latest run value. After 14\u00a0days it gradually gives way to Fitbit’s latest daily estimate, and after 90\u00a0days only the estimate counts. Anything but a recent run is marked Estimate." },
          { term: "Age and sex", detail: "From your profile." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Pulse places your VO2 max in the FRIEND reference table (Kaminsky 2015): lab treadmill tests from 7,783 adults without heart disease, by sex and age decade. Pulse compares you with your exact age: the table's rows hold at the middle of each decade (25, 35 … 75) and it reads between them, so a birthday doesn’t move your result. Under 25 uses the 20s; past 75 the table is continued in line with the Pulse Age reference. It reads between the published percentiles and keeps the result between the 5th and the 95th. A man of 35 at 45.0\u00a0ml/kg/min sits just under the 60th percentile: Good.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "80th percentile and up", detail: "Superior" },
          { term: "60th-79th", detail: "Excellent" },
          { term: "40th-59th", detail: "Good" },
          { term: "20th-39th", detail: "Fair" },
          { term: "Below the 20th", detail: "Poor" },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Fitbit’s VO2 max is an estimate, while the table is lab-measured, so treat the percentile as approximate. The 2015 table runs 1.5-4.6\u00a0ml/kg/min higher than its 2022 update, so you may place a little low. The same table’s median is the VO2 max reference in Pulse Age.",
        ],
      },
    ],
  },
  {
    slug: "training-balance",
    name: "Training balance",
    summary: "Whether your recent training load is above or below what you are used to.",
    href: "/health/fitness",
    sections: [
      {
        title: "What goes in",
        paragraphs: [
          "Your daily heart-rate load: the minutes you spent in each heart-rate zone, weighted 1 to 5, plus brisk walking below zone 1 at up to half a point a minute (the TRIMP behind Strain, before Strain squashes it onto 0 to 21, so twice the work counts twice). A day with the band worn but too little heart rate counts as 0; a day without the band is skipped. Today’s load counts from tomorrow.",
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Training load (ACWR) is your recent daily load divided by your longer-term load, up to yesterday: today counts from tomorrow, so the ratio doesn’t drop each morning and jump after your workout. Both are weighted averages over the days the band saw: each day counts a little less as it ages, about a week for the recent one and six weeks for the longer one (the same as Fitness’s fatigue and fitness). Because a session fades gradually instead of dropping out after exactly 7\u00a0days, which days you train no longer swings the ratio; the total does. 1.00 means your recent load matches your usual; twice your usual for a week reads about 1.4, and keeping it up for another week takes it towards 1.5. Reports use the last day of the week or month that has a ratio; Fitness shows today’s. With under about 30 a day of load over the 28 days, the ratio isn’t shown (“Light load”): there’s too little load to compare, and one walk would read as a spike. A big jump still shows: this week averaging 1.3 times 30 or more reads building fast or spiking.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Below 0.80", detail: "Undertrained (Detraining on Fitness): load dropped below your usual. Shown for information only: a lighter week is not a warning." },
          { term: "0.80-1.29", detail: "Balanced (Optimal): the usual sweet spot." },
          { term: "1.30-1.49", detail: "Overreaching (Pushing): load is rising faster than you are used to." },
          { term: "1.50 and up", detail: "Overreaching (High risk): load jumped well above your usual." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "Training load needs 14\u00a0days with load in the last 28, and 4 in the last 7. A day counts when the band saw it: about 2\u00a0hours of wear while awake, or a workout. A day worn only in bed is skipped, not counted as rest, since its activity wasn’t seen. Your usual starts from your first week and settles over the next few. A big training block keeps your usual raised for several weeks after it, so ordinary weeks then read as ramping down. It compares you with yourself, so it says nothing about whether your usual load suits your goals. The 0.8-1.3 sweet spot comes from team-sport injury research (Gabbett 2016) and is a rule of thumb.",
        ],
      },
    ],
  },
  {
    slug: "journal-impact",
    name: "Behaviour insights",
    summary: "How each behaviour you log goes with your next day’s scores.",
    href: "/journal/insights",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Journal check-ins", detail: "Each behaviour you answered yes or no for an evening, over the last 90\u00a0days. Before noon, a check-in opens on last night if you haven\u2019t logged it." },
          { term: "Next-day scores", detail: "The next morning’s Recovery and HRV, and that night’s Sleep Performance." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "For each behaviour, Pulse compares the days you answered yes with the days you answered no: the difference in average next-day score. HRV shows as the change in standard deviations from your baseline. A 90% range around that difference (a Welch t-interval) shows how sure it is; it is wider when a habit comes in runs of days, since your scores carry over from day to day. Because many behaviours are compared at once, a difference only counts as clear if it also passes a false-discovery check (Benjamini\u2013Hochberg) across your behaviours. Days next to an illness are left out of every other behaviour.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Clear effect", detail: "The 90% range sits above or below zero, and it holds up after allowing for how many behaviours were compared." },
          { term: "Possible effect", detail: "The 90% range excludes zero, but it doesn\u2019t pass the check across behaviours, so it may be chance. Shown lighter; keep logging." },
          { term: "No clear effect", detail: "The range crosses zero." },
          { term: "Needs more data", detail: "Fewer than 5 yes days or 5 no days." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "This is an association, not proof of cause. It does not adjust for other behaviours or training, so a tag you tend to log on hard days can look harmful. About 1 in 10 behaviours with no real effect shows a possible effect by chance, and fewer than 1 in 50 a clear one. Effects that show up tend to look larger than they really are. Days without an answer are left out.",
        ],
      },
    ],
  },
  {
    slug: "sleep-consistency",
    name: "Sleep consistency",
    summary: "How closely your sleep and wake times repeat from day to day.",
    href: "/sleep",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Sleep sessions", detail: "Main sleeps and naps, minute by minute." },
          { term: "Known nights", detail: "A day counts when Pulse knows how its night went: a main sleep, or a night the band shows you spent awake. Naps alone don’t count." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Pulse splits the last 7 noon-to-noon days into minutes, each asleep or awake, and checks each minute against the same minute the next day. A day counts when Pulse knows how you slept that night: a sleep was recorded, or the band showed you awake through it. Wearing the band only in bed is enough. The Sleep Regularity Index (Phillips 2017) is −100 + 200 × the share that match: 100 means an identical schedule, around 0 a random one. Pulse shows it from 0 to 100%, with anything below zero as 0%. A 1-hour nap lowers it by about 3\u00a0points.",
          "It makes up 10% of Sleep Performance and is one of the inputs to Pulse Age.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "80-100%", detail: "Optimal" },
          { term: "70-79%", detail: "Sufficient" },
          { term: "0-69%", detail: "Poor" },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "It needs 2 worn days in a row within the window; otherwise there is no value. Days without the band are skipped rather than counted as awake. Fitbit’s sleep sessions leave out brief wakes, so this reads somewhat higher than a lab measure. On the night the clocks change, times are compared 1\u00a0hour apart.",
        ],
      },
    ],
  },
  {
    slug: "recovery-forecast",
    name: "Recovery forecast",
    summary: "An estimate of tomorrow morning’s Recovery.",
    href: "/recovery",
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "Recent Recovery", detail: "Your scores over the last 60\u00a0days, and today’s." },
          { term: "Today’s Strain", detail: "So far, against your typical training session over the last 28\u00a0days. Only a day harder than that counts." },
          { term: "Tonight’s sleep", detail: "Pulse assumes tonight goes like your last 3\u00a0nights." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: ["The forecast starts from your usual Recovery (your 60-day average, drawn toward 58 while you have little history) and leans toward today’s score by how much your days usually carry over to the next, more while Pulse sees you may be getting ill. Then two nudges:"],
        rows: [
          { term: "Strain", detail: "3\u00a0points off for each Strain point today goes above your typical session, up to 12. A lighter day, or a day you have not trained yet, adds nothing." },
          { term: "Sleep", detail: "What Recovery’s sleep part would add if tonight’s sleep scores like your last 3\u00a0nights against your usual: a run of poor nights takes points off, a run of good ones adds a little. Sleep debt and naps don’t change it." },
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "67-100%", detail: "Green, as for Recovery." },
          { term: "34-66%", detail: "Yellow." },
          { term: "0-33%", detail: "Red." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "The forecast starts after 14\u00a0nights of Recovery. The range beside it comes from the spread of your last 28\u00a0scores and is set to hold about 8 mornings in 10. It is wide, often ±30\u00a0points, so read the forecast as a rough guide. Most of each morning’s Recovery is that night’s own ups and downs, so even a good forecast is typically about 17\u00a0points off. It cannot know tonight’s alcohol, stress or illness, or how you will actually sleep.",
        ],
      },
    ],
  },
  {
    slug: "training-load",
    name: "Fitness, fatigue and form",
    summary: "Your long-term and short-term training load, and the gap between them.",
    href: "/health/fitness",
    sections: [
      {
        title: "What goes in",
        paragraphs: [
          "Your daily heart-rate load (TRIMP: zone-weighted minutes, plus brisk walking below zone 1), the same load as Training balance, so the numbers are load units rather than Strain. A day with the band worn but too little heart rate counts as 0.",
        ],
      },
      {
        title: "How it is weighted",
        rows: [
          { term: "Fitness", detail: "A rolling average of daily load that fades with a 42-day time constant." },
          { term: "Fatigue", detail: "The same with a 7-day time constant, so it reacts faster." },
          { term: "Form", detail: "Fitness minus Fatigue." },
        ],
        paragraphs: ["Both averages start from your mean load over the first 7\u00a0days."],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "Form above 0", detail: "Your recent load is lighter than your longer-term load: you are fresher." },
          { term: "Form below 0", detail: "You are carrying fatigue from recent training." },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "It needs 14\u00a0days with load. Up to 3\u00a0days in a row without the band are skipped. Over a longer gap, up to 14\u00a0days, fitness holds and fatigue moves back towards it; past that the run starts again. It settles after about 42\u00a0days. Apart from brisk walking, heart rate is its only input, so load that barely raises heart rate is missed.",
        ],
      },
    ],
  },
  {
    slug: "hr-recovery",
    name: "Heart rate recovery",
    summary: "How far your heart rate drops in the minute after a workout.",
    href: null,
    sections: [
      {
        title: "What goes in",
        rows: [
          { term: "End heart rate", detail: "The highest reading in the last 30\u00a0seconds of the activity." },
          { term: "One minute later", detail: "The median reading 45-75 seconds after the end, from at least 3\u00a0readings." },
        ],
      },
      {
        title: "How it is weighted",
        paragraphs: [
          "Heart rate recovery = end heart rate − heart rate one minute later, in bpm. It is measured only after a hard enough finish: at least 2\u00a0minutes in a row at 70% or more of your max heart rate within the last 5\u00a0minutes.",
        ],
      },
      {
        title: "What the bands mean",
        rows: [
          { term: "20\u00a0bpm or more", detail: "Good" },
          { term: "12-19 bpm", detail: "Typical" },
          { term: "Below 12\u00a0bpm", detail: "Low" },
        ],
      },
      {
        title: "Limits",
        paragraphs: [
          "It needs dense heart rate around the end of the activity, which Fitbit does not always record; otherwise it shows Not enough heart-rate data. Moving about in that first minute, or stopping the activity late, lowers the drop. Compare it across similar workouts, not between different sports.",
        ],
      },
    ],
  },
]
