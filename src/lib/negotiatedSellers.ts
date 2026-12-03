/**
 * Negotiated & Previously Transacted Sellers Resolution Helper (Server-Side)
 *
 * Identifies sellers a buyer has previously unlocked OR completed cocoa trades /
 * purchase orders / certificate transfers with, including legacy transactions
 * completed prior to the current Purchase Order + Seller Access pipeline.
 */

import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { getCooperativeActorInfo } from "@/lib/serverCooperativeAuth";
import {
  CertificateHolding,
  CertificateTransfer,
  MarketplaceListing,
  PurchaseOrder,
  SellerAccessRecord,
  TradeRecord,
} from "@/types/traceability";

export interface ResolvedEntityAliases {
  allIds: Set<string>;
  uidIds: Set<string>;
  isOrgEntity: boolean;
}

export interface PriorSellerRelation {
  canonicalSellerId: string;
  sellerAliasIds: Set<string>;
  sellerUidIds: Set<string>;
  isOrgSeller: boolean;
  excludedListingIds: Set<string>;
  excludedSoldLotIds: Set<string>;
  excludedSoldHoldingIds: Set<string>;
  priorDealsCount: number;
  lastInteractionAt: string;
  evidenceAccessRecord: SellerAccessRecord;
}

export interface BuyerPriorRelationsResult {
  buyerEntityIds: Set<string>;
  sellerRelations: PriorSellerRelation[];
  tradeRequestByListingId: Map<string, SellerAccessRecord>;
  poByListingId: Map<string, { poId: string; poNumber: string; status: string; createdAt: string }>;
}

export function isValidPaidAccessRecord(rec: SellerAccessRecord): boolean {
  if (rec.accessStatus === "revoked" || rec.status === "revoked") {
    return false;
  }
  if (rec.accessType === "repeat_buyer_trade_request") {
    return false;
  }
  const feePaid = Number(rec.feePaid ?? 0);
  const amountPaid = Number(rec.amountPaid ?? 0);
  return (
    feePaid > 0 ||
    amountPaid > 0 ||
    Boolean(rec.paymentReference) ||
    Boolean(rec.paymentId) ||
    rec.accessType === "flutterwave_seller_info_access" ||
    rec.accessType === "off_platform_negotiation" ||
    rec.accessType === "on_platform_purchase"
  );
}

function isSettledOrCompletedTrade(trade: TradeRecord): boolean {
  if (
    trade.tradeStatus === "cancelled" ||
    trade.tradeStatus === "failed" ||
    trade.dealOutcome === "deal_fell_through"
  ) {
    return false;
  }
  return (
    trade.tradeStatus === "completed" ||
    trade.tradeStatus === "confirmed" ||
    trade.buyerConfirmed === true ||
    Boolean(trade.transferId) ||
    Boolean(trade.destHoldingId)
  );
}

function addNonEmptyString(target: Set<string>, val: unknown): void {
  if (typeof val === "string" && val.trim()) {
    target.add(val.trim());
  }
}

/**
 * Resolves all entity IDs owned/operated by a buyer Firebase UID
 * (personal UID, cooperative org IDs, agency IDs, warehouse facility IDs).
 */
