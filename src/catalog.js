// Reading the catalogue: lists with filters, one podcast with its episodes.

import { PEOPLE } from "./database.js";
import { nextEpisode, UNHEARD } from "./follows.js";
import { tone } from "./sentiment.js";
import { NEW_DAYS } from "./sync.js";

export const PER_PAGE = 40;
export const LISTS = ["all", "charts", "ca", "fr", "fresh"];
export const PROGRESS = ["any", "new", "listening", "finished", "stopped"];
export const SORTS = {
  popular: "chart_rank IS NULL, chart_rank, episode_count DESC, id",
  latest: "latest_date IS NULL, latest_date DESC, id",
  title: "title COLLATE NOCASE, id",
  // My list: new episodes first, then the latest.
  followed: "unheard_any DESC, latest_date IS NULL, latest_date DESC, id"
};

const like = (text) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

function followsOf(database, ids) {
  if (!ids.length) return new Map();
  const rows = database.prepare(`
    SELECT podcast_id, person, status, rating, comment, caught_up_at, ${UNHEARD} AS unheard
    FROM follows WHERE podcast_id IN (${ids.map(() => "?").join(", ")}) ORDER BY person
  `).all(...ids);
  const byPodcast = new Map();
  for (const row of rows) {
    const list = byPodcast.get(row.podcast_id) ?? [];
    list.push({
      person: row.person,
      status: row.status,
      rating: row.rating,
      comment: row.comment,
      tone: row.comment ? tone(row.comment) : null,
      caughtUpAt: row.caught_up_at,
      unheard: row.unheard,
      next: row.unheard > 0 ? nextEpisode(database, row.podcast_id, row.person) : null
    });
    byPodcast.set(row.podcast_id, list);
  }
  return byPodcast;
}

function genresOf(database, ids) {
  if (!ids.length) return new Map();
  const rows = database.prepare(`SELECT podcast_id, name FROM podcast_genres WHERE podcast_id IN (${ids.map(() => "?").join(", ")}) ORDER BY name`).all(...ids);
  const map = new Map();
  for (const { podcast_id: id, name } of rows) map.set(id, [...(map.get(id) ?? []), name]);
  return map;
}

const shape = (row, follows, genres) => ({
  id: row.id,
  title: row.title,
  author: row.author,
  artwork: Boolean(row.artwork),
  appleUrl: row.apple_url,
  explicit: Boolean(row.explicit),
  episodeCount: row.episode_count,
  latestDate: row.latest_date,
  language: row.language,
  chartRank: row.chart_rank,
  chartCountry: row.chart_country,
  genres: genres.get(row.id) ?? [],
  follows: follows.get(row.id) ?? []
});

// The podcasts of `ids`, in that order.
export function getPodcasts(database, ids) {
  if (!ids.length) return [];
  const rows = database.prepare(`SELECT * FROM podcasts WHERE id IN (${ids.map(() => "?").join(", ")})`).all(...ids);
  const follows = followsOf(database, ids);
  const genres = genresOf(database, ids);
  const byId = new Map(rows.map((row) => [row.id, shape(row, follows, genres)]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

export function getPodcast(database, id) {
  const row = database.prepare("SELECT * FROM podcasts WHERE id = ?").get(id);
  if (!row) return null;
  const podcast = shape(row, followsOf(database, [id]), genresOf(database, [id]));
  const heard = new Map(PEOPLE.map((person) => [person, database.prepare(`
    SELECT e.guid FROM episodes e JOIN follows f ON f.podcast_id = e.podcast_id AND f.person = ?
    WHERE e.podcast_id = ? AND ((f.caught_up_at IS NOT NULL AND e.published_at <= f.caught_up_at)
      OR EXISTS (SELECT 1 FROM listened l WHERE l.podcast_id = e.podcast_id AND l.person = f.person AND l.guid = e.guid))
  `).all(person, id).map(({ guid }) => guid)]).map(([person, guids]) => [person, new Set(guids)]));
  return {
    ...podcast,
    description: row.description,
    feedLoaded: Boolean(row.feed_at) && !row.feed_error,
    feedError: row.feed_error ? "The podcast's feed could not be read; its episodes may be out of date." : null,
    episodes: database.prepare(`
      SELECT guid, title, published_at AS publishedAt, duration_seconds AS durationSeconds, link, audio
      FROM episodes WHERE podcast_id = ? ORDER BY published_at IS NULL, published_at DESC, guid LIMIT 300
    `).all(id).map((e) => ({ ...e, heard: PEOPLE.filter((person) => heard.get(person).has(e.guid)) }))
  };
}

export function listPodcasts(database, { query = "", genre = null, followed = "any", progress = "any", list = "all", sort = "popular", page = 1, now = new Date() }) {
  const where = [];
  const values = [];
  if (query) {
    where.push("(title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\')");
    values.push(like(query), like(query));
  }
  if (genre) {
    where.push("id IN (SELECT podcast_id FROM podcast_genres WHERE name = ?)");
    values.push(genre);
  }
  if (list === "charts") where.push("chart_rank IS NOT NULL");
  if (list === "ca" || list === "fr") {
    where.push("chart_country = ?");
    values.push(list);
  }
  if (list === "fresh") {
    where.push("latest_date >= ?");
    values.push(new Date(now.getTime() - NEW_DAYS * 86400000).toISOString().slice(0, 10));
  }
  const [mode, person] = followed.split(":");
  if (mode === "by") {
    where.push("id IN (SELECT podcast_id FROM follows WHERE person = ?)");
    values.push(person);
  } else if (mode === "not") {
    where.push("id NOT IN (SELECT podcast_id FROM follows WHERE person = ?)");
    values.push(person);
  } else if (mode === "someone") where.push("id IN (SELECT podcast_id FROM follows)");
  else if (mode === "nobody") where.push("id NOT IN (SELECT podcast_id FROM follows)");
  else if (mode === "everyone") where.push(`id IN (SELECT podcast_id FROM follows GROUP BY podcast_id HAVING COUNT(*) = ${PEOPLE.length})`);
  // Progress of whoever's list is shown (both for "someone" and "everyone").
  const who = mode === "by" ? [person] : PEOPLE;
  const holes = who.map(() => "?").join(", ");
  if (progress === "new") {
    where.push(`id IN (SELECT podcast_id FROM follows WHERE person IN (${holes}) AND status <> 'stopped' AND ${UNHEARD} > 0)`);
    values.push(...who);
  } else if (progress !== "any") {
    where.push(`id IN (SELECT podcast_id FROM follows WHERE person IN (${holes}) AND status = ?)`);
    values.push(...who, progress);
  }
  const condition = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = database.prepare(`SELECT COUNT(*) AS count FROM podcasts ${condition}`).get(...values).count;
  const rows = database.prepare(`
    SELECT id, (SELECT COUNT(*) FROM follows WHERE podcast_id = podcasts.id AND status <> 'stopped' AND ${UNHEARD} > 0) > 0 AS unheard_any
    FROM podcasts ${condition} ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?
  `).all(...values, PER_PAGE, (page - 1) * PER_PAGE);
  return { total, page, pages: Math.max(1, Math.ceil(total / PER_PAGE)), podcasts: getPodcasts(database, rows.map(({ id }) => id)) };
}

// The genres with at least 3 podcasts, for the menu.
export function genreList(database) {
  return database.prepare(`
    SELECT name, COUNT(*) AS count FROM podcast_genres GROUP BY name HAVING COUNT(*) >= 3 ORDER BY name
  `).all();
}
