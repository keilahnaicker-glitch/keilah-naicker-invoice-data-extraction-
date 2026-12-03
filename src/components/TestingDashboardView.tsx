import React, { useState } from "react";
import { CheckCircle2, HelpCircle, Play, XCircle } from "lucide-react";
import type { TestScenarioRecord } from "../lib/invoiceEngine";

interface TestingDashboardViewProps {
  scenarios: TestScenarioRecord[];
  rawOutput: string;
  executedAt: string | null;
  onTestsExecuted: (
    scenarios: TestScenarioRecord[],
    rawOutput: string,
    executedAt: string | null
  ) => void;
}

export const TestingDashboardView: React.FC<TestingDashboardViewProps> = ({
  scenarios,
  rawOutput,
  executedAt,
  onTestsExecuted,
}) => {
  const [running, setRunning] = useState(false);
  const [statusFilter, setStatusFilter] = useState<
    "all" | "Pass" | "Fail" | "Unverified"
  >("all");
  const [showRawOutput, setShowRawOutput] = useState(false);

  const handleRunSuite = async () => {
    setRunning(true);
    try {
      const resp = await fetch("/api/run-tests", { method: "POST" });
      if (resp.ok) {
        const data = (await resp.json()) as {
          scenarios: TestScenarioRecord[];
          rawOutput: string;
          executedAt: string | null;
        };
        onTestsExecuted(data.scenarios, data.rawOutput, data.executedAt);
        setShowRawOutput(true);
      }
    } finally {
      setRunning(false);
    }
  };

  const counts = scenarios.reduce(
    (acc, s) => {
      acc[s.status] += 1;
      return acc;
    },
    { Pass: 0, Fail: 0, Unverified: 0 }
  );

  const filtered = scenarios.filter((s) =>
    statusFilter === "all" ? true : s.status === statusFilter
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0B1E44]">
            H9loop Test Scenarios (S1–S14)
          </h2>
          <p className="text-xs text-slate-500">
            Executes the real Python offline unittest suite (fake worksheets, zero network).
            Scenarios requiring live API or Google Sheet runs stay Unverified until run locally.
          </p>
        </div>

        <button
          type="button"
          onClick={handleRunSuite}
          disabled={running}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0B1E44] hover:bg-[#142F66] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <Play className="w-3.5 h-3.5" />
          {running ? "Running Python Tests..." : "Run Offline Unit Suite"}
        </button>
      </div>

      {/* Summary counts + Filter */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-6 text-xs bg-white border border-slate-200 rounded-lg px-5 py-3">
          <div>
            <span className="text-slate-500">Pass: </span>
            <span className="font-mono font-semibold text-emerald-700 tabular-nums">
              {counts.Pass}
            </span>
          </div>
          <div>
            <span className="text-slate-500">Fail: </span>
            <span className="font-mono font-semibold text-red-700 tabular-nums">
              {counts.Fail}
            </span>
          </div>
          <div>
            <span className="text-slate-500">Unverified: </span>
            <span className="font-mono font-semibold text-slate-700 tabular-nums">
              {counts.Unverified}
            </span>
          </div>
          {executedAt && (
            <div className="text-slate-500 font-mono text-[11px]">
              Last run: {executedAt}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md">
          {(["all", "Pass", "Fail", "Unverified"] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                statusFilter === st
                  ? "bg-white text-[#0B1E44] shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {st === "all" ? "All (14)" : st}
            </button>
          ))}
        </div>
      </div>

      {/* 14-scenario table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">ID</th>
                <th className="text-left px-4 py-2.5 font-medium">Scenario</th>
                <th className="text-left px-4 py-2.5 font-medium">Expected Outcome</th>
                <th className="text-left px-4 py-2.5 font-medium">Verification Evidence</th>
                <th className="text-left px-4 py-2.5 font-medium">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((s) => (
                <tr key={s.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3 font-mono font-semibold text-[#0B1E44] align-top">
                    {s.id}
                  </td>
                  <td className="px-4 py-3 align-top">
                    <div className="font-semibold text-slate-900">{s.title}</div>
                    <div className="font-mono text-[11px] text-slate-500 mt-0.5">
                      {s.command}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-600 align-top max-w-xs">
                    {s.expected}
                  </td>
                  <td className="px-4 py-3 text-slate-600 align-top max-w-xs">
                    {s.details}
                  </td>
                  <td className="px-4 py-3 align-top whitespace-nowrap">
                    {s.status === "Pass" && (
                      <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        Pass
                      </span>
                    )}
                    {s.status === "Fail" && (
                      <span className="inline-flex items-center gap-1.5 font-semibold text-red-700">
                        <XCircle className="w-4 h-4" />
                        Fail
                      </span>
                    )}
                    {s.status === "Unverified" && (
                      <span className="inline-flex items-center gap-1.5 font-medium text-slate-500">
                        <HelpCircle className="w-4 h-4" />
                        Unverified
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {rawOutput && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#0B1E44]">
              Python unittest Runner Output
            </span>
            <button
              type="button"
              onClick={() => setShowRawOutput((v) => !v)}
              className="text-xs text-[#1D4ED8] hover:underline"
            >
              {showRawOutput ? "Collapse" : "Expand"}
            </button>
          </div>
          {showRawOutput && (
            <pre className="p-3 bg-slate-900 text-slate-100 rounded-md text-[11px] font-mono overflow-x-auto max-h-64">
              {rawOutput}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
