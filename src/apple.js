// Apple's public podcast directory, without an account or a key:
// - search: https://itunes.apple.com/search?media=podcast&entity=podcast&term=...
// - lookup: https://itunes.apple.com/lookup?id=1,2,3 (feed address, genres, artwork, episode count)
// - charts: https://itunes.apple.com/<country>/rss/toppodcasts/limit=<n>[/genre=<id>]/json
// Requests go out one at a time with a pause: Apple asks for about 20 a minute at most.
// Episodes do not come from Apple but from each podcast's own feed (feeds.js).

import { setTimeout as delay } from "node:timers/promises";

const SEARCH = "https://itunes.apple.com/search";
const LOOKUP = "https://itunes.apple.com/lookup";
const CHARTS = "https://itunes.apple.com";
const MAX_ARTWORK_BYTES = 3 * 1024 * 1024;
// Artwork comes only from Apple's image servers (this is not an open proxy).
const ARTWORK_HOST = /^is\d{1,2}-ssl\.mzstatic\.com$/;

// Apple's podcast genres the charts are read for (ids from Apple's genre list).
export const GENRES = [
  [1301, "Arts"], [1321, "Business"], [1303, "Comedy"], [1304, "Education"], [1483, "Fiction"],
  [1512, "Health & Fitness"], [1487, "History"], [1305, "Kids & Family"], [1502, "Leisure"],
  [1310, "Music"], [1489, "News"], [1314, "Religion & Spirituality"], [1533, "Science"],
  [1324, "Society & Culture"], [1545, "Sports"], [1309, "TV & Film"], [1318, "Technology"], [1488, "True Crime"]
];

// kind: "not_found", "unavailable" (network, 403/429, 5xx, bad answer).
export class AppleError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export function artworkAllowed(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && ARTWORK_HOST.test(parsed.hostname);
  } catch {
    return false;
  }
}

// One podcast of a lookup or a search, as the app stores it.
export function fromApple(result) {
  const artwork = result.artworkUrl600 ?? result.artworkUrl100 ?? null;
  return {
    id: result.collectionId,
    title: String(result.collectionName ?? result.trackName ?? "").trim(),
    author: String(result.artistName ?? "").trim(),
    feedUrl: typeof result.feedUrl === "string" && /^https?:\/\//.test(result.feedUrl) ? result.feedUrl : null,
    artwork: artwork && artworkAllowed(artwork) ? artwork : null,
    appleUrl: typeof result.collectionViewUrl === "string" ? result.collectionViewUrl.replace(/\?.*$/, "") : null,
    explicit: result.collectionExplicitness === "explicit" ? 1 : 0,
    episodeCount: Number.isInteger(result.trackCount) ? result.trackCount : 0,
    latestDate: typeof result.releaseDate === "string" ? result.releaseDate.slice(0, 10) : null,
    genres: (result.genres ?? []).filter((name) => typeof name === "string" && name !== "Podcasts")
  };
}

export function createApple({ fetchImpl = fetch, pauseMs = 3000, retryMs = 5000 } = {}) {
  const requests = { ok: 0, error: 0 };
  let queue = Promise.resolve();
  const closing = new AbortController();
  const sleep = (ms) => delay(ms, undefined, { signal: closing.signal });
  const signal = () => AbortSignal.any([closing.signal, AbortSignal.timeout(20000)]);

  async function request(url) {
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(url, { headers: { Accept: "application/json" }, redirect: "follow", signal: signal() });
      } catch (error) {
        if (attempt < 3 && !closing.signal.aborted) {
          await sleep(retryMs * attempt);
          continue;
        }
        throw new AppleError("unavailable", `Apple did not answer: ${error.message}`);
      }
      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw new AppleError("unavailable", "Apple sent an answer that is not JSON.");
        }
      }
      await response.body?.cancel();
      if (response.status === 404) throw new AppleError("not_found", "Apple does not know this podcast.");
      if ((response.status === 403 || response.status === 429 || response.status >= 500) && attempt < 3) {
        await sleep(retryMs * attempt * 2);
        continue;
      }
      throw new AppleError("unavailable", `Apple returned HTTP ${response.status}.`);
    }
  }

  function queued(url) {
    const result = queue.then(() => request(url));
    queue = result.then(
      () => { requests.ok += 1; return sleep(pauseMs); },
      () => { requests.error += 1; return sleep(pauseMs); }
    ).catch(() => {});
    return result;
  }

  return {
    requests,
    close() {
      closing.abort();
    },
    async search(term, country = "ca") {
      const url = new URL(SEARCH);
      for (const [key, value] of Object.entries({ media: "podcast", entity: "podcast", term, country, limit: 30 })) {
        url.searchParams.set(key, String(value));
      }
      const data = await queued(url);
      return (data.results ?? []).filter((r) => r.kind === "podcast" && Number.isInteger(r.collectionId)).map(fromApple);
    },
    // Up to 150 ids at a time.
    async lookup(ids) {
      const url = new URL(LOOKUP);
      url.searchParams.set("id", ids.join(","));
      url.searchParams.set("entity", "podcast");
      const data = await queued(url);
      return (data.results ?? []).filter((r) => r.kind === "podcast" && Number.isInteger(r.collectionId)).map(fromApple);
    },
    // [{ id, rank }] of a chart, best first.
    async chart(country, { genre = null, limit = 100 } = {}) {
      const url = `${CHARTS}/${country}/rss/toppodcasts/limit=${limit}${genre ? `/genre=${genre}` : ""}/json`;
      const data = await queued(url);
      const entries = data.feed?.entry ?? [];
      return (Array.isArray(entries) ? entries : [entries])
        .map((entry, index) => ({ id: Number(entry.id?.attributes?.["im:id"]), rank: index + 1 }))
        .filter(({ id }) => Number.isInteger(id) && id > 0);
    },
    async artwork(url) {
      if (!artworkAllowed(url)) throw new AppleError("not_found", "Not an Apple artwork address.");
      let response;
      try {
        response = await fetchImpl(url, { redirect: "error", signal: signal() });
      } catch (error) {
        throw new AppleError("unavailable", `The artwork could not be loaded: ${error.message}`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new AppleError(response.status === 404 ? "not_found" : "unavailable", `Artwork: HTTP ${response.status}.`);
      }
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length === 0 || body.length > MAX_ARTWORK_BYTES) {
        throw new AppleError("unavailable", "The artwork has an unexpected size.");
      }
      return { body, type: response.headers.get("content-type")?.startsWith("image/png") ? "image/png" : "image/jpeg" };
    }
  };
}
