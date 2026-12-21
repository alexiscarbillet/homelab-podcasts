// Where each person is in a podcast. Podcasts are not listened to in order like series: an
// episode counts as heard when it was published before the person's caught_up_at, or marked one
// by one. Everything here changes the person's own rows only.

import { transaction } from "./database.js";

// Episodes not heard yet by the person of a `follows` row (needs `follows` in the query).
export const UNHEARD = `(SELECT COUNT(*) FROM episodes e WHERE e.podcast_id = follows.podcast_id
  AND (follows.caught_up_at IS NULL OR e.published_at > follows.caught_up_at)
  AND NOT EXISTS (SELECT 1 FROM listened l WHERE l.podcast_id = e.podcast_id AND l.person = follows.person AND l.guid = e.guid))`;

export class FollowError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The oldest episode the person has not heard, or null.
export function nextEpisode(database, id, person) {
  const follow = database.prepare("SELECT caught_up_at FROM follows WHERE podcast_id = ? AND person = ?").get(id, person);
  if (!follow) return null;
  return database.prepare(`
    SELECT guid, title, published_at AS publishedAt FROM episodes e
    WHERE podcast_id = ? AND (? IS NULL OR published_at > ?)
      AND NOT EXISTS (SELECT 1 FROM listened l WHERE l.podcast_id = e.podcast_id AND l.person = ? AND l.guid = e.guid)
    ORDER BY published_at IS NULL, published_at, guid LIMIT 1
  `).get(id, follow.caught_up_at, follow.caught_up_at, person) ?? null;
}

export function createFollows(database) {
  const find = database.prepare("SELECT * FROM follows WHERE podcast_id = ? AND person = ?");
  const required = (id, person) => {
    const row = find.get(id, person);
    if (!row) throw new FollowError(409, "Put the podcast on your list first.");
    return row;
  };
  const touch = database.prepare("UPDATE follows SET updated_at = ? WHERE podcast_id = ? AND person = ?");
  const clearListened = database.prepare("DELETE FROM listened WHERE podcast_id = ? AND person = ?");

  return {
    // A new podcast on the list starts at its latest episode (the one to listen to first); the
    // dialog offers "from the first episode" and "nothing to catch up".
    follow(id, person, { status }, at) {
      if (!["listening", "finished", "stopped"].includes(status)) throw new FollowError(400, "Choose listening, finished or stopped.");
      const row = find.get(id, person);
      if (row) {
        database.prepare("UPDATE follows SET status = ?, updated_at = ? WHERE podcast_id = ? AND person = ?").run(status, at, id, person);
        return;
      }
      const latest = database.prepare(`
        SELECT published_at FROM episodes WHERE podcast_id = ? AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1 OFFSET 1
      `).get(id)?.published_at ?? at;
      database.prepare(`
        INSERT INTO follows (podcast_id, person, status, caught_up_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, person, status, status === "listening" ? latest : at, at, at);
    },

    // "from": "start" (every episode to hear) or "now" (nothing left to hear).
    catchUp(id, person, from, at) {
      if (!["start", "now"].includes(from)) throw new FollowError(400, "Choose start or now.");
      required(id, person);
      transaction(database, () => {
        database.prepare("UPDATE follows SET caught_up_at = ?, updated_at = ? WHERE podcast_id = ? AND person = ?")
          .run(from === "start" ? null : at, at, id, person);
        clearListened.run(id, person);
      });
    },

    listen(id, person, guid, heard, at) {
      required(id, person);
      if (typeof guid !== "string" || !database.prepare("SELECT 1 FROM episodes WHERE podcast_id = ? AND guid = ?").get(id, guid)) {
        throw new FollowError(404, "Episode not found.");
      }
      if (typeof heard !== "boolean") throw new FollowError(400, "Say whether it was heard.");
      transaction(database, () => {
        if (heard) database.prepare("INSERT OR IGNORE INTO listened (podcast_id, person, guid, at) VALUES (?, ?, ?, ?)").run(id, person, guid, at);
        else database.prepare("DELETE FROM listened WHERE podcast_id = ? AND person = ? AND guid = ?").run(id, person, guid);
        touch.run(at, id, person);
      });
    },

    next(id, person, at) {
      const row = required(id, person);
      const episode = nextEpisode(database, id, person);
      if (!episode) throw new FollowError(409, "Every episode is heard.");
      transaction(database, () => {
        database.prepare("INSERT OR IGNORE INTO listened (podcast_id, person, guid, at) VALUES (?, ?, ?, ?)").run(id, person, episode.guid, at);
        if (row.status === "stopped") database.prepare("UPDATE follows SET status = 'listening' WHERE podcast_id = ? AND person = ?").run(id, person);
        touch.run(at, id, person);
      });
    },

    review(id, person, { rating, comment }, at) {
      required(id, person);
      database.prepare("UPDATE follows SET rating = ?, comment = ?, updated_at = ? WHERE podcast_id = ? AND person = ?")
        .run(rating, comment, at, id, person);
    },

    remove(id, person) {
      transaction(database, () => {
        clearListened.run(id, person);
        database.prepare("DELETE FROM follows WHERE podcast_id = ? AND person = ?").run(id, person);
      });
    }
  };
}
