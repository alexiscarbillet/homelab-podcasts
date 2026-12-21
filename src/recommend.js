// Suggestions by plain point scoring, no trained model, as in homelab-series. Each podcast on a
// person's list gives points, for or against, to its host (author), genres, keywords and
// language; other podcasts collect the points of what they share with it. Rare things (a host)
// count more than common ones (Comedy). A place in the charts breaks ties.

import { clauses, mentions, sentiment } from "./sentiment.js";

const KIND_WEIGHT = { author: 1.5, genre: 1.2, language: 0.8, keyword: 0.6 };
const RATING_POINTS = [-1, -0.6, 0.15, 0.7, 1];
const STATUS_STARS = { listening: 3.5, finished: 3.7, stopped: 2 };
const HALF_LIFE_DAYS = 730;
const OLDEST_WEIGHT = 1 / 3;
const SAME_AUTHOR = 0.25;

export function liking({ status, rating, comment }) {
  const mood = sentiment(comment);
  const stars = Math.max(1, Math.min(5, rating === null ? STATUS_STARS[status] + 1.5 * mood : rating + 0.5 * mood));
  const low = Math.min(4, Math.floor(stars));
  return RATING_POINTS[low - 1] + (stars - low) * (RATING_POINTS[low] - RATING_POINTS[low - 1]);
}

// The language of a podcast whose feed was not read yet: French when it is in the French chart.
const LANGUAGE = "COALESCE(language, CASE chart_country WHEN 'fr' THEN 'fr' END)";

const FEATURES = `
  SELECT 'author' AS kind, author AS name FROM podcasts WHERE id = ?1 AND author <> ''
  UNION SELECT 'genre', name FROM podcast_genres WHERE podcast_id = ?1
  UNION SELECT 'keyword', name FROM podcast_features WHERE podcast_id = ?1 AND kind = 'keyword'
  UNION SELECT 'language', ${LANGUAGE} FROM podcasts WHERE id = ?1 AND ${LANGUAGE} IS NOT NULL
`;

const key = (kind, name) => `${kind}:${name}`;

function recency(at, now) {
  const days = Math.max(0, (now - Date.parse(at)) / 86400000);
  return Math.max(OLDEST_WEIGHT, 0.5 ** (days / HALF_LIFE_DAYS));
}

function buildProfile(database, person, now) {
  const shows = database.prepare(`
    SELECT podcast_id, title, status, rating, comment, follows.updated_at AS at
    FROM follows JOIN podcasts ON podcasts.id = podcast_id WHERE person = ?
  `).all(person);
  const featuresOf = database.prepare(FEATURES);
  const profile = new Map();
  const liked = [];
  for (const show of shows) {
    const points = liking(show);
    const weight = recency(show.at, now);
    const parts = clauses(show.comment);
    const own = new Set();
    for (const { kind, name } of featuresOf.all(show.podcast_id)) {
      const named = parts.find((part) => part.score !== 0 && mentions(part, name));
      const value = named ? 2 * named.score : points;
      const entry = profile.get(key(kind, name)) ?? { kind, name, sum: 0, count: 0 };
      entry.sum += value * weight;
      entry.count += weight;
      profile.set(key(kind, name), entry);
      if (value > 0) own.add(key(kind, name));
    }
    if (points >= 0.5) liked.push({ title: show.title, features: own });
  }
  return { profile, liked, followed: shows.length };
}

