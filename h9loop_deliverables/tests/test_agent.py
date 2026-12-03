# tests/test_agent.py - Offline unit tests using a fake spreadsheet/worksheet (no network)
import io
import json
import os
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stdout

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

# Provide lightweight module stubs only if third-party packages are not installed in this Python env.
if "dotenv" not in sys.modules:
    dotenv_stub = types.ModuleType("dotenv")
    dotenv_stub.load_dotenv = lambda *args, **kwargs: False
    sys.modules["dotenv"] = dotenv_stub

if "rich" not in sys.modules:
    rich_stub = types.ModuleType("rich")
    rich_console = types.ModuleType("rich.console")
    rich_json = types.ModuleType("rich.json")

    class _DummyConsole:
        def status(self, *args, **kwargs):
            class _Ctx:
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            return _Ctx()

        def print(self, *args, **kwargs):
            pass

    rich_console.Console = _DummyConsole
    rich_json.JSON = lambda s: s
    sys.modules["rich"] = rich_stub
    sys.modules["rich.console"] = rich_console
    sys.modules["rich.json"] = rich_json

if "anthropic" not in sys.modules:
    anthropic_stub = types.ModuleType("anthropic")
    anthropic_types = types.ModuleType("anthropic.types")
    anthropic_mcp = types.ModuleType("anthropic.types.message_create_params")
    anthropic_bcp = types.ModuleType("anthropic.types.messages")
    anthropic_bcp_req = types.ModuleType("anthropic.types.messages.batch_create_params")

    class _DummyAnthropic:
        def __init__(self, *args, **kwargs):
            pass

    anthropic_stub.Anthropic = _DummyAnthropic
    anthropic_mcp.MessageCreateParamsNonStreaming = dict
    anthropic_bcp_req.Request = dict
    sys.modules["anthropic"] = anthropic_stub
    sys.modules["anthropic.types"] = anthropic_types
    sys.modules["anthropic.types.message_create_params"] = anthropic_mcp
    sys.modules["anthropic.types.messages"] = anthropic_bcp
    sys.modules["anthropic.types.messages.batch_create_params"] = anthropic_bcp_req

import agent
from sheet_schema import SHEET_HEADERS, TABS_ORDER
import sheets_writer


class FakeApiError(Exception):
    def __init__(self, status_code: int, message: str = "API error", headers=None):
        super().__init__(message)
        self.response = types.SimpleNamespace(
            status_code=status_code,
            headers=headers or {},
        )


class FakeWorksheet:
    def __init__(self, sheet_id: int, title: str, rows=None):
        self.id = sheet_id
        self.title = title
        self.rows = [list(r) for r in (rows or [])]
        self.append_calls = []

    def row_values(self, row_idx: int):
        if 1 <= row_idx <= len(self.rows):
            return list(self.rows[row_idx - 1])
        return []

    def col_values(self, col_idx: int):
        idx = col_idx - 1
        return [r[idx] if idx < len(r) else "" for r in self.rows]

    def get_all_values(self):
        return [list(r) for r in self.rows]

    def append_row(self, values, value_input_option="USER_ENTERED"):
        self.append_calls.append(("append_row", value_input_option, list(values)))
        self.rows.append(list(values))

    def append_rows(self, rows, value_input_option="USER_ENTERED"):
        self.append_calls.append(("append_rows", value_input_option, [list(r) for r in rows]))
        for r in rows:
            self.rows.append(list(r))

    def update(self, cell_range, values, value_input_option="USER_ENTERED"):
        self.append_calls.append(("update", value_input_option, [list(r) for r in values]))
        if cell_range == "A1" and values:
            if self.rows:
                self.rows[0] = list(values[0])
            else:
                self.rows.append(list(values[0]))


