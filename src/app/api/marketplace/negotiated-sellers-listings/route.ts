/**
 * Negotiated Sellers' Other Cocoa Listings API Route
 * Endpoint: /api/marketplace/negotiated-sellers-listings
 *
 * Returns other marketplace cocoa listings belonging to sellers with whom
 * the authenticated buyer has previously unlocked contact info OR completed
 * a cocoa trade, purchase order, or certificate transfer (including legacy
 * transactions completed before the current pipeline).
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { isFirestoreQuotaError, getFirestoreQuotaMessage } from "@/lib/firestoreError";
import { collectBuyerPriorSellerRelations } from "@/lib/negotiatedSellers";
import { MarketplaceListing } from "@/types/traceability";

export interface UnlockedSellerContact {
  sellerHolderId: string;
  sellerHolderType: string;
  contactName: string;
  phone: string;
  email: string;
  location: string;
  paidListingsCount: number;
  lastAccessGrantedAt: string;
  otherListingsCount: number;
}

export interface NegotiatedSellerOtherListing {
  listing: MarketplaceListing;
  sellerContact: {
    sellerHolderId: string;
    sellerHolderType: string;
    contactName: string;
    phone: string;
    email: string;
    location: string;
    lastAccessGrantedAt: string;
  };
  tradeRequest?: {
    accessId: string;
    status: string;
    createdAt?: string;
    sellerConfirmedAt?: string;
    declinedAt?: string;
    declineReason?: string;
  };
  purchaseOrder?: {
    poId: string;
    poNumber: string;
    status: string;
  };
}

function firstNonEmptyString(
  obj: Record<string, unknown>,
  keys: string[]
): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function buildLocationFromRecord(obj: Record<string, unknown>): string {
  const parts = [
    firstNonEmptyString(obj, ["village", "city", "town"]),
    firstNonEmptyString(obj, ["region", "state", "province"]),
  ].filter(Boolean);

  if (parts.length > 0) {
    return `${parts.join(", ")}, Cameroon`;
  }
  const direct = firstNonEmptyString(obj, ["location", "address"]);
  return direct || "";
}

async function resolveSellerContactInfo(
  sellerHolderId: string,
  sellerAliasIds: Set<string>,
  sellerUidIds: Set<string>,
  isOrgSeller: boolean,
  sampleListing?: MarketplaceListing
): Promise<{
  sellerHolderType: string;
  contactName: string;
  phone: string;
  email: string;
  location: string;
}> {
  let contactName = "";
  let phone = "";
  let email = "";
  let location = "Cameroon";
  const sellerHolderType =
    sampleListing?.sellerHolderType || (isOrgSeller ? "cooperative" : "farmer");

  const candidateIds = Array.from(
    new Set<string>([
      sellerHolderId,
      ...Array.from(sellerAliasIds),
      ...Array.from(sellerUidIds),
      ...(isOrgSeller && sampleListing?.createdByUid
        ? [sampleListing.createdByUid]
        : []),
    ].filter(Boolean))
  );

  // 1. Check farm record via sampleListing lotId or farmerId alias
  try {
    if (sampleListing?.lotId) {
      const lotSnap = await firebaseAdminDb
        .collection("cocoaLots")
        .doc(sampleListing.lotId)
        .get();
      const lotData = lotSnap.exists ? lotSnap.data() : null;
      if (lotData && typeof lotData.farmId === "string" && lotData.farmId) {
        const farmSnap = await firebaseAdminDb
          .collection("farms")
          .doc(lotData.farmId)
          .get();
        if (farmSnap.exists) {
          const farm = (farmSnap.data() || {}) as Record<string, unknown>;
          const farmerId =
            typeof farm.farmerId === "string" ? farm.farmerId.trim() : "";
          if (farmerId && sellerAliasIds.has(farmerId)) {
            contactName = firstNonEmptyString(farm, ["farmerName", "farmName"]);
            phone = firstNonEmptyString(farm, ["farmerPhone", "phone"]);
            email = firstNonEmptyString(farm, ["farmerEmail", "email"]);
            const farmLoc = buildLocationFromRecord(farm);
            if (farmLoc) location = farmLoc;
          }
        }
      }
    }

    if (!contactName && !phone && !email && candidateIds.length > 0) {
      for (let i = 0; i < candidateIds.length; i += 10) {
        const chunk = candidateIds.slice(i, i + 10);
        const farmsByFarmer = await firebaseAdminDb
          .collection("farms")
          .where("farmerId", "in", chunk)
          .limit(1)
          .get();
        if (!farmsByFarmer.empty) {
          const farm = (farmsByFarmer.docs[0].data() || {}) as Record<
            string,
            unknown
          >;
          contactName = firstNonEmptyString(farm, ["farmerName", "farmName"]);
          phone = firstNonEmptyString(farm, ["farmerPhone", "phone"]);
          email = firstNonEmptyString(farm, ["farmerEmail", "email"]);
          const farmLoc = buildLocationFromRecord(farm);
          if (farmLoc) location = farmLoc;
          break;
        }
      }
    }
  } catch {
    // Fall through to organization & user profile lookups
  }

  // 2. Check organization collections (cooperatives, agents, warehouses)
  if (!contactName || (!phone && !email) || location === "Cameroon") {
    const orgCollections = [
      "cooperatives",
      "cooperative_organizations",
      "cooperative_profiles",
      "agent_profiles",
      "warehouse_facilities",
    ];
    try {
      const snaps = await Promise.all(
        candidateIds.flatMap((cid) =>
          orgCollections.map((col) =>
            firebaseAdminDb.collection(col).doc(cid).get().catch(() => null)
          )
        )
      );
      for (const snap of snaps) {
        if (!snap || !snap.exists) continue;
        const data = (snap.data() || {}) as Record<string, unknown>;
        if (!contactName) {
          contactName = firstNonEmptyString(data, [
            "name",
            "cooperativeName",
            "organizationName",
            "agencyName",
            "facilityName",
            "displayName",
          ]);
        }
        if (!phone) {
          phone = firstNonEmptyString(data, [
            "phone",
            "phoneNumber",
            "contactPhone",
          ]);
        }
        if (!email) {
          email = firstNonEmptyString(data, ["email", "contactEmail"]);
        }
        if (location === "Cameroon") {
          const orgLoc = buildLocationFromRecord(data);
          if (orgLoc) location = orgLoc;
        }
      }
    } catch {
      // Fall through to users collection
    }
  }

  // 3. Fallback / enrich from users collection
  if (!contactName || (!phone && !email) || location === "Cameroon") {
    try {
      const userSnaps = await Promise.all(
        candidateIds.map((cid) =>
          firebaseAdminDb.collection("users").doc(cid).get().catch(() => null)
        )
      );
      for (const userSnap of userSnaps) {
        if (!userSnap || !userSnap.exists) continue;
        const u = (userSnap.data() || {}) as Record<string, unknown>;
        if (!contactName) {
          contactName = firstNonEmptyString(u, [
            "cooperativeName",
            "organizationName",
            "displayName",
            "name",
          ]);
        }
        if (!phone) {
          phone = firstNonEmptyString(u, ["phone", "phoneNumber"]);
        }
        if (!email) {
          email = firstNonEmptyString(u, ["email"]);
        }
        if (location === "Cameroon") {
          const uLoc = buildLocationFromRecord(u);
          if (uLoc) location = uLoc;
        }
      }
    } catch {
      // Ignore profile fallback errors
    }
  }

  return {
    sellerHolderType,
    contactName: contactName || `Verified Seller (${sellerHolderId.slice(-6)})`,
    phone,
    email,
    location,
  };
}

async function queryListingsByFieldChunks(
  fieldName: string,
  values: string[]
): Promise<MarketplaceListing[]> {
  const results: MarketplaceListing[] = [];
  for (let i = 0; i < values.length; i += 10) {
    const chunk = values.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const snap = await firebaseAdminDb
      .collection("marketplaceListings")
      .where(fieldName, "in", chunk)
      .get()
      .catch(() => null);
    if (snap) {
      snap.forEach((d) => {
        results.push(d.data() as MarketplaceListing);
      });
    }
  }
  return results;
}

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
    const buyerUid = user.userId;

    // 1. Collect all sellers with whom this buyer has prior paid access OR
    // completed trades / purchase orders / certificate transfers (including legacy records).
    const {
      buyerEntityIds,
      sellerRelations,
      tradeRequestByListingId,
      poByListingId,
    } = await collectBuyerPriorSellerRelations(buyerUid);

    if (sellerRelations.length === 0) {
      return NextResponse.json({
        success: true,
        unlockedSellers: [],
        otherListings: [],
        count: 0,
      });
    }

    // 2. Query marketplaceListings for each unlocked / transacted seller and collect OTHER listings
    const unlockedSellers: UnlockedSellerContact[] = [];
    const otherListings: NegotiatedSellerOtherListing[] = [];
    const seenReturnedListingIds = new Set<string>();

    for (const rel of sellerRelations) {
      const aliasList = Array.from(rel.sellerAliasIds);
      const uidList = rel.isOrgSeller ? Array.from(rel.sellerUidIds) : [];

      const [byHolderListings, byCreatorListings] = await Promise.all([
        queryListingsByFieldChunks("sellerHolderId", aliasList),
        uidList.length > 0
          ? queryListingsByFieldChunks("createdByUid", uidList)
          : Promise.resolve([] as MarketplaceListing[]),
      ]);

      const sellerListingMap = new Map<string, MarketplaceListing>();
      for (const l of [...byHolderListings, ...byCreatorListings]) {
        if (!l?.listingId) continue;
        if (l.listingStatus === "cancelled" || l.listingStatus === "expired") {
          continue;
        }
        // Exclude listings owned by the buyer themselves under any entity alias
        if (
          buyerEntityIds.has(l.sellerHolderId) ||
          (l.createdByUid && buyerEntityIds.has(l.createdByUid))
        ) {
          continue;
        }
        sellerListingMap.set(l.listingId, l);
      }

      const allSellerListings = Array.from(sellerListingMap.values());

      // Filter to OTHER listings: exclude exact listingIds already paid/completed,
      // and exclude sold listings matching already-transferred lotId/sourceHoldingId
      // unless there is an active repeat-buyer trade request or PO on that listing.
      const sellerOtherListings = allSellerListings.filter((l) => {
        if (seenReturnedListingIds.has(l.listingId)) return false;

        const hasActiveRepeatState =
          tradeRequestByListingId.has(l.listingId) ||
          poByListingId.has(l.listingId);

        if (rel.excludedListingIds.has(l.listingId) && !hasActiveRepeatState) {
          return false;
        }

        const isSoldOut =
          l.listingStatus === "sold" || (Number(l.quantityAvailableKg) || 0) <= 0;
        if (isSoldOut && !hasActiveRepeatState) {
          if (
            (l.lotId && rel.excludedSoldLotIds.has(l.lotId)) ||
            (l.sourceHoldingId && rel.excludedSoldHoldingIds.has(l.sourceHoldingId))
          ) {
            return false;
          }
        }

        return true;
      });

      const sampleListing = sellerOtherListings[0] || allSellerListings[0];
      const contact = await resolveSellerContactInfo(
        rel.canonicalSellerId,
        rel.sellerAliasIds,
        rel.sellerUidIds,
        rel.isOrgSeller,
        sampleListing
      );

      unlockedSellers.push({
        sellerHolderId: rel.canonicalSellerId,
        sellerHolderType: contact.sellerHolderType,
        contactName: contact.contactName,
        phone: contact.phone,
        email: contact.email,
        location: contact.location,
        paidListingsCount: Math.max(
          rel.excludedListingIds.size,
          rel.priorDealsCount
        ),
        lastAccessGrantedAt: rel.lastInteractionAt,
        otherListingsCount: sellerOtherListings.length,
      });

      for (const listing of sellerOtherListings) {
        seenReturnedListingIds.add(listing.listingId);
        const reqRec = tradeRequestByListingId.get(listing.listingId);
        const poRec = poByListingId.get(listing.listingId);

        otherListings.push({
          listing,
          sellerContact: {
            sellerHolderId: rel.canonicalSellerId,
            sellerHolderType: contact.sellerHolderType,
            contactName: contact.contactName,
            phone: contact.phone,
            email: contact.email,
            location: contact.location,
            lastAccessGrantedAt: rel.lastInteractionAt,
          },
          tradeRequest: reqRec
            ? {
                accessId: reqRec.accessId,
                status: reqRec.accessStatus,
                createdAt: reqRec.createdAt,
                sellerConfirmedAt: reqRec.sellerConfirmedAt,
                declinedAt: reqRec.declinedAt,
                declineReason: reqRec.declineReason,
              }
            : undefined,
          purchaseOrder: poRec
            ? {
                poId: poRec.poId,
                poNumber: poRec.poNumber,
                status: poRec.status,
              }
            : undefined,
        });
      }
    }

    // Sort: buyer's active/confirmed requests first, then pending requests, then available, then other under_negotiation, then sold
    const itemPriority = (item: NegotiatedSellerOtherListing): number => {
      if (item.tradeRequest?.status === "active" && !item.purchaseOrder) return 0;
      if (item.tradeRequest?.status === "pending_seller_confirmation") return 1;
      if (item.listing.listingStatus === "available") return 2;
      if (item.listing.listingStatus === "under_negotiation") return 3;
      return 4;
    };

    otherListings.sort((a, b) => {
      const prioDiff = itemPriority(a) - itemPriority(b);
      if (prioDiff !== 0) return prioDiff;
      return (b.listing.createdAt || "").localeCompare(a.listing.createdAt || "");
    });

    unlockedSellers.sort((a, b) =>
      (b.lastAccessGrantedAt || "").localeCompare(a.lastAccessGrantedAt || "")
    );

    return NextResponse.json({
      success: true,
      unlockedSellers,
      otherListings,
      count: otherListings.length,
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
    console.error("Failed to fetch negotiated sellers' listings:", message);
    return NextResponse.json(
      { success: false, error: "Failed to load listings from negotiated sellers." },
      { status: 500 }
    );
  }
}
