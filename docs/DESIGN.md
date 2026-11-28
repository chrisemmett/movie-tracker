# STACKS — Low-Level Design

This is a retroactive low-level design (LLD) for the STACKS movie-tracker
application. It exists so future contributors — humans and LLMs — can navigate
the codebase quickly without re-deriving how the pieces fit together.

> **Keep this design current.** Any change that adds, removes, or alters a
> route, table column, module responsibility, data shape, environment
> variable, build/deploy step, or external dependency MUST be reflected here
> in the same change. Treat the design as part of the code: a PR that
> modifies behaviour without updating this document is incomplete.

---

## 1. Purpose & scope

STACKS is a single-user, self-hosted web app for cataloguing a personal
Blu-ray / 4K UHD / Apple TV media collection (physical discs and digital
purchases alike). It runs on a NAS via Docker
Compose, persists to MySQL, stores cover art on a Docker volume, and enriches
each entry from the TMDB (The Movie Database) API. There is no authentication — it assumes a
trusted LAN.

Non-goals: multi-tenant accounts, social features, mobile-native clients,
real-time sync. The architecture is deliberately small and boring.

---

## 2. High-level architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                      Browser (vanilla JS SPA)                        │
│   public/index.html  +  public/app.js  +  public/styles.css          │
└──────────────────────────────────────────────────────────────────────┘
                              │  fetch() JSON / multipart
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│                      Node.js / Express server                        │
│   src/server.js  →  src/routes/discs.js  →  src/db.js / tmdb.js      │
└─────────────────────┬───────────────────────────────┬────────────────┘
                      │                               │
                      ▼                               ▼
            ┌──────────────────┐            ┌──────────────────┐
            │   MySQL 8        │            │  TMDB API        │
            │   `movies` table │            │  (server-side)   │
            └──────────────────┘            └──────────────────┘

            ┌──────────────────┐
            │  Upload volume   │ ← Multer-written cover art &
            │  /data/uploads   │   downloaded TMDB posters
            └──────────────────┘
