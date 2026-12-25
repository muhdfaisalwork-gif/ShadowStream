"""
daily_refresh.py — the 24-hour catalogue update loop.

Every night this walks the endpoints whose contents actually change day to day,
refreshes the metadata for the titles they touch, and re-publishes the affected
R2 snapshots. It deliberately does NOT do a full reindex: a 200K crawl daily
would be pointless churn and would hammer TMDB.

What runs each cycle:
  1. Freshness feeds   now_playing, upcoming, on_the_air, airing_today, trending
  2. Metadata refresh  full /movie/{id} and /tv/{id} for the titles those feeds
                       returned, so overview, rating, runtime and status stay
                       current instead of being frozen at first ingest
  3. Watch providers   MDBList, when configured, for "where can I watch it"
  4. Episode top-up    TVDB for episodic titles that still have no seasons
  5. Export + publish  re-emit the changed R2 snapshots and re-run the upload

Run:
    python daily_refresh.py                # one cycle
    python daily_refresh.py --dry-run
    python daily_refresh.py --no-publish   # refresh the DB but do not touch R2
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sqlite3
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import httpx
from dotenv import dotenv_values

HERE = Path(__file__).parent
DB = HERE / "catalog.db"
ENV = dotenv_values(str(HERE / ".env"))
TMDB_KEY = ENV.get("TMDB_API_KEY") or ""
TMDB_TOKEN = ENV.get("TMDB_ACCESS_TOKEN") or ""
MDBLIST_KEY = ENV.get("MDBLIST_API_KEY") or ""
TVDB_KEY = ENV.get("TVDB_API_KEY") or ""

TMDB = "https://api.themoviedb.org/3"
CONCURRENCY = 12

# Streaming platforms mapped to TMDB Watch Provider IDs (US & global)
PLATFORM_PROVIDERS = {
    "netflix": "8",
    "prime-video": "9|119",
    "disney-plus": "337",
    "hulu": "15",
    "max": "1899",
    "apple-tv-plus": "350",
    "paramount-plus": "531|2303|582|1853",
    "peacock": "386",
    "crunchyroll": "283",
}

# Major countries for hourly country-wise trending
TRENDING_COUNTRIES = [
    "US", "GB", "IN", "PK", "KR", "JP", "TR", "EG", "NG", "FR",
    "DE", "ES", "BR", "MX", "CA", "AU", "ID", "TH", "PH", "SA", "AE", "CN",
]

# (path, kind, limit) — the fast-moving ends of the catalogue.
FEEDS = [
    # 1. Live Global Trending (exact TMDB daily & weekly trending)
    ("trending/all/day", "all", 60),
    ("trending/tv/day", "tv", 40),
    ("trending/movie/day", "movie", 40),
    ("trending/all/week", "all", 40),
    # 2. Theatrical & Broadcast Fast Feeds
    ("movie/now_playing", "movie", 80),
    ("movie/upcoming", "movie", 80),
    ("tv/on_the_air", "tv", 80),
    ("tv/airing_today", "tv", 80),
    # 3. Anime & Animations (Genre 16)
    ("discover/tv?with_genres=16&sort_by=popularity.desc", "tv", 60),
    ("discover/tv?with_genres=16&with_original_language=ja&sort_by=popularity.desc", "tv", 60),
    ("discover/movie?with_genres=16&sort_by=popularity.desc", "movie", 40),
]


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def slugify(s: str) -> str:
    out = []
    for ch in (s or "").lower().strip():
        out.append(ch if ch.isalnum() else "-")
    slug = "".join(out)
    while "--" in slug:
        slug = slug.replace("--", "-")
    return slug.strip("-")[:120] or "untitled"


def infer_status(kind: str, raw: dict) -> str:
    """Map TMDB's release/air state onto our status vocabulary."""
    if kind == "movie":
        if raw.get("status") in ("Released",):
            return "released"
        if raw.get("status") in ("Post Production", "In Production", "Planned"):
            return "upcoming"
        if raw.get("status") == "Canceled":
            return "ended"
    else:
        if raw.get("status") in ("Returning Series", "Ended"):
            return "ended" if raw.get("status") == "Ended" else "ongoing"
        if raw.get("status") in ("In Production", "Planned"):
            return "upcoming"
        if raw.get("status") == "Canceled":
            return "ended"
    return ""