export async function resolveBuyerEntityIds(buyerUid: string): Promise<Set<string>> {
  const cleanUid = buyerUid.trim();
  const ids = new Set<string>([cleanUid]);
  if (!cleanUid) return ids;

  const [coopInfo, userSnap, agentSnaps, warehouseSnap] = await Promise.all([
    getCooperativeActorInfo(cleanUid).catch(() => ({
      isCooperative: false,
      isAdmin: false,
      cooperativeOrgIds: [] as string[],
    })),
    firebaseAdminDb.collection("users").doc(cleanUid).get().catch(() => null),
    firebaseAdminDb
      .collection("agent_profiles")
      .where("userId", "==", cleanUid)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("warehouse_facilities")
      .where("managerUserId", "==", cleanUid)
      .get()
      .catch(() => null),
  ]);

  for (const cid of coopInfo.cooperativeOrgIds) {
    addNonEmptyString(ids, cid);
  }

  if (userSnap && userSnap.exists) {
    const u = userSnap.data() || {};
    const role = String(u.role || u.accountType || "").toLowerCase().trim();
    if (role !== "farmer") {
      addNonEmptyString(ids, u.cooperativeOrgId);
      addNonEmptyString(ids, u.cooperativeId);
      addNonEmptyString(ids, u.organizationId);
    }
    addNonEmptyString(ids, u.agentId);
    addNonEmptyString(ids, u.agencyId);
    addNonEmptyString(ids, u.warehouseId);
    addNonEmptyString(ids, u.facilityId);
  }

  if (agentSnaps) {
    agentSnaps.forEach((d) => {
      ids.add(d.id);
      const a = d.data() || {};
      addNonEmptyString(ids, a.agencyId);
      addNonEmptyString(ids, a.agentId);
    });
  }

  if (warehouseSnap) {
    warehouseSnap.forEach((d) => {
      ids.add(d.id);
      const w = d.data() || {};
      addNonEmptyString(ids, w.facilityId);
      addNonEmptyString(ids, w.organizationId);
    });
  }

  return ids;
}

/**
 * Resolves alias IDs for a seller entity (user UID <-> cooperativeOrgId / agencyId / facilityId)
 * while strictly avoiding treating a member farmer's cooperative affiliation as an alias of that farmer.
 */
export async function resolveSellerEntityAliases(
  sellerId: string
): Promise<ResolvedEntityAliases> {
  const cleanId = sellerId.trim();
  const allIds = new Set<string>([cleanId]);
  const uidIds = new Set<string>();
  let isOrgEntity = false;

  if (!cleanId) {
    return { allIds, uidIds, isOrgEntity };
  }

  const [
    userSnap,
    coopDocSnap,
    coopOrgDocSnap,
    coopByIdSnap,
    coopOrgByIdSnap,
    coopProfDocSnap,
    coopProfByOrgSnap,
    agentDocSnap,
    agentByAgencySnap,
    warehouseDocSnap,
  ] = await Promise.all([
    firebaseAdminDb.collection("users").doc(cleanId).get().catch(() => null),
    firebaseAdminDb.collection("cooperatives").doc(cleanId).get().catch(() => null),
    firebaseAdminDb.collection("cooperative_organizations").doc(cleanId).get().catch(() => null),
    firebaseAdminDb.collection("cooperatives").where("id", "==", cleanId).limit(3).get().catch(() => null),
    firebaseAdminDb
      .collection("cooperative_organizations")
      .where("id", "==", cleanId)
      .limit(3)
      .get()
      .catch(() => null),
    firebaseAdminDb.collection("cooperative_profiles").doc(cleanId).get().catch(() => null),
    firebaseAdminDb
      .collection("cooperative_profiles")
      .where("cooperativeOrgId", "==", cleanId)
      .limit(3)
      .get()
      .catch(() => null),
    firebaseAdminDb.collection("agent_profiles").doc(cleanId).get().catch(() => null),
    firebaseAdminDb.collection("agent_profiles").where("agencyId", "==", cleanId).limit(3).get().catch(() => null),
    firebaseAdminDb.collection("warehouse_facilities").doc(cleanId).get().catch(() => null),
  ]);

  if (userSnap && userSnap.exists) {
    uidIds.add(cleanId);
    const u = userSnap.data() || {};
    const role = String(u.role || u.accountType || "").toLowerCase().trim();
    if (role === "cooperative" || role === "agent" || role === "warehouse") {
      isOrgEntity = true;
      addNonEmptyString(allIds, u.cooperativeOrgId);
      addNonEmptyString(allIds, u.cooperativeId);
      addNonEmptyString(allIds, u.organizationId);
      addNonEmptyString(allIds, u.agencyId);
      addNonEmptyString(allIds, u.agentId);
      addNonEmptyString(allIds, u.facilityId);
      addNonEmptyString(allIds, u.warehouseId);

      // Expand cooperative actor org IDs owned by this user
      const coopInfo = await getCooperativeActorInfo(cleanId).catch(() => null);
      if (coopInfo?.isCooperative) {
        for (const oid of coopInfo.cooperativeOrgIds) {
          addNonEmptyString(allIds, oid);
        }
      }
    }
  }

  const orgDocs = [
    coopDocSnap,
    coopOrgDocSnap,
    ...(coopByIdSnap?.docs || []),
    ...(coopOrgByIdSnap?.docs || []),
  ];
  for (const d of orgDocs) {
    if (!d || !d.exists) continue;
    isOrgEntity = true;
    allIds.add(d.id);
    const data = d.data() || {};
    addNonEmptyString(allIds, data.id);
    addNonEmptyString(allIds, data.cooperativeOrgId);
    for (const uidField of [data.adminId, data.userId, data.createdBy]) {
      if (typeof uidField === "string" && uidField.trim()) {
        allIds.add(uidField.trim());
        uidIds.add(uidField.trim());
      }
    }
  }

  const profDocs = [coopProfDocSnap, ...(coopProfByOrgSnap?.docs || [])];
  for (const d of profDocs) {
    if (!d || !d.exists) continue;
    isOrgEntity = true;
    allIds.add(d.id);
    const data = d.data() || {};
    addNonEmptyString(allIds, data.cooperativeOrgId);
    if (typeof data.userId === "string" && data.userId.trim()) {
      allIds.add(data.userId.trim());
      uidIds.add(data.userId.trim());
    }
  }

  const agentDocs = [agentDocSnap, ...(agentByAgencySnap?.docs || [])];
  for (const d of agentDocs) {
    if (!d || !d.exists) continue;
    isOrgEntity = true;
    allIds.add(d.id);
    const data = d.data() || {};
    addNonEmptyString(allIds, data.agencyId);
    if (typeof data.userId === "string" && data.userId.trim()) {
      allIds.add(data.userId.trim());
      uidIds.add(data.userId.trim());
    }
  }

  if (warehouseDocSnap && warehouseDocSnap.exists) {
    isOrgEntity = true;
    allIds.add(warehouseDocSnap.id);
    const data = warehouseDocSnap.data() || {};
    addNonEmptyString(allIds, data.organizationId);
    if (typeof data.managerUserId === "string" && data.managerUserId.trim()) {
      allIds.add(data.managerUserId.trim());
      uidIds.add(data.managerUserId.trim());
    }
  }

  return { allIds, uidIds, isOrgEntity };
}

