/**
 * Seller Negotiations & Incoming Trade Requests API Route
 * Endpoint: /api/marketplace/negotiations
 *
 * Retrieves all listings where buyers have either:
 *  - Paid to unlock seller contact information, or
 *  - Submitted a "Start Trade" request from Negotiated Sellers' Other Listings (awaiting seller confirmation).
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { isFirestoreQuotaError, getFirestoreQuotaMessage } from "@/lib/firestoreError";
import {
  getAffiliatedFarmerIds,
  getCooperativeActorInfo,
} from "@/lib/serverCooperativeAuth";
import {
  MarketplaceListing,
  SellerAccessRecord,
  SellerNegotiationItem,
} from "@/types/traceability";

export async function GET(req: NextRequest) {
  let user: AuthenticatedUser;
  try {
    user = await getAuthenticatedUser(req);
  } catch (authError: unknown) {
    const authMessage =
      authError instanceof Error ? authError.message : "Authentication Required";
    return NextResponse.json(
      { success: false, error: authMessage },
      { status: 401 }
    );
  }

  try {
    const targetUid = user.userId;
    const actorInfo = await getCooperativeActorInfo(targetUid);
    const affiliatedFarmerIds =
      actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0
        ? await getAffiliatedFarmerIds(targetUid)
        : [];

    const targetSellerIds = Array.from(
      new Set<string>([targetUid, ...actorInfo.cooperativeOrgIds, ...affiliatedFarmerIds].filter(Boolean))
    );

    const sellerListingDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    const sellerAccessDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    const sellerPoDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];

    for (let i = 0; i < targetSellerIds.length; i += 10) {
      const chunk = targetSellerIds.slice(i, i + 10);
      if (chunk.length === 0) continue;

      const [
        bySellerHolderSnap,
        byCreatedBySnap,
        accessByHolderSnap,
        accessBySellerSnap,
        sellerPosSnap,
      ] = await Promise.all([
        firebaseAdminDb
          .collection("marketplaceListings")
          .where("sellerHolderId", "in", chunk)
          .get(),
        firebaseAdminDb
          .collection("marketplaceListings")
          .where("createdByUid", "in", chunk)
          .get(),
        firebaseAdminDb
          .collection("sellerAccessRecords")
          .where("sellerHolderId", "in", chunk)
          .get(),
        firebaseAdminDb
          .collection("sellerAccessRecords")
          .where("sellerId", "in", chunk)
          .get(),
        firebaseAdminDb
          .collection("purchaseOrders")
          .where("sellerId", "in", chunk)
          .get(),
      ]);

      sellerListingDocs.push(...bySellerHolderSnap.docs, ...byCreatedBySnap.docs);
      sellerAccessDocs.push(...accessByHolderSnap.docs, ...accessBySellerSnap.docs);
      sellerPoDocs.push(...sellerPosSnap.docs);
    }

    const sellerListingsMap = new Map<string, MarketplaceListing>();
    for (const d of sellerListingDocs) {
      const l = d.data() as MarketplaceListing;
      if (l?.listingId) {
        sellerListingsMap.set(l.listingId, l);
      }
    }

    // Collect access records linked to this seller or any of their listings
    const accessMap = new Map<string, SellerAccessRecord>();
    for (const d of sellerAccessDocs) {
      const r = d.data() as SellerAccessRecord;
      if (!r?.listingId) continue;
      accessMap.set(d.id, r);
    }

    // Also fetch access records by listingId for listings owned via createdByUid
    const listingIds = Array.from(sellerListingsMap.keys());
    if (listingIds.length > 0) {
      for (let i = 0; i < listingIds.length; i += 10) {
        const chunk = listingIds.slice(i, i + 10);
        const byListingSnap = await firebaseAdminDb
          .collection("sellerAccessRecords")
          .where("listingId", "in", chunk)
          .get();
        for (const d of byListingSnap.docs) {
          const r = d.data() as SellerAccessRecord;
          accessMap.set(d.id, r);
        }
      }
    }

    // Fetch any listing referenced in accessMap that wasn't already loaded (batched getAll)
    const missingListingIds = Array.from(
      new Set(
        Array.from(accessMap.values())
          .map((r) => r.listingId)
          .filter((id) => id && !sellerListingsMap.has(id))
      )
    );
    if (missingListingIds.length > 0) {
      const missingListingSnaps = await firebaseAdminDb.getAll(
        ...missingListingIds.map((id) =>
          firebaseAdminDb.collection("marketplaceListings").doc(id)
        )
      );
      for (const snap of missingListingSnaps) {
        if (snap.exists) {
          const l = snap.data() as MarketplaceListing;
          sellerListingsMap.set(l.listingId || snap.id, l);
        }
      }
    }

    // Map (listingId::buyerId) -> latest non-cancelled purchase order
    const poByListingAndBuyer = new Map<
      string,
      { poId: string; poNumber: string; status: string; createdAt: string }
    >();
    for (const d of sellerPoDocs) {
      const po = d.data() as {
        poId?: string;
        poNumber?: string;
        listingId?: string;
        buyerId?: string;
        status?: string;
        createdAt?: string;
      };
      if (
        !po.listingId ||
        !po.buyerId ||
        !po.poId ||
        po.status === "cancelled" ||
        po.status === "completed"
      ) {
        continue;
      }
      const key = `${po.listingId}::${po.buyerId}`;
      const existing = poByListingAndBuyer.get(key);
      if (!existing || (po.createdAt || "") >= existing.createdAt) {
        poByListingAndBuyer.set(key, {
          poId: po.poId,
          poNumber: po.poNumber || po.poId,
          status: po.status || "po_submitted",
          createdAt: po.createdAt || "",
        });
      }
    }

    // Batch-fetch unique buyer profiles
    const buyerIdsToFetch = Array.from(
      new Set(
        Array.from(accessMap.values())
          .map((rec) => rec.buyerUid || rec.buyerId)
          .filter((bId): bId is string => Boolean(bId && bId !== "prospective_buyer"))
      )
    );

    const buyerProfileCache = new Map<
      string,
      SellerNegotiationItem["buyerProfile"]
    >();

    if (buyerIdsToFetch.length > 0) {
      try {
        const userSnaps = await firebaseAdminDb.getAll(
          ...buyerIdsToFetch.map((bId) => firebaseAdminDb.collection("users").doc(bId))
        );
        for (const uDoc of userSnaps) {
          if (!uDoc.exists) continue;
          const u = uDoc.data() || {};
          buyerProfileCache.set(uDoc.id, {
            userId: uDoc.id,
            displayName:
              (typeof u.displayName === "string" && u.displayName) ||
              (typeof u.name === "string" && u.name) ||
              undefined,
            email: typeof u.email === "string" ? u.email : undefined,
            phone:
              (typeof u.phone === "string" && u.phone) ||
              (typeof u.phoneNumber === "string" && u.phoneNumber) ||
              undefined,
            role: typeof u.role === "string" ? u.role : undefined,
          });
        }
      } catch {
        // Non-blocking fallback
      }
    }

    const negotiations: SellerNegotiationItem[] = [];

    for (const rec of accessMap.values()) {
      const listing = sellerListingsMap.get(rec.listingId);
      if (!listing) continue;
      if (rec.accessStatus === "revoked" || rec.status === "revoked") continue;

      const bId = rec.buyerUid || rec.buyerId;
      const buyerProfile = bId ? buyerProfileCache.get(bId) : undefined;

      const linkedPo = bId
        ? poByListingAndBuyer.get(`${rec.listingId}::${bId}`)
        : undefined;

      negotiations.push({
        accessRecord: rec,
        listing,
        buyerProfile,
        purchaseOrder: linkedPo
          ? {
              poId: linkedPo.poId,
              poNumber: linkedPo.poNumber,
              status: linkedPo.status,
            }
          : undefined,
      });
    }

    // Sort: pending seller confirmation first, then active negotiations, then concluded/declined
    const priority = (item: SellerNegotiationItem): number => {
      const st = item.accessRecord.accessStatus;
      if (st === "pending_seller_confirmation") return 0;
      if (st === "active") return 1;
      if (st === "concluded_sold") return 2;
      return 3;
    };

    negotiations.sort((a, b) => {
      const p = priority(a) - priority(b);
      if (p !== 0) return p;
      const tsA =
        a.accessRecord.updatedAt ||
        a.accessRecord.createdAt ||
        a.accessRecord.accessGrantedAt ||
        "";
      const tsB =
        b.accessRecord.updatedAt ||
        b.accessRecord.createdAt ||
        b.accessRecord.accessGrantedAt ||
        "";
      return tsB.localeCompare(tsA);
    });

    return NextResponse.json({
      success: true,
      negotiations,
      count: negotiations.length,
    });
  } catch (error: unknown) {
    if (isFirestoreQuotaError(error)) {
      return NextResponse.json(
        { success: false, error: getFirestoreQuotaMessage() },
        { status: 429 }
      );
    }
    const message =
      error instanceof Error ? error.message : "Internal Server Error";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
