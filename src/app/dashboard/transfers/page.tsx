/* eslint-disable react-hooks/set-state-in-effect, @typescript-eslint/no-unused-vars */
"use client";

import React, { useState, useEffect, useMemo, useCallback, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Navbar } from "@/components/Navbar";
import { DashboardWorkflowNav } from "@/components/DashboardWorkflowNav";
import { useFirebase } from "@/context/FirebaseContext";
import { createCocoaApiClient, CocoaApiError } from "@/lib/cocoaApiClient";
import {
  CertificateTransfer,
  CertificateHolding,
  SupportedTransferRoute,
  CertificateHolderType,
  TransferFeePolicy,
} from "@/types/traceability";
import {
  ArrowLeftRight,
  ShieldCheck,
  Building2,
  BadgeCheck,
  CheckCircle2,
  Clock,
  AlertCircle,
  RefreshCw,
  Search,
  Filter,
  DollarSign,
  Plus,
  X,
  ChevronRight,
  HelpCircle,
  Layers,
} from "lucide-react";

// Fee schedule matrix definitions according to business rules
const ROUTE_FEE_POLICIES: Record<
  SupportedTransferRoute,
  {
    policy: TransferFeePolicy;
    treatmentText: string;
    description: string;
    directAllowed: boolean;
  }
> = {
  "Farmer -> Cooperative": {
    policy: "EXEMPT",
    treatmentText: "Zero-Fee (Free)",
    description: "Confirmed policy: Direct cooperative aggregations are free and allowed directly from the dashboard.",
    directAllowed: true,
  },
  "Agent -> Warehouse": {
    policy: "EXEMPT",
    treatmentText: "Zero-Fee (Free)",
    description: "Confirmed policy: Delivery into licensed export warehouse is free and allowed directly from the dashboard.",
    directAllowed: true,
  },
  "Farmer -> Agent": {
    policy: "APPLIED",
    treatmentText: "Charged Fee",
    description: "Must be triggered via Marketplace negotiations (incurs configurable commercial transfer fee).",
    directAllowed: false,
  },
  "Cooperative -> Agent": {
    policy: "APPLIED",
    treatmentText: "Charged Fee",
    description: "Must be triggered via Marketplace negotiations (commercial offloading to trading agents).",
    directAllowed: false,
  },
  "Farmer -> Warehouse": {
    policy: "PENDING_BUSINESS_CONFIRMATION",
    treatmentText: "Pending Business Confirmation",
    description: "Must be triggered via Marketplace negotiations (direct terminal delivery fee treatment pending confirmation).",
    directAllowed: false,
  },
  "Cooperative -> Warehouse": {
    policy: "PENDING_BUSINESS_CONFIRMATION",
    treatmentText: "Pending Business Confirmation",
    description: "Must be triggered via Marketplace negotiations (cooperative terminal delivery fee pending confirmation).",
    directAllowed: false,
  },
};

function getDirectDestinationTypeForSource(
  sourceHolderType?: string
): CertificateHolderType | null {
  const normalized = (sourceHolderType || "").trim().toLowerCase();
  if (normalized === "farmer") return "cooperative";
  if (normalized === "agent") return "warehouse";
  return null;
}

