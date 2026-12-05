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
cd apps/collector && npx tsx --env-file=../../.env src/evals/cli.ts push   # accidents.json -> Langfuse
cd apps/collector && npx tsx --env-file=../../.env src/evals/cli.ts pull   # Langfuse -> accidents.json
cd apps/collector && npx tsx --env-file=../../.env src/evals/cli.ts run    # scores the Langfuse dataset
```

`draft` reads a database export (`{ accidents, articles }` for a year) and adds items for
accidents that are not in the dataset yet, spread over months and sources.

## With Langfuse

With `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` set, the Langfuse dataset `aobtd-extractor`
and `accidents.json` are two copies of the same items, kept in step by hand:

- `push` sends every local item to Langfuse (upsert by id). Run it once to create the dataset,
  and after editing the file.
- `pull` brings items created or edited in Langfuse into the file, which then goes through
  code review like any change. A validated local item is never replaced by a different Langfuse
  copy unless you pass `--force`. Archived items are listed, not deleted.
- `run` scores the **Langfuse** items and records the run as the experiment `extractor-rules`,
  linked to each dataset item: scores `relevance`, `location`, `fatalities` and `aircraft` per
  item, `precision`, `recall` and `f1` per run. Comparing runs in Langfuse shows whether a rule
  change helped. It warns when the two copies differ. Without keys it scores the file.

Adding data in Langfuse:

- **New item:** create it in the dataset with `input` `{ "title": "...", "source": "<slug>", "publishedAt": "<ISO date>" }`,
  `expectedOutput` `{ "relevant": true, "location": "...", "fatalities": 2, "aircraft": null }` and
  `metadata` `{ "validated": true }`.
- **From a real scan:** open a `scan-source` trace, pick the `analyze-article` observation the
  rules got wrong and add it to the dataset. Its input already has the title; anything missing
  in the expected output is prefilled from the current rules on `pull` and left unvalidated,
  so check it (in the file or in Langfuse) and set `validated`.

## The improvement loop

1. Validate new drafts (in the file, or in Langfuse followed by `pull`).
2. `run`: each `✗` line is a title the rules get wrong.
3. Copy that title into `test/extract.test.ts` as a failing test, fix `src/extract.ts`.
4. `run` again: the score should go up and no other item should break.
5. `source precision` shows which sources bring the most false positives (candidates to
   tighten or drop in a new migration).

No LLM is involved: the extractor and the scorers are deterministic and cost no tokens.
