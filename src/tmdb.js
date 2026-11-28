// Thin wrapper around The Movie Database API (https://developer.themoviedb.org/).
// Requires a credential in TMDB_API_KEY: either a v3 API key (sent as the
// `api_key` query param) or a v4 "API Read Access Token" (a long JWT, sent as
// `Authorization: Bearer`). Both are on https://www.themoviedb.org/settings/api.
// Uses the global fetch available in Node 18+.

const BASE_URL = 'https://api.themoviedb.org/3';
const IMAGE_BASE = 'https://image.tmdb.org/t/p/';

// TMDB's two title kinds. The client's search types ('movie' / 'series') map
// onto these; a disc's `tmdb_id` is stored as "<kind>/<id>", e.g. "movie/603",
// because movie and TV ids live in separate namespaces.
const kindForType = (type) => (type === 'series' ? 'tv' : 'movie');

function credential() {
  const key = (process.env.TMDB_API_KEY || '').trim();
  if (!key) {
    const err = new Error(
      'TMDB_API_KEY is not set. Get a free key at https://www.themoviedb.org/settings/api'
    );
    err.status = 503;
    throw err;
  }
  return key;
}

async function request(path, params = {}) {
  const key = credential();
  const url = new URL(BASE_URL + path);
  const headers = { Accept: 'application/json' };
  // v4 read tokens are JWTs ("eyJ…"); v3 keys are 32 hex chars.
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }

  const res = await fetch(url, { headers });
  if (res.status === 404) {
    const err = new Error('TMDB has no title with that id');
    err.status = 404;
    throw err;
  }
  if (res.status === 401) {
    const err = new Error('TMDB rejected the API key (check TMDB_API_KEY)');
    err.status = 502;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`TMDB request failed with HTTP ${res.status}`);
    err.status = 502;
    throw err;
  }
  return res.json();
}

const posterUrl = (p, size = 'w500') => (p ? IMAGE_BASE + size + p : null);
const yearOf = (date) => (date && /^\d{4}/.test(date) ? date.slice(0, 4) : null);
const names = (list, n = Infinity) => {
  const out = [];
  for (const x of list || []) {
    const name = x && (x.name || x.english_name);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= n) break;
  }
  return out.length ? out.join(', ') : null;
};

// Search by title — returns a lightweight list for the user to pick from,
// plus TMDB's total match count. An optional `year` narrows the search.
// TMDB returns 20 results per page; when `total` exceeds the list length the
// caller is looking at the top 20 of a larger set and can prompt for a year.
async function search(query, { type = 'movie', year, page = 1 } = {}) {
  const kind = kindForType(type);
  const yearParam = kind === 'tv' ? 'first_air_date_year' : 'year';
  const data = await request(`/search/${kind}`, {
    query, page, include_adult: 'false', [yearParam]: year,
  });
  const results = (data.results || []).map((r) => ({
    tmdbID: `${kind}/${r.id}`,
    title: kind === 'tv' ? r.name : r.title,
    year: yearOf(kind === 'tv' ? r.first_air_date : r.release_date) || '',
    type: kind === 'tv' ? 'series' : 'movie',
    poster: posterUrl(r.poster_path, 'w185'),
  }));
  const total = Number(data.total_results);
  return { results, total: Number.isFinite(total) ? total : results.length };
}

// US certification ("PG-13", "TV-MA"). Movies carry one per release type;
// prefer theatrical (3), then any non-empty value.
function usCertification(d, kind) {
  if (kind === 'tv') {
    const us = (d.content_ratings?.results || []).find((r) => r.iso_3166_1 === 'US');
    return us?.rating || null;
  }
  const us = (d.release_dates?.results || []).find((r) => r.iso_3166_1 === 'US');
  const dates = (us?.release_dates || []).filter((r) => r.certification);
  const theatrical = dates.find((r) => r.type === 3);
  return (theatrical || dates[0])?.certification || null;
}

// Round TMDB's vote_average to one decimal, as a string ("7.8"). Titles with
// no votes report 0, which we treat as "no score".
function scoreOf(d) {
  return d.vote_count > 0 && d.vote_average > 0 ? d.vote_average.toFixed(1) : null;
}

// Full details for a single title by its "<kind>/<id>" key. Returns a
// normalized object matching our DB columns plus the raw payload for archival.
async function detail(tmdbID) {
  const m = /^(movie|tv)\/(\d+)$/.exec(String(tmdbID || ''));
  if (!m) {
    const err = new Error('Invalid TMDB id');
    err.status = 400;
    throw err;
  }
  const [, kind, id] = m;
  const append = kind === 'tv'
    ? 'credits,content_ratings,external_ids'
    : 'credits,release_dates,external_ids';
  const d = await request(`/${kind}/${id}`, { append_to_response: append });

  const crew = d.credits?.crew || [];
  const director = kind === 'tv'
    ? names(d.created_by)
    : names(crew.filter((c) => c.job === 'Director'));
  const writer = names(crew.filter((c) => c.department === 'Writing'), 6);
  const actors = names(d.credits?.cast, 4);
  const minutes = kind === 'tv' ? (d.episode_run_time || [])[0] : d.runtime;
  const date = kind === 'tv' ? d.first_air_date : d.release_date;
  const score = scoreOf(d);

  return {
    tmdb_id: `${kind}/${d.id}`,
    imdb_id: d.imdb_id || d.external_ids?.imdb_id || null,
    title: (kind === 'tv' ? d.name : d.title) || null,
    year: yearOf(date),
    rated: usCertification(d, kind),
    released: date || null,
    runtime: minutes ? `${minutes} min` : null,
    genre: names(d.genres),
    director,
    writer,
    actors,
    cast: actors,
    studio: kind === 'tv' ? names(d.networks, 1) || names(d.production_companies, 1)
                          : names(d.production_companies, 1),
    plot: d.overview || null,
    language: names(d.spoken_languages),
    country: names(d.production_countries),
    poster_url: posterUrl(d.poster_path),
    tmdb_rating: score,
    ratings: score ? [{ source: 'TMDB', value: `${score}/10` }] : [],
    tmdb_raw: d,
  };
}

// Resolve an IMDb id ("tt0133093") to TMDB's "<kind>/<id>" key, or null if
// TMDB doesn't know it. Used for direct IMDb-ID lookups from the search box
// and to rescore titles saved back when the app used OMDB.
async function findByImdb(imdbID) {
  const data = await request(`/find/${encodeURIComponent(imdbID)}`, {
    external_source: 'imdb_id',
  });
  const movie = (data.movie_results || [])[0];
  if (movie) return `movie/${movie.id}`;
  const tv = (data.tv_results || [])[0];
  if (tv) return `tv/${tv.id}`;
  return null;
}

module.exports = { search, detail, findByImdb };
