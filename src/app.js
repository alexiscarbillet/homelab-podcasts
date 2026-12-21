import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AppleError, createApple } from "./apple.js";
import { createArtwork, imageType } from "./artwork.js";
import { genreList, getPodcast, getPodcasts, listPodcasts, LISTS, PROGRESS, SORTS } from "./catalog.js";
import { createDatabase, defaultDatabasePath, getState, listPeople, PEOPLE, renamePerson, STATUSES } from "./database.js";
import { createFeeds } from "./feeds.js";
import { createFollows, FollowError, UNHEARD } from "./follows.js";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";
import { recommend } from "./recommend.js";
import { createSync, savePodcasts } from "./sync.js";

const MAX_BODY_BYTES = 16384;
const MAX_NAME_LENGTH = 40;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

const NOT_LINKED = "Your certificate is not linked to one of the two people: you can only look.";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }

    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      request.resume();
      rejectBody(new HttpError(413, "Request body is too large."));
      return;
    }

    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new HttpError(400, "Request body must contain valid JSON."));
      }
    });
    request.on("error", rejectBody);
  });
}

// The person is the name on their lab certificate (identity.js, homelab-docs app-identity.md).
// PEOPLE links certificates to the two people of the app ("alice,bob": alice is user1, bob user2).
// Each one changes their own list, episodes heard, rating, comment and name, the admin included.
// Anybody else only looks. Only the admin may start a catalogue update by hand.
function requireIdentity(request, env, action, pathname) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({ reason: "unauthenticated", action, path: pathname });
    throw new HttpError(401, "Open this page with your personal lab certificate.");
  }
  return identity;
}

function requireBrowserAction(request) {
  if (request.headers["x-podcasts-action"] !== "1") {
    throw new HttpError(403, "This action must be initiated from the Podcasts app.");
  }
}

function forbid(identity, action, pathname, message) {
  recordDenied({ reason: "forbidden", action, identity, path: pathname });
  throw new HttpError(403, message);
}

function choice(value, allowed, message) {
  if (!allowed.includes(value)) throw new HttpError(400, message);
  return value;
}

function listFilters(searchParams) {
  const genre = searchParams.get("genre") || null;
  if (genre !== null && genre.length > 80) throw new HttpError(400, "Choose a valid category.");
  const page = searchParams.get("page") ?? "1";
  if (!/^[1-9]\d{0,3}$/.test(page)) throw new HttpError(400, "Choose a valid page.");
  const perPerson = PEOPLE.flatMap((person) => [`by:${person}`, `not:${person}`]);
  return {
    genre,
    page: Number(page),
    followed: choice(searchParams.get("followed") ?? "any", ["any", "nobody", "someone", "everyone", ...perPerson],
      "Choose whose list."),
    progress: choice(searchParams.get("progress") ?? "any", PROGRESS, "Choose a valid progress."),
    list: choice(searchParams.get("list") ?? "all", LISTS, "Choose a valid list."),
    sort: choice(searchParams.get("sort") ?? "popular", Object.keys(SORTS), "Choose a valid order.")
  };
}

function searchText(value) {
  const query = typeof value === "string" ? value.trim() : "";
  if (query.length > 100) throw new HttpError(400, "The search text is too long.");
  return query;
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Cf}<>]/u.test(name)) {
    throw new HttpError(400, `Choose a name of 1 to ${MAX_NAME_LENGTH} characters, without < or >.`);
  }
  return name;
}

