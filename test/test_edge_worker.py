import contextlib
import importlib.util
import io
import json
import os
import sqlite3
import sys
import tempfile
import types
import unittest
import uuid
from pathlib import Path
from unittest import mock

WORKER_PATH = Path(__file__).resolve().parent.parent / "kits" / "full" / "edge" / "edge_store_and_forward.py"
spec = importlib.util.spec_from_file_location("edge_store_and_forward", WORKER_PATH)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


LOCAL = "host=127.0.0.1 dbname=mes"


def row(**change):
    return {**dict(meas_id=str(uuid.uuid4()), plant_id=10, exec_id=str(uuid.uuid4()), unit_id=str(uuid.uuid4()),
                   test_step_code="T", spec_version="1", overall_pass=True, measurements={"a": 1},
                   measured_at="2026-10-01T00:00:00+09:00"), **change}


class FakeCopy:
    def __init__(self, sink):
        self.sink = sink

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def write_row(self, row):
        self.sink.append(row)


class FakeCursor:
    def __init__(self, log, copied_rows, fail_on_insert=False):
        self.log = log
        self.copied_rows = copied_rows
        self.fail_on_insert = fail_on_insert

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, sql, params=None):
        self.log.append((sql.strip(), params))
        if self.fail_on_insert and "INSERT INTO trace.test_measurements" in sql:
            raise RuntimeError("Simulated PG outage")

    def fetchall(self):
        if "RETURNING meas_id" in self.log[-1][0]:
            return [(r[0],) for r in self.copied_rows[self.first_row:]]
        return [(r[0], "MATCH") for r in self.copied_rows[self.first_row:]]

    def copy(self, sql):
        self.first_row = len(self.copied_rows)
        self.log.append((sql.strip(), None))
        return FakeCopy(self.copied_rows)


class FakeTx:
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class FakeConn:
    def __init__(self, log, copied_rows, fail_on_insert=False):
        self.log = log
        self.copied_rows = copied_rows
        self.fail_on_insert = fail_on_insert

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def transaction(self):
        return FakeTx()

    def cursor(self):
        return FakeCursor(self.log, self.copied_rows, self.fail_on_insert)


