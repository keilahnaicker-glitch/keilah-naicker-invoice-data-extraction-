import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  FileText,
  Play,
  RefreshCw,
  ShieldAlert,
  Upload,
} from "lucide-react";
import type {
  ExtractionResponse,
  SampleInvoiceItem,
  SheetLedgerState,
} from "../lib/invoiceEngine";

interface ExtractViewProps {
  samples: SampleInvoiceItem[];
  ledger: SheetLedgerState;
  anthropicConfigured: boolean;
  onWriteComplete: (ledger: SheetLedgerState) => void;
}

interface DryRunResponse {
  dryRun: boolean;
  duplicate: boolean;
  mode: string;
  runId: string;
  redactedPreview: Record<string, Record<string, string | number | boolean | null>[]>;
  rowCounts: Record<string, number>;
}

export const ExtractView: React.FC<ExtractViewProps> = ({
  samples,
  ledger,
  anthropicConfigured,
  onWriteComplete,
}) => {
  const [selectedFilename, setSelectedFilename] = useState<string>(
    samples[0]?.filename ?? "invoice_01.txt"
  );
  const [invoiceText, setInvoiceText] = useState<string>(
    samples[0]?.content ?? ""
  );
  const [currentKey, setCurrentKey] = useState<string>(
    samples[0]?.invoiceKey ?? ""
  );
  const [forceDemo, setForceDemo] = useState<boolean>(!anthropicConfigured);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractionResponse | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  const [dryRunPreview, setDryRunPreview] = useState<DryRunResponse | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [writeMessage, setWriteMessage] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);

  // Sync first sample once samples finish loading
  React.useEffect(() => {
    if (samples.length > 0 && !invoiceText) {
      setSelectedFilename(samples[0].filename);
      setInvoiceText(samples[0].content);
      setCurrentKey(samples[0].invoiceKey);
    }
  }, [samples, invoiceText]);

  const isDuplicateKey = useMemo(
    () => Boolean(currentKey && ledger.existingKeys.includes(currentKey)),
    [currentKey, ledger.existingKeys]
  );

  const handleSelectSample = (sample: SampleInvoiceItem) => {
    setSelectedFilename(sample.filename);
    setInvoiceText(sample.content);
    setCurrentKey(sample.invoiceKey);
    setResult(null);
    setDryRunPreview(null);
    setWriteMessage(null);
    setExtractError(null);
    setConfirmText("");
  };

  const computeHashForText = async (text: string) => {
    try {
      const resp = await fetch("/api/hash", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { invoiceKey: string };
        setCurrentKey(data.invoiceKey);
      }
    } catch {
      // ignore transient hash preview failure
    }
  };

  const handleTextChange = (nextText: string) => {
    setInvoiceText(nextText);
    setSelectedFilename("pasted_invoice.txt");
    setResult(null);
    setDryRunPreview(null);
    setWriteMessage(null);
    setConfirmText("");
    void computeHashForText(nextText);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setSelectedFilename(file.name);
    setInvoiceText(text);
    setResult(null);
    setDryRunPreview(null);
    setWriteMessage(null);
    setExtractError(null);
    setConfirmText("");
    await computeHashForText(text);
  };

  const handleExtract = async () => {
    setExtracting(true);
    setExtractError(null);
    setDryRunPreview(null);
    setWriteMessage(null);
    setConfirmText("");
    try {
      const resp = await fetch("/api/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invoiceText,
          filename: selectedFilename,
          forceDemo,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setExtractError(data.error || "Extraction failed.");
        return;
      }
      const typed = data as ExtractionResponse;
      setResult(typed);
      setCurrentKey(typed.invoiceKey);
    } catch (err) {
      setExtractError(
        err instanceof Error ? err.message : "Network error during extraction."
      );
    } finally {
      setExtracting(false);
    }
  };

  const handleDryRun = async () => {
    if (!result) return;
    setWriting(true);
    setWriteMessage(null);
    try {
      const resp = await fetch("/api/sheets/write", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ record: result, dryRun: true }),
      });
      const data = (await resp.json()) as DryRunResponse;
      if (resp.ok) {
        setDryRunPreview(data);
      }
    } finally {
      setWriting(false);
    }
  };

  const handleApproveWrite = async () => {
    if (!result) return;
    setWriting(true);
    setWriteMessage(null);
    try {
      const resp = await fetch("/api/sheets/write", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          record: result,
          dryRun: false,
          confirmText,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setWriteMessage(data.error || "Write rejected.");
        return;
      }
      onWriteComplete(data.ledger as SheetLedgerState);
      setConfirmText("");
      setDryRunPreview(null);
      if (data.duplicate) {
        setWriteMessage(
          `Skipped duplicate key ${result.invoiceKey}: 0 invoice rows written, 1 Run_Log row recorded.`
        );
      } else {
        setWriteMessage(
          `Written atomically (${data.runId}): Line_Items -> Review_Queue -> Invoices -> Run_Log.`
        );
      }
    } finally {
      setWriting(false);
    }
  };

  const routeColorClass = (route: string) => {
    if (route === "auto_approve") return "text-emerald-700";
    if (route === "human_review") return "text-red-700";
    return "text-amber-700";
  };

  const formatNullable = (val: string | number | boolean | null) => {
    if (val === null || val === undefined) {
      return <span className="font-mono text-slate-400">null</span>;
    }
    if (typeof val === "boolean") {
      return (
        <span className={`font-mono ${val ? "text-amber-700 font-semibold" : "text-slate-700"}`}>
          {String(val)}
        </span>
      );
    }
    return <span className="text-slate-900">{String(val)}</span>;
  };

  return (
    <div className="space-y-6">
      {/* Top workspace bar: Source mode & SHA-256 duplicate notice */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span className="font-semibold text-[#0B1E44]">Extraction Engine</span>
          <span aria-hidden="true">·</span>
          <span>
            {anthropicConfigured && !forceDemo
              ? "Actual Anthropic API (claude-sonnet-4-20250514, forced tool_choice)"
              : "Simulated Demo Mode (no live Anthropic credentials required)"}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-slate-800">
            invoice_key: {currentKey || "—"}
          </span>
          {isDuplicateKey && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-semibold text-amber-700">
                Duplicate detected in Invoices tab
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            <button
              type="button"
              onClick={() => setForceDemo(true)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                forceDemo || !anthropicConfigured
                  ? "bg-white text-[#0B1E44] shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Demo Mode
            </button>
            <button
              type="button"
              disabled={!anthropicConfigured}
              onClick={() => setForceDemo(false)}
              title={
                anthropicConfigured
                  ? "Use configured server-side ANTHROPIC_API_KEY"
                  : "ANTHROPIC_API_KEY is not configured on the server"
              }
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                anthropicConfigured && !forceDemo
                  ? "bg-[#0B1E44] text-white"
                  : "text-slate-400 cursor-not-allowed"
              }`}
            >
              Live API
            </button>
          </div>
        </div>
      </div>

      {/* Main 2-column workspace: Input (left) + Structured Output (right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left column: Sample selector, Upload, Paste */}
        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-[#0B1E44]">
              01. Supplier Document Input
            </h2>
            <label className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-[#0B1E44] bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer transition-colors whitespace-nowrap shrink-0">
              <Upload className="w-3.5 h-3.5" />
              Upload .txt
              <input
                type="file"
                accept=".txt,text/plain"
                onChange={handleFileUpload}
                className="sr-only"
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-slate-600">
              Training Sample Invoices ({samples.length})
            </p>
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-md max-h-60 overflow-y-auto">
              {samples.map((s) => {
                const active = selectedFilename === s.filename;
                const dup = ledger.existingKeys.includes(s.invoiceKey);
                return (
                  <button
                    key={s.filename}
                    type="button"
                    onClick={() => handleSelectSample(s)}
                    className={`w-full text-left px-3 py-2.5 transition-colors flex items-start justify-between gap-3 ${
                      active
                        ? "bg-[#0B1E44] text-white"
                        : "bg-white hover:bg-slate-50 text-slate-800"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">
                        {s.label}
                      </div>
                      <div
                        className={`text-[11px] truncate ${
                          active ? "text-slate-300" : "text-slate-500"
                        }`}
                      >
                        {s.description}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div
                        className={`text-[11px] font-mono ${
                          active ? "text-blue-200" : "text-slate-500"
                        }`}
                      >
                        {s.invoiceKey}
                      </div>
                      {dup && (
                        <div
                          className={`text-[10px] font-medium ${
                            active ? "text-amber-300" : "text-amber-700"
                          }`}
                        >
                          In Sheet
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-600">
              <label htmlFor="invoice-text-input" className="font-medium">
                Document Text ({selectedFilename})
              </label>
              <span className="font-mono text-[11px] text-slate-400">
                Wrapped in &lt;invoice&gt; tags
              </span>
            </div>
            <textarea
              id="invoice-text-input"
              value={invoiceText}
              onChange={(e) => handleTextChange(e.target.value)}
              rows={12}
              placeholder="Paste supplier invoice text here or select a sample above..."
              className="w-full rounded-md border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#1D4ED8] focus:bg-white"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleExtract}
              disabled={extracting || !invoiceText.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0B1E44] hover:bg-[#142F66] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {extracting ? "Extracting..." : "Extract Invoice Data"}
            </button>

            <button
              type="button"
              onClick={handleDryRun}
              disabled={!result || writing}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-[#0B1E44] bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Eye className="w-3.5 h-3.5" />
              Preview Dry Run
            </button>
          </div>

          {extractError && (
            <div className="p-3 rounded-md border border-red-200 bg-red-50 text-xs text-red-800">
              {extractError}
            </div>
          )}
        </div>

        {/* Right column: Extraction Output, Validation, Retries, Routing & Sheet Write */}
        <div className="xl:col-span-7 space-y-6">
          {!result ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-2">
              <FileText className="w-8 h-8 text-slate-400 mx-auto" />
              <h3 className="text-sm font-semibold text-[#0B1E44]">
                No Extraction Run Yet
              </h3>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Select one of the 7 fictional H9loop training invoices or upload/paste a
                document, then click <strong>Extract Invoice Data</strong> to run schema
                extraction, 0.01-tolerance math validation, and review routing.
              </p>
            </div>
          ) : (
            <>
              {/* Extraction summary & routing */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
                  <div className="space-y-1">
                    <div className="text-xs text-slate-500 flex flex-wrap items-center gap-2">
                      <span>{result.sourceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{result.invoiceKey}</span>
                      <span aria-hidden="true">·</span>
                      <span>Retries used: {result.retriesUsed}/2</span>
                    </div>
                    <h3 className="text-base font-semibold text-[#0B1E44]">
                      02. Structured Schema Extraction
                    </h3>
                  </div>

                  <div className="flex items-center gap-4">
                    <div className="text-right">
                      <div className="text-[11px] text-slate-500">Review Route</div>
                      <div
                        className={`text-sm font-semibold font-mono ${routeColorClass(
                          result.reviewRoute
                        )}`}
                      >
                        {result.reviewRoute}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] text-slate-500">Sheet Status</div>
                      <div className="text-sm font-semibold font-mono text-[#0B1E44]">
                        {result.status}
                      </div>
                    </div>
                  </div>
                </div>

                {/* G7 Override reasons */}
                {result.overrideReasons.length > 0 && (
                  <div className="bg-amber-50 border border-amber-200 rounded-md px-3.5 py-2.5 text-xs text-amber-900 flex items-start gap-2.5">
                    <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-semibold">Auto-Approve Blocked: </span>
                      {result.overrideReasons.join(" · ")}
                    </div>
                  </div>
                )}

                {/* Schema fields grid */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-3 text-xs">
                  <div>
                    <div className="text-slate-500">document_type</div>
                    <div className="font-mono font-medium">
                      {result.extraction.document_type}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">invoice_number</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.invoice_number)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">vendor_name</div>
                    <div>{formatNullable(result.extraction.vendor_name)}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">vendor_phone</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.vendor_phone)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">invoice_date</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.invoice_date)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">due_date</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.due_date)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">purchase_order</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.purchase_order)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">payment_terms</div>
                    <div className="font-mono">{result.extraction.payment_terms}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">currency</div>
                    <div className="font-mono">
                      {formatNullable(result.extraction.currency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">category</div>
                    <div className="font-mono">
                      {result.extraction.category}
                      {result.extraction.category_detail
                        ? ` (${result.extraction.category_detail})`
                        : ""}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">confidence</div>
                    <div className="font-mono">{result.extraction.confidence}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">conflict_detected</div>
                    <div>{formatNullable(result.extraction.conflict_detected)}</div>
                  </div>
                </div>

                {/* Totals comparison strip */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 border-t border-b border-slate-100 py-3 text-xs">
                  <div>
                    <div className="text-slate-500">subtotal</div>
                    <div className="font-mono font-medium tabular-nums">
                      {formatNullable(result.extraction.subtotal)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">tax_rate (%)</div>
                    <div className="font-mono font-medium tabular-nums">
                      {formatNullable(result.extraction.tax_rate)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">tax_amount</div>
                    <div className="font-mono font-medium tabular-nums">
                      {formatNullable(result.extraction.tax_amount)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">stated_total</div>
                    <div className="font-mono font-semibold text-[#0B1E44] tabular-nums">
                      {formatNullable(result.extraction.stated_total)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">calculated_total</div>
                    <div className="font-mono font-semibold text-[#0B1E44] tabular-nums">
                      {formatNullable(result.extraction.calculated_total)}
                    </div>
                  </div>
                </div>

                {/* Flags */}
                {result.extraction.flags.length > 0 && (
                  <div className="text-xs text-slate-700">
                    <span className="font-semibold text-slate-900">Flags: </span>
                    <span className="font-mono">
                      {result.extraction.flags.join(" · ")}
                    </span>
                  </div>
                )}

                {/* Line items table */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#0B1E44]">
                      Line Items ({result.extraction.line_items.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowRawJson((v) => !v)}
                      className="text-xs text-[#1D4ED8] hover:underline whitespace-nowrap shrink-0"
                    >
                      {showRawJson ? "Hide Raw JSON" : "View Raw JSON"}
                    </button>
                  </div>

                  {result.extraction.line_items.length === 0 ? (
                    <div className="text-xs text-slate-500 border border-slate-200 rounded-md p-3">
                      Empty line_items array ([]).
                    </div>
                  ) : (
                    <div className="overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                          <tr>
                            <th className="text-left px-3 py-2 font-medium">#</th>
                            <th className="text-left px-3 py-2 font-medium">Description</th>
                            <th className="text-right px-3 py-2 font-medium">Qty</th>
                            <th className="text-right px-3 py-2 font-medium">Unit Price</th>
                            <th className="text-right px-3 py-2 font-medium">Amount</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {result.extraction.line_items.map((item, idx) => (
                            <tr key={idx} className="hover:bg-slate-50">
                              <td className="px-3 py-2 font-mono text-slate-500">
                                {idx + 1}
                              </td>
                              <td className="px-3 py-2 text-slate-800">
                                {item.description}
                              </td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">
                                {item.quantity}
                              </td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">
                                {item.unit_price.toFixed(2)}
                              </td>
                              <td className="px-3 py-2 text-right font-mono font-medium tabular-nums">
                                {item.amount.toFixed(2)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {showRawJson && (
                    <pre className="p-3 bg-slate-900 text-slate-100 rounded-md text-[11px] font-mono overflow-x-auto max-h-72">
                      {JSON.stringify(result.extraction, null, 2)}
                    </pre>
                  )}
                </div>
              </div>

              {/* Validation & Retry Diagnostics */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <h3 className="text-sm font-semibold text-[#0B1E44]">
                  03. Code Validation (Tolerance 0.01) & Diagnosed Retries (Max 2)
                </h3>
                {result.errors.length === 0 ? (
                  <div className="flex items-center gap-2 text-xs text-emerald-700">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>
                      All deterministic code checks passed (totals match within 0.01,
                      required fields present, real calendar dates, 3-letter ISO currency).
                    </span>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {result.errors.map((err, i) => (
                      <div
                        key={i}
                        className="flex items-start justify-between gap-3 border border-slate-200 rounded-md px-3 py-2 text-xs"
                      >
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <div>
                            <div className="font-mono font-semibold text-slate-900">
                              {err.code} · field={err.field ?? "none"}
                            </div>
                            <div className="text-slate-600">{err.message}</div>
                          </div>
                        </div>
                        <span
                          className={`font-mono text-[11px] shrink-0 ${
                            err.retryable ? "text-[#1D4ED8]" : "text-red-700"
                          }`}
                        >
                          retryable={String(err.retryable)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {result.retryTrace.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 space-y-1.5">
                    <div className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5" />
                      Retry Feedback Loop Trace
                    </div>
                    {result.retryTrace.map((t) => (
                      <div
                        key={t.attempt}
                        className="text-xs text-slate-600 font-mono bg-slate-50 border border-slate-200 rounded px-3 py-2"
                      >
                        Attempt {t.attempt}/2 · {t.note}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Dry Run Preview & Write Approval */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-[#0B1E44]">
                      04. Dry Run & Google Sheets Write Approval
                    </h3>
                    <p className="text-xs text-slate-500">
                      Target: {ledger.mode === "live_google_sheets" ? "Live Google Sheet" : "Simulated Sheet Workspace"} · Atomic order: Line_Items → Review_Queue → Invoices
                    </p>
                  </div>
                </div>

                {dryRunPreview && (
                  <div className="space-y-2 border border-slate-200 rounded-md p-3.5 bg-slate-50">
                    <div className="text-xs font-semibold text-[#0B1E44]">
                      POPIA-Redacted Dry Run Preview ({dryRunPreview.runId})
                    </div>
                    {dryRunPreview.duplicate ? (
                      <div className="text-xs text-amber-700 font-medium">
                        Duplicate invoice_key ({result.invoiceKey}) already exists in Invoices:
                        0 invoice rows will be written; 1 Run_Log row will be appended.
                      </div>
                    ) : (
                      <div className="text-xs text-slate-600">
                        Planned writes: Line_Items ({dryRunPreview.rowCounts.Line_Items}), Review_Queue ({dryRunPreview.rowCounts.Review_Queue}), Invoices ({dryRunPreview.rowCounts.Invoices}).
                      </div>
                    )}
                    <pre className="text-[11px] font-mono bg-white border border-slate-200 rounded p-2.5 overflow-x-auto max-h-56 text-slate-700">
                      {JSON.stringify(dryRunPreview.redactedPreview, null, 2)}
                    </pre>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="text"
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    placeholder="Type 'yes' to approve Sheet write"
                    aria-label="Type yes to approve Sheet write"
                    className="w-60 px-3 py-2 text-xs border border-slate-300 rounded-md font-mono focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]"
                  />
                  <button
                    type="button"
                    disabled={writing || confirmText.trim() !== "yes"}
                    onClick={handleApproveWrite}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {writing ? "Writing..." : "Approve & Write to Sheet"}
                  </button>
                </div>

                {writeMessage && (
                  <div className="text-xs font-medium text-[#0B1E44] bg-blue-50 border border-blue-200 rounded-md px-3 py-2">
                    {writeMessage}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