```

Both services (`app`, `db`) and both named volumes (`db_data`,
`uploads_data`) live in `docker-compose.yml`.

---

## 3. Repository layout

```
movie-tracker/
├── src/                      Backend (Node 18+, CommonJS, Express)
│   ├── server.js             App bootstrap, middleware, SPA fallback
│   ├── db.js                 MySQL pool + idempotent schema/migrations
│   ├── tmdb.js               TMDB API client (search, detail, IMDb-id find)
│   ├── rescore.js            Give titles a TMDB score (shared by route + script)
│   ├── upload.js             Multer config + image download/cleanup
│   └── routes/
│       └── discs.js          All REST routes (/api/discs/*, /api/tmdb/*)
├── public/                   Frontend (no build step)
│   ├── index.html            Single HTML shell, mounts <div id="app">
│   ├── app.js                Vanilla-JS SPA (~750 lines, IIFE)
│   └── styles.css            Monolithic dark theme stylesheet
├── scripts/
│   ├── backup.sh             mysqldump + tar of uploads → backups/<ts>/
│   ├── restore.sh            Restore a backup snapshot
│   └── backfill-tmdb.js      Rescore titles missing a TMDB score (CLI)
├── docs/
│   └── DESIGN.md             ← this document
├── Dockerfile                Node 20-alpine, omit=dev
├── docker-compose.yml        app + db, named volumes
├── .env.example              Required configuration template
└── package.json              start / dev scripts; no devDependencies
```

There is no transpiler, bundler, test runner, linter, or formatter
configured. Backend is CommonJS; frontend is a hand-written IIFE.

---

## 4. Backend modules

### 4.1 `src/server.js` — entry point

- Loads `.env` via `dotenv`.
- Mounts `express.json()` and serves `public/` and `UPLOAD_DIR` as static.
- Mounts the disc router under `/api`.
- SPA fallback: any non-`/api/*` GET serves `public/index.html`; unknown
  `/api/*` paths return JSON `404`.
- Global error handler turns thrown errors into `{ error }` JSON, honouring
  `err.status` if set.
- `initDb()` is called before `app.listen(PORT)`; the server only binds once
  the database is reachable.

### 4.2 `src/db.js` — persistence layer

- Lazy `getPool()` returns a singleton `mysql2/promise` pool (max 10
  connections).
- `initDb()` retries the connection (10 × 3s backoff) until MySQL is ready,
  then runs:
  1. `CREATE TABLE IF NOT EXISTS movies (...)` — base schema.
  2. A list of idempotent `ALTER TABLE ... ADD COLUMN` calls
     (`ADDED_COLUMNS`) so new columns roll out without manual migrations.
  3. Index creation (`title`, `format`, and the composite `created_at, id`).
  4. `ensureIndexes()` — the same idempotent pattern as `ensureColumns()` but
     for indexes (`ADDED_INDEXES`). MySQL lacks a portable `CREATE INDEX IF NOT
     EXISTS`, so it probes `information_schema.statistics` before adding each
     one. This is how existing installs pick up `idx_created` without a manual
     migration.
- **No ORM, no external migration tool.** When you add a column, add it to
  `ADDED_COLUMNS` so existing deployments pick it up on next boot. Document
  the column in §5 below. New indexes go in `ADDED_INDEXES` the same way.
- `ensureColumns()` also normalizes leftover `''` / `'N/A'` in the legacy
  `imdb_rating` column to `NULL`. The OMDB-era boot passes that promoted IMDb
  scores from `omdb_raw` / the `ratings` array into `imdb_rating` were removed:
  Recalculate stats now deletes those scores (§4.3a), and re-promoting them on
  every boot would undo it.

### 4.3 `src/tmdb.js` — TMDB client

- **Auth**: one env var, `TMDB_API_KEY`, holding either a v3 API key (sent as
  the `api_key` query param) or a v4 API Read Access Token (detected by its
  `eyJ` JWT prefix and sent as `Authorization: Bearer`). It lives only on the
  server; the browser always goes through the proxy routes. A missing key
  surfaces as `503`, a rejected one (`401` from TMDB) as `502`.
- **Title keys**: TMDB movie and TV ids are separate namespaces, so a title is
  identified by `"<kind>/<id>"` (`movie/603`, `tv/1399`). This is the
  `tmdb_id` column, the `tmdbID` field on the wire, and the key search results
  and the multi-add batch use. The client's `series` search type maps to
  TMDB's `tv`.
- `search(query, { type, year, page })` → `{ results, total }`. Hits
  `/search/movie` (year → `year`) or `/search/tv` (year →
  `first_air_date_year`), `include_adult=false`. TMDB returns 20 per page;
  when `total` exceeds `results.length` the caller is looking at the top 20.
  Each result is `{ tmdbID, title, year, type, poster }` (poster at `w185`).
- `detail(tmdbID)` → one request with `append_to_response` (`credits`,
  `release_dates` / `content_ratings`, `external_ids`), normalised to our
  columns: `director` = crew with job `Director` (TV: `created_by`), `writer`
  = Writing-department crew (≤6), `actors`/`cast` = top 4 billed, `runtime` =
  `"<n> min"` (TV: first `episode_run_time`), `studio` = first production
  company (TV: first network), `rated` = US certification (movies prefer the
  theatrical release type 3), `poster_url` at `w500`, `imdb_id` from the
  payload or `external_ids`. `tmdb_rating` is `vote_average` to one decimal
  (`null` when `vote_count` is 0) and `ratings` is
  `[{ source: 'TMDB', value: '8.2/10' }]`. The raw payload comes back as
  `tmdb_raw` for archival.
- `findByImdb(imdbID)` → `"<kind>/<id>"` or `null` via `/find/{id}?external_source=imdb_id`.
  Backs the rescore of OMDB-era titles (they have an `imdb_id` but no `tmdb_id`).
- TMDB has no "too many results" refusal (unlike OMDB), so there is no
  special error code; broad searches just return their top 20.
- TMDB's terms require attribution; the README carries the standard notice.

### 4.3a `src/rescore.js` — bring titles onto the TMDB scale

`summarize(pool)` counts `{ total, missing, fixable }` (missing = no
`tmdb_rating`; fixable = missing and has a `tmdb_id` or `imdb_id`).
`rescoreFromTmdb(pool, { limit, delayMs, onRow })` walks the fixable rows,
resolves each to TMDB (stored `tmdb_id`, else `findByImdb(imdb_id)`), and
writes `tmdb_id`, `tmdb_rating`, `tmdb_raw`, fills a blank `imdb_id`, and
replaces any TMDB entry in `ratings`. A matched title with no TMDB votes just gets its
`tmdb_id` stored so the next run skips the `/find`. Rate-limited by
`BACKFILL_DELAY_MS` (default 150 ms). Returns `{ fixed, stillEmpty, failed,
remaining }`.

`stripLegacyScores(pool)` removes OMDB-era scores from **every** row: keeps
only TMDB entries in `ratings` (dropping IMDb, Rotten Tomatoes and
Metacritic), and sets `imdb_rating` and `omdb_raw` (the archived OMDB payload,
which also carries those scores) to `NULL`. `imdb_id` is kept because it's an
identifier used to match titles on TMDB. Idempotent; returns the number of
rows it changed. This is a one-way change:
take a backup (§7.3) first if you might want the old scores back.

Both are used by the maintenance route (§4.5) and `scripts/backfill-tmdb.js`
(§7.3), rescore first, then strip.

### 4.4 `src/upload.js` — image handling

- Multer disk storage. Filenames are `<timestamp>-<random>.<ext>`.
- MIME whitelist: `image/jpeg`, `image/png`, `image/webp`, `image/gif`.
- Hard size limit: 10 MB.
- `downloadImage(url)` fetches an external poster (e.g. from TMDB), validates
  the MIME, and writes a local copy so cover art keeps working even if TMDB
  is unreachable later. Best-effort: failures are swallowed.
- `removeImage(filename)` is fire-and-forget cleanup used on delete / replace.

### 4.5 `src/routes/discs.js` — HTTP API

| Method | Path                          | Purpose                                          |
| ------ | ----------------------------- | ------------------------------------------------ |
| GET    | `/api/discs`                  | list all discs, newest first (lightweight projection — see `LIST_COLUMNS`) |
| GET    | `/api/discs/:id`              | one disc                                         |
| POST   | `/api/discs`                  | create; multipart, optional `image` field        |
| PUT    | `/api/discs/:id`              | update; multipart, optional `image` field        |
| PATCH  | `/api/discs/:id/ripped`       | toggle `ripped` boolean                          |
| DELETE | `/api/discs/:id`              | delete the row and its uploaded image            |
| GET    | `/api/tmdb/search?q=&type=&y=` | proxied TMDB search (`type` ∈ `movie`, `series`; optional 4-digit `y` year); returns `{ results, totalResults }` |
| GET    | `/api/tmdb/detail/:kind/:id`  | proxied TMDB detail (`kind` ∈ `movie`, `tv`)      |
| POST   | `/api/maintenance/recalculate-stats` | in-app counterpart to `scripts/backfill-tmdb.js`. Runs two passes: (1) **rescore** — `rescoreFromTmdb()` (§4.3a) for every title missing a TMDB score; (2) **strip** — `stripLegacyScores()` removes IMDb, Rotten Tomatoes and Metacritic scores (and `omdb_raw`) from every row. Returns `{ total, missing, fixable, fixed, stillEmpty, failed, cleared }`. Surfaced by the Settings modal's "Recalculate stats" button. |

The list route ships the **entire collection** on every page load, so it
projects an explicit column list (`LIST_COLUMNS`) instead of `SELECT *`. The
projection is exactly the set of columns `toDisc()` reads; it deliberately
omits `tmdb_raw` / `omdb_raw` (full archived API responses, kilobytes per row,
never sent to the client) and other detail-only columns (`writer`, `released`, `language`,
`country`, `updated_at`). At ~2000 rows this trims megabytes off
the DB→Node transfer. **If you teach `toDisc()` to read a new column, add it to
`LIST_COLUMNS` too**, or the list will silently return it as `undefined` while
the single-disc route (which still uses `SELECT *`) works fine.

Internal helpers in this module:

- `toDisc(row)` — maps a DB row to the client-facing JSON shape (see §5.2),
  including format-array parsing and poster URL resolution
  (`/uploads/<file>` if `image_file` present, else `poster_url`).
- `bodyToColumns(req.body)` — turns a multipart form body into a column-map
  for INSERT / UPDATE.
- `parseFormats(raw)` — normalises the `formats` array (dedup, whitelist
  against known formats, alphabetical sort so tags display uniformly,
  fallback to `bluray`).
- Catalog code minting: on insert, if no `code` is provided, generate one
  from the primary format (`BD`, `UHD`, `ATV`) plus a zero-padded sequence
  (`BD 044`, `UHD 012`). Codes are preserved on update.
- `findByTitleAndYear(title, year, excludeId)` — case-insensitive, trimmed
  lookup of an existing row whose title AND year both match. A blank year
  matches another blank year but not a populated one, so two releases of
  the same title in different years (e.g. an original and a remake) can
  coexist. POST and PUT call this before writing and reject duplicates
  with HTTP `409` and `{ error, code: 'DUPLICATE_TITLE', duplicateId,
  duplicateTitle }`; PUT passes the current row's id so editing a disc
  without changing its title or year is not treated as a duplicate. The
  client uses `duplicateId` to link from the warning straight to the
  existing disc.

Errors thrown from handlers receive HTTP status from `err.status`; the global
handler in `server.js` JSON-encodes them.

---

## 5. Data model

### 5.1 `movies` table (MySQL)

The whole app is one table. Each row is one physical disc.

| Column        | Type                | Notes                                                  |
| ------------- | ------------------- | ------------------------------------------------------ |
| `id`          | INT AUTO_INCREMENT  | primary key                                            |
| `code`        | VARCHAR(32)         | e.g. `BD 044`; auto-minted if not supplied              |
| `title`       | VARCHAR(255) NOT NULL | display title                                        |
| `sort_title`  | VARCHAR(255)        | optional custom sort key                                |
| `year`        | VARCHAR(16)         | release year (string; legacy of OMDB's `"2008–2013"`)   |
| `format`      | VARCHAR(32) NOT NULL | primary format; default `bluray`                      |
| `formats`     | JSON                | array of formats for multi-edition ownership            |
| `studio`      | VARCHAR(255)        | production studio                                       |
| `distributor` | VARCHAR(255)        | disc label                                              |
| `ripped`      | TINYINT(1) NOT NULL | "Ripped to Plex" flag; default 0                       |
| `image_file`  | VARCHAR(255)        | uploaded cover filename on the volume                  |
| `poster_url`  | TEXT                | TMDB poster URL fallback (OMDB-era rows: OMDB's)        |
| `tmdb_id`     | VARCHAR(32)         | TMDB key, `movie/<id>` or `tv/<id>` (§4.3)              |
| `imdb_id`     | VARCHAR(20)         | IMDb id (from TMDB `external_ids`, or OMDB for old rows) |
| `director`    | VARCHAR(255)        |                                                         |
| `actors`      | TEXT                | cast string (top 4 billed)                              |
| `plot`        | TEXT                |                                                         |
| `genre`       | VARCHAR(255)        | comma-separated                                         |
| `runtime`     | VARCHAR(32)         | e.g. "120 min"                                          |
| `rated`       | VARCHAR(32)         | US certification (MPAA / TV parental guideline)         |
| `language`    | VARCHAR(255)        |                                                         |
| `country`     | VARCHAR(255)        |                                                         |
| `imdb_rating` | VARCHAR(16)         | legacy IMDb score from OMDB-era rows; not written for new titles, cleared by Recalculate stats |
| `tmdb_rating` | VARCHAR(16)         | TMDB user score, e.g. "8.2"; the score the stats use    |
| `ratings`     | JSON                | array of `{ source, value }` — `TMDB` only; OMDB-era rows may also hold IMDb / Rotten Tomatoes / Metacritic until Recalculate stats removes them |
| `tmdb_raw`    | JSON                | archived raw TMDB response                              |
| `omdb_raw`    | JSON                | archived raw OMDB response (OMDB-era rows; not written; cleared by Recalculate stats) |
| `created_at`  | TIMESTAMP           | defaults to now                                         |
| `updated_at`  | TIMESTAMP           | auto-updates                                            |

Indexes: `title`, `format`, and `idx_created (created_at, id)` — the last backs
the list route's `ORDER BY created_at DESC, id DESC`.

**When adding a column:** add the `ALTER TABLE` to `ADDED_COLUMNS` in
`src/db.js`, surface it through `toDisc()` and `bodyToColumns()` in
`src/routes/discs.js`, and document it in the table above.

### 5.2 Client-side disc shape

`toDisc()` returns this JSON to the browser:

```js
{
  id, code, addedAt,        // numeric id, catalog code, ms epoch
  title, sortTitle, year,
  format, formats,          // string + array
  studio, distributor,
  ripped,                   // boolean
  poster, hasUpload,        // URL string + boolean (true if user-uploaded)
  director, cast, plot,
  genre, runtime, rated,
  ratings,                  // array of { source, value }
  imdbRating,               // legacy IMDb score string, e.g. "8.2"
  imdbID,
  tmdbRating,               // TMDB user score string, e.g. "8.2"
  tmdbID                    // "movie/603" | "tv/1399"
}
```

Fields are renamed (`actors` → `cast`, `imdb_id` → `imdbID`, `tmdb_id` →
`tmdbID`, `created_at` →
`addedAt`) — keep `toDisc()` as the single source of truth for the wire shape.

---

## 6. Frontend (public/)

### 6.1 Shell

`index.html` is intentionally minimal: it links Google Fonts (Barlow
Condensed, Barlow, Space Mono) and `styles.css`, exposes a single
`<div id="app">`, and loads `app.js`.

### 6.2 `app.js` — vanilla SPA

The whole frontend is one IIFE with no framework. Key pieces:

- **State tree** (single object): `discs`, `view` (`wall` | `shelf` |
  `stats`), `query`, `fmt` (format filter), `plex` (Plex-status filter:
  `all` | `plex` | `not-plex`), `sort`, `detailId`, `addOpen`, `editId`,
  plus form/search sub-states.
- **Rendering**: pure functions per region — `renderHeader()`,
  `renderToolbar()`, `renderContent()`, `renderModals()` — that build HTML
  strings and assign them via `innerHTML`. Re-renders happen by calling
  these after each state mutation; the whole region is replaced (no diff).
  Because `renderModals()` rebuilds the overlay/dialog nodes on every
  interaction, their `fadeIn`/`fadeUp` entrance animations would replay and
  flash on each click; `renderModals()` tracks which modals were already
  mounted and adds a `.no-anim` class so a modal only animates on the render
  that first opens it. It also toggles a `modal-open` class on `<body>`
  (`body.modal-open { overflow: hidden }`) so the title list behind the
  overlay can't scroll while a modal is open.
- **Event handling**: delegated through `[data-action]` attributes on a
  single root listener. New actions are added by adding `data-action="…"` to
  the markup and a case in the dispatcher.
- **API layer**: `api(path, opts)` wraps `fetch` with JSON parsing and
  throws on `!response.ok`.
- **Add flow**: a modal with three steps — TMDB search (with movie/series
  toggle and an optional year field beside the query), then either a single
  details form pre-filled from the chosen result, or the **multi-add** step
  (see below). Posters are sent as URLs; the backend downloads + stores them.
  The search request passes `y=<year>` only when the field holds a 4-digit
  value. TMDB returns the top 20 results per page and the server also returns
  `totalResults`; when that exceeds the number shown, a `.results-note` line
  above the list ("Showing the top N of M matches — add a year to narrow it
  down") nudges the user to use the year field. The search box doubles as a
  TMDB-ID lookup (`parseTmdbRef()`): a themoviedb.org link
  (`…/movie/603-the-matrix`, `…/tv/1399-…`) or a `movie/603` / `tv/1399` key
  skips the title search and goes straight to the detail proxy
  (`lookupByTmdb()` → `applyDetailToForm()` → details step). A bare number is
  ambiguous (it may be a TMDB ID or a title like "1917"), so it runs the title
  search **and** a detail lookup of that ID for the selected type (`movie` or
  `tv`) in parallel; an ID hit is listed first, de-duplicated against the title
  results. When a title search returns no matches, an `.id-hint` block renders
  below "No matches found." pointing the user at that TMDB-ID escape hatch. Result rows and the detail fetch are keyed
  by `tmdbID`; `tmdbDetailUrl()` splits `movie/603` into the
  `/api/tmdb/detail/:kind/:id` path. The search inputs are `#tmdbSearch` /
  `#tmdbYear`. Search state lives in `searchQuery`,
  `searchYear`, `searchType`, `results`, and `totalResults`, all
  reset on open and on a movie/series toggle. The single details form
  pre-fills its format picks from the last-saved selection
  (`rememberedFormats()`; see Session settings).
- **Multi-add (batch) flow**: each search-result row pairs the pick button
  (`.result-btn`, → single details step as before) with a trailing `+`
  (`.result-add`, `data-action="toggle-result"`) that toggles the title into a
  batch held in `state.selected` (a map keyed by `tmdbID`, surviving re-searches
  so a batch can span queries). While the batch is non-empty the footer's
  "Skip — enter details manually" link (`skipRowHTML()`) becomes an "Add all
  (N)" link (`data-action="add-all"`) that advances to `state.step === 'multi'`
  (`multiStepHTML()`). That step lists the batch (each row removable via the
  same `toggle-result`) and offers one shared format picker + Plex-status pill
  (`state.multiForm = { formats, ripped }`, pre-filled from `rememberedFormats()`,
  edited via `multi-format` / `multi-ripped`). Saving (`saveMulti()`,
  `data-action="save-multi"`) walks the batch sequentially: each title is
  enriched from its TMDB detail (best-effort, falls back to the search row),
  built into a multipart body by `buildDiscFormData()`, and POSTed; `409`
  duplicates and other failures are tallied (not aborted) and reported in a
  closing summary. `state.multiSaving` / `state.multiDone` drive the progress
  label. Removing the last batch item from the multi step falls back to search.
- **Edit flow**: loads the disc, populates the same form, sends a PUT with
  multipart body (image optional).
- **Detail modal**: read-only metadata, ripped toggle, edit & inline-confirm
  delete. The `.ratings-row` always leads with the TMDB score, built from the
  dedicated `tmdbRating` field (`"8.2/10"` over `TMDB`) so it shows even when
  the `ratings` array predates it. TMDB is the only source shown: leftover
  IMDb / Rotten Tomatoes / Metacritic entries in the array are ignored. For Apple TV-only titles (`!isRippable(d)`) the ripped toggle is
  replaced with a non-interactive `.rip-blocked` notice ("Can't be ripped to
  Plex — Apple TV is digital-only.") in the Apple TV violet accent, since
  digital-only titles can't be ripped. The dialog is a fixed size (`.dialog` has a set `height`, not a
  `max-height`) so it doesn't grow with the synopsis; the plot (`.plot`) lives
  in a fixed-height box that scrolls internally when the text overflows. The
  poster fills the fixed-width cover column with `object-fit: contain` (an
  override of the grid's `.card-img` `cover`) so the whole poster is visible
  rather than having its sides cropped; the cover shares the modal's
  `#15151b` background so leftover space blends into the body rather than
  letterboxing to black. The cover is a **flex box**
  (`display: flex; align-items/justify-content: center; padding: 24px 28px`)
  and the poster flows **statically** (`position: static; width/height: 100%`,
  overriding the grid's absolutely-positioned, `width/height: 100%` `.card-img`)
  so it sizes against the padded content box and gets even padding on all
  sides. An earlier `left`/`right` inset approach never rendered because an
  absolutely-positioned replaced `<img>` with `width/height: 100%` is
  over-constrained, so the insets were silently dropped. On
  mobile the layout flips: the dialog is a fixed-height box with
  `overflow: hidden`, the poster (`.detail-cover`) is pulled out of the flow
  and pinned behind the content as a 5%-opacity backdrop
  (`position: absolute; inset: 0` on the cover, and the image is restored to
  `position: absolute; inset: 0` with `object-fit: cover` — undoing the
  desktop `static` override — so it
  fills the full backdrop), and `.detail-body` fills the modal as the
  single scroll region. The synopsis loses its internal scroll box (`.plot`
  height is unset) so it flows inline — eliminating the nested
  poster/synopsis/body scroll points in favour of one.
- **Large-catalog performance**: the app loads the whole collection into
  memory and renders client-side, which is designed to stay smooth into the
  low thousands of titles. Three things make that hold: (1) the search box is
  **debounced** — `onInput()` updates `state.query` immediately but defers the
  expensive `renderContent()` rebuild by 120 ms, so typing doesn't rebuild the
  wall on every keystroke (the search input lives in the toolbar, which
  `renderContent()` never touches, so it keeps focus across renders); (2) card
  posters are lazy (`loading="lazy" decoding="async"`, see `posterOrHouse()`)
  so a wall of ~2000 cards doesn't fetch/decode every image up front; (3) the
  off-screen skipping in CSS (`content-visibility`, see §6.3) means only
  on-screen cards/spines cost layout and paint. The backend half of this is the
  `LIST_COLUMNS` projection (see §4.5).
- **Filter / sort**: `filteredSorted()` runs client-side; an O(n log n) pass
  that stays cheap into the low thousands of titles. Sort options (`SORT_OPTIONS`, the single source of
  truth for the toolbar `<select>` and for validating persisted values):
  `added` (recently added, default order), `title` (**default** — "Title
  A–Z", alphabetises on the real title via `realTitle()`, which strips a
  leading article ("The ", "A ", "An ") and ignores any custom sort
  title), `title-custom` ("Title A–Z (Custom)", alphabetises on
  `sortableTitle()`, which honours a disc's custom sort title), and `year`
  (newest first). The alphabetical sorts use `localeCompare` with
  `{ numeric: true }` so embedded numbers compare numerically — "21 Jump
  Street" sorts before "2001: A Space Odyssey" rather than after.
  `sortKeyTitle()` returns the title the active sort groups by (custom title
  for `title-custom`, real title otherwise) and backs both the wall's A–Z
  letter buckets and its jump index.
- **Session settings**: `state.settings` holds per-browser user preferences,
  persisted to `localStorage` under the `stacks.settings` key (`loadSettings()`
  / `saveSettings()`, defaults in `DEFAULT_SETTINGS`). The first stored
  preference is the active title `sort`; it is read on boot (validated against
  `SORT_OPTIONS`, falling back to the default if unknown) and rewritten
  whenever the sort `<select>` changes. The second is `addFormats`, the format
  selection to pre-fill when adding a title: `rememberFormats()` rewrites it on
  every successful add (single or batch), and `rememberedFormats()` reads it
  back (filtered against the known formats, defaulting to `['bluray']`) to seed
  the add form and the multi-add picker. There is no server-side persistence —
  these settings live only in the browser. Add future preferences as new keys
  on `DEFAULT_SETTINGS`.
- **Stats view**: a multi-section dashboard rendered into a single
  `<section class="stats-v2">` by `statsHTML()` and a per-section helper for
  each row (`statsIntroHTML`, `statsHeroHTML`, `statsRowAHTML`,
  `statsRowBHTML`, `statsTreemapHTML`, `statsHighlightsHTML`,
  `statsRowEHTML`). All data is aggregated in-browser; no server endpoint
  feeds it. The dashboard follows the toolbar's **format filter** (not the
  search box or the Plex filter): with a format selected, `statsHTML()`
  computes every figure over only the titles owned in that format, the intro
  eyebrow reads `LIBRARY STATS · <FORMAT>` and the blurb names it (e.g. "2 4K
  UHD titles…"), and an empty selection renders the shared `emptyHTML()`. A
  title owned in several formats still contributes all of them to the format
  donut and the discs & files count. `countWithFormat(f, list)` takes the
  filtered list. Every rating figure (average tile, histogram, "Top rated") scores
  each disc via `discScore()`: the TMDB score (`tmdbRating`) if present, else
  the legacy IMDb score (`imdbRating`, then the IMDb entry in `ratings`) for
  OMDB-era titles not yet recalculated. Labels read "TMDB" (`/ 10 TMDB`,
  `TMDB RATING SPREAD`, `x.y TMDB`); until Recalculate stats has run, the
  average can mix both scales. Afterwards the IMDb fallback finds nothing,
  because the strip pass has removed those scores.
  - **Intro band**: mono eyebrow, an H1 hero title, a one-sentence blurb
    derived from the live count + year span, and a `SYNCED · MON D YYYY`
    chip (today's date, rendered at view time).
  - **Hero strip** (4 fun-fact tiles): `IN THE LIBRARY` (title count + a
    3-segment format-split micro-bar), `TOTAL RUNTIME` (days + a decorative
    accent-bar equalizer), `AVERAGE RATING` (score + a horizontal-meter
    showing `avg/10`), `YEARS OF CINEMA` (max year − min year + 1, with a
    timeline rule + the oldest → newest title names).
  - **Row A — Collection over time + By format**: a smooth area + line of
    titles by decade (Catmull-Rom curve via `smoothPath()`, viewBox 760×230,
    plot inset x 14→746, y 22→196, dashed vertical guide + dot at the peak
    decade) sized against a 1.85fr column; alongside, a donut of format
    share (`r=70`, `stroke-width=25`, ~10px segment gaps, rotated `-90°`),
    center label = `formatSum` over `DISCS & FILES`, and a legend with
    color chip · name · pct · count.
  - **Row B — TMDB rating spread + Plex + Rating mix**: a 5-bucket
    vertical-bar histogram (`<6, 6, 7, 8, 9+`) of `discScore()` values
    with an `AVG x.y` pill positioned via `ratingPositionPct()` (each
    bucket = 20% of the track, the score lands proportionally inside its
    bucket — so 7.1 maps to 42%). Right column is a vertical stack of a
    Plex ring (`r=64`, `stroke-width=20`) showing `ripped / rippableTotal`
    with a single rounded segment, and a **Rating Mix** horizontal stacked
    bar of the top 3 MPAA values + an `Other` segment, colored with the
    accent ramp.
  - **Row C — Genre treemap**: a squarified treemap (`squarify()` port of
    the Bruls et al. layout) of the top 10 genres by count, packed into a
    1264×300 reference box and rendered with percent-based horizontal
    positions + pixel vertical positions. Tile fill is an OKLCH ramp of
    the accent hue (L 0.80 → 0.40 from largest → smallest); label text
    flips dark/light based on tile lightness; small tiles drop their label.
  - **Row D — Collection highlights**: up to four poster-led cards (top
    rated, longest, newest, oldest) chosen by `pickExtreme()`. Each card
    is a `data-action="open-detail"` shortcut into the disc's detail
    modal. Missing picks omit their card; the whole row disappears if
    none qualify.
  - **Row E — Directors leaderboard + Studios cloud**: a ranked list of
    the top 6 directors with two-digit ranks, name, proportional accent
    track (max = highest count), and a count column; alongside, a tag
    cloud of the top 8 studios where font size, padding, OKLCH background
    lightness/chroma, border alpha, and text color all scale with each
    studio's count via a single `t = count / max` ratio.
  - **Drill-downs**: clicks on donut segments, format legend rows, the
    Plex ring, MPAA stacked-bar segments + chips, treemap tiles, directors
    rows, and studio pills all carry `data-action="stats-drill"` with a
    single descriptor (`data-fmt`, `data-plex`, or `data-q`); the
    dispatcher sets that one filter, resets the others, and switches to
    the wall. The area chart and histogram remain display-only because
    year and rating aren't part of the searchable text.
  - **Entrance animation**: the wrapping `.stats-v2` section fades up via
    a CSS animation; histogram bars and the directors leaderboard fills
    additionally grow from zero — they render at `height:0` / `width:0`
    with the target on `data-h` / `data-w`, and `animateStats()` (called
    from `renderContent()` after mounting) flips them to the real value
    on a double-rAF so the CSS transitions animate them up. A title is
  counted in the rating figures as long as `discScore()` finds any score;
  titles without a TMDB score (not found on TMDB, or no votes yet) stay
  uncounted (see §7.3). The
  Plex-status figures (the "Ripped to Plex" headline stat and the "Plex
  status" panel) only count *rippable* titles: Apple TV is digital-only and
  can't be ripped, so titles held solely in the Apple TV format are excluded
  (see `isRippable()`). A title in both a physical format and Apple TV still
  counts.
- **Poster fallback**: if a `<img>` fires `error`, a deterministic
  house-style cover (hue derived from the title hash) is rendered in its
  place.
- **A–Z jump index**: when the wall view is sorted by either title sort
  (`title` or `title-custom`), a `#`–`Z` column is rendered to the right of
  the grid. It uses `position: fixed` so it stays anchored at the right edge
  of the centred page wrap and doesn't scroll away when the user reaches the
  bottom of the list; the wall reserves a right-side gutter so cards don't
  slide under it. Letters with no matching disc are dimmed; clicking an
  active letter scrolls the page so the first card whose active-sort title
  (`sortKeyTitle()`) starts with it sits just below the sticky header. Cards
  carry a `data-letter` attribute so the jump can use a simple
  `querySelector`. The index is hidden for year / recently-added sorts
  because first letters no longer correlate with row order.
- **Add modal autofocus**: opening the Add Disc modal focuses the TMDB
  search field immediately so the user can start typing without clicking.
- **Mobile menu**: on narrow viewports the toolbar's filter / sort / view
  controls (`.toolbar-right`) collapse behind a `☰ Menu` button rendered
  between the search field and the controls. `state.menuOpen` toggles a
  `.open` class on both the button and `.toolbar-right`; the controls render
  as a full-width dropdown column below the search row when open. On desktop
  the menu button is hidden and the controls show inline as before. The
  header renders the brand, the stats strip, and the Add button as three
  direct children of `.header` (no `.header-right` wrapper) so that, on
  mobile, the brand and Add button share the top row while the stats reflow
  to a compact full-width strip beneath them.
- **Settings modal**: a cog button (`.btn-cog`, `data-action="open-settings"`)
  sits to the right of the header's Add button and opens a Settings modal
  (`settingsModalHTML()`, tracked by `state.settingsOpen`). Currently it
  hosts a single Maintenance section with a **Recalculate stats** button
  (`recalculateStats()`) that POSTs to `/api/maintenance/recalculate-stats`
  — the in-app counterpart to `scripts/backfill-tmdb.js` for hosts where
  shell access into the container isn't easy. While the request is in
  flight the button disables itself and `state.recalc.running` drives a
  spinner; on completion the server's `{ fixed, stillEmpty, failed, cleared }`
  summary is rendered (titles scored, not found / unrated on TMDB, failed
  lookups; `cleared` is not shown). The help text is a single sentence naming
  TMDB as the score source, with no reference to the OMDB era, and `loadDiscs()` is called so the stats page sees
  the freshly-scored titles immediately. Closing the modal mid-run does
  not cancel the server-side work — the result lands in
  `state.recalc.result` either way and reopening the modal surfaces it.
- **Duplicate-title guard**: when a save returns `409 DUPLICATE_TITLE`,
  the details form stays open, the title input is focused and selected,
  and a red inline warning is rendered above the fields with a
  `View "<existing>"` link that closes the add modal and opens the
  matching disc. The user edits the title in place to clear it, or
  closes the modal via the ✕ / Escape. `state.duplicateWarning` holds
  `{ message, id, title }` and is cleared on open/close/save. `api()`
  attaches the full parsed error body as `err.data` so the handler can
  read `duplicateId` / `duplicateTitle`.

### 6.3 `styles.css`

Single monolithic dark theme. Format-coded accents — amber for UHD, blue
for Blu-ray, violet for Apple TV. CSS custom properties (`--accent`) drive
per-format colouring; the wall grid is `repeat(auto-fill, minmax(155px, 1fr))`.

`.card` and `.spine` set `content-visibility: auto` with a `contain-intrinsic-size`
placeholder (`auto 260px` for cards, the fixed `52px 288px` for spines) so the
browser skips layout and paint for off-screen items — near-virtualization for
the wall/shelf that keeps the A–Z jump and in-page find working because every
node still exists in the DOM. The intrinsic size is tuned to the real rendered
card height so the scrollbar and `jumpToLetter()` offsets stay accurate.

The header + toolbar are wrapped in a `.site-header` container that uses
`position: sticky; top: 0` with a translucent backdrop-blurred background,
so the brand, stats, add button, search, and view controls stay pinned to
the top of the viewport while only the wall / shelf / stats content
scrolls beneath them.

A single `@media (max-width: 720px)` block makes the layout
mobile-friendly: the sticky header is compacted (smaller brand, the stats
collapse into a single full-width strip, a slimmer Add button), the toolbar
controls hide behind the `.menu-toggle` button and reflow into a stacked
full-width dropdown when opened, the A–Z index is hidden (and its
right-side gutter removed), and the wall grid switches to a fixed
three-up layout (`repeat(3, 1fr)`). The same query also stacks the
detail/add modals.

---

## 7. Runtime & deployment

### 7.1 Local development

```bash
npm install
cp .env.example .env       # set TMDB_API_KEY, DB_*, UPLOAD_DIR
npm run dev                # node --watch src/server.js
```

Requires Node 18+ and a reachable MySQL.

### 7.2 Production (NAS)

```bash
docker compose up -d --build
```

`Dockerfile` is a single-stage `node:20-alpine` image with
`npm ci --omit=dev`. `docker-compose.yml` defines:

- `app` service: built locally, port `${APP_PORT:-3000}:3000`, mounts the
  `uploads_data` volume at `/data/uploads`.
- `db` service: `mysql:8`, mounts `db_data` at `/var/lib/mysql`.

Both volumes are **named** (not bind mounts) so they survive routine
restarts but are erased by `docker compose down -v` or `docker volume rm`.

### 7.3 Backup / restore

- `scripts/backup.sh` writes `backups/<UTC-timestamp>/db.sql` (via
  `mysqldump` inside the `db` container) and `uploads.tar.gz`.
- `scripts/restore.sh <dir>` restores both, prompting before overwriting.
- `scripts/backfill-tmdb.js` (also `npm run backfill-tmdb`) is the CLI form of
  Settings → Recalculate stats: it runs `rescoreFromTmdb()` (§4.3a) so titles
  saved while the app used OMDB get a TMDB score via their `imdb_id`, then
  `stripLegacyScores()` (skipped while a `--limit` run leaves rows to do). Run it
  inside the `app` container so it inherits the DB env and `TMDB_API_KEY`.
  Idempotent and rate-limited (`BACKFILL_DELAY_MS`, default 150 ms); supports
  `--dry-run` and `--limit N`. (It replaces `scripts/backfill-omdb.js`.)

### 7.4 CI / publishing

`.github/workflows/publish.yml` builds and pushes the Docker image to
`ghcr.io/chrisemmett/movie-tracker` on push to `main` or a tag, using Docker
Buildx with `type=gha` cache. No tests run in CI (there are none).

---

## 8. Configuration

| Variable        | Default          | Required | Purpose                            |
| --------------- | ---------------- | -------- | ---------------------------------- |
| `APP_PORT`      | `3000`           | No       | Host port published by compose     |
| `PORT`          | `3000`           | No       | Port the Node app binds            |
| `DB_HOST`       | `db`             | No       | MySQL hostname                     |
| `DB_PORT`       | `3306`           | No       | MySQL port                         |
| `DB_NAME`       | `movietracker`   | No       | MySQL database                     |
| `DB_USER`       | `movietracker`   | No       | MySQL user                         |
| `DB_PASSWORD`   | `movietracker`   | No       | MySQL password                     |
| `UPLOAD_DIR`    | `/data/uploads`  | No       | Where covers are written           |
| `TMDB_API_KEY`  | _(none)_         | **Yes**  | TMDB v3 key or v4 read token; routes return 503 if absent |
| `BACKFILL_DELAY_MS` | `150`        | No       | Pause between TMDB calls when rescoring |

`.env` is consumed by both `docker-compose.yml` (for `db` defaults and
`APP_PORT`) and the Node app (for everything else).

---

## 9. Cross-cutting conventions

- **Multipart on writes.** Create/update accept `multipart/form-data` with
  an optional `image` part. PATCH/DELETE/GET use JSON.
- **`format` vs `formats`.** Single primary format string + JSON array of all
  formats owned. Always keep them in sync; `parseFormats()` is the
  normaliser. The array is stored and returned alphabetically sorted, so the
  primary format is the alphabetically-first owned format (e.g. a Blu-ray +
  UHD title shows `bluray` as primary and accents with the blue colour).
- **Posters.** `/uploads/<image_file>` if uploaded; otherwise `poster_url`;
  otherwise the client renders a generated cover. The backend prefers a
  local copy of TMDB posters and downloads them on add.
- **Error shape.** Server errors are JSON `{ error: "message" }` with
  appropriate status. Errors that the client needs to branch on also carry
  a machine-readable `code` (e.g. `DUPLICATE_TITLE`) plus any extra fields
  (e.g. `duplicateId`); the client's `api()` helper attaches `err.status`,
  `err.code`, and the full parsed body as `err.data` to the thrown
  `Error` so callers can react. Client throws on `!ok` and surfaces the
  message in the UI.
- **No auth, no rate limiting.** Designed for a trusted LAN. Put it behind a
  reverse proxy / VPN if you expose it.
- **Schema migrations.** Idempotent and additive only. There is no
  destructive migration path; if you need to drop or rename a column, write
  a one-off script and document it here.

---

## 10. Extending the app — checklist

When you add a feature:

1. **Schema** — add the column to `ADDED_COLUMNS` in `src/db.js` and to the
   table in §5.1 above.
2. **API** — wire it through `bodyToColumns()` and `toDisc()` in
   `src/routes/discs.js`; if you add a route, update §4.5 and the README.
3. **Client** — surface it in state, render path, and the add/edit form in
   `public/app.js`.
4. **Styles** — extend `public/styles.css`; reuse CSS variables and the
   existing format accent system.
5. **Docs** — update **this file** and the README. Any new env var also
   goes into `.env.example`.
6. **Backup compatibility** — confirm `mysqldump` / `tar` based backup still
   captures the new state (it almost certainly will; flag any exception).

---

*Last revised: 2026-11-28 (Stats view now follows the toolbar's format
filter, with the format named in the intro. Previous: add-flow search box now takes a title or a TMDB
ID / themoviedb.org link instead of an IMDb ID (`parseTmdbRef()`,
`lookupByTmdb()`, `.id-hint`); the `/api/tmdb/imdb/:imdbID` route was removed.
Previous: Settings → Maintenance copy trimmed to one
TMDB-only sentence and the result summary no longer mentions removed legacy
scores. Previous: Recalculate stats now also strips every OMDB-era
score, IMDb, Rotten Tomatoes and Metacritic (`ratings` entries, `imdb_rating`,
`omdb_raw`), via `stripLegacyScores()`; the detail modal shows TMDB only; the boot passes that promoted
IMDb scores were removed so they can't come back; the detail modal's ratings
row always leads with the TMDB score from `tmdbRating`; Settings copy names
TMDB as the source. Previous: metadata source moved from OMDB to TMDB.
New `src/tmdb.js` (search, detail with appended credits/certifications/external
ids, IMDb-id `/find`) replaces `src/omdb.js`; `TMDB_API_KEY` (v3 key or v4
read token) replaces `OMDB_API_KEY`. Routes moved from `/api/omdb/*` to
`/api/tmdb/search`, `/api/tmdb/detail/:kind/:id`, and `/api/tmdb/imdb/:imdbID`.
New columns `tmdb_id` (`movie/<id>` | `tv/<id>`), `tmdb_rating`, `tmdb_raw`;
`imdb_rating`, `omdb_raw` and the IMDb/RT/Metacritic `ratings` entries are kept
for OMDB-era rows but no longer written. The stats score via `discScore()`
(TMDB first, legacy IMDb fallback) and are labelled TMDB. Recalculate stats and
the new `scripts/backfill-tmdb.js` (replacing `backfill-omdb.js`) share
`src/rescore.js` to give old titles a TMDB score by IMDb id. The OMDB-only
`OMDB_TOO_MANY` path and `state.tooMany` are gone; the IMDb-ID hint now shows
under an empty search. Previous: Stats view redesigned as a multi-section dashboard.
The old `stats-grid` of horizontal bar panels is replaced by a section-by-section
layout: a four-tile fun-fact hero strip with per-tile micro-visuals; a smooth
area + line of titles by decade with a peak-decade marker (`smoothPath()`
ports a Catmull-Rom curve, tension 0.16); a format donut with center label and
legend; a vertical-bar IMDb-rating histogram with an `AVG x.y` pill positioned
via `ratingPositionPct()`; a Plex archive radial ring; a stacked **Rating Mix**
bar of the top 3 MPAA values + Other; a squarified genre treemap (`squarify()`
ports the Bruls et al. layout, OKLCH lightness ramp on the accent hue); the
existing Collection highlights row of poster cards; a directors leaderboard;
and a studios tag cloud. All charts render as inline SVG / DOM — no external
charting library. Existing drill-downs are preserved on donut segments, legend
rows, the Plex ring, MPAA segments + chips, treemap tiles, directors rows, and
studio pills via the same `stats-drill` dispatcher action. The old `bars()`
helper, `.bar-list / .bar-row / .bar-fill` CSS, and `.big-stats / .stats-grid /
.stats-panel / .spotlight*` classes were removed in favor of the new `.sv2-*`
classes; `animateStats()` now grows histogram heights (`data-h`) and leaderboard
widths (`data-w`) instead of generic bar fills. Header, toolbar, and fonts
(Barlow Condensed / Barlow / Space Mono) are unchanged. Previous: stats page made more engaging — added a **Collection
highlights** spotlight row of poster-led cards — top rated / longest / newest /
oldest, each via `pickExtreme()` and linking into the detail modal — plus an
**IMDb ratings** histogram panel. Bar rows became optionally **drillable**
(`bars()` gained a `drillFor(key)` arg yielding a `{ q }`/`{ fmt }`/`{ plex }`
descriptor): by-format, Plex-status, genre, director, and studio bars jumped to
a filtered wall via the new `stats-drill` action, which set one filter dimension
and reset the rest. `genre` was added to `filteredSorted()`'s searchable text
so genre drills resolve through the search box. Bars animated in from zero via
`animateStats()`. Previous: follow-up to the in-app Recalculate stats fix: the
SQL `AVG(imdb_rating)` was sitting ~0.6 below the stats page's "Avg IMDb
rating" because early inserts only ever wrote the IMDb score to the `ratings`
JSON array, leaving the dedicated `imdb_rating` column blank or `'N/A'`. The
client's `discImdbScore()` already handled this via the array fallback — that's
why the UI was right — but a naive SQL average never looked at the array and
coerced the `'N/A'` / `''` rows to zero. Added an idempotent **rescue** pass
that promotes the array's IMDb value (`"6.2/10"` → `6.2`) into the column, and
a follow-up pass that nulls out leftover `''` / `'N/A'` so the SQL mean stops
being dragged down. Both passes run in `ensureColumns()` on boot AND in
`/api/maintenance/recalculate-stats`, so the data heals without shell access;
the route now returns a `rescued` count which the Settings modal surfaces
alongside `fixed` / `stillEmpty` / `failed`. Previous: added a Settings modal accessed via a cog button in
the header, hosting a "Recalculate stats" action. The action POSTs to a new
`/api/maintenance/recalculate-stats` route — the in-app, HTTP-driven
counterpart to `scripts/backfill-omdb.js` — so hosts without easy shell access
into the `app` container can repair the stats-page IMDb-score gap from the UI.
The route reuses the script's `NEEDS_BACKFILL` filter and the same OMDB-detail
lookup + write-back of `imdb_rating`, `ratings`, and `omdb_raw`, rate-limited
by `BACKFILL_DELAY_MS`, and returns a `{ total, missing, fixable, fixed,
stillEmpty, failed }` summary that the modal renders. Previous: follow-up to the "Avg IMDb rating" fix: the boot
migration that was meant to un-stick the average for existing rows was a no-op,
because it read the score from `omdb_raw` — a column the app never persisted
either, so there was nothing to read. Added `scripts/backfill-omdb.js`
(`npm run backfill-omdb`), a one-off, idempotent, rate-limited repair that
re-fetches the IMDb score from OMDB by `imdb_id` for rows the stats can't see
and writes back `imdb_rating`, `ratings`, and `omdb_raw`; the boot migration is
kept only as a cheap safety net for externally-imported rows that do carry an
archived payload. Previous: the detail modal's desktop cover column is now a
flex box with real `padding: 24px 28px` and a statically-flowed poster
(`position: static; width/height: 100%; object-fit: contain`) so the poster
gets even padding on all sides against the `#15151b` cover background. This
replaces the earlier `left`/`right` inset attempts, which never rendered
because an absolutely-positioned, `width/height: 100%` `<img>` is
over-constrained; the inset diffs were also lost in squash-merges (#38 landed
empty; #39 only touched the mobile block), so the desktop fix had never
actually reached the codebase. The mobile rule restores the image to
`position: absolute; inset: 0` so the full-bleed backdrop still works. Previous:
the stats "Avg IMDb rating" no longer silently
ignores titles whose OMDB `Ratings` array came back empty: the dedicated
`imdb_rating` column is now persisted on create/update, projected in
`LIST_COLUMNS`, exposed by `toDisc()` as `imdbRating`, and scored via the new
`discImdbScore()` helper (prefers `imdbRating`, falls back to the `ratings`
array). An idempotent boot migration backfills `imdb_rating` for existing rows
from the archived `omdb_raw` payload, so the average un-sticks without any new
OMDB calls. Previous: the detail modal's desktop cover column shares
the modal's `#15151b` background instead of a near-black `#0b0b0f` — leftover
space around the letterboxed poster blends into the body. Previous: the detail
modal's poster now uses `object-fit:
contain` on desktop so the whole poster is visible instead of having its sides
cropped; mobile keeps `cover` for the full-bleed backdrop. Previous: modal
re-renders now skip the `fadeIn`/`fadeUp`
entrance animation via a `.no-anim` class so clicking buttons inside an open
modal no longer flashes, and an open modal locks background scroll via a
`body.modal-open` class. Previous: the add flow now remembers the last-used format
selection (`addFormats` session setting) to pre-fill the next add, and gained a
multi-add batch flow: a `+` on each OMDB search row collects titles into
`state.selected`, "Add all" opens a shared format/Plex step (`multiStepHTML()`),
and `saveMulti()` POSTs the whole batch with enrichment + duplicate tallying.
Previous: detail modal now replaces the ripped toggle with a
`.rip-blocked` notice for Apple TV-only titles, which are digital-only and can't
be ripped to Plex. Previous: large-catalog performance pass for ~2000-title collections:
the list route now projects an explicit `LIST_COLUMNS` set instead of `SELECT *` (drops the
heavy unused `omdb_raw` and other detail-only columns); added the `idx_created (created_at, id)`
index via a new idempotent `ensureIndexes()`/`ADDED_INDEXES` path; the client lazy-loads card
posters, debounces the search box, and uses `content-visibility` on cards/spines to skip
off-screen layout & paint. Previous: dashboard Plex-status figures now exclude Apple TV-only titles, which can't be ripped, via `isRippable()`; OMDB search gained an optional year filter (`y`) and now returns `totalResults` so the add modal can show "top 10 of N" when a search is too broad; the search box accepts an IMDb ID (`tt…`) for a direct lookup and surfaces that escape hatch when OMDB returns "Too many results"; alphabetical sorts now strip a leading "A "/"An " article in addition to "The "; session settings persisted to localStorage starting with the title sort; added a real-title "Title A–Z" default sort alongside the custom-aware "Title A–Z (Custom)").*