class EdgeStoreAndForwardTests(unittest.TestCase):
    def test_generate_uuidv7_is_rfc9562_compliant(self):
        u1 = uuid.UUID(worker.generate_uuidv7())
        u2 = uuid.UUID(worker.generate_uuidv7())
        self.assertEqual(u1.version, 7)
        self.assertEqual(u1.variant, uuid.RFC_4122)
        self.assertEqual(u2.version, 7)
        self.assertNotEqual(u1, u2)

    def test_sqlite_buffer_creates_parent_wal_and_idempotent_enqueue(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "nested", "dir", "buffer.db")
            conn = worker.init_sqlite_buffer(db_path)
            try:
                mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
                self.assertEqual(mode.lower(), "wal")
                timeout = conn.execute("PRAGMA busy_timeout;").fetchone()[0]
                self.assertGreaterEqual(timeout, 5000)

                fixed_id = worker.generate_uuidv7()
                payload = {
                    "meas_id": fixed_id,
                    "plant_id": 10,
                    "exec_id": worker.generate_uuidv7(),
                    "unit_id": worker.generate_uuidv7(),
                    "test_step_code": "TORQUE_01",
                    "spec_version": "SPEC-v1",
                    "overall_pass": True,
                    "measurements": {"torque_nm": 12.4, "note": "정상 체결"},
                }
                self.assertEqual(worker.enqueue_local(conn, payload), fixed_id)
                self.assertEqual(worker.enqueue_local(conn, payload), fixed_id)

                rows = conn.execute("SELECT meas_id, measurements FROM pending_measurements").fetchall()
                self.assertEqual(len(rows), 1)
                self.assertEqual(json.loads(rows[0][1])["note"], "정상 체결")
            finally:
                conn.close()

    def test_pending_conflict_keeps_both_values_and_explicit_time(self):
        conn = worker.init_sqlite_buffer(":memory:")
        self.addCleanup(conn.close)
        payload = dict(meas_id=str(uuid.uuid4()), plant_id=10, exec_id=str(uuid.uuid4()),
                       unit_id=str(uuid.uuid4()), test_step_code="T", spec_version="1", overall_pass=True,
                       measurements={"a": 12, "b": True}, measured_at="2026-10-01T00:00:00+09:00")
        worker.enqueue_local(conn, payload)
        retry = dict(payload, measurements={"b": True, "a": 12}, measured_at="2026-09-30T15:00:00Z")
        self.assertEqual(worker.enqueue_local(conn, retry), payload["meas_id"])
        for change in ({"measurements": {"a": 22}}, {"overall_pass": False},
                       {"measured_at": "2026-10-01T00:00:01+09:00"}):
            with self.assertRaises(worker.MeasurementConflict):
                worker.enqueue_local(conn, dict(payload, **change))
        self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
        conflicts = conn.execute("SELECT original, attempted FROM measurement_conflicts ORDER BY conflict_id").fetchall()
        self.assertEqual(len(conflicts), 3)
        self.assertEqual(json.loads(conflicts[0][0])["measurements"]["a"], 12)
        self.assertEqual(json.loads(conflicts[0][1])["measurements"]["a"], 22)
        for change in ({"measurements": {"a": float("nan")}}, {"overall_pass": "False"},
                       {"measured_at": "2026-01-01T00:00:00"}):
            with self.assertRaises(ValueError):
                worker.enqueue_local(conn, dict(payload, **change))
        self.assertFalse(conn.in_transaction)

    def test_time_without_offset_is_refused_for_that_reason(self):
        conn = worker.init_sqlite_buffer(":memory:")
        self.addCleanup(conn.close)
        payload = row(measured_at="2026-01-01T00:00:00")  # a new ID, so no conflict can hide the cause
        with self.assertRaisesRegex(ValueError, "UTC offset") as caught:
            worker.enqueue_local(conn, payload)
        self.assertNotIsInstance(caught.exception, worker.MeasurementConflict)
        self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 0)
        self.assertEqual(conn.execute("SELECT count(*) FROM measurement_conflicts").fetchone()[0], 0)
        # The same row with an offset is accepted: nothing else was wrong with it.
        self.assertEqual(worker.enqueue_local(conn, dict(payload, measured_at="2026-01-01T00:00:00+00:00")),
                         payload["meas_id"])

    def test_acknowledgement_failure_leaves_pending_and_conflicts_survive_reopen(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "queue.db")
            conn = worker.init_sqlite_buffer(path)
            self.addCleanup(conn.close)
            payload = dict(plant_id=10, exec_id=str(uuid.uuid4()), unit_id=str(uuid.uuid4()),
                           test_step_code="T", spec_version="1", overall_pass=True, measurements={"a": 22})
            ident = worker.enqueue_local(conn, payload)
            fake_pg = types.SimpleNamespace(connect=lambda *args, **kw: FakeConn([], []))
            with mock.patch.dict(sys.modules, {"psycopg": fake_pg}):
                with mock.patch.object(FakeCursor, "fetchall", return_value=[]):
                    with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                        worker.flush_batch_report(conn, pg_dsn=LOCAL)
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
                with mock.patch.object(worker, "_merge", return_value=(set(), {ident: "PAYLOAD_CONFLICT"})):
                    with mock.patch.object(worker, "_quarantine", side_effect=OSError):
                        with self.assertRaises(OSError):
                            worker.flush_batch_report(conn, pg_dsn=LOCAL)
                    self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
                    with self.assertRaises(worker.MeasurementConflict):
                        worker.flush_batch_to_postgres(conn, pg_dsn=LOCAL)
            conn.close()
            reopened = worker.init_sqlite_buffer(path)
            try:
                self.assertEqual(reopened.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 0)
                self.assertEqual(reopened.execute("SELECT meas_id, reason FROM measurement_conflicts").fetchone(),
                                 (ident, "PAYLOAD_CONFLICT"))
            finally:
                reopened.close()

    def test_flush_uses_set_config_plant_homogeneous_batches_and_preserves_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "edge.db")
            conn = worker.init_sqlite_buffer(db_path)
            try:
                for plant in (10, 20, 10):
                    worker.enqueue_local(
                        conn,
                        {
                            "plant_id": plant,
                            "exec_id": worker.generate_uuidv7(),
                            "unit_id": worker.generate_uuidv7(),
                            "test_step_code": "EOL_HI_POT",
                            "spec_version": "SPEC-1",
                            "overall_pass": True,
                            "measurements": {"v": 500},
                        },
                    )

                # Failure path must keep all 3 rows buffered in SQLite
                fail_log, fail_copy = [], []
                fake_pg_fail = types.SimpleNamespace(
                    connect=lambda dsn, connect_timeout=None: FakeConn(fail_log, fail_copy, fail_on_insert=True)
                )
                with mock.patch.dict(sys.modules, {"psycopg": fake_pg_fail}):
                    with self.assertRaises(RuntimeError):
                        worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 3)

                # Success path: batch 1 flushes only plant 10 (2 rows), batch 2 flushes plant 20 (1 row)
                ok_log, ok_copy, connect_args = [], [], []

                def fake_connect(dsn, connect_timeout=None):
                    connect_args.append((dsn, connect_timeout))
                    return FakeConn(ok_log, ok_copy, fail_on_insert=False)

                fake_pg_ok = types.SimpleNamespace(connect=fake_connect)
                with mock.patch.dict(sys.modules, {"psycopg": fake_pg_ok}):
                    n1 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                    n2 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                    n3 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)

                self.assertEqual((n1, n2, n3), (2, 1, 0))
                self.assertEqual(connect_args[0][1], 7)
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 0)

                set_configs = [entry for entry in ok_log if "set_config('app.plant_id'" in entry[0]]
                self.assertEqual([p for _, p in set_configs], [("10",), ("20",)])
                self.assertTrue(any("ON CONFLICT (measured_at, meas_id) DO NOTHING" in sql for sql, _ in ok_log))
                self.assertEqual(len(ok_copy), 3)
            finally:
                conn.close()