class FakeSpreadsheet:
    def __init__(self, initialize_headers=True):
        self._ws = {}
        self.batch_updates = []
        self.write_log = []
        for idx, tab in enumerate(TABS_ORDER, 1):
            rows = [list(SHEET_HEADERS[tab])] if initialize_headers else []
            self._ws[tab] = FakeWorksheet(idx, tab, rows=rows)

    def worksheets(self):
        return list(self._ws.values())

    def worksheet(self, title: str):
        if title not in self._ws:
            raise KeyError(title)
        return self._ws[title]

    def add_worksheet(self, title: str, rows=1000, cols=20):
        ws = FakeWorksheet(len(self._ws) + 1, title, rows=[])
        self._ws[title] = ws
        return ws

    def batch_update(self, body):
        self.batch_updates.append(body)
        id_to_ws = {ws.id: ws for ws in self._ws.values()}
        for req in body.get("requests", []):
            append_req = req["appendCells"]
            ws = id_to_ws[append_req["sheetId"]]
            self.write_log.append(ws.title)
            for row_obj in append_req["rows"]:
                decoded = []
                for cell in row_obj["values"]:
                    if not cell:
                        decoded.append("")
                    else:
                        uev = cell["userEnteredValue"]
                        if "boolValue" in uev:
                            decoded.append(uev["boolValue"])
                        elif "numberValue" in uev:
                            decoded.append(uev["numberValue"])
                        else:
                            decoded.append(uev["stringValue"])
                ws.rows.append(decoded)


class FakeAnthropicClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []
        self.messages = types.SimpleNamespace(create=self._create)

    def _create(self, **kwargs):
        self.calls.append(kwargs)
        payload = self.responses.pop(0)
        return types.SimpleNamespace(
            content=[types.SimpleNamespace(type="tool_use", input=payload)]
        )


def _clean_extraction(**overrides):
    base = {
        "document_type": "invoice",
        "invoice_number": "INV-2025-0421",
        "vendor_name": "Pinnacle Consulting Group",
        "vendor_address": "742 Innovation Drive, Suite 300, Austin, TX 78701",
        "vendor_phone": "(512) 555-0198",
        "customer_name": "Meridian Healthcare Systems",
        "invoice_date": "2025-01-15",
        "due_date": "2025-02-14",
        "purchase_order": "PO-8837",
        "payment_terms": "net_30",
        "currency": "USD",
        "line_items": [
            {"description": "Strategic planning workshop", "quantity": 2, "unit_price": 2500.0, "amount": 5000.0},
            {"description": "Market analysis report", "quantity": 1, "unit_price": 3200.0, "amount": 3200.0},
        ],
        "subtotal": 8200.0,
        "tax_rate": 10.0,
        "tax_amount": 820.0,
        "stated_total": 9020.0,
        "calculated_total": 9020.0,
        "conflict_detected": False,
        "category": "consulting",
        "category_detail": None,
        "confidence": "high",
        "flags": [],
    }
    base.update(overrides)
    return base


