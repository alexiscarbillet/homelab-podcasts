// Podcast artwork from Apple, kept on disk so that browsers only talk to this app. The folder is a
// cache (its own volume in the cluster, not in the backups): the oldest files go when it is full.
// Files are named after their address, so new artwork for a podcast is a new file.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const NAME = /^[0-9a-f]{32}$/;
const MAX_DOWNLOADS = 6;

export const artworkName = (url) => createHash("sha256").update(url).digest("hex").slice(0, 32);
export const imageType = (body) => (body[0] === 0x89 && body[1] === 0x50 ? "image/png" : "image/jpeg");

export function createArtwork({ directory, apple, maxBytes = 300 * 1024 * 1024 }) {
  mkdirSync(directory, { recursive: true });
  const files = new Map(); // name -> size, oldest first
  let bytes = 0;
  const found = readdirSync(directory).map((name) => ({ name, ...statSync(join(directory, name)) }));
  for (const { name, size } of found.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (!NAME.test(name) || size === 0) {
      rmSync(join(directory, name), { force: true });
      continue;
    }
    files.set(name, size);
    bytes += size;
  }
  const pending = new Map();
  const waiting = [];
  let active = 0;

  function forget(name) {
    bytes -= files.get(name) ?? 0;
    files.delete(name);
    rmSync(join(directory, name), { force: true });
  }

  async function limited(work) {
    while (active >= MAX_DOWNLOADS) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  }

  async function download(url, name) {
    const { body } = await limited(() => apple.artwork(url));
    try {
      await writeFile(join(directory, `${name}.tmp`), body);
      await rename(join(directory, `${name}.tmp`), join(directory, name));
      files.set(name, body.length);
      bytes += body.length;
      for (const old of files.keys()) {
        if (bytes <= maxBytes) break;
        forget(old);
      }
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "artwork_cache_failed", message: error.message }));
    }
    return body;
  }

  return {
    get bytes() {
      return bytes;
    },
    async get(url) {
      const name = artworkName(url);
      if (files.has(name)) {
        try {
          return await readFile(join(directory, name));
        } catch {
          forget(name);
        }
      }
      if (!pending.has(name)) pending.set(name, download(url, name).finally(() => pending.delete(name)));
      return pending.get(name);
    }
  };
}
