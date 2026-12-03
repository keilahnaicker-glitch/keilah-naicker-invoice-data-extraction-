import { useEffect, useState } from "react";
import {
  BarChart3,
  ClipboardCheck,
  FileSearch,
  FlaskConical,
  Menu,
  Table2,
  X,
} from "lucide-react";
import { AccuracyDashboardView } from "./components/AccuracyDashboardView";
import { ExtractView } from "./components/ExtractView";
import { ReviewQueueView } from "./components/ReviewQueueView";
import { SheetsLedgerView } from "./components/SheetsLedgerView";
import { TestingDashboardView } from "./components/TestingDashboardView";
import type {
  SampleInvoiceItem,
  SheetLedgerState,
  TestScenarioRecord,
} from "./lib/invoiceEngine";

type NavSection =
  | "extract"
  | "review"
  | "sheets"
  | "testing"
  | "accuracy";

interface AppStatus {
  anthropicConfigured: boolean;
  sheetsConfigured: boolean;
  model: string;
  maxRetries: number;
  highValueThreshold: number;
}

const INITIAL_LEDGER: SheetLedgerState = {
  mode: "simulated_demo",
  Invoices: [],
  Line_Items: [],
  Review_Queue: [],
  Run_Log: [],
  existingKeys: [],
  orphanKeys: {},
};

