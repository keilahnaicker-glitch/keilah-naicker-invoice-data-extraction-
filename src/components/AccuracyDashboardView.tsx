import React, { useMemo, useState } from "react";
import { BarChart3, CheckCircle2, Play, XCircle } from "lucide-react";
import {
  LABELED_VALIDATIONS,
  type ExtractionResponse,
  type SampleInvoiceItem,
} from "../lib/invoiceEngine";

interface AccuracyDashboardViewProps {
  samples: SampleInvoiceItem[];
  anthropicConfigured: boolean;
}

interface FieldComparison {
  filename: string;
  docType: string;
  field: string;
  expected: string;
  actual: string;
  match: boolean;
}

export const AccuracyDashboardView: React.FC<AccuracyDashboardViewProps> = ({
  samples,
  anthropicConfigured,
}) => {
  const [evaluating, setEvaluating] = useState(false);
  const [forceDemo, setForceDemo] = useState(!anthropicConfigured);
  const [evalMode, setEvalMode] = useState<"live_api" | "simulated_demo" | null>(
    null
  );
  const [resultsByFile, setResultsByFile] = useState<
    Record<string, ExtractionResponse>
  >({});

  const handleEvaluateLabeledSet = async () => {
    setEvaluating(true);
    try {
      const labeledFiles = Object.keys(LABELED_VALIDATIONS);
      const nextResults: Record<string, ExtractionResponse> = {};
      for (const fname of labeledFiles) {
        const sample = samples.find((s) => s.filename === fname);
        if (!sample) continue;
        const resp = await fetch("/api/extract", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            invoiceText: sample.content,
            filename: fname,
            forceDemo,
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as ExtractionResponse;
          nextResults[fname] = data;
          setEvalMode(data.mode);
        }
      }
      setResultsByFile(nextResults);
    } finally {
      setEvaluating(false);
    }
  };

  const evaluation = useMemo(() => {
    const comparisons: FieldComparison[] = [];
    const byType: Record<string, { correct: number; total: number }> = {};
    const byField: Record<string, { correct: number; total: number }> = {};

    for (const [filename, truth] of Object.entries(LABELED_VALIDATIONS)) {
      const res = resultsByFile[filename];
      if (!res) continue;
      const ext = res.extraction;
      const docType = truth.document_type;

      byType[docType] = byType[docType] || { correct: 0, total: 0 };

      for (const [field, expectedVal] of Object.entries(truth)) {
        let actualVal: unknown;
        if (field === "category_value") {
          actualVal = ext.category;
        } else if (field === "line_item_count") {
          actualVal = ext.line_items.length;
        } else {
          actualVal = ext[field as keyof typeof ext];
        }

        const match = actualVal === expectedVal;
        byType[docType].total += 1;
        byField[field] = byField[field] || { correct: 0, total: 0 };
        byField[field].total += 1;
        if (match) {
          byType[docType].correct += 1;
          byField[field].correct += 1;
        }

        comparisons.push({
          filename,
          docType,
          field,
          expected: expectedVal === null ? "null" : String(expectedVal),
          actual: actualVal === null || actualVal === undefined ? "null" : String(actualVal),
          match,
        });
      }
    }

    const totalCorrect = comparisons.filter((c) => c.match).length;
    const totalChecks = comparisons.length;

    return { comparisons, byType, byField, totalCorrect, totalChecks };
  }, [resultsByFile]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0B1E44]">
            Stratified Accuracy Dashboard
          </h2>
          <p className="text-xs text-slate-500">
            Compares extracted values against LABELED_VALIDATIONS per document type and per field (4 labeled invoices).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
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
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                anthropicConfigured && !forceDemo
                  ? "bg-[#0B1E44] text-white"
                  : "text-slate-400 cursor-not-allowed"
              }`}
            >
              Live API
            </button>
          </div>

          <button
            type="button"
            onClick={handleEvaluateLabeledSet}
            disabled={evaluating || samples.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0B1E44] hover:bg-[#142F66] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {evaluating ? "Evaluating..." : "Evaluate Labeled Set"}
          </button>
        </div>
      </div>

      {/* Training assumption disclosure */}
      <div className="bg-white border border-slate-200 rounded-lg px-5 py-3 text-xs text-slate-600">
        <strong className="text-[#0B1E44]">Calibration Assumption (G15):</strong>{" "}
        Production <span className="font-mono">auto_approve</span> requires at least 98%
        field accuracy on 20+ labeled invoices per document type. This dashboard reports{" "}
        {evalMode === "live_api"
          ? "Actual Anthropic API Extraction results."
          : evalMode === "simulated_demo"
          ? "Simulated Demo Mode results (not measured live API performance)."
          : "no results until you run an evaluation."}
      </div>

      {evaluation.totalChecks === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-2">
          <BarChart3 className="w-8 h-8 text-slate-400 mx-auto" />
          <h3 className="text-sm font-semibold text-[#0B1E44]">
            Accuracy Not Yet Evaluated
          </h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Click <strong>Evaluate Labeled Set</strong> to measure field-level and
            document-type accuracy across invoice_01, invoice_02, invoice_06, and
            invoice_07.
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* By Document Type */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h3 className="text-sm font-semibold text-[#0B1E44]">
                Accuracy by Document Type
              </h3>
              <div className="divide-y divide-slate-100">
                {Object.entries(evaluation.byType).map(([type, stat]) => {
                  const pct = (stat.correct / stat.total) * 100;
                  return (
                    <div
                      key={type}
                      className="py-2.5 flex items-center justify-between text-xs"
                    >
                      <span className="font-mono font-medium text-slate-800">
                        {type}
                      </span>
                      <span className="font-mono tabular-nums font-semibold text-[#0B1E44]">
                        {stat.correct}/{stat.total} ({pct.toFixed(1)}%)
                      </span>
                    </div>
                  );
                })}
                <div className="pt-3 flex items-center justify-between text-xs font-semibold text-[#0B1E44]">
                  <span>Overall (Labeled Set)</span>
                  <span className="font-mono tabular-nums">
                    {evaluation.totalCorrect}/{evaluation.totalChecks} (
                    {((evaluation.totalCorrect / evaluation.totalChecks) * 100).toFixed(
                      1
                    )}
                    %)
                  </span>
                </div>
              </div>
            </div>

            {/* By Field */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h3 className="text-sm font-semibold text-[#0B1E44]">
                Accuracy by Field
              </h3>
              <div className="divide-y divide-slate-100">
                {Object.entries(evaluation.byField).map(([field, stat]) => {
                  const pct = (stat.correct / stat.total) * 100;
                  return (
                    <div
                      key={field}
                      className="py-2 flex items-center justify-between text-xs"
                    >
                      <span className="font-mono text-slate-700">{field}</span>
                      <span className="font-mono tabular-nums font-medium text-[#0B1E44]">
                        {stat.correct}/{stat.total} ({pct.toFixed(1)}%)
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Detailed field comparison */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">File</th>
                    <th className="text-left px-4 py-2.5 font-medium">Document Type</th>
                    <th className="text-left px-4 py-2.5 font-medium">Field</th>
                    <th className="text-left px-4 py-2.5 font-medium">Expected</th>
                    <th className="text-left px-4 py-2.5 font-medium">Actual</th>
                    <th className="text-left px-4 py-2.5 font-medium">Match</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {evaluation.comparisons.map((c, idx) => (
                    <tr key={idx} className="hover:bg-slate-50">
                      <td className="px-4 py-2 font-mono text-slate-800">
                        {c.filename}
                      </td>
                      <td className="px-4 py-2 font-mono text-slate-600">
                        {c.docType}
                      </td>
                      <td className="px-4 py-2 font-mono text-slate-700">
                        {c.field}
                      </td>
                      <td className="px-4 py-2 font-mono text-slate-700">
                        {c.expected}
                      </td>
                      <td className="px-4 py-2 font-mono text-slate-900">
                        {c.actual}
                      </td>
                      <td className="px-4 py-2">
                        {c.match ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Match
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-red-700 font-medium">
                            <XCircle className="w-3.5 h-3.5" />
                            Mismatch
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
