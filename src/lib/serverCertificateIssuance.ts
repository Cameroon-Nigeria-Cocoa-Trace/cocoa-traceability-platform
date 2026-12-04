import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { isAuthorizedForCertificateOperation } from "@/lib/certificateAuthorization";
import { issueTraceCertificate } from "@/services/certificateService";
import { TraceCertificate } from "@/types/traceability";

function asString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function asNumber(val: unknown, fallback = 0): number {
  return typeof val === "number" && !Number.isNaN(val) ? val : fallback;
}

/**
 * Issues a Trace Certificate for an already-approved application using Admin SDK checks.
 * If blocked solely by uncommitted uncertified capacity from unsold "available" listings
 * belonging to the applicant/cooperative on that lot, cancels those uncertified listings
 * cleanly and retries issuance.
 */
export async function issueApprovedApplicationWithFallback(
  applicationId: string,
  issuerUid: string
): Promise<TraceCertificate> {
  const cleanAppId = asString(applicationId);
  const cleanIssuerUid = asString(issuerUid);

  if (!cleanAppId || !cleanIssuerUid) {
    throw new Error("Validation Error: applicationId and issuerUid are required.");
  }

  const authorized = await isAuthorizedForCertificateOperation(cleanIssuerUid, "issue");
  if (!authorized) {
    throw new Error(
      `Authorization Error: User "${cleanIssuerUid}" is not authorized to perform certificate operation "issue".`
    );
  }

  try {
    return await issueTraceCertificate({
      applicationId: cleanAppId,
      issuedBy: cleanIssuerUid,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("Capacity Exceeded Error")) {
      throw err;
    }

    const appSnap = await firebaseAdminDb
      .collection("certificateApplications")
      .doc(cleanAppId)
      .get();
    if (!appSnap.exists) throw err;

    const appData = appSnap.data() || {};
    if (asString(appData.status).toLowerCase() !== "approved") {
      throw err;
    }

    const lotId = asString(appData.lotId);
    const requestedQty = asNumber(appData.requestedQuantityKg, 0);
    if (!lotId || requestedQty <= 0) throw err;

    const lotSnap = await firebaseAdminDb.collection("cocoaLots").doc(lotId).get();
    if (!lotSnap.exists) throw err;

    const lotData = lotSnap.data() || {};
    const currentCertifiedKg = asNumber(lotData.certifiedQuantityKg, 0);
    const lotTotalKg = asNumber(lotData.quantityKg, 0);
    if (currentCertifiedKg + requestedQty > lotTotalKg) {
      throw err;
    }

    const eligibleSellerIds = new Set(
      [
        asString(appData.applicantId),
        asString(appData.appliedBy),
        asString(appData.targetCooperativeOrgId),
        asString(lotData.farmerId),
        asString(lotData.createdBy),
      ].filter(Boolean)
    );

    const listingsSnap = await firebaseAdminDb
      .collection("marketplaceListings")
      .where("lotId", "==", lotId)
      .where("certificationType", "==", "uncertified")
      .get();

    const candidates = listingsSnap.docs.filter((d) => {
      const l = d.data() || {};
      const qtyAvail = asNumber(l.quantityAvailableKg, 0);
      const qtyInit = asNumber(l.quantityInitialKg, 0);
      return (
        l.listingStatus === "available" &&
        eligibleSellerIds.has(asString(l.sellerHolderId)) &&
        qtyAvail > 0 &&
        qtyAvail === qtyInit
      );
    });

    if (candidates.length === 0) {
      throw err;
    }

    const now = new Date().toISOString();
    for (const listingDoc of candidates) {
      await firebaseAdminDb.collection("marketplaceListings").doc(listingDoc.id).update({
        listingStatus: "cancelled",
        quantityAvailableKg: 0,
        adminCancelledReason: `Superseded by approved Origin Trace Certificate application ${cleanAppId}`,
        updatedAt: now,
      });
    }

    return await issueTraceCertificate({
      applicationId: cleanAppId,
      issuedBy: cleanIssuerUid,
    });
  }
}
