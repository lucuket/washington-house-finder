"""Listing data layer for Washington Home Search.

Single place that knows how listings are normalized, stored, merged, and
persisted. It has no web-framework or scraping dependencies so the API
(``app.py``), the refresh CLI (``scraper.py``), the validator
(``validate_data.py``), and the tests can all share it.

Storage model
-------------
* ``properties.json``       Listing data. Published with the static site, so it
                            never holds personal research once written by this
                            module (favorite/rating/notes are reset to defaults).
* ``data/user_state.json``  Personal favorites, ratings, and notes keyed by
                            listing ID. Git-ignored; written atomically and
                            tiny, so toggling a favorite never rewrites the
                            multi-megabyte listing file.

Missing numeric specifications are stored as ``0`` plus the field name in the
listing's ``unknown_fields`` list; use :func:`has_metric` to tell an unknown
value from a reported zero.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
import threading
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional

logger = logging.getLogger("washington-home-search.datastore")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROPERTIES_FILE = os.path.join(BASE_DIR, "properties.json")
DATA_JS_FILE = os.path.join(BASE_DIR, "data.js")
USER_STATE_FILE = os.path.join(BASE_DIR, "data", "user_state.json")
SNAPSHOT_FILE = os.path.join(BASE_DIR, "data", "listing_snapshot.json")
INDEX_FILE = os.path.join(BASE_DIR, "index.html")

USER_FIELDS = ("favorite", "rating", "user_notes")
USER_DEFAULTS: Dict[str, Any] = {"favorite": False, "rating": 0, "user_notes": ""}

# Numeric specs that may be unknown (zero + entry in ``unknown_fields``).
METRIC_FIELDS = ("beds", "baths", "sqft", "lot_sqft", "year_built", "hoa", "garage")

# Provenance fields passed through untouched when a listing carries them.
PASSTHROUGH_FIELDS = (
    "unknown_fields", "source", "source_property_id", "source_listing_id",
    "status", "mls_status", "source_updated_at", "snapshot_date", "last_observed", "features",
)

# Rough bounding box for Washington state; coordinates outside are rejected.
WA_LAT_RANGE = (45.4, 49.1)
WA_LNG_RANGE = (-124.9, -116.8)


# -----------------------------------------------------------------------------
# Coercion helpers
# -----------------------------------------------------------------------------

def to_float(value: Any, default: float = 0.0) -> float:
    """Best-effort float conversion that never raises and rejects NaN/inf."""
    if value is None or isinstance(value, bool):
        return default
    try:
        if isinstance(value, str):
            value = value.replace(",", "").replace("$", "").strip()
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def to_int(value: Any, default: int = 0) -> int:
    """Best-effort int conversion (truncating) that never raises."""
    return int(to_float(value, float(default)))


def has_metric(listing: Dict[str, Any], field: str) -> bool:
    """True when ``field`` holds a reported value rather than an unknown.

    Listings that carry ``unknown_fields`` are authoritative; legacy records
    without it fall back to treating ``0`` as unknown.
    """
    value = listing.get(field)
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return False
    unknown = listing.get("unknown_fields")
    if isinstance(unknown, list):
        return field not in unknown
    return value > 0


def stable_listing_id(address: str, city: str, price: int = 0) -> str:
    """Deterministic, price-independent ID for a listing that arrives without one.

    ``price`` is retained as an optional parameter for backward compatibility
    with callers, but is intentionally excluded from the hash so price changes
    never fork a listing's identity.
    """
    _ = price
    norm_addr = " ".join(str(address or "").strip().lower().split())
    norm_city = " ".join(str(city or "").strip().lower().split())
    digest = hashlib.md5(f"{norm_addr}_{norm_city}".encode(), usedforsecurity=False).hexdigest()
    return f"prop_{digest[:12]}"


def clean_photos(photos: Any) -> List[str]:
    """Return de-duplicated http(s) photo URLs from a list or legacy string."""
    if isinstance(photos, str):
        try:
            photos = json.loads(photos.replace("'", '"'))
        except ValueError:
            photos = [p.strip() for p in photos.split(",") if p.strip()]
    if not isinstance(photos, (list, tuple)):
        return []
    seen = set()
    out: List[str] = []
    for photo in photos:
        text = str(photo).strip()
        if text.startswith(("http://", "https://")) and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _coordinate(value: Any, bounds: tuple) -> Optional[float]:
    if value is None or value == "":
        return None
    number = to_float(value, float("nan"))
    if not math.isfinite(number) or not bounds[0] <= number <= bounds[1]:
        return None
    return number


def normalize_property(item: Dict[str, Any]) -> Dict[str, Any]:
    """Coerce a raw record into the strict listing schema.

    Never raises on malformed numeric fields; unusable values become ``0`` /
    ``None``. Raises ``ValueError`` only if ``item`` is not a mapping.
    """
    if not isinstance(item, dict):
        raise ValueError("listing record must be an object")

    address = str(item.get("address") or "").strip() or "Address Available On Request"
    city = (str(item.get("city") or "").strip() or "Washington").title()
    price = max(0, to_int(item.get("price")))
    baths = to_float(item.get("baths"))
    if baths.is_integer():
        baths = int(baths)  # keep whole-number baths as "2", not "2.0", in JSON

    res: Dict[str, Any] = {
        "id": str(item.get("id") or stable_listing_id(address, city, price)),
        "address": address,
        "city": city,
        "state": str(item.get("state") or "WA"),
        "zip": str(item.get("zip") or ""),
        "price": price,
        "beds": to_int(item.get("beds")),
        "baths": baths,
        "sqft": to_int(item.get("sqft")),
        "lot_sqft": to_int(item.get("lot_sqft")),
        "year_built": to_int(item.get("year_built")),
        "hoa": to_int(item.get("hoa")),
        "garage": max(0, to_int(item.get("garage"))),
        "description": str(item.get("description") or ""),
        "url": str(item.get("url") or ""),
        "photos": clean_photos(item.get("photos", [])),
        "latitude": _coordinate(item.get("latitude"), WA_LAT_RANGE),
        "longitude": _coordinate(item.get("longitude"), WA_LNG_RANGE),
        "favorite": bool(item.get("favorite", False)),
        "rating": min(5, max(0, to_int(item.get("rating")))),
        "user_notes": str(item.get("user_notes") or ""),
    }
    # A coordinate is only meaningful as a pair.
    if res["latitude"] is None or res["longitude"] is None:
        res["latitude"] = res["longitude"] = None

    if "broadband" in item:
        res["broadband"] = item["broadband"]
    for field in PASSTHROUGH_FIELDS:
        if field in item:
            res[field] = item[field]
    # An omitted/invalid metric must never become a reported zero during coercion.
    supplied_unknown = item.get("unknown_fields")
    unknown = list(dict.fromkeys(f for f in supplied_unknown if f in METRIC_FIELDS)) if isinstance(supplied_unknown, list) else []
    for field in METRIC_FIELDS:
        raw = to_float(item.get(field), float("nan"))
        invalid = (not math.isfinite(raw) or raw < 0
                   or (field in ("sqft", "year_built") and raw == 0))
        legacy_zero = not isinstance(supplied_unknown, list) and raw == 0
        if invalid or legacy_zero or field in unknown:
            res[field] = 0
            if field not in unknown:
                unknown.append(field)
    res["unknown_fields"] = unknown
    return res


# -----------------------------------------------------------------------------
# Atomic file writes
# -----------------------------------------------------------------------------

def atomic_write_text(path: str, text: str) -> None:
    """Write ``text`` to ``path`` so readers never observe a partial file."""
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".tmp-", suffix=".part")
    handle = None
    try:
        handle = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        with handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        if handle is None:
            os.close(fd)
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def publishable_listings(listings: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Listings with personal research fields reset to defaults."""
    return [{**p, **USER_DEFAULTS} for p in listings]


