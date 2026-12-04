/**
 * Certificate Applications API Route
 * Endpoint: /api/certificate-applications
 *
 * Provides a secure server-side boundary for the Frontend developer.
 * - POST: Creates an Origin Trace Certificate Application for an authenticated applicant.
 * - GET: Lists applications filtered by lotId or applicantId.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  createCertificateApplication,
  listCertificateApplicationsByLot,
  listCertificateApplicationsByApplicant,
} from "@/services/certificateService";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { isAuthorizedForCertificateOperation } from "@/lib/certificateAuthorization";
import {
  isCooperativeAuthorizedForFarmer,
  isCooperativeAuthorizedForFarm,
  getAffiliatedFarmerIds,
  getCooperativeActorInfo,
} from "@/lib/serverCooperativeAuth";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { CertificateApplication, SavedSignatureMetadata, TradePartySignature } from "@/types/traceability";
import { validateTradePartySignatureInput } from "@/lib/signatureValidation";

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

    let resolvedApplicantId = user.userId;
    if (body.applicantId && body.applicantId !== user.userId) {
      let isAuthorized = await isCooperativeAuthorizedForFarmer(user.userId, body.applicantId);
      if (!isAuthorized && typeof body.lotId === "string" && body.lotId.trim()) {
        const lotSnap = await firebaseAdminDb.collection("cocoaLots").doc(body.lotId.trim()).get();
        const farmId = lotSnap.exists ? lotSnap.data()?.farmId : undefined;
        if (typeof farmId === "string" && farmId.trim()) {
          const farmSnap = await firebaseAdminDb.collection("farms").doc(farmId.trim()).get();
          if (farmSnap.exists) {
            isAuthorized = await isCooperativeAuthorizedForFarm(user.userId, {
              ...farmSnap.data(),
              farmId: farmSnap.id,
            });
          }
        }
      }
      if (isAuthorized) {
        resolvedApplicantId = body.applicantId;
      }
    }

    const coopInfo = await getCooperativeActorInfo(user.userId);

    let validatedSignature: TradePartySignature | undefined;
    if (body.applicantSignature !== undefined && body.applicantSignature !== null) {
      validatedSignature = validateTradePartySignatureInput(body.applicantSignature);
    }

    // 3. Delegate to service
    const application = await createCertificateApplication({
      ...body,
      applicantId: resolvedApplicantId,
      appliedBy: user.userId,
      ...(coopInfo.primaryOrgId && !body.targetCooperativeOrgId
        ? { targetCooperativeOrgId: coopInfo.primaryOrgId }
        : {}),
      ...(validatedSignature ? { applicantSignature: validatedSignature } : {}),
    });

    // Persist reusable Cloudinary signature onto the authenticated user's profile
    if (validatedSignature?.signatureImageUrl && validatedSignature?.signaturePublicId) {
      const savedSignature: SavedSignatureMetadata = {
        signatureUrl: validatedSignature.signatureImageUrl,
        signaturePublicId: validatedSignature.signaturePublicId,
        signerName: validatedSignature.signerName,
        ...(validatedSignature.signerTitle ? { signerTitle: validatedSignature.signerTitle } : {}),
        updatedAt: validatedSignature.signedAt || new Date().toISOString(),
      };
      await firebaseAdminDb.collection("users").doc(user.userId).set(
        {
          savedSignature,
          updatedAt: savedSignature.updatedAt,
        },
        { merge: true }
      );
    }

    return NextResponse.json({
      success: true,
      application,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";

    // Handle relational/upstream errors with 400 Bad Request, not found with 404
    const status = message.includes("Upstream Lookup Error")
      ? 404
      : message.includes("Validation Error") ||
        message.includes("Relational Mismatch Error") ||
        message.includes("Origin Validation Error") ||
        message.includes("Quantity Validation Error")
      ? 400
      : 500;

    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

export async function GET(req: NextRequest) {
  // 1. Enforce Authentication Requirement (Application records are internal and private)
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

  try {
    const { searchParams } = new URL(req.url);
    const lotId = searchParams.get("lotId");
    const applicantId = searchParams.get("applicantId");

    const canReadInternal = await isAuthorizedForCertificateOperation(user.userId, "read_internal");

    if (applicantId && applicantId !== user.userId) {
      // Non-authorities can view their own applications or cooperative affiliated applications
      const isAffiliatedCoop = await isCooperativeAuthorizedForFarmer(user.userId, applicantId);
      if (!canReadInternal && !isAffiliatedCoop) {
        return NextResponse.json(
          { success: false, error: "Authorization Error: Cannot access another user's certificate applications." },
          { status: 403 }
        );
      }
      const applications = await listCertificateApplicationsByApplicant(applicantId);
      return NextResponse.json({ success: true, applications });
    }

    if (lotId) {
      let authorizedByLot = canReadInternal;
      if (!authorizedByLot) {
        const lotSnap = await firebaseAdminDb.collection("cocoaLots").doc(lotId).get();
        if (lotSnap.exists) {
          const lot = lotSnap.data();
          if (lot?.createdBy === user.userId || lot?.farmerId === user.userId) {
            authorizedByLot = true;
          } else if (lot?.farmerId && (await isCooperativeAuthorizedForFarmer(user.userId, String(lot.farmerId)))) {
            authorizedByLot = true;
          } else if (typeof lot?.farmId === "string" && lot.farmId) {
            const farmSnap = await firebaseAdminDb.collection("farms").doc(lot.farmId).get();
            if (farmSnap.exists) {
              const farm = farmSnap.data() || {};
              authorizedByLot = await isCooperativeAuthorizedForFarm(user.userId, {
                ...farm,
                farmId: farmSnap.id,
              });
            }
          }
        }
      }

      if (!authorizedByLot) {
        return NextResponse.json(
          { success: false, error: "Authorization Error: Authority permission required to query applications by lot." },
          { status: 403 }
        );
      }
      const applications = await listCertificateApplicationsByLot(lotId);
      return NextResponse.json({ success: true, applications });
    }

    // Default query for authenticated user (and their cooperative members)
    const coopInfo = await getCooperativeActorInfo(user.userId);
    const targetApplicants = new Set<string>([user.userId]);

    if (coopInfo.isCooperative || coopInfo.cooperativeOrgIds.length > 0) {
      const affiliatedFarmerIds = await getAffiliatedFarmerIds(user.userId);
      affiliatedFarmerIds.forEach((id) => targetApplicants.add(id));
    }

    const appMap = new Map<string, CertificateApplication>();
    const applicantList = Array.from(targetApplicants);

    const mergeDoc = (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
      const data = doc.data() as CertificateApplication;
      const appId = data.applicationId || doc.id;
      appMap.set(appId, { ...data, applicationId: appId });
    };

    for (let i = 0; i < applicantList.length; i += 10) {
      const chunk = applicantList.slice(i, i + 10);
      if (chunk.length === 0) continue;
      const snap = await firebaseAdminDb
        .collection("certificateApplications")
        .where("applicantId", "in", chunk)
        .get();
      snap.forEach(mergeDoc);
    }

    // Also include applications submitted directly by this authenticated user (e.g., cooperative submitting on behalf of farmers)
    const appliedBySnap = await firebaseAdminDb
      .collection("certificateApplications")
      .where("appliedBy", "==", user.userId)
      .get();
    appliedBySnap.forEach(mergeDoc);

    // Also check applications targeted at any of this cooperative's org IDs
    const orgIds = Array.from(new Set(coopInfo.cooperativeOrgIds.filter(Boolean)));
    for (let i = 0; i < orgIds.length; i += 10) {
      const orgChunk = orgIds.slice(i, i + 10);
      if (orgChunk.length === 0) continue;
      const targetSnap = await firebaseAdminDb
        .collection("certificateApplications")
        .where("targetCooperativeOrgId", "in", orgChunk)
        .get();
      targetSnap.forEach(mergeDoc);
    }

    const applications = Array.from(appMap.values()).sort((a, b) =>
      (b.createdAt || "").localeCompare(a.createdAt || "")
    );

    return NextResponse.json({ success: true, applications });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
