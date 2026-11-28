// Bring every title onto the TMDB score scale. Titles saved while the app used
// OMDB carry an IMDb id and an IMDb score but no TMDB score; this resolves each
// one to TMDB (via `tmdb_id` if known, else `/find` on `imdb_id`) and writes
// back `tmdb_id`, `tmdb_rating`, `tmdb_raw`, and a TMDB entry in `ratings`.
// `stripLegacyScores()` then removes the OMDB-era IMDb and Metacritic scores.
//
// Shared by POST /api/maintenance/recalculate-stats and
// scripts/backfill-tmdb.js. Idempotent: it only targets rows still missing a
// TMDB score, so re-running continues where an interrupted run left off.

const tmdb = require('./tmdb');

const NEEDS_SCORE_SQL = `(tmdb_rating IS NULL OR TRIM(tmdb_rating) = '')`;
const HAS_ID_SQL = `(
  (tmdb_id IS NOT NULL AND TRIM(tmdb_id) <> '')
  OR (imdb_id IS NOT NULL AND TRIM(imdb_id) <> '')
)`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseRatings(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

async function summarize(pool) {
  const [[s]] = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN ${NEEDS_SCORE_SQL} THEN 1 ELSE 0 END) AS missing,
       SUM(CASE WHEN ${NEEDS_SCORE_SQL} AND ${HAS_ID_SQL} THEN 1 ELSE 0 END) AS fixable
     FROM movies`
  );
  return {
    total: Number(s.total) || 0,
    missing: Number(s.missing) || 0,
    fixable: Number(s.fixable) || 0,
  };
}

// `onRow(row, outcome, info)` is an optional progress hook for the CLI.
async function rescoreFromTmdb(pool, { limit = Infinity, delayMs, onRow } = {}) {
  const DELAY_MS = delayMs ?? Number(process.env.BACKFILL_DELAY_MS || 150);
  const [rows] = await pool.query(
    `SELECT id, title, tmdb_id, imdb_id, ratings FROM movies
      WHERE ${NEEDS_SCORE_SQL} AND ${HAS_ID_SQL}
      ORDER BY id`
  );
  const targets = rows.slice(0, limit);
  let fixed = 0;
  let stillEmpty = 0;
  let failed = 0;

  for (let i = 0; i < targets.length; i++) {
    const row = targets[i];
    try {
      let key = (row.tmdb_id || '').trim();
      if (!key) key = await tmdb.findByImdb(row.imdb_id.trim());
      if (!key) {
        stillEmpty++;
        onRow?.(row, 'unmatched');
      } else {
        const d = await tmdb.detail(key);
        if (!d.tmdb_rating) {
          // Remember the match so the next run skips the /find call.
          await pool.query('UPDATE movies SET tmdb_id = ? WHERE id = ?', [d.tmdb_id, row.id]);
          stillEmpty++;
          onRow?.(row, 'unscored');
        } else {
          const ratings = parseRatings(row.ratings).filter((r) => !/tmdb/i.test(r.source || ''));
          ratings.push(...d.ratings);
          await pool.query(
            `UPDATE movies
                SET tmdb_id = ?, tmdb_rating = ?, ratings = ?, tmdb_raw = ?,
                    imdb_id = IFNULL(NULLIF(TRIM(imdb_id), ''), ?)
              WHERE id = ?`,
            [d.tmdb_id, d.tmdb_rating, JSON.stringify(ratings), JSON.stringify(d.tmdb_raw),
              d.imdb_id, row.id]
          );
          fixed++;
          onRow?.(row, 'fixed', d.tmdb_rating);
        }
      }
    } catch (err) {
      failed++;
      onRow?.(row, 'failed', err.message);
    }
    if (i < targets.length - 1) await sleep(DELAY_MS);
  }
  return { fixed, stillEmpty, failed, remaining: rows.length - targets.length };
}

// Score sources removed by `stripLegacyScores()`. Rotten Tomatoes entries are
// deliberately left alone.
const LEGACY_SOURCE = /imdb|internet movie|metacritic/i;

// Remove OMDB-era IMDb and Metacritic scores from every row: drop those
// entries from `ratings`, clear `imdb_rating`, and clear `omdb_raw` (the
// archived OMDB payload, which also carries both scores; every other field in
// it already lives in its own column). `imdb_id` is an identifier, not a
// score, and is kept so titles can still be matched on TMDB. Idempotent.
// Returns the number of rows changed.
async function stripLegacyScores(pool) {
  const [rows] = await pool.query(
    `SELECT id, ratings FROM movies
      WHERE imdb_rating IS NOT NULL
         OR omdb_raw IS NOT NULL
         OR JSON_SEARCH(LOWER(ratings), 'one', '%imdb%', NULL, '$[*].source') IS NOT NULL
         OR JSON_SEARCH(LOWER(ratings), 'one', '%internet movie%', NULL, '$[*].source') IS NOT NULL
         OR JSON_SEARCH(LOWER(ratings), 'one', '%metacritic%', NULL, '$[*].source') IS NOT NULL`
  );
  for (const row of rows) {
    const ratings = parseRatings(row.ratings).filter((r) => !LEGACY_SOURCE.test(r.source || ''));
    await pool.query(
      'UPDATE movies SET ratings = ?, imdb_rating = NULL, omdb_raw = NULL WHERE id = ?',
      [JSON.stringify(ratings), row.id]
    );
  }
  return rows.length;
}

module.exports = { summarize, rescoreFromTmdb, stripLegacyScores };
