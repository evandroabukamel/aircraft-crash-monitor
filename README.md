# Aircraft crash monitor

A web page with a map of **manned aircraft** crashes in the last 24 hours, in the current month and in each month of any year, with counters next to the map. Clicking a marker shows the list of news reports and official statements that mention the accident.

The site is available in 10 languages: Portuguese (Brazil), Portuguese (Portugal), English, Spanish, German, French, Simplified Chinese, Japanese, Russian and Ukrainian. The flag button in the top right corner opens a language menu.

A **search box** answers questions in natural language ("quais acidentes aconteceram em Minas Gerais em 2025?", "and the year before?") and plots the accidents it finds on the same map, with a short answer that cites them. See [Search by question](#search-by-question-llm).

Collection is done by an **MCP server**, which scans each source once a day and stores everything in **PostgreSQL**.

## Architecture

```
apps/collector   MCP server + scheduler: reads the sources, filters, geocodes and stores
apps/api         HTTP API (Hono): a Cloudflare Worker, or a Node server that also serves the site (Docker)
apps/web         Site in React + Vite + Leaflet
packages/core    Shared types, database connection and migrations
```

```
sources (RSS/Atom/HTML) ──► collector (MCP) ──► PostgreSQL ◄── api ◄── web
                                   ▲
                     MCP client (Claude, etc.)
```

### Collection schedule

Each source belongs to one of four daily windows: **00h, 06h, 12h and 18h UTC** (column `sources.scan_slot`). So each site is scanned **once a day**, with 6h between one group of sources and the next.

The control lives in the database: before scanning, the collector "claims" the source with an atomic `UPDATE` that only succeeds if it hasn't been scanned in the period yet. Restarting the process or running more than one instance doesn't cause extra scans, and a window missed while the server was down is caught up when it comes back.

### How a news item becomes a marker

1. **Thrifty download:** conditional GET (`ETag`/`Last-Modified`), size limit and timeout. URLs already stored are dropped before any processing.
2. **Rule-based filter, no LLM** (zero token cost): the item must mention an aircraft and a crash (in Portuguese, English, French, German, Norwegian, Swedish or Danish) and must not be about drones, model aircraft, missiles, satellites, inspections, recalls or lawsuits. Items that cite a year before their publication are follow-ups on old accidents and are dropped too.
3. **Extraction:** location, number of fatalities ("6 aboard, no survivors" counts as 6), aircraft model and date ("yesterday" is adjusted). State codes such as MG, SC or NSW are expanded to the full name and country before geocoding.
4. **Geocoding** with Nominatim (OpenStreetMap), at most 1 query per second and with a permanent cache in the database (not-found places included). Items without an identifiable location don't go on the map.
5. **Grouping:** items within 60 km and 48h of each other become the same accident, which then lists every source.

### Sources

| Window | Source | Kind | How it is read |
|---|---|---|---|
| 00h | Aviation Safety Network (Flight Safety Foundation) | Database | Wikibase list (HTML), only `w/o` and `sub` damage |
| 00h | BBC News | Agency | RSS |
| 00h | CENIPA (Brazilian Air Force) | Official body | Google News RSS search |
| 06h | Reuters | Agency | Google News RSS search (`site:reuters.com`) |
| 06h | NTSB (USA) | Official body | Google News RSS search |
| 06h | BEA (France) | Official body | Google News RSS search |
| 12h | Associated Press | Agency | Google News RSS search (`site:apnews.com`) |
| 12h | AAIB (United Kingdom) | Official body | gov.uk Atom feed |
| 12h | TSB (Canada) | Official body | Google News RSS search |
| 18h | Agência Brasil (EBC) | Agency | RSS |
| 18h | ATSB (Australia) | Official body | Google News RSS search |
| 18h | FAA (USA) | Official body | Google News RSS search |
| 18h | BFU (Germany) | Official body | Google News RSS search |
| 00h | TASS (Russia) | Agency | Google News RSS search (`site:tass.com`, English) |
| 06h | The Moscow Times (Russia) | Agency | Google News RSS search |
| 12h | MAK / Rosaviatsia (Russia) | Official body | Google News RSS search |
| 18h | Xinhua (China) | Agency | Google News RSS search (`site:english.news.cn`) |
| 00h | South China Morning Post (Hong Kong) | Agency | Google News RSS search |
| 06h | CAAC (China) | Official body | Google News RSS search |
| 12h | AAIB / DGCA (India) | Official body | Google News RSS search |
| 18h | The Hindu (India) | Agency | Google News RSS search |
| 00h | The Indian Express (India) | Agency | Google News RSS search |
| 06h | Yonhap (South Korea) | Agency | Google News RSS search |
| 12h | The Korea Herald (South Korea) | Agency | Google News RSS search |
| 18h | ARAIB (South Korea) | Official body | Google News RSS search |
| 00h | NHK World (Japan) | Agency | Google News RSS search |
| 06h | Kyodo News (Japan) | Agency | Google News RSS search |
| 12h | JTSB (Japan) | Official body | Google News RSS search |
| 18h | NRK (Norway) | Agency | Google News RSS search, in Norwegian |
| 00h | SVT (Sweden) | Agency | Google News RSS search, in Swedish |
| 06h | NSIA / Havarikommisjonen (Norway) | Official body | Google News RSS search, in Norwegian |
| 12h | SHK / Statens haverikommission (Sweden) | Official body | Google News RSS search, in Swedish |

Reuters, AP and most investigation bodies don't publish their own RSS; for them the Google News search already filters for accidents and returns few items. Only official bodies and established outlets (agencies, public broadcasters, reference papers) are used, never tabloids. Asian outlets are read in their English editions. Denmark has no source of its own: DR, TV2 and the Danish investigation board are not indexed by Google News. Sources live in the `sources` table and can be enabled, disabled or moved to another window without code changes.

The ASN website currently answers automated requests with HTTP 403, so that source gets no data.

## Running it

### With Docker

```bash
docker compose up --build
```

- Site and API: http://localhost:3000
- MCP server (Streamable HTTP): http://localhost:3333/mcp

### On Cloudflare Workers

Each app is its own Worker, with its own `wrangler.jsonc`:

| Worker | Config | What it runs |
|---|---|---|
| `aobtd-web` | `apps/web/wrangler.jsonc` | The built site as static assets (SPA fallback). `/api/*` is handed to `aobtd-api` through a service binding, so the browser talks to one origin. |
| `aobtd-api` | `apps/api/wrangler.jsonc` | The API (Hono), one database connection per request. Public on workers.dev (or a custom domain); the site calls it at `VITE_API_URL`. |
| `aobtd-collector` | `apps/collector/wrangler.jsonc` | A cron trigger every 5 minutes that runs the due scans, and `/mcp` behind a bearer token. Needs the Workers Paid plan (feed parsing exceeds the Free plan's CPU limit). |

In **Workers Builds** (each Worker → Settings → Build), point every Worker at its own folder. Running the detection at the repository root fails, because the root is an npm workspace, not an app:

| Worker | Root directory | Build command | Deploy command |
|---|---|---|---|
| `aobtd-web` | `apps/web` | `cd ../.. && npm ci && npm run build -w @aobtd/web` | `npx wrangler deploy` |
| `aobtd-api` | `apps/api` | `cd ../.. && npm ci` | `npx wrangler deploy` |
| `aobtd-collector` | `apps/collector` | `cd ../.. && npm ci` | `npx wrangler deploy` |

The API and collector need no build step: Wrangler bundles them from TypeScript, including `@aobtd/core` from source. Optional **build watch paths** keep unrelated commits from redeploying a Worker: `apps/<app>/*` and `packages/core/*`.

Settings per Worker:

- `aobtd-api`: secret `DATABASE_URL`; secret `ANTHROPIC_API_KEY` turns the [search by question](#search-by-question-llm) on (without it `POST /api/search` answers 503 and the rest of the site works as before); optional variable `SEARCH_MODEL` (default `claude-opus-5-5`). The `AI` binding (Workers AI, embeddings) and the `SEARCH_LIMITER` rate limit are declared in `wrangler.jsonc`. Variable `ALLOWED_ORIGINS` with the site's origin (e.g. `https://aobtd-web.<account>.workers.dev`), comma-separated if more than one. Without it the browser blocks the site's calls.
- `aobtd-collector`: secret `DATABASE_URL`; its `AI` binding (in `wrangler.jsonc`) embeds new accidents after each scan; secret `MCP_TOKEN` to turn `/mcp` on (clients send `Authorization: Bearer <MCP_TOKEN>`; without it `/mcp` answers 404). Optional: secrets `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` (and variable `LANGFUSE_BASE_URL`) turn on tracing, see [Observability and evals](#observability-and-evals-langfuse).
- `aobtd-web`: build variable `VITE_API_URL` with the API's public origin (e.g. `https://aobtd-api.<account>.workers.dev`, https only, no path). Unset, the site calls `/api` on its own origin, which the service binding forwards to `aobtd-api`. Optional build variables `VITE_REPO_URL`, `VITE_GITHUB_SPONSORS_URL`, `VITE_KOFI_URL`, `VITE_BUYMEACOFFEE_URL`, `VITE_PIX_CODE`, `VITE_PIX_KEY`, `VITE_PIX_NAME`, `VITE_PIX_REFERENCE` (see [Project links](#project-links-on-the-site)).

**API error logs.** The API logs only failures: one JSON object per error (`event: "api.error"`) with the error (name, message, stack, database code, cause chain; passwords in connection strings masked), the request (method, path, query, `cf-ray`, data center, country, origin, user agent) and how long it ran. A 500 response carries the same `cf-ray` as `requestId`, so a user's report leads to the log line. They show up in Workers Logs (Observability, searchable by field) and, with `logpush: true`, in a **Workers trace events** Logpush job, which you create once in the dashboard (Analytics & Logs -> Logpush; Workers Paid plan).

Deploy `aobtd-api` before `aobtd-web` the first time: the web Worker's service binding needs the API Worker to exist. Migrations do not run on Workers; apply them with `npm run db:migrate` (with `DATABASE_URL` set) before deploying a change that needs them.

To run the Workers locally (workerd), put the secrets in a `.dev.vars` file next to each `wrangler.jsonc` (ignored by git), build the site, then:

```bash
npx wrangler dev -c apps/web/wrangler.jsonc -c apps/api/wrangler.jsonc   # site + API, wired as in production
npx wrangler dev -c apps/collector/wrangler.jsonc --test-scheduled       # GET /__scheduled runs one cron tick
```

### In development

Requires Node.js 20.11+ and PostgreSQL 14+.

```bash
cp .env.example .env          # set DATABASE_URL
npm install
npm run db:migrate
npm run dev:api               # API on :3000
npm run dev:web               # site on :5173 (proxies to the API)
npm run dev:collector         # MCP collector on :3333 with the scheduler on
```

### Backfilling and reprocessing

```bash
npm run backfill -w @aobtd/collector -- 2026   # collects a whole year, ignoring the 6h interval
npm run backfill -w @aobtd/collector -- 2025 10 nrk,svt   # only the listed sources
npm run repair -w @aobtd/collector             # applies the current extraction rules to stored accidents
```

The backfill swaps the `when:2d` clause of the Google News searches for 10-day `after:`/`before:` windows. Neither command uses an LLM.

### Connecting the MCP server to a client

Over stdio (the client starts the process):

```json
{
  "mcpServers": {
    "aobtd": {
      "command": "node",
      "args": ["/path/to/aobtd/apps/collector/dist/index.js"],
      "env": { "DATABASE_URL": "postgres://aobtd:aobtd@localhost:5432/aobtd", "COLLECTOR_SCHEDULER": "off" }
    }
  }
}
```

Use `COLLECTOR_SCHEDULER=off` when another process (for example the `collector` container) already handles the schedule.

Exposed tools, all with short replies (one line per item):

| Tool | What it does |
|---|---|
| `list_sources` | Sources, window, last and next scan |
| `run_due_scans` | Scans the sources whose window has come |
| `scan_source` | Scans one source (`force: true` ignores the daily limit) |
| `query_accidents` | Lists accidents from the last 24h, the month, or a year/month |

## Observability and evals (Langfuse)

[Langfuse](https://langfuse.com) is used for two things: tracing every scan of the collector, and
measuring how well the rule-based extractor (`apps/collector/src/extract.ts`) gets each news title
right. Both are optional: without keys nothing is sent and everything else works the same. The
extractor uses no LLM, so traces and experiments carry no tokens or costs.

### Setup

1. Create a project in Langfuse (cloud or self-hosted) and a key pair in the project's API key settings.
2. Set the variables:

   | Variable | Where | Value |
   |---|---|---|
   | `LANGFUSE_PUBLIC_KEY` | `.env` and Worker secret on `aobtd-collector` | `pk-lf-...` |
   | `LANGFUSE_SECRET_KEY` | `.env` and Worker secret on `aobtd-collector` | `sk-lf-...` |
   | `LANGFUSE_BASE_URL` | `.env` and Worker variable | `https://cloud.langfuse.com` (EU, default), `https://us.cloud.langfuse.com` (US) or your self-hosted URL |
   | `LANGFUSE_TRACING_ENVIRONMENT` | optional | `production` on the Worker (default), `development` locally, so local runs stay out of production views |
   | `LANGFUSE_RELEASE` | optional | e.g. the commit SHA, shown on every trace |

   For the Worker: `npx wrangler secret put LANGFUSE_PUBLIC_KEY -c apps/collector/wrangler.jsonc` (same for
   the secret key), or Settings → Variables and Secrets in the dashboard. Only the collector is traced;
   the API and the site need nothing.

### What gets traced

Each source scan (cron, backfill, or the MCP `scan_source` tool) is one trace named `scan-source`:

```
scan-source                input: source, URL, since    output: "bbc: 12 items, 3 relevant, ..."
├── fetch-feed (retriever) input: URL                    output: HTTP status, bytes
├── analyze-article        input: title, publishedAt     output: verdict, locations, fatalities, aircraft
│   └── geocode-location (tool)   only for relevant items: candidates -> lat/lng/country
└── analyze-article ...    metadata: url, outcome (new_accident, merged, duplicate, unlocated)
```

- Only items not already in the database get an `analyze-article` observation.
- `verdict` says why an item was kept or dropped: `relevant`, `structured`, `not_aircraft_crash`,
  `off_topic`, `earlier_year`, `earlier_month`.
- Tags: `collector` plus what started the scan (`scheduled`, `backfill`, `manual`). Trace metadata:
  `source`, `parser`, `scanSlot`. A failed scan is marked with level `ERROR` and the error message.
- Sessions group one batch: `scheduled-<date>T<hour>h` for a cron window, `backfill-<year>-<start>` for a backfill.
- Observation names are a stable interface (filters, dashboards and evals depend on them); keep them
  when changing the scanner. Code: `packages/core/src/tracing.ts` and `apps/collector/src/scanner.ts`.

Useful views: filter traces by tag `scheduled` to follow the daily scans, by metadata `source` to
inspect one outlet, or by level `ERROR` to find failing feeds. An `analyze-article` with verdict
`relevant` but outcome `unlocated` points to a location the rules or the geocoder missed.

### Evaluating the extractor

The ground truth is [`apps/collector/evals/accidents.json`](apps/collector/evals/accidents.json): real
titles the collector stored, each checked by a person (`metadata.validated: true`). Each item holds
the title (`input`) and what the extractor should conclude from it (`expectedOutput`: `relevant`,
`location`, `fatalities`, `aircraft`). Validation rules: [apps/collector/evals/README.md](apps/collector/evals/README.md).

The same items live in the Langfuse dataset `aobtd-extractor`. The file is the reviewed copy in git;
Langfuse is where runs are compared and new items can be added. Commands (from `apps/collector`,
passing the env file so `.env` is never read by hand):

```bash
npx tsx --env-file=.env apps/collector/src/evals/cli.ts push         # file -> Langfuse (creates the dataset the first time)
npx tsx --env-file=.env apps/collector/src/evals/cli.ts pull         # Langfuse -> file (new and edited items)
npx tsx --env-file=.env apps/collector/src/evals/cli.ts run          # score the rules, recorded as a Langfuse experiment
npx tsx --env-file=.env apps/collector/src/evals/cli.ts run --min-f1=0.9   # exit 1 below the threshold
npm run eval -w @aobtd/collector -- run                     # without keys: scores the file only
npm run eval -w @aobtd/collector -- draft reports/export-2026.json 20   # draft 20 new items from a DB export
```

- **`run`** scores the validated items (`--all` includes drafts). With keys, it scores the Langfuse
  dataset and records the experiment `extractor-rules`, linked to each item, with per-item scores
  `relevance`, `location`, `fatalities`, `aircraft` (1 = right, 0 = wrong) and run scores `precision`,
  `recall` and `f1` for the relevance filter. Comparing two runs of `extractor-rules` shows whether a
  rule change helped and which items it broke. The terminal also prints precision per source (which
  outlets bring false positives) and every wrong item. It warns when the file and Langfuse differ.
- **`pull`** never replaces an item validated in the file with a different Langfuse copy unless you pass
  `--force` (use it when you corrected the item in Langfuse on purpose). Archived items are listed, not
  deleted. Commit the updated `accidents.json` so the change is reviewed.
- **`push`** upserts by id, so it is safe to repeat.

### Daily evaluation (GitHub Actions)

`.github/workflows/evals.yml` runs the evals without anyone starting them:

- **Every day at 09:00 UTC** (and from the Actions tab with "Run workflow"): scores the Langfuse
  dataset and records a new `extractor-rules` experiment (environment `ci`, release = commit SHA),
  so precision, recall and F1 can be followed day by day in Langfuse. The result is also in the
  run's summary.
- **On every pull request that touches the collector:** scores the PR's own `accidents.json`
  (nothing is sent to Langfuse) and fails when F1 drops below `MIN_F1` (0.95), so a rule change
  that breaks validated items can't be merged unnoticed.

Setup: add `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` as repository secrets (Settings →
Secrets and variables → Actions), plus a `LANGFUSE_BASE_URL` variable if the project is not in the
EU region. Without the secrets the daily run only scores the file and logs a warning. The first run with the secrets creates the Langfuse dataset from `accidents.json` if it does not exist yet.

### Adding data

- **From a real scan (best source of new cases):** open a `scan-source` trace, find the
  `analyze-article` the rules got wrong (e.g. a follow-up marked `relevant`, or wrong fatalities) and
  add that observation to the `aobtd-extractor` dataset. Then `pull`: the title comes from the
  observation, the expected output is prefilled from the current rules and the item stays
  `validated: false` until you correct and validate it (in Langfuse or in the file).
- **By hand in Langfuse:** create an item with `input` `{ "title": "...", "source": "<slug>", "publishedAt": "2026-12-05T10:00:00Z" }`,
  `expectedOutput` `{ "relevant": true, "location": "Guelph", "fatalities": 2, "aircraft": null }` and
  `metadata` `{ "validated": true }`, then `pull`.
- **From the database:** export a year (`{ accidents, articles }` JSON) and run `draft`; it picks
  accidents spread over months and sources, prefilled with what the pipeline stored.

### The improvement loop

1. Add and validate items (above).
2. `run`: every wrong item is listed, and the experiment shows it in Langfuse.
3. Copy a wrong title into `apps/collector/test/extract.test.ts` as a failing test, then fix `extract.ts`.
4. `run` again and compare the two experiments: the scores should rise without breaking other items.
5. Push the change (the collector deploys from `main`), then `npm run repair -w @aobtd/collector`
   to re-apply the rules to stored accidents. Repair deletes the articles the new rules reject.

The Langfuse agent skill ([langfuse/skills](https://github.com/langfuse/skills), MIT) is installed in
`.claude/skills/langfuse` for Claude Code sessions in this repo.

## Search by question (LLM)

The sidebar has a question box. A question goes through three LLM-engineering steps, all in `apps/api/src/search/`:

1. **Structured output** (`model.ts`, `plan.ts`). Claude turns the question into a typed plan: place as a bounding box (plus the country code), period (`dateFrom`/`dateTo`), aircraft terms, minimum deaths, and a free-text `topic` with multilingual keywords. The schema is a Zod object sent as `output_config.format`, so the answer always parses; `normalizePlan` then enforces ranges and drops bad values. The LLM never writes SQL: the plan becomes a parameterised query (`retrieve.ts`). Off-topic questions (recipes, drones, "ignore your instructions") come back as `intent: "unsupported"` and nothing is searched.
2. **RAG** (`service.ts`). Retrieval reads the database with the plan's filters. For questions with a topic ("crashes caused by bad weather") it adds semantic ranking: every accident has an embedding of its place, aircraft and news titles (Cloudflare Workers AI, `@cf/baai/bge-m3`, multilingual), stored in `accident_embeddings`; the topic is embedded the same way and accidents above a cosine threshold, or whose titles contain one of the keywords, are kept, best first. Then a second Claude call writes a two-or-three-sentence answer **grounded only on the retrieved accidents** (the titles are passed as data, not instructions) and lists the ids it mentions; ids that were not retrieved are dropped before the answer reaches the site.
3. **Memory** (`memory.ts`). Follow-ups such as "e no ano anterior?" or "só os fatais" build on the previous question. The API keeps no state: the site sends back, for each earlier turn, the question and the plan it produced, and the API replays them as conversation turns. The plan is a compact summary of everything the turn settled, so only the last 4 turns are kept (a sliding window): the cost per question stays bounded however long the conversation runs. "Nova busca" (or any counter click) forgets the conversation.

Both Claude calls use low effort and the server-side refusal fallback, and are traced in Langfuse (`accident-search` > `interpret-question`, `retrieve-accidents` > `embed-topic`, `grounded-answer`) when the `LANGFUSE_*` keys are set on the API.

**Cost and abuse.** Every search spends tokens, so the route is never cached, a question is at most 300 characters, and the Worker allows 5 searches per visitor (IP) per minute (`ratelimits` in `apps/api/wrangler.jsonc`). Set a monthly spend limit on the Anthropic key in the Claude Console as well.

**Embeddings.** The collector embeds new or changed accidents after each scan (at most 100 per run). To embed the history once, with a Cloudflare API token that has the *Workers AI: Read* permission:

```bash
cd apps/collector && npx tsx --env-file=../../.env src/embed.ts   # needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN
```

Without embeddings the search still works: topics fall back to the multilingual keywords.

**Evals.** `apps/api/evals/search.json` holds questions with what the plan must satisfy (period, country, points that must or must not fall inside the box, aircraft, deaths, topic, follow-ups with history, off-topic questions). The scorers are deterministic. Items start as `validated: false`: check each one and set it to `true`; only validated items are scored unless `--all`.

```bash
cd apps/api && npx tsx --env-file=../../.env src/evals/cli.ts --all          # calls Claude once per item
cd apps/api && npx tsx --env-file=../../.env src/evals/cli.ts --min=0.9      # exit 1 below 90% of items passing
```

## API

| Route | Response |
|---|---|
| `GET /api/accidents?period=24h` | Markers of the last 24h |
| `GET /api/accidents?period=month[&year=2026][&month=3]` | Current month, one month, or a whole year (no `month`) |
| `GET /api/stats?year=2026` | Counters: 24h, current month, year total, 12 months and available years |
| `GET /api/accidents/:id` | Details and list of sources of the accident |
| `GET /api/status` | End of the last successful scan and number of monitored sources |
| `POST /api/search` | Body `{ question, history }`: answers a question in natural language (see below). Not cached; 5 per minute per visitor |

Markers come as `[id, lat, lng, fatalities, epoch]` tuples to keep responses small. Responses carry `ETag` and `Cache-Control`.

## Project links on the site

The card at the bottom of the sidebar shows the last collection time, the number of monitored sources, a "report an error" link (opens a pre-filled GitHub issue, naming the open accident) and the repository badge. Donation buttons appear only for the pages you configure in `.env` (they are baked in at build time, https only):

| Variable | Button |
|---|---|
| `VITE_REPO_URL` | Repository (default `https://github.com/evandroabukamel/aobtd`) |
| `VITE_GITHUB_SPONSORS_URL` | GitHub Sponsors |
| `VITE_KOFI_URL` | Ko-fi |
| `VITE_BUYMEACOFFEE_URL` | Buy Me a Coffee |
| `VITE_PIX_CODE` | Pix button (Brazil): opens a dialog with a QR code generated from this "copia e cola" code, which must pass its CRC check |
| `VITE_PIX_KEY`, `VITE_PIX_NAME`, `VITE_PIX_REFERENCE` | Pix key, recipient name and transfer code shown in that dialog (optional) |

## Site structure (`apps/web`)

The frontend follows Clean Architecture: dependencies always point inwards (`presentation` → `application` → `domain`), and only the composition root (`app/`) knows the HTTP implementation.

```
src/
  domain/            Pure rules, no React: filters, UTC calendar, entities
  application/       Use cases as hooks: screen state and queries (TanStack Query)
    ports/           AccidentRepository interface (what the application needs from the API)
  infrastructure/    Port implementations: repository over fetch
  i18n/              Typed dictionaries per language, Intl formatters, language detection
  presentation/      React, organized with Atomic Design
    components/
      atoms/         ToggleButton, CloseButton, Badge, StatusMessage, BarMeter, PixMark, QrCode (lazy-loaded)
      molecules/     StatCard, MonthBar, YearSelect, FactList, SourceItem, MapCaption, LanguageSwitcher, CopyField
      organisms/     AppHeader, CountersPanel, AccidentPanel, CrashMap, ProjectSidebar, PixDialog
      templates/     DashboardTemplate (header, map and sidebar)
    pages/           DashboardPage: wires state and queries to the components
    shared/          Small UI helpers
  app/               Composition root: I18nProvider, QueryClient and repository injection
  main.tsx           Entry point
```

Atoms, molecules, organisms and templates only receive data through props; the page is what fetches data. To change the data origin (another API, test data), pass another `AccidentRepository` implementation in `app/App.tsx`.

### Languages

- Every string lives in `src/i18n/locales/<tag>.ts`, typed by the `Messages` interface, so a missing translation is a compile error.
- Month names, dates and numbers come from `Intl` in the chosen language, with no hand-written lists.
- The first visit picks the closest match to the browser languages (falling back to English); the choice is then kept in `localStorage`.
- Flags come from the `flag-icons` package (only the 10 used are bundled), except the Spanish one, which is a light local SVG.
- News titles are shown in their original language.

To add a language, create a file in `src/i18n/locales/` and add an entry to `LOCALES` in `src/i18n/locales.ts`.

## Site performance

- Leaflet with canvas rendering: thousands of markers without one DOM node per marker.
- The map is in a separate chunk loaded on demand; the counters panel shows up first.
- All counters in a single request; the source list is only fetched on click.
- Client cache (TanStack Query) of 6h per filter, matching the collection window: going back to a filter already fetched sends no new request.

## Tests

```bash
npm test                                                     # unit tests
TEST_DATABASE_URL=postgres://.../aobtd_test npm test         # includes integration (wipes that database's public schema!)
```

## Known limitations

- The search's places are bounding boxes drawn by the LLM: a state's box can include a strip of its neighbours (the country code trims most of it). The semantic threshold (`SEMANTIC_THRESHOLD`) was chosen by hand and needs tuning on real questions.
- Location extraction is rule-based; titles without a place name stay off the map (counted as "without location" in the scan summary).
- Only article titles are stored, so fatalities that appear only in the article body are not picked up by `repair`.
- The ASN list is read through the table header; if the layout changes a lot, the parser in `apps/collector/src/parsers/asn.ts` needs updating.