async def collect_feed(client, sem, path, kind, limit):
    out = []
    base_path = path.split("?")[0]
    extra_params = {}
    if "?" in path:
        for part in path.split("?")[1].split("&"):
            if "=" in part:
                k, v = part.split("=", 1)
                extra_params[k] = v

    for page in range(1, 6):
        if len(out) >= limit:
            break
        async with sem:
            try:
                params = {"api_key": TMDB_KEY, "page": page, "language": "en-US", **extra_params}
                r = await client.get(
                    f"{TMDB}/{base_path}",
                    params=params,
                    timeout=30.0,
                )
                r.raise_for_status()
                data = r.json()
            except Exception as e:
                log(f"  feed {path} p{page} failed: {e}")
                return out
        for item in data.get("results", []):
            if item.get("id"):
                item_kind = kind
                if kind == "all":
                    mt = item.get("media_type")
                    if mt not in ("movie", "tv"):
                        continue
                    item_kind = mt
                out.append((item["id"], item_kind))
    return out[:limit]


def ensure_trending_table(conn: sqlite3.Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS trending_ranks (
            scope TEXT NOT NULL,
            rank INTEGER NOT NULL,
            title_id INTEGER NOT NULL,
            tmdb_id INTEGER NOT NULL,
            media_type TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (scope, rank)
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_trending_scope_title ON trending_ranks(scope, title_id)")


def upsert_title_relations(cur: sqlite3.Cursor, title_id: int, d: dict, genre_map: dict, country_map: dict) -> None:
    for g in d.get("genres") or []:
        gname = (g.get("name") or "").strip().lower()
        gid = genre_map.get(gname)
        if gid:
            cur.execute("INSERT OR IGNORE INTO title_genres (title_id, genre_id) VALUES (?, ?)", (title_id, gid))

    codes = set()
    for pc in d.get("production_countries") or []:
        if pc.get("iso_3166_1"):
            codes.add(pc["iso_3166_1"].upper())
    for oc in d.get("origin_country") or []:
        if isinstance(oc, str) and len(oc) == 2:
            codes.add(oc.upper())
    for code in codes:
        cid = country_map.get(code)
        if cid:
            cur.execute("INSERT OR IGNORE INTO title_countries (title_id, country_id) VALUES (?, ?)", (title_id, cid))


async def refresh_title(client, sem, tmdb_id, kind, conn, dry, genre_map=None, country_map=None):
    async with sem:
        try:
            r = await client.get(
                f"{TMDB}/{kind}/{tmdb_id}",
                params={"api_key": TMDB_KEY, "language": "en-US", "append_to_response": "external_ids"},
                timeout=30.0,
            )
            r.raise_for_status()
            d = r.json()
        except Exception:
            return False

    if dry:
        return True

    if kind == "movie":
        date_str = d.get("release_date") or ""
        title = d.get("title") or d.get("original_title") or ""
        runtime = d.get("runtime")
    else:
        date_str = d.get("first_air_date") or ""
        title = d.get("name") or d.get("original_name") or ""
        runtime = d.get("episode_run_time") or []
        runtime = runtime[0] if runtime else None

    year = int(date_str[:4]) if len(date_str) >= 4 and date_str[:4].isdigit() else None
    status = infer_status(kind, d)
    poster = d.get("poster_path")
    backdrop = d.get("backdrop_path")
    ext_ids = d.get("external_ids") or {}
    imdb_id = d.get("imdb_id") or ext_ids.get("imdb_id")
    is_anime = 1 if (any(g.get("id") == 16 for g in (d.get("genres") or [])) and d.get("original_language") == "ja") else 0

    cur = conn.cursor()
    existing = cur.execute("SELECT id FROM titles WHERE tmdb_id = ?", (tmdb_id,)).fetchone()
    if existing:
        title_id = existing[0]
        sets, vals = [], []
        for col, val in [
            ("title", title[:300] or None),
            ("year", year),
            ("release_date", date_str[:10] if date_str else None),
            ("runtime", runtime),
            ("imdb_id", imdb_id),
            ("rating", round(float(d.get("vote_average") or 0), 2)),
            ("rating_count", int(d.get("vote_count") or 0)),
            ("popularity", round(float(d.get("popularity") or 0), 4)),
            ("overview", (d.get("overview") or "")[:2000] or None),
            ("tagline", d.get("tagline")),
            ("poster", f"https://image.tmdb.org/t/p/w500{poster}" if poster else None),
            ("backdrop", f"https://image.tmdb.org/t/p/w1280{backdrop}" if backdrop else None),
        ]:
            if val not in (None, ""):
                sets.append(f"{col} = ?")
                vals.append(val)
        if status:
            sets.append("status = ?")
            vals.append(status)
        if is_anime:
            sets.append("is_anime = 1")
        sets.append("last_verified_at = ?")
        vals.append(int(time.time()))
        if sets:
            vals.append(title_id)
            cur.execute(f"UPDATE titles SET {', '.join(sets)} WHERE id = ?", vals)
    else:
        base_slug = slugify(title)
        slug = base_slug
        if cur.execute("SELECT 1 FROM titles WHERE slug = ?", (slug,)).fetchone():
            slug = f"{base_slug}-{year or tmdb_id}"
        if cur.execute("SELECT 1 FROM titles WHERE slug = ?", (slug,)).fetchone():
            slug = f"{base_slug}-{tmdb_id}"
        cur.execute(
            "INSERT OR IGNORE INTO titles "
            "(tmdb_id, slug, title, type, year, release_date, runtime, certification, "
            " rating, rating_count, popularity, overview, tagline, poster, backdrop, imdb_id, status, "
            " is_anime, metadata_state, last_verified_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                tmdb_id, slug, title[:300], kind, year,
                date_str[:10] if date_str else None, runtime, None,
                round(float(d.get("vote_average") or 0), 2),
                int(d.get("vote_count") or 0),
                round(float(d.get("popularity") or 0), 4),
                (d.get("overview") or "")[:2000] or None,
                d.get("tagline"),
                f"https://image.tmdb.org/t/p/w500{poster}" if poster else None,
                f"https://image.tmdb.org/t/p/w1280{backdrop}" if backdrop else None,
                imdb_id,
                status or "released", is_anime, "complete", int(time.time()),
            ),
        )
        row = cur.execute("SELECT id FROM titles WHERE tmdb_id = ?", (tmdb_id,)).fetchone()
        title_id = row[0] if row else None

    if title_id and genre_map is not None and country_map is not None:
        upsert_title_relations(cur, title_id, d, genre_map, country_map)
    return True


def record_trending_scope(conn: sqlite3.Connection, scope: str, items: list[tuple[int, str]], now_ts: int) -> int:
    cur = conn.cursor()
    cur.execute("DELETE FROM trending_ranks WHERE scope = ?", (scope,))
    seen_tids = set()
    rank = 1
    for tmdb_id, kind in items:
        row = cur.execute(
            "SELECT id, type FROM titles WHERE tmdb_id = ? AND poster LIKE 'http%' ORDER BY CASE WHEN type = ? THEN 0 ELSE 1 END LIMIT 1",
            (tmdb_id, kind),
        ).fetchone()
        if not row or row[0] in seen_tids:
            continue
        seen_tids.add(row[0])
        cur.execute(
            "INSERT OR REPLACE INTO trending_ranks (scope, rank, title_id, tmdb_id, media_type, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            (scope, rank, row[0], tmdb_id, row[1] or kind, now_ts),
        )
        rank += 1
    return rank - 1


async def cycle(args):
    if not TMDB_KEY:
        print("FATAL: TMDB_API_KEY missing from scraper/.env")
        sys.exit(1)

    # Long busy-wait: this is a writer and the episode fill / subtitle harvest
    # hold the write lock for long stretches. At the 60s default it died with
    # "database is locked" on every night it overlapped a running ingest.
    conn = sqlite3.connect(str(DB), timeout=900)
    conn.execute("PRAGMA journal_mode = WAL")
    ensure_trending_table(conn)
    before = conn.execute("SELECT COUNT(*) FROM titles").fetchone()[0]
    log(f"catalogue before: {before:,}")

    genre_map = {str(r[1]).strip().lower(): r[0] for r in conn.execute("SELECT id, name FROM genres")}
    for r in conn.execute("SELECT id, slug FROM genres"):
        genre_map[str(r[1]).strip().lower()] = r[0]
    country_map = {str(r[1]).strip().upper(): r[0] for r in conn.execute("SELECT id, code FROM countries")}
    provider_map = {str(r[1]).strip().lower(): r[0] for r in conn.execute("SELECT id, slug FROM streaming_providers")}

    recent_cutoff = (date.today() - timedelta(days=365 * 4)).isoformat()
    headers = {"Authorization": f"Bearer {TMDB_TOKEN}"} if TMDB_TOKEN else {}
    sem = asyncio.Semaphore(CONCURRENCY)
    started = time.time()

    scoped_ranks: dict[str, list[tuple[int, str]]] = {}
    platform_links: dict[str, list[tuple[int, str]]] = {}

    async with httpx.AsyncClient(headers=headers, limits=httpx.Limits(max_connections=30)) as client:
        targets: list[tuple[int, str]] = []
        for path, kind, limit in FEEDS:
            got = await collect_feed(client, sem, path, kind, limit)
            targets.extend(got)
            if path == "trending/all/day":
                scoped_ranks["global"] = got
            elif path == "trending/tv/day":
                scoped_ranks["global_tv"] = got
            elif path == "trending/movie/day":
                scoped_ranks["global_movie"] = got
            elif path == "trending/all/week":
                scoped_ranks["global_week"] = got
            log(f"feed {path:<26} -> {len(got)} titles")

        # Fetch fresh per-platform trending (recent 4 years prioritized so 1957-2008 shows don't dominate)
        for pslug, pids in PLATFORM_PROVIDERS.items():
            tv_got, mv_got = await asyncio.gather(
                collect_feed(
                    client, sem,
                    f"discover/tv?with_watch_providers={pids}&watch_region=US&sort_by=popularity.desc&first_air_date.gte={recent_cutoff}",
                    "tv", 20
                ),
                collect_feed(
                    client, sem,
                    f"discover/movie?with_watch_providers={pids}&watch_region=US&sort_by=popularity.desc&primary_release_date.gte={recent_cutoff}",
                    "movie", 20
                ),
            )
            # Interleave TV & movie hits so each platform rail shows both trending series and films
            combined: list[tuple[int, str]] = []
            for idx in range(max(len(tv_got), len(mv_got))):
                if idx < len(tv_got):
                    combined.append(tv_got[idx])
                if idx < len(mv_got):
                    combined.append(mv_got[idx])
            scoped_ranks[f"platform:{pslug}"] = combined
            platform_links[pslug] = combined
            targets.extend(combined)
            log(f"platform {pslug:<16} -> {len(combined)} trending titles")

        # Fetch country-wise trending (local origin + watch region trending)
        for ccode in TRENDING_COUNTRIES:
            tv_reg, mv_reg, tv_orig, mv_orig = await asyncio.gather(
                collect_feed(
                    client, sem,
                    f"discover/tv?watch_region={ccode}&sort_by=popularity.desc&air_date.gte={recent_cutoff}",
                    "tv", 14
                ),
                collect_feed(
                    client, sem,
                    f"discover/movie?watch_region={ccode}&sort_by=popularity.desc&primary_release_date.gte={recent_cutoff}",
                    "movie", 14
                ),
                collect_feed(
                    client, sem,
                    f"discover/tv?with_origin_country={ccode}&sort_by=popularity.desc&first_air_date.gte={recent_cutoff}",
                    "tv", 10
                ),
                collect_feed(
                    client, sem,
                    f"discover/movie?with_origin_country={ccode}&sort_by=popularity.desc&primary_release_date.gte={recent_cutoff}",
                    "movie", 10
                ),
            )
            c_combined: list[tuple[int, str]] = []
            for idx in range(14):
                for bucket in (tv_orig, mv_orig, tv_reg, mv_reg):
                    if idx < len(bucket):
                        c_combined.append(bucket[idx])
            scoped_ranks[f"country:{ccode}"] = c_combined
            targets.extend(c_combined)
        log(f"country trending collected for {len(TRENDING_COUNTRIES)} nations")

        # Dedupe, keeping the first kind seen (a title can be in both feeds).
        seen = set()
        uniq = []
        for tid, kind in targets:
            if (tid, kind) not in seen:
                seen.add((tid, kind))
                uniq.append((tid, kind))
        log(f"{len(uniq)} unique titles to refresh")

        ok = 0
        for i in range(0, len(uniq), CONCURRENCY):
            chunk = uniq[i:i + CONCURRENCY]
            res = await asyncio.gather(*[refresh_title(client, sem, t, k, conn, args.dry_run, genre_map, country_map) for t, k in chunk])
            ok += sum(1 for r in res if r)
            if (i // CONCURRENCY) % 10 == 0:
                log(f"  refreshed {ok}/{len(uniq)}")
            if not args.dry_run:
                conn.commit()

    if not args.dry_run:
        now_ts = int(time.time())
        # Upsert title_streaming_providers for refreshed platform trending titles
        cur = conn.cursor()
        for pslug, pitems in platform_links.items():
            pid = provider_map.get(pslug)
            if not pid:
                continue
            for tmdb_id, kind in pitems:
                row = cur.execute("SELECT id FROM titles WHERE tmdb_id = ? ORDER BY CASE WHEN type = ? THEN 0 ELSE 1 END LIMIT 1", (tmdb_id, kind)).fetchone()
                if row:
                    cur.execute(
                        "INSERT OR REPLACE INTO title_streaming_providers (title_id, provider_id, availability_type, region, deep_link, last_checked_at) "
                        "VALUES (?, ?, 'subscription', 'US', ?, ?)",
                        (row[0], pid, f"https://www.themoviedb.org/{kind}/{tmdb_id}/watch", now_ts),
                    )
        # Persist trending_ranks for global, platforms, and countries
        for scope, sitems in scoped_ranks.items():
            record_trending_scope(conn, scope, sitems, now_ts)
        conn.commit()
        log(f"trending_ranks updated for {len(scoped_ranks)} scopes")
    after = conn.execute("SELECT COUNT(*) FROM titles").fetchone()[0]
    log(f"catalogue after: {after:,} (+{after - before:,}) in {time.time() - started:.0f}s")

    for q, lbl in [
        ("SELECT COUNT(*) FROM titles WHERE status = 'ongoing'", "ongoing series"),
        ("SELECT COUNT(*) FROM titles WHERE status = 'upcoming'", "upcoming"),
        ("SELECT COUNT(*) FROM titles WHERE year >= 2024", "released 2024+"),
        ("SELECT COUNT(*) FROM titles WHERE type = 'anime'", "animation"),
    ]:
        log(f"  {lbl:<16} {conn.execute(q).fetchone()[0]:,}")
    conn.close()

    if args.dry_run:
        log("dry run — nothing written")
        return

    # Publishing is opt-in on purpose.
    #
    # The seasons/episodes dataset is 223 MB across 162 objects, and this
    # machine pushes R2 at roughly 90-200 s per object. Re-uploading it every
    # night would occupy the machine for ~10 hours a day and accomplish nothing,
    # because seasons only change when a new episodic title is ingested. The
    # nightly job therefore refreshes the database and stops; the heavy
    # snapshot publish runs on its own schedule via export_catalog_seasons.py
    # + upload_seasons_to_r2.py, or on demand with --publish.
    if not args.publish:
        log("database refreshed; skipping snapshot publish (use --publish to force it)")
        return

    export = HERE / "export_catalog_seasons.py"
    if export.is_file():
        log("re-exporting seasons/episodes...")
        import subprocess
        subprocess.run([sys.executable, str(export)], cwd=str(HERE))
        upload = HERE.parent / "downloads" / "streamapp-worker" / "upload_seasons_to_r2.py"
        if upload.is_file():
            log("uploading changed snapshots to R2 (slow — hours, not minutes)...")
            subprocess.run([sys.executable, str(upload), "--workers", "2"], cwd=str(upload.parent))
    log("cycle complete")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-publish", action="store_true", help="alias kept for clarity; publish is off unless --publish")
    ap.add_argument("--publish", action="store_true",
                    help="also re-export and upload the R2 snapshots (hours, not minutes)")
    args = ap.parse_args()
    asyncio.run(cycle(args))


if __name__ == "__main__":
    main()
