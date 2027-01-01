// Films currently free on RTBF Auvio (Belgium), matched to TMDB movies.
//
// TMDB's own "RTBF Auvio" provider data is badly out of date (expired films stay listed for years), so the
// list comes from the service behind auvio.rtbf.be's Films page. That service is not a documented API and can
// change at any time: a failure here never fails the build, it just falls back to what was known before.
//
// Only what is needed to say "this film is on Auvio" is kept: which TMDB movie, until when, and the link.
// No Auvio text or images are stored. Progress is cached in data/auvio.json.

const AUVIO = 'https://bff-service.rtbf.be/auvio/v1.24';
const USER_AGENT = 'StreamScore-catalogue/1.0 (+https://github.com/PythDom/streamscore)';
const FILMS_PAGE = '/pages/categorie/films-36';
const SHORTS_LIST = 19447; // "Courts métrages": not feature films
const MIN_SECONDS = 50 * 60;
const KEEP_UNSEEN_DAYS = 14; // rows on the Films page rotate; remember a film this long while still available
const RETRY_UNMATCHED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function auvio(pathname, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(AUVIO + pathname, { headers: { 'User-Agent': USER_AGENT } });
      if (res.ok) return (await res.json()).data;
      if (res.status === 404 || attempt >= retries) throw new Error(`Auvio ${pathname} failed with HTTP ${res.status}`);
    } catch (err) {
      if (attempt >= retries) throw err;
    }
    await sleep(1000 * 2 ** attempt);
  }
}

async function pool(items, size, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  });
  await Promise.all(workers);
}

// Auvio's casting list mixes crew (by job) and actors (by character name).
export function people(casting = []) {
  const crewJob = /r[ée]alisat|sc[ée]nar|compos|product|auteur|musique|montage|photo/i;
  return {
    directors: casting.filter((c) => /r[ée]alisat/i.test(c.role)).map((c) => c.name),
    cast: casting.filter((c) => !crewJob.test(c.role)).map((c) => c.name).slice(0, 12),
  };
}

