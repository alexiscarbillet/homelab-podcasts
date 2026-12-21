# homelab-podcasts

Podcasts for a household: what each person listens to, which new episodes are out, ratings and
what to listen to next. The same idea as [homelab-series](https://github.com/alexiscarbillet/homelab-series),
for podcasts. Plain Node 24, SQLite, no framework.

## What it does

- **My list**: the podcasts of one person or both, those with new episodes first. One button marks
  the next episode heard. Filters: new episodes, listening, finished, stopped.
- **Discover**: all podcasts, the charts (top in Canada, top in France), new this week, by
  category and by who has them on their list. A podcast the catalogue does not have can be searched
  in Apple Podcasts.
- **Suggestions**: for one person or for both, with the reason.

A person is listening to, has finished or has stopped a podcast, with a rating from 1 to 5 stars
and a comment. Podcasts are not heard in order like series: a podcast put on the list starts at its
latest episode, each episode can be ticked as heard, and two buttons say "nothing left to hear" or
"from the first episode". New episodes are the ones published after that point and not ticked.
Episodes open in the browser (the audio file, or the episode page).

## Two people

They are "User 1" and "User 2" until they change their name with the button in the header. The
names are stored in SQLite, not in the code. `PEOPLE` links them to certificates. Each person
changes only their own list, episodes heard, rating, comment and name; the server checks it.
Anybody else with a certificate can only look.

## Suggestions

Point scoring, no trained model (`src/recommend.js`), as in homelab-series. Every podcast on a list
gives points, for or against, to its host, genres, feed keywords and language; other podcasts
collect the points of what they share with it. Rare things count more than common ones. Without a
rating, listening and finishing count a little for a podcast and stopping counts against it. A word
list in English and French (`src/sentiment.js`) reads the tone of the comment: it moves the rating
by up to half a star, and a name or theme mentioned in the comment counts double. For two people,
the less happy one counts as much as the average. Recent changes count more. The same host twice
moves the second one down. A place in the charts breaks ties. **Not interested** hides a podcast
from the person's own suggestions and from the ones for both.

## Podcast data

- [Apple Podcasts](https://podcasts.apple.com)' public directory, without an account or a key:
  the charts (top 200 in Canada, top 50 of each genre in Canada, top 100 in France), read once a
  day, then the details of those podcasts (lookup); the search finds the others. One request every
  3 seconds at most.
- Each podcast's own RSS feed for its language, description, keywords and episodes (the newest
  300): every day for the podcasts on a list and for a feed that failed, once a month for the
  others, a few at a time. Feed addresses come from Apple, never from a person; the app still
  fetches only public addresses (no private, loopback or link-local IP, no `.internal`/`.local`
  name), also after a redirect. It reads at most the first 15 MB of a feed: feeds list the newest
  episodes first, so a very long one keeps its recent episodes (`feed_truncated` in the log).
- Artwork is fetched from Apple's image servers once and kept in a cache, so that browsers only
  talk to this app.

Podcasts that left the charts and that nobody has on a list are forgotten after 60 days.

## Run it

```sh
npm ci
DEV_IDENTITY=admin:alice PEOPLE=alice,bob npm start   # http://localhost:8080
npm test                                              # no network
```

| Variable | Meaning |
| --- | --- |
| `PEOPLE` | Certificate names of user 1 and user 2, in that order: `alice,bob` |
| `DB_PATH` | SQLite file (`data/podcasts.sqlite`) |
| `ARTWORK_CACHE_DIR` | Artwork cache, up to 300 MB; can be deleted at any time |
| `METRICS_PORT` | Serve `/metrics` on its own port |
| `IDENTITY_REQUIRED`, `DEV_IDENTITY` | Sign-in by certificate, see `src/identity.js` |

The first update after a start with an empty database takes about two minutes (the charts and
lookups); the feeds follow in the background.

`src/identity.js`, `src/sentiment.js` and `tracing.mjs` are the same files as in homelab-series:
change them everywhere.

## Metrics

`homelab_podcasts_*` on `/metrics` (or `METRICS_PORT`): database size and health, podcasts in the
catalogue and in the charts, episodes, feeds pending and failing, podcasts followed by status,
those with new episodes, ratings, the last chart update, requests to Apple and to the feeds, the
artwork cache, and `homelab_authz_denied_total`.
