#!/usr/bin/env python3
"""Manufacturing Edge Store-and-Forward Worker (SQLite WAL -> PostgreSQL 17 COPY).

Requires: Python 3.11+, psycopg[binary] >= 3.2 (optional when testing SQLite helpers only).

Environment variables (never hardcode production credentials in source):
  EDGE_SQLITE_PATH        Local SQLite WAL buffer path (default: ./edge_buffer/trace_buffer.db)
  EDGE_PG_DSN             PostgreSQL/PgBouncer DSN. A server on another host needs
                          sslmode=verify-full (or verify-ca), otherwise the worker stops.
                          In a postgresql:// address write / and @ of the password as %2F and %40
  EDGE_PG_CONNECT_TIMEOUT Connection timeout in seconds (default: 5)
  EDGE_PG_ALLOW_PLAINTEXT 1 = accept a connection that is not verified, with a warning

Commands:
  python edge_store_and_forward.py [run] [--allow-plaintext]
  python edge_store_and_forward.py status
  python edge_store_and_forward.py rejected [--limit N]
  python edge_store_and_forward.py requeue (--id N [--id N ...] | --all)

A row the server can never accept does not stop the rows behind it. It is moved
to the local table "rejected" with the reason and the time, and is never deleted.
The same holds for rows that an earlier version of this worker left in the queue.

"status", "rejected" and "requeue" name the store they read. They never create one:
without a store they end with exit code 3 instead of answering 0 rows.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import ipaddress
import json
import numbers
import os
import random
import re
import sqlite3
import sys
import time
import uuid
from datetime import datetime, timezone
from typing import NamedTuple
from urllib.parse import unquote

SQLITE_PATH = os.environ.get("EDGE_SQLITE_PATH", "./edge_buffer/trace_buffer.db")
PG_DSN = os.environ.get("EDGE_PG_DSN", "")
PG_CONNECT_TIMEOUT = int(os.environ.get("EDGE_PG_CONNECT_TIMEOUT", "5"))

# Column limits of trace.test_measurements in sql/01_schema_core.sql. Change them together.
TEXT_LIMITS = {"test_step_code": 48, "spec_version": 32}
SMALLINT = range(-32768, 32768)

RETRY_FIRST_SECONDS = 3.0
RETRY_MAX_SECONDS = 60.0
# SQLSTATE classes that name the row: data exception, integrity constraint,
# program limit and an exception raised by a trigger.
ROW_FAULT_CLASSES = ("22", "23", "54", "P0")
# What reading or checking the values of one row can raise.
ROW_ERRORS = (ArithmeticError, KeyError, RecursionError, TypeError, ValueError)

# str() makes a text such as "b'T1'" of these, which nobody meant.
NO_TEXT = (bytes, bytearray, memoryview, set, frozenset, list, tuple, dict)

COLUMNS = ("meas_id", "plant_id", "exec_id", "unit_id", "test_step_code",
           "spec_version", "overall_pass", "measurements", "measured_at")


def generate_uuidv7() -> str:
    """Generate an RFC 9562 UUIDv7 string (48-bit Unix ms + version 7 + variant 10xx)."""
    ts_ms = time.time_ns() // 1_000_000
    rand_bytes = os.urandom(10)
    val = (ts_ms & 0xFFFFFFFFFFFF) << 80
    val |= (0x7 << 76) | ((int.from_bytes(rand_bytes[:2], "big") & 0x0FFF) << 64)
    val |= (0x2 << 62) | (int.from_bytes(rand_bytes[2:], "big") & 0x3FFFFFFFFFFFFFFF)
    return str(uuid.UUID(int=val))


def init_sqlite_buffer(db_path: str | None = None) -> sqlite3.Connection:
    """Open a thread-local SQLite WAL connection (create parent directories automatically)."""
    target = db_path or SQLITE_PATH
    parent = os.path.dirname(os.path.abspath(target))
    # Readable by the owner only. An existing folder or file keeps its permissions.
    # SQLite gives the -wal and -shm files the permissions of the main file.
    if target != ":memory:":
        os.makedirs(parent, mode=0o700, exist_ok=True)
        os.close(os.open(target, os.O_CREAT | os.O_RDWR, 0o600))
    conn = sqlite3.connect(target, timeout=5.0, isolation_level=None)
    # Text that is not UTF-8 would raise while the rows are read, and one such row would stop them all.
    conn.text_factory = lambda value: value.decode("utf-8", "surrogateescape")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute("PRAGMA synchronous = FULL;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS pending_measurements (
            seq_id          INTEGER PRIMARY KEY AUTOINCREMENT,
            meas_id         TEXT NOT NULL UNIQUE,
            plant_id        INTEGER NOT NULL,
            exec_id         TEXT NOT NULL,
            unit_id         TEXT NOT NULL,
            test_step_code  TEXT NOT NULL,
            spec_version    TEXT NOT NULL,
            overall_pass    INTEGER NOT NULL,
            measurements    TEXT NOT NULL,
            measured_at     TEXT NOT NULL
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS measurement_conflicts (
            conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
            detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            plant_id    INTEGER NOT NULL,
            meas_id     TEXT NOT NULL,
            reason      TEXT NOT NULL,
            attempted   TEXT NOT NULL,
            original    TEXT
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS rejected (
            rejected_id INTEGER PRIMARY KEY AUTOINCREMENT,
            rejected_at TEXT NOT NULL,
            last_at     TEXT NOT NULL,
            times       INTEGER NOT NULL DEFAULT 1,
            refused_by  TEXT NOT NULL,
            sqlstate    TEXT,
            reason      TEXT NOT NULL,
            meas_id     TEXT,
            attempted   TEXT NOT NULL,
            fingerprint TEXT NOT NULL UNIQUE
        )
        """
    )
    return conn


