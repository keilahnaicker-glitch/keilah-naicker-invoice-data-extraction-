import React, { useState } from "react";
import { Download, RotateCcw, Table2 } from "lucide-react";
import { SHEET_HEADERS, type SheetLedgerState } from "../lib/invoiceEngine";

interface SheetsLedgerViewProps {
  ledger: SheetLedgerState;
  onLedgerUpdated: (ledger: SheetLedgerState) => void;
}

type TabName = "Invoices" | "Line_Items" | "Review_Queue" | "Run_Log";

export const SheetsLedgerView: React.FC<SheetsLedgerViewProps> = ({
  ledger,
  onLedgerUpdated,
}) => {
  const [activeTab, setActiveTab] = useState<TabName>("Invoices");
  const [resetting, setResetting] = useState(false);

  const tabs: TabName[] = ["Invoices", "Line_Items", "Review_Queue", "Run_Log"];
  const headers = SHEET_HEADERS[activeTab];
  const rows = ledger[activeTab];

  const handleResetDemo = async () => {
    setResetting(true);
    try {
      const resp = await fetch("/api/sheets/reset", { method: "POST" });
      if (resp.ok) {
        const data = (await resp.json()) as { ledger: SheetLedgerState };
        onLedgerUpdated(data.ledger);
      }
    } finally {
      setResetting(false);
    }
  };

  const handleExportCsv = () => {
    const escape = (val: unknown) => {
      if (val === null || val === undefined) return "";
      const s = String(val);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csvLines = [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => escape(r[h])).join(",")),
    ];
    const blob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeTab.toLowerCase()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const numericCols = new Set([
    "line_index",
    "quantity",
    "unit_price",
    "amount",
    "subtotal",
    "tax_rate",
    "tax_amount",
    "stated_total",
    "calculated_total",
    "retries_used",
    "files_total",
    "written",
    "skipped_duplicates",
    "retried",
    "failed",
    "auto_approved",
    "spot_check",
    "human_review",
  ]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0B1E44]">
            Google Sheets Ledger
          </h2>
          <p className="text-xs text-slate-500">
            Source:{" "}
            {ledger.mode === "live_google_sheets"
              ? "Live Google Sheet (RAW values)"
              : "Simulated Demo Workspace (local mirror)"}{" "}
            · Unique keys indexed: {ledger.existingKeys.length}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0B1E44] bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Export {activeTab}.csv
          </button>

          {ledger.mode === "simulated_demo" && (
            <button
              type="button"
              disabled={resetting}
              onClick={handleResetDemo}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset Demo Ledger
            </button>
          )}
        </div>
      </div>

      {/* Orphan reconcile warning if any */}
      {Object.keys(ledger.orphanKeys).length > 0 && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">
          <strong>Reconcile Warning (R7):</strong> Orphan keys missing from Invoices:{" "}
          {Object.entries(ledger.orphanKeys)
            .map(([tab, keys]) => `${tab}: ${keys.join(", ")}`)
            .join(" · ")}
        </div>
      )}

      {/* 4-Tab Selector */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg w-fit">
        {tabs.map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab
                ? "bg-[#0B1E44] text-white"
                : "text-slate-700 hover:text-[#0B1E44]"
            }`}
          >
            {tab} ({ledger[tab].length})
          </button>
        ))}
      </div>

      {/* Grid */}
      {rows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-2">
          <Table2 className="w-8 h-8 text-slate-400 mx-auto" />
          <h3 className="text-sm font-semibold text-[#0B1E44]">
            {activeTab} Tab Is Empty
          </h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Extract an invoice and approve a write in the Extract &amp; Validate tab to
            see typed RAW rows appear here.
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  {headers.map((h) => (
                    <th
                      key={h}
                      className={`px-3 py-2.5 font-mono font-medium whitespace-nowrap ${
                        numericCols.has(h) ? "text-right" : "text-left"
                      }`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row, rowIdx) => (
                  <tr key={rowIdx} className="hover:bg-slate-50">
                    {headers.map((h) => {
                      const val = row[h];
                      const isNum = numericCols.has(h);
                      return (
                        <td
                          key={h}
                          className={`px-3 py-2 font-mono whitespace-nowrap ${
                            isNum ? "text-right tabular-nums" : "text-left"
                          } ${val === null || val === undefined ? "text-slate-300" : "text-slate-800"}`}
                        >
                          {val === null || val === undefined ? "—" : String(val)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
