"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useFirebase } from "@/context/FirebaseContext";
import { Navbar } from "@/components/Navbar";
import { ShieldCheck, ArrowRight, LogIn } from "lucide-react";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user, loading, onboardingChecked, needsOnboarding } = useFirebase();
  const router = useRouter();
  const pathname = usePathname();

  const isDemoUser = Boolean(user?.uid?.startsWith("demo_producer_"));
  const isChecking = loading || (Boolean(user) && !isDemoUser && !onboardingChecked);
  const mustOnboard = Boolean(user && !isDemoUser && onboardingChecked && needsOnboarding);

  useEffect(() => {
    if (isChecking) return;

    if (!user) {
      const target = pathname && pathname !== "/login" ? pathname : "/dashboard";
      router.replace(`/login?redirect=${encodeURIComponent(target)}`);
      return;
    }

    if (mustOnboard) {
      router.replace("/get-started?onboarding=required");
    }
  }, [isChecking, user, mustOnboard, pathname, router]);

  if (isChecking) {
    return (
      <div className="min-h-screen bg-[#f7f8f3] text-[#10251d]">
        <Navbar />
        <main className="mx-auto flex min-h-screen max-w-xl flex-col items-center justify-center px-6 pt-24 text-center">
          <div className="h-10 w-10 animate-spin rounded-full border-3 border-[#2d6130] border-t-transparent" />
          <h2 className="mt-4 text-lg font-bold text-[#10251d]">
            Verifying Account &amp; Onboarding Status...
          </h2>
          <p className="mt-1 text-xs text-[#57655d]">
            Confirming your stakeholder role and registration details before opening your workspace.
          </p>
        </main>
      </div>
    );
  }

  if (!user) {
    const loginHref = pathname
      ? `/login?redirect=${encodeURIComponent(pathname)}`
      : "/login";

    return (
      <div className="min-h-screen bg-[#f7f8f3] text-[#10251d]">
        <Navbar />
        <main className="mx-auto flex min-h-screen max-w-lg flex-col items-center justify-center px-6 pt-24 text-center">
          <div className="w-full rounded-[32px] border border-[#dfe7d8] bg-white p-8 shadow-sm">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#0b3528] text-[#b8f58b]">
              <LogIn size={26} />
            </div>
            <h1 className="mt-4 text-2xl font-bold text-[#10251d]">Sign In Required</h1>
            <p className="mt-2 text-xs text-[#57655d]">
              Please sign in or complete onboarding to access your CocoaTrace dashboard.
            </p>
            <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-center">
              <Link
                href={loginHref}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-[#0b3528] px-6 py-3 text-xs font-bold text-white hover:bg-[#144737]"
              >
                Go to Sign In <ArrowRight size={14} />
              </Link>
              <Link
                href="/get-started"
                className="inline-flex items-center justify-center rounded-full border border-[#dfe7d8] bg-[#f7f8f3] px-6 py-3 text-xs font-bold text-[#10251d] hover:bg-[#edf2ea]"
              >
                Create Account
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (mustOnboard) {
    return (
      <div className="min-h-screen bg-[#f7f8f3] text-[#10251d]">
        <Navbar />
        <main className="mx-auto flex min-h-screen max-w-lg flex-col items-center justify-center px-6 pt-24 text-center">
          <div className="w-full rounded-[32px] border border-amber-200 bg-white p-8 shadow-sm">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
              <ShieldCheck size={28} />
            </div>
            <h1 className="mt-4 text-2xl font-bold text-[#10251d]">
              Onboarding Required
            </h1>
            <p className="mt-2 text-xs leading-relaxed text-[#57655d]">
              Your account ({user.email || user.displayName || "Authenticated User"}) must select a stakeholder role and complete the registration form before accessing any dashboard.
            </p>
            <div className="mt-6">
              <Link
                href="/get-started?onboarding=required"
                className="inline-flex items-center justify-center gap-2 rounded-full bg-[#0b3528] px-7 py-3.5 text-xs font-bold text-white shadow-sm hover:bg-[#144737]"
              >
                Select Role &amp; Complete Onboarding <ArrowRight size={14} />
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return <>{children}</>;
}
