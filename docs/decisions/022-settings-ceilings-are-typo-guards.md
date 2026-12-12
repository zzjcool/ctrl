# 022 — A settings ceiling is a typo guard, not a policy

The owner asked for the hand-picked upper limits on the runtime settings to be looked at and opened
up: 「类似的就直接放开。如果觉得可以的话，不用再问我了，太多了，我确认不过来」. The audit below
found that almost every ceiling in `src/settings/registry.ts` was a round number nobody had measured
— 12 workers, 120 stall minutes, 240 timeout minutes, 1440 idle minutes, 48 beats a day, 200 focus
children, 3 600 000 ms — and that every layer happily refused a value above it. None of those numbers
was a property of the machine, the model or the API; they were guesses made while writing the
registry, and they had become a wall between the user and their own agent.

So a ceiling is now defined as a **typo guard**: it only has to sit far above anything a person would
ask for on purpose, so that a stray zero or a pasted number is refused instead of stored and obeyed.
It is no longer a statement about how much automation someone is allowed to buy.

## The two numbers that are real limits

Only two ceilings are properties of the platform rather than a guess, and they are named in
`src/settings/limits.ts`:

- `MAX_TIMER_MS = 2_147_483_647`. Node keeps a timer delay in a signed 32-bit int; above that,
  `setInterval`/`setTimeout` overflow and fire almost immediately. Every millisecond setting stops
  here.
- `SDK_MAX_TOKENS_CEILING = 65_536`. The durable engine hands this value to pi-ai as the model's
  `maxTokens`, so it has to fit inside the model's own context and output window.

`e43deae8` had called 3 600 000 ms "a physical ceiling" while widening `heartbeatTickMs`; that claim
was wrong — an hour is not a platform bound. It is now `MAX_TIMER_MS`, which still leaves an hourly
tick writable (the test that guarded that stays).

## The typo guards

Four guards cover every remaining unit, plus the two real limits above:

| guard | value | used for |
| --- | --- | --- |
| `SETTING_COUNT_CEILING` | 999 | items in one event, queue, batch or day (workers, queued jobs, retries, children …) |
| `SETTING_ROW_CEILING` | 10 000 | rows one HTTP response may carry (`jobsListLimit`, `jobsListLimitMax`) |
| `SETTING_AMOUNT_CEILING` | 1 000 000 | durations written in minutes, and character budgets |
| `SETTING_TOKEN_CEILING` | 1 000 000 000 | a day of billable tokens |

Floors were left alone. `0` still means off or unlimited wherever the notes say so, `1` still means
"at least one" for the counts that cannot be zero, and `heartbeatTickMs`, `dreamTickMs`,
`schedulerTickMs`, `pendingRetryMs` and `durableResumeTimeoutMs` keep their 1 000 ms floor because a
sub-second loop is a busy-loop, not a preference.

## The audit

Default, old range, new range, and the commit that introduced the old number. No commit message
anywhere in the history gives a reason for any of those numbers, and none of the setting notes did
either; the column names the commit that first wrote the ceiling.

