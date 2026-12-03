# agent.py - H9loop Invoice Data Extraction Agent
# Entry point: python agent.py run [--dry-run] [--only FILE] [--mode sync|batch] [--init-sheet]

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import sys
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

import anthropic
from dotenv import load_dotenv

from config import HIGH_VALUE_THRESHOLD, MAX_RETRIES, MODEL
from data import FEW_SHOT_EXAMPLES, LABELED_VALIDATIONS
from main import format_few_shot_examples, load_extraction_prompt
from schema import extract_invoice_schema
from sheets_writer import (
    SheetOperationError,
    existing_keys,
    flush_pending_run_logs,
    format_redacted_preview,
    init_sheet,
    log_run,
    mirror_csv,
    mirror_run_log_csv,
    open_spreadsheet,
    reconcile_orphans,
    retain_failed_run_log,
    verify_sheet_schema,
    write_invoice,
)

load_dotenv()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
INVOICES_DIR = os.path.join(BASE_DIR, "invoices")
INVOICES_EXTRA_DIR = os.path.join(BASE_DIR, "invoices_extra")
OUTPUT_DIR = os.path.join(BASE_DIR, "output")
LOCK_PATH = os.path.join(OUTPUT_DIR, "run.lock")

ANTHROPIC_BACKOFFS = [1, 2, 4, 8]
REQUIRED_INVOICE_FIELDS = ("invoice_number", "invoice_date", "vendor_name", "stated_total")
CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def invoice_key(path: str) -> str:
    """Return the first 12 hex characters of the SHA-256 of the file's bytes (G9). Reads file only."""
    with open(path, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    return digest[:12]


def _is_valid_calendar_date(value: Any) -> bool:
    if not isinstance(value, str) or not DATE_RE.match(value):
        return False
    try:
        datetime.strptime(value, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _normalize_anthropic_error(exc: Exception) -> Dict[str, Any]:
    """Normalize Anthropic API errors into the Section 3 error schema (R6)."""
    status = getattr(exc, "status_code", None)
    if status is None:
        resp = getattr(exc, "response", None)
        status = getattr(resp, "status_code", None) if resp is not None else None

    msg_lower = str(exc).lower()
    retry_after = None
    resp = getattr(exc, "response", None)
    if resp is not None:
        headers = getattr(resp, "headers", None) or {}
        ra = headers.get("Retry-After") or headers.get("retry-after")
        if ra is not None:
            try:
                retry_after = float(ra)
            except (TypeError, ValueError):
                retry_after = None

    if "credit" in msg_lower or "balance" in msg_lower or status == 402:
        return {
            "is_error": True,
            "category": "auth",
            "retryable": False,
            "retry_after_s": None,
            "field": "ANTHROPIC_API_KEY",
            "message": "Anthropic API credit balance is too low. Top up credits before re-running.",
        }

    if status == 401 or "authentication" in type(exc).__name__.lower() or "api key" in msg_lower:
        return {
            "is_error": True,
            "category": "auth",
            "retryable": False,
            "retry_after_s": None,
            "field": "ANTHROPIC_API_KEY",
            "message": "Check ANTHROPIC_API_KEY.",
        }

    if status == 404 or ("model" in msg_lower and "not found" in msg_lower):
        return {
            "is_error": True,
            "category": "not_found",
            "retryable": False,
            "retry_after_s": None,
            "field": "MODEL",
            "message": "Update MODEL in config.py (model names are retired over time).",
        }

    if status == 429 or "rate" in msg_lower:
        return {
            "is_error": True,
            "category": "rate_limit",
            "retryable": True,
            "retry_after_s": retry_after,
            "field": None,
            "message": f"Anthropic rate limit (429): {exc}",
        }

    if status in (500, 502, 503, 504, 529) or "timeout" in type(exc).__name__.lower():
        category = "timeout" if "timeout" in type(exc).__name__.lower() else "unavailable"
        return {
            "is_error": True,
            "category": category,
            "retryable": True,
            "retry_after_s": retry_after,
            "field": None,
            "message": f"Anthropic temporary error ({status or type(exc).__name__}): {exc}",
        }

    return {
        "is_error": True,
        "category": "unavailable",
        "retryable": False,
        "retry_after_s": None,
        "field": None,
        "message": f"Anthropic error: {exc}",
    }


def _call_anthropic_with_retry(
    fn: Callable[[], Any],
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Any:
    """Call Anthropic SDK with R6 retry/backoff for 429 and 5xx."""
    for attempt in range(len(ANTHROPIC_BACKOFFS) + 1):
        try:
            return fn()
        except Exception as exc:
            err = _normalize_anthropic_error(exc)
            if not err["retryable"] or attempt >= len(ANTHROPIC_BACKOFFS):
                raise RuntimeError(json.dumps(err)) from exc
            wait_s = ANTHROPIC_BACKOFFS[attempt]
            if err["retry_after_s"] is not None:
                wait_s = max(float(err["retry_after_s"]), float(wait_s))
            sleep_fn(wait_s)


def extract_invoice(
    client,
    invoice_text: str,
    system_prompt: str,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Optional[Dict[str, Any]]:
    """Call the model with tool_choice forced to extract_invoice (G3, G8). No extended thinking."""
    messages = [
        {
            "role": "user",
            "content": (
                "Extract all fields from this invoice:\n\n"
                f"<invoice>\n{invoice_text}\n</invoice>"
            ),
        }
    ]

    def _create():
        return client.messages.create(
            model=MODEL,
            max_tokens=4096,
            system=system_prompt,
            tools=[extract_invoice_schema],
            tool_choice={"type": "tool", "name": "extract_invoice"},
            messages=messages,
        )

    response = _call_anthropic_with_retry(_create, sleep_fn=sleep_fn)
    for block in response.content:
        if getattr(block, "type", None) == "tool_use":
            return block.input
    return None


def validate_extraction(extraction: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Validate extracted data in code (G5). Never calls the model.

    Returns a list of error dicts: {"code", "field", "retryable", "message"}.
    """
    if not extraction:
        return [
            {
                "code": "EMPTY_EXTRACTION",
                "field": None,
                "retryable": True,
                "message": "Model returned empty extraction.",
            }
        ]

    errors: List[Dict[str, Any]] = []
    doc_type = extraction.get("document_type")

    # (d) Real calendar date validation whenever date fields are non-null
    for date_field in ("invoice_date", "due_date"):
        val = extraction.get(date_field)
        if val is not None and not _is_valid_calendar_date(val):
            errors.append(
                {
                    "code": "INVALID_DATE",
                    "field": date_field,
                    "retryable": True,
                    "message": f"Invalid calendar date for '{date_field}': {val} (expected real YYYY-MM-DD date).",
                }
            )

    # (e) Currency format validation if present
    currency = extraction.get("currency")
    if currency is not None and (not isinstance(currency, str) or not CURRENCY_RE.match(currency)):
        errors.append(
            {
                "code": "INVALID_CURRENCY",
                "field": "currency",
                "retryable": True,
                "message": f"Currency '{currency}' must be three capital ISO letters (e.g., ZAR, USD, EUR).",
            }
        )

    if doc_type == "not_an_invoice":
        return errors

    # (c) Required fields for invoices (and credit notes) — absent from document => non-retryable
    for field in REQUIRED_INVOICE_FIELDS:
        val = extraction.get(field)
        if val is None or (isinstance(val, str) and not val.strip()):
            errors.append(
                {
                    "code": "MISSING_REQUIRED_FIELD",
                    "field": field,
                    "retryable": False,
                    "message": f"Required field '{field}' is absent from the document.",
                }
            )

    if doc_type == "invoice" and currency is None:
        errors.append(
            {
                "code": "MISSING_CURRENCY",
                "field": "currency",
                "retryable": True,
                "message": "Currency is missing for invoice; provide three-letter ISO code if indicated.",
            }
        )

    line_items = extraction.get("line_items") or []
    if not line_items:
        errors.append(
            {
                "code": "MISSING_LINE_ITEMS",
                "field": "line_items",
                "retryable": False,
                "message": "Line items are absent from the document.",
            }
        )

    # (a) |calculated_total - stated_total| > 0.01 => retryable "Total mismatch"
    calculated = extraction.get("calculated_total")
    stated = extraction.get("stated_total")
    if calculated is not None and stated is not None:
        diff = abs(float(calculated) - float(stated))
        if diff > 0.01:
            errors.append(
                {
                    "code": "TOTAL_MISMATCH",
                    "field": "calculated_total",
                    "retryable": True,
                    "message": (
                        f"Total mismatch: stated_total={stated}, "
                        f"calculated_total={calculated}, difference={diff:.2f}"
                    ),
                }
            )

    # (b) Recompute sum of line item amounts + tax_amount and compare to calculated_total
    if line_items and calculated is not None:
        try:
            line_sum = sum(float(item.get("amount", 0) or 0) for item in line_items)
            tax_amt = float(extraction.get("tax_amount") or 0.0)
            recomputed = line_sum + tax_amt
            diff_recomputed = abs(recomputed - float(calculated))
            if diff_recomputed > 0.01:
                errors.append(
                    {
                        "code": "LINE_SUM_MISMATCH",
                        "field": "calculated_total",
                        "retryable": True,
                        "message": (
                            f"Recomputed line sum + tax ({recomputed:.2f}) differs from "
                            f"calculated_total ({calculated}) by {diff_recomputed:.2f}."
                        ),
                    }
                )
        except (TypeError, ValueError):
            errors.append(
                {
                    "code": "INVALID_LINE_ITEM_NUMBER",
                    "field": "line_items",
                    "retryable": True,
                    "message": "Non-numeric amount found in line_items or tax_amount.",
                }
            )

    return errors


def retry_with_feedback(
    client,
    invoice_text: str,
    extraction: Dict[str, Any],
    retryable_errors: List[Dict[str, Any]],
    system_prompt: str,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Dict[str, Any]:
    """Retry extraction sending original invoice, failed extraction, and exact errors via is_error=True (G6)."""
    error_payload = json.dumps(retryable_errors, indent=2)
    failed_json = json.dumps(extraction, indent=2)
    messages = [
        {
            "role": "user",
            "content": (
                "Extract all fields from this invoice:\n\n"
                f"<invoice>\n{invoice_text}\n</invoice>"
            ),
        },
        {
            "role": "assistant",
            "content": [
                {
                    "type": "tool_use",
                    "id": "retry_call",
                    "name": "extract_invoice",
                    "input": extraction,
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "retry_call",
                    "content": (
                        "Validation failed. Fix ONLY these retryable errors using explicit document data "
                        "and re-extract:\n"
                        f"{error_payload}\n\n"
                        f"Previous extraction:\n{failed_json}"
                    ),
                    "is_error": True,
                }
            ],
        },
    ]

    def _create():
        return client.messages.create(
            model=MODEL,
            max_tokens=4096,
            system=system_prompt,
            tools=[extract_invoice_schema],
            tool_choice={"type": "tool", "name": "extract_invoice"},
            messages=messages,
        )

    response = _call_anthropic_with_retry(_create, sleep_fn=sleep_fn)
    for block in response.content:
        if getattr(block, "type", None) == "tool_use":
            return block.input
    return extraction


def classify_review_need(
    extraction: Dict[str, Any],
    errors: List[Dict[str, Any]],
    high_value_threshold: float = HIGH_VALUE_THRESHOLD,
) -> str:
    """Route extraction in code with all G7 and instruction-like text overrides."""
    doc_type = extraction.get("document_type")
    if doc_type == "not_an_invoice":
        return "human_review"

    conf = extraction.get("confidence", "low")
    if isinstance(conf, dict):
        overall = conf.get("overall", "low")
        flags = list(extraction.get("flags", conf.get("flags", [])) or [])
    else:
        overall = conf or "low"
        flags = list(extraction.get("flags", []) or [])

    if overall == "low" or len(flags) >= 3:
        return "human_review"

    has_instruction_text = any("instruction-like" in str(f).lower() for f in flags)
    stated_total = extraction.get("stated_total")
    is_high_value = stated_total is not None and float(stated_total) >= float(high_value_threshold)
    conflict_detected = bool(extraction.get("conflict_detected", False))

    override_blocks_auto = (
        conflict_detected
        or bool(errors)
        or doc_type != "invoice"
        or is_high_value
        or has_instruction_text
    )

    if overall == "high" and not flags and not override_blocks_auto:
        return "auto_approve"

    return "spot_check"


def status_for_route(review_route: str) -> str:
    """G7: auto_approve -> approved; everything else -> pending_review."""
    return "approved" if review_route == "auto_approve" else "pending_review"


def _acquire_lock(lock_path: str = LOCK_PATH) -> int:
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        raise RuntimeError(
            f"Another run appears active (lock exists at {lock_path}). "
            "Wait for it to finish or remove a stale lock file."
        )
    os.write(fd, f"pid={os.getpid()} started_at={_utc_now_iso()}\n".encode("utf-8"))
    return fd


def _release_lock(fd: Optional[int], lock_path: str = LOCK_PATH) -> None:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    if os.path.exists(lock_path):
        try:
            os.remove(lock_path)
        except OSError:
            pass


def discover_input_files(
    only_file: Optional[str] = None,
    input_dirs: Optional[List[str]] = None,
) -> List[str]:
    """Find .txt files in invoices/ and invoices_extra/, or resolve --only FILE."""
    dirs = input_dirs if input_dirs is not None else [INVOICES_DIR, INVOICES_EXTRA_DIR]

    if only_file:
        if os.path.isfile(only_file):
            return [os.path.abspath(only_file)]
        for d in dirs:
            candidate = os.path.join(d, only_file)
            if os.path.isfile(candidate):
                return [os.path.abspath(candidate)]
        raise FileNotFoundError(f"Input file not found: {only_file}")

    found: List[str] = []
    for d in dirs:
        if os.path.isdir(d):
            for name in sorted(os.listdir(d)):
                if name.endswith(".txt"):
                    found.append(os.path.abspath(os.path.join(d, name)))
    return found


def _build_system_prompt() -> str:
    template = load_extraction_prompt()
    few_shot_text = format_few_shot_examples(FEW_SHOT_EXAMPLES)
    return template.format(few_shot_examples=few_shot_text)


def _confirm_risky_action(prompt_text: str, input_fn: Callable[[str], str] = input) -> bool:
    print(prompt_text)
    answer = input_fn("Type 'yes' to continue: ").strip()
    return answer == "yes"


def _process_extracted_record(
    *,
    run_id: str,
    file_path: str,
    inv_key: str,
    extraction: Optional[Dict[str, Any]],
    invoice_text: str,
    system_prompt: str,
    client,
    sheet,
    dry_run: bool,
    service_account_file: Optional[str],
    output_dir: str,
    started_at: str,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Dict[str, Any]:
    """Validate, retry retryable errors, route, mirror CSV, and write to Sheet."""
    source_file = os.path.basename(file_path)
    retries_used = 0
    errors = validate_extraction(extraction)
    retryable = [e for e in errors if e["retryable"]]

    if retryable and extraction is not None:
        for _attempt in range(1, MAX_RETRIES + 1):
            retries_used += 1
            extraction = retry_with_feedback(
                client,
                invoice_text,
                extraction,
                retryable,
                system_prompt,
                sleep_fn=sleep_fn,
            )
            errors = validate_extraction(extraction)
            retryable = [e for e in errors if e["retryable"]]
            if not retryable:
                break

    if extraction is None:
        raise RuntimeError("Extraction returned None after processing.")

    review_route = classify_review_need(extraction, errors)
    status = status_for_route(review_route)
    extracted_at = _utc_now_iso()

    record: Dict[str, Any] = {
        "run_id": run_id,
        "source_file": source_file,
        "invoice_key": inv_key,
        "document_type": extraction.get("document_type"),
        "extraction": extraction,
        "errors": errors,
        "retries_used": retries_used,
        "review_route": review_route,
        "status": status,
        "write_result": "dry_run" if dry_run else "failed",
        "timestamps": {
            "started_at": started_at,
            "extracted_at": extracted_at,
            "written_at": None,
        },
    }

    if dry_run:
        preview = format_redacted_preview(record)
        print(f"[DRY-RUN] key={inv_key} route={review_route} status={status}")
        for tab_name, rows in preview.items():
            if rows:
                print(f"  -> {tab_name} ({len(rows)} row): {json.dumps(rows)}")
        return record

    # Always write local CSV copy before/alongside Sheet write (G12, R2)
    mirror_csv(record, output_dir=output_dir)

    write_status = write_invoice(
        sheet,
        record,
        dry_run=False,
        service_account_file=service_account_file,
        sleep_fn=sleep_fn,
    )
    record["write_result"] = write_status
    record["timestamps"]["written_at"] = _utc_now_iso()
    return record


def format_run_summary(
    *,
    run_id: str,
    mode: str,
    dry_run: bool,
    counts: Dict[str, int],
    next_action: str,
) -> str:
    """Return a plain-English run summary of 10 lines or fewer (G16, POPIA-safe)."""
    lines = [
        f"H9loop Run Summary ({run_id}) | mode={mode} | dry_run={dry_run}",
        (
            f"Files={counts['files_total']} | Written={counts['written']} | "
            f"Skipped duplicates={counts['skipped_duplicates']} | Failed={counts['failed']}"
        ),
        (
            f"Routes: auto_approve={counts['auto_approve']}, "
            f"spot_check={counts['spot_check']}, human_review={counts['human_review']} | "
            f"Retried={counts['retried']}"
        ),
        f"Next action: {next_action}",
    ]
    return "\n".join(lines[:10])


def _run_batch_mode(
    *,
    run_id: str,
    pending_files: List[Tuple[str, str]],
    client,
    system_prompt: str,
    sheet,
    dry_run: bool,
    batch_id: Optional[str],
    wait_for_batch: bool,
    service_account_file: Optional[str],
    output_dir: str,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Run G14 batch extraction matching strictly by custom_id = invoice_key."""
    from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
    from anthropic.types.messages.batch_create_params import Request

    key_to_path = {inv_key: path for path, inv_key in pending_files}
    requests = []
    for path, inv_key in pending_files:
        with open(path, "r", encoding="utf-8") as f:
            invoice_text = f.read()
        params = MessageCreateParamsNonStreaming(
            model=MODEL,
            max_tokens=4096,
            system=system_prompt,
            tools=[extract_invoice_schema],
            tool_choice={"type": "tool", "name": "extract_invoice"},
            messages=[
                {
                    "role": "user",
                    "content": (
                        "Extract all fields from this invoice:\n\n"
                        f"<invoice>\n{invoice_text}\n</invoice>"
                    ),
                }
            ],
        )
        requests.append(Request(custom_id=inv_key, params=params))

    if dry_run:
        print(f"[DRY-RUN BATCH] {len(requests)} requests queued (24h window + schedule < SLA):")
        for req in requests:
            print(f"  custom_id={req['custom_id']} model={MODEL} tool=extract_invoice(forced)")
        return [], []

    active_batch_id = batch_id
    if not active_batch_id:
        if not requests:
            return [], []
        batch = _call_anthropic_with_retry(
            lambda: client.messages.batches.create(requests=requests),
            sleep_fn=sleep_fn,
        )
        active_batch_id = batch.id
        print(f"Batch submitted: batch_id={active_batch_id} requests={len(requests)}")
        if not wait_for_batch:
            print(f"Re-run with --mode batch --batch-id {active_batch_id} --wait once processing finishes.")
            return [], []

    while True:
        batch_obj = _call_anthropic_with_retry(
            lambda: client.messages.batches.retrieve(active_batch_id),
            sleep_fn=sleep_fn,
        )
        if batch_obj.processing_status == "ended":
            break
        print(f"Batch {active_batch_id} status={batch_obj.processing_status}; waiting...")
        sleep_fn(15)

    results_iter = _call_anthropic_with_retry(
        lambda: client.messages.batches.results(active_batch_id),
        sleep_fn=sleep_fn,
    )

    records: List[Dict[str, Any]] = []
    failed_keys: List[str] = []
    seen_custom_ids: Set[str] = set()

    for res in results_iter:
        cid = res.custom_id
        seen_custom_ids.add(cid)
        file_path = key_to_path.get(cid)
        if not file_path:
            print(f"Warning: batch result custom_id={cid} has no matching local input file.")
            continue

        if res.result.type != "succeeded":
            failed_keys.append(cid)
            print(f"Batch failure: key={cid} status={res.result.type}")
            continue

        extraction = None
        for block in res.result.message.content:
            if getattr(block, "type", None) == "tool_use":
                extraction = block.input
                break

        if not extraction:
            failed_keys.append(cid)
            print(f"Batch failure: key={cid} reason=no_tool_use")
            continue

        with open(file_path, "r", encoding="utf-8") as f:
            invoice_text = f.read()

        record = _process_extracted_record(
            run_id=run_id,
            file_path=file_path,
            inv_key=cid,
            extraction=extraction,
            invoice_text=invoice_text,
            system_prompt=system_prompt,
            client=client,
            sheet=sheet,
            dry_run=dry_run,
            service_account_file=service_account_file,
            output_dir=output_dir,
            started_at=_utc_now_iso(),
            sleep_fn=sleep_fn,
        )
        records.append(record)

    for inv_key in key_to_path:
        if inv_key not in seen_custom_ids:
            failed_keys.append(inv_key)

    return records, sorted(set(failed_keys))


def run_agent(
    *,
    dry_run: bool = False,
    only: Optional[str] = None,
    mode: str = "sync",
    init_sheet_flag: bool = False,
    batch_id: Optional[str] = None,
    wait_for_batch: bool = False,
    input_dirs: Optional[List[str]] = None,
    output_dir: str = OUTPUT_DIR,
    sheet=None,
    client=None,
    input_fn: Callable[[str], str] = input,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> int:
    """Execute the full H9loop agent lifecycle (Section 7)."""
    run_id = f"run_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
    started_at = _utc_now_iso()
    lock_path = os.path.join(output_dir, "run.lock")
    service_account_file = os.getenv("GOOGLE_SERVICE_ACCOUNT_FILE")
    sheet_id = os.getenv("GOOGLE_SHEET_ID")

    lock_fd = None
    try:
        lock_fd = _acquire_lock(lock_path)
    except RuntimeError as exc:
        print(f"Error: {exc}")
        return 1

    counts = {
        "files_total": 0,
        "written": 0,
        "skipped_duplicates": 0,
        "retried": 0,
        "failed": 0,
        "auto_approve": 0,
        "spot_check": 0,
        "human_review": 0,
    }
    processed_keys: List[str] = []
    skipped_keys: List[str] = []
    failed_keys: List[str] = []

    try:
        # Open Google Sheet (unless skipped for --dry-run when unconfigured)
        if sheet is None:
            try:
                sheet = open_spreadsheet(sheet_id or "", service_account_file or "")
            except SheetOperationError as exc:
                err = exc.error
                print(err["message"])
                if not dry_run:
                    run_summary = {
                        "run_id": run_id,
                        "started_at": started_at,
                        "finished_at": _utc_now_iso(),
                        "mode": mode,
                        "dry_run": dry_run,
                        "files_total": 0,
                        "written": 0,
                        "skipped_duplicates": 0,
                        "retried": 0,
                        "failed": 0,
                        "auto_approved": 0,
                        "spot_check": 0,
                        "human_review": 0,
                        "notes": f"sheet_error={err['category']}",
                    }
                    retain_failed_run_log(run_summary, output_dir=output_dir)
                    return 1
                sheet = None

        if init_sheet_flag:
            if sheet is None:
                print("Error: Cannot initialize Sheet without valid Sheet credentials.")
                return 1
            if not _confirm_risky_action(
                "Risky action: --init-sheet will create missing tabs or write header rows on empty tabs.",
                input_fn=input_fn,
            ):
                print("Cancelled by user.")
                return 0
            for action in init_sheet(sheet, service_account_file=service_account_file):
                print(action)

        # Verify schema and check orphans (R7) before any write
        known_keys: Set[str] = set()
        if sheet is not None:
            try:
                ok_schema, schema_problems = verify_sheet_schema(
                    sheet, service_account_file=service_account_file
                )
                if not ok_schema:
                    print("Sheet schema verification failed:")
                    for problem in schema_problems:
                        print(f"  - {problem}")
                    print("Run with --init-sheet (and confirm 'yes') to create/initialize tabs.")
                    if not dry_run:
                        return 1
                else:
                    flushed = flush_pending_run_logs(
                        sheet,
                        output_dir=output_dir,
                        service_account_file=service_account_file,
                        sleep_fn=sleep_fn,
                    )
                    if flushed:
                        print(f"Flushed {flushed} previously retained Run_Log row(s).")

                    orphans = reconcile_orphans(sheet, service_account_file=service_account_file)
                    if orphans:
                        print("Reconcile report — orphan rows detected (agent never deletes; human action required):")
                        for tab_name, keys in orphans.items():
                            print(f"  {tab_name}: {', '.join(keys)}")

                    known_keys = existing_keys(sheet, service_account_file=service_account_file)
            except SheetOperationError as exc:
                print(exc.error["message"])
                if exc.error["category"] == "permission":
                    run_summary = {
                        "run_id": run_id,
                        "started_at": started_at,
                        "finished_at": _utc_now_iso(),
                        "mode": mode,
                        "dry_run": dry_run,
                        "files_total": 0,
                        "written": 0,
                        "skipped_duplicates": 0,
                        "retried": 0,
                        "failed": 0,
                        "auto_approved": 0,
                        "spot_check": 0,
                        "human_review": 0,
                        "notes": "permission_403_retained_locally",
                    }
                    retain_failed_run_log(run_summary, output_dir=output_dir)
                return 1

        # Discover files
        try:
            files = discover_input_files(only_file=only, input_dirs=input_dirs)
        except FileNotFoundError as exc:
            print(f"Error: {exc}")
            return 1

        counts["files_total"] = len(files)
        if not files:
            print("No input .txt files found.")
            return 0

        # Pre-check duplicates (G9)
        pending_files: List[Tuple[str, str]] = []
        run_seen_keys: Set[str] = set(known_keys)
        for path in files:
            key = invoice_key(path)
            if key in run_seen_keys:
                counts["skipped_duplicates"] += 1
                skipped_keys.append(key)
                print(f"Skipped duplicate: key={key}")
            else:
                run_seen_keys.add(key)
                pending_files.append((path, key))

        # Risky action confirmation before any non-dry-run Sheet write (G13, Section 6)
        if not dry_run and pending_files:
            is_new_sheet = len(known_keys) == 0
            label = "first write to a new Sheet" if is_new_sheet else "write to an existing Sheet"
            if not _confirm_risky_action(
                f"Risky action ({label}): {len(pending_files)} new file(s) will be extracted and appended.",
                input_fn=input_fn,
            ):
                print("Cancelled by user.")
                return 0

        if client is None and pending_files and not (dry_run and mode == "batch"):
            client = anthropic.Anthropic()

        system_prompt = _build_system_prompt()

        if mode == "batch":
            batch_records, batch_failed = _run_batch_mode(
                run_id=run_id,
                pending_files=pending_files,
                client=client,
                system_prompt=system_prompt,
                sheet=sheet,
                dry_run=dry_run,
                batch_id=batch_id,
                wait_for_batch=wait_for_batch,
                service_account_file=service_account_file,
                output_dir=output_dir,
                sleep_fn=sleep_fn,
            )
            for rec in batch_records:
                if rec["retries_used"] > 0:
                    counts["retried"] += 1
                counts[rec["review_route"]] += 1
                if rec["write_result"] == "written":
                    counts["written"] += 1
                    processed_keys.append(rec["invoice_key"])
                elif rec["write_result"] == "failed":
                    counts["failed"] += 1
                    failed_keys.append(rec["invoice_key"])
            counts["failed"] += len(batch_failed)
            failed_keys.extend(batch_failed)
        else:
            # Sync mode
            for file_path, inv_key in pending_files:
                with open(file_path, "r", encoding="utf-8") as f:
                    invoice_text = f.read()

                try:
                    extraction = extract_invoice(
                        client, invoice_text, system_prompt, sleep_fn=sleep_fn
                    )
                except Exception as exc:
                    counts["failed"] += 1
                    failed_keys.append(inv_key)
                    try:
                        err_obj = json.loads(str(exc))
                        print(f"Extraction failed: key={inv_key} error={err_obj['message']}")
                        if not err_obj.get("retryable", True) and err_obj.get("category") in ("auth", "not_found"):
                            # Global fatal Anthropic error (401, low credit, retired model)
                            break
                    except Exception:
                        print(f"Extraction failed: key={inv_key} error={exc}")
                    continue

                try:
                    rec = _process_extracted_record(
                        run_id=run_id,
                        file_path=file_path,
                        inv_key=inv_key,
                        extraction=extraction,
                        invoice_text=invoice_text,
                        system_prompt=system_prompt,
                        client=client,
                        sheet=sheet,
                        dry_run=dry_run,
                        service_account_file=service_account_file,
                        output_dir=output_dir,
                        started_at=started_at,
                        sleep_fn=sleep_fn,
                    )
                    if rec["retries_used"] > 0:
                        counts["retried"] += 1
                    counts[rec["review_route"]] += 1
                    if rec["write_result"] == "written":
                        counts["written"] += 1
                        processed_keys.append(inv_key)
                    elif rec["write_result"] == "dry_run":
                        processed_keys.append(inv_key)
                except SheetOperationError as exc:
                    counts["failed"] += 1
                    failed_keys.append(inv_key)
                    print(exc.error["message"])
                    if exc.error["category"] == "permission":
                        run_summary = {
                            "run_id": run_id,
                            "started_at": started_at,
                            "finished_at": _utc_now_iso(),
                            "mode": mode,
                            "dry_run": dry_run,
                            "files_total": counts["files_total"],
                            "written": counts["written"],
                            "skipped_duplicates": counts["skipped_duplicates"],
                            "retried": counts["retried"],
                            "failed": counts["failed"],
                            "auto_approved": counts["auto_approve"],
                            "spot_check": counts["spot_check"],
                            "human_review": counts["human_review"],
                            "notes": f"403_permission_denied;failed={','.join(failed_keys)}",
                        }
                        retain_failed_run_log(run_summary, output_dir=output_dir)
                        print(
                            format_run_summary(
                                run_id=run_id,
                                mode=mode,
                                dry_run=dry_run,
                                counts=counts,
                                next_action=exc.error["message"],
                            )
                        )
                        return 1
                except Exception as exc:
                    counts["failed"] += 1
                    failed_keys.append(inv_key)
                    print(f"Processing failed: key={inv_key} error={exc}")

        notes_parts = [
            f"written_keys={','.join(processed_keys) or 'none'}",
            f"skipped_keys={','.join(skipped_keys) or 'none'}",
            f"failed_keys={','.join(failed_keys) or 'none'}",
        ]
        run_summary = {
            "run_id": run_id,
            "started_at": started_at,
            "finished_at": _utc_now_iso(),
            "mode": mode,
            "dry_run": dry_run,
            "files_total": counts["files_total"],
            "written": counts["written"],
            "skipped_duplicates": counts["skipped_duplicates"],
            "retried": counts["retried"],
            "failed": counts["failed"],
            "auto_approved": counts["auto_approve"],
            "spot_check": counts["spot_check"],
            "human_review": counts["human_review"],
            "notes": "; ".join(notes_parts),
        }

        if not dry_run and sheet is not None:
            mirror_run_log_csv(run_summary, output_dir=output_dir)
            try:
                log_run(
                    sheet,
                    run_summary,
                    dry_run=False,
                    service_account_file=service_account_file,
                    sleep_fn=sleep_fn,
                )
            except SheetOperationError as exc:
                print(exc.error["message"])
                retain_failed_run_log(run_summary, output_dir=output_dir)
                if exc.error["category"] == "permission":
                    return 1

        if dry_run:
            next_action = "Inspect dry-run output above, then run without --dry-run and type 'yes' to write."
        elif counts["failed"] > 0:
            next_action = f"Inspect failed keys ({', '.join(failed_keys)}) and fix errors before re-running."
        elif counts["human_review"] > 0 or counts["spot_check"] > 0:
            next_action = "Finance manager: review pending items in the Review_Queue tab."
        else:
            next_action = "No human review items pending."

        print(
            format_run_summary(
                run_id=run_id,
                mode=mode,
                dry_run=dry_run,
                counts=counts,
                next_action=next_action,
            )
        )
        return 1 if counts["failed"] > 0 else 0
    finally:
        _release_lock(lock_fd, lock_path)


def check_accuracy_stratified(
    results_by_file: Dict[str, Dict[str, Any]],
    labeled_validations: Dict[str, Dict[str, Any]] = LABELED_VALIDATIONS,
) -> Dict[str, Any]:
    """G15: Report accuracy per document_type and per field (not only overall)."""
    by_type: Dict[str, Dict[str, int]] = {}
    by_field: Dict[str, Dict[str, int]] = {}
    total_correct = 0
    total_checked = 0

    for filename, truth in labeled_validations.items():
        extraction = results_by_file.get(filename)
        if not extraction:
            continue
        doc_type = truth.get("document_type") or extraction.get("document_type") or "unknown"
        by_type.setdefault(doc_type, {"correct": 0, "total": 0})

        for field, expected in truth.items():
            if field == "category_value":
                cat = extraction.get("category")
                actual = cat.get("value") if isinstance(cat, dict) else cat
            elif field == "line_item_count":
                actual = len(extraction.get("line_items") or [])
            else:
                actual = extraction.get(field)

            match = actual == expected
            total_checked += 1
            by_type[doc_type]["total"] += 1
            by_field.setdefault(field, {"correct": 0, "total": 0})
            by_field[field]["total"] += 1
            if match:
                total_correct += 1
                by_type[doc_type]["correct"] += 1
                by_field[field]["correct"] += 1

    print("\nStratified Accuracy Report (G15)")
    print("Training assumption: production auto_approve requires >=98% field accuracy on >=20 labeled invoices per type.")
    for doc_type, stat in sorted(by_type.items()):
        pct = (stat["correct"] / stat["total"] * 100) if stat["total"] else 0.0
        print(f"  Document type '{doc_type}': {stat['correct']}/{stat['total']} ({pct:.1f}%)")
    for field, stat in sorted(by_field.items()):
        pct = (stat["correct"] / stat["total"] * 100) if stat["total"] else 0.0
        print(f"  Field '{field}': {stat['correct']}/{stat['total']} ({pct:.1f}%)")
    overall_pct = (total_correct / total_checked * 100) if total_checked else 0.0
    print(f"  Overall: {total_correct}/{total_checked} ({overall_pct:.1f}%)\n")

    return {
        "overall": {"correct": total_correct, "total": total_checked},
        "by_type": by_type,
        "by_field": by_field,
    }


def _run_accuracy_command(only: Optional[str] = None) -> int:
    client = anthropic.Anthropic()
    system_prompt = _build_system_prompt()
    results_by_file: Dict[str, Dict[str, Any]] = {}
    for filename in sorted(LABELED_VALIDATIONS):
        if only and filename != only:
            continue
        path = os.path.join(INVOICES_DIR, filename)
        if not os.path.isfile(path):
            continue
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
        ext = extract_invoice(client, text, system_prompt)
        if ext:
            results_by_file[filename] = ext
    check_accuracy_stratified(results_by_file)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="H9loop Invoice Data Extraction Agent")
    subparsers = parser.add_subparsers(dest="command", required=True)

    run_p = subparsers.add_parser("run", help="Run invoice extraction pipeline")
    run_p.add_argument("--dry-run", action="store_true", help="Preview rows without writing to Google Sheets")
    run_p.add_argument("--only", type=str, default=None, help="Process a single file (filename or path)")
    run_p.add_argument("--mode", choices=["sync", "batch"], default="sync", help="Processing mode")
    run_p.add_argument("--init-sheet", action="store_true", help="Create/initialize missing tabs and headers")
    run_p.add_argument("--batch-id", type=str, default=None, help="Existing Anthropic batch ID to retrieve")
    run_p.add_argument("--wait", action="store_true", help="Poll batch job until ended")

    acc_p = subparsers.add_parser("accuracy", help="Run stratified accuracy check on LABELED_VALIDATIONS")
    acc_p.add_argument("--only", type=str, default=None, help="Check a single labeled file")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "run":
        return run_agent(
            dry_run=args.dry_run,
            only=args.only,
            mode=args.mode,
            init_sheet_flag=args.init_sheet,
            batch_id=args.batch_id,
            wait_for_batch=args.wait,
        )
    if args.command == "accuracy":
        return _run_accuracy_command(only=args.only)
    return 1


if __name__ == "__main__":
    sys.exit(main())
