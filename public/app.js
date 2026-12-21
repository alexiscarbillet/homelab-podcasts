const $ = (id) => document.getElementById(id);
const VIEWS = ["list", "discover", "foryou"];
const LISTS = [["all", "All"], ["charts", "In the charts"], ["ca", "Top in Canada"], ["fr", "Top in France"], ["fresh", "New this week"]];
const PROGRESS = [["any", "All"], ["new", "New episodes"], ["listening", "Listening"], ["finished", "Finished"], ["stopped", "Stopped"]];
const STATUSES = [["listening", "Listening"], ["finished", "Finished"], ["stopped", "Stopped"]];
const TONES = { positive: "sounds positive", negative: "sounds negative", neutral: null };
const LANGUAGES = { en: "English", fr: "French", es: "Spanish", it: "Italian", ru: "Russian", de: "German", pt: "Portuguese" };

let me = null;
let people = [];
let view = "list";
let page = 1;
let online = false;
let loading = 0;
let current = null;
let stars = null;
let changed = false;
let showingHidden = false;
const state = { list: "all", audience: "everyone", progress: "any" };

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(method === "GET" ? {} : { "X-Podcasts-Action": "1" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const data = isJson ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function make(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function showMessage(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

const nameOf = (person) => people.find(({ id }) => id === person).name;
const starText = (rating) => "★".repeat(rating) + "☆".repeat(5 - rating);
const dateText = (value) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" })
  .format(new Date(value.length === 10 ? `${value}T12:00:00Z` : value));
const episodes = (count) => `${count} ${count === 1 ? "episode" : "episodes"}`;
const followOf = (podcast, person) => podcast.follows.find((follow) => follow.person === person);
const newEpisodes = (follow) => (follow.status !== "stopped" && follow.unheard > 0 ? follow.unheard : 0);

function minutes(seconds) {
  if (!seconds) return "";
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m} min`;
}

function artwork(podcast) {
  if (podcast.artwork) {
    const image = make("img");
    image.src = `/artwork/${podcast.id}`;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("error", () => image.replaceWith(make("span", "no-poster", podcast.title)), { once: true });
    return image;
  }
  return make("span", "no-poster", podcast.title);
}

function chips(container, options, selected, choose) {
  container.replaceChildren(...options.map(([value, label]) => {
    const button = make("button", "chip", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => {
      for (const other of container.children) other.setAttribute("aria-pressed", String(other === button));
      choose(value);
    });
    return button;
  }));
}

function options(select, entries) {
  const value = select.value;
  select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  if (entries.some(([key]) => key === value)) select.value = value;
}

function followMark(follow) {
  const line = make("span", "", `${nameOf(follow.person)}: ${follow.status}`);
  if (follow.rating) line.append(` · ${follow.rating}★`);
  if (newEpisodes(follow)) line.append(" ", make("span", "new-episodes", `${follow.unheard} new`));
  return line;
}

const chartText = (podcast) => (podcast.chartRank && podcast.chartRank <= 200
  ? `#${podcast.chartRank} in ${podcast.chartCountry === "fr" ? "France" : "Canada"}` : "");

function card(podcast) {
  const item = make("li");
  item.dataset.id = podcast.id;
  const button = make("button", "card");
  button.type = "button";
  const frame = make("span", "poster");
  frame.append(artwork(podcast));
  button.append(frame, make("span", "card-title", podcast.title));
  button.append(make("span", "muted", [podcast.author, chartText(podcast)].filter(Boolean).join(" · ")));
  if (podcast.genres.length) button.append(make("span", "card-sources", podcast.genres.slice(0, 2).join(" · ")));
  if (podcast.follows.length) {
    const marks = make("span", "marks");
    marks.append(...podcast.follows.map(followMark));
    button.append(marks);
  }
  for (const reason of podcast.reasons ?? []) {
    button.append(make("span", "reason", `${nameOf(reason.person)} liked ${reason.liked}: ${reason.shared.join(", ")}`));
  }
  button.addEventListener("click", () => openPodcast(podcast));
  item.append(button);

  const mine = followOf(podcast, me.person);
  if (view === "list" && mine && newEpisodes(mine) && mine.next) {
    const next = make("button", "button next-button", "Heard the next one");
    next.type = "button";
    next.title = mine.next.title;
    next.setAttribute("aria-label", `Mark “${mine.next.title}” of ${podcast.title} heard`);
    next.addEventListener("click", async () => {
      next.disabled = true;
      showMessage($("page-error"), "");
      try {
        const data = await request(`/api/podcasts/${podcast.id}/next`, { method: "POST" });
        const fresh = card(data.podcast);
        item.replaceWith(fresh);
        (fresh.querySelector(".next-button") ?? fresh.querySelector(".card")).focus();
      } catch (error) {
        next.disabled = false;
        showMessage($("page-error"), error.message);
      }
    });
    item.append(next);
  }
  return item;
}

function dismissible(podcast) {
  const item = card(podcast);
  const button = make("button", "dismiss", "Not interested");
  button.type = "button";
  button.setAttribute("aria-label", `Not interested in ${podcast.title}`);
  button.addEventListener("click", async () => {
    if (!await dismiss(podcast.id, true)) return;
    const gone = make("li", "dismissed");
    const undo = make("button", "button", "Undo");
    undo.type = "button";
    undo.addEventListener("click", async () => {
      if (await dismiss(podcast.id, false)) gone.replaceWith(dismissible(podcast));
    });
    gone.append(make("p", "", `${podcast.title} will not be suggested to you again.`), undo);
    item.replaceWith(gone);
    undo.focus();
  });
  item.append(button);
  return item;
}

async function dismiss(id, hide) {
  showMessage($("page-error"), "");
  try {
    const { dismissed } = await request(`/api/podcasts/${id}/dismissal`, { method: hide ? "PUT" : "DELETE" });
    drawHidden(dismissed);
    return true;
  } catch (error) {
    showMessage($("page-error"), error.message);
    return false;
  }
}

function drawHidden(count) {
  $("hidden-series").hidden = view !== "foryou" || (count === 0 && !showingHidden);
  $("show-hidden").textContent = showingHidden ? "Back to the suggestions" : `${count} podcasts you are not interested in`;
}

async function showHidden() {
  const id = ++loading;
  try {
    const { podcasts } = await request("/api/dismissals");
    if (id !== loading) return;
    showingHidden = true;
    drawHidden(podcasts.length);
    $("result-count").textContent = "Not suggested to you.";
    $("grid").replaceChildren(...podcasts.map((podcast) => {
      const item = card(podcast);
      const button = make("button", "dismiss", "Suggest it again");
      button.type = "button";
      button.addEventListener("click", async () => {
        if (await dismiss(podcast.id, false)) item.remove();
      });
      item.append(button);
      return item;
    }));
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  }
}

function query() {
  const params = new URLSearchParams();
  if ($("genre").value) params.set("genre", $("genre").value);
  if (view === "foryou") {
    params.set("for", state.audience);
    return `/api/recommendations?${params}`;
  }
  if ($("search").value.trim()) params.set("q", $("search").value.trim());
  if (view === "list") {
    params.set("followed", $("whose").value);
    params.set("progress", state.progress);
    params.set("sort", "followed");
  } else {
    params.set("list", state.list);
    params.set("followed", $("followed").value);
    params.set("sort", $("sort").value);
  }
  params.set("page", page);
  return `/api/podcasts?${params}`;
}

function emptyText() {
  if (view === "foryou") return "No suggestion with these filters.";
  if (view === "discover") return "No podcast with these filters.";
  if (state.progress === "new") return "No new episodes: everything is heard.";
  const filtered = state.progress !== "any" || $("genre").value || $("search").value.trim();
  return filtered ? "No podcast on this list with these filters." : "Nothing here yet. Find a podcast in Discover and put it on your list.";
}

async function load({ append = false } = {}) {
  const id = ++loading;
  online = false;
  showingHidden = false;
  if (!append) page = 1;
  $("more").disabled = true;
  showMessage($("page-error"), "");
  try {
    const data = await request(query());
    if (id !== loading) return;
    const mine = view === "foryou" && me.person && [me.person, "everyone"].includes(state.audience);
    const cards = data.podcasts.map(mine ? dismissible : card);
    drawHidden(data.dismissed ?? 0);
    if (append) $("grid").append(...cards);
    else $("grid").replaceChildren(...cards);
    $("more").hidden = view === "foryou" || data.page >= data.pages;
    if (data.podcasts.length === 0 && !append) $("result-count").textContent = emptyText();
    else if (view === "foryou") {
      $("result-count").textContent = data.basedOn
        ? `Based on ${data.basedOn} podcasts on your ${state.audience === "everyone" ? "lists" : "list"}. Rate them to sharpen the suggestions.`
        : "The charts for now: the suggestions start with the first podcast on your list.";
    } else $("result-count").textContent = `${data.total.toLocaleString()} podcasts`;
    const text = $("search").value.trim();
    $("search-online").hidden = view === "foryou" || !text;
    $("search-online").textContent = `Not there? Search all of Apple Podcasts for “${text}”`;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    if (id === loading) $("more").disabled = false;
  }
}

async function searchOnline() {
  const text = $("search").value.trim();
  if (!text) return;
  const id = ++loading;
  $("search-online").disabled = true;
  showMessage($("page-error"), "");
  try {
    const { podcasts } = await request("/api/search", { method: "POST", body: { query: text } });
    if (id !== loading) return;
    online = true;
    $("grid").replaceChildren(...podcasts.map(card));
    $("result-count").textContent = podcasts.length ? `From Apple Podcasts, without your filters: “${text}”` : `Apple Podcasts has nothing called “${text}”.`;
    $("more").hidden = true;
    $("search-online").hidden = true;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    $("search-online").disabled = false;
  }
}

function showView() {
  const wanted = location.hash.slice(1);
  view = VIEWS.includes(wanted) ? wanted : "list";
  for (const link of document.querySelectorAll("[data-view]")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("page-title").textContent = { list: "My podcasts", discover: "Discover podcasts", foryou: "Podcast suggestions" }[view];
  $("progress-chips").hidden = view !== "list";
  $("whose-label").hidden = view !== "list";
  $("list-chips").hidden = view !== "discover";
  $("followed-label").hidden = view !== "discover";
  $("sort-label").hidden = view !== "discover";
  $("audience-chips").hidden = view !== "foryou";
  load();
}

// The dialog of one podcast

function drawStars() {
  $("stars").replaceChildren(...[1, 2, 3, 4, 5].map((value) => {
    const button = make("button", "star", stars !== null && value <= stars ? "★" : "☆");
    button.type = "button";
    button.setAttribute("aria-label", `${value} ${value === 1 ? "star" : "stars"}`);
    button.setAttribute("aria-pressed", String(value === stars));
    button.addEventListener("click", () => {
      stars = stars === value ? null : value;
      drawStars();
      $("stars").children[value - 1].focus();
    });
    return button;
  }));
}

function drawEpisodes() {
  const mine = me.person && followOf(current, me.person);
  const list = current.episodes ?? [];
  $("episodes-note").textContent = current.feedError ?? (list.length ? (mine ? "Tick what you have heard." : "") : "No episodes known yet.");
  $("episodes").replaceChildren(...list.map((episode) => {
    const heard = me.person && episode.heard.includes(me.person);
    const item = make("li", `episode${heard ? " heard" : ""}`);
    const box = make("input");
    box.type = "checkbox";
    box.checked = Boolean(heard);
    box.disabled = !mine;
    box.setAttribute("aria-label", `Heard “${episode.title}”`);
    box.addEventListener("change", () => change("episodes", { method: "PUT", body: { guid: episode.guid, heard: box.checked } }));
    const body = make("div");
    body.append(make("div", "episode-title", episode.title));
    body.append(make("div", "episode-facts", [episode.publishedAt ? dateText(episode.publishedAt) : "", minutes(episode.durationSeconds)].filter(Boolean).join(" · ")));
    const others = episode.heard.filter((person) => person !== me.person).map(nameOf);
    if (others.length) body.append(make("div", "episode-other", `Heard by ${others.join(" and ")}`));
    const open = make("a", "", episode.audio ? "Play" : "Open");
    const href = episode.audio ?? episode.link;
    if (href) {
      open.href = href;
      open.target = "_blank";
      open.rel = "noreferrer";
    }
    item.append(box, body, href ? open : make("span"));
    return item;
  }));
}

function drawMine() {
  const mine = me.person && followOf(current, me.person);
  $("mine").hidden = !me.person;
  $("review").hidden = !mine;
  const theirs = current.follows.filter(({ person }) => person !== me.person);
  $("other").replaceChildren(...theirs.map((follow) => {
    const box = make("div", "review");
    const tone = follow.tone && TONES[follow.tone];
    const line = make("p", "", `${nameOf(follow.person)}: ${follow.status}${newEpisodes(follow) ? `, ${episodes(follow.unheard)} to hear` : ""} `);
    if (follow.rating) {
      const rating = make("span", "stars-text", starText(follow.rating));
      rating.setAttribute("role", "img");
      rating.setAttribute("aria-label", `${follow.rating} of 5 stars`);
      line.append(rating, " ");
    }
    if (tone) line.append(make("span", "muted", tone));
    box.append(line);
    if (follow.comment) box.append(make("p", "comment", follow.comment));
    return box;
  }));
  drawEpisodes();
  if (!me.person) return;

  $("status-chips").replaceChildren(...STATUSES.map(([status, label]) => {
    const button = make("button", "chip", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(mine?.status === status));
    button.addEventListener("click", () => {
      if (mine?.status !== status) change("follow", { method: "PUT", body: { status } });
    });
    return button;
  }));
  if (mine) {
    const button = make("button", "link-button", "Take it off my list");
    button.type = "button";
    button.addEventListener("click", () => {
      if ((mine.rating || mine.comment) && !confirm("Take this podcast off your list? Your rating, comment and episodes heard are deleted.")) return;
      change("follow", { method: "DELETE" }, fillReview);
    });
    $("status-chips").append(button);
  }
  $("catch-up").hidden = !mine;
  $("next").hidden = !mine?.next;
  if (mine?.next) {
    $("next").textContent = "Heard the next one";
    $("next").title = mine.next.title;
  }
  $("place-text").textContent = !mine ? "Not on your list."
    : newEpisodes(mine) ? `${episodes(mine.unheard)} to hear. Next: ${mine.next?.title ?? ""}`
      : mine.status === "listening" ? "You are up to date." : "";
}

function fillReview() {
  const mine = me.person && followOf(current, me.person);
  stars = mine?.rating ?? null;
  $("comment").value = mine?.comment ?? "";
  const tone = mine?.tone && TONES[mine.tone];
  $("review-status").textContent = tone ? `Your comment ${tone}.` : "";
  drawStars();
}

function drawPodcast() {
  $("show-title").textContent = current.title;
  $("show-poster").replaceChildren(artwork(current));
  const facts = make("span", "", [
    current.author,
    current.genres.join(", "),
    current.language ? LANGUAGES[current.language] ?? current.language.toUpperCase() : "",
    current.episodeCount ? episodes(current.episodeCount) : "",
    current.latestDate ? `latest ${dateText(current.latestDate)}` : "",
    chartText(current)
  ].filter(Boolean).join(" · "));
  $("show-facts").replaceChildren(facts);
  if (current.explicit) $("show-facts").append(" ", make("span", "explicit", "explicit"));
  $("show-overview").textContent = current.description || "";
  $("show-link").hidden = !current.appleUrl;
  if (current.appleUrl) $("show-link").href = current.appleUrl;
  drawMine();
}

async function openPodcast(podcast) {
  current = { episodes: [], ...podcast };
  showMessage($("show-error"), "");
  drawPodcast();
  fillReview();
  $("show").showModal();
  $("show").scrollTop = 0;
  try {
    const data = await request(`/api/podcasts/${podcast.id}`);
    if (current?.id !== podcast.id) return;
    current = data.podcast;
    drawPodcast();
  } catch (error) {
    if (current?.id === podcast.id) showMessage($("show-error"), error.message);
  }
}

async function change(part, options_, done) {
  const { id } = current;
  showMessage($("show-error"), "");
  try {
    const { podcast } = await request(`/api/podcasts/${id}/${part}`, options_);
    changed = true;
    const item = $("grid").querySelector(`[data-id="${id}"]`);
    if (item) item.replaceWith(card({ ...podcast, reasons: null }));
    if (current?.id !== id) return;
    current = podcast;
    drawMine();
    done?.();
  } catch (error) {
    if (current?.id !== id) return;
    drawMine();
    showMessage($("show-error"), error.message);
  }
}

$("next").addEventListener("click", () => change("next", { method: "POST" }));
$("from-now").addEventListener("click", () => change("catch-up", { method: "PUT", body: { from: "now" } }));
$("from-start").addEventListener("click", () => change("catch-up", { method: "PUT", body: { from: "start" } }));
$("review").addEventListener("submit", (event) => {
  event.preventDefault();
  change("review", { method: "PUT", body: { rating: stars, comment: $("comment").value } }, () => {
    fillReview();
    $("review-status").textContent = `Saved. ${$("review-status").textContent}`;
  });
});

$("show-close").addEventListener("click", () => $("show").close());
$("show").addEventListener("click", (event) => {
  if (event.target === $("show")) $("show").close();
});
$("show").addEventListener("close", () => {
  current = null;
  if (changed && !online && view !== "discover") load();
  changed = false;
});

let typing = null;
$("search").addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    if (view === "foryou") location.hash = "discover";
    else load();
  }, 250);
});
$("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(typing);
  if (view === "foryou") location.hash = "discover";
  else load();
});
$("show-hidden").addEventListener("click", () => (showingHidden ? load() : showHidden()));
$("search-online").addEventListener("click", searchOnline);
$("more").addEventListener("click", () => {
  page += 1;
  load({ append: true });
});
for (const id of ["genre", "followed", "whose", "sort"]) $(id).addEventListener("change", () => load());
window.addEventListener("hashchange", showView);