export default function App() {
  const [section, setSection] = useState<NavSection>("extract");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [status, setStatus] = useState<AppStatus>({
    anthropicConfigured: false,
    sheetsConfigured: false,
    model: "claude-sonnet-4-20250514",
    maxRetries: 2,
    highValueThreshold: 50000,
  });
  const [samples, setSamples] = useState<SampleInvoiceItem[]>([]);
  const [ledger, setLedger] = useState<SheetLedgerState>(INITIAL_LEDGER);
  const [scenarios, setScenarios] = useState<TestScenarioRecord[]>([]);
  const [testRawOutput, setTestRawOutput] = useState<string>("");
  const [testExecutedAt, setTestExecutedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function loadInitial() {
      try {
        const [statusResp, samplesResp, sheetsResp, scenariosResp] =
          await Promise.all([
            fetch("/api/status"),
            fetch("/api/samples"),
            fetch("/api/sheets"),
            fetch("/api/tests/scenarios"),
          ]);

        if (!active) return;
        if (statusResp.ok) {
          setStatus((await statusResp.json()) as AppStatus);
        }
        if (samplesResp.ok) {
          const data = (await samplesResp.json()) as {
            samples: SampleInvoiceItem[];
          };
          setSamples(data.samples);
        }
        if (sheetsResp.ok) {
          setLedger((await sheetsResp.json()) as SheetLedgerState);
        }
        if (scenariosResp.ok) {
          const data = (await scenariosResp.json()) as {
            scenarios: TestScenarioRecord[];
            rawOutput: string;
            executedAt: string | null;
          };
          setScenarios(data.scenarios);
          setTestRawOutput(data.rawOutput);
          setTestExecutedAt(data.executedAt);
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadInitial();
    return () => {
      active = false;
    };
  }, []);

  const pendingReviewCount = ledger.Review_Queue.filter(
    (r) => r.status === "pending_review"
  ).length;

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: typeof FileSearch;
    count?: number;
  }> = [
    { id: "extract", label: "Extract & Validate", icon: FileSearch },
    {
      id: "review",
      label: "Human Review",
      icon: ClipboardCheck,
      count: pendingReviewCount,
    },
    {
      id: "sheets",
      label: "Google Sheets",
      icon: Table2,
      count: ledger.Invoices.length,
    },
    { id: "testing", label: "Testing Dashboard", icon: FlaskConical },
    { id: "accuracy", label: "Accuracy Dashboard", icon: BarChart3 },
  ];

  const activeTitle =
    navItems.find((n) => n.id === section)?.label ?? "Extract & Validate";

  const handleSelectNav = (id: NavSection) => {
    setSection(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Navy Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-[#0B1E44] text-white border-r border-[#081736]">
        <div className="px-6 py-5 border-b border-white/10">
          <div className="text-base font-bold tracking-tight whitespace-nowrap">
            H9loop Invoice Agent
          </div>
          <div className="text-xs text-slate-300 mt-0.5">
            Accounts Payable Pipeline
          </div>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1" aria-label="Main navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectNav(item.id)}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? "bg-white text-[#0B1E44] font-semibold"
                    : "text-slate-200 hover:bg-white/10 hover:text-white"
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {typeof item.count === "number" && (
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      active ? "text-[#0B1E44]" : "text-slate-300"
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="px-6 py-4 border-t border-white/10 text-[11px] text-slate-300 space-y-1.5">
          <div>
            Extraction:{" "}
            <span className="text-white font-medium">
              {status.anthropicConfigured ? "Live API Ready" : "Demo Mode"}
            </span>
          </div>
          <div>
            Sheets:{" "}
            <span className="text-white font-medium">
              {status.sheetsConfigured ? "Live Sheet Ready" : "Simulated Sheet"}
            </span>
          </div>
          <div className="text-slate-400">
            Python deliverables preserved in h9loop_deliverables/
          </div>
        </div>
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-50 w-64 bg-[#0B1E44] text-white flex flex-col">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <span className="text-sm font-bold">H9loop Invoice Agent</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation"
                className="p-1.5 text-slate-300 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="p-3 space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectNav(item.id)}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-md text-xs font-medium ${
                      active
                        ? "bg-white text-[#0B1E44] font-semibold"
                        : "text-slate-200 hover:bg-white/10"
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="w-4 h-4" />
                      <span>{item.label}</span>
                    </span>
                    {typeof item.count === "number" && (
                      <span className="font-mono text-[11px]">{item.count}</span>
                    )}
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Workspace */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="bg-white border-b border-slate-200 px-6 py-3.5 flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-1.5 rounded border border-slate-200 text-slate-700 hover:bg-slate-50"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-slate-500 whitespace-nowrap">H9loop</span>
              <span className="text-slate-300" aria-hidden="true">/</span>
              <h1 className="font-semibold text-[#0B1E44] truncate">
                {activeTitle}
              </h1>
            </div>
          </div>

          <div className="hidden sm:flex items-center gap-3 text-xs text-slate-600 whitespace-nowrap shrink-0">
            <span>High-value threshold: {status.highValueThreshold.toLocaleString()}</span>
            <span aria-hidden="true">·</span>
            <span>Tolerance: 0.01</span>
            <span aria-hidden="true">·</span>
            <span>Max retries: {status.maxRetries}</span>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1360px] w-full mx-auto">
          {loading ? (
            <div className="bg-white border border-slate-200 rounded-lg p-8 text-xs text-slate-500">
              Loading H9loop Invoice Agent workspace...
            </div>
          ) : (
            <>
              {section === "extract" && (
                <ExtractView
                  samples={samples}
                  ledger={ledger}
                  anthropicConfigured={status.anthropicConfigured}
                  onWriteComplete={setLedger}
                />
              )}
              {section === "review" && (
                <ReviewQueueView ledger={ledger} onLedgerUpdated={setLedger} />
              )}
              {section === "sheets" && (
                <SheetsLedgerView ledger={ledger} onLedgerUpdated={setLedger} />
              )}
              {section === "testing" && (
                <TestingDashboardView
                  scenarios={scenarios}
                  rawOutput={testRawOutput}
                  executedAt={testExecutedAt}
                  onTestsExecuted={(nextScenarios, raw, ts) => {
                    setScenarios(nextScenarios);
                    setTestRawOutput(raw);
                    setTestExecutedAt(ts);
                  }}
                />
              )}
              {section === "accuracy" && (
                <AccuracyDashboardView
                  samples={samples}
                  anthropicConfigured={status.anthropicConfigured}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