class ServerError(Exception):
    def __init__(self, sqlstate, message="refused"):
        super().__init__(message)
        self.sqlstate = sqlstate
        self.diag = types.SimpleNamespace(message_primary=message, constraint_name=None)


class RejectedRowTests(unittest.TestCase):
    """PostgreSQL rules: varchar(n) counts characters and ignores spaces beyond n,
    jsonb and text have no U+0000, smallint ends at 32767."""

    def setUp(self):
        self.conn = worker.init_sqlite_buffer(":memory:")
        self.addCleanup(self.conn.close)

    def count(self, table):
        return self.conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]

    def flush(self, refuse, **options):
        """Send through a fake _merge. refuse(rows) returns the error the server would raise, or None."""
        sent = []

        def merge(cur, rows, plant):
            error = refuse(rows)
            if error:
                raise error
            ids = [str(uuid.UUID(r[1])) for r in rows]
            sent.extend(ids)
            return set(ids), dict.fromkeys(ids, "MATCH")

        fake = types.SimpleNamespace(connect=lambda *a, **k: FakeConn([], []))
        with mock.patch.dict(sys.modules, {"psycopg": fake}), mock.patch.object(worker, "_merge", merge):
            return worker.flush_batch_report(self.conn, pg_dsn=LOCAL, **options), sent

    def test_rows_the_server_cannot_store_are_kept_with_the_reason(self):
        for change, reason in (
            ({"test_step_code": "x" * 49}, "test_step_code has 49 characters, the server column holds 48"),
            ({"spec_version": "\uac00" * 33}, "spec_version has 33 characters, the server column holds 32"),
            ({"plant_id": 32768}, "smallint"), ({"plant_id": 1.5}, "whole number"), ({"plant_id": True}, "whole number"),
            ({"test_step_code": None}, "test_step_code is required"), ({"test_step_code": "a\0b"}, "NUL"),
            ({"measurements": {"a": ["x\0"]}}, "NUL"), ({"measurements": {"k\0": 1}}, "NUL"),
            ({"measurements": {"a": "\ud800"}}, "surrogate"), ({"measurements": {"a": float("inf")}}, "JSON"),
            ({"exec_id": "7"}, "exec_id is not a UUID"), ({"meas_id": "7"}, "meas_id is not a UUID"),
            ({"measured_at": "0001-01-01T00:00:00+14:00"}, "date"),
        ):
            before = self.count("rejected")
            with self.subTest(reason), self.assertRaisesRegex(worker.MeasurementRejected, reason):
                worker.enqueue_local(self.conn, row(**change))
            self.assertEqual(self.count("rejected"), before + 1)
        incomplete = row()
        del incomplete["unit_id"]
        with self.assertRaisesRegex(worker.MeasurementRejected, "missing field 'unit_id'"):
            worker.enqueue_local(self.conn, incomplete)
        self.assertEqual(self.count("pending_measurements"), 0)
        self.assertFalse(self.conn.in_transaction)

    def test_rows_at_the_limits_are_accepted(self):
        for change in ({"test_step_code": "\uac00" * 48}, {"spec_version": "x" * 32 + "  "}, {"plant_id": 32767},
                       {"plant_id": "10"}, {"measurements": {"path": "C:\\u0000"}}, {"measurements": "\U0001f321"}):
            worker.enqueue_local(self.conn, row(**change))
        self.assertEqual((self.count("pending_measurements"), self.count("rejected")), (6, 0))

    def test_a_repeated_refusal_is_one_row_with_a_counter(self):
        bad = row(test_step_code="x" * 60)
        for _ in range(3):
            with self.assertRaises(worker.MeasurementRejected):
                worker.enqueue_local(self.conn, bad)
        self.assertEqual(self.conn.execute("SELECT times, refused_by FROM rejected").fetchall(), [(3, "worker")])
        # Without an own ID two equal readings are two readings.
        del bad["meas_id"], bad["measured_at"]
        for _ in range(2):
            with self.assertRaises(worker.MeasurementRejected):
                worker.enqueue_local(self.conn, bad)
        self.assertEqual(self.count("rejected"), 3)

    def test_one_refused_row_does_not_stop_the_rows_behind_it(self):
        ids = [worker.enqueue_local(self.conn, row(spec_version=str(i))) for i in range(20)]
        bad = {ids[0], ids[7], ids[19]}
        result, sent = self.flush(lambda rows: ServerError("23514", "no partition of relation found for row")
                                  if bad & {r[1] for r in rows} else None)
        self.assertEqual(result, (17, 0, 0, 3))
        self.assertEqual(sorted(sent), sorted(set(ids) - bad))
        self.assertEqual(self.count("pending_measurements"), 0)
        kept = self.conn.execute("SELECT meas_id, refused_by, sqlstate, reason, rejected_at FROM rejected").fetchall()
        self.assertEqual({r[0] for r in kept}, bad)
        self.assertTrue(all(r[1:4] == ("server", "23514", "no partition of relation found for row") and r[4]
                            for r in kept))

    def test_errors_that_are_not_the_rows_fault_keep_every_row_waiting(self):
        for _ in range(4):
            worker.enqueue_local(self.conn, row())
        for state in ("08006", "40001", "40P01", "53100", "53300", "57P01", "57P03", "55P03", "25006", "42501", "42P01"):
            with self.subTest(state), self.assertRaises(ServerError):
                self.flush(lambda rows: ServerError(state))
        self.assertEqual((self.count("pending_measurements"), self.count("rejected")), (4, 0))

    def test_rows_queued_by_an_earlier_version_are_checked_before_sending(self):
        ident = worker.enqueue_local(self.conn, row())
        worker.enqueue_local(self.conn, row())
        self.conn.execute("UPDATE pending_measurements SET test_step_code = ? WHERE meas_id = ?", ("x" * 49, ident))
        result, _ = self.flush(lambda rows: None)
        self.assertEqual(result, (1, 0, 0, 1))
        self.assertEqual(self.conn.execute("SELECT meas_id, refused_by FROM rejected").fetchone(), (ident, "worker"))

    def test_requeue_moves_the_row_back_unchanged(self):
        original = row(measurements={"v": [1, 2.5], "note": "\uc815\uc0c1"}, overall_pass=False)
        worker.enqueue_local(self.conn, original)
        before = self.conn.execute("SELECT * FROM pending_measurements").fetchone()[1:]
        self.flush(lambda rows: ServerError("23503"))
        with self.assertRaises(worker.MeasurementRejected):
            worker.enqueue_local(self.conn, row(test_step_code="x" * 49))
        with self.assertRaisesRegex(ValueError, "99"):
            worker.requeue_rejected(self.conn, [99])
        self.assertEqual(worker.requeue_rejected(self.conn), {"requeued": 1, "stillRejected": 1, "conflicts": 0})
        self.assertEqual(self.conn.execute("SELECT * FROM pending_measurements").fetchone()[1:], before)
        self.assertEqual(worker.queue_status(self.conn),
                         {"pending": 1, "oldestPending": before[-1], "rejected": 1, "conflicts": 0})
        self.assertEqual(self.flush(lambda rows: None)[0], (1, 0, 0, 0))

    def test_a_plant_without_rights_does_not_hold_up_the_others(self):
        for plant in (10, 20, 30):
            worker.enqueue_local(self.conn, row(plant_id=plant))
        seen = []

        def flush(conn, plant_id, **options):
            seen.append(plant_id)
            if plant_id == 10:
                raise ServerError("42501")
            if plant_id == 20 and len(seen) > 3:
                raise ServerError("08006")
            return worker.FlushResult(1, 0, 0)

        with mock.patch.object(worker, "flush_batch_report", flush):
            total, errors = worker.run_once(self.conn)
            self.assertEqual((total, [e[0] for e in errors]), ((2, 0, 0, 0), [10]))
            worker.run_once(self.conn)
        self.assertEqual(seen, [10, 20, 30, 10, 20])  # no use asking plant 30 on a lost connection

    def test_a_full_disk_is_named_and_loses_nothing(self):
        self.conn.execute("PRAGMA max_page_count = 40")
        accepted = []
        with self.assertRaisesRegex(sqlite3.OperationalError, "full"):
            for _ in range(2000):
                accepted.append(worker.enqueue_local(self.conn, row(measurements={"a": "x" * 400})))
        self.assertGreater(len(accepted), 5)
        self.assertFalse(self.conn.in_transaction)
        kept = {r[0] for r in self.conn.execute("SELECT meas_id FROM pending_measurements")}
        self.assertEqual(kept, set(accepted))
        self.conn.execute("PRAGMA max_page_count = 4000")
        worker.enqueue_local(self.conn, row())
        self.assertEqual(self.count("pending_measurements"), len(accepted) + 1)

    def test_every_local_transaction_reports_the_first_error(self):
        """SQLite ends the transaction itself when the disk is full, but not after every error."""
        def broken(ended):
            def fail(conn, *rest):
                if ended:
                    conn.execute("ROLLBACK")
                raise sqlite3.OperationalError("database or disk is full")
            return fail

        worker.enqueue_local(self.conn, row())
        with self.assertRaises(worker.MeasurementRejected):
            worker.enqueue_local(self.conn, row(test_step_code="x" * 49))
        conflict = mock.patch.object(worker, "_merge", lambda cur, rows, plant: (
            set(), {str(uuid.UUID(r[1])): "PAYLOAD_CONFLICT" for r in rows}))
        fake = types.SimpleNamespace(connect=lambda *a, **k: FakeConn([], []))
        for ended in (True, False):
            for name, call in (
                ("_enqueue", lambda: worker.enqueue_local(self.conn, row())),
                ("_enqueue", lambda: worker.requeue_rejected(self.conn)),
                ("_reject", lambda: self.flush(lambda rows: ServerError("23514"))),
                ("_quarantine", lambda: worker.flush_batch_report(self.conn, pg_dsn=LOCAL)),
            ):
                with self.subTest(name, ended=ended), mock.patch.object(worker, name, broken(ended)), conflict, \
                        mock.patch.dict(sys.modules, {"psycopg": fake}), \
                        self.assertRaisesRegex(sqlite3.OperationalError, "disk is full"):
                    call()
                self.assertFalse(self.conn.in_transaction)
                self.assertEqual((self.count("pending_measurements"), self.count("rejected")), (1, 1))

    def test_the_pause_grows_and_has_a_ceiling(self):
        with mock.patch.object(worker.random, "uniform", return_value=1.0):
            self.assertEqual([worker.retry_pause(n) for n in (1, 2, 3, 4, 5, 6, 5000)], [3, 6, 12, 24, 48, 60, 60])


