// Keeps the catalogue up to date:
//   1. once a day, Apple's charts: the top 200 in Canada, the top 50 of each genre in Canada and
//      the top 100 in France (about 20 requests), then the details of those podcasts (lookup);
//   2. then each podcast's own feed: every day for the podcasts somebody has on their list, so
//      that new episodes show up, and once a month for the others (their language and keywords
//      count in the suggestions), a few at a time.
// A chart that fails keeps the previous ranks. Podcasts that left the charts and that nobody has
// on a list are forgotten after 60 days.

import { GENRES } from "./apple.js";
import { getState, setState, transaction } from "./database.js";

const DAY = 86400000;
const SYNC_EVERY = DAY;
const RETRY_AFTER = 3600000;
const FOLLOWED_FEED_AGE = 20 * 3600000;
const OTHER_FEED_AGE = 30 * DAY;
const FORGET_AFTER = 60 * DAY;
const LOOKUP_BATCH = 150;
export const NEW_DAYS = 7;

export const CHARTS = [
  { country: "ca", limit: 200 },
  { country: "fr", limit: 100 },
  ...GENRES.map(([genre]) => ({ country: "ca", genre, limit: 50 }))
];

export function savePodcasts(database, podcasts, now) {
  const at = now.toISOString();
  const upsert = database.prepare(`
    INSERT INTO podcasts (id, title, author, feed_url, artwork, apple_url, explicit, episode_count, latest_date, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, feed_url = excluded.feed_url,
      artwork = excluded.artwork, apple_url = excluded.apple_url, explicit = excluded.explicit,
      episode_count = excluded.episode_count,
      latest_date = NULLIF(MAX(COALESCE(excluded.latest_date, ''), COALESCE(podcasts.latest_date, '')), ''),
      updated_at = excluded.updated_at
  `);
  const clearGenres = database.prepare("DELETE FROM podcast_genres WHERE podcast_id = ?");
  const genre = database.prepare("INSERT OR IGNORE INTO podcast_genres (podcast_id, name) VALUES (?, ?)");
  const ids = [];
  transaction(database, () => {
    for (const p of podcasts) {
      if (!Number.isSafeInteger(p.id) || p.id <= 0 || !p.title) continue;
      upsert.run(p.id, p.title, p.author, p.feedUrl, p.artwork, p.appleUrl, p.explicit, p.episodeCount, p.latestDate, at);
      clearGenres.run(p.id);
      for (const name of p.genres) genre.run(p.id, name);
      ids.push(p.id);
    }
  });
  return ids;
}