class MeasurementConflict(ValueError):
    """The incoming request is durably quarantined. Do not retry as a new ID."""


class MeasurementRejected(ValueError):
    """The server cannot store this row. It is kept in the local table "rejected"."""


class InsecureConnection(ValueError):
    """The connection string would send measurements without checking the server."""


class FlushResult(NamedTuple):
    inserted: int
    replayed: int
    quarantined: int
    rejected: int = 0

    @property
    def acknowledged(self) -> int:
        return self.inserted + self.replayed


@contextlib.contextmanager
def _transaction(conn: sqlite3.Connection):
    """One transaction in the local store, all or nothing.

    After a full disk SQLite has already ended it. A ROLLBACK would then fail
    itself and hide the reason from the producer.
    """
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield
        conn.execute("COMMIT;")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise


def _instant(value: str) -> str:
    try:
        t = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError(f"measured_at is not a readable time: {value[:60]!r}") from None
    if t.utcoffset() is None:
        raise ValueError("measured_at requires an explicit UTC offset such as +09:00. It is not guessed: "
                         "add it to the row, then requeue the row")
    try:
        return t.astimezone(timezone.utc).isoformat()
    except OverflowError:
        raise ValueError("measured_at is a date before year 1 or after year 9999 in UTC") from None


def _canonical(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False, ensure_ascii=False)


def _evidence(row: tuple) -> str:
    fields = dict(zip(COLUMNS, row, strict=True))
    fields["measurements"] = json.loads(fields["measurements"])
    return _canonical(fields)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _check_columns(row: tuple) -> None:
    """Raise ValueError with the reason the server would refuse this row for."""
    if row[1] not in SMALLINT:
        raise ValueError("plant_id is outside the smallint range of the server column")
    for name, value in (("test_step_code", row[4]), ("spec_version", row[5]), ("measurements", row[7])):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError(f"{name} contains an unpaired surrogate, which is not valid text") from None
        # In the stored JSON text a NUL is the escape \u0000 after an even number of backslashes.
        if "\0" in value or (name == "measurements" and re.search(r"(?<!\\)(?:\\\\)*\\u0000", value)):
            raise ValueError(f"{name} contains a NUL character, which PostgreSQL cannot store")
        # Like PostgreSQL, ignore spaces beyond the limit.
        limit = TEXT_LIMITS.get(name)
        if limit is not None and len(value.rstrip(" ")) > limit:
            raise ValueError(f"{name} has {len(value)} characters, the server column holds {limit}")


def _whole(value: object) -> int:
    try:
        number = int(value)
    except (ArithmeticError, TypeError, ValueError):
        number = None
    if number is None or isinstance(value, bool) or (isinstance(value, numbers.Number) and number != value):
        raise ValueError("plant_id must be a whole number")
    return number


def _text(payload: dict, name: str) -> str:
    value = payload[name]
    if value is None:
        raise ValueError(f"{name} is required")
    if isinstance(value, NO_TEXT):
        raise ValueError(f"{name} holds {type(value).__name__} instead of text")
    return str(value)


def _uuid(payload: dict, name: str) -> str:
    try:
        return str(uuid.UUID(str(payload[name])))
    except ValueError:
        raise ValueError(f"{name} is not a UUID") from None


def _row(payload: dict) -> tuple:
    if not isinstance(payload["overall_pass"], bool):
        raise ValueError("overall_pass must be a boolean")
    meas_id, exec_id, unit_id = (_uuid(payload, name) for name in ("meas_id", "exec_id", "unit_id"))
    measurements = payload["measurements"]
    try:
        measurements = _canonical(measurements)
    except (RecursionError, TypeError, ValueError) as exc:
        raise ValueError(f"measurements cannot be written as JSON: {exc}") from None
    row = (
        meas_id, _whole(payload["plant_id"]), exec_id, unit_id, _text(payload, "test_step_code"),
        _text(payload, "spec_version"), int(payload["overall_pass"]),
        measurements, _instant(_text(payload, "measured_at")),
    )
    _check_columns(row)
    return row


def _once(pairs: list) -> dict:
    """json.loads keeps the last of two equal names. v0.1.0 wrote two for {1: "a", "1": "b"}."""
    found = dict(pairs)
    if len(found) < len(pairs):
        for name, value in pairs:
            if json.dumps(value, sort_keys=True) != json.dumps(found[name], sort_keys=True):
                raise MeasurementRejected(f"measurements holds two different values for {name[:60]!r}")
    return found


def _double(text: str) -> float:
    value = float(text)
    if value in (float("inf"), float("-inf")):
        raise MeasurementRejected(f"measurements holds the number {text[:60]}, which is too large to be read")
    return value


