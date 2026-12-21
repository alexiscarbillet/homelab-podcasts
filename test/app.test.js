import assert from "node:assert/strict";
import test from "node:test";
import { as, device, startApp, titles } from "./helpers.js";

const put = (call, id, part, body = {}) => call(`/api/podcasts/${id}/${part}`, { method: "PUT", body });
const mine = (body, person = "user1") => body.podcast.follows.find((f) => f.person === person);

test("the charts fill the catalogue; feeds add language, episodes and keywords", async (t) => {
  const { alice, server } = await startApp(t);
  const all = await alice("/api/podcasts");
  assert.equal(all.body.total, 5, "the podcast in no chart is not there");
  assert.deepEqual(titles(all), ["History Hour", "Les Grosses Histoires", "Empire Stories", "Laugh Track", "Science Weekly"]);
  assert.deepEqual(titles(await alice("/api/podcasts?list=fr")), ["Les Grosses Histoires"]);
  assert.deepEqual(titles(await alice("/api/podcasts?genre=Comedy")), ["Laugh Track"]);
  assert.deepEqual(titles(await alice("/api/podcasts?q=ana%20lopez&sort=title")), ["Empire Stories", "History Hour"]);
  assert.deepEqual(titles(await alice("/api/podcasts?q=%25")), []);
  for (const bad of ["list=x", "followed=by:eve", "progress=x", "sort=x", "page=0", `q=${"a".repeat(101)}`]) {
    assert.equal((await alice(`/api/podcasts?${bad}`)).status, 400, bad);
  }
  const { podcast } = (await alice("/api/podcasts/104")).body;
  assert.equal(podcast.language, "fr");
  assert.equal(podcast.description, "All about Les Grosses Histoires & more.");
  assert.deepEqual(podcast.episodes.map((e) => e.title), [3, 2, 1].map((n) => `Les Grosses Histoires – episode ${n}`));
  assert.equal(podcast.episodes[2].durationSeconds, 2730);
  assert.equal(podcast.episodes[0].audio, "https://cdn.example.com/104/3.mp3");
  assert.equal(server.database.prepare("SELECT COUNT(*) AS n FROM podcast_features WHERE kind = 'keyword'").get().n, 11);
  const me = (await alice("/api/me")).body;
  assert.equal(me.catalog.podcasts, 5);
  assert.deepEqual(me.genres.map((g) => g.name), ["History"]);
  assert.equal((await alice("/api/podcasts/999")).status, 404);
});

test("search adds a podcast from Apple, with its feed", async (t) => {
  const { alice, bob } = await startApp(t);
  const found = await alice("/api/search", { method: "POST", body: { query: "ancient" } });
  assert.deepEqual(titles(found), ["Ancient Worlds"]);
  assert.equal((await bob("/api/podcasts/106")).body.podcast.episodes.length, 3);
  assert.equal((await alice("/api/search", { method: "POST", body: { query: "x" }, action: false })).status, 403);
});

test("a list: new episodes, heard one by one, caught up, from the start", async (t) => {
  const { alice, bob, fake, server, clock } = await startApp(t);
  let res = await put(alice, 101, "follow", { status: "listening" });
  // A new podcast starts at its latest episode.
  assert.equal(mine(res.body).unheard, 1);
  assert.equal(mine(res.body).next.title, "History Hour – episode 3");
  assert.deepEqual(titles(await alice("/api/podcasts?followed=by:user1&progress=new&sort=followed")), ["History Hour"]);
  res = await alice("/api/podcasts/101/next", { method: "POST" });
  assert.equal(mine(res.body).unheard, 0);
  assert.deepEqual(res.body.podcast.episodes[0].heard, ["user1"]);
  assert.equal((await alice("/api/podcasts/101/next", { method: "POST" })).status, 409);

  res = await put(alice, 101, "catch-up", { from: "start" });
  assert.equal(mine(res.body).unheard, 3);
  res = await put(alice, 101, "episodes", { guid: "101-ep-2", heard: true });
  assert.equal(mine(res.body).unheard, 2);
  assert.equal(mine(res.body).next.title, "History Hour – episode 1");
  res = await put(alice, 101, "episodes", { guid: "101-ep-2", heard: false });
  assert.equal(mine(res.body).unheard, 3);
  assert.equal((await put(alice, 101, "episodes", { guid: "nope", heard: true })).status, 404);
  res = await put(alice, 101, "catch-up", { from: "now" });
  assert.equal(mine(res.body).unheard, 0);

  // A new episode comes out: the next feed read shows it.
  fake.episodes.set(101, 4);
  clock.now = new Date(Date.UTC(2026, 11, 22, 12));
  server.database.prepare("UPDATE follows SET caught_up_at = '2026-12-12T00:00:00.000Z'").run();
  await server.sync.fetchFeed(101);
  res = await alice("/api/podcasts/101");
  assert.equal(mine(res.body).unheard, 1);
  assert.equal(mine(res.body).next.title, "History Hour – episode 4");

  // Each person has their own list; a stopped podcast has no "new" episodes.
  assert.equal((await alice("/api/podcasts?followed=by:user2")).body.total, 0);
  await put(bob, 101, "follow", { status: "stopped" });
  assert.deepEqual(titles(await alice("/api/podcasts?followed=by:user2&progress=new&sort=followed")), []);
  assert.deepEqual(titles(await alice("/api/podcasts?followed=everyone")), ["History Hour"]);

  res = await put(alice, 101, "review", { rating: 5, comment: "Brilliant, I love the empires episodes" });
  assert.equal(mine(res.body).tone, "positive");
  assert.equal((await put(alice, 101, "review", { rating: 6 })).status, 400);
  res = await alice("/api/podcasts/101/follow", { method: "DELETE" });
  assert.equal(mine(res.body), undefined);
  assert.equal(server.database.prepare("SELECT COUNT(*) AS n FROM listened WHERE person = 'user1'").get().n, 0);
});