export function saveFeed(database, id, feed, now) {
  const at = now.toISOString();
  transaction(database, () => {
    const newest = feed.episodes.find((e) => e.publishedAt)?.publishedAt.slice(0, 10) ?? null;
    database.prepare(`
      UPDATE podcasts SET language = COALESCE(?, language), description = CASE WHEN ? <> '' THEN ? ELSE description END,
        latest_date = NULLIF(MAX(COALESCE(?, ''), COALESCE(latest_date, '')), ''), feed_at = ?, feed_error = NULL WHERE id = ?
    `).run(feed.language, feed.description, feed.description, newest, at, id);
    database.prepare("DELETE FROM podcast_features WHERE podcast_id = ?").run(id);
    const feature = database.prepare("INSERT OR IGNORE INTO podcast_features (podcast_id, kind, name) VALUES (?, ?, ?)");
    for (const name of feed.keywords) feature.run(id, "keyword", name);
    for (const name of feed.categories) feature.run(id, "category", name);
    database.prepare("DELETE FROM episodes WHERE podcast_id = ?").run(id);
    const episode = database.prepare(`
      INSERT OR IGNORE INTO episodes (podcast_id, guid, title, published_at, duration_seconds, link, audio)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const e of feed.episodes) episode.run(id, e.guid, e.title, e.publishedAt, e.durationSeconds, e.link, e.audio);
  });
}

export function createSync({ database, apple, feeds, clock = () => new Date(), feedPauseMs = 2000, log = console.log }) {
  const status = { running: false, error: null, feeds: false };
  let current = null;
  let timer = null;
  let stopped = false;
  let lastAttempt = 0;
  const event = (level, name, fields = {}) => log(JSON.stringify({ level, event: name, ...fields }));
  const pause = () => new Promise((resolve) => setTimeout(resolve, feedPauseMs));

  async function syncCharts() {
    const ranks = new Map(); // id -> { rank, country }
    let read = 0;
    for (const chart of CHARTS) {
      if (stopped) return;
      try {
        for (const { id, rank } of await apple.chart(chart.country, chart)) {
          // A genre chart counts as a lower place than the same rank overall.
          const place = chart.genre ? rank * 4 : rank;
          const known = ranks.get(id);
          if (!known || place < known.rank) ranks.set(id, { rank: place, country: chart.country });
        }
        read += 1;
      } catch (error) {
        event("warn", "chart_failed", { country: chart.country, genre: chart.genre ?? null, message: error.message });
      }
    }
    if (read === 0) throw new Error("No chart could be read.");
    const ids = [...ranks.keys()];
    for (let start = 0; start < ids.length && !stopped; start += LOOKUP_BATCH) {
      savePodcasts(database, await apple.lookup(ids.slice(start, start + LOOKUP_BATCH)), clock());
    }
    if (stopped) return;
    transaction(database, () => {
      database.prepare("UPDATE podcasts SET chart_rank = NULL, chart_country = NULL").run();
      const rank = database.prepare("UPDATE podcasts SET chart_rank = ?, chart_country = ? WHERE id = ?");
      for (const [id, { rank: place, country }] of ranks) rank.run(place, country, id);
      // Podcasts out of the charts for long, that nobody has on a list or dismissed.
      database.prepare(`
        DELETE FROM podcasts WHERE chart_rank IS NULL AND updated_at < ?
          AND id NOT IN (SELECT podcast_id FROM follows) AND id NOT IN (SELECT podcast_id FROM listened)
          AND id NOT IN (SELECT podcast_id FROM dismissals)
      `).run(new Date(clock().getTime() - FORGET_AFTER).toISOString());
    });
    setState(database, "last_success", clock().toISOString());
    event("info", "charts_read", { charts: read, podcasts: ranks.size });
  }

  // Feeds due: of followed podcasts and failed feeds after 20 hours, of the others after 30 days.
  const DUE = `feed_url IS NOT NULL AND (feed_at IS NULL OR feed_at < CASE
    WHEN feed_error IS NOT NULL OR id IN (SELECT podcast_id FROM follows) THEN ? ELSE ? END)`;
  const ages = () => {
    const now = clock().getTime();
    return [new Date(now - FOLLOWED_FEED_AGE).toISOString(), new Date(now - OTHER_FEED_AGE).toISOString()];
  };

  function feedsPending() {
    return database.prepare(`SELECT COUNT(*) AS count FROM podcasts WHERE ${DUE}`).get(...ages()).count;
  }

  async function fetchFeed(id) {
    const row = database.prepare("SELECT feed_url FROM podcasts WHERE id = ?").get(id);
    if (!row?.feed_url) return false;
    try {
      const feed = await feeds.read(row.feed_url);
      saveFeed(database, id, feed, clock());
      if (feed.truncated) event("info", "feed_truncated", { podcast: id, episodes: feed.episodes.length });
      return true;
    } catch (error) {
      if (stopped) return false;
      database.prepare("UPDATE podcasts SET feed_at = ?, feed_error = ? WHERE id = ?")
        .run(clock().toISOString(), error.message.slice(0, 300), id);
      event("warn", "feed_failed", { podcast: id, message: error.message });
      return false;
    }
  }

  async function syncFeeds() {
    status.feeds = true;
    try {
      const next = database.prepare(`
        SELECT id FROM podcasts WHERE ${DUE}
        ORDER BY id IN (SELECT podcast_id FROM follows) DESC, COALESCE(chart_rank, 100000) LIMIT 50
      `);
      for (let batch = next.all(...ages()); batch.length && !stopped; batch = next.all(...ages())) {
        for (const { id } of batch) {
          if (stopped) return;
          await fetchFeed(id);
          await pause();
        }
      }
    } finally {
      status.feeds = false;
    }
  }

  async function run() {
    status.running = true;
    lastAttempt = clock().getTime();
    const started = Date.now();
    event("info", "sync_started");
    try {
      await syncCharts();
      if (stopped) return;
      status.error = null;
      event("info", "sync_finished", { seconds: Math.round((Date.now() - started) / 1000) });
    } catch (error) {
      if (stopped) return;
      status.error = "failed";
      event("error", "sync_failed", { message: error.message });
    } finally {
      status.running = false;
    }
  }

  async function runAll() {
    await run();
    if (stopped) return;
    try {
      await syncFeeds();
    } catch (error) {
      if (!stopped) event("error", "feeds_failed", { message: error.message });
    }
  }

  function start() {
    if (current || stopped) return false;
    current = runAll().finally(() => { current = null; });
    return true;
  }

  function tick() {
    if (current || stopped) return;
    const now = clock().getTime();
    const last = Date.parse(getState(database, "last_success") ?? "") || 0;
    if (now - last >= SYNC_EVERY && now - lastAttempt >= RETRY_AFTER) start();
    else if (feedsPending() > 0) {
      current = syncFeeds()
        .catch((error) => { if (!stopped) event("error", "feeds_failed", { message: error.message }); })
        .finally(() => { current = null; });
    }
  }

  return {
    status,
    feedsPending,
    fetchFeed,
    start,
    idle: () => current ?? Promise.resolve(),
    schedule(everyMs = 900000) {
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}