def _payload(row: tuple) -> dict:
    """The payload that a stored row came from. Raise ValueError when a column cannot be read."""
    fields = dict(zip(COLUMNS, row, strict=True))
    for name, value in fields.items():
        if isinstance(value, bytes):  # str() would make another text of it
            raise ValueError(f"{name} holds bytes instead of text")
        if isinstance(value, str) and not value.isascii() and re.search("[\udc80-\udcff]", value):
            raise ValueError(f"{name} holds bytes that are not UTF-8 text")
    try:
        fields["measurements"] = json.loads(fields["measurements"], object_pairs_hook=_once, parse_float=_double)
    except MeasurementRejected:
        raise
    except (RecursionError, TypeError, ValueError):
        raise ValueError("measurements is not readable JSON") from None
    if fields["overall_pass"] in (0, 1):
        fields["overall_pass"] = bool(fields["overall_pass"])
    return fields


def _checked(row: tuple) -> tuple:
    """A stored row after the checks of enqueue_local, which v0.1.0 did not have."""
    return _row(_payload(row))


def _refusal(exc: Exception) -> str:
    return f"missing field {exc}" if isinstance(exc, KeyError) else str(exc) or type(exc).__name__


def _plain(name: str, value: object) -> object:
    """A column value that JSON can hold, in the same text that _row makes of it."""
    if name in COLUMNS and isinstance(value, NO_TEXT):  # requeue would take str(value) for the value
        raise TypeError(name)
    if value is None or type(value) in (bool, int, float, str) or isinstance(value, (list, tuple, dict)):
        return value
    if name == "plant_id":
        with contextlib.suppress(ValueError):
            return _whole(value)
    return value.isoformat() if isinstance(value, datetime) else str(value)


def _as_json(payload: dict) -> str:
    """The row as JSON that requeue can read back. Raise one of ROW_ERRORS when that is not possible."""
    fields = {name: value if name == "measurements" else _plain(name, value) for name, value in payload.items()}
    try:
        json.dumps(fields.get("measurements"))
    except TypeError:
        # An object that JSON does not have, such as Decimal. A person has to decide whether
        # it becomes a number or a text, so requeue must not take the text below for the value.
        fields = {"unreadable": fields}
    return json.dumps(fields, separators=(",", ":"), sort_keys=True, default=str)


def _shown(value: object, depth: int = 0) -> str:
    """repr() that does not fail. It cannot write an integer above 4,300 digits or a very deep list."""
    with contextlib.suppress(Exception):
        return repr(value)
    with contextlib.suppress(Exception):
        if isinstance(value, int):
            return hex(value)
        if depth < 20 and isinstance(value, dict):
            return "{" + ", ".join(f"{_shown(k, depth + 1)}: {_shown(v, depth + 1)}" for k, v in value.items()) + "}"
        if depth < 20 and isinstance(value, (list, tuple, set, frozenset)):
            return "[" + ", ".join(_shown(v, depth + 1) for v in value) + "]"
    return f"<{type(value).__name__} that cannot be written>"


def _reject(conn: sqlite3.Connection, meas_id: object, attempted: str, refused_by: str, reason: str,
            sqlstate: str | None = None) -> None:
    """Keep a refused row word for word. Repeats of the same row only raise its counter."""
    try:
        ident = None if meas_id is None else ascii(str(meas_id))[1:-1]
    except Exception:  # an integer above 4,300 digits or an object without text. It stands in "attempted".
        ident = None
    now = _now()
    conn.execute(
        """INSERT INTO rejected (rejected_at, last_at, refused_by, sqlstate, reason, meas_id, attempted, fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (fingerprint) DO UPDATE SET times = times + 1, last_at = excluded.last_at,
             refused_by = excluded.refused_by, sqlstate = excluded.sqlstate, reason = excluded.reason""",
        (now, now, refused_by, sqlstate, reason, ident, attempted, hashlib.sha256(attempted.encode()).hexdigest()),
    )


def _set_aside(conn: sqlite3.Connection, seq_id: int, refused_by: str, reason: str, sqlstate: str | None = None) -> int:
    """Move a waiting row to "rejected" in the open transaction, whatever it holds. Return the number of rows."""
    row = conn.execute(
        f"SELECT {', '.join(COLUMNS)} FROM pending_measurements WHERE seq_id = ?", (seq_id,)).fetchone()
    if row is None:  # Another worker has already acknowledged it.
        return 0
    conn.execute("DELETE FROM pending_measurements WHERE seq_id = ?", (seq_id,))
    try:
        attempted = _as_json(_payload(row))
    except ROW_ERRORS:  # keep the stored columns as they are
        attempted = json.dumps({"unreadable": dict(zip(COLUMNS, row, strict=True))}, default=str)
    _reject(conn, row[0], attempted, refused_by, reason, sqlstate)
    return 1


def _quarantine(conn: sqlite3.Connection, row: tuple, reason: str, original: tuple | None = None) -> None:
    conn.execute(
        """INSERT INTO measurement_conflicts (plant_id, meas_id, reason, attempted, original)
           VALUES (?, ?, ?, ?, ?)""",
        (row[1], row[0], reason, _evidence(row), _evidence(original) if original else None),
    )


