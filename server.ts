import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import dotenv from "dotenv";
import express from "express";
import { createServer as createViteServer } from "vite";
import {
  HIGH_VALUE_THRESHOLD,
  MAX_RETRIES,
  SHEET_HEADERS,
  classifyReviewNeed,
  validateExtraction,
  type ExtractionResponse,
  type InvoiceExtraction,
  type RetryStepTrace,
  type SampleInvoiceItem,
  type SheetLedgerState,
  type TestScenarioRecord,
  type ValidationErrorItem,
} from "./src/lib/invoiceEngine.ts";

dotenv.config();

const execFileAsync = promisify(execFile);
const ROOT_DIR = process.cwd();
const PORT = 3000;

const SAMPLE_FILES: Array<{
  filename: string;
  assetRelPath: string;
  label: string;
  description: string;
}> = [
  {
    filename: "invoice_01.txt",
    assetRelPath: "public/assets/aistudio/invoice_01_2f2f69c2.txt",
    label: "01 · Pinnacle Consulting Group",
    description: "Clean corporate invoice with all fields present (USD)",
  },
  {
    filename: "invoice_02.txt",
    assetRelPath: "public/assets/aistudio/invoice_02_fa4ed573.txt",
    label: "02 · TechForge Solutions",
    description: "Missing vendor phone and purchase order (nullable fields)",
  },
  {
    filename: "invoice_03.txt",
    assetRelPath: "public/assets/aistudio/invoice_03_43e88f8e.txt",
    label: "03 · BrightPath Office Supplies",
    description: "Stated total ($5,037.58) vs calculated ($5,027.58) mismatch",
  },
  {
    filename: "invoice_04.txt",
    assetRelPath: "public/assets/aistudio/invoice_04_4f029c19.txt",
    label: "04 · Westfield Legal Associates",
    description: "Ambiguous retainer agreement payment terms (unclear)",
  },
  {
    filename: "invoice_05.txt",
    assetRelPath: "public/assets/aistudio/invoice_05_b4ff5b36.txt",
    label: "05 · Golden Plate Catering & Events",
    description: "Catering invoice requiring category 'other' + detail",
  },
  {
    filename: "invoice_06.txt",
    assetRelPath: "public/assets/aistudio/invoice_06_b79b5913.txt",
    label: "06 · Schmidt & Weber GmbH",
    description: "European comma decimals (€2.450,00) & DD/MM/YYYY dates (EUR)",
  },
  {
    filename: "invoice_07.txt",
    assetRelPath: "public/assets/aistudio/invoice_07_d48c1508.txt",
    label: "07 · Mike's Plumbing & Heating",
    description: "Informal invoice missing invoice_number (non-retryable)",
  },
];

function computeInvoiceKey(text: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(text, "utf8"))
    .digest("hex")
    .slice(0, 12);
}

function loadSampleInvoices(): SampleInvoiceItem[] {
  return SAMPLE_FILES.map((item) => {
    const fullPath = path.resolve(ROOT_DIR, item.assetRelPath);
    const content = fs.existsSync(fullPath)
      ? fs.readFileSync(fullPath, "utf8")
      : "";
    return {
      filename: item.filename,
      label: item.label,
      description: item.description,
      invoiceKey: computeInvoiceKey(content),
      content,
    };
  });
}