class TestSheetsWriterAndPipeline(unittest.TestCase):
    def test_raw_writing_types_empty_nulls_and_order(self):
        sheet = FakeSpreadsheet()
        ext = _clean_extraction(
            vendor_phone=None,
            purchase_order="=CMD|' /C calc'!A0",
            conflict_detected=True,
            confidence="medium",
            flags=["formula-like PO"],
        )
        record = {
            "run_id": "run_1",
            "source_file": "inv1.txt",
            "invoice_key": "abc123def456",
            "document_type": "invoice",
            "extraction": ext,
            "errors": [],
            "retries_used": 0,
            "review_route": "spot_check",
            "status": "pending_review",
            "timestamps": {"started_at": "2026-01-01T00:00:00Z", "extracted_at": "2026-01-01T00:00:01Z"},
        }

        res = sheets_writer.write_invoice(sheet, record, dry_run=False)
        self.assertEqual(res, "written")

        # Write order inside single atomic batchUpdate: Line_Items -> Review_Queue -> Invoices
        self.assertEqual(len(sheet.batch_updates), 1)
        self.assertEqual(sheet.write_log, ["Line_Items", "Review_Queue", "Invoices"])

        # Verify appendCells CellData encoding: null -> {}, numbers -> numberValue, bool -> boolValue, formula text -> stringValue
        inv_req = sheet.batch_updates[0]["requests"][-1]["appendCells"]
        cell_values = inv_req["rows"][0]["values"]
        headers = SHEET_HEADERS["Invoices"]

        phone_idx = headers.index("vendor_phone")
        po_idx = headers.index("purchase_order")
        total_idx = headers.index("stated_total")
        conflict_idx = headers.index("conflict_detected")
        date_idx = headers.index("invoice_date")

        self.assertEqual(cell_values[phone_idx], {})  # empty cell for None
        self.assertEqual(cell_values[po_idx], {"userEnteredValue": {"stringValue": "=CMD|' /C calc'!A0"}})
        self.assertNotIn("formulaValue", cell_values[po_idx]["userEnteredValue"])
        self.assertEqual(cell_values[total_idx], {"userEnteredValue": {"numberValue": 9020.0}})
        self.assertEqual(cell_values[conflict_idx], {"userEnteredValue": {"boolValue": True}})
        self.assertEqual(cell_values[date_idx], {"userEnteredValue": {"stringValue": "2025-01-15"}})

        # Verify Run_Log uses value_input_option="RAW"
        sheets_writer.log_run(
            sheet,
            {
                "run_id": "run_1",
                "started_at": "2026-01-01T00:00:00Z",
                "finished_at": "2026-01-01T00:00:02Z",
                "mode": "sync",
                "dry_run": False,
                "files_total": 1,
                "written": 1,
                "skipped_duplicates": 0,
                "retried": 0,
                "failed": 0,
                "auto_approved": 0,
                "spot_check": 1,
                "human_review": 0,
                "notes": "written_keys=abc123def456",
            },
            dry_run=False,
        )
        run_log_ws = sheet.worksheet("Run_Log")
        self.assertEqual(run_log_ws.append_calls[0][1], "RAW")

    def test_idempotency_skips_duplicate_and_permits_one_run_log_row(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inv_dir = os.path.join(tmpdir, "invoices")
            out_dir = os.path.join(tmpdir, "output")
            os.makedirs(inv_dir)
            inv_path = os.path.join(inv_dir, "invoice_01.txt")
            with open(inv_path, "w", encoding="utf-8") as f:
                f.write("sample invoice")

            key = agent.invoice_key(inv_path)
            self.assertEqual(len(key), 12)

            sheet = FakeSpreadsheet()
            # Pre-populate Invoices with the existing key (simulating S8 re-run)
            existing_row = [None] * len(SHEET_HEADERS["Invoices"])
            existing_row[SHEET_HEADERS["Invoices"].index("invoice_key")] = key
            sheet.worksheet("Invoices").rows.append(existing_row)

            client = FakeAnthropicClient([_clean_extraction()])
            rc = agent.run_agent(
                dry_run=False,
                input_dirs=[inv_dir],
                output_dir=out_dir,
                sheet=sheet,
                client=client,
                input_fn=lambda _: "yes",
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(client.calls), 0)  # never called model for duplicate
            self.assertEqual(len(sheet.batch_updates), 0)  # 0 new invoice-related writes
            self.assertEqual(len(sheet.worksheet("Invoices").rows), 2)  # header + 1 existing
            self.assertEqual(len(sheet.worksheet("Run_Log").rows), 2)  # header + 1 new Run_Log row

    def test_403_permission_error_no_retry_exposes_only_email_and_retains_log(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inv_dir = os.path.join(tmpdir, "invoices")
            out_dir = os.path.join(tmpdir, "output")
            os.makedirs(inv_dir)
            with open(os.path.join(inv_dir, "inv.txt"), "w", encoding="utf-8") as f:
                f.write("invoice body")

            sa_path = os.path.join(tmpdir, "sa.json")
            with open(sa_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "client_email": "bot@h9loop-test.iam.gserviceaccount.com",
                        "private_key": "SUPER_SECRET_PRIVATE_KEY_DO_NOT_PRINT",
                    },
                    f,
                )

            sheet = FakeSpreadsheet()
            call_count = 0

            def fail_403(body):
                nonlocal call_count
                call_count += 1
                raise FakeApiError(403, "The caller does not have permission")

            sheet.batch_update = fail_403
            client = FakeAnthropicClient([_clean_extraction()])

            old_sa = os.environ.get("GOOGLE_SERVICE_ACCOUNT_FILE")
            os.environ["GOOGLE_SERVICE_ACCOUNT_FILE"] = sa_path
            buf = io.StringIO()
            try:
                with redirect_stdout(buf):
                    rc = agent.run_agent(
                        dry_run=False,
                        input_dirs=[inv_dir],
                        output_dir=out_dir,
                        sheet=sheet,
                        client=client,
                        input_fn=lambda _: "yes",
                    )
            finally:
                if old_sa is None:
                    os.environ.pop("GOOGLE_SERVICE_ACCOUNT_FILE", None)
                else:
                    os.environ["GOOGLE_SERVICE_ACCOUNT_FILE"] = old_sa

            out = buf.getvalue()
            self.assertEqual(rc, 1)
            self.assertEqual(call_count, 1)  # 403 must NOT retry
            self.assertIn("Share the Sheet with bot@h9loop-test.iam.gserviceaccount.com as Editor.", out)
            self.assertNotIn("SUPER_SECRET_PRIVATE_KEY_DO_NOT_PRINT", out)
            self.assertTrue(os.path.exists(os.path.join(out_dir, "invoices.csv")))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "pending_run_logs.json")))

    def test_404_not_found_no_retry_message(self):
        sheet = FakeSpreadsheet()
        calls = 0

        def fail_404(body):
            nonlocal calls
            calls += 1
            raise FakeApiError(404, "Requested entity was not found")

        sheet.batch_update = fail_404
        rec = {
            "run_id": "r1",
            "source_file": "a.txt",
            "invoice_key": "k1",
            "document_type": "invoice",
            "extraction": _clean_extraction(),
            "errors": [],
            "retries_used": 0,
            "review_route": "auto_approve",
            "status": "approved",
            "timestamps": {"started_at": "2026-01-01T00:00:00Z"},
        }
        with self.assertRaises(sheets_writer.SheetOperationError) as ctx:
            sheets_writer.write_invoice(sheet, rec, dry_run=False)
        self.assertEqual(calls, 1)
        self.assertEqual(ctx.exception.error["category"], "not_found")
        self.assertIn("Check GOOGLE_SHEET_ID", ctx.exception.error["message"])

    def test_429_rate_limit_backoff_and_retry_after(self):
        sheet = FakeSpreadsheet()
        orig_batch_update = sheet.batch_update
        attempts = 0
        sleeps = []

        def flaky_429(body):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise FakeApiError(429, "Rate limit", headers={"Retry-After": "3"})
            if attempts <= 3:
                raise FakeApiError(429, "Rate limit")
            return orig_batch_update(body)

        sheet.batch_update = flaky_429
        rec = {
            "run_id": "r1",
            "source_file": "a.txt",
            "invoice_key": "k429",
            "document_type": "invoice",
            "extraction": _clean_extraction(),
            "errors": [],
            "retries_used": 0,
            "review_route": "auto_approve",
            "status": "approved",
            "timestamps": {"started_at": "2026-01-01T00:00:00Z"},
        }
        res = sheets_writer.write_invoice(sheet, rec, dry_run=False, sleep_fn=sleeps.append)
        self.assertEqual(res, "written")
        self.assertEqual(sleeps, [3.0, 2, 4])

        # Verify 5 tries max fails after [1, 2, 4, 8, 16]
        sleeps_exhaust = []

        def always_429(body):
            raise FakeApiError(429, "Rate limit")

        sheet.batch_update = always_429
        with self.assertRaises(sheets_writer.SheetOperationError):
            sheets_writer.write_invoice(sheet, rec, dry_run=False, sleep_fn=sleeps_exhaust.append)
        self.assertEqual(sleeps_exhaust, [1, 2, 4, 8, 16])

    def test_timeout_rechecks_existing_keys_before_retrying(self):
        sheet = FakeSpreadsheet()
        orig_batch_update = sheet.batch_update
        calls = 0

        def timeout_after_write(body):
            nonlocal calls
            calls += 1
            orig_batch_update(body)  # write actually succeeded on server
            raise TimeoutError("Read timed out")

        sheet.batch_update = timeout_after_write
        rec = {
            "run_id": "r1",
            "source_file": "a.txt",
            "invoice_key": "k_timeout_ok",
            "document_type": "invoice",
            "extraction": _clean_extraction(),
            "errors": [],
            "retries_used": 0,
            "review_route": "auto_approve",
            "status": "approved",
            "timestamps": {"started_at": "2026-01-01T00:00:00Z"},
        }
        sleeps = []
        res = sheets_writer.write_invoice(sheet, rec, dry_run=False, sleep_fn=sleeps.append)
        self.assertEqual(res, "written")
        self.assertEqual(calls, 1)  # Did NOT duplicate by retrying after key check found it!
        self.assertEqual(len(sheet.worksheet("Invoices").rows), 2)

    def test_validation_and_retry_and_routing_rules(self):
        # G5a & G5b & G5d & G5e
        bad = _clean_extraction(
            invoice_number=None,
            invoice_date="2025-02-30",  # invalid calendar date
            currency="zar",
            calculated_total=9100.0,
            stated_total=9020.0,
        )
        errs = agent.validate_extraction(bad)
        codes = {e["code"]: e for e in errs}
        self.assertFalse(codes["MISSING_REQUIRED_FIELD"]["retryable"])
        self.assertTrue(codes["INVALID_DATE"]["retryable"])
        self.assertTrue(codes["INVALID_CURRENCY"]["retryable"])
        self.assertTrue(codes["TOTAL_MISMATCH"]["retryable"])
        self.assertTrue(codes["LINE_SUM_MISMATCH"]["retryable"])

        # G7 routing overrides
        self.assertEqual(agent.classify_review_need(_clean_extraction(), []), "auto_approve")
        self.assertEqual(
            agent.classify_review_need(_clean_extraction(stated_total=50000.0, calculated_total=50000.0), []),
            "spot_check",
        )
        self.assertEqual(
            agent.classify_review_need(_clean_extraction(document_type="credit_note"), []),
            "spot_check",
        )
        self.assertEqual(
            agent.classify_review_need(_clean_extraction(document_type="not_an_invoice"), []),
            "human_review",
        )
        self.assertEqual(
            agent.classify_review_need(_clean_extraction(flags=["instruction-like text in document"]), []),
            "spot_check",
        )

    def test_dry_run_redaction_and_lock_file_and_reconcile(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inv_dir = os.path.join(tmpdir, "invoices")
            out_dir = os.path.join(tmpdir, "output")
            os.makedirs(inv_dir)
            with open(os.path.join(inv_dir, "inv.txt"), "w", encoding="utf-8") as f:
                f.write("invoice body")

            sheet = FakeSpreadsheet()
            # Add an orphan row in Line_Items for R7
            li_row = ["r0", "orphan999", 1, "Orphan item", 1, 100.0, 100.0, "USD"]
            sheet.worksheet("Line_Items").rows.append(li_row)

            client = FakeAnthropicClient([_clean_extraction()])
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = agent.run_agent(
                    dry_run=True,
                    input_dirs=[inv_dir],
                    output_dir=out_dir,
                    sheet=sheet,
                    client=client,
                )
            out = buf.getvalue()
            self.assertEqual(rc, 0)
            self.assertIn("orphan999", out)
            self.assertIn("[REDACTED]", out)
            self.assertNotIn("Pinnacle Consulting Group", out)
            self.assertNotIn("(512) 555-0198", out)
            self.assertEqual(len(sheet.batch_updates), 0)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "run.lock")))

            # Verify lock prevents concurrent runs
            lock_path = os.path.join(out_dir, "run.lock")
            fd = agent._acquire_lock(lock_path)
            try:
                rc_locked = agent.run_agent(
                    dry_run=True,
                    input_dirs=[inv_dir],
                    output_dir=out_dir,
                    sheet=sheet,
                    client=client,
                )
                self.assertEqual(rc_locked, 1)
            finally:
                agent._release_lock(fd, lock_path)

    def test_retry_skips_non_retryable_and_retries_retryable(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inv_dir = os.path.join(tmpdir, "invoices")
            out_dir = os.path.join(tmpdir, "output")
            os.makedirs(inv_dir)
            f1 = os.path.join(inv_dir, "inv_retry.txt")
            f2 = os.path.join(inv_dir, "inv_absent.txt")
            with open(f1, "w", encoding="utf-8") as f:
                f.write("retryable invoice")
            with open(f2, "w", encoding="utf-8") as f:
                f.write("informal invoice without invoice number")

            # f1 fails first with TOTAL_MISMATCH (retryable=True), succeeds on retry 1
            # f2 fails with missing invoice_number (retryable=False), must NOT retry
            client = FakeAnthropicClient(
                [
                    _clean_extraction(calculated_total=9000.0, stated_total=9020.0),
                    _clean_extraction(calculated_total=9020.0, stated_total=9020.0),
                    _clean_extraction(invoice_number=None),
                ]
            )
            sheet = FakeSpreadsheet()
            rc = agent.run_agent(
                dry_run=False,
                input_dirs=[inv_dir],
                output_dir=out_dir,
                sheet=sheet,
                client=client,
                input_fn=lambda _: "yes",
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(client.calls), 3)  # 2 calls for f1 (1 initial + 1 retry), 1 call for f2 (0 retries)
            # Confirm retry call passed is_error=True tool_result
            retry_msg = client.calls[1]["messages"][-1]["content"][0]
            self.assertTrue(retry_msg["is_error"])

    def test_batch_mode_matches_by_custom_id_and_tracks_failures(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inv_dir = os.path.join(tmpdir, "invoices")
            out_dir = os.path.join(tmpdir, "output")
            os.makedirs(inv_dir)
            p1 = os.path.join(inv_dir, "a.txt")
            p2 = os.path.join(inv_dir, "b.txt")
            with open(p1, "w", encoding="utf-8") as f:
                f.write("doc a")
            with open(p2, "w", encoding="utf-8") as f:
                f.write("doc b")

            k1 = agent.invoice_key(p1)
            k2 = agent.invoice_key(p2)

            # Out-of-order results: k2 arrives failed, k1 arrives succeeded
            batch_results = [
                types.SimpleNamespace(
                    custom_id=k2,
                    result=types.SimpleNamespace(type="errored", error=types.SimpleNamespace(message="boom")),
                ),
                types.SimpleNamespace(
                    custom_id=k1,
                    result=types.SimpleNamespace(
                        type="succeeded",
                        message=types.SimpleNamespace(
                            content=[types.SimpleNamespace(type="tool_use", input=_clean_extraction())]
                        ),
                    ),
                ),
            ]
            batches_api = types.SimpleNamespace(
                create=lambda requests: types.SimpleNamespace(id="batch_123", processing_status="in_progress"),
                retrieve=lambda bid: types.SimpleNamespace(id=bid, processing_status="ended"),
                results=lambda bid: iter(batch_results),
            )
            client = types.SimpleNamespace(messages=types.SimpleNamespace(batches=batches_api, create=lambda **k: None))
            sheet = FakeSpreadsheet()

            rc = agent.run_agent(
                dry_run=False,
                mode="batch",
                wait_for_batch=True,
                input_dirs=[inv_dir],
                output_dir=out_dir,
                sheet=sheet,
                client=client,
                input_fn=lambda _: "yes",
                sleep_fn=lambda _: None,
            )
            self.assertEqual(rc, 1)  # k2 failed so exit code 1, k1 was still written
            inv_keys = sheets_writer.existing_keys(sheet)
            self.assertIn(k1, inv_keys)
            self.assertNotIn(k2, inv_keys)

    def test_stratified_accuracy_report(self):
        results = {
            "invoice_01.txt": _clean_extraction(
                invoice_number="INV-2025-0421",
                vendor_name="Pinnacle Consulting Group",
                invoice_date="2025-01-15",
                stated_total=11149.75,
                category="consulting",
                line_items=[{"description": "a", "quantity": 1, "unit_price": 1, "amount": 1}] * 3,
            ),
            "invoice_07.txt": _clean_extraction(
                invoice_number=None,
                vendor_name="Mike's Plumbing & Heating",
                invoice_date="2025-03-18",
                stated_total=897.50,
                category="maintenance",
                line_items=[{"description": "a", "quantity": 1, "unit_price": 1, "amount": 1}] * 4,
            ),
        }
        buf = io.StringIO()
        with redirect_stdout(buf):
            report = agent.check_accuracy_stratified(results)
        self.assertEqual(report["by_type"]["invoice"]["correct"], 14)
        self.assertEqual(report["by_type"]["invoice"]["total"], 14)
        self.assertIn("Document type 'invoice'", buf.getvalue())
        self.assertIn("Field 'stated_total'", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