def enqueue_local(sqlite_conn: sqlite3.Connection, payload: dict) -> str:
    """Queue the original or acknowledge an identical pending retry.

    A missing timestamp is assigned only once while pending. Persist both meas_id
    and measured_at at the producer to support retries after acknowledgement.

    A row the server could not store is kept in the table "rejected", and
    MeasurementRejected tells the producer why.
    """
    kept = dict(payload)
    with _transaction(sqlite_conn):
        result = _enqueue(sqlite_conn, kept)
        if isinstance(result, MeasurementRejected):
            kept.setdefault("measured_at", _now())
            try:
                attempted = _as_json(kept)
            except Exception:  # also what the objects of the producer raise
                attempted = json.dumps({"unreadable": _shown(kept)})
            _reject(sqlite_conn, kept.get("meas_id"), attempted, "worker", str(result))
    if isinstance(result, MeasurementRejected):
        raise MeasurementRejected(f'{result}. The row is kept in the table "rejected".')
    if isinstance(result, ValueError):
        raise result
    return result


def _enqueue(sqlite_conn: sqlite3.Connection, kept: dict) -> str | ValueError:
    """Store the row in the open transaction. Return its ID, or the error for the caller.

    A missing meas_id and measured_at are added to "kept".
    """
    try:
        if "meas_id" not in kept:
            kept["meas_id"] = generate_uuidv7()
        meas_id = _uuid(kept, "meas_id")
        prior = sqlite_conn.execute(
            f"SELECT seq_id, {', '.join(COLUMNS)} FROM pending_measurements WHERE meas_id = ?", (meas_id,)
        ).fetchone()
        kept.setdefault("measured_at", prior[-1] if prior else _now())
        row = _row(kept)
    except (MemoryError, sqlite3.Error):  # not the fault of the row
        raise
    except ROW_ERRORS as exc:
        return MeasurementRejected(_refusal(exc))
    except Exception as exc:  # raised by an object of the producer
        return MeasurementRejected(f"a value of the row cannot be read ({type(exc).__name__})")
    if prior:
        try:
            if row == _checked(prior[1:]):
                return meas_id
        except ROW_ERRORS as exc:
            # Left by an earlier version and impossible to send. This row takes its place.
            _set_aside(sqlite_conn, prior[0], "worker", _refusal(exc))
        else:
            _quarantine(sqlite_conn, row, "LOCAL_ID_CONFLICT", prior[1:])
            return MeasurementConflict("Pending measurement differs. See measurement_conflicts.")
    sqlite_conn.execute(
        """INSERT INTO pending_measurements
               (meas_id, plant_id, exec_id, unit_id, test_step_code, spec_version,
                overall_pass, measurements, measured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""", row,
    )
    return meas_id


def _read_back(attempted: str) -> dict | None:
    """The refused row for _enqueue, or None when it was kept as text that only a person can read."""
    try:
        payload = json.loads(attempted)
    except (RecursionError, ValueError):
        return None
    return payload if isinstance(payload, dict) and set(payload) != {"unreadable"} else None


def requeue_rejected(sqlite_conn: sqlite3.Connection, ids: list[int] | None = None) -> dict:
    """Put rejected rows back in the queue, for example after a missing plant was added.

    A row that still breaks a rule stays in "rejected" with a higher counter. "examples"
    names up to five of them with the reason, the table holds the reason of each.
    """
    known = [row[0] for row in sqlite_conn.execute("SELECT rejected_id FROM rejected ORDER BY rejected_id")]
    if ids is not None:
        missing = set(ids) - set(known)
        if missing:
            raise ValueError("no rejected row with id " + ", ".join(map(str, sorted(missing))))
        known = [ident for ident in known if ident in set(ids)]
    done = {"requeued": 0, "stillRejected": 0, "conflicts": 0, "examples": []}
    for rejected_id in known:
        with _transaction(sqlite_conn):
            found = sqlite_conn.execute(
                "SELECT attempted, reason FROM rejected WHERE rejected_id = ?", (rejected_id,)).fetchone()
            if not found:  # Another process has moved it since the list was read.
                continue
            payload = _read_back(found[0])
            result = _enqueue(sqlite_conn, payload) if payload is not None else MeasurementRejected(found[1])
            if isinstance(result, MeasurementRejected):
                sqlite_conn.execute(
                    """UPDATE rejected SET times = times + 1, last_at = ?, refused_by = 'worker', sqlstate = NULL,
                         reason = ? WHERE rejected_id = ?""", (_now(), str(result), rejected_id))
                done["stillRejected"] += 1
                if len(done["examples"]) < 5:
                    done["examples"].append({"id": rejected_id, "reason": str(result) if payload is not None else
                                             f"The row could only be kept as text and is not read back. {result}"})
            else:
                sqlite_conn.execute("DELETE FROM rejected WHERE rejected_id = ?", (rejected_id,))
                done["conflicts" if isinstance(result, MeasurementConflict) else "requeued"] += 1
    return done