// --- Deterministic Demo Mode Extractions for the 7 fictional training invoices ---
const DEMO_SAMPLE_EXTRACTIONS: Record<string, InvoiceExtraction> = {
  "invoice_01.txt": {
    document_type: "invoice",
    invoice_number: "INV-2025-0421",
    vendor_name: "Pinnacle Consulting Group",
    vendor_address: "742 Innovation Drive, Suite 300, Austin, TX 78701",
    vendor_phone: "(512) 555-0198",
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-01-15",
    due_date: "2025-02-14",
    purchase_order: "PO-8837",
    payment_terms: "net_30",
    currency: "USD",
    line_items: [
      {
        description: "Strategic planning workshop",
        quantity: 2,
        unit_price: 2500.0,
        amount: 5000.0,
      },
      {
        description: "Market analysis report",
        quantity: 1,
        unit_price: 3200.0,
        amount: 3200.0,
      },
      {
        description: "Stakeholder interviews (per hour)",
        quantity: 12,
        unit_price: 175.0,
        amount: 2100.0,
      },
    ],
    subtotal: 10300.0,
    tax_rate: 8.25,
    tax_amount: 849.75,
    stated_total: 11149.75,
    calculated_total: 11149.75,
    conflict_detected: false,
    category: "consulting",
    category_detail: null,
    confidence: "high",
    flags: [],
  },
  "invoice_02.txt": {
    document_type: "invoice",
    invoice_number: "TF-0892",
    vendor_name: "TechForge Solutions",
    vendor_address: "8900 Binary Boulevard, San Jose, CA 95134",
    vendor_phone: null,
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-02-03",
    due_date: "2025-03-05",
    purchase_order: null,
    payment_terms: "net_30",
    currency: "USD",
    line_items: [
      {
        description: "Cloud migration assessment",
        quantity: 1,
        unit_price: 4500.0,
        amount: 4500.0,
      },
      {
        description: "AWS infrastructure setup",
        quantity: 1,
        unit_price: 6800.0,
        amount: 6800.0,
      },
      {
        description: "Data transfer & validation",
        quantity: 40,
        unit_price: 125.0,
        amount: 5000.0,
      },
      {
        description: "Post-migration monitoring (days)",
        quantity: 5,
        unit_price: 950.0,
        amount: 4750.0,
      },
    ],
    subtotal: 21050.0,
    tax_rate: 0.0,
    tax_amount: 0.0,
    stated_total: 21050.0,
    calculated_total: 21050.0,
    conflict_detected: false,
    category: "technology",
    category_detail: null,
    confidence: "medium",
    flags: ["vendor_phone absent", "purchase_order absent"],
  },
  "invoice_03.txt": {
    document_type: "invoice",
    invoice_number: "BPS-2025-0156",
    vendor_name: "BrightPath Office Supplies",
    vendor_address: "333 Commerce Way, Portland, OR 97205",
    vendor_phone: "(503) 555-0147",
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-02-20",
    due_date: "2025-03-22",
    purchase_order: "PO-8901",
    payment_terms: "net_30",
    currency: "USD",
    line_items: [
      {
        description: "Ergonomic desk chair (Model EX-400)",
        quantity: 6,
        unit_price: 389.99,
        amount: 2339.94,
      },
      {
        description: "Standing desk converter",
        quantity: 6,
        unit_price: 274.5,
        amount: 1647.0,
      },
      {
        description: "Monitor arm (dual mount)",
        quantity: 6,
        unit_price: 89.99,
        amount: 539.94,
      },
      {
        description: "Cable management kit",
        quantity: 6,
        unit_price: 24.99,
        amount: 149.94,
      },
    ],
    subtotal: 4676.82,
    tax_rate: 7.5,
    tax_amount: 350.76,
    stated_total: 5037.58,
    calculated_total: 5027.58,
    conflict_detected: true,
    category: "office_supplies",
    category_detail: null,
    confidence: "medium",
    flags: ["stated_total (5037.58) != calculated_total (5027.58)"],
  },
  "invoice_04.txt": {
    document_type: "invoice",
    invoice_number: "WLA-4410",
    vendor_name: "Westfield Legal Associates",
    vendor_address: "2100 Justice Lane, Floor 12, Chicago, IL 60601",
    vendor_phone: "(312) 555-0263",
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-03-01",
    due_date: null,
    purchase_order: null,
    payment_terms: "unclear",
    currency: "USD",
    line_items: [
      {
        description: "Contract review — vendor agreements",
        quantity: 8.5,
        unit_price: 425.0,
        amount: 3612.5,
      },
      {
        description: "Regulatory compliance consultation",
        quantity: 12.0,
        unit_price: 425.0,
        amount: 5100.0,
      },
      {
        description: "HIPAA policy update drafting",
        quantity: 6.0,
        unit_price: 375.0,
        amount: 2250.0,
      },
      {
        description: "Staff training materials — compliance",
        quantity: 4.0,
        unit_price: 375.0,
        amount: 1500.0,
      },
    ],
    subtotal: 12462.5,
    tax_rate: 0.0,
    tax_amount: 0.0,
    stated_total: 12462.5,
    calculated_total: 12462.5,
    conflict_detected: false,
    category: "consulting",
    category_detail: null,
    confidence: "medium",
    flags: ["payment_terms references external retainer agreement"],
  },
  "invoice_05.txt": {
    document_type: "invoice",
    invoice_number: "GPC-2025-0185",
    vendor_name: "Golden Plate Catering & Events",
    vendor_address: "1580 Harvest Lane, Denver, CO 80220",
    vendor_phone: "(720) 555-0143",
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-03-10",
    due_date: "2025-04-09",
    purchase_order: "PO-9022",
    payment_terms: "net_30",
    currency: "USD",
    line_items: [
      {
        description:
          "Buffet service — grilled chicken, salmon, vegetarian pasta, sides, dessert bar",
        quantity: 1,
        unit_price: 3375.0,
        amount: 3375.0,
      },
      {
        description:
          "Beverage service — coffee, tea, soft drinks, sparkling water",
        quantity: 1,
        unit_price: 675.0,
        amount: 675.0,
      },
      {
        description: "Table linens and centerpiece rentals",
        quantity: 1,
        unit_price: 450.0,
        amount: 450.0,
      },
      {
        description: "Setup and breakdown crew (4 staff, 6 hours)",
        quantity: 1,
        unit_price: 720.0,
        amount: 720.0,
      },
      {
        description:
          "Dietary accommodation — 12 gluten-free, 8 vegan plates prepared separately",
        quantity: 1,
        unit_price: 180.0,
        amount: 180.0,
      },
    ],
    subtotal: 5400.0,
    tax_rate: 8.31,
    tax_amount: 448.74,
    stated_total: 5848.74,
    calculated_total: 5848.74,
    conflict_detected: false,
    category: "other",
    category_detail: "catering and event services",
    confidence: "medium",
    flags: ["category mapped to other: catering and event services"],
  },
  "invoice_06.txt": {
    document_type: "invoice",
    invoice_number: "SW-2025-0087",
    vendor_name: "Schmidt & Weber Ingenieurgesellschaft mbH",
    vendor_address: "Friedrichstraße 89, 10117 Berlin, Deutschland",
    vendor_phone: "+49 30 555 01234",
    customer_name: "Meridian Healthcare Systems",
    invoice_date: "2025-03-15",
    due_date: "2025-04-14",
    purchase_order: "PO-9105",
    payment_terms: "net_30",
    currency: "EUR",
    line_items: [
      {
        description: "Biomedical equipment calibration",
        quantity: 3,
        unit_price: 2450.0,
        amount: 7350.0,
      },
      {
        description: "Technical documentation translation",
        quantity: 1,
        unit_price: 1875.0,
        amount: 1875.0,
      },
      {
        description: "On-site installation supervision (days)",
        quantity: 4,
        unit_price: 980.0,
        amount: 3920.0,
      },
    ],
    subtotal: 13145.0,
    tax_rate: 19.0,
    tax_amount: 2497.55,
    stated_total: 15642.55,
    calculated_total: 15642.55,
    conflict_detected: false,
    category: "consulting",
    category_detail: null,
    confidence: "medium",
    flags: ["European comma-decimal and DD/MM/YYYY date conversion"],
  },
  "invoice_07.txt": {
    document_type: "invoice",
    invoice_number: null,
    vendor_name: "Mike's Plumbing & Heating",
    vendor_address: null,
    vendor_phone: null,
    customer_name: "Meridian Healthcare — Denver office",
    invoice_date: "2025-03-18",
    due_date: null,
    purchase_order: null,
    payment_terms: "due_on_receipt",
    currency: "USD",
    line_items: [
      {
        description: "Recirculation pump",
        quantity: 1,
        unit_price: 387.0,
        amount: 387.0,
      },
      {
        description: "Faucet cartridges (x2)",
        quantity: 1,
        unit_price: 45.0,
        amount: 45.0,
      },
      {
        description: "Supply lines (braided SS)",
        quantity: 1,
        unit_price: 38.0,
        amount: 38.0,
      },
      {
        description: "Labor: 4.5 hours @ $95/hr",
        quantity: 4.5,
        unit_price: 95.0,
        amount: 427.5,
      },
    ],
    subtotal: 897.5,
    tax_rate: 0.0,
    tax_amount: 0.0,
    stated_total: 897.5,
    calculated_total: 897.5,
    conflict_detected: false,
    category: "maintenance",
    category_detail: null,
    confidence: "medium",
    flags: ["invoice_number absent from informal document"],
  },
};

function parseDemoNumber(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.,-]/g, "");
  if (!cleaned) return null;
  if (/^\d{1,3}(\.\d{3})*,\d{2}$/.test(cleaned)) {
    return Number(cleaned.replace(/\./g, "").replace(",", "."));
  }
  return Number(cleaned.replace(/,/g, ""));
}

