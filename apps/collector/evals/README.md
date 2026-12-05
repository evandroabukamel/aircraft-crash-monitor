# Extractor evals

`accidents.json` is the ground truth for the rule-based extractor (`src/extract.ts`): real titles
the collector stored, checked by a person. `npm run eval -w @aobtd/collector -- run` scores the
current rules against it, so every change to the regexes can be measured before it is pushed.

## Validating an item

Each item was drafted from what the pipeline stored, so most fields only need a glance. For each one:

1. Read `input.title` (and open `metadata.url` if the title is not enough).
2. Fix `expectedOutput` where it is wrong, judging **from the title alone**:
   - `relevant`: `true` when the title reports a recent crash of a manned aircraft. Follow-ups
     (investigation reports, funerals, anniversaries, lawsuits), false alarms, drones and
     accidents from an earlier year are `false`.
   - `location`: the most specific place the title names (e.g. `"Guelph"`), or `null`.
   - `fatalities`: deaths the title states (`0` for "no casualties"), or `null` when it doesn't say.
   - `aircraft`: make and model as written (e.g. `"Cessna 172"`), or `null`.
3. Set `metadata.validated` to `true`. Use `metadata.note` for anything worth remembering.

`metadata.note` may start with a suggestion from Claude: treat it as a hint, not as the answer.
`metadata.stored` keeps what the database had when the item was drafted.

Only validated items are scored (`--all` scores the drafts too). Once an item is validated, leave
it as it is: it now guards the rules against regressions.

## Commands (from the repo root)

```bash
npm run eval -w @aobtd/collector -- run                 # score the validated items
npm run eval -w @aobtd/collector -- run --min-f1=0.9    # exit 1 below the threshold (CI gate)
npm run eval -w @aobtd/collector -- draft reports/export-2026.json 20   # add 20 new drafts
cd apps/collector && npx tsx --env-file=../../.env src/evals/cli.ts push   # dataset -> Langfuse
cd apps/collector && npx tsx --env-file=../../.env src/evals/cli.ts run    # run recorded in Langfuse
```

`draft` reads a database export (`{ accidents, articles }` for a year) and adds items for
accidents that are not in the dataset yet, spread over months and sources.

With `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` set, `run` is recorded as a Langfuse
experiment named `extractor-rules`: one trace per item with `relevance`, `location`, `fatalities`
and `aircraft` scores, plus run-level `precision`, `recall` and `f1`. Comparing runs shows
whether a rule change helped. `push` uploads the items to the Langfuse dataset `aobtd-extractor`
so they can also be reviewed in the Langfuse UI (the JSON file stays the source of truth).

## The improvement loop

1. Validate new drafts.
2. `run`: each `✗` line is a title the rules get wrong.
3. Copy that title into `test/extract.test.ts` as a failing test, fix `src/extract.ts`.
4. `run` again: the score should go up and no other item should break.
5. `source precision` shows which sources bring the most false positives (candidates to
   tighten or drop in a new migration).

No LLM is involved: the extractor and the scorers are deterministic and cost no tokens.