function score(database, profile, total) {
  const queries = {
    author: database.prepare("SELECT json_group_array(id) AS ids FROM podcasts WHERE author = ?"),
    genre: database.prepare("SELECT json_group_array(podcast_id) AS ids FROM podcast_genres WHERE name = ?"),
    keyword: database.prepare("SELECT json_group_array(podcast_id) AS ids FROM podcast_features WHERE kind = 'keyword' AND name = ?"),
    language: database.prepare(`SELECT json_group_array(id) AS ids FROM podcasts WHERE ${LANGUAGE} = ?`)
  };
  const scores = new Map();
  const points = new Map();
  for (const [entry, { kind, name, sum, count }] of profile) {
    const found = JSON.parse(queries[kind].get(name).ids);
    const rarity = kind === "language" ? 1 : Math.log(total / Math.max(1, found.length)) / Math.log(total);
    const value = (sum / (count + 2)) * rarity * KIND_WEIGHT[kind];
    if (value === 0) continue;
    points.set(entry, value);
    for (const id of found) scores.set(id, (scores.get(id) ?? 0) + value);
  }
  return { scores, points };
}

function explain(features, { liked, points }) {
  const value = ({ kind, name }) => points.get(key(kind, name)) ?? 0;
  const useful = features.filter((f) => f.kind !== "language" && value(f) > 0);
  let best = null;
  for (const show of liked) {
    const shared = useful.filter(({ kind, name }) => show.features.has(key(kind, name)));
    const total = shared.reduce((sum, f) => sum + value(f), 0);
    if (total > (best?.score ?? 0)) best = { title: show.title, score: total, shared };
  }
  if (!best) return null;
  return { liked: best.title, shared: best.shared.sort((a, b) => value(b) - value(a)).slice(0, 3).map(({ name }) => name) };
}

// Podcasts none of `people` has on their list or dismissed, best first.
export function recommend(database, { people, genre = null, limit = 30, now = new Date() }) {
  const total = Math.max(2, database.prepare("SELECT COUNT(*) AS count FROM podcasts").get().count);
  const tastes = people
    .map((person) => ({ person, ...buildProfile(database, person, now.getTime()) }))
    .filter(({ followed }) => followed > 0)
    .map((taste) => ({ ...taste, ...score(database, taste.profile, total) }));
  const holes = people.map(() => "?").join(", ");
  const candidates = database.prepare(`
    SELECT id, author, chart_rank FROM podcasts
    WHERE artwork IS NOT NULL
      AND id NOT IN (SELECT podcast_id FROM follows WHERE person IN (${holes}))
      AND id NOT IN (SELECT podcast_id FROM dismissals WHERE person IN (${holes}))
      AND (? IS NULL OR id IN (SELECT podcast_id FROM podcast_genres WHERE name = ?))
  `).all(...people, ...people, genre, genre);
  const ranked = candidates.map(({ id, author, chart_rank: rank }) => {
    const scores = tastes.map((taste) => taste.scores.get(id) ?? 0);
    const average = scores.reduce((sum, v) => sum + v, 0) / Math.max(1, scores.length);
    const taste = scores.length ? (average + Math.min(...scores)) / 2 : 0;
    const charts = rank ? 0.15 * Math.max(0, 1 - Math.log(rank) / Math.log(1000)) : 0;
    return { id, author, score: taste + charts };
  }).sort((a, b) => b.score - a.score || a.id - b.id);

  // The same host again costs a share of the spread of the list.
  const range = ranked.length ? ranked[0].score - ranked[Math.min(limit, ranked.length) - 1].score : 0;
  const pool = ranked.slice(0, limit * 4);
  const chosen = [];
  const times = new Map();
  const value = (p) => p.score - (times.get(p.author) ?? 0) * range * SAME_AUTHOR;
  while (chosen.length < limit && pool.length) {
    let best = 0;
    for (let i = 1; i < pool.length; i += 1) if (value(pool[i]) > value(pool[best])) best = i;
    const [p] = pool.splice(best, 1);
    times.set(p.author, (times.get(p.author) ?? 0) + 1);
    chosen.push(p);
  }

  const featuresOf = database.prepare(FEATURES);
  return chosen.map(({ id }) => {
    const features = tastes.length ? featuresOf.all(id) : [];
    const reasons = tastes.flatMap((taste) => {
      const reason = explain(features, taste);
      return reason ? [{ person: taste.person, ...reason }] : [];
    });
    return { id, reasons };
  });
}