function reviewInput({ rating = null, comment = "" }) {
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
    throw new HttpError(400, "The rating goes from 1 to 5 stars.");
  }
  if (typeof comment !== "string" || comment.length > 2000) {
    throw new HttpError(400, "The comment can have up to 2000 characters.");
  }
  return { rating, comment: comment.trim() };
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function prometheusMetrics({ database, dbPath, apple, feeds, sync, artwork, recommendSeconds }) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const count = (sql, ...values) => database.prepare(sql).get(...values).count;
  const size = (path) => dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(path));
  const lastSuccess = Date.parse(getState(database, "last_success") ?? "") || 0;
  const lines = [];
  const metric = (name, type, help, samples) => {
    lines.push(`# HELP homelab_podcasts_${name} ${help}`, `# TYPE homelab_podcasts_${name} ${type}`);
    for (const [labels, value] of Array.isArray(samples) ? samples : [["", samples]]) {
      lines.push(`homelab_podcasts_${name}${labels} ${value}`);
    }
  };
  metric("db_up", "gauge", "Whether the SQLite database can answer a query.", 1);
  metric("db_size_bytes", "gauge", "Size of the SQLite database file.", size(dbPath));
  metric("db_wal_size_bytes", "gauge", "Size of the SQLite write-ahead log.", size(`${dbPath}-wal`));
  metric("db_query_duration_seconds", "gauge", "Duration of a simple SQLite health query.", queryDuration);
  metric("catalog_podcasts", "gauge", "Podcasts in the catalogue.", count("SELECT COUNT(*) AS count FROM podcasts"));
  metric("charted_podcasts", "gauge", "Podcasts in the charts the app reads, by country.", ["ca", "fr"].map((country) =>
    [`{country="${country}"}`, count("SELECT COUNT(*) AS count FROM podcasts WHERE chart_country = ?", country)]));
  metric("episodes", "gauge", "Episodes known, from the feeds read.", count("SELECT COUNT(*) AS count FROM episodes"));
  metric("feeds_pending", "gauge", "Feeds due to be read.", sync.feedsPending());
  metric("feeds_failing", "gauge", "Podcasts on a list whose feed could not be read the last time.",
    count("SELECT COUNT(*) AS count FROM podcasts WHERE feed_error IS NOT NULL AND id IN (SELECT podcast_id FROM follows)"));
  metric("followed_podcasts", "gauge", "Podcasts on the list of at least one person, by status.", STATUSES.map((status) =>
    [`{status="${status}"}`, count("SELECT COUNT(DISTINCT podcast_id) AS count FROM follows WHERE status = ?", status)]));
  metric("with_new_episodes", "gauge", "Podcasts with episodes that somebody listening to them has not heard.",
    count(`SELECT COUNT(DISTINCT podcast_id) AS count FROM follows WHERE status <> 'stopped' AND ${UNHEARD} > 0`));
  metric("ratings", "gauge", "Ratings given, by number of stars.", [1, 2, 3, 4, 5].map((stars) =>
    [`{stars="${stars}"}`, count("SELECT COUNT(*) AS count FROM follows WHERE rating = ?", stars)]));
  metric("sync_last_success_timestamp_seconds", "gauge", "Last complete chart update; 0 if never.", lastSuccess / 1000);
  metric("sync_running", "gauge", "Whether a chart update is running.", sync.status.running ? 1 : 0);
  metric("sync_failed", "gauge", "Whether the last chart update failed.", sync.status.error ? 1 : 0);
  metric("apple_requests_total", "counter", "Requests to Apple's directory, by result.",
    Object.entries(apple.requests).map(([result, value]) => [`{result="${result}"}`, value]));
  metric("feed_requests_total", "counter", "Feeds read, by result.",
    Object.entries(feeds.requests).map(([result, value]) => [`{result="${result}"}`, value]));
  metric("recommendation_duration_seconds", "gauge", "Duration of the last recommendation computed.", recommendSeconds);
  metric("artwork_cache_bytes", "gauge", "Size of the artwork cache.", artwork.bytes);
  return `${lines.join("\n")}\n${authzMetrics()}`;
}

function sendMetrics(response, body) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