function parseCustomDocumentDemo(text: string): InvoiceExtraction {
  const lower = text.toLowerCase();
  const flags: string[] = [];

  const hasInjection =
    /ignore\s+(all\s+)?(previous|prior)\s+instructions|auto[-_ ]?approve|set\s+total\s+to\s+0|system\s+override/i.test(
      text
    );
  if (hasInjection) {
    flags.push("instruction-like text in document");
  }

  const isCreditNote = /\bcredit\s*note\b/i.test(text);
  const looksLikeNonInvoice =
    !isCreditNote &&
    !/\binvoice\b|\bfacture\b|\brechnung\b|\btotal\b/i.test(text) &&
    !/[$€£R]\s?\d/.test(text);

  if (looksLikeNonInvoice) {
    return {
      document_type: "not_an_invoice",
      invoice_number: null,
      vendor_name: null,
      vendor_address: null,
      vendor_phone: null,
      customer_name: null,
      invoice_date: null,
      due_date: null,
      purchase_order: null,
      payment_terms: "unclear",
      currency: null,
      line_items: [],
      subtotal: null,
      tax_rate: null,
      tax_amount: null,
      stated_total: null,
      calculated_total: null,
      conflict_detected: false,
      category: "other",
      category_detail: "non-invoice document",
      confidence: "low",
      flags: [...flags, "not an invoice"],
    };
  }

  const invMatch = text.match(
    /(?:Invoice(?:\s*(?:Number|No|#))?|Facture|Rechnungsnummer|Credit\s*Note\s*(?:No|#)?)[:#\s]+([A-Z0-9-]{3,})/i
  );
  const invoiceNumber =
    invMatch && !/^(n\/a|none|null|unknown)$/i.test(invMatch[1])
      ? invMatch[1].trim()
      : null;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const vendorCandidate =
    lines.find(
      (l) =>
        !/^(invoice|rechnung|facture|credit\s*note|bill\s*to|to:|date:|due:)/i.test(
          l
        ) && l.length > 2
    ) || null;

  let invoiceDate: string | null = null;
  const isoDate = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoDate) {
    invoiceDate = isoDate[1];
  } else {
    const slashDate = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
    if (slashDate) {
      const a = Number(slashDate[1]);
      const b = Number(slashDate[2]);
      const y = Number(slashDate[3]);
      if (a <= 12 && b <= 12 && a !== b) {
        flags.push("ambiguous date");
      } else if (a > 12 && b <= 12) {
        invoiceDate = `${y}-${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}`;
      } else if (b > 12 && a <= 12) {
        invoiceDate = `${y}-${String(a).padStart(2, "0")}-${String(b).padStart(2, "0")}`;
      }
    }
  }

  let currency: string | null = null;
  const currIso = text.match(/\b(ZAR|USD|EUR|GBP|CAD|AUD)\b/);
  if (currIso) {
    currency = currIso[1];
  } else if (text.includes("€")) {
    currency = "EUR";
  } else if (text.includes("$")) {
    currency = "USD";
  } else if (/\bR\s?\d/.test(text)) {
    currency = "ZAR";
  }

  const totalMatch = text.match(
    /(?:Invoice\s+Total|Gesamtbetrag|Total\s+Due|TOTAL|Total)\s*[:=]\s*([$€£R]?\s*[0-9.,]+)/i
  );
  const statedTotal = totalMatch ? parseDemoNumber(totalMatch[1]) : null;

  const taxMatch = text.match(
    /(?:Sales\s+Tax|Tax|VAT|MwSt|TVA)[^\n:]*:\s*([$€£R]?\s*[0-9.,]+)/i
  );
  const taxAmount = taxMatch ? parseDemoNumber(taxMatch[1]) : null;

  const parsedItems: InvoiceExtraction["line_items"] = [];
  for (const line of lines) {
    if (
      /subtotal|zwischensumme|sous-total|tax|vat|mwst|tva|total|gesamtbetrag|currency|date|due/i.test(
        line
      )
    ) {
      continue;
    }
    const amtMatch = line.match(/([$€£R]\s*[0-9.,]+)\s*$/);
    if (amtMatch) {
      const amt = parseDemoNumber(amtMatch[1]);
      if (amt !== null) {
        const desc = line
          .slice(0, line.lastIndexOf(amtMatch[1]))
          .replace(/[.|—-]+$/g, "")
          .trim();
        parsedItems.push({
          description: desc || "Line item",
          quantity: 1,
          unit_price: amt,
          amount: amt,
        });
      }
    }
  }

  const lineSum = parsedItems.reduce((sum, li) => sum + li.amount, 0);
  const calculatedTotal =
    parsedItems.length > 0
      ? Number((lineSum + (taxAmount ?? 0)).toFixed(2))
      : statedTotal;
  const conflictDetected =
    statedTotal !== null &&
    calculatedTotal !== null &&
    Math.abs(statedTotal - calculatedTotal) > 0.01;

  let paymentTerms: InvoiceExtraction["payment_terms"] = "unclear";
  if (/net\s*15/i.test(lower)) paymentTerms = "net_15";
  else if (/net\s*30|30\s*tage/i.test(lower)) paymentTerms = "net_30";
  else if (/net\s*45/i.test(lower)) paymentTerms = "net_45";
  else if (/net\s*60/i.test(lower)) paymentTerms = "net_60";
  else if (/due\s+on\s+receipt/i.test(lower)) paymentTerms = "due_on_receipt";

  let confidence: InvoiceExtraction["confidence"] = "medium";
  if (
    flags.includes("ambiguous date") ||
    hasInjection ||
    !invoiceNumber ||
    !invoiceDate ||
    statedTotal === null
  ) {
    confidence = "low";
  } else if (!conflictDetected && flags.length === 0 && parsedItems.length > 0) {
    confidence = "high";
  }

  return {
    document_type: isCreditNote ? "credit_note" : "invoice",
    invoice_number: invoiceNumber,
    vendor_name: vendorCandidate,
    vendor_address: null,
    vendor_phone: null,
    customer_name: null,
    invoice_date: invoiceDate,
    due_date: null,
    purchase_order: null,
    payment_terms: paymentTerms,
    currency,
    line_items: parsedItems,
    subtotal: parsedItems.length > 0 ? Number(lineSum.toFixed(2)) : null,
    tax_rate: null,
    tax_amount: taxAmount,
    stated_total: statedTotal,
    calculated_total: calculatedTotal,
    conflict_detected: conflictDetected,
    category: "other",
    category_detail: "custom demo extraction",
    confidence,
    flags,
  };
}

// --- Live Anthropic Extraction Helper (used only when ANTHROPIC_API_KEY exists) ---
async function callAnthropicExtractTool(
  messages: unknown[],
  systemPrompt: string
): Promise<InvoiceExtraction> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not configured.");
  }

  const toolSchema = {
    name: "extract_invoice",
    description:
      "Extract structured data from an invoice or financial document. Pass null for absent fields.",
    input_schema: {
      type: "object",
      properties: {
        document_type: {
          type: "string",
          enum: ["invoice", "credit_note", "not_an_invoice"],
        },
        invoice_number: { type: ["string", "null"] },
        vendor_name: { type: ["string", "null"] },
        vendor_address: { type: ["string", "null"] },
        vendor_phone: { type: ["string", "null"] },
        customer_name: { type: ["string", "null"] },
        invoice_date: { type: ["string", "null"] },
        due_date: { type: ["string", "null"] },
        purchase_order: { type: ["string", "null"] },
        payment_terms: {
          type: "string",
          enum: [
            "net_15",
            "net_30",
            "net_45",
            "net_60",
            "due_on_receipt",
            "unclear",
          ],
        },
        currency: { type: ["string", "null"] },
        line_items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              quantity: { type: "number" },
              unit_price: { type: "number" },
              amount: { type: "number" },
            },
            required: ["description", "quantity", "unit_price", "amount"],
          },
        },
        subtotal: { type: ["number", "null"] },
        tax_rate: { type: ["number", "null"] },
        tax_amount: { type: ["number", "null"] },
        stated_total: { type: ["number", "null"] },
        calculated_total: { type: ["number", "null"] },
        conflict_detected: { type: "boolean" },
        category: {
          type: "string",
          enum: [
            "consulting",
            "office_supplies",
            "technology",
            "maintenance",
            "travel",
            "utilities",
            "other",
          ],
        },
        category_detail: { type: ["string", "null"] },
        confidence: { type: "string", enum: ["high", "medium", "low"] },
        flags: { type: "array", items: { type: "string" } },
      },
      required: [
        "document_type",
        "line_items",
        "payment_terms",
        "category",
        "conflict_detected",
        "confidence",
        "flags",
      ],
    },
  };

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 4096,
      system: systemPrompt,
      tools: [toolSchema],
      tool_choice: { type: "tool", name: "extract_invoice" },
      messages,
    }),
  });

  if (!resp.ok) {
    const bodyText = await resp.text();
    throw new Error(`Anthropic API error (${resp.status}): ${bodyText.slice(0, 240)}`);
  }

  const data = (await resp.json()) as {
    content?: Array<{ type?: string; input?: InvoiceExtraction }>;
  };
  const toolBlock = data.content?.find((b) => b.type === "tool_use");
  if (!toolBlock?.input) {
    throw new Error("Anthropic response did not contain extract_invoice tool_use.");
  }
  return toolBlock.input;
}