def queue_status(sqlite_conn: sqlite3.Connection) -> dict:
    """Rows that wait, rows that were refused, and rows with an ID conflict."""
    utc = "measured_at GLOB '????-??-??T*+00:00'"
    pending, oldest = sqlite_conn.execute(
        f"SELECT count(*), min(CASE WHEN {utc} THEN measured_at END) FROM pending_measurements").fetchone()
    # v0.1.0 kept other spellings and offsets, which do not sort as text.
    for text, in sqlite_conn.execute(f"SELECT measured_at FROM pending_measurements WHERE NOT {utc}"):
        with contextlib.suppress(*ROW_ERRORS):
            oldest = min(filter(None, (oldest, _instant(text))))
    return {"pending": pending, "oldestPending": oldest, **_refused_counts(sqlite_conn)}


def _refused_counts(sqlite_conn: sqlite3.Connection) -> dict:
    return {"rejected": sqlite_conn.execute("SELECT count(*) FROM rejected").fetchone()[0],
            "conflicts": sqlite_conn.execute("SELECT count(*) FROM measurement_conflicts").fetchone()[0]}


def _uri_parameters(uri: str) -> dict:
    """Split a connection URI where libpq does, so that the check sees the server that will be used.

    User and password reach to the first "@" before a "/", whatever "#", "?" or brackets they
    hold. urllib splits such an address elsewhere.
    """
    broken = InsecureConnection(
        "EDGE_PG_DSN is not a readable PostgreSQL URI. Write special characters of the password "
        "percent-encoded, for example %2F for / and %40 for @")
    rest = re.sub(r"\A[^@/]*@", "", uri.partition("://")[2])
    hosts = []
    while True:
        m = re.match(r"(?:\[([^\]]+)\]|(?!\[)([^:/?,]*))(?::[0-9]*)?(?=[/?,]|\Z)", rest)
        if not m or "@" in (m[2] or "")[1:]:  # a leading @ is an abstract socket
            raise broken
        hosts.append(m[1] or m[2])
        rest = rest[m.end():]
        if not rest.startswith(","):
            break
        rest = rest[1:]
    host = unquote(",".join(hosts))
    found = {"host": host} if host else {}
    query = rest.partition("?")[2]
    for item in query.removesuffix("&").split("&") if query else ():
        key, equals, value = item.partition("=")
        if not equals or "=" in value:
            raise broken
        key, value = unquote(key), unquote(value)
        if (key, value) == ("ssl", "true"):  # libpq accepts this JDBC spelling
            key, value = "sslmode", "require"
        found[key] = value
    return found


def _dsn_parameters(dsn: str) -> dict:
    """Read a libpq URI or keyword/value string. Error messages never repeat the string."""
    if re.match(r"postgres(?:ql)?://", dsn):
        return _uri_parameters(dsn)
    found, at = {}, 0
    pattern = re.compile(r"\s*([A-Za-z_]+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|((?:[^\s'\\]|\\.)*))(?=\s|$)", re.S)
    while dsn[at:].strip():
        m = pattern.match(dsn, at)
        if not m:
            raise InsecureConnection("EDGE_PG_DSN is neither a postgresql:// URI nor a keyword=value string")
        found[m[1]] = re.sub(r"\\(.)", r"\1", m[2] if m[2] is not None else m[3], flags=re.S)
        at = m.end()
    return found


def _is_local(host: str) -> bool:
    if host == "" or host.lower() == "localhost" or host[0] in "/@":  # default or a Unix socket
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_connection_security(dsn: str, allow_plaintext: bool | None = None) -> str | None:
    """Refuse a connection to another host that does not verify the server.

    Return None when it is safe, or a warning when the exception was allowed.
    """
    if allow_plaintext is None:
        allow_plaintext = os.environ.get("EDGE_PG_ALLOW_PLAINTEXT", "") == "1"
    given = _dsn_parameters(dsn)
    if given.get("sslmode") in ("verify-full", "verify-ca"):
        return None
    # Settings of a service file come before the environment and are not visible here.
    if "service" in given or os.environ.get("PGSERVICE"):
        problem = "it uses a service file, so sslmode=verify-full has to stand in EDGE_PG_DSN itself"
    else:
        hosts = given.get("host", os.environ.get("PGHOST", "")).split(",")
        addresses = given.get("hostaddr", os.environ.get("PGHOSTADDR", "")).split(",")
        # libpq connects to hostaddr when it is given, otherwise to host.
        places = [address or host for address, host in zip(addresses, hosts)] if len(addresses) == len(hosts) \
            else [*addresses, *hosts]
        if all(map(_is_local, places)):
            return None
        mode = given.get("sslmode") or os.environ.get("PGSSLMODE") or "prefer"
        if mode in ("verify-full", "verify-ca"):
            return None
        problem = f"the server is on another host and sslmode is {mode if mode.isalpha() else 'unknown'}"
    if not allow_plaintext:
        raise InsecureConnection(
            f"Connection refused: {problem}. Use sslmode=verify-full, or accept the risk with "
            "--allow-plaintext or EDGE_PG_ALLOW_PLAINTEXT=1.")
    return f"Connection is not verified: {problem}. Measurements can be read or changed on the way."


