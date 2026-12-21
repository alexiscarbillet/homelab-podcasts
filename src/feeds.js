// Each podcast's own RSS feed: its language, description, categories, keywords and episodes.
// The address comes from Apple's directory, never from a person. Still, the app only fetches
// public addresses: no private, loopback or link-local IP, and no lab name, also after a redirect.
// A tolerant reader with regular expressions, no XML library: feeds are often not valid XML.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_FEED_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 5;
export const MAX_EPISODES = 300;

export class FeedError extends Error {}

const PRIVATE_V4 = [
  [0x0a000000, 8], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12], [0xc0a80000, 16],
  [0x64400000, 10], [0x00000000, 8], [0xe0000000, 4], [0xf0000000, 4]
];

export function privateAddress(address) {
  if (isIP(address) === 4) {
    const value = address.split(".").reduce((sum, part) => (sum << 8) + Number(part), 0) >>> 0;
    return PRIVATE_V4.some(([base, bits]) => (value >>> (32 - bits)) === (base >>> (32 - bits)));
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return privateAddress(lower.slice(7));
  return lower === "::1" || lower === "::" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

async function checkUrl(url, resolve) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new FeedError("The feed address is not valid.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new FeedError("The feed address is not http or https.");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /\.(internal|local|lan|home|localhost)$/.test(host)) throw new FeedError("The feed address is not public.");
  const addresses = isIP(host) ? [host] : (await resolve(host).catch(() => [])).map((a) => a.address ?? a);
  if (addresses.length === 0) throw new FeedError("The feed's host name does not resolve.");
  if (addresses.some(privateAddress)) throw new FeedError("The feed address is not public.");
  return parsed;
}

// A long-running podcast's feed can pass 15 MB. Feeds list the newest episodes first, so only the
// beginning is kept: the download stops there, and parseFeed reads the episodes that are complete.
async function readLimited(response, maxBytes) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  if (!response.body) return { text: "", truncated };
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    size += value.length;
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

export function createFeeds({ fetchImpl = fetch, resolve = (host) => lookup(host, { all: true }), maxBytes = MAX_FEED_BYTES } = {}) {
  const requests = { ok: 0, truncated: 0, error: 0 };
  const closing = new AbortController();

  async function fetchText(url) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const parsed = await checkUrl(current, resolve);
      let response;
      try {
        response = await fetchImpl(parsed, {
          headers: { Accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.5", "User-Agent": "homelab-podcasts/1.0" },
          redirect: "manual",
          signal: AbortSignal.any([closing.signal, AbortSignal.timeout(30000)])
        });
      } catch (error) {
        throw new FeedError(`The feed did not answer: ${error.message}`);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location) throw new FeedError("The feed redirects nowhere.");
        current = new URL(location, parsed).href;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new FeedError(`The feed returned HTTP ${response.status}.`);
      }
      return readLimited(response, maxBytes);
    }
    throw new FeedError("The feed redirects too many times.");
  }

  return {
    requests,
    close() {
      closing.abort();
    },
    async read(url) {
      try {
        const { text, truncated } = await fetchText(url);
        const feed = parseFeed(text);
        if (truncated && feed.episodes.length === 0) throw new FeedError("The feed is too large: no complete episode in its first 15 MB.");
        requests[truncated ? "truncated" : "ok"] += 1;
        return { ...feed, truncated };
      } catch (error) {
        requests.error += 1;
        throw error instanceof FeedError ? error : new FeedError(error.message);
      }
    }
  };
}

// The reading of a feed

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

export function decode(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
      if (name[0] === "#") {
        const code = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
      }
      return ENTITIES[name.toLowerCase()] ?? match;
    });
}

// Text without HTML, on one line.
export function plainText(html, max = 2000) {
  const text = decode(decode(html).replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(br|p|div|li)\b[^>]*>/gi, " ").replace(/<[^>]*>/g, ""))
    .replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const escapeName = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function tag(text, name) {
  const match = text.match(new RegExp(`<${escapeName(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapeName(name)}>`, "i"));
  return match ? decode(match[1]).trim() : "";
}

function attribute(text, name, attr) {
  const element = text.match(new RegExp(`<${escapeName(name)}\\b[^>]*>`, "i"))?.[0] ?? "";
  const value = element.match(new RegExp(`\\b${attr}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return value ? decode(value[2] ?? value[3]).trim() : "";
}

export function duration(value) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  const parts = text.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((sum, n) => sum * 60 + n, 0);
}

const isoDate = (text) => {
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const link = (value) => (/^https?:\/\//i.test(value) ? value.slice(0, 1000) : null);

export function parseFeed(xml) {
  if (!/<rss[\s>]|<channel[\s>]/i.test(xml)) throw new FeedError("This is not an RSS feed.");
  const firstItem = xml.search(/<item[\s>]/i);
  const channel = firstItem === -1 ? xml : xml.slice(0, firstItem);
  const language = tag(channel, "language").toLowerCase().match(/^[a-z]{2,3}/)?.[0] ?? null;
  const description = plainText(tag(channel, "itunes:summary") || tag(channel, "description"));
  const categories = [...new Set([...channel.matchAll(/<itunes:category\b[^>]*\btext\s*=\s*"([^"]+)"/gi)].map((m) => decode(m[1]).trim()))]
    .filter(Boolean).slice(0, 10);
  const keywords = [...new Set(tag(channel, "itunes:keywords").split(",").map((k) => k.trim().toLowerCase()))]
    .filter((k) => k.length >= 2 && k.length <= 40).slice(0, 20);
  const items = [...xml.matchAll(/<item[\s>]([\s\S]*?)<\/item>/gi)].map(([, item]) => {
    const title = plainText(tag(item, "title"), 300) || "Untitled episode";
    const audio = link(attribute(item, "enclosure", "url"));
    const publishedAt = isoDate(tag(item, "pubDate"));
    const guid = (tag(item, "guid") || audio || tag(item, "link") || `${title} ${publishedAt}`).slice(0, 500);
    return {
      guid,
      title,
      publishedAt,
      durationSeconds: duration(tag(item, "itunes:duration")),
      link: link(tag(item, "link")),
      audio
    };
  });
  const seen = new Set();
  const episodes = items
    .filter((episode) => !seen.has(episode.guid) && seen.add(episode.guid))
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
    .slice(0, MAX_EPISODES);
  return { language, description, categories, keywords, episodes };
}
