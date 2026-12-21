import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "podcasts.sqlite");
}

export const PEOPLE = ["user1", "user2"];
export const STATUSES = ["listening", "finished", "stopped"];

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- What Apple's directory says of a podcast (id = Apple's collectionId), and what its own RSS
    -- feed adds (language, description, episodes). chart_rank: its best place in the charts the
    -- app reads (1 = top), NULL when it is in none of them any more.
    CREATE TABLE IF NOT EXISTS podcasts (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      feed_url TEXT,
      artwork TEXT,
      apple_url TEXT,
      explicit INTEGER NOT NULL DEFAULT 0 CHECK (explicit IN (0, 1)),
      episode_count INTEGER NOT NULL DEFAULT 0,
      latest_date TEXT,
      language TEXT,
      description TEXT NOT NULL DEFAULT '',
      chart_rank INTEGER,
      chart_country TEXT,
      updated_at TEXT NOT NULL,
      feed_at TEXT,
      feed_error TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS podcast_genres (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      PRIMARY KEY (podcast_id, name)
    ) STRICT, WITHOUT ROWID;

    -- Keywords and categories of the feed, for the suggestions.
    CREATE TABLE IF NOT EXISTS podcast_features (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('keyword', 'category')),
      name TEXT NOT NULL,
      PRIMARY KEY (podcast_id, kind, name)
    ) STRICT, WITHOUT ROWID;

    -- The latest episodes of a feed (at most 300 each), replaced when the feed is read again.
    CREATE TABLE IF NOT EXISTS episodes (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      guid TEXT NOT NULL,
      title TEXT NOT NULL,
      published_at TEXT,
      duration_seconds INTEGER,
      link TEXT,
      audio TEXT,
      PRIMARY KEY (podcast_id, guid)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO people (id, name) VALUES ('user1', 'User 1'), ('user2', 'User 2');

    -- The household's own data: one row per person and podcast. caught_up_at: every episode
    -- published until then counts as heard (NULL: none of them, from the first episode on).
    CREATE TABLE IF NOT EXISTS follows (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id),
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      status TEXT NOT NULL CHECK (status IN ('listening', 'finished', 'stopped')),
      caught_up_at TEXT,
      rating INTEGER CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (podcast_id, person)
    ) STRICT;

    -- Episodes heard one by one, after caught_up_at.
    CREATE TABLE IF NOT EXISTS listened (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id),
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      guid TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (podcast_id, person, guid)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS dismissals (
      podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (podcast_id, person)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS podcasts_rank_idx ON podcasts(chart_rank);
    CREATE INDEX IF NOT EXISTS podcasts_latest_idx ON podcasts(latest_date);
    CREATE INDEX IF NOT EXISTS podcast_genres_name_idx ON podcast_genres(name);
    CREATE INDEX IF NOT EXISTS podcast_features_name_idx ON podcast_features(kind, name);
    CREATE INDEX IF NOT EXISTS episodes_date_idx ON episodes(podcast_id, published_at);
    CREATE INDEX IF NOT EXISTS follows_person_idx ON follows(person);
  `);
  return database;
}

export function transaction(database, work) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getState(database, key) {
  return database.prepare("SELECT value FROM sync_state WHERE key = ?").get(key)?.value ?? null;
}

export function setState(database, key, value) {
  database.prepare(`
    INSERT INTO sync_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function listPeople(database) {
  return database.prepare("SELECT id, name FROM people ORDER BY id").all();
}

export function renamePerson(database, id, name) {
  database.prepare("UPDATE people SET name = ? WHERE id = ?").run(name, id);
}