class ConnectionSecurityTests(unittest.TestCase):
    """The expected answers follow the libpq documentation, chapter 32.1 and 32.19."""

    def setUp(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PG", "EDGE_"))}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_remote_servers_need_a_verified_connection(self):
        for dsn in ("host=db.example.com dbname=mes", "host=db.example.com sslmode=require",
                    "postgresql://u:s3cret@db.example.com/mes", "postgres://u:s3cret@192.0.2.7:6432/mes?sslmode=prefer",
                    "postgresql://u@db.example.com/mes?ssl=true", "host=localhost hostaddr=192.0.2.7 password=s3cret",
                    "host=localhost,db.example.com password='s3 cret'", "postgresql://u@localhost,db.example.com/mes",
                    "postgresql:///mes?host=db.example.com", "service=plant password=s3cret",
                    "host = 'db.example.com' sslmode = 'disable'", "dbname=mes host=[::1", "s3cret",
                    "postgresql://u:s3cret@[::1/mes", "sslmode=verify-full sslmode=disable host=db.example.com"):
            with self.subTest(dsn), self.assertRaises(worker.InsecureConnection) as caught:
                worker.check_connection_security(dsn)
            self.assertNotIn("s3", str(caught.exception))

    def test_verified_and_local_connections_pass_without_a_warning(self):
        for dsn in ("host=db.example.com sslmode=verify-full", "postgresql://u:p@db.example.com/mes?sslmode=verify-ca",
                    "host=127.0.0.1 dbname=mes", "postgresql://u@[::1]:5432/mes", "host=localhost", "dbname=mes",
                    "host=/var/run/postgresql", "postgresql:///mes?host=%2Ftmp", "host=db.example.com hostaddr=127.0.0.1",
                    "service=plant sslmode=verify-full", "postgresql://u@%2Ftmp/mes"):
            with self.subTest(dsn):
                self.assertIsNone(worker.check_connection_security(dsn))

    def test_a_uri_is_split_where_libpq_splits_it(self):
        """PostgreSQL 17, chapter 32.1.1.2: user and password end at the first @ before a slash."""
        for password in ("pa#ss", "7#Tr!x", "pa?ss", "pa[1]", "a:b", "a,b", "a=b&c", "%2F%40", "1?sslmode=verify-full"):
            address = f"postgresql://edge:{password}@"
            with self.subTest(password):
                for place in ("127.0.0.1:6432/mes", "[::1]:5432/mes", "localhost", "/mes?host=%2Ftmp",
                              "db.example.com/mes?sslmode=verify-full", "db.example.com?sslmode=verify-ca&",
                              "db.example.com/mes#x?sslmode=verify-full"):
                    self.assertIsNone(worker.check_connection_security(address + place), place)
                for place in ("db.example.com:6432/mes", "db.example.com", "localhost,db.example.com:5432/mes",
                              "localhost%2Cdb.example.com/mes", "/mes?host=db.example.com",
                              "127.0.0.1/mes?hostaddr=192.0.2.7", "db.example.com/mes?sslmode=verify-full&sslmode=prefer",
                              "db.example.com/mes?connect_timeout=5&ssl=true"):
                    with self.assertRaisesRegex(worker.InsecureConnection, "another host") as caught:
                        worker.check_connection_security(address + place)
                    self.assertNotIn(password, str(caught.exception))
        with self.assertRaisesRegex(worker.InsecureConnection, "another host"):
            worker.check_connection_security("postgresql://:12#x@db.example.com/mes")

    def test_an_address_that_libpq_cannot_read_is_named_with_the_remedy(self):
        for dsn in ("postgresql://edge:s3/cret@127.0.0.1/mes", "postgresql://edge:s3@cret@127.0.0.1/mes",
                    "postgresql://edge:s3cret@[::1/mes", "postgresql://edge@[]/mes", "postgresql://edge@[::1]x/mes",
                    "postgresql://edge@127.0.0.1:s3cret/mes", "postgresql://edge@127.0.0.1/mes?sslmode",
                    "postgresql://edge@127.0.0.1/mes?a=s3=b", "postgresql://edge@127.0.0.1/mes?a=1&&b=2"):
            with self.subTest(dsn), self.assertRaisesRegex(worker.InsecureConnection, "%2F for / and %40 for @") as caught:
                worker.check_connection_security(dsn)
            self.assertNotIn("s3", str(caught.exception))

    def test_the_environment_counts_like_in_libpq(self):
        with mock.patch.dict(os.environ, {"PGSSLMODE": "verify-full"}):
            self.assertIsNone(worker.check_connection_security("host=db.example.com"))
            with self.assertRaises(worker.InsecureConnection):
                worker.check_connection_security("host=db.example.com sslmode=require")
        with mock.patch.dict(os.environ, {"PGHOST": "db.example.com"}), self.assertRaises(worker.InsecureConnection):
            worker.check_connection_security("dbname=mes")

    def test_the_exception_is_explicit_and_warns(self):
        dsn = "postgresql://u:s3cret@db.example.com/mes"
        warning = worker.check_connection_security(dsn, allow_plaintext=True)
        self.assertIn("not verified", warning)
        self.assertNotIn("s3cret", warning)
        with mock.patch.dict(os.environ, {"EDGE_PG_ALLOW_PLAINTEXT": "1"}):
            self.assertIn("not verified", worker.check_connection_security(dsn))

    def test_no_connection_is_opened_when_it_is_refused(self):
        connect = mock.Mock()
        conn = worker.init_sqlite_buffer(":memory:")
        self.addCleanup(conn.close)
        worker.enqueue_local(conn, row())
        with mock.patch.dict(sys.modules, {"psycopg": types.SimpleNamespace(connect=connect)}):
            with self.assertRaises(worker.InsecureConnection):
                worker.flush_batch_report(conn, pg_dsn="host=db.example.com password=s3cret")
        connect.assert_not_called()

    @unittest.skipIf(os.name == "nt", "file modes do not exist on Windows")
    def test_new_local_store_is_readable_by_the_owner_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "buffer", "q.db")
            conn = worker.init_sqlite_buffer(path)
            self.addCleanup(conn.close)
            worker.enqueue_local(conn, row())
            for name in (os.path.dirname(path), path, path + "-wal", path + "-shm"):
                self.assertEqual(os.stat(name).st_mode & 0o077, 0, name)


