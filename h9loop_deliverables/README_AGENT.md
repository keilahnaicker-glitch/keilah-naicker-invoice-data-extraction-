# H9loop Invoice Data Extraction Agent

Automated supplier invoice extraction pipeline for **H9loop** (`www.h9loop.com`). Extracts supplier documents with forced `tool_choice`, validates totals/dates/currencies in Python, retries only retryable errors, routes uncertain items to human review, and appends deduplicated rows atomically to Google Sheets.

## 1. Setup

1. Activate your Lab 06 virtual environment and install dependencies:
   ```bash
   source .venv/bin/activate
   pip install -r requirements.txt
   ```
2. Place your Google service-account JSON key inside `secrets/` (for example, `secrets/service_account.json`). Never commit `secrets/` or `.env`.
3. Create `.env` (without modifying `.env.example`) containing:
   ```env
   ANTHROPIC_API_KEY="sk-ant-..."
   GOOGLE_SHEET_ID="your-google-sheet-id"
   GOOGLE_SERVICE_ACCOUNT_FILE="secrets/service_account.json"
   ```
4. Share the target Google Sheet **only** with the `client_email` inside your service-account JSON (as **Editor**) and named finance team members. Never set link sharing to "Anyone with the link".

## 2. Inspect and Initialize the Sheet

Always preview before modifying a Sheet:

```bash
python agent.py run --dry-run
```

If the Sheet does not yet have the four required tabs (`Invoices`, `Line_Items`, `Review_Queue`, `Run_Log`) with exact header rows from `sheet_schema.py`, initialize them (you will be asked to type `yes`):

```bash
python agent.py run --dry-run --init-sheet
```

## 3. Running the Agent

- **Dry run (all invoices, no Sheet writes, POPIA-redacted console preview):**
  ```bash
  python agent.py run --dry-run
  ```
- **Dry run on one file:**
  ```bash
  python agent.py run --dry-run --only invoice_03.txt
  ```
- **Sync extraction and write to Google Sheets (requires typing `yes`):**
  ```bash
  python agent.py run
  ```
- **Batch mode (only when `24h + schedule_interval < client SLA`):**
  ```bash
  python agent.py run --mode batch --dry-run
  python agent.py run --mode batch --wait
  # Or retrieve a previously submitted batch ID:
  python agent.py run --mode batch --batch-id <BATCH_ID> --wait
  ```
- **Stratified accuracy check (per document type and per field):**
  ```bash
  python agent.py accuracy
  ```
- **Offline unit tests (no network required):**
  ```bash
  pytest -v tests/
  ```

## 4. Safety, Backups, and Recovery

- **Idempotency:** Each file is keyed by the first 12 hex characters of its SHA-256 byte hash (`invoice_key`). Duplicates are skipped automatically and counted in `skipped_duplicates`.
- **Concurrency lock:** `output/run.lock` prevents two runs from executing concurrently.
- **Local backup:** Every written record is mirrored to CSV in `output/` (`invoices.csv`, `line_items.csv`, `review_queue.csv`, `run_log.csv`). Use Google Sheets Version History as your cloud backup.
- **Recovery:** The agent never deletes or overwrites rows. To undo a bad run, a human filters the four tabs by `run_id` and deletes those rows manually. If orphan rows are reported by the reconcile check, delete the listed `invoice_key` rows from `Line_Items` or `Review_Queue`.