function drawStatus({ catalog }) {
  const last = catalog.lastSync
    ? `updated ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(catalog.lastSync))}`
    : "not complete yet";
  const work = catalog.syncing ? ", updating now" : "";
  $("catalog-status").textContent = `${catalog.podcasts.toLocaleString()} podcasts in the catalogue, ${last}${work}.`;
  $("sync").hidden = me.role !== "admin" || catalog.syncing;
  showMessage($("notice"), catalog.podcasts === 0 ? "The catalogue is loading for the first time. This takes a few minutes."
    : catalog.error ? "The last update of the charts failed; the catalogue may be out of date." : "");
}

function drawMenus({ genres }) {
  options($("genre"), [["", "All"], ...genres.map(({ name }) => [name, name])]);
}

async function refreshStatus() {
  try {
    const data = await request("/api/me");
    drawStatus(data);
    drawMenus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
    if (view !== "list" && $("grid").children.length === 0 && data.catalog.podcasts > 0) load();
  } catch {
    // Shown by the next action.
  }
}

$("sync").addEventListener("click", async () => {
  $("sync").hidden = true;
  try {
    await request("/api/sync", { method: "POST" });
    refreshStatus();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
});

async function start() {
  try {
    const data = await request("/api/me");
    me = data.user;
    people = data.people;
    drawMenus(data);
    drawStatus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
  } catch (error) {
    showMessage($("page-error"), error.message);
    $("filters").hidden = true;
    return;
  }
  state.audience = me.person ?? "everyone";
  chips($("list-chips"), LISTS, state.list, (value) => { state.list = value; load(); });
  chips($("progress-chips"), PROGRESS, state.progress, (value) => { state.progress = value; load(); });
  drawNames();
  $("whose").value = me.person ? `by:${me.person}` : "someone";
  showView();
}

function drawNames() {
  options($("followed"), [
    ["any", "On a list or not"],
    ...people.flatMap(({ id, name }) => [[`not:${id}`, `Not on ${name}’s list`], [`by:${id}`, `On ${name}’s list`]]),
    ["nobody", "On no list"],
    ["everyone", "On both lists"]
  ]);
  options($("whose"), [...people.map(({ id, name }) => [`by:${id}`, name]), ["someone", "Anyone"], ["everyone", "On both lists"]]);
  chips($("audience-chips"), [...people.map(({ id, name }) => [id, `For ${name}`]), ["everyone", "For both"]],
    state.audience, (value) => { state.audience = value; load(); });
  $("edit-name").hidden = !me.person;
  if (me.person) $("edit-name").textContent = `${nameOf(me.person)} ✎`;
}

$("edit-name").addEventListener("click", () => {
  $("name").value = nameOf(me.person);
  showMessage($("name-error"), "");
  $("names").showModal();
  $("name").select();
});
$("names-cancel").addEventListener("click", () => $("names").close());
$("names-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ({ people } = await request(`/api/people/${me.person}`, { method: "PUT", body: { name: $("name").value } }));
    $("names").close();
    drawNames();
    load();
  } catch (error) {
    showMessage($("name-error"), error.message);
  }
});

start();