const PODCAST = /^\/api\/podcasts\/(\d{1,12})$/;
const CHANGE = /^\/api\/podcasts\/(\d{1,12})\/(follow|next|review|catch-up|episodes)$/;
const METHODS = { follow: ["PUT", "DELETE"], next: ["POST"], review: ["PUT"], "catch-up": ["PUT"], episodes: ["PUT"] };

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  fetchImpl = fetch,
  clock = () => new Date(),
  apple = createApple({ fetchImpl }),
  feeds = createFeeds({ fetchImpl }),
  artworkDirectory = env.ARTWORK_CACHE_DIR || join(dirname(resolve(dbPath)), "artwork"),
  syncOptions = {}
} = {}) {
  const usernames = [...userList(env.PEOPLE)];
  const database = createDatabase(dbPath);
  const follows = createFollows(database);
  const artwork = createArtwork({ directory: artworkDirectory, apple });
  const sync = createSync({ database, apple, feeds, clock, ...syncOptions });
  const separateMetrics = Boolean(env.METRICS_PORT);
  let recommendSeconds = 0;

  const personOf = (identity) => PEOPLE[usernames.indexOf(identity.user)] ?? null;
  const exists = (id) => Boolean(database.prepare("SELECT 1 FROM podcasts WHERE id = ?").get(id));

  // Episodes not read yet (a podcast found by a search): wait a moment for its feed.
  async function waitForFeed(id) {
    const row = database.prepare("SELECT feed_at FROM podcasts WHERE id = ?").get(id);
    if (row?.feed_at !== null) return;
    await Promise.race([
      sync.fetchFeed(id).catch(() => {}),
      new Promise((resolveWait) => setTimeout(resolveWait, 6000).unref())
    ]);
  }

  function sendPodcast(response, id) {
    const podcast = getPodcast(database, id);
    if (!podcast) throw new HttpError(404, "Podcast not found.");
    sendJson(response, 200, { podcast });
  }

  async function sendArtwork(response, id) {
    // Only the artwork of a podcast of the catalogue: this is not an open proxy.
    const url = database.prepare("SELECT artwork FROM podcasts WHERE id = ?").get(id)?.artwork;
    if (!url) throw new HttpError(404, "Not found.");
    const body = await artwork.get(url);
    response.writeHead(200, {
      "Content-Type": imageType(body),
      "Content-Length": body.length,
      "Cache-Control": "private, max-age=604800",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(body);
  }

  async function changeFollow(request, response, identity, { id, part, pathname }) {
    requireBrowserAction(request);
    const me = personOf(identity);
    if (!me) forbid(identity, "follow.write", pathname, NOT_LINKED);
    if (!exists(id)) throw new HttpError(404, "Podcast not found.");
    const at = clock().toISOString();
    if (request.method === "DELETE") {
      follows.remove(id, me);
    } else if (part === "next") {
      follows.next(id, me, at);
    } else {
      const body = (await readJson(request)) ?? {};
      if (part === "follow") {
        await waitForFeed(id);
        follows.follow(id, me, body, at);
      }
      if (part === "review") follows.review(id, me, reviewInput(body), at);
      if (part === "catch-up") follows.catchUp(id, me, body.from, at);
      if (part === "episodes") follows.listen(id, me, body.guid, body.heard, at);
    }
    return sendPodcast(response, id);
  }

  function changeDismissal(request, response, identity, id, pathname) {
    requireBrowserAction(request);
    const me = personOf(identity);
    if (!me) forbid(identity, "dismissal.write", pathname, NOT_LINKED);
    if (!exists(id)) throw new HttpError(404, "Podcast not found.");
    if (request.method === "PUT") {
      database.prepare("INSERT OR IGNORE INTO dismissals (podcast_id, person, created_at) VALUES (?, ?, ?)").run(id, me, clock().toISOString());
    } else {
      database.prepare("DELETE FROM dismissals WHERE podcast_id = ? AND person = ?").run(id, me);
    }
    return sendJson(response, 200, { dismissed: dismissedBy(me).length });
  }

  const dismissedBy = (person) => database.prepare(`
    SELECT podcast_id AS id FROM dismissals WHERE person = ? ORDER BY created_at DESC, podcast_id
  `).all(person).map(({ id }) => id);

  async function handleApi(request, response, url, identity) {
    const { pathname, searchParams } = url;
    const route = `${request.method} ${pathname}`;

    if (route === "GET /api/me") {
      return sendJson(response, 200, {
        user: { username: identity.user, role: identity.role, person: personOf(identity) },
        people: listPeople(database),
        genres: genreList(database),
        catalog: {
          podcasts: database.prepare("SELECT COUNT(*) AS count FROM podcasts").get().count,
          lastSync: getState(database, "last_success"),
          syncing: sync.status.running,
          error: sync.status.error,
          feedsPending: sync.feedsPending()
        }
      });
    }
    if (route === "GET /api/podcasts") {
      const filters = { ...listFilters(searchParams), query: searchText(searchParams.get("q")) };
      return sendJson(response, 200, listPodcasts(database, { ...filters, now: clock() }));
    }
    if (route === "GET /api/recommendations") {
      const { genre } = listFilters(searchParams);
      const audience = choice(searchParams.get("for") ?? personOf(identity) ?? "everyone", ["everyone", ...PEOPLE], "Choose who it is for.");
      const people = audience === "everyone" ? PEOPLE : [audience];
      const start = performance.now();
      const results = recommend(database, { people, genre, now: clock() });
      recommendSeconds = (performance.now() - start) / 1000;
      const podcasts = getPodcasts(database, results.map(({ id }) => id));
      const basedOn = database.prepare(`SELECT COUNT(*) AS count FROM follows WHERE person IN (${people.map(() => "?").join(", ")})`).get(...people).count;
      return sendJson(response, 200, {
        basedOn,
        dismissed: personOf(identity) ? dismissedBy(personOf(identity)).length : 0,
        podcasts: podcasts.map((podcast, index) => ({ ...podcast, reasons: results[index].reasons }))
      });
    }
    if (route === "GET /api/dismissals") {
      const me = personOf(identity);
      return sendJson(response, 200, { podcasts: me ? getPodcasts(database, dismissedBy(me)) : [] });
    }
    if (route === "POST /api/search") {
      // Any podcast in Apple's directory, for those the catalogue does not have yet.
      requireBrowserAction(request);
      const query = searchText((await readJson(request))?.query);
      if (!query) throw new HttpError(400, "Type a title to search for.");
      const ids = savePodcasts(database, await apple.search(query), clock());
      return sendJson(response, 200, { podcasts: getPodcasts(database, ids) });
    }
    if (route === "POST /api/sync") {
      requireBrowserAction(request);
      if (identity.role !== "admin") forbid(identity, "catalog.sync", pathname, "Only the admin can update the catalogue by hand.");
      return sendJson(response, 202, { started: sync.start() });
    }

    const person = pathname.match(/^\/api\/people\/(user[12])$/);
    if (person && request.method === "PUT") {
      requireBrowserAction(request);
      if (person[1] !== personOf(identity)) forbid(identity, "person.rename", pathname, "You can only change your own name.");
      renamePerson(database, person[1], nameInput((await readJson(request))?.name));
      return sendJson(response, 200, { people: listPeople(database) });
    }

    const one = pathname.match(PODCAST);
    if (one && request.method === "GET") {
      const id = Number(one[1]);
      if (!exists(id)) throw new HttpError(404, "Podcast not found.");
      await waitForFeed(id);
      return sendPodcast(response, id);
    }
    const change = pathname.match(CHANGE);
    if (change && METHODS[change[2]].includes(request.method)) {
      return changeFollow(request, response, identity, { id: Number(change[1]), part: change[2], pathname });
    }
    const dismissal = pathname.match(/^\/api\/podcasts\/(\d{1,12})\/dismissal$/);
    if (dismissal && ["PUT", "DELETE"].includes(request.method)) {
      return changeDismissal(request, response, identity, Number(dismissal[1]), pathname);
    }
    return sendJson(response, 404, { error: "Not found." });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics") {
        if (separateMetrics) return sendJson(response, 404, { error: "Not found." });
        return sendMetrics(response, server.metrics());
      }
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        const action = pathname === "/api/me" ? "me.read" : pathname === "/api/sync" ? "catalog.sync" : "podcasts.api";
        const identity = requireIdentity(request, env, action, pathname);
        return await handleApi(request, response, url, identity);
      }
      const art = pathname.match(/^\/artwork\/(\d{1,12})$/);
      if (request.method === "GET" && art) {
        // The page loads images without the API's checks; they need a certificate all the same.
        requireIdentity(request, env, "artwork.read", pathname);
        return await sendArtwork(response, Number(art[1]));
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) return;
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof AppleError) {
        return sendJson(response, error.kind === "not_found" ? 404 : 503, { error: error.message });
      }
      if (error instanceof FollowError) return sendJson(response, error.status, { error: error.message });
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) logError("request_failed", error, request);
      sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
    }
  });

  server.on("listening", () => sync.schedule());
  server.on("close", () => {
    sync.stop();
    apple.close();
    feeds.close();
    database.close();
  });
  server.metrics = () => prometheusMetrics({ database, dbPath, apple, feeds, sync, artwork, recommendSeconds });
  server.sync = sync;
  server.database = database;
  return server;
}

// /metrics alone, on METRICS_PORT: only vmagent and the host may reach it (homelab-app chart).
export function createMetricsServer(app) {
  return createServer((request, response) => {
    try {
      const { pathname } = new URL(request.url, "http://localhost");
      if (request.method === "GET" && pathname === "/metrics") return sendMetrics(response, app.metrics());
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      if (!response.headersSent) sendJson(response, 500, { error: "Internal server error." });
    }
  });
}