def _merge(cur, rows, plant):
    cur.execute("SELECT set_config('app.plant_id', %s, true);", (str(plant),))
    cur.execute(
        """
        CREATE TEMP TABLE _stg_meas (
            meas_id UUID PRIMARY KEY, plant_id SMALLINT, exec_id UUID, unit_id UUID,
            test_step_code VARCHAR(48), spec_version VARCHAR(32), overall_pass BOOLEAN,
            measurements JSONB, measured_at TIMESTAMPTZ
        ) ON COMMIT DROP;
        """
    )
    with cur.copy(
        "COPY _stg_meas (meas_id, plant_id, exec_id, unit_id, test_step_code, "
        "spec_version, overall_pass, measurements, measured_at) FROM STDIN"
    ) as copy:
        for r in rows:
            row = _checked(r[1:])
            copy.write_row((*row[:6], bool(row[6]), r[8], row[8]))

    # The server also enforces uniqueness across partitions on direct INSERT.
    cur.execute(
        """
        INSERT INTO trace.test_measurements (
            meas_id, plant_id, exec_id, unit_id, test_step_code,
            spec_version, overall_pass, measurements, measured_at
        )
        SELECT s.meas_id, s.plant_id, s.exec_id, s.unit_id, s.test_step_code,
               s.spec_version, s.overall_pass, s.measurements, s.measured_at
        FROM _stg_meas s
        WHERE NOT EXISTS (
            SELECT 1 FROM trace.ingest_receipts r
            WHERE r.plant_id = s.plant_id AND r.stream = 'measurement' AND r.event_key = s.meas_id::text
        )
        ORDER BY s.meas_id
        ON CONFLICT (measured_at, meas_id) DO NOTHING
        RETURNING meas_id
        """
    )
    inserted = {str(row[0]) for row in cur.fetchall()}
    # A new READ COMMITTED statement also sees a concurrent winner of ON CONFLICT.
    # Check all typed values, including JSONB, without returning other plants' data.
    cur.execute(
        """
        SELECT s.meas_id, CASE
            WHEN r.fact_id IS NULL THEN 'UNVERIFIED_ID'
            WHEN r.event_at IS DISTINCT FROM s.measured_at THEN 'TIME_CONFLICT'
            WHEN m.meas_id IS NULL THEN 'ORIGINAL_UNAVAILABLE'
            WHEN (s.exec_id, s.unit_id, s.test_step_code, s.spec_version, s.overall_pass, s.measurements)
                 IS DISTINCT FROM
                 (m.exec_id, m.unit_id, m.test_step_code, m.spec_version, m.overall_pass, m.measurements)
            THEN 'PAYLOAD_CONFLICT'
            ELSE 'MATCH' END
        FROM _stg_meas s
        LEFT JOIN trace.ingest_receipts r ON r.plant_id = s.plant_id
          AND r.stream = 'measurement' AND r.event_key = s.meas_id::text
        LEFT JOIN trace.test_measurements m ON m.plant_id = s.plant_id
          AND m.measured_at = s.measured_at AND m.meas_id = s.meas_id
        """
    )
    statuses = {str(mid): result for mid, result in cur.fetchall()}
    if set(statuses) != {str(uuid.UUID(row[1])) for row in rows}:
        raise RuntimeError("Incomplete acknowledgement from measurement store")
    if any(statuses[ident] != "MATCH" for ident in inserted):
        raise RuntimeError("New measurement could not be verified")
    return inserted, statuses


def _send(pg_conn, rows):
    for attempt in range(2):
        try:
            with pg_conn.transaction(), pg_conn.cursor() as cur:
                return _merge(cur, rows, rows[0][2])
        except Exception as exc:
            # Different timestamps raced across partitions. The receipt PK
            # picked the winner. Retry once with a new transaction snapshot.
            if (attempt or getattr(exc, "sqlstate", None) != "23505"
                    or getattr(getattr(exc, "diag", None), "constraint_name", None) != "ingest_receipts_pkey"):
                raise


def _acknowledge(sqlite_conn, rows, inserted, statuses) -> FlushResult:
    # A crash before this leaves the originals pending. The next run verifies the replay.
    inserted_count = replayed = quarantined = 0
    with _transaction(sqlite_conn):
        for row in rows:
            deleted = sqlite_conn.execute(
                "DELETE FROM pending_measurements WHERE seq_id = ? AND meas_id = ?", row[:2]
            )
            if not deleted.rowcount:  # Another worker has already acknowledged it.
                continue
            ident = str(uuid.UUID(row[1]))
            if statuses[ident] != "MATCH":
                _quarantine(sqlite_conn, row[1:], statuses[ident])
                quarantined += 1
            elif ident in inserted:
                inserted_count += 1
            else:
                replayed += 1
    return FlushResult(inserted_count, replayed, quarantined)


def _reject_pending(sqlite_conn, row, refused_by, reason, sqlstate=None) -> FlushResult:
    with _transaction(sqlite_conn):
        return FlushResult(0, 0, 0, _set_aside(sqlite_conn, row[0], refused_by, reason, sqlstate))


def _deliver(sqlite_conn, pg_conn, rows, data_error) -> FlushResult:
    """Send the rows. When the server refuses one of them, find it by halves and set it aside."""
    try:
        return _acknowledge(sqlite_conn, rows, *_send(pg_conn, rows))
    except Exception as exc:
        # A lost connection, a full disk, a missing grant or table hits every row
        # alike and is not the row's fault: the rows stay in the queue.
        state = getattr(exc, "sqlstate", None)
        if not ((state or "")[:2] in ROW_FAULT_CLASSES or (state is None and isinstance(exc, data_error))):
            raise
        if len(rows) == 1:
            reason = getattr(getattr(exc, "diag", None), "message_primary", None) or str(exc)
            return _reject_pending(sqlite_conn, rows[0], "server", reason, state)
    half = len(rows) // 2
    first = _deliver(sqlite_conn, pg_conn, rows[:half], data_error)
    second = _deliver(sqlite_conn, pg_conn, rows[half:], data_error)
    return FlushResult(*map(sum, zip(first, second)))


