/**
 * Origin Trace Certificates API Route
 * Endpoint: /api/certificates
 *
 * Provides a secure server-side boundary for the Frontend developer.
 * - POST: Issues a Trace Certificate for an approved Certificate Application.
 * - GET: Queries certificates by lotId or certificateNumber.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  issueTraceCertificate,
  getTraceCertificateByLot,
  getTraceCertificateByNumber,
  toPublicTraceCertificate,
} from "@/services/certificateService";
import { issueApprovedApplicationWithFallback } from "@/lib/serverCertificateIssuance";
import { isAuthorizedForCertificateOperation } from "@/lib/certificateAuthorization";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import {
  getAffiliatedFarmerIds,
  getCooperativeActorInfo,
  isCooperativeAuthorizedForFarmer,
} from "@/lib/serverCooperativeAuth";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { CertificateApplication, TraceCertificate } from "@/types/traceability";

async function loadAndReconcileCertificatesForScope(params: {
  targetHolders: Set<string>;
  targetCoopOrgIds: Set<string>;
  authenticatedUserId?: string;
}): Promise<TraceCertificate[]> {
  const { targetHolders, targetCoopOrgIds, authenticatedUserId } = params;
  const certMap = new Map<string, TraceCertificate>();

  const addCertDoc = (docSnap: FirebaseFirestore.QueryDocumentSnapshot) => {
    const data = docSnap.data() as TraceCertificate;
    const certId = (data.certificateId && data.certificateId.trim()) || docSnap.id;
    certMap.set(certId, { ...data, certificateId: certId });
  };

  const holderList = Array.from(targetHolders).filter((id) => Boolean(id && id.trim()));
  const orgList = Array.from(targetCoopOrgIds).filter((id) => Boolean(id && id.trim()));

  // 1. Query certificates directly held by or originating from target holders / coop orgs
  for (let i = 0; i < holderList.length; i += 10) {
    const chunk = holderList.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const [snapHolder, snapCurrent, snapFarmer] = await Promise.all([
      firebaseAdminDb.collection("certificates").where("holderId", "in", chunk).get(),
      firebaseAdminDb.collection("certificates").where("currentHolderId", "in", chunk).get(),
      firebaseAdminDb.collection("certificates").where("farmerId", "in", chunk).get(),
    ]);
    snapHolder.forEach(addCertDoc);
    snapCurrent.forEach(addCertDoc);
    snapFarmer.forEach(addCertDoc);
  }

  for (let i = 0; i < orgList.length; i += 10) {
    const chunk = orgList.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const snapOrg = await firebaseAdminDb
      .collection("certificates")
      .where("cooperativeOrgId", "in", chunk)
      .get();
    snapOrg.forEach(addCertDoc);
  }

  // 2. Query matching certificate applications (applicant, cooperative org target, or submitted by user)
  const appMap = new Map<string, CertificateApplication>();
  const addAppDoc = (docSnap: FirebaseFirestore.QueryDocumentSnapshot) => {
    const data = docSnap.data() as CertificateApplication;
    const appId = (data.applicationId && data.applicationId.trim()) || docSnap.id;
    appMap.set(appId, { ...data, applicationId: appId });
  };

  for (let i = 0; i < holderList.length; i += 10) {
    const chunk = holderList.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const appSnap = await firebaseAdminDb
      .collection("certificateApplications")
      .where("applicantId", "in", chunk)
      .get();
    appSnap.forEach(addAppDoc);
  }

  for (let i = 0; i < orgList.length; i += 10) {
    const chunk = orgList.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const targetSnap = await firebaseAdminDb
      .collection("certificateApplications")
      .where("targetCooperativeOrgId", "in", chunk)
      .get();
    targetSnap.forEach(addAppDoc);
  }

  if (authenticatedUserId && targetHolders.has(authenticatedUserId)) {
    const appliedBySnap = await firebaseAdminDb
      .collection("certificateApplications")
      .where("appliedBy", "==", authenticatedUserId)
      .get();
    appliedBySnap.forEach(addAppDoc);
  }

  // 3. Load certificates tied to those applications (even if later transferred to an agent/warehouse)
  const appIds = Array.from(appMap.keys());
  for (let i = 0; i < appIds.length; i += 10) {
    const chunk = appIds.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const certByAppSnap = await firebaseAdminDb
      .collection("certificates")
      .where("applicationId", "in", chunk)
      .get();
    certByAppSnap.forEach(addCertDoc);
  }

  // 4. Reconcile any approved applications that do not yet have an issued certificate document
  const issuedAppIds = new Set(
    Array.from(certMap.values())
      .map((c) => (c.applicationId ? c.applicationId.trim() : ""))
      .filter(Boolean)
  );

  const callerIsAdmin = authenticatedUserId
    ? await isAuthorizedForCertificateOperation(authenticatedUserId, "issue").catch(() => false)
    : false;

  for (const app of appMap.values()) {
    const appId = app.applicationId?.trim();
    if (!appId || issuedAppIds.has(appId)) continue;
    if ((app.status || "").toLowerCase() !== "approved") continue;

    const candidateIssuer =
      (app.reviewedBy && app.reviewedBy.trim()) || (callerIsAdmin ? authenticatedUserId : "");
    if (!candidateIssuer) continue;

    try {
      const issued = await issueApprovedApplicationWithFallback(appId, candidateIssuer);
      const issuedCertId = (issued.certificateId && issued.certificateId.trim()) || "";
      if (issuedCertId) {
        certMap.set(issuedCertId, {
          ...issued,
          certificateId: issuedCertId,
          applicationId: issued.applicationId || appId,
        });
        issuedAppIds.add(appId);
      }
    } catch (reconcileError) {
      console.warn(
        `[GET /api/certificates] Could not auto-issue approved application "${appId}":`,
        reconcileError instanceof Error ? reconcileError.message : reconcileError
      );
    }
  }

  return Array.from(certMap.values()).sort((a, b) =>
    (b.issueDate || b.createdAt || "").localeCompare(a.issueDate || a.createdAt || "")
  );
}

export async function POST(req: NextRequest) {
  // 1. Enforce Authentication Requirement
  let user: AuthenticatedUser;
  try {
    user = await getAuthenticatedUser(req);
  } catch (authError: unknown) {
    const authMessage = authError instanceof Error ? authError.message : "Authentication Required";
    return NextResponse.json(
      { success: false, error: authMessage },
      { status: 401 }
    );
  }

  // 2. Parse Payload
  try {
    const body = await req.json();

    // 3. Delegate to service, binding issuedBy to authenticated UID
    const certificate = await issueTraceCertificate({
      ...body,
      issuedBy: user.userId,
    });

    return NextResponse.json({
      success: true,
      certificate,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";

    const status = message.includes("Authorization Error")
      ? 403
      : message.includes("not exist")
      ? 404
      : message.includes("Issuance Error") ||
        message.includes("Quantity Error") ||
        message.includes("Capacity Exceeded Error")
      ? 409
      : message.includes("Validation Error")
      ? 400
      : 500;

    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

export async function GET(req: NextRequest) {
  let authenticatedUser: AuthenticatedUser | null = null;
  try {
    authenticatedUser = await getAuthenticatedUser(req);
  } catch {
    // Optional for public lookup
  }

  try {
    const { searchParams } = new URL(req.url);
    const lotId = searchParams.get("lotId");
    const certificateNumber = searchParams.get("certificateNumber");
    const holderId = searchParams.get("holderId");

    if (certificateNumber) {
      const cert = await getTraceCertificateByNumber(certificateNumber);
      if (!cert) {
        return NextResponse.json({ success: false, error: "Certificate not found." }, { status: 404 });
      }
      return NextResponse.json({ success: true, certificate: toPublicTraceCertificate(cert) });
    }

    if (lotId) {
      const cert = await getTraceCertificateByLot(lotId);
      if (!cert) {
        return NextResponse.json({ success: false, error: "No certificate found for lot." }, { status: 404 });
      }
      return NextResponse.json({ success: true, certificate: toPublicTraceCertificate(cert) });
    }

    if (holderId) {
      if (authenticatedUser) {
        const isAuthorized =
          holderId === authenticatedUser.userId ||
          (await isCooperativeAuthorizedForFarmer(authenticatedUser.userId, holderId));
        if (!isAuthorized) {
          const actorInfo = await getCooperativeActorInfo(authenticatedUser.userId);
          if (!actorInfo.isAdmin && !actorInfo.cooperativeOrgIds.includes(holderId)) {
            return NextResponse.json(
              { success: false, error: "Authorization Error: Not authorized to access certificates for this holder." },
              { status: 403 }
            );
          }
        }
      }

      const targetHolders = new Set<string>([holderId]);
      const targetCoopOrgIds = new Set<string>();

      if (authenticatedUser && holderId === authenticatedUser.userId) {
        try {
          const actorInfo = await getCooperativeActorInfo(authenticatedUser.userId);
          if (actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0) {
            actorInfo.cooperativeOrgIds.forEach((id) => {
              if (id && id.trim()) {
                targetHolders.add(id.trim());
                targetCoopOrgIds.add(id.trim());
              }
            });
            const memberFarmerIds = await getAffiliatedFarmerIds(authenticatedUser.userId);
            memberFarmerIds.forEach((id) => {
              if (id && id.trim()) targetHolders.add(id.trim());
            });
          }
        } catch {
          // Non-fatal fallback
        }
      }

      const certs = await loadAndReconcileCertificatesForScope({
        targetHolders,
        targetCoopOrgIds,
        authenticatedUserId: authenticatedUser?.userId,
      });

      return NextResponse.json({
        success: true,
        certificates: certs.map(toPublicTraceCertificate),
      });
    }

    // If no params, resolve based on authenticated caller
    if (authenticatedUser) {
      const actorInfo = await getCooperativeActorInfo(authenticatedUser.userId);
      const targetHolders = new Set<string>([authenticatedUser.userId]);
      const targetCoopOrgIds = new Set<string>();

      if (actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0) {
        actorInfo.cooperativeOrgIds.forEach((id) => {
          if (id && id.trim()) {
            targetHolders.add(id.trim());
            targetCoopOrgIds.add(id.trim());
          }
        });
        const memberFarmerIds = await getAffiliatedFarmerIds(authenticatedUser.userId);
        memberFarmerIds.forEach((id) => {
          if (id && id.trim()) targetHolders.add(id.trim());
        });
      }

      const certs = await loadAndReconcileCertificatesForScope({
        targetHolders,
        targetCoopOrgIds,
        authenticatedUserId: authenticatedUser.userId,
      });

      return NextResponse.json({
        success: true,
        certificates: certs.map(toPublicTraceCertificate),
      });
    }

    return NextResponse.json(
      { success: false, error: "Query parameter 'lotId', 'certificateNumber', or 'holderId' is required." },
      { status: 400 }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
