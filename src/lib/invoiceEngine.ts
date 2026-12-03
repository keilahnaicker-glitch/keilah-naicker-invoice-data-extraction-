// Shared H9loop Invoice schema types, deterministic G5 validation, G7 routing, and labeled ground-truths

export type DocumentType = "invoice" | "credit_note" | "not_an_invoice";

export type PaymentTerms =
  | "net_15"
  | "net_30"
  | "net_45"
  | "net_60"
  | "due_on_receipt"
  | "unclear";

export type CategoryValue =
  | "consulting"
  | "office_supplies"
  | "technology"
  | "maintenance"
  | "travel"
  | "utilities"
  | "other";

export type ConfidenceLevel = "high" | "medium" | "low";

export type ReviewRoute = "auto_approve" | "spot_check" | "human_review";

export type InvoiceStatus = "approved" | "pending_review";

export interface LineItem {
  description: string;
  quantity: number;
  unit_price: number;
  amount: number;
}

export interface InvoiceExtraction {
  document_type: DocumentType;
  invoice_number: string | null;
  vendor_name: string | null;
  vendor_address: string | null;
  vendor_phone: string | null;
  customer_name: string | null;
  invoice_date: string | null;
  due_date: string | null;
  purchase_order: string | null;
  payment_terms: PaymentTerms;
  currency: string | null;
  line_items: LineItem[];
  subtotal: number | null;
  tax_rate: number | null;
  tax_amount: number | null;
  stated_total: number | null;
  calculated_total: number | null;
  conflict_detected: boolean;
  category: CategoryValue;
  category_detail: string | null;
  confidence: ConfidenceLevel;
  flags: string[];
}

export interface ValidationErrorItem {
  code: string;
  field: string | null;
  retryable: boolean;
  message: string;
}

export interface RetryStepTrace {
  attempt: number;
  sentErrors: ValidationErrorItem[];
  resolved: boolean;
  note: string;
}

export interface ExtractionResponse {
  mode: "live_api" | "simulated_demo";
  sourceLabel: string;
  invoiceKey: string;
  sourceFile: string;
  extraction: InvoiceExtraction;
  errors: ValidationErrorItem[];
  retriesUsed: number;
  retryTrace: RetryStepTrace[];
  reviewRoute: ReviewRoute;
  status: InvoiceStatus;
  overrideReasons: string[];
  extractedAt: string;
}

export interface SampleInvoiceItem {
  filename: string;
  label: string;
  description: string;
  invoiceKey: string;
  content: string;
}

export interface SheetLedgerState {
  mode: "live_google_sheets" | "simulated_demo";
  Invoices: Record<string, string | number | boolean | null>[];
  Line_Items: Record<string, string | number | boolean | null>[];
  Review_Queue: Record<string, string | number | boolean | null>[];
  Run_Log: Record<string, string | number | boolean | null>[];
  existingKeys: string[];
  orphanKeys: Record<string, string[]>;
}

export interface TestScenarioRecord {
  id: string;
  title: string;
  command: string;
  expected: string;
  status: "Pass" | "Fail" | "Unverified";
  source: "offline_unit_suite" | "requires_live_run";
  mappedTests: string[];
  details: string;
}

export const HIGH_VALUE_THRESHOLD = 50000;
export const MAX_RETRIES = 2;

export const SHEET_HEADERS: Record<
  "Invoices" | "Line_Items" | "Review_Queue" | "Run_Log",
  string[]
