#!/usr/bin/env node
/*
 * Maintenance: give every title a TMDB score.
 *
 * Titles saved while the app used OMDB have an IMDb id and an IMDb score but
 * no TMDB score, so the stats average would mix two scales. This resolves each
 * one to TMDB (by its stored tmdb_id, else via TMDB's /find on imdb_id) and
 * writes back tmdb_id, tmdb_rating, tmdb_raw and a TMDB entry in `ratings`,
 * then removes the OMDB-era IMDb and Metacritic scores from every row.
 * Same logic as Settings → "Recalculate stats" (see src/rescore.js).
 *
 * Usage (inside the app container, which has DB env + TMDB_API_KEY):
 *   node scripts/backfill-tmdb.js            # rescore everything missing
 *   node scripts/backfill-tmdb.js --dry-run  # report only, no writes/fetches
 *   node scripts/backfill-tmdb.js --limit 50 # cap the number of rows touched
 *
 * Idempotent: safe to re-run; it continues where an interrupted run left off.
 */

require('dotenv').config();

const { getPool } = require('../src/db');
const { summarize, rescoreFromTmdb, stripLegacyScores } = require('../src/rescore');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;

async function main() {
  const pool = getPool();
  const { total, missing, fixable } = await summarize(pool);
  console.log(
    `Collection: ${total} titles, ${missing} missing a TMDB score, ` +
    `${fixable} of those have a TMDB or IMDb id to look up.`
  );
  if (DRY_RUN) {
    console.log('--dry-run: no TMDB calls or writes performed.');
    return pool.end();
  }
  if (!fixable) {
    const cleared = await stripLegacyScores(pool);
    console.log(`Nothing to rescore. Removed IMDb/Metacritic scores from ${cleared} titles. Done.`);
    return pool.end();
  }

  let n = 0;
  const { fixed, stillEmpty, failed, remaining } = await rescoreFromTmdb(pool, {
    limit: LIMIT,
    onRow(row, outcome, info) {
      const tag = `[${++n}] ${row.title} (${row.tmdb_id || row.imdb_id})`;
      if (outcome === 'fixed') console.log(`${tag} → ${info}`);
      else if (outcome === 'unmatched') console.log(`${tag} — not found on TMDB, skipped`);
      else if (outcome === 'unscored') console.log(`${tag} — TMDB has no score yet, skipped`);
      else console.warn(`${tag} — lookup failed: ${info}`);
    },
  });
  const cleared = remaining ? 0 : await stripLegacyScores(pool);
  console.log(
    `\nDone. ${fixed} scored, ${stillEmpty} had no TMDB score, ${failed} failed, ` +
    `IMDb/Metacritic scores removed from ${cleared} titles.` +
    (remaining ? ` (${remaining} left — re-run to continue.)` : '')
  );
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