def flush_batch_report(
    sqlite_conn: sqlite3.Connection,
    batch_size: int = 2000,
    pg_dsn: str | None = None,
    connect_timeout: int | None = None,
    allow_plaintext: bool | None = None,
    plant_id: int | None = None,
) -> FlushResult:
    """Return separate counts only after committing both stores in order.

    One call sends rows of one plant: plant_id, or the plant of the oldest row.
    """
    import psycopg  # Lazy import so local SQLite helpers stay stdlib-only

    dsn = pg_dsn if pg_dsn is not None else PG_DSN
    if not dsn:
        raise RuntimeError("EDGE_PG_DSN environment variable is required to flush to PostgreSQL.")
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")
    check_connection_security(dsn, allow_plaintext)
    timeout = connect_timeout if connect_timeout is not None else PG_CONNECT_TIMEOUT
    rows = sqlite_conn.execute(
        """
        SELECT seq_id, meas_id, plant_id, exec_id, unit_id, test_step_code,
               spec_version, overall_pass, measurements, measured_at
        FROM pending_measurements
        WHERE plant_id IS coalesce(?, (SELECT plant_id FROM pending_measurements ORDER BY seq_id LIMIT 1))
        ORDER BY seq_id LIMIT ?
        """,
        (plant_id, batch_size),
    ).fetchall()

    # Queues written by an earlier version were not checked when the row came in. One row that
    # raises while it is sent would hold up its whole plant, so every check of the entry runs here.
    sendable, total = [], FlushResult(0, 0, 0)
    for row in rows:
        try:
            _checked(row[1:])
        except ROW_ERRORS as exc:
            refused = _reject_pending(sqlite_conn, row, "worker", _refusal(exc))
            total = FlushResult(*map(sum, zip(total, refused)))
        else:
            sendable.append(row)
    if not sendable:
        return total

    with psycopg.connect(dsn, connect_timeout=timeout) as pg_conn:
        sent = _deliver(sqlite_conn, pg_conn, sendable, getattr(psycopg, "DataError", ()))
    return FlushResult(*map(sum, zip(total, sent)))


def flush_batch_to_postgres(
    sqlite_conn: sqlite3.Connection,
    batch_size: int = 2000,
    pg_dsn: str | None = None,
    connect_timeout: int | None = None,
) -> int:
    """Compatibility wrapper. Return acknowledged rows, never count conflicts or refusals as success."""
    report = flush_batch_report(sqlite_conn, batch_size, pg_dsn, connect_timeout)
    if report.quarantined:
        raise MeasurementConflict(f"{report.quarantined} measurement(s) quarantined. Inspect measurement_conflicts.")
    if report.rejected:
        raise MeasurementRejected(f'{report.rejected} measurement(s) refused. Inspect the table "rejected".')
    return report.acknowledged


def _describe(exc: Exception) -> str:
    # Driver exceptions may contain full rows, credentials or connection details.
    state = getattr(exc, "sqlstate", None)
    return type(exc).__name__ + (f", SQLSTATE {state}" if state else "")


def retry_pause(failures: int) -> float:
    """Seconds to wait after this many failures in a row: 3, 6, 12 ... 60, spread by a fifth."""
    pause = min(RETRY_MAX_SECONDS, RETRY_FIRST_SECONDS * 2 ** min(max(failures, 1) - 1, 10))
    return pause * random.uniform(0.8, 1.0)


def run_once(sqlite_conn: sqlite3.Connection, **options) -> tuple[FlushResult, list[tuple[int, Exception]]]:
    """Send one batch for every plant that has rows, so that one refused plant does not hold up the others."""
    total, errors = FlushResult(0, 0, 0), []
    plants = [row[0] for row in sqlite_conn.execute(
        "SELECT plant_id FROM pending_measurements GROUP BY plant_id ORDER BY min(seq_id)")]
    for plant in plants:
        try:
            total = FlushResult(*map(sum, zip(total, flush_batch_report(sqlite_conn, plant_id=plant, **options))))
        except Exception as exc:
            errors.append((plant, exc))
            state = getattr(exc, "sqlstate", None)
            if state[:2] in ("08", "53", "57") if state else not isinstance(exc, RuntimeError):
                break  # The server cannot be reached or is not ready: no use asking for the next plant.
    return total, errors


def _listed(attempted: str) -> object:
    """The refused row for the output, which has to be JSON: NaN and Infinity are shown as text.

    json.dumps with an indent does not go as deep as json.loads. One such row must not hide the others.
    """
    try:
        shown = json.loads(attempted, parse_constant=str)
        json.dumps({"rows": [{"row": shown}]}, indent=2, allow_nan=False)
        return shown
    except (RecursionError, ValueError):
        return attempted