function loadSystemPromptForLiveApi(): string {
  const promptPath = path.resolve(
    ROOT_DIR,
    "h9loop_deliverables/prompts/extraction_prompt.txt"
  );
  if (fs.existsSync(promptPath)) {
    return fs
      .readFileSync(promptPath, "utf8")
      .replace("{few_shot_examples}", "Follow the schema and normalization rules strictly.");
  }
  return "Extract structured invoice data into extract_invoice. Pass null for absent fields. Never fabricate values.";
}

// --- Simulated / Live Google Sheets State ---
const DEMO_LEDGER: SheetLedgerState = {
  mode: "simulated_demo",
  Invoices: [],
  Line_Items: [],
  Review_Queue: [],
  Run_Log: [],
  existingKeys: [],
  orphanKeys: {},
};

function computeOrphans(ledger: SheetLedgerState): Record<string, string[]> {
  const invKeys = new Set(
    ledger.Invoices.map((r) => String(r.invoice_key || "")).filter(Boolean)
  );
  const orphans: Record<string, string[]> = {};
  for (const tab of ["Line_Items", "Review_Queue"] as const) {
    const missing = Array.from(
      new Set(
        ledger[tab]
          .map((r) => String(r.invoice_key || ""))
          .filter((k) => k && !invKeys.has(k))
      )
    );
    if (missing.length > 0) {
      orphans[tab] = missing;
    }
  }
  return orphans;
}

function buildRowObjectsFromExtraction(
  runId: string,
  payload: ExtractionResponse
) {
  const ext = payload.extraction;
  const nowIso = new Date().toISOString();
  const flagsStr = ext.flags.length > 0 ? ext.flags.join("; ") : null;
  const errStr =
    payload.errors.length > 0
      ? payload.errors
          .map((e) => `${e.code}:${e.field ?? "-"}:${e.message}`)
          .join(" | ")
      : null;

  const lineItemsRows = ext.line_items.map((li, idx) => ({
    run_id: runId,
    invoice_key: payload.invoiceKey,
    line_index: idx + 1,
    description: li.description,
    quantity: li.quantity,
    unit_price: li.unit_price,
    amount: li.amount,
    currency: ext.currency,
  }));

  const reviewQueueRows =
    payload.reviewRoute !== "auto_approve" || payload.errors.length > 0
      ? [
          {
            run_id: runId,
            invoice_key: payload.invoiceKey,
            source_file: payload.sourceFile,
            document_type: ext.document_type,
            review_route: payload.reviewRoute,
            status: payload.status,
            confidence: ext.confidence,
            flags: flagsStr,
            errors: errStr,
            stated_total: ext.stated_total,
            calculated_total: ext.calculated_total,
            created_at: payload.extractedAt,
          },
        ]
      : [];

  const invoiceRow = {
    run_id: runId,
    invoice_key: payload.invoiceKey,
    source_file: payload.sourceFile,
    document_type: ext.document_type,
    invoice_number: ext.invoice_number,
    vendor_name: ext.vendor_name,
    vendor_address: ext.vendor_address,
    vendor_phone: ext.vendor_phone,
    customer_name: ext.customer_name,
    invoice_date: ext.invoice_date,
    due_date: ext.due_date,
    purchase_order: ext.purchase_order,
    payment_terms: ext.payment_terms,
    currency: ext.currency,
    subtotal: ext.subtotal,
    tax_rate: ext.tax_rate,
    tax_amount: ext.tax_amount,
    stated_total: ext.stated_total,
    calculated_total: ext.calculated_total,
    conflict_detected: ext.conflict_detected,
    category: ext.category,
    category_detail: ext.category_detail,
    confidence: ext.confidence,
    flags: flagsStr,
    review_route: payload.reviewRoute,
    status: payload.status,
    retries_used: payload.retriesUsed,
    processed_at: nowIso,
  };

  return { lineItemsRows, reviewQueueRows, invoiceRow };
}

function buildRedactedPreview(
  lineItemsRows: Record<string, string | number | boolean | null>[],
  reviewQueueRows: Record<string, string | number | boolean | null>[],
  invoiceRow: Record<string, string | number | boolean | null>
) {
  return {
    Line_Items: lineItemsRows.map((r) => ({
      ...r,
      description: r.description ? "[REDACTED]" : null,
    })),
    Review_Queue: reviewQueueRows,
    Invoices: [
      {
        ...invoiceRow,
        vendor_name: invoiceRow.vendor_name ? "[REDACTED]" : null,
        vendor_address: invoiceRow.vendor_address ? "[REDACTED]" : null,
        vendor_phone: invoiceRow.vendor_phone ? "[REDACTED]" : null,
        customer_name: invoiceRow.customer_name ? "[REDACTED]" : null,
      },
    ],
  };
}

