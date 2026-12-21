import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { createApple } from "../src/apple.js";
import { createFeeds } from "../src/feeds.js";
import { createFakeApple } from "./fake-apple.js";

const CERT_HEADER = "X-Forwarded-Tls-Client-Cert-Info";
export const personal = (role, name) => encodeURIComponent(`Subject="OU=${role},CN=${name}"`);
export const device = (name) => encodeURIComponent(`Subject="CN=${name}"`);
export const NOW = "2026-12-21T12:00:00.000Z";
export const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];

export function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

// The app with the charts and every feed read from the fake Apple, unless `synced` is false.
export async function startApp(t, { env = {}, synced = true, fake = createFakeApple() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "podcasts-"));
  const clock = { now: new Date(NOW) };
  const server = createApp({
    dbPath: join(directory, "podcasts.sqlite"),
    env: { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob", ...env },
    apple: createApple({ fetchImpl: fake.fetch, pauseMs: 0, retryMs: 1 }),
    feeds: createFeeds({ fetchImpl: fake.fetch, resolve: publicResolve }),
    artworkDirectory: join(directory, "artwork"),
    clock: () => clock.now,
    syncOptions: { feedPauseMs: 0, log: () => {} }
  });
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  if (synced) await server.sync.idle();
  return {
    server, base, clock, fake,
    alice: as(base, personal("admin", "alice")),
    bob: as(base, personal("member", "bob")),
    eve: as(base, personal("member", "eve"))
  };
}

export function as(base, certificate) {
  return async (path, { method = "GET", body, action = true } = {}) => {
    const headers = certificate ? { [CERT_HEADER]: certificate } : {};
    if (method !== "GET" && action) headers["X-Podcasts-Action"] = "1";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, body: type.includes("json") ? await response.json() : await response.text(), headers: response.headers };
  };
}

export const titles = ({ body }) => body.podcasts.map(({ title }) => title);