def _store_problem(path: str) -> str | None:
    """Say why this file cannot answer for the worker. Asking does not create it."""
    if not os.path.isfile(path):
        return f"There is no local store at {path}"
    try:
        with contextlib.closing(sqlite3.connect(path, timeout=5.0)) as conn:
            ours = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_measurements'").fetchone()
    except sqlite3.Error as exc:
        return f"The local store at {path} cannot be read ({exc})"
    return None if ours else f"{path} is not a local store of this worker"


def _run(sqlite_conn: sqlite3.Connection, allow_plaintext: bool | None) -> int:
    if not PG_DSN:
        print("[ERROR] EDGE_PG_DSN is not set. Nothing was sent.", file=sys.stderr, flush=True)
        return 1
    try:
        warning = check_connection_security(PG_DSN, allow_plaintext)
    except InsecureConnection as exc:
        print(f"[ERROR] {exc}", file=sys.stderr, flush=True)
        return 1
    if warning:
        print(f"[WARN] {warning}", flush=True)
    state = queue_status(sqlite_conn)
    print(f"[INFO] {state['pending']} waiting, {state['rejected']} rejected, "
          f"{state['conflicts']} conflicts in the local store {os.path.abspath(SQLITE_PATH)}", flush=True)
    failures = 0
    seen = {name: state[name] for name in ("rejected", "conflicts")}
    while True:
        result, errors = FlushResult(0, 0, 0), []
        try:
            result, errors = run_once(sqlite_conn, allow_plaintext=allow_plaintext)
            # Also counts rows refused on the way in by another process.
            counts = _refused_counts(sqlite_conn)
            if counts["rejected"] > seen["rejected"]:
                print(f"[WARN] {counts['rejected'] - seen['rejected']} more row(s) rejected, {counts['rejected']} "
                      'in total. List them with the command "rejected".', flush=True)
            if counts["conflicts"] > seen["conflicts"]:
                print(f"[WARN] {counts['conflicts'] - seen['conflicts']} conflict(s) saved in "
                      "measurement_conflicts", flush=True)
            seen = counts
        except Exception as exc:
            errors.append((None, exc))
        if not errors:
            failures = 0
            if not any(result):
                time.sleep(0.5)
            continue
        # Another plant got through, so the server works: do not make it wait longer and longer.
        failures = 1 if any(result) else failures + 1
        pause = retry_pause(failures)
        for plant, exc in errors:
            if isinstance(exc, sqlite3.Error):  # its messages name tables at most, never a value
                print(f"[ERROR] The local store does not work ({exc}). New measurements may not be kept, "
                      f"next attempt in {pause:.0f} s.", flush=True)
                continue
            print(f"[WARN] Flush deferred for plant {plant} ({_describe(exc)}). Edge buffering active, "
                  f"next attempt in {pause:.0f} s.", flush=True)
        time.sleep(pause)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Send locally buffered measurements to PostgreSQL.")
    commands = parser.add_subparsers(dest="command")
    run = commands.add_parser("run", help="send until stopped (default)")
    for target in (parser, run):
        target.add_argument("--allow-plaintext", action="store_true", default=argparse.SUPPRESS,
                            help="accept a connection to another host that is not verified")
    commands.add_parser("status", help="show how many rows wait and how many were refused")
    listing = commands.add_parser("rejected", help="list refused rows with the reason")
    listing.add_argument("--limit", type=int, default=100)
    requeue = commands.add_parser("requeue", help="put refused rows back in the queue")
    which = requeue.add_mutually_exclusive_group(required=True)
    which.add_argument("--id", type=int, action="append")
    which.add_argument("--all", action="store_true")
    args = parser.parse_args(argv)
    sending, place = args.command in (None, "run"), os.path.abspath(SQLITE_PATH)
    if not sending:
        problem = _store_problem(place)
        if problem:
            print(f"[ERROR] {problem}. Set EDGE_SQLITE_PATH to the file that the worker writes.", file=sys.stderr)
            return 3
    elif not os.path.exists(place):
        print(f"[INFO] Creating a new local store at {place}", flush=True)
    try:
        conn = init_sqlite_buffer()
    except (OSError, sqlite3.Error) as exc:
        print(f"[ERROR] The local store at {place} cannot be opened: {exc}", file=sys.stderr)
        return 1 if sending else 3
    try:
        if sending:
            return _run(conn, True if getattr(args, "allow_plaintext", False) else None)
        if args.command == "status":
            answer = queue_status(conn)
        elif args.command == "rejected":
            rows = conn.execute(
                """SELECT rejected_id, rejected_at, last_at, times, refused_by, sqlstate, reason, attempted
                   FROM rejected ORDER BY rejected_id LIMIT ?""", (max(args.limit, 0),)).fetchall()
            answer = {**queue_status(conn), "rows": [
                {"id": r[0], "rejectedAt": r[1], "lastAt": r[2], "times": r[3], "refusedBy": r[4],
                 "sqlstate": r[5], "reason": r[6], "row": _listed(r[7])} for r in rows]}
        else:
            try:
                answer = requeue_rejected(conn, None if args.all else args.id)
            except ValueError as exc:
                print(f"[ERROR] {exc}", file=sys.stderr)
                return 1
        print(json.dumps({"store": place, **answer}, indent=2))
        return 2 if answer.get("stillRejected") else 0
    finally:
        conn.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