> = {
  Invoices: [
    "run_id",
    "invoice_key",
    "source_file",
    "document_type",
    "invoice_number",
    "vendor_name",
    "vendor_address",
    "vendor_phone",
    "customer_name",
    "invoice_date",
    "due_date",
    "purchase_order",
    "payment_terms",
    "currency",
    "subtotal",
    "tax_rate",
    "tax_amount",
    "stated_total",
    "calculated_total",
    "conflict_detected",
    "category",
    "category_detail",
    "confidence",
    "flags",
    "review_route",
    "status",
    "retries_used",
    "processed_at",
  ],
  Line_Items: [
    "run_id",
    "invoice_key",
    "line_index",
    "description",
    "quantity",
    "unit_price",
    "amount",
    "currency",
  ],
  Review_Queue: [
    "run_id",
    "invoice_key",
    "source_file",
    "document_type",
    "review_route",
    "status",
    "confidence",
    "flags",
    "errors",
    "stated_total",
    "calculated_total",
    "created_at",
  ],
  Run_Log: [
    "run_id",
    "started_at",
    "finished_at",
    "mode",
    "dry_run",
    "files_total",
    "written",
    "skipped_duplicates",
    "retried",
    "failed",
    "auto_approved",
    "spot_check",
    "human_review",
    "notes",
  ],
};

export const LABELED_VALIDATIONS: Record<
  string,
  {
    document_type: DocumentType;
    invoice_number: string | null;
    vendor_name: string;
    invoice_date: string;
    stated_total: number;
    category_value: CategoryValue;
    line_item_count: number;
  }
> = {
  "invoice_01.txt": {
    document_type: "invoice",
    invoice_number: "INV-2025-0421",
    vendor_name: "Pinnacle Consulting Group",
    invoice_date: "2025-01-15",
    stated_total: 11149.75,
    category_value: "consulting",
    line_item_count: 3,
  },
  "invoice_02.txt": {
    document_type: "invoice",
    invoice_number: "TF-0892",
    vendor_name: "TechForge Solutions",
    invoice_date: "2025-02-03",
    stated_total: 21050.0,
    category_value: "technology",
    line_item_count: 4,
  },
  "invoice_06.txt": {
    document_type: "invoice",
    invoice_number: "SW-2025-0087",
    vendor_name: "Schmidt & Weber Ingenieurgesellschaft mbH",
    invoice_date: "2025-03-15",
    stated_total: 15642.55,
    category_value: "consulting",
    line_item_count: 3,
  },
  "invoice_07.txt": {
    document_type: "invoice",
    invoice_number: null,
    vendor_name: "Mike's Plumbing & Heating",
    invoice_date: "2025-03-18",
    stated_total: 897.5,
    category_value: "maintenance",
    line_item_count: 4,
  },
};

