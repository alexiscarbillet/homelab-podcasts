import assert from "node:assert/strict";
import test from "node:test";
import { createFeeds, decode, duration, parseFeed, plainText, privateAddress } from "../src/feeds.js";
import { feedXml, PODCASTS } from "./fake-apple.js";

test("reading a feed", () => {
  const feed = parseFeed(feedXml(PODCASTS[3], 4));
  assert.equal(feed.language, "fr");
  assert.deepEqual(feed.keywords, ["histoire", "france"]);
  assert.deepEqual(feed.categories, ["History"]);
  assert.equal(feed.episodes.length, 4);
  assert.equal(feed.episodes[0].guid, "104-ep-4");
  assert.equal(feed.episodes[0].publishedAt, "2026-12-16T06:00:00.000Z");
  assert.throws(() => parseFeed("<html>nope</html>"), /not an RSS feed/);
  assert.equal(duration("1:02:03"), 3723);
  assert.equal(duration("bad"), null);
  assert.equal(decode("a &amp; b &#233; &#x41;"), "a & b é A");
  assert.equal(plainText("<p>Hello <b>you</b></p><p>there</p><script>alert(1)</script>"), "Hello you there");
  // Links other than http(s) are dropped.
  const xml = feedXml(PODCASTS[0], 1).replace("https://example.com/101/1", "javascript:alert(1)");
  assert.equal(parseFeed(xml).episodes[0].link, null);
});

test("only public addresses are fetched, also after a redirect", async () => {
  for (const address of ["10.1.2.3", "127.0.0.1", "192.168.0.16", "172.20.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
    assert.equal(privateAddress(address), true, address);
  }
  assert.equal(privateAddress("93.184.216.34"), false);
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (String(url).includes("redirect")) return new Response(null, { status: 302, headers: { location: "http://192.168.0.16/feed" } });
    return new Response(feedXml(PODCASTS[0]));
  };
  const resolve = async (host) => [{ address: host === "lan.example.com" ? "192.168.0.16" : "93.184.216.34" }];
  const feeds = createFeeds({ fetchImpl, resolve });
  assert.equal((await feeds.read("https://feeds.example.com/ok.xml")).episodes.length, 3);
  await assert.rejects(feeds.read("https://lan.example.com/feed"), /not public/);
  await assert.rejects(feeds.read("https://home.lab.internal/feed"), /not public/);
  await assert.rejects(feeds.read("https://feeds.example.com/redirect"), /not public/);
  await assert.rejects(feeds.read("file:///etc/passwd"), /not http/);
  assert.ok(!asked.some((url) => url.includes("192.168")), "the private address was never asked");
  assert.deepEqual(feeds.requests, { ok: 1, error: 4 });
});
