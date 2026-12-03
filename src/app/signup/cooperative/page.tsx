/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Navbar } from "@/components/Navbar";
import { useFirebase } from "@/context/FirebaseContext";
import { auth, db } from "@/lib/firebase";
import { doc, setDoc } from "firebase/firestore";
import { ShieldCheck, UserCheck, Lock, Building2, AlertCircle, CheckCircle2, ArrowRight } from "lucide-react";
import { CooperativeAccountType } from "@/types/cooperative";

export default function CooperativeSignupPage() {
  const router = useRouter();
  const { loginWithGoogle, user, loading: authLoading, setUserRole, refreshUserProfile, logout } = useFirebase();

  // Account Type Selection
  const [accountType, setAccountType] = useState<CooperativeAccountType>("organizational");

  // Organization Information (Organizational mode)
  const [coopName, setCoopName] = useState("");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [country, setCountry] = useState("Cameroon");
  const [region, setRegion] = useState("South-West Region");
  const [division, setDivision] = useState("Manyu Division");
  const [locality, setLocality] = useState("Mamfe Central");
  const [headquartersAddress, setHeadquartersAddress] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [contactEmail, setContactEmail] = useState("");

  // Authorized Representative / Personal User
  const [repNameInput, setRepName] = useState<string | null>(null);
  const repName = repNameInput ?? (user?.displayName || "");
  const [repRole, setRepRole] = useState<"president" | "secretary" | "treasurer" | "field_officer" | "member">("president");

  // Additional Personal Cooperative Account Info
  const [personalPhone, setPersonalPhone] = useState("");
  const [personalRegion, setPersonalRegion] = useState("South-West Region");
  const [personalDivision, setPersonalDivision] = useState("Manyu Division");
  const [personalVillage, setPersonalVillage] = useState("");
  const [nationalIdRef, setNationalIdRef] = useState("");
  const [personalBio, setPersonalBio] = useState("");

  // State
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    // Validation
    const effectiveCoopName = accountType === "personal" ? `${repName.trim()}'s Farm Group` : coopName.trim();
    if (!effectiveCoopName) {
      setError("Cooperative or Farm Group name is required.");
      return;
    }
    if (accountType === "organizational" && !registrationNumber.trim()) {
      setError("Ministry registration number is required for organizational accounts.");
      return;
    }
    if (!repName.trim()) {
      setError("Full name is required.");
      return;
    }

    const authUser = user || auth.currentUser;
    if (!authUser) {
      setError("Please connect your Google account first to complete cooperative onboarding.");
      return;
    }

    try {
      setLoading(true);

      if (typeof window !== "undefined") {
        localStorage.setItem("cocoatrace_user_role", "cooperative");
        localStorage.setItem("cocoatrace_pending_role", "cooperative");
      }

      const fullRegionString =
        accountType === "personal"
          ? `${personalVillage || "Local Community"}, ${personalDivision}, ${personalRegion}, Cameroon`
          : `${locality}, ${division}, ${region}, ${country}`;

      const phoneToSave = accountType === "personal" ? personalPhone : contactPhone;
      const orgId = `org_coop_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const now = new Date().toISOString();
      const accountEmail = authUser.email || contactEmail.trim() || `${authUser.uid}@tracetrade.cm`;

      const orgData = {
        id: orgId,
        name: effectiveCoopName,
        registrationNumber: registrationNumber.trim() || `COOP-CMR-${Date.now().toString().slice(-4)}`,
        region: fullRegionString,
        country,
        division,
        locality,
        headquartersAddress: accountType === "personal" ? `${personalVillage || "Local Community"}, ${personalRegion}` : headquartersAddress.trim(),
        contactEmail: accountEmail,
        contactPhone: phoneToSave.trim() || "+237 670 000 000",
        representativeName: repName.trim(),
        representativeRole: repRole,
        accountType,
        nationalIdRef: nationalIdRef.trim() || null,
        personalBio: personalBio.trim() || null,
        status: "active",
        createdBy: authUser.uid,
        adminId: authUser.uid,
        createdAt: now,
        updatedAt: now,
      };

      const profileData = {
        id: `coop_usr_${authUser.uid}`,
        userId: authUser.uid,
        fullName: repName.trim(),
        email: accountEmail,
        phone: phoneToSave.trim() || "+237 670 000 000",
        accountType,
        cooperativeOrgId: orgId,
        cooperativeOrgName: effectiveCoopName,
        role: accountType === "personal" ? "member" : repRole,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };

      const userData = {
        id: authUser.uid,
        displayName: repName.trim(),
        email: accountEmail,
        phone: phoneToSave.trim() || "+237 670 000 000",
        role: "cooperative",
        accountType: "cooperative",
        onboardingCompleted: true,
        cooperativeOrgId: orgId,
        cooperativeOrgName: effectiveCoopName,
        cooperativeRole: repRole,
        registrationNumber: orgData.registrationNumber,
        headquartersAddress: orgData.headquartersAddress,
        region: fullRegionString,
        country,
        createdAt: now,
        updatedAt: now,
      };

      // 2. Persist directly to Firestore using client credentials
      try {
        await setDoc(doc(db, "cooperative_organizations", orgId), orgData);
        await setDoc(doc(db, "cooperatives", orgId), orgData);
        await setDoc(doc(db, "cooperative_profiles", `coop_usr_${authUser.uid}`), profileData);
        await setDoc(doc(db, "users", authUser.uid), userData, { merge: true });
      } catch (fsErr) {
        console.warn("Client Firestore write notice:", fsErr);
      }

      // 3. Also notify server-side API proxy to sync memory store & admin
      try {
        const token = await authUser.getIdToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "x-user-uid": authUser.uid,
          Authorization: `Bearer ${token}`,
        };

        await fetch("/api/cooperative/account", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "create_organization",
            ...orgData,
          }),
        });

        await fetch("/api/cooperative/account", {
          method: "POST",
          headers,
          body: JSON.stringify(profileData),
        });
      } catch (apiErr) {
        console.warn("API proxy sync notice:", apiErr);
      }

      setUserRole("cooperative");
      if (typeof window !== "undefined") {
        localStorage.setItem("cocoatrace_user_role", "cooperative");
      }
      await refreshUserProfile();

      setSuccess("Cooperative registration completed successfully! Redirecting to cooperative workspace...");
      setTimeout(() => {
        router.push("/dashboard/cooperative");
      }, 900);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("auth/email-already-in-use")) {
        setError("This email or phone number is already registered. Please sign in instead.");
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f7f8f3] text-[#10251d]">
      <Navbar />

      <main className="mx-auto max-w-3xl px-4 pt-28 pb-20 sm:px-6 sm:pt-36 lg:px-8">
        <div className="mb-8 text-center">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#edf7e8] px-3.5 py-1 text-xs font-bold uppercase tracking-[0.2em] text-[#2d6130] border border-[#d2ecc8]">
            <ShieldCheck size={14} /> Role 4 Cooperative Onboarding
          </span>
          <h1 className="mt-4 text-3xl font-bold tracking-tight text-[#10251d] sm:text-4xl">
            Register Cooperative Account
          </h1>
          <p className="mt-2 text-sm text-[#57655d] max-w-xl mx-auto">
            Choose whether you are registering as an organizational cooperative entity or a Farm Group to activate your cooperative workspace.
          </p>
        </div>

        {error && (
          <div className="mb-6 rounded-2xl bg-red-50 p-4 text-xs text-red-800 flex items-center gap-2 border border-red-200 shadow-xs">
            <AlertCircle size={16} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {success && (
          <div className="mb-6 rounded-2xl bg-green-50 p-4 text-xs text-green-800 flex items-center gap-2 border border-green-200 shadow-xs">
            <CheckCircle2 size={16} className="shrink-0" />
            <span>{success}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-8 rounded-[32px] border border-[#dfe7d8] bg-white p-6 sm:p-10 shadow-sm">
          {/* Account Type Selector */}
          <div>
            <label className="block text-sm font-bold text-[#10251d] mb-2">Select Account Type</label>
            <div className="grid grid-cols-2 gap-4">
              <button
                type="button"
                onClick={() => setAccountType("organizational")}
                className={`flex flex-col items-start p-4 rounded-2xl border transition cursor-pointer ${
                  accountType === "organizational"
                    ? "border-[#2d6130] bg-[#edf7e8] ring-2 ring-[#2d6130]"
                    : "border-[#dfe7d8] bg-[#fbfcf9] hover:border-gray-400"
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-[#10251d] text-sm">
                  <Building2 size={16} className="text-[#2d6130]" /> Organizational
                </div>
                <p className="mt-1 text-xs text-[#57655d] text-left">
                  Register as an official cooperative society with Ministry registration number.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setAccountType("personal")}
                className={`flex flex-col items-start p-4 rounded-2xl border transition cursor-pointer ${
                  accountType === "personal"
                    ? "border-[#2d6130] bg-[#edf7e8] ring-2 ring-[#2d6130]"
                    : "border-[#dfe7d8] bg-[#fbfcf9] hover:border-gray-400"
                }`}
              >
                <div className="flex items-center gap-2 font-bold text-[#10251d] text-sm">
                  <UserCheck size={16} className="text-[#2d6130]" /> Farm Groups
                </div>
                <p className="mt-1 text-xs text-[#57655d] text-left">
                  Register as an independent cooperative member, producer union, or local farm group.
                </p>
              </button>
            </div>
          </div>

          {/* Section 1: Organization Information (Shown if Organizational) */}
          {accountType === "organizational" && (
            <div className="p-5 rounded-2xl border border-[#edf1ea] bg-[#fafcf9] space-y-4">
              <div className="flex items-center gap-2 border-b border-[#edf1ea] pb-3 mb-2">
                <Building2 size={18} className="text-[#2d6130]" />
                <h2 className="text-base font-bold text-[#10251d]">Cooperative Organization Information</h2>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 text-xs">
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-[#10251d] mb-1">
                    Official Cooperative Name <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required={accountType === "organizational"}
                    placeholder="e.g. Manyu Allied Cocoa Farmers Multi-Purpose Cooperative"
                    value={coopName}
                    onChange={(e) => setCoopName(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">
                    Ministry Registration Number <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required={accountType === "organizational"}
                    placeholder="e.g. COOP-CMR-SW-2026-041"
                    value={registrationNumber}
                    onChange={(e) => setRegistrationNumber(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-mono outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Country</label>
                  <input
                    type="text"
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Region / State</label>
                  <input
                    type="text"
                    placeholder="e.g. South-West Region"
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Division / District</label>
                  <input
                    type="text"
                    placeholder="e.g. Manyu Division"
                    value={division}
                    onChange={(e) => setDivision(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Town / Village / Locality</label>
                  <input
                    type="text"
                    placeholder="e.g. Mamfe Central"
                    value={locality}
                    onChange={(e) => setLocality(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Official Phone Number</label>
                  <input
                    type="text"
                    placeholder="e.g. +237 677 889 900"
                    value={contactPhone}
                    onChange={(e) => setContactPhone(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-[#10251d] mb-1">
                    Headquarters Physical Address <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required={accountType === "organizational"}
                    placeholder="e.g. Commercial Avenue, Mamfe Headquarters Hub"
                    value={headquartersAddress}
                    onChange={(e) => setHeadquartersAddress(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Section 1B: Farm Groups Details (Shown if Farm Groups) */}
          {accountType === "personal" && (
            <div className="p-5 rounded-2xl border border-[#edf1ea] bg-[#fafcf9] space-y-4">
              <div className="flex items-center gap-2 border-b border-[#edf1ea] pb-3 mb-2">
                <UserCheck size={18} className="text-[#2d6130]" />
                <h2 className="text-base font-bold text-[#10251d]">Farm Group Profile (Local Group / Independent Producer)</h2>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 text-xs">
                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">
                    Farm Group Phone Number <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required={accountType === "personal"}
                    placeholder="e.g. +237 670 112 233"
                    value={personalPhone}
                    onChange={(e) => setPersonalPhone(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Region / State</label>
                  <input
                    type="text"
                    placeholder="e.g. South-West Region"
                    value={personalRegion}
                    onChange={(e) => setPersonalRegion(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Division / District</label>
                  <input
                    type="text"
                    placeholder="e.g. Manyu Division"
                    value={personalDivision}
                    onChange={(e) => setPersonalDivision(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Village / Community <span className="text-red-500">*</span></label>
                  <input
                    type="text"
                    required={accountType === "personal"}
                    placeholder="e.g. Ekok Village"
                    value={personalVillage}
                    onChange={(e) => setPersonalVillage(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">National ID or Cadastral Reference (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. ID-CMR-991823"
                    value={nationalIdRef}
                    onChange={(e) => setNationalIdRef(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-mono outline-none focus:border-[#2d6130]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-[#10251d] mb-1">Farm Group Description / Farming Details (Optional)</label>
                  <textarea
                    rows={2}
                    placeholder="Briefly describe your cocoa farming experience and farm group..."
                    value={personalBio}
                    onChange={(e) => setPersonalBio(e.target.value)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-white p-3 text-xs font-medium outline-none focus:border-[#2d6130] resize-none"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Section 2: Authorized Representative / Farm Group Representative Name */}
          <div>
            <div className="flex items-center gap-2 border-b border-[#edf1ea] pb-3 mb-5">
              <UserCheck size={20} className="text-[#2d6130]" />
              <h2 className="text-lg font-bold text-[#10251d]">
                {accountType === "organizational" ? "Authorized Representative" : "Farm Group Representative Details"}
              </h2>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 text-xs">
              <div className="sm:col-span-2">
                <label className="block font-semibold text-[#10251d] mb-1">
                  Full Name <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Tabe Victor Ashu"
                  value={repName}
                  onChange={(e) => setRepName(e.target.value)}
                  className="w-full rounded-xl border border-[#dfe7d8] bg-[#f7f8f3] p-3 text-xs font-medium outline-none focus:border-[#2d6130]"
                />
              </div>

              {accountType === "organizational" && (
                <div>
                  <label className="block font-semibold text-[#10251d] mb-1">Position / Title</label>
                  <select
                    value={repRole}
                    onChange={(e) => setRepRole(e.target.value as any)}
                    className="w-full rounded-xl border border-[#dfe7d8] bg-[#f7f8f3] p-3 text-xs font-semibold outline-none focus:border-[#2d6130]"
                  >
                    <option value="president">President</option>
                    <option value="secretary">Secretary</option>
                    <option value="treasurer">Treasurer</option>
                    <option value="field_officer">Field Officer</option>
                    <option value="member">Member</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Section 3: Google Account Connection */}
          <div>
            <div className="flex items-center gap-2 border-b border-[#edf1ea] pb-3 mb-5">
              <Lock size={20} className="text-[#2d6130]" />
              <h2 className="text-lg font-bold text-[#10251d]">Account Verification</h2>
            </div>

            {authLoading ? (
              <div className="rounded-2xl border border-[#edf1ea] bg-[#fafcf9] p-5 text-xs text-[#57655d]">
                Verifying your signed-in account...
              </div>
            ) : user ? (
              <div className="rounded-2xl border border-[#d2ecc8] bg-[#edf7e8] p-5 text-xs text-[#1a4936]">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <p className="font-bold text-sm text-[#10251d]">Authenticated Account Linked</p>
                    <p className="mt-1">
                      Signed in as <strong>{user.displayName || user.email}</strong>
                      {user.email ? ` (${user.email})` : ""}. Your cooperative workspace will be linked directly to this account.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => logout()}
                    className="shrink-0 rounded-full border border-[#2d6130]/30 bg-white px-4 py-2 text-[11px] font-bold text-[#10251d] hover:bg-[#f7f8f3] cursor-pointer"
                  >
                    Switch Account
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-[#dfe7d8] bg-[#fafcf9] p-5 text-xs space-y-4">
                <div>
                  <p className="font-bold text-sm text-[#10251d]">Connect Your Google Account</p>
                  <p className="mt-1 text-[#57655d]">
                    Sign in with Google to anchor your cooperative registration. No separate email/phone or password setup is required.
                  </p>
                </div>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <button
                    type="button"
                    disabled={googleLoading}
                    onClick={async () => {
                      try {
                        setError(null);
                        setGoogleLoading(true);
                        await loginWithGoogle();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : "Google authentication failed.");
                      } finally {
                        setGoogleLoading(false);
                      }
                    }}
                    className="inline-flex items-center justify-center gap-2.5 rounded-2xl border border-[#dfe7d8] bg-white px-5 py-3 text-xs font-bold text-[#10251d] shadow-sm transition hover:bg-[#f7f8f3] disabled:opacity-50 cursor-pointer"
                  >
                    <svg className="h-4 w-4" viewBox="0 0 24 24">
                      <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.65v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.14z" />
                      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.33 24 12 24z" />
                      <path fill="#FBBC05" d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 10.03 0 12s.45 3.82 1.25 5.42l4.03-3.15z" />
                      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z" />
                    </svg>
                    {googleLoading ? "Connecting Google..." : "Continue with Google"}
                  </button>
                  <Link
                    href="/login?redirect=/signup/cooperative"
                    className="inline-flex items-center justify-center rounded-2xl border border-[#dfe7d8] bg-white px-4 py-3 text-xs font-semibold text-[#57655d] hover:text-[#10251d]"
                  >
                    Sign in with existing account
                  </Link>
                </div>
              </div>
            )}
          </div>

          <div className="mt-8 flex items-center justify-between border-t border-[#edf1ea] pt-6">
            <Link
              href="/get-started"
              className="inline-flex items-center gap-1.5 text-xs font-bold text-[#57655d] hover:text-[#10251d]"
            >
              ← Back to Role Selection
            </Link>

            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-full bg-[#0b3528] px-8 py-3.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#144737] disabled:opacity-50 cursor-pointer"
            >
              {loading ? "Registering..." : "Complete Registration & Enter Dashboard"} <ArrowRight size={15} />
            </button>
          </div>
        </form>
      </main>
    </div>
  );
}