export function isValidCalendarDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function validateExtraction(
  extraction: InvoiceExtraction | null
): ValidationErrorItem[] {
  if (!extraction) {
    return [
      {
        code: "EMPTY_EXTRACTION",
        field: null,
        retryable: true,
        message: "Model returned empty extraction.",
      },
    ];
  }

  const errors: ValidationErrorItem[] = [];

  for (const dateField of ["invoice_date", "due_date"] as const) {
    const val = extraction[dateField];
    if (val !== null && !isValidCalendarDate(val)) {
      errors.push({
        code: "INVALID_DATE",
        field: dateField,
        retryable: true,
        message: `Invalid calendar date for '${dateField}': ${val} (expected real YYYY-MM-DD date).`,
      });
    }
  }

  if (
    extraction.currency !== null &&
    !/^[A-Z]{3}$/.test(extraction.currency)
  ) {
    errors.push({
      code: "INVALID_CURRENCY",
      field: "currency",
      retryable: true,
      message: `Currency '${extraction.currency}' must be three capital ISO letters (e.g., ZAR, USD, EUR).`,
    });
  }

  if (extraction.document_type === "not_an_invoice") {
    return errors;
  }

  const requiredFields = [
    "invoice_number",
    "invoice_date",
    "vendor_name",
    "stated_total",
  ] as const;

  for (const field of requiredFields) {
    const val = extraction[field];
    if (val === null || (typeof val === "string" && val.trim() === "")) {
      errors.push({
        code: "MISSING_REQUIRED_FIELD",
        field,
        retryable: false,
        message: `Required field '${field}' is absent from the document.`,
      });
    }
  }

  if (extraction.document_type === "invoice" && extraction.currency === null) {
    errors.push({
      code: "MISSING_CURRENCY",
      field: "currency",
      retryable: true,
      message:
        "Currency is missing for invoice; provide three-letter ISO code if indicated.",
    });
  }

  if (!extraction.line_items || extraction.line_items.length === 0) {
    errors.push({
      code: "MISSING_LINE_ITEMS",
      field: "line_items",
      retryable: false,
      message: "Line items are absent from the document.",
    });
  }

  if (
    extraction.calculated_total !== null &&
    extraction.stated_total !== null
  ) {
    const diff = Math.abs(
      Number(extraction.calculated_total) - Number(extraction.stated_total)
    );
    if (diff > 0.01) {
      errors.push({
        code: "TOTAL_MISMATCH",
        field: "calculated_total",
        retryable: true,
        message: `Total mismatch: stated_total=${extraction.stated_total}, calculated_total=${extraction.calculated_total}, difference=${diff.toFixed(2)}`,
      });
    }
  }

  if (
    extraction.line_items &&
    extraction.line_items.length > 0 &&
    extraction.calculated_total !== null
  ) {
    const lineSum = extraction.line_items.reduce(
      (acc, item) => acc + Number(item.amount || 0),
      0
    );
    const taxAmt = Number(extraction.tax_amount ?? 0);
    const recomputed = lineSum + taxAmt;
    const diffRecomputed = Math.abs(
      recomputed - Number(extraction.calculated_total)
    );
    if (diffRecomputed > 0.01) {
      errors.push({
        code: "LINE_SUM_MISMATCH",
        field: "calculated_total",
        retryable: true,
        message: `Recomputed line sum + tax (${recomputed.toFixed(2)}) differs from calculated_total (${extraction.calculated_total}) by ${diffRecomputed.toFixed(2)}.`,
      });
    }
  }

  return errors;
}

export function classifyReviewNeed(
  extraction: InvoiceExtraction,
  errors: ValidationErrorItem[],
  highValueThreshold: number = HIGH_VALUE_THRESHOLD
): { reviewRoute: ReviewRoute; status: InvoiceStatus; overrideReasons: string[] } {
  const overrideReasons: string[] = [];

  if (extraction.document_type === "not_an_invoice") {
    overrideReasons.push("document_type is not_an_invoice");
    return {
      reviewRoute: "human_review",
      status: "pending_review",
      overrideReasons,
    };
  }

  const flags = extraction.flags || [];
  const hasInstructionText = flags.some((f) =>
    f.toLowerCase().includes("instruction-like")
  );
  const isHighValue =
    extraction.stated_total !== null &&
    Number(extraction.stated_total) >= highValueThreshold;

  if (extraction.conflict_detected) {
    overrideReasons.push("conflict_detected is true");
  }
  if (errors.length > 0) {
    overrideReasons.push(`${errors.length} unresolved validation error(s)`);
  }
  if (extraction.document_type !== "invoice") {
    overrideReasons.push(`document_type is ${extraction.document_type}`);
  }
  if (isHighValue) {
    overrideReasons.push(
      `stated_total (${extraction.stated_total}) >= HIGH_VALUE_THRESHOLD (${highValueThreshold})`
    );
  }
  if (hasInstructionText) {
    overrideReasons.push("instruction-like text detected in document");
  }

  if (extraction.confidence === "low" || flags.length >= 3) {
    return {
      reviewRoute: "human_review",
      status: "pending_review",
      overrideReasons,
    };
  }

  if (
    extraction.confidence === "high" &&
    flags.length === 0 &&
    overrideReasons.length === 0
  ) {
    return {
      reviewRoute: "auto_approve",
      status: "approved",
      overrideReasons,
    };
  }

  return {
    reviewRoute: "spot_check",
    status: "pending_review",
    overrideReasons,
  };
}