function TransfersContent() {
  const { user, farms, userProfile, userRole, isCooperative } = useFirebase();
  const searchParams = useSearchParams();
  const preselectedSourceHoldingId = searchParams.get("sourceHoldingId");

  const apiClient = useMemo(() => {
    return createCocoaApiClient(async () => {
      if (!user) return null;
      return await user.getIdToken();
    });
  }, [user]);

  const isCooperativeUser = useMemo(() => {
    return (
      userRole === "cooperative" ||
      userProfile?.role === "cooperative" ||
      isCooperative ||
      farms.some((f) => f.cooperativeOrgId || f.cooperative)
    );
  }, [userRole, userProfile, isCooperative, farms]);

  const [selectedFarmerFilter, setSelectedFarmerFilter] = useState<string>("ALL");

  const associatedFarmers = useMemo(() => {
    const map = new Map<string, string>();
    farms.forEach((f) => {
      if (f.farmerId && f.farmerId !== user?.uid) {
        map.set(f.farmerId, f.farmerName || `Farmer ${f.farmerId.slice(-6)}`);
      }
    });
    return Array.from(map.entries()).map(([farmerId, farmerName]) => ({ farmerId, farmerName }));
  }, [farms, user]);

  const [transfers, setTransfers] = useState<CertificateTransfer[]>([]);
  const [holdings, setHoldings] = useState<CertificateHolding[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Transfer Initiation Modal State
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [sourceHoldingId, setSourceHoldingId] = useState(preselectedSourceHoldingId || "");
  const [destinationHolderId, setDestinationHolderId] = useState("");
  const [destinationHolderType, setDestinationHolderType] = useState<CertificateHolderType>("cooperative");
  const [quantityKg, setQuantityKg] = useState("");
  const [initiating, setInitiating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // Search & Filter
  const [searchQuery, setSearchQuery] = useState("");
  const [routeFilter, setRouteFilter] = useState<string>("all");

  // Load Holdings for selection in transfer modal
  const loadHoldings = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiClient.get<{
        success: boolean;
        holdings: CertificateHolding[];
      }>("/api/certificate-holdings", {
        params: { holderId: user.uid },
      });
      if (res && res.holdings) {
        setHoldings(res.holdings);
      }
    } catch {
      // Continue
    }
  }, [user, apiClient]);

  // Load Transfers
  const loadTransfers = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.get<{
        success: boolean;
        transfers: CertificateTransfer[];
      }>("/api/certificate-transfers", {
        params: { holderId: user.uid },
      });
      if (res && res.transfers) {
        setTransfers(res.transfers);
      } else {
        setTransfers([]);
      }
    } catch (err: unknown) {
      if (err instanceof CocoaApiError) {
        setError(err.message);
      } else {
        setError("Failed to load certificate transfers.");
      }
      setTransfers([]);
    } finally {
      setLoading(false);
    }
  }, [user, apiClient]);

  useEffect(() => {
    if (user) {
      loadTransfers();
      loadHoldings();
    }
  }, [user, loadTransfers, loadHoldings]);

  useEffect(() => {
    if (preselectedSourceHoldingId) {
      setSourceHoldingId(preselectedSourceHoldingId);
      setShowTransferModal(true);
    }
  }, [preselectedSourceHoldingId]);

  // Holdings eligible for direct dashboard transfer (only Farmer -> Cooperative and Agent -> Warehouse)
  const directEligibleHoldings = useMemo(() => {
    return holdings.filter(
      (h) =>
        h.availableQuantityKg > 0 &&
        getDirectDestinationTypeForSource(h.holderType) !== null
    );
  }, [holdings]);

  // Selected source holding object
  const selectedSourceHolding = useMemo(() => {
    return holdings.find((h) => h.holdingId === sourceHoldingId) || null;
  }, [holdings, sourceHoldingId]);

  const requiredDirectDestinationType = useMemo(() => {
    return getDirectDestinationTypeForSource(selectedSourceHolding?.holderType);
  }, [selectedSourceHolding]);

  // Keep destinationHolderType synchronized with the only permitted direct target role
  useEffect(() => {
    if (requiredDirectDestinationType) {
      setDestinationHolderType(requiredDirectDestinationType);
    }
  }, [requiredDirectDestinationType]);

  // Determine prospective route & fee policy
  const prospectiveRoute = useMemo(() => {
    if (!selectedSourceHolding || !destinationHolderType) return null;
    const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    const candidate = `${capitalize(selectedSourceHolding.holderType)} -> ${capitalize(destinationHolderType)}` as SupportedTransferRoute;
    return ROUTE_FEE_POLICIES[candidate] ? { routeName: candidate, ...ROUTE_FEE_POLICIES[candidate] } : null;
  }, [selectedSourceHolding, destinationHolderType]);

  // Initiate Transfer Submit Handler
  const handleInitiateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceHoldingId || !selectedSourceHolding) {
      setFormError("Please select an eligible source holding.");
      return;
    }
    const allowedDest = getDirectDestinationTypeForSource(selectedSourceHolding.holderType);
    if (!allowedDest || destinationHolderType !== allowedDest) {
      setFormError(
        'Direct dashboard transfers are only allowed for "Farmer -> Cooperative" and "Agent -> Warehouse". All other transfers must be triggered through Marketplace negotiations.'
      );
      return;
    }
    if (!destinationHolderId.trim()) {
      setFormError("Please enter the Destination Entity ID.");
      return;
    }
    const transferAmount = parseFloat(quantityKg);
    if (isNaN(transferAmount) || transferAmount <= 0) {
      setFormError("Please enter a valid transfer quantity greater than 0.");
      return;
    }
    if (transferAmount > selectedSourceHolding.availableQuantityKg) {
      setFormError(
        `Transfer quantity (${transferAmount} kg) exceeds available holding balance (${selectedSourceHolding.availableQuantityKg} kg).`
      );
      return;
    }

    setInitiating(true);
    setFormError(null);
    setFormSuccess(null);

    try {
      const payload = {
        sourceHoldingId,
        destinationHolderId: destinationHolderId.trim(),
        destinationHolderType,
        quantityKg: transferAmount,
      };

      const res = await apiClient.post<{
        success: boolean;
        transfer: CertificateTransfer;
      }>("/api/certificate-transfers", payload);

      if (res && res.success) {
        setFormSuccess(`Transfer of ${res.transfer.quantityKg} kg executed successfully!`);
        await loadTransfers();
        await loadHoldings();
        setTimeout(() => {
          setShowTransferModal(false);
          setFormSuccess(null);
          setQuantityKg("");
          setDestinationHolderId("");
        }, 1500);
      }
    } catch (err: unknown) {
      if (err instanceof CocoaApiError) {
        setFormError(err.message);
      } else {
        setFormError("Failed to execute certificate transfer.");
      }
    } finally {
      setInitiating(false);
    }
  };

  // Filtered transfers
  const filteredTransfers = useMemo(() => {
    return transfers.filter((t) => {
      if (isCooperativeUser && selectedFarmerFilter !== "ALL") {
        if (t.sourceHolderId !== selectedFarmerFilter && t.destinationHolderId !== selectedFarmerFilter) {
          return false;
        }
      }

      const matchesRoute = routeFilter === "all" || t.route === routeFilter;
      const matchesSearch =
        !searchQuery.trim() ||
        t.transferId.toLowerCase().includes(searchQuery.toLowerCase()) ||
        t.certificateNumber.toLowerCase().includes(searchQuery.toLowerCase()) ||
        t.route.toLowerCase().includes(searchQuery.toLowerCase()) ||
        t.destinationHolderId.toLowerCase().includes(searchQuery.toLowerCase());
      return matchesRoute && matchesSearch;
    });
  }, [transfers, routeFilter, searchQuery, isCooperativeUser, selectedFarmerFilter]);

  return (
    <div className="min-h-screen bg-[#f7f8f3] text-[#10251d]">
      <Navbar />

      <main className="mx-auto max-w-7xl px-4 pt-28 pb-16 sm:px-6 sm:pt-32 lg:px-8">
        <DashboardWorkflowNav currentTab="traceability-certification" />

        {isCooperativeUser && (
          <div className="mb-6 rounded-3xl border border-[#dfe7d8] bg-white p-5 shadow-sm">
            <label htmlFor="farmerFilter" className="block text-xs font-bold text-[#6f7e73] uppercase tracking-wider mb-1">
              Associated Farmer Filter
            </label>
            <select
              id="farmerFilter"
              value={selectedFarmerFilter}
              onChange={(e) => setSelectedFarmerFilter(e.target.value)}
              className="w-full sm:w-80 rounded-xl border border-[#dfe7d8] bg-[#fafcf9] p-3 text-xs font-bold text-[#10251d] outline-none focus:border-[#2d6130]"
            >
              <option value="ALL">All Associated Farmers ({associatedFarmers.length})</option>
              {associatedFarmers.map((f) => (
                <option key={f.farmerId} value={f.farmerId}>
                  {f.farmerName} ({f.farmerId.slice(-6)})
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Top Header */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between mb-8">
          <div>
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[#edf7e8] px-3 py-1 text-xs font-bold text-[#2d6130] uppercase tracking-wider">
                Traceability & Certification
              </span>
              <span className="text-xs font-semibold text-[#57655d]">
                Atomic Route Execution
              </span>
            </div>
            <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-[#10251d] sm:text-4xl">
              Cocoa Transfers
            </h1>
            <p className="mt-1 text-sm text-[#57655d]">
              Atomic supply-chain certificate transfers across the 6 verified routes with immutable fee policy snapshots.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setShowTransferModal(true);
                setFormError(null);
                setFormSuccess(null);
              }}
              className="inline-flex items-center gap-2 rounded-full bg-[#0b3528] px-5 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#07241b] cursor-pointer"
            >
              <Plus size={16} /> Execute Certificate Transfer
            </button>
            <Link
              href="/dashboard/holdings"
              className="inline-flex items-center gap-2 rounded-full border border-[#dfe7d8] bg-white px-4 py-3 text-xs font-bold text-[#10251d] shadow-2xs hover:bg-[#fafcf9]"
            >
              <Building2 size={15} /> View Holdings
            </Link>
          </div>
        </div>

        {/* Confirmed Route Fee Treatment Matrix */}
        <div className="mb-8 rounded-3xl border border-[#dfe7d8] bg-white p-5 sm:p-6 shadow-2xs">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between mb-4">
            <div className="flex items-center gap-2 text-xs font-bold text-[#6f7e73] uppercase">
              <ShieldCheck size={16} className="text-[#2d6130]" />
              <span>Supported Transfer Routes &amp; Execution Rules</span>
            </div>
            <span className="text-[11px] font-semibold text-[#2d6130]">
              Direct dashboard transfer: Farmer → Cooperative &amp; Agent → Warehouse only
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {Object.entries(ROUTE_FEE_POLICIES).map(([route, info]) => (
              <div
                key={route}
                className="rounded-2xl border border-[#edf1ea] bg-[#fafcf9] p-3.5 text-xs flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 font-bold text-[#10251d]">
                    <span>{route}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[9px] font-black uppercase ${
                          info.directAllowed
                            ? "bg-[#0b3528] text-white"
                            : "bg-slate-200 text-slate-700"
                        }`}
                      >
                        {info.directAllowed ? "DIRECT" : "NEGOTIATION ONLY"}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[9px] font-black uppercase ${
                          info.policy === "EXEMPT"
                            ? "bg-[#edf7e8] text-[#2d6130]"
                            : info.policy === "APPLIED"
                            ? "bg-amber-100 text-amber-900"
                            : "bg-blue-50 text-blue-800"
                        }`}
                      >
                        {info.policy === "EXEMPT"
                          ? "FREE (0 fee)"
                          : info.policy === "APPLIED"
                          ? "CHARGED"
                          : "PENDING"}
                      </span>
                    </div>
                  </div>
                  <p className="mt-1.5 text-[11px] text-[#57655d] leading-normal">
                    {info.description}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Toolbar & Filter */}
        <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <label className="text-xs font-bold text-[#6f7e73]">Filter Route:</label>
            <select
              value={routeFilter}
              onChange={(e) => setRouteFilter(e.target.value)}
              className="rounded-xl border border-[#dfe7d8] bg-white px-3 py-1.5 text-xs font-bold text-[#10251d] outline-none focus:border-[#2d6130] cursor-pointer"
            >
              <option value="all">All 6 Routes</option>
              {Object.keys(ROUTE_FEE_POLICIES).map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <Search
                size={15}
                className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#6f7e73]"
              />
              <input
                type="text"
                placeholder="Search transfer, cert, or recipient..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-64 rounded-xl border border-[#dfe7d8] bg-white pl-9 pr-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130]"
              />
            </div>
            <button
              type="button"
              onClick={() => loadTransfers()}
              className="p-2.5 rounded-xl border border-[#dfe7d8] bg-white text-[#57655d] hover:text-[#10251d] hover:bg-[#fafcf9] transition cursor-pointer"
              title="Refresh Transfers"
            >
              <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {/* Transfers List */}
        {loading ? (
          <div className="flex flex-col items-center justify-center py-20 bg-white rounded-3xl border border-[#dfe7d8]">
            <div className="h-8 w-8 rounded-full border-2 border-[#062d22] border-t-[#b8f58b] animate-spin" />
            <p className="mt-3 text-xs text-[#57655d] font-medium">Loading transfer records...</p>
          </div>
        ) : error ? (
          <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center text-xs text-red-800">
            <AlertCircle size={24} className="mx-auto text-red-600 mb-2" />
            <p className="font-bold text-sm">Failed to Load Transfers</p>
            <p className="mt-1 text-red-700">{error}</p>
          </div>
        ) : filteredTransfers.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-[#dfe7d8] bg-white p-12 text-center">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#edf7e8] text-[#2d6130] mb-3">
              <ArrowLeftRight size={28} />
            </div>
            <h3 className="text-base font-bold text-[#10251d]">No Transfers Recorded Yet</h3>
            <p className="mt-1 text-xs text-[#57655d] max-w-md mx-auto">
              Execute partial or full transfers of certified cocoa across registered supply chain entities. Transfers generate immutable custody units and preserve historical lineage.
            </p>
            <button
              type="button"
              onClick={() => setShowTransferModal(true)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#0b3528] px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#07241b] cursor-pointer"
            >
              <Plus size={14} /> Execute First Transfer
            </button>
          </div>
        ) : (
          <div className="overflow-hidden rounded-3xl border border-[#dfe7d8] bg-white shadow-sm">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#f7f8f3] text-[11px] font-bold uppercase text-[#6f7e73] border-b border-[#dfe7d8]">
                  <tr>
                    <th className="py-3.5 px-4 sm:px-6">Transfer ID</th>
                    <th className="py-3.5 px-4">Certificate</th>
                    <th className="py-3.5 px-4">Route</th>
                    <th className="py-3.5 px-4">Transferred Weight</th>
                    <th className="py-3.5 px-4">Fee Treatment</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-4">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#edf1ea] text-[#10251d]">
                  {filteredTransfers.map((t) => (
                    <tr key={t.transferId} className="hover:bg-[#fafcf9] transition">
                      <td className="py-3.5 px-4 sm:px-6 font-mono font-bold text-[#10251d]">
                        {t.transferId.slice(0, 16)}...
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-[#2d6130]">
                        {t.certificateNumber}
                      </td>
                      <td className="py-3.5 px-4 font-semibold text-[#10251d]">
                        {t.route}
                      </td>
                      <td className="py-3.5 px-4 font-bold">
                        {t.quantityKg.toLocaleString()} kg
                        {t.isPartialTransfer && (
                          <span className="ml-1 text-[10px] font-normal text-[#6f7e73]">
                            (partial)
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            t.feeApplied?.policyStatus === "EXEMPT"
                              ? "bg-[#edf7e8] text-[#2d6130]"
                              : t.feeApplied?.policyStatus === "APPLIED"
                              ? "bg-amber-100 text-amber-900"
                              : "bg-blue-50 text-blue-800"
                          }`}
                        >
                          {t.feeApplied?.policyStatus || "EXEMPT"}
                        </span>
                        {t.feeApplied?.calculatedAmount !== undefined && (
                          <span className="block text-[10px] text-[#57655d] mt-0.5">
                            {t.feeApplied.calculatedAmount} {t.feeApplied.currency}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="rounded-full bg-[#edf7e8] px-2.5 py-0.5 text-[10px] font-bold text-[#2d6130] uppercase">
                          {t.transferStatus}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-[#57655d]">
                        {t.completedAt || t.initiatedAt
                          ? new Date(t.completedAt || t.initiatedAt).toLocaleDateString()
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* Transfer Execution Modal */}
      {showTransferModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="w-full max-w-lg rounded-3xl border border-[#dfe7d8] bg-white p-6 sm:p-8 shadow-2xl">
            <div className="flex items-center justify-between pb-4 border-b border-[#edf1ea]">
              <div className="flex items-center gap-2.5">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#edf7e8] text-[#2d6130]">
                  <ArrowLeftRight size={22} />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-[#10251d]">
                    Execute Certificate Transfer
                  </h3>
                  <p className="text-xs text-[#57655d]">
                    Atomic partial or full transfer of certified custody
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowTransferModal(false)}
                className="p-1.5 text-[#57655d] hover:text-[#10251d] rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleInitiateTransfer} className="mt-5 space-y-4">
              {formError && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                  {formError}
                </div>
              )}
              {formSuccess && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 flex items-center gap-2">
                  <CheckCircle2 size={16} /> {formSuccess}
                </div>
              )}

              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900 leading-relaxed">
                <strong>Direct Dashboard Rule:</strong> Only <strong>Farmer → Cooperative</strong> and{" "}
                <strong>Agent → Warehouse</strong> transfers can be executed directly here. All other routes (such as Farmer → Agent, Farmer → Warehouse, Cooperative → Agent, and Cooperative → Warehouse) must be triggered via{" "}
                <Link href="/marketplace" className="underline font-bold">
                  Marketplace Negotiations
                </Link>.
              </div>

              {/* Source Holding */}
              <div>
                <label className="block text-xs font-bold text-[#6f7e73] uppercase mb-1">
                  Source Custody Unit (Farmer or Agent) <span className="text-red-500">*</span>
                </label>
                <select
                  value={sourceHoldingId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSourceHoldingId(nextId);
                    const selected = directEligibleHoldings.find((h) => h.holdingId === nextId);
                    if (selected) {
                      if (!quantityKg) {
                        setQuantityKg(String(selected.availableQuantityKg));
                      }
                      const nextDest = getDirectDestinationTypeForSource(selected.holderType);
                      if (nextDest) setDestinationHolderType(nextDest);
                    }
                  }}
                  required
                  className="w-full rounded-xl border border-[#dfe7d8] bg-[#fafcf9] px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130] cursor-pointer"
                >
                  <option value="">-- Select Eligible Farmer or Agent Holding --</option>
                  {directEligibleHoldings.map((h) => (
                    <option key={h.holdingId} value={h.holdingId}>
                      {h.certificateNumber} — Available: {h.availableQuantityKg} kg (Role: {h.holderType})
                    </option>
                  ))}
                </select>
                {directEligibleHoldings.length === 0 && (
                  <p className="mt-1.5 text-[11px] text-amber-800">
                    No active Farmer or Agent holdings eligible for direct transfer. Cooperative and Warehouse commercial transfers are executed through{" "}
                    <Link href="/marketplace" className="underline font-bold text-[#2d6130]">
                      Marketplace Negotiations
                    </Link>.
                  </p>
                )}
              </div>

              {selectedSourceHolding && !requiredDirectDestinationType && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                  Selected holding belongs to a <strong>{selectedSourceHolding.holderType}</strong>. Direct dashboard transfers are only permitted from <strong>Farmer → Cooperative</strong> or <strong>Agent → Warehouse</strong>; please list and transfer this holding via{" "}
                  <Link href="/marketplace" className="underline font-bold">
                    Marketplace Negotiations
                  </Link>.
                </div>
              )}

              {/* Destination Role */}
              <div>
                <label className="block text-xs font-bold text-[#6f7e73] uppercase mb-1">
                  Destination Entity Role <span className="text-red-500">*</span>
                </label>
                <select
                  value={requiredDirectDestinationType || destinationHolderType}
                  onChange={(e) => setDestinationHolderType(e.target.value as CertificateHolderType)}
                  disabled={Boolean(requiredDirectDestinationType)}
                  className="w-full rounded-xl border border-[#dfe7d8] bg-[#fafcf9] px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130] cursor-pointer disabled:opacity-80"
                >
                  {requiredDirectDestinationType === "cooperative" ? (
                    <option value="cooperative">Cooperative Organization (Farmer → Cooperative)</option>
                  ) : requiredDirectDestinationType === "warehouse" ? (
                    <option value="warehouse">Terminal Export Warehouse (Agent → Warehouse)</option>
                  ) : (
                    <>
                      <option value="cooperative">Cooperative Organization (Farmer → Cooperative)</option>
                      <option value="warehouse">Terminal Export Warehouse (Agent → Warehouse)</option>
                    </>
                  )}
                </select>
              </div>

              {/* Destination Entity ID */}
              <div>
                <label className="block text-xs font-bold text-[#6f7e73] uppercase mb-1">
                  Destination Entity ID / UID <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. coop_mamfe_01 or verified Agent UID"
                  value={destinationHolderId}
                  onChange={(e) => setDestinationHolderId(e.target.value)}
                  required
                  className="w-full rounded-xl border border-[#dfe7d8] bg-[#fafcf9] px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130]"
                />
              </div>

              {/* Quantity */}
              <div>
                <label className="block text-xs font-bold text-[#6f7e73] uppercase mb-1">
                  Transfer Quantity (kg) <span className="text-red-500">*</span>
                </label>
                <input
                  type="number"
                  step="any"
                  placeholder="e.g. 250"
                  value={quantityKg}
                  onChange={(e) => setQuantityKg(e.target.value)}
                  required
                  className="w-full rounded-xl border border-[#dfe7d8] bg-[#fafcf9] px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130]"
                />
                {selectedSourceHolding && (
                  <p className="mt-1 text-[11px] text-[#6f7e73]">
                    Max available in this holding: <strong className="text-[#10251d]">{selectedSourceHolding.availableQuantityKg} kg</strong>
                  </p>
                )}
              </div>

              {/* Route & Fee Policy Card */}
              {prospectiveRoute && (
                <div className="rounded-xl border border-[#dfe7d8] bg-[#fafcf9] p-3.5 text-xs">
                  <div className="flex items-center justify-between font-bold">
                    <span className="text-[#10251d]">Detected Route: {prospectiveRoute.routeName}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                        prospectiveRoute.policy === "EXEMPT"
                          ? "bg-[#edf7e8] text-[#2d6130]"
                          : prospectiveRoute.policy === "APPLIED"
                          ? "bg-amber-100 text-amber-900"
                          : "bg-blue-50 text-blue-800"
                      }`}
                    >
                      {prospectiveRoute.treatmentText}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-[#57655d]">
                    {prospectiveRoute.description}
                  </p>
                </div>
              )}

              {/* Actions */}
              <div className="mt-6 flex items-center justify-end gap-3 pt-3 border-t border-[#edf1ea]">
                <button
                  type="button"
                  onClick={() => setShowTransferModal(false)}
                  className="rounded-full px-4 py-2 text-xs font-bold text-[#57655d] hover:bg-slate-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={initiating || !requiredDirectDestinationType}
                  className="rounded-full bg-[#0b3528] px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#07241b] disabled:opacity-50 cursor-pointer"
                >
                  {initiating ? "Executing..." : "Execute Transfer"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function CocoaTransfersPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#f7f8f3] flex items-center justify-center">
          <div className="h-8 w-8 rounded-full border-2 border-[#062d22] border-t-[#b8f58b] animate-spin" />
        </div>
      }
    >
      <TransfersContent />
    </Suspense>
  );
}