def write_listings(listings: Iterable[Dict[str, Any]], path: str = PROPERTIES_FILE) -> None:
    """Persist publishable listing data (personal research fields reset)."""
    publishable = publishable_listings(listings)
    atomic_write_text(path, json.dumps(publishable, indent=2, ensure_ascii=False))


# -----------------------------------------------------------------------------
# Store
# -----------------------------------------------------------------------------

@dataclass
class MergeResult:
    added: int = 0
    updated: int = 0
    removed: int = 0

    @property
    def total(self) -> int:
        return self.added + self.updated + self.removed


@dataclass
class ReplaceResult:
    total: int = 0
    added: int = 0
    updated: int = 0
    previous_count: int = 0
    previous_ids_preserved: int = 0


class PropertyStore:
    """Thread-safe in-memory listing store with personal-research overlay.

    Records are treated as immutable: updates replace the dict, so lists
    returned by :meth:`all` stay internally consistent for concurrent readers.
    """

    def __init__(self, properties_file: str = PROPERTIES_FILE,
                 user_state_file: str = USER_STATE_FILE) -> None:
        self.properties_file = properties_file
        self.user_state_file = user_state_file
        self._lock = threading.RLock()
        self._listings: List[Dict[str, Any]] = []
        self._index: Dict[str, int] = {}
        self._user_state: Dict[str, Dict[str, Any]] = {}
        self.write_blocked = True  # Load both files successfully before saving either.
        # Bumped on every change so callers can cache derived payloads.
        self.version = 0

    # -- loading ---------------------------------------------------------------

    def load(self, *, include_user_state: bool = True) -> int:
        """(Re)load listings and user state from disk; returns listing count.

        A missing or unreadable listing file leaves the store empty but never
        touches the file on disk. Individual malformed records are skipped
        with a warning instead of discarding the whole dataset.
        """
        raw: List[Any] = []
        damaged = False
        try:
            with open(self.properties_file, "r", encoding="utf-8") as handle:
                loaded = json.load(handle)
            if isinstance(loaded, list):
                raw = loaded
            else:
                damaged = True
                logger.error("%s must contain a JSON array", self.properties_file)
        except FileNotFoundError:
            logger.warning("Properties file not found at %s", self.properties_file)
        except (OSError, ValueError) as exc:
            damaged = True
            logger.error("Failed to read %s: %s", self.properties_file, exc)

        listings: List[Dict[str, Any]] = []
        skipped = 0
        for record in raw:
            try:
                listings.append(normalize_property(record))
            except ValueError:
                skipped += 1
        if skipped:
            logger.warning("Skipped %d malformed listing records", skipped)

        with self._lock:
            self.write_blocked = True
            self._user_state = {}
            if include_user_state:
                try:
                    self._user_state = self._read_user_state()
                except (OSError, ValueError) as exc:
                    logger.error("Failed to read %s: %s", self.user_state_file, exc)
                    damaged = True
                self.write_blocked = damaged or bool(skipped)
                if not self.write_blocked:
                    self._migrate_legacy_user_state(listings)
            else:
                listings = publishable_listings(listings)
            self._listings = [self._with_user_state(p) for p in listings]
            self._reindex()
            self.version += 1
        logger.info("Loaded %d listings from %s", len(self._listings), self.properties_file)
        return len(self._listings)

    def _read_user_state(self) -> Dict[str, Dict[str, Any]]:
        try:
            with open(self.user_state_file, "r", encoding="utf-8") as handle:
                state = json.load(handle)
            if not isinstance(state, dict) or not all(isinstance(v, dict) for v in state.values()):
                raise ValueError("expected a mapping of listing IDs to research records")
            return state
        except FileNotFoundError:
            return {}

    def _require_writable(self) -> None:
        if self.write_blocked:
            raise RuntimeError("Store is read-only or did not load cleanly. Check the source files before saving.")

    def _migrate_legacy_user_state(self, listings: List[Dict[str, Any]]) -> None:
        """Copy research stored inside properties.json (older versions) into
        the user-state file so it is no longer tied to the published data."""
        migrated = False
        for p in listings:
            if p["id"] in self._user_state:
                continue
            if any(p[f] != USER_DEFAULTS[f] for f in USER_FIELDS):
                self._user_state[p["id"]] = {f: p[f] for f in USER_FIELDS}
                migrated = True
        if migrated:
            self._save_user_state()
            logger.info("Migrated legacy favorites/ratings/notes to %s", self.user_state_file)

    def _save_user_state(self, state: Optional[Dict[str, Dict[str, Any]]] = None) -> None:
        self._require_writable()
        atomic_write_text(self.user_state_file,
                          json.dumps(self._user_state if state is None else state,
                                     indent=2, ensure_ascii=False, sort_keys=True))

    def _with_user_state(self, listing: Dict[str, Any]) -> Dict[str, Any]:
        state = self._user_state.get(listing["id"])
        if not state:
            return listing
        merged = dict(listing)
        if isinstance(state.get("favorite"), bool):
            merged["favorite"] = state["favorite"]
        if isinstance(state.get("rating"), int) and not isinstance(state["rating"], bool):
            merged["rating"] = min(5, max(0, state["rating"]))
        if isinstance(state.get("user_notes"), str):
            merged["user_notes"] = state["user_notes"]
        return merged

    def _reindex(self) -> None:
        self._index = {p["id"]: i for i, p in enumerate(self._listings)}

    # -- reads -----------------------------------------------------------------

    def all(self) -> List[Dict[str, Any]]:
        """Snapshot list of listings. Callers must not mutate the records."""
        with self._lock:
            return list(self._listings)

    def get(self, listing_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            pos = self._index.get(listing_id)
            return self._listings[pos] if pos is not None else None

    def __len__(self) -> int:
        with self._lock:
            return len(self._listings)

    # -- writes ----------------------------------------------------------------

    def update_user(self, listing_id: str, *, rating: Optional[int] = None,
                    user_notes: Optional[str] = None,
                    favorite: Optional[bool] = None) -> Optional[Dict[str, Any]]:
        """Apply personal research changes; returns the new record or ``None``."""
        with self._lock:
            pos = self._index.get(listing_id)
            if pos is None:
                return None
            current = self._listings[pos]
            updated = dict(current)
            if rating is not None:
                updated["rating"] = min(5, max(0, int(rating)))
            if user_notes is not None:
                updated["user_notes"] = str(user_notes)
            if favorite is not None:
                updated["favorite"] = bool(favorite)
            next_state = {**self._user_state, listing_id: {f: updated[f] for f in USER_FIELDS}}
            self._save_user_state(next_state)
            self._user_state = next_state
            self._listings[pos] = updated
            self.version += 1
            return updated

    def toggle_favorite(self, listing_id: str, value: Optional[bool] = None) -> Optional[Dict[str, Any]]:
        with self._lock:
            current = self.get(listing_id)
            if current is None:
                return None
            target = (not current["favorite"]) if value is None else value
            return self.update_user(listing_id, favorite=target)

    @staticmethod
    def _unique_source_index(listings: Iterable[Dict[str, Any]]) -> Dict[str, int]:
        """Map unambiguous ``source_property_id`` values to their list index."""
        by_source: Dict[str, int] = {}
        seen: set = set()
        for idx, p in enumerate(listings):
            src = str(p.get("source_property_id") or "")
            if not src:
                continue
            if src in seen:
                by_source.pop(src, None)
            else:
                seen.add(src)
                by_source[src] = idx
        return by_source

    @staticmethod
    def _claim_unique_id(new: Dict[str, Any], claimed_ids: set) -> str:
        """Assign a collision-free ID to a genuinely new listing."""
        candidate = new["id"]
        if candidate in claimed_ids:
            candidate = stable_listing_id(f"{new['address']}|{new.get('url', '')}", new["city"])
        suffix = 2
        while candidate in claimed_ids:
            candidate = stable_listing_id(
                f"{new['address']}|{new.get('url', '')}|{suffix}", new["city"])
            suffix += 1
        claimed_ids.add(candidate)
        return candidate

    @staticmethod
    def _assert_unique_ids(listings: List[Dict[str, Any]]) -> None:
        seen: set = set()
        for p in listings:
            lid = p["id"]
            if lid in seen:
                raise ValueError(f"Duplicate listing ID detected before save: {lid}")
            seen.add(lid)

    def prepare_merge(self, scraped: Iterable[Dict[str, Any]], *,
                      inactive_listings=frozenset()) -> tuple[List[Dict[str, Any]], MergeResult]:
        """Build a merged listing candidate without touching disk."""
        result = MergeResult()
        with self._lock:
            merged = list(self._listings)
            by_url = {p["url"]: i for i, p in enumerate(merged) if p.get("url")}
            by_source = self._unique_source_index(merged)
            claimed_ids = {p["id"] for p in merged}
            refreshed_indices: set = set()
            seen_incoming_urls: set = set()

            for raw in scraped:
                new = normalize_property(raw)
                url = new.get("url") or ""
                if not url or url in seen_incoming_urls:
                    continue  # Cannot be matched/linked, or duplicate within batch.
                seen_incoming_urls.add(url)

                pos = by_url.get(url)
                if pos is None:
                    src = str(new.get("source_property_id") or "")
                    candidate = by_source.get(src) if src else None
                    if candidate is not None and candidate not in refreshed_indices:
                        pos = candidate

                if pos is not None:
                    old = merged[pos]
                    old_url = old.get("url") or ""
                    if old_url and old_url != url and by_url.get(old_url) == pos:
                        del by_url[old_url]
                    by_url[url] = pos
                    new["id"] = old["id"]
                    for field in USER_FIELDS:
                        new[field] = old[field]
                    merged[pos] = new
                    refreshed_indices.add(pos)
                    result.updated += 1
                else:
                    new["id"] = self._claim_unique_id(new, claimed_ids)
                    pos = len(merged)
                    by_url[url] = pos
                    merged.append(self._with_user_state(new))
                    refreshed_indices.add(pos)
                    result.added += 1

            if inactive_listings:
                kept = [
                    p for idx, p in enumerate(merged)
                    if idx in refreshed_indices
                    or (p["url"], p.get("source_listing_id")) not in inactive_listings
                ]
                if not kept and merged:
                    raise ValueError("Refusing to remove the entire inventory on a partial refresh")
                result.removed = len(merged) - len(kept)
                merged = kept

            self._assert_unique_ids(merged)
            return merged, result

    def prepare_replace(self, scraped: Iterable[Dict[str, Any]]) -> tuple[List[Dict[str, Any]], ReplaceResult]:
        """Build a replacement listing candidate without touching disk."""
        with self._lock:
            previous = list(self._listings)
            by_url = {p["url"]: p for p in previous if p.get("url")}
            by_source_idx = self._unique_source_index(previous)
            by_source_id = {src: previous[idx] for src, idx in by_source_idx.items()}

            result = ReplaceResult(previous_count=len(previous))
            replaced: List[Dict[str, Any]] = []
            seen_urls: set = set()
            claimed_ids: set = set()
            for raw in scraped:
                new = normalize_property(raw)
                url = new.get("url") or ""
                if not url or url in seen_urls:
                    continue
                seen_urls.add(url)
                old = by_url.get(url)
                if old is None:
                    src = str(new.get("source_property_id") or "")
                    candidate = by_source_id.get(src) if src else None
                    if candidate is not None and candidate["id"] not in claimed_ids:
                        old = candidate
                if old is not None and old["id"] not in claimed_ids:
                    claimed_ids.add(old["id"])
                    new["id"] = old["id"]
                    for field in USER_FIELDS:
                        new[field] = old[field]
                    result.updated += 1
                    result.previous_ids_preserved += 1
                    replaced.append(new)
                else:
                    new["id"] = self._claim_unique_id(new, claimed_ids)
                    result.added += 1
                    replaced.append(self._with_user_state(new))
            if not replaced:
                raise ValueError("Refusing to replace listings with an empty snapshot")
            replaced.sort(key=lambda p: (p.get("city", ""), p.get("address", ""),
                                         p.get("price", 0), p.get("url", "")))
            self._assert_unique_ids(replaced)
            result.total = len(replaced)
            return replaced, result

    def commit_listings(self, listings: List[Dict[str, Any]]) -> None:
        """Atomically persist a validated listing candidate and update memory."""
        with self._lock:
            self._require_writable()
            self._assert_unique_ids(listings)
            write_listings(listings, self.properties_file)
            self._listings = list(listings)
            self._reindex()
            self.version += 1

    def merge(self, scraped: Iterable[Dict[str, Any]], *, inactive_listings=frozenset()) -> MergeResult:
        """Merge freshly collected listings, matched by URL or unique source_property_id.

        Matches keep their existing ID and personal research; new URLs are
        appended. Unseen homes stay unless the source explicitly reports
        their exact URL and listing ID as inactive. Persists
        ``properties.json`` atomically.
        """
        with self._lock:
            self._require_writable()
            merged, result = self.prepare_merge(scraped, inactive_listings=inactive_listings)
            if result.total:
                self.commit_listings(merged)
        return result

    def replace(self, scraped: Iterable[Dict[str, Any]]) -> ReplaceResult:
        """Replace the dataset with ``scraped``, preserving identity/research.

        A scraped listing matched by URL (or, when its URL changed, by a
        unique ``source_property_id``) keeps the previous listing's ``id``
        and ``USER_FIELDS``. Duplicates by URL are dropped (first wins),
        the result is sorted by ``(city, address, price, url)``, and
        ``properties.json`` is persisted atomically.
        """
        with self._lock:
            self._require_writable()
            replaced, result = self.prepare_replace(scraped)
            self.commit_listings(replaced)
            return result
