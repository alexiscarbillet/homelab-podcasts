// A fake Apple directory and fake podcast feeds, answering the URLs the app asks for.

export const PODCASTS = [
  { id: 101, title: "History Hour", author: "Ana Lopez", genres: ["History", "Podcasts"], lang: "en", keywords: "history, empires, war", chart: ["ca", 1] },
  { id: 102, title: "Empire Stories", author: "Ana Lopez", genres: ["History", "Podcasts"], lang: "en", keywords: "history, empires", chart: ["ca", 2] },
  { id: 103, title: "Laugh Track", author: "Joe Funny", genres: ["Comedy", "Podcasts"], lang: "en", keywords: "comedy, jokes", chart: ["ca", 3] },
  { id: 104, title: "Les Grosses Histoires", author: "Radio Paris", genres: ["History", "Podcasts"], lang: "fr", keywords: "histoire, france", chart: ["fr", 1] },
  { id: 105, title: "Science Weekly", author: "Lab People", genres: ["Science", "Podcasts"], lang: "en", keywords: "science, space", chart: ["ca", 4] },
  { id: 106, title: "Ancient Worlds", author: "Ben Old", genres: ["History", "Podcasts"], lang: "en", keywords: "history, empires, rome", chart: null }
];

const iso = (day) => new Date(Date.UTC(2026, 11, day, 6)).toUTCString();

export function feedXml(podcast, episodes = 3) {
  const items = Array.from({ length: episodes }, (_, i) => `
    <item>
      <title><![CDATA[${podcast.title} – episode ${i + 1}]]></title>
      <guid isPermaLink="false">${podcast.id}-ep-${i + 1}</guid>
      <pubDate>${iso(1 + i * 5)}</pubDate>
      <itunes:duration>${i === 0 ? "45:30" : "3600"}</itunes:duration>
      <enclosure url="https://cdn.example.com/${podcast.id}/${i + 1}.mp3" type="audio/mpeg" length="1"/>
      <link>https://example.com/${podcast.id}/${i + 1}</link>
    </item>`).join("");
  return `<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
    <title>${podcast.title}</title><language>${podcast.lang}-${podcast.lang === "en" ? "ca" : "fr"}</language>
    <description>&lt;p&gt;All about ${podcast.title} &amp;amp; more.&lt;/p&gt;</description>
    <itunes:keywords>${podcast.keywords}</itunes:keywords>
    <itunes:category text="${podcast.genres[0]}"/>
    ${items}
  </channel></rss>`;
}

const lookupResult = (p) => ({
  wrapperType: "track", kind: "podcast", collectionId: p.id, trackId: p.id, collectionName: p.title, artistName: p.author,
  feedUrl: `https://feeds.example.com/${p.id}.xml`, artworkUrl600: `https://is1-ssl.mzstatic.com/image/${p.id}/600x600bb.jpg`,
  collectionViewUrl: `https://podcasts.apple.com/ca/podcast/x/id${p.id}?uo=4`, trackCount: 3, releaseDate: "2026-12-11T06:00:00Z",
  collectionExplicitness: p.id === 103 ? "explicit" : "notExplicit", genres: p.genres
});

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export function createFakeApple({ podcasts = PODCASTS } = {}) {
  const calls = [];
  const episodes = new Map(podcasts.map((p) => [p.id, 3]));
  const failing = new Set();
  async function fakeFetch(input) {
    const url = new URL(String(input));
    calls.push(url.href);
    if (url.hostname === "itunes.apple.com" && url.pathname.includes("/rss/toppodcasts/")) {
      const country = url.pathname.split("/")[1];
      const genre = url.pathname.match(/genre=(\d+)/)?.[1];
      // Only the overall charts have entries here.
      const entries = genre ? [] : podcasts.filter((p) => p.chart?.[0] === country).sort((a, b) => a.chart[1] - b.chart[1])
        .map((p) => ({ id: { attributes: { "im:id": String(p.id) } }, "im:name": { label: p.title } }));
      return json({ feed: { entry: entries } });
    }
    if (url.hostname === "itunes.apple.com" && url.pathname === "/lookup") {
      const ids = url.searchParams.get("id").split(",").map(Number);
      return json({ results: podcasts.filter((p) => ids.includes(p.id)).map(lookupResult) });
    }
    if (url.hostname === "itunes.apple.com" && url.pathname === "/search") {
      const term = url.searchParams.get("term").toLowerCase();
      return json({ results: podcasts.filter((p) => p.title.toLowerCase().includes(term)).map(lookupResult) });
    }
    if (url.hostname === "feeds.example.com") {
      const id = Number(url.pathname.match(/(\d+)\.xml/)?.[1]);
      const podcast = podcasts.find((p) => p.id === id);
      if (!podcast || failing.has(id)) return new Response("no", { status: 500 });
      return new Response(feedXml(podcast, episodes.get(id)), { headers: { "content-type": "application/rss+xml" } });
    }
    if (url.hostname === "is1-ssl.mzstatic.com") {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
    }
    return new Response("not found", { status: 404 });
  }
  return { fetch: fakeFetch, calls, episodes, failing };
}
