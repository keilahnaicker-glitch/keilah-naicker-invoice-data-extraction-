# sheets_writer.py - Google Sheets reader/writer, error normalization, CSV mirror, and reconciliation
import csv
import json
import os
import socket
import time
from typing import Any, Callable, Dict, List, Optional, Set

from sheet_schema import SHEET_HEADERS, TABS_ORDER

try:
    import gspread
    from google.oauth2.service_account import Credentials
except ImportError:  # pragma: no cover - allows offline unit testing with fakes
    gspread = None
    Credentials = None

SCOPES = ["https://www.googleapis.com/auth/spreadsheets"]
RATE_LIMIT_BACKOFFS = [1, 2, 4, 8, 16]  # R4: 5 tries
TRANSIENT_BACKOFFS = [1, 2, 4]          # R5: up to 3 retries


class SheetOperationError(Exception):
    """Normalized error raised when a Google Sheets call fails."""

    def __init__(self, error_dict: Dict[str, Any]):
        self.error = error_dict
        super().__init__(error_dict.get("message", "Google Sheets error"))


def read_service_account_email(service_account_file: str) -> Optional[str]:
    """Read ONLY client_email from the service account JSON file (R2, G11)."""
    if not service_account_file or not os.path.exists(service_account_file):
        return None
    try:
        with open(service_account_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        email = data.get("client_email")
        return str(email) if email else None
    except Exception:
        return None


def _extract_status_and_retry_after(exc: Exception) -> tuple[Optional[int], Optional[float]]:
    """Extract HTTP status code and Retry-After seconds from gspread/API exceptions."""
    status = None
    retry_after = None

    response = getattr(exc, "response", None)
    if response is not None:
        status = getattr(response, "status_code", None) or getattr(response, "status", None)
        headers = getattr(response, "headers", None) or {}
        ra_raw = headers.get("Retry-After") or headers.get("retry-after")
        if ra_raw is not None:
            try:
                retry_after = float(ra_raw)
            except (TypeError, ValueError):
                retry_after = None

    if status is None:
        code = getattr(exc, "code", None)
        if isinstance(code, int):
            status = code

    if status is None:
        msg = str(exc).lower()
        if "403" in msg or "permission" in msg or "forbidden" in msg:
            status = 403
        elif "404" in msg or "not found" in msg or "spreadsheetnotfound" in type(exc).__name__.lower():
            status = 404
        elif "429" in msg or "quota" in msg or "rate limit" in msg:
            status = 429
        elif any(code_str in msg for code_str in ("500", "502", "503", "504")):
            status = 503

    return status, retry_after


def normalize_sheets_error(
    exc: Exception,
    service_account_file: Optional[str] = None,
) -> Dict[str, Any]:
    """Turn any Google Sheets/network exception into the Section 3 error contract."""
    if isinstance(exc, SheetOperationError):
        return exc.error

    status, retry_after = _extract_status_and_retry_after(exc)
    exc_name = type(exc).__name__.lower()

    if isinstance(exc, (TimeoutError, socket.timeout)) or "timeout" in exc_name or "timed out" in str(exc).lower():
        return {
            "is_error": True,
            "category": "timeout",
            "retryable": True,
            "retry_after_s": retry_after,
            "field": None,
            "message": f"Google Sheets request timed out: {exc}",
        }

    if status == 403:
        client_email = read_service_account_email(service_account_file or "")
        if client_email:
            msg = f"Share the Sheet with {client_email} as Editor."
        else:
            msg = "Permission denied (403). Share the Sheet with the service account client_email as Editor."
        return {
            "is_error": True,
            "category": "permission",
            "retryable": False,
            "retry_after_s": None,
            "field": "GOOGLE_SHEET_ID",
            "message": msg,
        }

    if status == 404 or "spreadsheetnotfound" in exc_name:
        return {
            "is_error": True,
            "category": "not_found",
            "retryable": False,
            "retry_after_s": None,
            "field": "GOOGLE_SHEET_ID",
            "message": "Check GOOGLE_SHEET_ID (the long id in the Sheet’s address).",
        }

    if status == 429:
        return {
            "is_error": True,
            "category": "rate_limit",
            "retryable": True,
            "retry_after_s": retry_after,
            "field": None,
            "message": "Google Sheets rate limit exceeded (429).",
        }

    if status in (500, 502, 503, 504) or "connection" in exc_name:
        return {
            "is_error": True,
            "category": "unavailable",
            "retryable": True,
            "retry_after_s": retry_after,
            "field": None,
            "message": f"Google Sheets temporarily unavailable ({status or exc_name}).",
        }

    if status == 401:
        return {
            "is_error": True,
            "category": "auth",
            "retryable": False,
            "retry_after_s": None,
            "field": "GOOGLE_SERVICE_ACCOUNT_FILE",
            "message": "Google Sheets authentication failed (401). Check GOOGLE_SERVICE_ACCOUNT_FILE.",
        }

    return {
        "is_error": True,
        "category": "unavailable",
        "retryable": False,
        "retry_after_s": None,
        "field": None,
        "message": f"Google Sheets error: {exc}",
    }


def _call_with_sheets_retry(
    fn: Callable[[], Any],
    service_account_file: Optional[str] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    before_retry_fn: Optional[Callable[[Dict[str, Any]], Optional[Any]]] = None,
) -> Any:
    """Execute a Google Sheets call with R2/R3/R4/R5 retry and timeout recovery."""
    rate_attempt = 0
    transient_attempt = 0

    while True:
        try:
            return fn()
        except Exception as exc:
            err = normalize_sheets_error(exc, service_account_file=service_account_file)
            category = err["category"]

            if not err["retryable"]:
                raise SheetOperationError(err) from exc

            if category == "rate_limit":
                if rate_attempt >= len(RATE_LIMIT_BACKOFFS):
                    raise SheetOperationError(err) from exc
                wait_s = RATE_LIMIT_BACKOFFS[rate_attempt]
                if err["retry_after_s"] is not None:
                    wait_s = max(float(err["retry_after_s"]), float(wait_s))
                rate_attempt += 1
                sleep_fn(wait_s)
                continue

            # R5: 5xx or network timeout -> up to 3 retries with backoff
            if before_retry_fn is not None:
                recovered = before_retry_fn(err)
                if recovered is not None:
                    return recovered

            if transient_attempt >= len(TRANSIENT_BACKOFFS):
                raise SheetOperationError(err) from exc
            wait_s = TRANSIENT_BACKOFFS[transient_attempt]
            transient_attempt += 1
            sleep_fn(wait_s)


def open_spreadsheet(sheet_id: str, service_account_file: str):
    """Authenticate with service account JSON and open the target Google Sheet."""
    if gspread is None or Credentials is None:
        raise SheetOperationError(
            {
                "is_error": True,
                "category": "unavailable",
                "retryable": False,
                "retry_after_s": None,
                "field": None,
                "message": "gspread/google-auth packages are not installed.",
            }
        )
    if not service_account_file or not os.path.exists(service_account_file):
        raise SheetOperationError(
            {
                "is_error": True,
                "category": "auth",
                "retryable": False,
                "retry_after_s": None,
                "field": "GOOGLE_SERVICE_ACCOUNT_FILE",
                "message": "GOOGLE_SERVICE_ACCOUNT_FILE is missing or does not exist.",
            }
        )
    if not sheet_id:
        raise SheetOperationError(
            {
                "is_error": True,
                "category": "not_found",
                "retryable": False,
                "retry_after_s": None,
                "field": "GOOGLE_SHEET_ID",
                "message": "Check GOOGLE_SHEET_ID (the long id in the Sheet’s address).",
            }
        )

    def _open():
        creds = Credentials.from_service_account_file(service_account_file, scopes=SCOPES)
        client = gspread.authorize(creds)
        return client.open_by_key(sheet_id)

    return _call_with_sheets_retry(_open, service_account_file=service_account_file)


def to_raw_value(value: Any) -> Any:
    """Convert a Python value for gspread RAW append_row (empty cell for None, typed numbers/bools)."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    return str(value)


def to_cell_data(value: Any) -> Dict[str, Any]:
    """Convert a Python value to Sheets API CellData with ExtendedValue (G10)."""
    if value is None:
        return {}
    if isinstance(value, bool):
        return {"userEnteredValue": {"boolValue": value}}
    if isinstance(value, (int, float)):
        return {"userEnteredValue": {"numberValue": value}}
    return {"userEnteredValue": {"stringValue": str(value)}}


def _get_worksheet_map(sheet) -> Dict[str, Any]:
    """Return {title: worksheet} mapping from a spreadsheet."""
    return {ws.title: ws for ws in sheet.worksheets()}


def verify_sheet_schema(
    sheet,
    service_account_file: Optional[str] = None,
) -> tuple[bool, List[str]]:
    """Verify all four tabs exist with exact header rows from sheet_schema.py (G10)."""
    problems: List[str] = []

    def _check():
        ws_map = _get_worksheet_map(sheet)
        local_problems: List[str] = []
        for tab_name in TABS_ORDER:
            if tab_name not in ws_map:
                local_problems.append(f"Missing tab '{tab_name}'.")
                continue
            ws = ws_map[tab_name]
            row1 = ws.row_values(1)
            expected = SHEET_HEADERS[tab_name]
            if row1 != expected:
                local_problems.append(
                    f"Tab '{tab_name}' header mismatch: got {row1}, expected {expected}."
                )
        return local_problems

    problems = _call_with_sheets_retry(_check, service_account_file=service_account_file)
    return (len(problems) == 0, problems)


def init_sheet(
    sheet,
    service_account_file: Optional[str] = None,
) -> List[str]:
    """Create missing tabs or write exact header rows on empty tabs using RAW values (G10)."""
    actions: List[str] = []

    def _run_init():
        ws_map = _get_worksheet_map(sheet)
        local_actions: List[str] = []
        for tab_name in TABS_ORDER:
            expected = SHEET_HEADERS[tab_name]
            if tab_name not in ws_map:
                ws = sheet.add_worksheet(title=tab_name, rows=1000, cols=len(expected))
                ws.append_row(expected, value_input_option="RAW")
                local_actions.append(f"Created tab '{tab_name}' with header row.")
            else:
                ws = ws_map[tab_name]
                all_vals = ws.get_all_values()
                if not all_vals:
                    ws.append_row(expected, value_input_option="RAW")
                    local_actions.append(f"Initialized header row on empty tab '{tab_name}'.")
                elif all_vals[0] == expected:
                    local_actions.append(f"Tab '{tab_name}' already matches schema.")
                elif len(all_vals) == 1:
                    ws.update("A1", [expected], value_input_option="RAW")
                    local_actions.append(f"Updated header row on empty-data tab '{tab_name}'.")
                else:
                    raise SheetOperationError(
                        {
                            "is_error": True,
                            "category": "validation",
                            "retryable": False,
                            "retry_after_s": None,
                            "field": tab_name,
                            "message": (
                                f"Tab '{tab_name}' has mismatched headers and existing data rows; "
                                "refusing to overwrite."
                            ),
                        }
                    )
        return local_actions

    actions = _call_with_sheets_retry(_run_init, service_account_file=service_account_file)
    return actions


def existing_keys(
    sheet,
    service_account_file: Optional[str] = None,
) -> Set[str]:
    """READ-ONLY: return the set of invoice_key strings already present in Invoices tab (G9)."""

    def _read():
        ws = sheet.worksheet("Invoices")
        headers = ws.row_values(1)
        if "invoice_key" not in headers:
            return set()
        col_idx = headers.index("invoice_key") + 1
        values = ws.col_values(col_idx)
        return {str(v).strip() for v in values[1:] if str(v).strip()}

    return _call_with_sheets_retry(_read, service_account_file=service_account_file)


def reconcile_orphans(
    sheet,
    service_account_file: Optional[str] = None,
) -> Dict[str, List[str]]:
    """READ-ONLY: find orphan invoice_keys in Line_Items or Review_Queue missing from Invoices (R7)."""

    def _scan():
        ws_map = _get_worksheet_map(sheet)
        if "Invoices" not in ws_map:
            return {}
        inv_keys = existing_keys(sheet, service_account_file=service_account_file)
        orphans: Dict[str, List[str]] = {}
        for tab_name in ("Line_Items", "Review_Queue"):
            ws = ws_map.get(tab_name)
            if ws is None:
                continue
            headers = ws.row_values(1)
            if "invoice_key" not in headers:
                continue
            col_idx = headers.index("invoice_key") + 1
            col_vals = ws.col_values(col_idx)[1:]
            missing = sorted({str(k).strip() for k in col_vals if str(k).strip() and str(k).strip() not in inv_keys})
            if missing:
                orphans[tab_name] = missing
        return orphans

    return _call_with_sheets_retry(_scan, service_account_file=service_account_file)


def _format_category(extraction: Dict[str, Any]) -> tuple[Optional[str], Optional[str]]:
    cat = extraction.get("category")
    detail = extraction.get("category_detail")
    if isinstance(cat, dict):
        return cat.get("value"), cat.get("detail") or detail
    return cat, detail


def _format_confidence_and_flags(extraction: Dict[str, Any]) -> tuple[Optional[str], List[str]]:
    conf = extraction.get("confidence")
    flags = extraction.get("flags")
    if isinstance(conf, dict):
        overall = conf.get("overall")
        if flags is None:
            flags = conf.get("flags", [])
        return overall, list(flags or [])
    return conf, list(flags or [])


def build_invoices_row(record: Dict[str, Any]) -> List[Any]:
    """Build one typed row matching SHEET_HEADERS['Invoices']."""
    ext = record.get("extraction") or {}
    cat_val, cat_detail = _format_category(ext)
    conf_val, flags = _format_confidence_and_flags(ext)
    flags_cell = "; ".join(flags) if flags else None
    processed_at = (record.get("timestamps") or {}).get("written_at") or (
        record.get("timestamps") or {}
    ).get("extracted_at")

    return [
        record.get("run_id"),
        record.get("invoice_key"),
        record.get("source_file"),
        record.get("document_type") or ext.get("document_type"),
        ext.get("invoice_number"),
        ext.get("vendor_name"),
        ext.get("vendor_address"),
        ext.get("vendor_phone"),
        ext.get("customer_name"),
        ext.get("invoice_date"),
        ext.get("due_date"),
        ext.get("purchase_order"),
        ext.get("payment_terms"),
        ext.get("currency"),
        ext.get("subtotal"),
        ext.get("tax_rate"),
        ext.get("tax_amount"),
        ext.get("stated_total"),
        ext.get("calculated_total"),
        bool(ext.get("conflict_detected", False)),
        cat_val,
        cat_detail,
        conf_val,
        flags_cell,
        record.get("review_route"),
        record.get("status"),
        int(record.get("retries_used", 0)),
        processed_at,
    ]


def build_line_items_rows(record: Dict[str, Any]) -> List[List[Any]]:
    """Build typed rows matching SHEET_HEADERS['Line_Items']."""
    ext = record.get("extraction") or {}
    items = ext.get("line_items") or []
    currency = ext.get("currency")
    rows: List[List[Any]] = []
    for idx, item in enumerate(items, 1):
        rows.append(
            [
                record.get("run_id"),
                record.get("invoice_key"),
                idx,
                item.get("description"),
                item.get("quantity"),
                item.get("unit_price"),
                item.get("amount"),
                currency,
            ]
        )
    return rows


def build_review_queue_rows(record: Dict[str, Any]) -> List[List[Any]]:
    """Build typed row matching SHEET_HEADERS['Review_Queue'] when review is required."""
    route = record.get("review_route")
    errors = record.get("errors") or []
    if route == "auto_approve" and not errors:
        return []

    ext = record.get("extraction") or {}
    conf_val, flags = _format_confidence_and_flags(ext)
    flags_cell = "; ".join(flags) if flags else None
    err_messages = [
        f"{e.get('code', 'ERROR')}:{e.get('field') or '-'}:{e.get('message', '')}"
        if isinstance(e, dict)
        else str(e)
        for e in errors
    ]
    errors_cell = " | ".join(err_messages) if err_messages else None
    created_at = (record.get("timestamps") or {}).get("extracted_at") or (
        record.get("timestamps") or {}
    ).get("started_at")

    return [
        [
            record.get("run_id"),
            record.get("invoice_key"),
            record.get("source_file"),
            record.get("document_type") or ext.get("document_type"),
            route,
            record.get("status"),
            conf_val,
            flags_cell,
            errors_cell,
            ext.get("stated_total"),
            ext.get("calculated_total"),
            created_at,
        ]
    ]


def build_run_log_row(run_summary: Dict[str, Any]) -> List[Any]:
    """Build one typed row matching SHEET_HEADERS['Run_Log'] (POPIA-safe counts & keys only)."""
    return [
        run_summary.get("run_id"),
        run_summary.get("started_at"),
        run_summary.get("finished_at"),
        run_summary.get("mode"),
        bool(run_summary.get("dry_run", False)),
        int(run_summary.get("files_total", 0)),
        int(run_summary.get("written", 0)),
        int(run_summary.get("skipped_duplicates", 0)),
        int(run_summary.get("retried", 0)),
        int(run_summary.get("failed", 0)),
        int(run_summary.get("auto_approved", 0)),
        int(run_summary.get("spot_check", 0)),
        int(run_summary.get("human_review", 0)),
        run_summary.get("notes"),
    ]


def write_line_items_tab(sheet, rows: List[List[Any]]) -> None:
    """Append Line_Items rows with RAW input option."""
    if not rows:
        return
    ws = sheet.worksheet("Line_Items")
    raw_rows = [[to_raw_value(v) for v in row] for row in rows]
    ws.append_rows(raw_rows, value_input_option="RAW")


def write_review_queue_tab(sheet, rows: List[List[Any]]) -> None:
    """Append Review_Queue rows with RAW input option."""
    if not rows:
        return
    ws = sheet.worksheet("Review_Queue")
    raw_rows = [[to_raw_value(v) for v in row] for row in rows]
    ws.append_rows(raw_rows, value_input_option="RAW")


def write_invoices_tab(sheet, row: List[Any]) -> None:
    """Append a single Invoices row with RAW input option."""
    ws = sheet.worksheet("Invoices")
    ws.append_row([to_raw_value(v) for v in row], value_input_option="RAW")


def build_append_cells_requests(sheet, record: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Build atomic appendCells requests ordered Line_Items -> Review_Queue -> Invoices (G10)."""
    ws_map = _get_worksheet_map(sheet)
    requests: List[Dict[str, Any]] = []

    line_rows = build_line_items_rows(record)
    review_rows = build_review_queue_rows(record)
    invoice_row = build_invoices_row(record)

    tab_batches = [
        ("Line_Items", line_rows),
        ("Review_Queue", review_rows),
        ("Invoices", [invoice_row]),
    ]

    for tab_name, rows in tab_batches:
        if not rows:
            continue
        ws = ws_map[tab_name]
        requests.append(
            {
                "appendCells": {
                    "sheetId": ws.id,
                    "rows": [{"values": [to_cell_data(v) for v in row]} for row in rows],
                    "fields": "userEnteredValue",
                }
            }
        )

    return requests


def format_redacted_preview(record: Dict[str, Any]) -> Dict[str, List[Dict[str, Any]]]:
    """Return POPIA-redacted row previews grouped by tab for --dry-run console output (G12, G13)."""
    inv_row = build_invoices_row(record)
    inv_headers = SHEET_HEADERS["Invoices"]
    redacted_inv_fields = {"vendor_name", "vendor_address", "vendor_phone", "customer_name"}
    inv_preview = {
        h: ("[REDACTED]" if h in redacted_inv_fields and v is not None else v)
        for h, v in zip(inv_headers, inv_row)
    }

    li_headers = SHEET_HEADERS["Line_Items"]
    li_previews = []
    for row in build_line_items_rows(record):
        li_previews.append(
            {
                h: ("[REDACTED]" if h == "description" and v is not None else v)
                for h, v in zip(li_headers, row)
            }
        )

    rq_headers = SHEET_HEADERS["Review_Queue"]
    rq_previews = [dict(zip(rq_headers, row)) for row in build_review_queue_rows(record)]

    return {
        "Line_Items": li_previews,
        "Review_Queue": rq_previews,
        "Invoices": [inv_preview],
    }


def write_invoice(
    sheet,
    record: Dict[str, Any],
    dry_run: bool = False,
    service_account_file: Optional[str] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> str:
    """Write one invoice record atomically using batchUpdate appendCells (G10, R2-R5).

    After an ambiguous timeout or 5xx error, re-checks existing_keys(sheet) before retrying
    so a completed write is never duplicated.
    """
    if dry_run:
        return "dry_run"

    inv_key = record["invoice_key"]
    already_written = False

    def _before_retry(err: Dict[str, Any]) -> Optional[str]:
        nonlocal already_written
        if err["category"] in ("timeout", "unavailable"):
            keys_now = existing_keys(sheet, service_account_file=service_account_file)
            if inv_key in keys_now:
                already_written = True
                return "written"
        return None

    def _do_write() -> str:
        requests = build_append_cells_requests(sheet, record)
        if hasattr(sheet, "batch_update"):
            sheet.batch_update({"requests": requests})
        else:
            # Ordered fallback: Line_Items first, Review_Queue second, Invoices last
            write_line_items_tab(sheet, build_line_items_rows(record))
            write_review_queue_tab(sheet, build_review_queue_rows(record))
            write_invoices_tab(sheet, build_invoices_row(record))
        return "written"

    result = _call_with_sheets_retry(
        _do_write,
        service_account_file=service_account_file,
        sleep_fn=sleep_fn,
        before_retry_fn=_before_retry,
    )
    if already_written:
        return "written"
    return result


def log_run(
    sheet,
    run_summary: Dict[str, Any],
    dry_run: bool = False,
    service_account_file: Optional[str] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> bool:
    """Append one Run_Log row using RAW input (G10, G12)."""
    if dry_run:
        return False

    row = [to_raw_value(v) for v in build_run_log_row(run_summary)]

    def _append_log():
        ws = sheet.worksheet("Run_Log")
        ws.append_row(row, value_input_option="RAW")
        return True

    return _call_with_sheets_retry(
        _append_log,
        service_account_file=service_account_file,
        sleep_fn=sleep_fn,
    )


def _append_csv_rows(csv_path: str, headers: List[str], rows: List[List[Any]]) -> None:
    if not rows:
        return
    os.makedirs(os.path.dirname(csv_path), exist_ok=True)
    file_exists = os.path.exists(csv_path) and os.path.getsize(csv_path) > 0
    with open(csv_path, "a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow(headers)
        for row in rows:
            writer.writerow(["" if v is None else v for v in row])


def mirror_csv(record: Dict[str, Any], output_dir: str = "output") -> None:
    """Write a local CSV copy of the record to output/ (G12). Never touches the Sheet."""
    os.makedirs(output_dir, exist_ok=True)
    _append_csv_rows(
        os.path.join(output_dir, "line_items.csv"),
        SHEET_HEADERS["Line_Items"],
        build_line_items_rows(record),
    )
    _append_csv_rows(
        os.path.join(output_dir, "review_queue.csv"),
        SHEET_HEADERS["Review_Queue"],
        build_review_queue_rows(record),
    )
    _append_csv_rows(
        os.path.join(output_dir, "invoices.csv"),
        SHEET_HEADERS["Invoices"],
        [build_invoices_row(record)],
    )


def mirror_run_log_csv(run_summary: Dict[str, Any], output_dir: str = "output") -> None:
    """Write Run_Log row locally to output/run_log.csv."""
    os.makedirs(output_dir, exist_ok=True)
    _append_csv_rows(
        os.path.join(output_dir, "run_log.csv"),
        SHEET_HEADERS["Run_Log"],
        [build_run_log_row(run_summary)],
    )


def retain_failed_run_log(run_summary: Dict[str, Any], output_dir: str = "output") -> str:
    """Retain a failed Run_Log locally in output/pending_run_logs.json until Sheets access is restored."""
    os.makedirs(output_dir, exist_ok=True)
    path = os.path.join(output_dir, "pending_run_logs.json")
    pending: List[Dict[str, Any]] = []
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, list):
                    pending = loaded
        except Exception:
            pending = []
    pending.append(run_summary)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(pending, f, indent=2)
    mirror_run_log_csv(run_summary, output_dir=output_dir)
    return path


def flush_pending_run_logs(
    sheet,
    output_dir: str = "output",
    service_account_file: Optional[str] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> int:
    """Flush any locally retained Run_Log entries once Sheets access is restored."""
    path = os.path.join(output_dir, "pending_run_logs.json")
    if not os.path.exists(path):
        return 0
    try:
        with open(path, "r", encoding="utf-8") as f:
            pending = json.load(f)
    except Exception:
        return 0
    if not isinstance(pending, list) or not pending:
        return 0

    flushed = 0
    remaining: List[Dict[str, Any]] = []
    for idx, entry in enumerate(pending):
        try:
            log_run(
                sheet,
                entry,
                dry_run=False,
                service_account_file=service_account_file,
                sleep_fn=sleep_fn,
            )
            flushed += 1
        except SheetOperationError:
            remaining = pending[idx:]
            break

    if remaining:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(remaining, f, indent=2)
    else:
        os.remove(path)
    return flushed