class CommandTests(unittest.TestCase):
    def command(self, path, *args):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(worker, "SQLITE_PATH", path), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(err):
            code = worker.main(list(args))
        return code, out.getvalue(), err.getvalue()

    def test_a_store_that_is_not_there_is_named_and_not_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            text, empty, other = (os.path.join(tmp, name) for name in ("notes.txt", "empty.db", "other.db"))
            Path(text).write_text("not a database " * 100, encoding="utf-8")
            Path(empty).touch()
            with contextlib.closing(sqlite3.connect(other)) as conn:
                conn.execute("CREATE TABLE something_else (a)")
            before = {name: Path(tmp, name).read_bytes() for name in os.listdir(tmp)}
            for path, reason in ((os.path.join(tmp, "no", "such", "q.db"), "no local store"),
                                 (os.path.join(tmp, "q.db"), "no local store"), (tmp, "no local store"),
                                 (text, "cannot be read"), (empty, "not a local store"), (other, "not a local store")):
                for args in (("status",), ("rejected",), ("requeue", "--all"), ("requeue", "--id", "1")):
                    with self.subTest(path, args=args):
                        code, out, err = self.command(path, *args)
                        self.assertEqual((code, out), (3, ""))
                        for part in (reason, path, "EDGE_SQLITE_PATH"):
                            self.assertIn(part, err)
            self.assertEqual({name: Path(tmp, name).read_bytes() for name in os.listdir(tmp)}, before)

    def test_a_store_that_cannot_be_opened_is_an_error_without_a_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "q.db")
            worker.init_sqlite_buffer(path).close()
            for error in (PermissionError(13, "Permission denied"), sqlite3.OperationalError("disk I/O error")):
                for args, expected in ((("status",), 3), (("requeue", "--all"), 3), (("run",), 1), ((), 1)):
                    with self.subTest(str(error), args=args), mock.patch.object(worker, "init_sqlite_buffer", side_effect=error):
                        code, out, err = self.command(path, *args)
                        self.assertEqual((code, out), (expected, ""))
                        self.assertIn(f"[ERROR] The local store at {path} cannot be opened: ", err)

    def test_run_says_when_it_starts_with_a_new_store(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(worker, "PG_DSN", ""):
            path = os.path.join(tmp, "buffer", "q.db")
            self.assertEqual(self.command(path, "run")[:2], (1, f"[INFO] Creating a new local store at {path}\n"))
            self.assertEqual(self.command(path, "run")[:2], (1, ""))

    def test_answers_name_the_store_with_its_whole_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "q.db")
            worker.init_sqlite_buffer(path).close()
            relative = os.path.join(tmp, "x", "..", "q.db")
            os.mkdir(os.path.join(tmp, "x"))  # only Windows opens a path through a folder that is missing
            for args in (("status",), ("rejected",), ("requeue", "--all")):
                code, out, _ = self.command(relative, *args)
                self.assertEqual((code, json.loads(out)["store"]), (0, path))
            with mock.patch.object(worker, "PG_DSN", LOCAL), mock.patch.object(worker.time, "sleep", side_effect=KeyboardInterrupt):
                for error, line in ((sqlite3.OperationalError("database or disk is full"),
                                     "[ERROR] The local store does not work (database or disk is full)"),
                                    (ServerError("08006", "password s3cret"),
                                     "[WARN] Flush deferred for plant 10 (ServerError, SQLSTATE 08006)")):
                    out = io.StringIO()
                    with mock.patch.object(worker, "run_once", return_value=(worker.FlushResult(0, 0, 0), [(10, error)])), \
                            mock.patch.object(worker, "SQLITE_PATH", relative), contextlib.redirect_stdout(out), \
                            self.assertRaises(KeyboardInterrupt):
                        worker.main(["run"])
                    self.assertIn(f"0 waiting, 0 rejected, 0 conflicts in the local store {path}\n", out.getvalue())
                    self.assertIn(line, out.getvalue())
                    self.assertNotIn("s3cret", out.getvalue())

    def test_commands_list_and_requeue(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "q.db")
            conn = worker.init_sqlite_buffer(path)
            with self.assertRaises(worker.MeasurementRejected):
                worker.enqueue_local(conn, row(test_step_code="x" * 49))
            conn.close()

            def call(*args):
                return self.command(path, *args)[:2]

            code, text = call("status")
            self.assertEqual((code, json.loads(text)["rejected"]), (0, 1))
            code, text = call("rejected")
            listed = json.loads(text)["rows"][0]
            self.assertEqual((code, listed["id"], listed["refusedBy"], listed["row"]["test_step_code"]),
                             (0, 1, "worker", "x" * 49))
            self.assertIn("49 characters", listed["reason"])
            code, text = call("requeue", "--id", "1")
            self.assertEqual((code, json.loads(text)["stillRejected"]), (2, 1))
            self.assertEqual(call("requeue", "--id", "5"), (1, ""))
            with mock.patch.object(worker, "PG_DSN", "host=db.example.com password=s3cret"):
                self.assertEqual(call("run"), (1, ""))


if __name__ == "__main__":
    unittest.main()