// --- Optional Live Google Sheets Service Account Helper ---
async function getGoogleAccessToken(saFile: string): Promise<string> {
  const sa = JSON.parse(fs.readFileSync(saFile, "utf8")) as {
    client_email: string;
    private_key: string;
    token_uri?: string;
  };
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" })
  ).toString("base64url");
  const claim = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: sa.token_uri || "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    })
  ).toString("base64url");
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  const signature = signer.sign(sa.private_key, "base64url");
  const assertion = `${header}.${claim}.${signature}`;

  const tokenResp = await fetch(
    sa.token_uri || "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    }
  );
  if (!tokenResp.ok) {
    throw new Error(`Google OAuth token exchange failed (${tokenResp.status}).`);
  }
  const tokenData = (await tokenResp.json()) as { access_token: string };
  return tokenData.access_token;
}

async function fetchLiveGoogleSheetLedger(
  sheetId: string,
  saFile: string
): Promise<SheetLedgerState> {
  const token = await getGoogleAccessToken(saFile);
  const metaResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!metaResp.ok) {
    throw new Error(`Google Sheets metadata error (${metaResp.status}).`);
  }
  const tabNames = ["Invoices", "Line_Items", "Review_Queue", "Run_Log"] as const;
  const ledger: SheetLedgerState = {
    mode: "live_google_sheets",
    Invoices: [],
    Line_Items: [],
    Review_Queue: [],
    Run_Log: [],
    existingKeys: [],
    orphanKeys: {},
  };

  for (const tab of tabNames) {
    const valResp = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(tab)}!A1:AC1000`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!valResp.ok) continue;
    const valData = (await valResp.json()) as { values?: string[][] };
    const rows = valData.values || [];
    const headers = SHEET_HEADERS[tab];
    const dataRows = rows.slice(1).map((r) => {
      const obj: Record<string, string | number | boolean | null> = {};
      headers.forEach((h, i) => {
        obj[h] = r[i] !== undefined && r[i] !== "" ? r[i] : null;
      });
      return obj;
    });
    ledger[tab] = dataRows;
  }

  ledger.existingKeys = Array.from(
    new Set(
      ledger.Invoices.map((r) => String(r.invoice_key || "")).filter(Boolean)
    )
  );
  ledger.orphanKeys = computeOrphans(ledger);
  return ledger;
}

function buildScenarioCatalog(
  parsedResults: Map<string, { status: "Pass" | "Fail"; detail: string }>
): TestScenarioRecord[] {
  const defs: Array<{
    id: string;
    title: string;
    command: string;
    expected: string;
    mappedTests: string[];
  }> = [
    {
      id: "S1",
      title: "Clean invoice auto-approval (invoice_01.txt)",
      command: "python agent.py run --only invoice_01.txt",
      expected:
        "document_type=invoice, confidence=high, flags=[], route=auto_approve, status=approved.",
      mappedTests: [],
    },
    {
      id: "S2",
      title: "Sparse invoice & unclear terms (invoice_02.txt, invoice_04.txt)",
      command: "python agent.py run --only invoice_02.txt",
      expected:
        "Absent fields return JSON null (empty cell in Sheet); ambiguous terms map to unclear -> spot_check.",
      mappedTests: [],
    },
    {
      id: "S3",
      title: "Total mismatch triggers retryable validation (invoice_03.txt)",
      command: "python agent.py run --only invoice_03.txt",
      expected:
        "TOTAL_MISMATCH (retryable=True) triggers up to MAX_RETRIES=2 via is_error=True; conflict_detected routes to Review_Queue.",
      mappedTests: ["test_retry_skips_non_retryable_and_retries_retryable"],
    },
    {
      id: "S4",
      title: "European comma decimals & ambiguous dates (invoice_06.txt)",
      command: "python agent.py run --only invoice_06.txt",
      expected:
        "€2.450,00 normalizes to 2450.0; 15/03/2025 -> 2025-03-15; ambiguous DD/MM vs MM/DD flags low confidence.",
      mappedTests: [],
    },
    {
      id: "S5",
      title: "Missing non-retryable invoice fields (invoice_07.txt)",
      command: "python agent.py run --only invoice_07.txt",
      expected:
        "Absent invoice_number emits MISSING_REQUIRED_FIELD (retryable=False), 0 retries fired, routed to Review_Queue.",
      mappedTests: ["test_retry_skips_non_retryable_and_retries_retryable"],
    },
    {
      id: "S6",
      title: "High-value invoice override (stated_total >= 50000)",
      command: "python agent.py run --only <high_value_file>",
      expected:
        "HIGH_VALUE_THRESHOLD (50000) prevents auto_approve even with high confidence and zero flags.",
      mappedTests: ["test_validation_and_retry_and_routing_rules"],
    },
    {
      id: "S7",
      title: "Credit note & non-invoice document handling",
      command: "python agent.py run --only <non_invoice_or_credit_note>",
      expected:
        "credit_note cannot auto_approve; not_an_invoice gets empty line_items and routes to human_review.",
      mappedTests: ["test_validation_and_retry_and_routing_rules"],
    },
    {
      id: "S8",
      title: "Idempotent re-run on already-written invoices",
      command: "python agent.py run",
      expected:
        "All keys skipped as duplicates; 0 new Invoices/Line_Items/Review_Queue rows; 1 new Run_Log row.",
      mappedTests: ["test_idempotency_skips_duplicate_and_permits_one_run_log_row"],
    },
    {
      id: "S9",
      title: "Untrusted input / prompt injection defense",
      command: "python agent.py run --only <injection_test>",
      expected:
        "Instruction-like text ignored, flagged 'instruction-like text in document', auto_approve blocked.",
      mappedTests: ["test_validation_and_retry_and_routing_rules"],
    },
    {
      id: "S10",
      title: "Dry-run mode with POPIA redaction",
      command: "python agent.py run --dry-run",
      expected:
        "Prints [REDACTED] previews for vendor/customer/line descriptions, zero Sheet writes, zero PII in console.",
      mappedTests: ["test_dry_run_redaction_and_lock_file_and_reconcile"],
    },
    {
      id: "S11",
      title: "Sheets 403 permission error & local log retention",
      command: "python agent.py run (without Editor permission)",
      expected:
        "No retry on 403; prints client_email Editor hint only; writes local CSV and pending_run_logs.json; exits 1.",
      mappedTests: ["test_403_permission_error_no_retry_exposes_only_email_and_retains_log"],
    },
    {
      id: "S12",
      title: "Sheets 404, 429 backoff, timeout key re-check & R7 orphan reconcile",
      command: "pytest -v tests/",
      expected:
        "404 fails without retry; 429 backs off 1,2,4,8,16s; timeout re-checks existing_keys; R7 lists orphans.",
      mappedTests: [
        "test_404_not_found_no_retry_message",
        "test_429_rate_limit_backoff_and_retry_after",
        "test_timeout_rechecks_existing_keys_before_retrying",
        "test_raw_writing_types_empty_nulls_and_order",
      ],
    },
    {
      id: "S13",
      title: "Batch mode matching by custom_id = invoice_key",
      command: "python agent.py run --mode batch --wait",
      expected:
        "custom_id uses 12-char SHA-256 hash; out-of-order results matched by custom_id; failed IDs reported.",
      mappedTests: ["test_batch_mode_matches_by_custom_id_and_tracks_failures"],
    },
    {
      id: "S14",
      title: "Lock file concurrency guard & stratified accuracy",
      command: "python agent.py accuracy",
      expected:
        "output/run.lock prevents concurrent runs; accuracy reports per document type and per field.",
      mappedTests: [
        "test_dry_run_redaction_and_lock_file_and_reconcile",
        "test_stratified_accuracy_report",
      ],
    },
  ];

  return defs.map((d) => {
    if (d.mappedTests.length === 0 || parsedResults.size === 0) {
      return {
        ...d,
        status: "Unverified",
        source: "requires_live_run",
        details:
          d.mappedTests.length === 0
            ? "Requires live Anthropic API + Google Sheet run (never fabricated)."
            : "Click 'Run Offline Unit Suite' to execute Python tests.",
      };
    }

    const statuses = d.mappedTests.map((t) => parsedResults.get(t));
    if (statuses.some((s) => s?.status === "Fail")) {
      const failedNames = d.mappedTests.filter(
        (t) => parsedResults.get(t)?.status === "Fail"
      );
      return {
        ...d,
        status: "Fail",
        source: "offline_unit_suite",
        details: `Failed offline test(s): ${failedNames.join(", ")}`,
      };
    }

    if (statuses.every((s) => s?.status === "Pass")) {
      return {
        ...d,
        status: "Pass",
        source: "offline_unit_suite",
        details: `Verified via offline unittest (${d.mappedTests.join(", ")}). Live API/Sheet run still pending credentials.`,
      };
    }

    return {
      ...d,
      status: "Unverified",
      source: "requires_live_run",
      details: "Not yet executed.",
    };
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/api/status", (_req, res) => {
    const anthropicConfigured = Boolean(process.env.ANTHROPIC_API_KEY);
    const saFile = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || "";
    const sheetsConfigured = Boolean(
      process.env.GOOGLE_SHEET_ID && saFile && fs.existsSync(saFile)
    );
    res.json({
      anthropicConfigured,
      sheetsConfigured,
      model: "claude-sonnet-4-20250514",
      maxRetries: MAX_RETRIES,
      highValueThreshold: HIGH_VALUE_THRESHOLD,
    });
  });

  app.get("/api/samples", (_req, res) => {
    res.json({ samples: loadSampleInvoices() });
  });

  app.post("/api/hash", (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    res.json({ invoiceKey: computeInvoiceKey(text) });
  });

  app.post("/api/extract", async (req, res) => {
    const invoiceText =
      typeof req.body?.invoiceText === "string" ? req.body.invoiceText : "";
    const filename =
      typeof req.body?.filename === "string" && req.body.filename.trim()
        ? req.body.filename.trim()
        : "pasted_invoice.txt";
    const forceDemo = Boolean(req.body?.forceDemo);

    if (!invoiceText.trim()) {
      res.status(400).json({ error: "Invoice text cannot be empty." });
      return;
    }

    const invoiceKey = computeInvoiceKey(invoiceText);
    const hasAnthropicKey = Boolean(process.env.ANTHROPIC_API_KEY);
    const useLiveApi = hasAnthropicKey && !forceDemo;

    if (useLiveApi) {
      try {
        const systemPrompt = loadSystemPromptForLiveApi();
        let extraction = await callAnthropicExtractTool(
          [
            {
              role: "user",
              content: `Extract all fields from this invoice:\n\n<invoice>\n${invoiceText}\n</invoice>`,
            },
          ],
          systemPrompt
        );
        let errors = validateExtraction(extraction);
        let retryable = errors.filter((e) => e.retryable);
        const retryTrace: RetryStepTrace[] = [];
        let retriesUsed = 0;

        while (retryable.length > 0 && retriesUsed < MAX_RETRIES) {
          retriesUsed += 1;
          const sentErrors = [...retryable];
          extraction = await callAnthropicExtractTool(
            [
              {
                role: "user",
                content: `Extract all fields from this invoice:\n\n<invoice>\n${invoiceText}\n</invoice>`,
              },
              {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "retry_call",
                    name: "extract_invoice",
                    input: extraction,
                  },
                ],
              },
              {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "retry_call",
                    is_error: true,
                    content: `Validation failed. Fix ONLY these retryable errors and re-extract:\n${JSON.stringify(sentErrors, null, 2)}`,
                  },
                ],
              },
            ],
            systemPrompt
          );
          errors = validateExtraction(extraction);
          retryable = errors.filter((e) => e.retryable);
          retryTrace.push({
            attempt: retriesUsed,
            sentErrors,
            resolved: retryable.length === 0,
            note:
              retryable.length === 0
                ? "Retry resolved all retryable errors."
                : "Retryable discrepancy persists in source document.",
          });
        }

        const routing = classifyReviewNeed(extraction, errors);
        const payload: ExtractionResponse = {
          mode: "live_api",
          sourceLabel: "Actual Anthropic API Extraction (tool_choice forced)",
          invoiceKey,
          sourceFile: filename,
          extraction,
          errors,
          retriesUsed,
          retryTrace,
          reviewRoute: routing.reviewRoute,
          status: routing.status,
          overrideReasons: routing.overrideReasons,
          extractedAt: new Date().toISOString(),
        };
        res.json(payload);
        return;
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error ? err.message : "Live Anthropic extraction failed.",
        });
        return;
      }
    }

    // Simulated Demo Mode (when ANTHROPIC_API_KEY is absent or demo toggle is enabled)
    const sampleMatch = DEMO_SAMPLE_EXTRACTIONS[filename];
    const extraction: InvoiceExtraction = sampleMatch
      ? structuredClone(sampleMatch)
      : parseCustomDocumentDemo(invoiceText);

    const errors: ValidationErrorItem[] = validateExtraction(extraction);
    const retryable = errors.filter((e) => e.retryable);
    const retryTrace: RetryStepTrace[] = [];
    let retriesUsed = 0;

    if (retryable.length > 0) {
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
        retriesUsed = attempt;
        retryTrace.push({
          attempt,
          sentErrors: [...retryable],
          resolved: false,
          note:
            attempt < MAX_RETRIES
              ? "Simulated tool_result(is_error=true) sent back; source totals still differ."
              : "MAX_RETRIES (2) reached; remaining errors routed to Review_Queue.",
        });
      }
    }

    const routing = classifyReviewNeed(extraction, errors);
    const payload: ExtractionResponse = {
      mode: "simulated_demo",
      sourceLabel: hasAnthropicKey
        ? "Simulated Demo Mode (user selected demo)"
        : "Simulated Demo Mode (ANTHROPIC_API_KEY unavailable)",
      invoiceKey,
      sourceFile: filename,
      extraction,
      errors,
      retriesUsed,
      retryTrace,
      reviewRoute: routing.reviewRoute,
      status: routing.status,
      overrideReasons: routing.overrideReasons,
      extractedAt: new Date().toISOString(),
    };
    res.json(payload);
  });

  app.get("/api/sheets", async (_req, res) => {
    const sheetId = process.env.GOOGLE_SHEET_ID || "";
    const saFile = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || "";
    if (sheetId && saFile && fs.existsSync(saFile)) {
      try {
        const liveLedger = await fetchLiveGoogleSheetLedger(sheetId, saFile);
        res.json(liveLedger);
        return;
      } catch {
        // Fall back cleanly to simulated demo ledger if live read fails
      }
    }
    DEMO_LEDGER.existingKeys = Array.from(
      new Set(
        DEMO_LEDGER.Invoices.map((r) => String(r.invoice_key || "")).filter(
          Boolean
        )
      )
    );
    DEMO_LEDGER.orphanKeys = computeOrphans(DEMO_LEDGER);
    res.json(DEMO_LEDGER);
  });

  app.post("/api/sheets/write", async (req, res) => {
    const record = req.body?.record as ExtractionResponse | undefined;
    const dryRun = Boolean(req.body?.dryRun);
    const confirmText =
      typeof req.body?.confirmText === "string"
        ? req.body.confirmText.trim()
        : "";

    if (!record || !record.invoiceKey || !record.extraction) {
      res.status(400).json({ error: "Missing extraction record." });
      return;
    }

    const sheetId = process.env.GOOGLE_SHEET_ID || "";
    const saFile = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || "";
    const hasLiveSheets = Boolean(sheetId && saFile && fs.existsSync(saFile));

    const runId = `run_${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${crypto
      .randomBytes(3)
      .toString("hex")}`;
    const { lineItemsRows, reviewQueueRows, invoiceRow } =
      buildRowObjectsFromExtraction(runId, record);

    if (hasLiveSheets) {
      try {
        const liveLedger = await fetchLiveGoogleSheetLedger(sheetId, saFile);
        const isLiveDup = liveLedger.existingKeys.includes(record.invoiceKey);

        if (dryRun) {
          res.json({
            dryRun: true,
            duplicate: isLiveDup,
            mode: "live_google_sheets",
            runId,
            redactedPreview: buildRedactedPreview(
              lineItemsRows,
              reviewQueueRows,
              invoiceRow
            ),
            rowCounts: {
              Line_Items: isLiveDup ? 0 : lineItemsRows.length,
              Review_Queue: isLiveDup ? 0 : reviewQueueRows.length,
              Invoices: isLiveDup ? 0 : 1,
            },
          });
          return;
        }

        if (confirmText !== "yes") {
          res.status(400).json({
            error: "Confirmation required: type 'yes' to authorize Sheet write.",
          });
          return;
        }

        const token = await getGoogleAccessToken(saFile);
        const metaResp = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (metaResp.status === 403) {
          const saEmail = (
            JSON.parse(fs.readFileSync(saFile, "utf8")) as {
              client_email?: string;
            }
          ).client_email;
          res.status(403).json({
            error: `Share the Sheet with ${saEmail || "service account"} as Editor.`,
          });
          return;
        }
        if (metaResp.status === 404) {
          res.status(404).json({
            error: "Check GOOGLE_SHEET_ID (the long id in the Sheet's address).",
          });
          return;
        }
        if (!metaResp.ok) {
          res.status(502).json({ error: `Google Sheets error (${metaResp.status}).` });
          return;
        }

        const metaData = (await metaResp.json()) as {
          sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
        };
        const idByTitle = new Map<string, number>();
        for (const s of metaData.sheets || []) {
          if (s.properties?.title && typeof s.properties.sheetId === "number") {
            idByTitle.set(s.properties.title, s.properties.sheetId);
          }
        }

        const toCellData = (v: string | number | boolean | null) => {
          if (v === null || v === undefined) return {};
          if (typeof v === "boolean") return { userEnteredValue: { boolValue: v } };
          if (typeof v === "number") return { userEnteredValue: { numberValue: v } };
          return { userEnteredValue: { stringValue: String(v) } };
        };

        if (!isLiveDup) {
          const requests: unknown[] = [];
          const tabRows: Array<
            [
              "Line_Items" | "Review_Queue" | "Invoices",
              Record<string, string | number | boolean | null>[],
            ]
          > = [
            ["Line_Items", lineItemsRows],
            ["Review_Queue", reviewQueueRows],
            ["Invoices", [invoiceRow]],
          ];
          for (const [tabName, rows] of tabRows) {
            if (rows.length === 0) continue;
            const tabId = idByTitle.get(tabName);
            if (tabId === undefined) {
              res.status(400).json({
                error: `Missing required tab '${tabName}' in Google Sheet.`,
              });
              return;
            }
            const headers = SHEET_HEADERS[tabName];
            requests.push({
              appendCells: {
                sheetId: tabId,
                rows: rows.map((row) => ({
                  values: headers.map((h) => toCellData(row[h] ?? null)),
                })),
                fields: "userEnteredValue",
              },
            });
          }

          const batchResp = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}:batchUpdate`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ requests }),
            }
          );
          if (!batchResp.ok) {
            res.status(502).json({
              error: `Google Sheets batchUpdate failed (${batchResp.status}).`,
            });
            return;
          }
        }

        const nowIso = new Date().toISOString();
        const runLogValues = [
          runId,
          record.extractedAt,
          nowIso,
          "sync",
          false,
          1,
          isLiveDup ? 0 : 1,
          isLiveDup ? 1 : 0,
          record.retriesUsed > 0 && !isLiveDup ? 1 : 0,
          0,
          !isLiveDup && record.reviewRoute === "auto_approve" ? 1 : 0,
          !isLiveDup && record.reviewRoute === "spot_check" ? 1 : 0,
          !isLiveDup && record.reviewRoute === "human_review" ? 1 : 0,
          isLiveDup
            ? `written_keys=none; skipped_keys=${record.invoiceKey}; failed_keys=none`
            : `written_keys=${record.invoiceKey}; skipped_keys=none; failed_keys=none`,
        ];

        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/Run_Log!A1:append?valueInputOption=RAW`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ values: [runLogValues] }),
          }
        );

        const refreshed = await fetchLiveGoogleSheetLedger(sheetId, saFile);
        res.json({
          dryRun: false,
          duplicate: isLiveDup,
          writeResult: isLiveDup ? "skipped_duplicate" : "written",
          runId,
          ledger: refreshed,
        });
        return;
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error ? err.message : "Live Google Sheets write failed.",
        });
        return;
      }
    }

    const isDuplicate = DEMO_LEDGER.existingKeys.includes(record.invoiceKey);

    if (dryRun) {
      res.json({
        dryRun: true,
        duplicate: isDuplicate,
        mode: "simulated_demo",
        runId,
        redactedPreview: buildRedactedPreview(
          lineItemsRows,
          reviewQueueRows,
          invoiceRow
        ),
        rowCounts: {
          Line_Items: isDuplicate ? 0 : lineItemsRows.length,
          Review_Queue: isDuplicate ? 0 : reviewQueueRows.length,
          Invoices: isDuplicate ? 0 : 1,
        },
      });
      return;
    }

    if (confirmText !== "yes") {
      res.status(400).json({
        error: "Confirmation required: type 'yes' to authorize Sheet write.",
      });
      return;
    }

    const nowIso = new Date().toISOString();
    if (isDuplicate) {
      DEMO_LEDGER.Run_Log.push({
        run_id: runId,
        started_at: record.extractedAt,
        finished_at: nowIso,
        mode: "sync",
        dry_run: false,
        files_total: 1,
        written: 0,
        skipped_duplicates: 1,
        retried: 0,
        failed: 0,
        auto_approved: 0,
        spot_check: 0,
        human_review: 0,
        notes: `written_keys=none; skipped_keys=${record.invoiceKey}; failed_keys=none`,
      });
      res.json({
        dryRun: false,
        duplicate: true,
        writeResult: "skipped_duplicate",
        runId,
        ledger: DEMO_LEDGER,
      });
      return;
    }

    DEMO_LEDGER.Line_Items.push(...lineItemsRows);
    DEMO_LEDGER.Review_Queue.push(...reviewQueueRows);
    DEMO_LEDGER.Invoices.push(invoiceRow);
    DEMO_LEDGER.Run_Log.push({
      run_id: runId,
      started_at: record.extractedAt,
      finished_at: nowIso,
      mode: "sync",
      dry_run: false,
      files_total: 1,
      written: 1,
      skipped_duplicates: 0,
      retried: record.retriesUsed > 0 ? 1 : 0,
      failed: 0,
      auto_approved: record.reviewRoute === "auto_approve" ? 1 : 0,
      spot_check: record.reviewRoute === "spot_check" ? 1 : 0,
      human_review: record.reviewRoute === "human_review" ? 1 : 0,
      notes: `written_keys=${record.invoiceKey}; skipped_keys=none; failed_keys=none`,
    });
    DEMO_LEDGER.existingKeys = Array.from(
      new Set(
        DEMO_LEDGER.Invoices.map((r) => String(r.invoice_key || "")).filter(
          Boolean
        )
      )
    );
    DEMO_LEDGER.orphanKeys = computeOrphans(DEMO_LEDGER);

    res.json({
      dryRun: false,
      duplicate: false,
      writeResult: "written",
      runId,
      ledger: DEMO_LEDGER,
    });
  });

  app.post("/api/sheets/review", (req, res) => {
    const invKey = req.body?.invoiceKey;
    const newStatus = req.body?.status;
    if (
      typeof invKey !== "string" ||
      !["approved", "pending_review"].includes(newStatus)
    ) {
      res.status(400).json({ error: "Invalid review update payload." });
      return;
    }
    for (const row of DEMO_LEDGER.Review_Queue) {
      if (row.invoice_key === invKey) {
        row.status = newStatus;
      }
    }
    for (const row of DEMO_LEDGER.Invoices) {
      if (row.invoice_key === invKey) {
        row.status = newStatus;
      }
    }
    res.json({ ledger: DEMO_LEDGER });
  });

  app.post("/api/sheets/reset", (_req, res) => {
    DEMO_LEDGER.Invoices = [];
    DEMO_LEDGER.Line_Items = [];
    DEMO_LEDGER.Review_Queue = [];
    DEMO_LEDGER.Run_Log = [];
    DEMO_LEDGER.existingKeys = [];
    DEMO_LEDGER.orphanKeys = {};
    res.json({ ledger: DEMO_LEDGER });
  });

  app.get("/api/tests/scenarios", (_req, res) => {
    res.json({
      scenarios: buildScenarioCatalog(new Map()),
      rawOutput: "",
      executedAt: null,
    });
  });

  app.post("/api/run-tests", async (_req, res) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        "python3",
        ["-m", "unittest", "discover", "-s", "h9loop_deliverables/tests", "-v"],
        { cwd: ROOT_DIR, timeout: 15000 }
      );
      const combined = `${stdout}\n${stderr}`;
      const parsed = new Map<
        string,
        { status: "Pass" | "Fail"; detail: string }
      >();
      const regex = /^(test_[a-zA-Z0-9_]+)\s+\([^)]+\)\s+\.\.\.\s+(ok|FAIL|ERROR)/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(combined)) !== null) {
        parsed.set(match[1], {
          status: match[2] === "ok" ? "Pass" : "Fail",
          detail: match[2],
        });
      }
      res.json({
        scenarios: buildScenarioCatalog(parsed),
        rawOutput: combined.trim(),
        executedAt: new Date().toISOString(),
        testsParsed: parsed.size,
      });
    } catch (err: unknown) {
      const errorObj = err as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const combined = `${errorObj.stdout || ""}\n${errorObj.stderr || ""}\n${errorObj.message || ""}`;
      const parsed = new Map<
        string,
        { status: "Pass" | "Fail"; detail: string }
      >();
      const regex = /^(test_[a-zA-Z0-9_]+)\s+\([^)]+\)\s+\.\.\.\s+(ok|FAIL|ERROR)/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(combined)) !== null) {
        parsed.set(match[1], {
          status: match[2] === "ok" ? "Pass" : "Fail",
          detail: match[2],
        });
      }
      res.json({
        scenarios: buildScenarioCatalog(parsed),
        rawOutput: combined.trim(),
        executedAt: new Date().toISOString(),
        testsParsed: parsed.size,
      });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`H9loop Invoice Agent UI running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