| setting | default | was | now | registry | introduced by |
| --- | --- | --- | --- | --- | --- |
| `maxWorkers` | 6 | 1..12 | 1..999 | `src/settings/registry.ts:78` | `acc2c08a` (default 3, max 12); default 6 and the ceiling 999 come from `3f37b2e8` |
| `maxQueuedJobs` | 8 | 0..50 | 0..999 | `:92` | `acc2c08a` |
| `jobTimeoutMinutes` | 30 | 0..240 | 0..1 000 000 | `:106` | `acc2c08a` |
| `stallMinutes` | 8 | 0..120 | 0..1 000 000 | `:120` | `acc2c08a` |
| `stallGraceMs` | 120 000 | 0..600 000 | 0..2 147 483 647 | `:134` | `acc2c08a` |
| `durableResumeTimeoutMs` | 120 000 | 1 000..600 000 | 1 000..2 147 483 647 | `:149` | `dca4ec2d` |
| `heartbeatIdleMinutes` | 60 | 0..1440 | 0..1 000 000 | `:286` | `9f2871fa` |
| `heartbeatMaxPerDay` | 4 | 0..48 | 0..999 | `:304` | `9f2871fa` |
| `heartbeatTokenBudget` | 2 500 000 | 0..5 000 000 | 0..1 000 000 000 | `:322` | `9f2871fa` |
| `schedulerTokenBudget` | 1 000 000 | 0..20 000 000 | 0..1 000 000 000 | `:347` | `233540d1` |
| `heartbeatTickMs` | 60 000 | 1 000..3 600 000 | 1 000..2 147 483 647 | `:371` | `9f2871fa`, widened by `e43deae8` |
| `heartbeatSafetyMs` | 300 000 | 0..3 600 000 | 0..2 147 483 647 | `:393` | `9e6dd90f` |
| `dreamIdleMinutes` | 10 | 0..1440 | 0..1 000 000 | `:414` | `9f2871fa` |
| `dreamTickMs` | 60 000 | 1 000..3 600 000 | 1 000..2 147 483 647 | `:434` | `9f2871fa` |
| `schedulerCooldownMs` | 60 000 | 0..3 600 000 | 0..2 147 483 647 | `:452` | `9f2871fa` |
| `schedulerDebounceMs` | 2 000 | 0..600 000 | 0..2 147 483 647 | `:468` | `9f2871fa` |
| `schedulerMaxAttemptsPerDay` | 3 | 0..200 | 0..999 | `:484` | `9f2871fa` |
| `maxRelaysPerFocus` | 8 | 0..100 | 0..999 | `:501` | `6f4bfdf4` |
| `maxSplitFanOut` | 6 | 1..50 | 1..999 | `:518` | `6f4bfdf4` |
| `maxGoalChildren` | 12 | 1..200 | 1..999 | `:534` | `6f4bfdf4` |
| `focusResumeMinutes` | 30 | 0..1440 | 0..1 000 000 | `:550` | `b339ba3f` |
| `schedulerTickMs` | 300 000 | 1 000..3 600 000 | 1 000..2 147 483 647 | `:569` | `9f2871fa` |
| `maxSearchChars` | 2 000 | 200..20 000 | 200..1 000 000 | `:587` | `845f5678` |
| `maxSearchQueries` | 4 | 1..10 | 1..999 | `:601` | `845f5678` |
| `maxPendingAttempts` | 3 | 0..10 | 0..999 | `:615` | `845f5678` |
| `maxInboxPending` | 32 | 1..256 | 1..999 | `:629` | `c4e712ac` |
| `noticeReportDebounceMs` | 1 500 | 0..60 000 | 0..2 147 483 647 | `:643` | `7315863c` |
| `pendingRetryMs` | 30 000 | 1 000..300 000 | 1 000..2 147 483 647 | `:657` | `845f5678` |
| `jobsListLimit` | 20 | 1..200 | 1..10 000 | `:672` | `845f5678` |
| `jobsListLimitMax` | 200 | 1..1 000 | 1..10 000 | `:686` | `845f5678` |
| `sdkMaxTokens` | 8 192 | 256..65 536 | 256..65 536 | `:700` | `845f5678` |

The twelve settings without a numeric range (`modelsUri`, `timezone` and the ten enums) are not in
the table: their "range" is an option list or a free string, and nothing there was capped.

`SETTING_ROW_CEILING` survives at 10 000 because a jobs response is held in memory in one go; it is
the one guard raised rather than removed, and `jobsListLimit`/`jobsListLimitMax` still clamp each
other as before.

## One spec, three layers

Nothing in the release had to be typed three times, because the registry spec already is the single
source:

- **validation** — `src/settings/settings.ts` clamps a write to `spec.min..spec.max` and reports the
  clamp; `startServer` refuses a seeded flag outside the range instead of clamping it silently.
- **CLI** — `bounded()` in `src/cli/index.ts` reads `spec.min`/`spec.max`, so `ctrl serve
  --stall-minutes` accepts exactly what the API accepts and refuses the rest with the setting named.
- **UI** — `src/web/public/settings.js` copies `setting.min`/`setting.max` from `/api/settings` into
  `input.min`/`input.max`; the page has no copy of its own.

The tests that keep them together: `tests/unit/settings-cli-chain.test.ts` (flag vs registry, seed vs
registry), `tests/unit/settings-ceilings.test.ts` (every ceiling is a named guard, every released
number stays released, the API stores the guard itself), and the e2e test in
`tests/e2e/settings-ui.test.ts` (every int row's rendered floor and ceiling come from the API).