async function queryChunksByField(
  collectionName: string,
  fieldName: string,
  values: string[]
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (let i = 0; i < values.length; i += 10) {
    const chunk = values.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const snap = await firebaseAdminDb
      .collection(collectionName)
      .where(fieldName, "in", chunk)
      .get()
      .catch(() => null);
    if (snap) {
      docs.push(...snap.docs);
    }
  }
  return docs;
}

/**
 * Collects all prior sellers with whom the buyer has:
 * 1) Paid seller info access records
 * 2) Completed / confirmed cocoa trades
 * 3) Purchase orders (completed, in-progress, or active)
 * 4) Completed certificate transfers (where buyer is destinationHolderId or completedBy)
 * 5) Transferred certificate holdings with parentHoldingId
 */
export async function collectBuyerPriorSellerRelations(
  buyerUid: string
): Promise<BuyerPriorRelationsResult> {
  const cleanBuyerUid = buyerUid.trim();
  const buyerEntityIds = await resolveBuyerEntityIds(cleanBuyerUid);
  const buyerIdList = Array.from(buyerEntityIds);

  const [
    accessByUidDocs,
    accessByBuyerIdDocs,
    tradesByBuyerDocs,
    tradesByConfirmerDocs,
    posByBuyerDocs,
    transfersByDestDocs,
    transfersByCompletedByDocs,
    holdingsByBuyerDocs,
  ] = await Promise.all([
    queryChunksByField("sellerAccessRecords", "buyerUid", buyerIdList),
    queryChunksByField("sellerAccessRecords", "buyerId", buyerIdList),
    queryChunksByField("trades", "buyerId", buyerIdList),
    firebaseAdminDb
      .collection("trades")
      .where("confirmedByBuyerUid", "==", cleanBuyerUid)
      .get()
      .then((s) => s.docs)
      .catch(() => [] as FirebaseFirestore.QueryDocumentSnapshot[]),
    queryChunksByField("purchaseOrders", "buyerId", buyerIdList),
    queryChunksByField("certificateTransfers", "destinationHolderId", buyerIdList),
    firebaseAdminDb
      .collection("certificateTransfers")
      .where("completedBy", "==", cleanBuyerUid)
      .get()
      .then((s) => s.docs)
      .catch(() => [] as FirebaseFirestore.QueryDocumentSnapshot[]),
    queryChunksByField("certificateHoldings", "holderId", buyerIdList),
  ]);

  const tradeRequestByListingId = new Map<string, SellerAccessRecord>();
  const poByListingId = new Map<
    string,
    { poId: string; poNumber: string; status: string; createdAt: string }
  >();

  interface RawSellerBucket {
    rawSellerId: string;
    excludedListingIds: Set<string>;
    excludedSoldLotIds: Set<string>;
    excludedSoldHoldingIds: Set<string>;
    priorDealsCount: number;
    lastInteractionAt: string;
    evidenceAccessRecord?: SellerAccessRecord;
  }

  const rawSellerBuckets = new Map<string, RawSellerBucket>();
  const ensureBucket = (rawSellerId: string): RawSellerBucket | null => {
    const cleanSeller = rawSellerId.trim();
    if (!cleanSeller || buyerEntityIds.has(cleanSeller)) {
      return null;
    }
    let b = rawSellerBuckets.get(cleanSeller);
    if (!b) {
      b = {
        rawSellerId: cleanSeller,
        excludedListingIds: new Set<string>(),
        excludedSoldLotIds: new Set<string>(),
        excludedSoldHoldingIds: new Set<string>(),
        priorDealsCount: 0,
        lastInteractionAt: "",
      };
      rawSellerBuckets.set(cleanSeller, b);
    }
    return b;
  };

  const bumpTs = (bucket: RawSellerBucket, ts: string) => {
    if (ts && ts > bucket.lastInteractionAt) {
      bucket.lastInteractionAt = ts;
    }
  };

  // 1. Seller Access Records
  const seenAccessIds = new Set<string>();
  for (const d of [...accessByUidDocs, ...accessByBuyerIdDocs]) {
    if (seenAccessIds.has(d.id)) continue;
    seenAccessIds.add(d.id);

    const rec = d.data() as SellerAccessRecord;
    if (rec.accessType === "repeat_buyer_trade_request") {
      if (rec.listingId) {
        const existingReq = tradeRequestByListingId.get(rec.listingId);
        const existingTs = existingReq?.updatedAt || existingReq?.createdAt || "";
        const nextTs = rec.updatedAt || rec.createdAt || "";
        if (!existingReq || nextTs >= existingTs) {
          tradeRequestByListingId.set(rec.listingId, rec);
        }
      }
      continue;
    }

    if (!isValidPaidAccessRecord(rec)) continue;
    const sellerId = (rec.sellerHolderId || rec.sellerId || "").trim();
    const bucket = ensureBucket(sellerId);
    if (!bucket) continue;

    bucket.priorDealsCount += 1;
    if (rec.listingId) {
      bucket.excludedListingIds.add(rec.listingId);
    }
    const ts = rec.accessGrantedAt || rec.createdAt || "";
    bumpTs(bucket, ts);
    if (!bucket.evidenceAccessRecord) {
      bucket.evidenceAccessRecord = rec;
    }
  }

  // 2. Trades (including legacy direct/off-platform/on-platform trades)
  const seenTradeIds = new Set<string>();
  for (const d of [...tradesByBuyerDocs, ...tradesByConfirmerDocs]) {
    if (seenTradeIds.has(d.id)) continue;
    seenTradeIds.add(d.id);

    const trade = d.data() as TradeRecord;
    if (!isSettledOrCompletedTrade(trade)) continue;

    const sellerId = (trade.sellerHolderId || trade.sellerId || "").trim();
    const bucket = ensureBucket(sellerId);
    if (!bucket) continue;

    bucket.priorDealsCount += 1;
    if (trade.listingId && !tradeRequestByListingId.has(trade.listingId)) {
      bucket.excludedListingIds.add(trade.listingId);
    }
    if (trade.lotId) bucket.excludedSoldLotIds.add(trade.lotId);
    if (trade.sourceHoldingId) bucket.excludedSoldHoldingIds.add(trade.sourceHoldingId);

    const ts = trade.buyerConfirmedAt || trade.tradeDate || trade.updatedAt || trade.createdAt || "";
    bumpTs(bucket, ts);
    if (!bucket.evidenceAccessRecord) {
      bucket.evidenceAccessRecord = {
        accessId: `trade_${trade.tradeId || d.id}`,
        listingId: trade.listingId || "",
        lotId: trade.lotId,
        buyerId: cleanBuyerUid,
        buyerUid: cleanBuyerUid,
        sellerHolderId: sellerId,
        sellerId,
        accessType: "on_platform_purchase",
        feePaid: 0,
        currency: trade.currency || "XAF",
        accessStatus: "active",
        accessGrantedAt: ts || new Date().toISOString(),
        createdAt: trade.createdAt || ts,
      };
    }
  }

  // 3. Purchase Orders
  const seenPoIds = new Set<string>();
  for (const d of posByBuyerDocs) {
    if (seenPoIds.has(d.id)) continue;
    seenPoIds.add(d.id);

    const po = d.data() as PurchaseOrder;
    if (!po.poId || po.status === "cancelled") continue;

    if (po.listingId && po.status !== "completed") {
      const existingPo = poByListingId.get(po.listingId);
      if (!existingPo || (po.createdAt || "") >= existingPo.createdAt) {
        poByListingId.set(po.listingId, {
          poId: po.poId,
          poNumber: po.poNumber || po.poId,
          status: po.status || "po_submitted",
          createdAt: po.createdAt || "",
        });
      }
    }

    const sellerId = (po.sellerId || "").trim();
    const bucket = ensureBucket(sellerId);
    if (!bucket) continue;

    bucket.priorDealsCount += 1;
    if (
      po.listingId &&
      po.status === "completed" &&
      !tradeRequestByListingId.has(po.listingId)
    ) {
      bucket.excludedListingIds.add(po.listingId);
    }
    if (po.status === "completed") {
      if (po.lotId) bucket.excludedSoldLotIds.add(po.lotId);
      if (po.sourceHoldingId) bucket.excludedSoldHoldingIds.add(po.sourceHoldingId);
    }

    const ts = po.completedAt || po.createdAt || po.updatedAt || "";
    bumpTs(bucket, ts);
    if (!bucket.evidenceAccessRecord) {
      bucket.evidenceAccessRecord = {
        accessId: `po_${po.poId}`,
        listingId: po.listingId || "",
        lotId: po.lotId,
        buyerId: cleanBuyerUid,
        buyerUid: cleanBuyerUid,
        sellerHolderId: sellerId,
        sellerId,
        accessType: "on_platform_purchase",
        feePaid: 0,
        currency: po.currency || "XAF",
        accessStatus: "active",
        accessGrantedAt: ts || new Date().toISOString(),
        createdAt: po.createdAt || ts,
      };
    }
  }

  // 4. Certificate Transfers (cocoa successfully transferred to the buyer)
  const seenTransferIds = new Set<string>();
  const coveredSourceHoldingIds = new Set<string>();
  for (const d of [...transfersByDestDocs, ...transfersByCompletedByDocs]) {
    if (seenTransferIds.has(d.id)) continue;
    seenTransferIds.add(d.id);

    const tr = d.data() as CertificateTransfer;
    if (tr.transferStatus === "rejected" || tr.transferStatus === "cancelled") {
      continue;
    }
    if (tr.transferStatus && tr.transferStatus !== "completed") {
      continue;
    }

    const sellerId = (tr.sourceHolderId || "").trim();
    const bucket = ensureBucket(sellerId);
    if (!bucket) continue;

    bucket.priorDealsCount += 1;
    if (tr.lotId) bucket.excludedSoldLotIds.add(tr.lotId);
    if (tr.sourceHoldingId) {
      bucket.excludedSoldHoldingIds.add(tr.sourceHoldingId);
      coveredSourceHoldingIds.add(tr.sourceHoldingId);
    }

    const ts = tr.completedAt || tr.initiatedAt || "";
    bumpTs(bucket, ts);
    if (!bucket.evidenceAccessRecord) {
      bucket.evidenceAccessRecord = {
        accessId: `transfer_${tr.transferId || d.id}`,
        listingId: "",
        lotId: tr.lotId,
        buyerId: cleanBuyerUid,
        buyerUid: cleanBuyerUid,
        sellerHolderId: sellerId,
        sellerId,
        accessType: "on_platform_purchase",
        feePaid: 0,
        currency: tr.feeApplied?.currency || "XAF",
        accessStatus: "active",
        accessGrantedAt: ts || new Date().toISOString(),
        createdAt: tr.initiatedAt || ts,
      };
    }
  }

  // 5. Fallback via CertificateHoldings -> parentHoldingId (in case a legacy transfer record is missing)
  const missingParentHoldingIds = Array.from(
    new Set(
      holdingsByBuyerDocs
        .map((d) => d.data() as CertificateHolding)
        .filter(
          (h) =>
            h.parentHoldingId &&
            !coveredSourceHoldingIds.has(h.parentHoldingId)
        )
        .map((h) => h.parentHoldingId!)
    )
  );

  if (missingParentHoldingIds.length > 0) {
    const parentSnaps = await Promise.all(
      missingParentHoldingIds.map((pid) =>
        firebaseAdminDb
          .collection("certificateHoldings")
          .doc(pid)
          .get()
          .catch(() => null)
      )
    );

    for (const pSnap of parentSnaps) {
      if (!pSnap || !pSnap.exists) continue;
      const parentHolding = pSnap.data() as CertificateHolding;
      const sellerId = (parentHolding.holderId || "").trim();
      const bucket = ensureBucket(sellerId);
      if (!bucket) continue;

      bucket.priorDealsCount += 1;
      if (parentHolding.lotId) bucket.excludedSoldLotIds.add(parentHolding.lotId);
      bucket.excludedSoldHoldingIds.add(parentHolding.holdingId);

      const ts = parentHolding.updatedAt || parentHolding.createdAt || "";
      bumpTs(bucket, ts);
      if (!bucket.evidenceAccessRecord) {
        bucket.evidenceAccessRecord = {
          accessId: `holding_${parentHolding.holdingId}`,
          listingId: "",
          lotId: parentHolding.lotId,
          buyerId: cleanBuyerUid,
          buyerUid: cleanBuyerUid,
          sellerHolderId: sellerId,
          sellerId,
          accessType: "on_platform_purchase",
          feePaid: 0,
          currency: "XAF",
          accessStatus: "active",
          accessGrantedAt: ts || new Date().toISOString(),
          createdAt: ts,
        };
      }
    }
  }

  // 6. Expand seller aliases and merge buckets belonging to the same seller entity
  const rawSellerIds = Array.from(rawSellerBuckets.keys());
  const aliasEntries = await Promise.all(
    rawSellerIds.map(async (sid) => ({
      sid,
      aliases: await resolveSellerEntityAliases(sid),
    }))
  );

  const mergedRelations: PriorSellerRelation[] = [];

  for (const { sid, aliases } of aliasEntries) {
    const bucket = rawSellerBuckets.get(sid)!;

    // Skip if every alias belongs to the buyer themselves
    const hasNonBuyerAlias = Array.from(aliases.allIds).some((id) => !buyerEntityIds.has(id));
    if (!hasNonBuyerAlias) continue;

    // Check if an existing merged relation overlaps on any alias ID
    const existing = mergedRelations.find((rel) =>
      Array.from(aliases.allIds).some((id) => rel.sellerAliasIds.has(id))
    );

    if (existing) {
      aliases.allIds.forEach((id) => existing.sellerAliasIds.add(id));
      aliases.uidIds.forEach((id) => existing.sellerUidIds.add(id));
      if (aliases.isOrgEntity) existing.isOrgSeller = true;
      bucket.excludedListingIds.forEach((id) => existing.excludedListingIds.add(id));
      bucket.excludedSoldLotIds.forEach((id) => existing.excludedSoldLotIds.add(id));
      bucket.excludedSoldHoldingIds.forEach((id) => existing.excludedSoldHoldingIds.add(id));
      existing.priorDealsCount += bucket.priorDealsCount;
      if (bucket.lastInteractionAt > existing.lastInteractionAt) {
        existing.lastInteractionAt = bucket.lastInteractionAt;
      }
    } else if (bucket.evidenceAccessRecord) {
      mergedRelations.push({
        canonicalSellerId: sid,
        sellerAliasIds: new Set(aliases.allIds),
        sellerUidIds: new Set(aliases.uidIds),
        isOrgSeller: aliases.isOrgEntity,
        excludedListingIds: new Set(bucket.excludedListingIds),
        excludedSoldLotIds: new Set(bucket.excludedSoldLotIds),
        excludedSoldHoldingIds: new Set(bucket.excludedSoldHoldingIds),
        priorDealsCount: bucket.priorDealsCount,
        lastInteractionAt: bucket.lastInteractionAt,
        evidenceAccessRecord: bucket.evidenceAccessRecord,
      });
    }
  }

  return {
    buyerEntityIds,
    sellerRelations: mergedRelations,
    tradeRequestByListingId,
    poByListingId,
  };
}