// The single-film items shown on the Films page. Series, shows, live TV, shorts and paid (Sooner) rows are out.
async function listFilms() {
  const page = await auvio(FILMS_PAGE);
  const lists = (page.widgets || []).filter((w) => w.type === 'PROGRAM_LIST' || w.type === 'MEDIA_LIST');
  const films = new Map(); // auvio id -> path
  for (const list of lists) {
    if (Number(list.id) === SHORTS_LIST) continue;
    for (let p = 1; p <= 10; p++) {
      const data = await auvio(`/widgets/${list.id}?_page=${p}&_limit=48`);
      const items = data.content || [];
      for (const it of items) {
        const single = (it.resourceType === 'PROGRAM' && it.type === 'STANDALONE') || (it.resourceType === 'MEDIA' && it.duration >= MIN_SECONDS);
        if (single && String(it.path).startsWith('/media/')) films.set(String(it.id), it.path);
      }
      if (items.length < 48) break;
    }
  }
  return films;
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const compact = (s) => norm(s).replace(/ /g, ''); // "Mc Phee" = "McPhee", "De Micco" = "DeMicco"
const words = (s) => norm(s).split(' ').sort().join(' '); // "Hillenburg Stephen" = "Stephen Hillenburg"

// One typo apart ("Baras" / "Barras"); only meaningful for names long enough not to collide.
function oneEditApart(a, b) {
  if (Math.min(a.length, b.length) < 9 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const skipA = a.length >= b.length ? 1 : 0;
  const skipB = b.length >= a.length ? 1 : 0;
  return a.slice(i + skipA) === b.slice(i + skipB);
}

const sameName = (a, b) => Boolean(norm(a) && norm(b)) && (compact(a) === compact(b) || words(a) === words(b) || oneEditApart(compact(a), compact(b)));

// Titles alone are ambiguous, so a match needs the director or two actors to agree (with the title or the
// length), or, when no director is known on either side, both the exact title and the length. Auvio's TV masters run about 4%
// shorter than the cinema runtime, hence the asymmetric tolerance.
// `frTitle` is the French title the search or filmography returned (the translations list leaves it blank when
// it equals the original). Alternative titles count only for French-speaking countries, and count for less.
async function judge({ id, frTitle }, film, tmdb) {
  // en-US so that names come in Latin script; the French title is among the translations.
  const movie = await tmdb(`/movie/${id}`, { language: 'en-US', append_to_response: 'credits,translations,alternative_titles' });
  const titles = [
    frTitle,
    movie.title,
    movie.original_title,
    ...((movie.translations && movie.translations.translations) || []).filter((t) => t.iso_639_1 === 'fr').map((t) => t.data && t.data.title),
  ];
  const otherTitles = ((movie.alternative_titles && movie.alternative_titles.titles) || [])
    .filter((t) => ['FR', 'BE', 'CH', 'CA'].includes(t.iso_3166_1))
    .map((t) => t.title);
  const crew = ((movie.credits && movie.credits.crew) || []).filter((c) => c.job === 'Director');
  const matches = (t) => Boolean(t) && compact(t) === compact(film.title);
  const mainTitle = titles.some(matches);
  const sameTitle = mainTitle || otherTitles.some(matches);
  const sameDirector = crew.some((c) => film.directors.some((d) => sameName(d, c.name) || sameName(d, c.original_name)));
  // TMDB can report 0 minutes in one language and the real length in another.
  const runtime = movie.runtime || (((movie.translations && movie.translations.translations) || []).map((t) => t.data && t.data.runtime).find((n) => n > 0) ?? 0);
  const ratio = runtime > 0 ? film.seconds / 60 / runtime : null;
  const sameLength = ratio != null && ratio > 0.86 && ratio < 1.08;
  const noDirector = film.directors.length === 0 || crew.length === 0;
  const actors = ((movie.credits && movie.credits.cast) || []).slice(0, 25);
  const castHits = film.cast.filter((n) => actors.some((a) => sameName(n, a.name) || sameName(n, a.original_name))).length;
  const samePeople = sameDirector || castHits >= 2;
  if (!((samePeople && (sameTitle || sameLength)) || (noDirector && sameTitle && sameLength))) return null;
  const score = (sameDirector ? 8 : 0) + Math.min(castHits, 3) * 3 + (mainTitle ? 5 : sameTitle ? 3 : 0) + (sameLength ? 1 : 0);
  return { id: movie.id, score, off: ratio == null ? 1 : Math.abs(ratio - 0.96), votes: movie.vote_count || 0 };
}

async function best(results, film, tmdb) {
  const found = [];
  for (const result of results) {
    const candidate = await judge({ id: result.id, frTitle: result.title }, film, tmdb);
    if (candidate) found.push(candidate);
  }
  found.sort((a, b) => b.score - a.score || a.off - b.off || b.votes - a.votes);
  return found.length ? found[0].id : null;
}

export async function matchFilm(film, tmdb) {
  const search = await tmdb('/search/movie', { query: film.title, language: 'fr-FR', include_adult: 'false' });
  const byTitle = await best((search.results || []).slice(0, 6), film, tmdb);
  if (byTitle || film.directors.length === 0) return byTitle;

  // Auvio's title is sometimes a short form ("Calamity"): look through the director's own films for it.
  const people = await tmdb('/search/person', { query: film.directors[0], include_adult: 'false' });
  const person = (people.results || [])[0];
  if (!person) return null;
  const credits = await tmdb(`/person/${person.id}/movie_credits`, { language: 'fr-FR' });
  const wanted = compact(film.title);
  const own = (credits.crew || [])
    .filter((c) => c.job === 'Director' && compact(c.title))
    .filter((c) => compact(c.title).startsWith(wanted) || wanted.startsWith(compact(c.title)));
  return best(own.slice(0, 4), film, tmdb);
}

// Returns { films: [{ tmdb, until, path, t, y, p, v }], cache } where `cache` is the new content of
// data/auvio.json. `previous` is its old content (or null).
export async function loadAuvio(previous, tmdb) {
  const today = new Date().toISOString().slice(0, 10);
  const cache = { ...((previous && previous.films) || {}) };
  const daysSince = (date) => (date ? (Date.now() - Date.parse(date)) / DAY_MS : Infinity);

  try {
    const listed = await listFilms();
    if (listed.size === 0) throw new Error('the Films page listed no films');
    console.log(`Auvio: ${listed.size} films listed`);
    let failures = 0;
    await pool([...listed], 4, async ([id, path]) => {
      const old = cache[id];
      // Look again when new, when the end date is near or past (rights get extended), or to retry a miss.
      const expiring = old && old.x && Date.parse(old.x) - Date.now() < 2 * DAY_MS;
      const retryMiss = old && !old.tmdb && daysSince(old.c) >= RETRY_UNMATCHED_DAYS;
      if (old && !expiring && !retryMiss) {
        old.s = today;
        return;
      }
      try {
        const content = (await auvio(`/pages${path}`)).content;
        const entry = { s: today, c: today, x: content.publishedTo, tmdb: null };
        if (!content.isPremium && content.duration >= MIN_SECONDS) {
          entry.tmdb = old && old.tmdb ? old.tmdb : await matchFilm({
            title: content.title,
            seconds: content.duration,
            ...people(content.casting),
          }, tmdb);
        }
        if (entry.tmdb) {
          entry.path = path;
          const movie = old && old.tmdb === entry.tmdb && old.t ? old : await tmdb(`/movie/${entry.tmdb}`, { language: 'en-US' });
          Object.assign(entry, {
            t: movie.t || movie.title,
            y: movie.y || Number((movie.release_date || '').slice(0, 4)) || undefined,
            p: movie.p || movie.poster_path || undefined,
            v: movie.v ?? movie.vote_count ?? 0,
          });
        }
        cache[id] = entry;
      } catch (err) {
        failures++;
        console.log(`::warning::Auvio film ${id} skipped: ${err.message}`);
      }
    });
    if (failures > listed.size / 2) console.log('::warning::Most Auvio lookups failed; the service may have changed.');
  } catch (err) {
    console.log(`::warning::Auvio unavailable, keeping what was known: ${err.message}`);
  }

  // Forget films that have expired or have not been listed for a while.
  for (const [id, entry] of Object.entries(cache)) {
    const expired = entry.x && Date.parse(entry.x) < Date.now();
    if (expired || daysSince(entry.s) > KEEP_UNSEEN_DAYS) delete cache[id];
  }

  const entries = Object.values(cache);
  const films = entries.filter((e) => e.tmdb).map((e) => ({ tmdb: e.tmdb, until: e.x, path: e.path, t: e.t, y: e.y, p: e.p, v: e.v }));
  console.log(`Auvio: ${films.length} films matched to TMDB, ${entries.length - films.length} not matched or not eligible`);
  return { films, cache: { version: 1, films: cache } };
}
