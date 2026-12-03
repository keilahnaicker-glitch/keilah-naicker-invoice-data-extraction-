import React, { useState } from "react";
import { CheckCircle2, ClipboardCheck } from "lucide-react";
import type { SheetLedgerState } from "../lib/invoiceEngine";

interface ReviewQueueViewProps {
  ledger: SheetLedgerState;
  onLedgerUpdated: (ledger: SheetLedgerState) => void;
}

export const ReviewQueueView: React.FC<ReviewQueueViewProps> = ({
  ledger,
  onLedgerUpdated,
}) => {
  const [filter, setFilter] = useState<
    "all" | "pending_review" | "spot_check" | "human_review" | "approved"
  >("all");
  const [updatingKey, setUpdatingKey] = useState<string | null>(null);

  const rows = ledger.Review_Queue.filter((row) => {
    if (filter === "pending_review") return row.status === "pending_review";
    if (filter === "spot_check") return row.review_route === "spot_check";
    if (filter === "human_review") return row.review_route === "human_review";
    if (filter === "approved") return row.status === "approved";
    return true;
  });

  const handleMarkApproved = async (invoiceKey: string) => {
    setUpdatingKey(invoiceKey);
    try {
      const resp = await fetch("/api/sheets/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invoiceKey, status: "approved" }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { ledger: SheetLedgerState };
        onLedgerUpdated(data.ledger);
      }
    } finally {
      setUpdatingKey(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0B1E44]">
            Human Review Queue
          </h2>
          <p className="text-xs text-slate-500">
            Finance Manager triage for spot_check and human_review extractions ({ledger.mode === "live_google_sheets" ? "Live Google Sheet" : "Simulated Workspace"}).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {(
            [
              ["all", "All"],
              ["pending_review", "Pending Review"],
              ["spot_check", "Spot Check"],
              ["human_review", "Human Review"],
              ["approved", "Approved"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                filter === id
                  ? "bg-white text-[#0B1E44] shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-2">
          <ClipboardCheck className="w-8 h-8 text-slate-400 mx-auto" />
          <h3 className="text-sm font-semibold text-[#0B1E44]">
            No Review Items Matching Filter
          </h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Extract and approve-write an uncertain invoice (such as invoice_03,
            invoice_04, invoice_05, invoice_06, or invoice_07) to populate the
            Review_Queue tab.
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">invoice_key</th>
                  <th className="text-left px-4 py-2.5 font-medium">source_file</th>
                  <th className="text-left px-4 py-2.5 font-medium">type</th>
                  <th className="text-left px-4 py-2.5 font-medium">route</th>
                  <th className="text-left px-4 py-2.5 font-medium">status</th>
                  <th className="text-right px-4 py-2.5 font-medium">stated</th>
                  <th className="text-right px-4 py-2.5 font-medium">calculated</th>
                  <th className="text-left px-4 py-2.5 font-medium">flags / errors</th>
                  <th className="text-right px-4 py-2.5 font-medium">action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row, idx) => {
                  const key = String(row.invoice_key || idx);
                  const isApproved = row.status === "approved";
                  return (
                    <tr key={`${key}-${idx}`} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-[#0B1E44]">
                        {key}
                      </td>
                      <td className="px-4 py-2.5 text-slate-700">
                        {String(row.source_file || "—")}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-700">
                        {String(row.document_type || "—")}
                      </td>
                      <td
                        className={`px-4 py-2.5 font-mono font-semibold ${
                          row.review_route === "human_review"
                            ? "text-red-700"
                            : "text-amber-700"
                        }`}
                      >
                        {String(row.review_route || "—")}
                      </td>
                      <td
                        className={`px-4 py-2.5 font-mono ${
                          isApproved ? "text-emerald-700" : "text-slate-800"
                        }`}
                      >
                        {String(row.status || "—")}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {row.stated_total !== null && row.stated_total !== undefined
                          ? Number(row.stated_total).toFixed(2)
                          : "null"}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {row.calculated_total !== null &&
                        row.calculated_total !== undefined
                          ? Number(row.calculated_total).toFixed(2)
                          : "null"}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600 max-w-xs">
                        <div>{row.flags ? String(row.flags) : "—"}</div>
                        {row.errors && (
                          <div className="text-[11px] font-mono text-red-700 mt-0.5">
                            {String(row.errors)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {isApproved ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Reviewed
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={updatingKey === key}
                            onClick={() => handleMarkApproved(key)}
                            className="px-3 py-1.5 text-xs font-medium text-white bg-[#0B1E44] hover:bg-[#142F66] rounded transition-colors whitespace-nowrap shrink-0"
                          >
                            Approve
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