test("suggestions follow the hosts, genres, keywords and language liked", async (t) => {
  const { alice, bob } = await startApp(t);
  await put(alice, 101, "follow", { status: "listening" });
  await put(alice, 101, "review", { rating: 5, comment: "" });
  await put(alice, 103, "follow", { status: "stopped" });
  await put(alice, 103, "review", { rating: 1, comment: "" });
  const { body } = await alice("/api/recommendations?for=user1");
  assert.equal(body.basedOn, 2);
  assert.equal(body.podcasts[0].title, "Empire Stories");
  assert.equal(body.podcasts[0].reasons[0].liked, "History Hour");
  assert.ok(body.podcasts[0].reasons[0].shared.includes("Ana Lopez"));
  assert.ok(!body.podcasts.some((p) => [101, 103].includes(p.id)), "nothing already on the list");
  // History counts for the French one too; science shares nothing that was liked.
  assert.deepEqual(body.podcasts.map((p) => p.title), ["Empire Stories", "Les Grosses Histoires", "Science Weekly"]);
  // Not interested: gone for alice, still there for bob.
  assert.equal((await put(alice, 102, "dismissal")).body.dismissed, 1);
  assert.ok(!(await alice("/api/recommendations?for=user1")).body.podcasts.some((p) => p.id === 102));
  assert.ok((await bob("/api/recommendations?for=user2")).body.podcasts.some((p) => p.id === 102));
  assert.deepEqual((await alice("/api/dismissals")).body.podcasts.map((p) => p.id), [102]);
});

test("who may do what", async (t) => {
  const { base, alice, bob, eve } = await startApp(t);
  const anonymous = as(base, null);
  assert.equal((await anonymous("/api/me")).status, 401);
  assert.equal((await as(base, device("probe"))("/api/podcasts")).status, 401);
  assert.equal((await anonymous("/artwork/101")).status, 401);
  assert.equal((await anonymous("/healthz")).status, 200);
  // A certificate that is not one of the two people only looks.
  assert.equal((await eve("/api/me")).body.user.person, null);
  assert.equal((await put(eve, 101, "follow", { status: "listening" })).status, 403);
  assert.equal((await put(eve, 101, "dismissal")).status, 403);
  // Each person renames only themselves; the header stops forms from other sites.
  assert.equal((await bob("/api/people/user1", { method: "PUT", body: { name: "X" } })).status, 403);
  assert.equal((await bob("/api/people/user2", { method: "PUT", body: { name: "Bob" } })).body.people[1].name, "Bob");
  assert.equal((await put(bob, 101, "follow", { status: "listening" }, { action: false })).status, 200);
  assert.equal((await bob("/api/podcasts/101/follow", { method: "PUT", body: { status: "listening" }, action: false })).status, 403);
  // Only the admin starts an update by hand.
  assert.equal((await bob("/api/sync", { method: "POST" })).status, 403);
  assert.equal((await alice("/api/sync", { method: "POST" })).status, 202);
  const metrics = await alice("/metrics");
  assert.match(metrics.body, /homelab_podcasts_catalog_podcasts 5/);
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="forbidden"/);
  const art = await alice("/artwork/101");
  assert.equal(art.status, 200);
  assert.equal(art.headers.get("content-type"), "image/jpeg");
  assert.equal((await alice("/artwork/999")).status, 404);
});

test("pages and static files", async (t) => {
  const { alice } = await startApp(t, { synced: false });
  const page = await alice("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  for (const path of ["/app.js", "/styles.css", "/favicon.svg", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/icon-maskable.png", "/apple-touch-icon.png"]) {
    assert.equal((await alice(path)).status, 200, path);
  }
});