/**
 * Checks whether a buyer has prior paid access OR a completed trade / PO /
 * completed certificate transfer with a specific seller (including entity aliases).
 */
export async function verifyBuyerHasPriorSellerAccess(
  buyerUid: string,
  sellerHolderId: string,
  listingId?: string
): Promise<{ hasAccess: boolean; accessRecord?: SellerAccessRecord }> {
  const cleanBuyerUid = buyerUid.trim();
  const cleanSellerId = sellerHolderId.trim();
  const cleanListingId = listingId?.trim();

  if (!cleanBuyerUid || !cleanSellerId) {
    return { hasAccess: false };
  }

  const [relations, targetSellerAliases, listingSnap] = await Promise.all([
    collectBuyerPriorSellerRelations(cleanBuyerUid),
    resolveSellerEntityAliases(cleanSellerId),
    cleanListingId
      ? firebaseAdminDb
          .collection("marketplaceListings")
          .doc(cleanListingId)
          .get()
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const listingData = listingSnap?.exists
    ? (listingSnap.data() as MarketplaceListing)
    : undefined;
  const listingCreatedByUid = listingData?.createdByUid?.trim();

  // Check exact listing paid access record first
  if (cleanListingId) {
    for (const rel of relations.sellerRelations) {
      if (
        rel.excludedListingIds.has(cleanListingId) ||
        rel.evidenceAccessRecord.listingId === cleanListingId
      ) {
        return { hasAccess: true, accessRecord: rel.evidenceAccessRecord };
      }
    }
  }

  // Check whether any prior seller relation overlaps with the target seller's aliases
  for (const rel of relations.sellerRelations) {
    const sharesSellerAlias = Array.from(targetSellerAliases.allIds).some(
      (id) => rel.sellerAliasIds.has(id) || rel.sellerUidIds.has(id)
    );
    if (sharesSellerAlias) {
      return { hasAccess: true, accessRecord: rel.evidenceAccessRecord };
    }

    // If an organization seller created this listing on behalf of an affiliated seller,
    // allow buyers who already transacted with that same organization seller.
    if (
      listingCreatedByUid &&
      rel.isOrgSeller &&
      (rel.sellerUidIds.has(listingCreatedByUid) || rel.sellerAliasIds.has(listingCreatedByUid))
    ) {
      return { hasAccess: true, accessRecord: rel.evidenceAccessRecord };
    }
  }

  return { hasAccess: false };
}
