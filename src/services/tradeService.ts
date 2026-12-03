/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Trade & Commercial Purchase Service (Role 3 Domain Logic)
 * Cocoa Traceability, Certificate & Cross-Border Export Platform
 *
 * Responsibilities:
 * - Manages on-platform and off-platform cocoa trades and commercial transactions
 * - Manages 2-phase external payment workflows (MTN MoMo, Remittance)
 * - Executes idempotent single-transaction Firestore finalizations:
 *   - Updates MarketplaceListing remaining quantity and package sets
 *   - Creates immutable TradeRecord
 *   - Captures 2% platform service fee and route-specific transfer fee records
 *   - Creates PaymentRecord with unique idempotency reference
 *   - Executes low-level CertificateTransfer and provisions distinct destination CertificateHolding
 *   - Automatically grants SellerAccessRecord upon successful purchase
 * - Manages Seller Information Access fee payments and UNDER_NEGOTIATION status locking
 * - Guarantees zero nested transaction overhead and zero partial custody states
 * - Preserves historical immutability
 */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  runTransaction,
} from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "@/lib/firebase";
import {
  TradeRecord,
  TradeStatus,
  PaymentRecord,
  PaymentMechanism,
  AppliedFeeRecord,
  SellerAccessRecord,
  SellerNegotiationItem,
  MarketplaceListing,
  MarketplaceListingStatus,
  CertificateHolding,
  CertificateHolderType,
  QRCode,
} from "@/types/traceability";
import { resolveAuthenticatedUserUid } from "./productionService";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import {
  getMarketplaceListing,
} from "./marketplaceService";
import {
  getCertificateHolding,
  validateTransferRoute,
  calculateTransferFee,
  executeCertificateTransferInTransaction,
} from "./transferService";
import {
  isCooperativeAuthorizedForHolding,
  isPlatformAdmin,
} from "@/lib/serverCooperativeAuth";
import { verifyBuyerHasPriorSellerAccess, resolveBuyerEntityIds } from "@/lib/negotiatedSellers";

export function cleanData<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(cleanData) as unknown as T;
  }
  const cleaned: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val !== undefined) {
      cleaned[key] = cleanData(val);
    }
  }
  return cleaned as T;
}

export const COLLECTIONS = {
  TRADES: "trades",
  PAYMENTS: "payments",
  SELLER_ACCESS_RECORDS: "sellerAccessRecords",
  MARKETPLACE_LISTINGS: "marketplaceListings",
  CERTIFICATE_HOLDINGS: "certificateHoldings",
  CERTIFICATE_TRANSFERS: "certificateTransfers",
  QR_CODES: "qrCodes",
  CERTIFICATES: "certificates",
  COCOA_LOTS: "cocoaLots",
} as const;

export interface PurchaseIntentInput {
  listingId: string;
  buyerId?: string; // Human operator / buyer Firebase UID
  buyerHolderType?: CertificateHolderType; // Required if certified ("farmer" | "cooperative" | "agent" | "warehouse")
  requestedQuantityKg?: number; // For BULK or uncertified
  selectedQrPackageIds?: string[]; // For QR_PACKAGES mode
  currency?: string;
}

export interface PurchaseIntentResult {
  paymentReference: string;
  listingId: string;
  certificationType: "certified" | "uncertified";
  inventoryMode?: "BULK" | "QR_PACKAGES";
  quantityKg: number;
  unitPrice: number;
  tradeValue: number;
  platformFeeAmount: number; // 2% of tradeValue
  transferFeeAmount: number; // Route-specific transfer fee (if certified)
  totalPayableAmount: number;
  currency: string;
  sellerHolderId: string;
  buyerId: string;
  buyerHolderType?: CertificateHolderType;
  selectedQrPackageIds?: string[];
  expiresAt: string;
}

export interface FinalizeOnPlatformPurchaseInput {
  paymentReference: string; // Idempotency reference from PurchaseIntent
  externalTransactionReference?: string;
  paymentMethod?: PaymentMechanism;
  listingId: string;
  buyerId?: string; // Firebase UID
  buyerHolderType?: CertificateHolderType;
  purchasedQuantityKg: number;
  selectedQrPackageIds?: string[];
}

export interface PaySellerInfoAccessInput {
  listingId: string;
  buyerId?: string;
  feeAmount?: number; // Configurable access fee
  currency?: string;
  paymentMethod?: PaymentMechanism;
  externalTransactionReference?: string;
}

export interface DeclareOffPlatformSaleInput {
  tradeId?: string;
  listingId: string;
  sellerHolderId: string;
  sellerHolderType: CertificateHolderType;
  buyerId: string;
  buyerHolderType?: CertificateHolderType;
  quantityKg: number;
  negotiatedPricePerKg: number;
  currency?: string;
  notes?: string;
  actorUid?: string;
}

export interface ConcludeNegotiationInput {
  listingId: string;
  accessId?: string;
  sellerUid: string;
  dealOutcome: "sold" | "deal_fell_through";
  quantityKg?: number;
  agreedPricePerKg?: number;
  buyerId?: string;
  buyerHolderType?: CertificateHolderType;
  currency?: string;
  notes?: string;
  cancellationReason?: string;
}

export interface ConcludeNegotiationResult {
  success: boolean;
  listing: MarketplaceListing;
  trade?: TradeRecord;
  destHolding?: CertificateHolding;
  message: string;
}

/**
 * Generates a unique traceable Trade Number.
 * Format: TRD-CMR-YYYY-XXXXXX
 */
export function generateTradeNumber(): string {
  const year = new Date().getFullYear();
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `TRD-CMR-${year}-${rand}`;
}

/**
 * Creates a validated PurchaseIntent and calculates accurate commercial amounts & fees.
 */
export async function createPurchaseIntent(
  input: PurchaseIntentInput
): Promise<PurchaseIntentResult> {
  const buyerUid = resolveAuthenticatedUserUid(input.buyerId);

  if (!input.listingId || !input.listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }

  const listing = await getMarketplaceListing(input.listingId);
  if (!listing) {
    throw new Error(`Lookup Error: Marketplace listing "${input.listingId}" does not exist.`);
  }

  if (listing.listingStatus === "under_negotiation") {
    throw new Error(
      `State Error: Cannot purchase listing "${listing.listingId}" because it is currently under negotiation.`
    );
  }

  if (listing.listingStatus !== "available") {
    throw new Error(
      `State Error: Cannot purchase listing in "${listing.listingStatus}" status. Listing must be "available".`
    );
  }

  let quantityKg = 0;
  let selectedQrIds: string[] | undefined = undefined;

  if (listing.certificationType === "certified") {
    const buyerType = input.buyerHolderType || "cooperative";
    // Enforce existing supported route matrix
    validateTransferRoute(listing.sellerHolderType, buyerType);

    if (listing.inventoryMode === "QR_PACKAGES") {
      if (!input.selectedQrPackageIds || input.selectedQrPackageIds.length === 0) {
        throw new Error(
          "Validation Error: selectedQrPackageIds is mandatory for QR_PACKAGES listing purchases."
        );
      }

      const availableSet = new Set(listing.currentQrPackageIds || []);
      selectedQrIds = input.selectedQrPackageIds.map((id) => id.trim());

      for (const qid of selectedQrIds) {
        if (!availableSet.has(qid)) {
          throw new Error(
            `Package Error: QR package "${qid}" is not available in listing "${listing.listingId}".`
          );
        }
      }

      // Fetch QR package weights
      let packageSum = 0;
      for (const qid of selectedQrIds) {
        const qrSnap = await getDoc(doc(db, COLLECTIONS.QR_CODES, qid));
        if (!qrSnap.exists()) {
          throw new Error(`Package Error: QR package "${qid}" does not exist.`);
        }
        const qr = qrSnap.data() as QRCode;
        if (qr.status !== "active") {
          throw new Error(`Package Error: QR package "${qid}" is not active (${qr.status}).`);
        }
        packageSum += qr.representedQuantityKg;
      }
      quantityKg = packageSum;
    } else {
      // BULK Mode
      if (typeof input.requestedQuantityKg !== "number" || isNaN(input.requestedQuantityKg) || input.requestedQuantityKg <= 0) {
        throw new Error("Validation Error: requestedQuantityKg must be a positive number greater than 0.");
      }
      if (input.requestedQuantityKg > listing.quantityAvailableKg) {
        throw new Error(
          `Quantity Error: Requested quantity (${input.requestedQuantityKg} kg) exceeds available quantity (${listing.quantityAvailableKg} kg).`
        );
      }
      quantityKg = input.requestedQuantityKg;
    }
  } else {
    // Uncertified
    if (typeof input.requestedQuantityKg !== "number" || isNaN(input.requestedQuantityKg) || input.requestedQuantityKg <= 0) {
      throw new Error("Validation Error: requestedQuantityKg must be a positive number greater than 0.");
    }
    if (input.requestedQuantityKg > listing.quantityAvailableKg) {
      throw new Error(
        `Quantity Error: Requested quantity (${input.requestedQuantityKg} kg) exceeds available quantity (${listing.quantityAvailableKg} kg).`
      );
    }
    quantityKg = input.requestedQuantityKg;
  }

  const currency = (input.currency || listing.currency || "XAF").toUpperCase();
  const tradeValue = quantityKg * listing.pricePerKg;
  const platformFeeAmount = Math.round(tradeValue * 0.02 * 100) / 100; // 2% platform fee

  let transferFeeAmount = 0;
  if (listing.certificationType === "certified") {
    const route = validateTransferRoute(listing.sellerHolderType, input.buyerHolderType || "cooperative");
    const feeRecord = calculateTransferFee(route, quantityKg, currency, listing.sellerHolderId);
    transferFeeAmount = feeRecord.calculatedAmount;
  }

  const totalPayableAmount = tradeValue + platformFeeAmount + transferFeeAmount;
  const paymentReference = `payref_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15-minute intent window

  return {
    paymentReference,
    listingId: listing.listingId,
    certificationType: listing.certificationType,
    inventoryMode: listing.inventoryMode,
    quantityKg,
    unitPrice: listing.pricePerKg,
    tradeValue,
    platformFeeAmount,
    transferFeeAmount,
    totalPayableAmount,
    currency,
    sellerHolderId: listing.sellerHolderId,
    buyerId: buyerUid,
    buyerHolderType: input.buyerHolderType,
    selectedQrPackageIds: selectedQrIds,
    expiresAt,
  };
}

/**
 * Idempotently finalizes an on-platform purchase in a SINGLE atomic Firestore transaction context.
 * Performs listing deduction, payment recording, trade creation, fee capture,
 * certificate transfer, destination holding creation, and seller access grant.
 */
export async function verifyAndFinalizeOnPlatformPurchase(
  input: FinalizeOnPlatformPurchaseInput
): Promise<{ trade: TradeRecord; destHolding?: CertificateHolding }> {
  const buyerUid = resolveAuthenticatedUserUid(input.buyerId);

  if (!input.paymentReference || !input.paymentReference.trim()) {
    throw new Error("Validation Error: paymentReference is required for purchase finalization.");
  }
  if (!input.listingId || !input.listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }

  const cleanPayRef = input.paymentReference.trim();

  // 1. Check Idempotency before entering transaction
  const existingTradeQuery = query(
    collection(db, COLLECTIONS.TRADES),
    where("paymentReference", "==", cleanPayRef)
  );
  const existingTradeSnap = await getDocs(existingTradeQuery);
  if (!existingTradeSnap.empty) {
    const existingTrade = existingTradeSnap.docs[0].data() as TradeRecord;
    let existingDestHolding: CertificateHolding | undefined = undefined;
    if (existingTrade.destHoldingId) {
      const h = await getCertificateHolding(existingTrade.destHoldingId);
      if (h) existingDestHolding = h;
    }
    return { trade: existingTrade, destHolding: existingDestHolding };
  }

  const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, input.listingId.trim());
  const preListingSnap = await getDoc(listingRef);
  let preSourceActiveQRs: QRCode[] = [];
  if (preListingSnap.exists()) {
    const preListing = preListingSnap.data() as MarketplaceListing;
    if (preListing.certificationType === "certified" && preListing.sourceHoldingId) {
      const qrSnap = await getDocs(
        query(collection(db, COLLECTIONS.QR_CODES), where("currentHoldingId", "==", preListing.sourceHoldingId))
      );
      preSourceActiveQRs = qrSnap.docs.map((d) => d.data() as QRCode);
    }
  }

  return await runTransaction(db, async (tx) => {
    // 1. Transactional Idempotency Check
    const payRefDoc = doc(db, COLLECTIONS.PAYMENTS, `pay_${cleanPayRef}`);
    const paySnap = await tx.get(payRefDoc);
    if (paySnap.exists()) {
      const existingPay = paySnap.data() as PaymentRecord;
      if (existingPay.tradeId) {
        const tradeSnap = await tx.get(doc(db, COLLECTIONS.TRADES, existingPay.tradeId));
        if (tradeSnap.exists()) {
          const t = tradeSnap.data() as TradeRecord;
          let dh: CertificateHolding | undefined = undefined;
          if (t.destHoldingId) {
            const dhSnap = await tx.get(doc(db, COLLECTIONS.CERTIFICATE_HOLDINGS, t.destHoldingId));
            if (dhSnap.exists()) dh = dhSnap.data() as CertificateHolding;
          }
          return { trade: t, destHolding: dh };
        }
      }
    }

    // 2. Read and Validate Marketplace Listing
    const listingSnap = await tx.get(listingRef);
    if (!listingSnap.exists()) {
      throw new Error(`Purchase Error: Listing "${input.listingId}" does not exist.`);
    }
    const listing = listingSnap.data() as MarketplaceListing;

    if (listing.listingStatus === "under_negotiation") {
      throw new Error(
        `Purchase Error: Listing "${listing.listingId}" is currently under negotiation and cannot be purchased.`
      );
    }

    if (listing.listingStatus !== "available") {
      throw new Error(
        `Purchase Error: Listing "${listing.listingId}" is in "${listing.listingStatus}" status and cannot be purchased.`
      );
    }

    const now = new Date().toISOString();
    const tradeId = `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const tradeNumber = generateTradeNumber();
    const transferId = `trans_${tradeId}`;

    let updatedQrPackageIds: string[] | undefined = undefined;
    let newQuantityAvailableKg = 0;
    let newListingStatus = listing.listingStatus;

    if (listing.certificationType === "certified") {
      if (listing.inventoryMode === "QR_PACKAGES") {
        if (!input.selectedQrPackageIds || input.selectedQrPackageIds.length === 0) {
          throw new Error("Validation Error: selectedQrPackageIds is mandatory for QR_PACKAGES listings.");
        }

        const currentSet = new Set(listing.currentQrPackageIds || []);
        for (const qid of input.selectedQrPackageIds) {
          if (!currentSet.has(qid)) {
            throw new Error(
              `Package Error: QR package "${qid}" is no longer available in listing "${listing.listingId}".`
            );
          }
        }

        // Remaining packages
        const selectedSet = new Set(input.selectedQrPackageIds);
        updatedQrPackageIds = (listing.currentQrPackageIds || []).filter((id) => !selectedSet.has(id));

        // Recompute remaining weight from remaining packages
        // Fetch remaining QRs
        let remainingWeight = 0;
        for (const remId of updatedQrPackageIds) {
          const remQrSnap = await tx.get(doc(db, COLLECTIONS.QR_CODES, remId));
          if (remQrSnap.exists()) {
            remainingWeight += (remQrSnap.data() as QRCode).representedQuantityKg;
          }
        }

        newQuantityAvailableKg = remainingWeight;
        if (updatedQrPackageIds.length === 0 || newQuantityAvailableKg <= 0) {
          newListingStatus = "sold";
          newQuantityAvailableKg = 0;
        }
      } else {
        // BULK Mode
        if (input.purchasedQuantityKg > listing.quantityAvailableKg) {
          throw new Error(
            `Quantity Error: Purchased quantity (${input.purchasedQuantityKg} kg) exceeds available listing quantity (${listing.quantityAvailableKg} kg).`
          );
        }
        newQuantityAvailableKg = Math.max(0, listing.quantityAvailableKg - input.purchasedQuantityKg);
        if (newQuantityAvailableKg <= 0) {
          newListingStatus = "sold";
        }
      }
    } else {
      // Uncertified
      if (input.purchasedQuantityKg > listing.quantityAvailableKg) {
        throw new Error(
          `Quantity Error: Purchased quantity (${input.purchasedQuantityKg} kg) exceeds available listing quantity (${listing.quantityAvailableKg} kg).`
        );
      }
      newQuantityAvailableKg = Math.max(0, listing.quantityAvailableKg - input.purchasedQuantityKg);
      if (newQuantityAvailableKg <= 0) {
        newListingStatus = "sold";
      }
    }

    // 3. Update Marketplace Listing inside Transaction
    tx.update(listingRef, cleanData({
      currentQrPackageIds: updatedQrPackageIds !== undefined ? updatedQrPackageIds : listing.currentQrPackageIds,
      quantityAvailableKg: newQuantityAvailableKg,
      listingStatus: newListingStatus,
      updatedAt: now,
    }));

    // 4. Calculate Financials & Fees
    const tradeValue = input.purchasedQuantityKg * listing.pricePerKg;
    const platformFeeAmount = Math.round(tradeValue * 0.02 * 100) / 100;
    const currency = listing.currency;

    const platformFeeRecord: AppliedFeeRecord = {
      feeId: `fee_plat_${tradeId}`,
      feeType: "marketplace_platform_fee",
      payerId: buyerUid,
      ratePercentage: 2.0,
      calculatedAmount: platformFeeAmount,
      currency,
      isFeeExempt: false,
      policyStatus: "APPLIED",
      feeStatus: "paid",
      assessedAt: now,
    };

    let transferFeeRecord: AppliedFeeRecord | undefined = undefined;
    let destHoldingResult: CertificateHolding | undefined = undefined;

    // 5. If Certified: Execute Atomic Certificate Transfer
    if (listing.certificationType === "certified") {
      const sourceHoldingRef = doc(db, COLLECTIONS.CERTIFICATE_HOLDINGS, listing.sourceHoldingId!);
      const sourceHoldingSnap = await tx.get(sourceHoldingRef);
      if (!sourceHoldingSnap.exists()) {
        throw new Error(`Custody Error: Source holding "${listing.sourceHoldingId}" does not exist.`);
      }
      const sourceHolding = sourceHoldingSnap.data() as CertificateHolding;

      const buyerHolderType = input.buyerHolderType || "cooperative";
      const route = validateTransferRoute(sourceHolding.holderType, buyerHolderType);
      transferFeeRecord = calculateTransferFee(route, input.purchasedQuantityKg, currency, sourceHolding.holderId);

      const transferResult = executeCertificateTransferInTransaction({
        tx,
        transferId,
        sourceHolding,
        destinationHolderId: buyerUid,
        destinationHolderType: buyerHolderType,
        quantityKg: input.purchasedQuantityKg,
        actorUid: buyerUid,
        feeApplied: transferFeeRecord,
        route,
        transferredQrPackageIds: input.selectedQrPackageIds,
        sourceActiveQRs: preSourceActiveQRs,
        now,
      });

      destHoldingResult = transferResult.destHolding;
    }

    // 6. Record Trade Record
    const tradeRecord: TradeRecord = {
      tradeId,
      tradeNumber,
      listingId: listing.listingId,
      certificationType: listing.certificationType,
      lotId: listing.lotId,
      certificateId: listing.certificateId,
      sourceHoldingId: listing.sourceHoldingId,
      destHoldingId: destHoldingResult?.holdingId,
      sellerId: listing.sellerHolderId,
      sellerHolderId: listing.sellerHolderId,
      sellerHolderType: listing.sellerHolderType,
      buyerId: buyerUid,
      buyerHolderType: input.buyerHolderType,
      quantityKg: input.purchasedQuantityKg,
      purchasedQrPackageIds: input.selectedQrPackageIds,
      negotiatedPricePerKg: listing.pricePerKg,
      totalAmount: tradeValue,
      currency,
      paymentChannel: "on_platform",
      paymentReference: cleanPayRef,
      tradeStatus: "completed",
      platformFeeApplied: platformFeeRecord,
      transferFeeApplied: transferFeeRecord,
      transferId: listing.certificationType === "certified" ? transferId : undefined,
      tradeDate: now,
      createdAt: now,
      updatedAt: now,
    };

    const tradeRef = doc(db, COLLECTIONS.TRADES, tradeId);
    tx.set(tradeRef, cleanData(tradeRecord));

    // 7. Record Completed PaymentRecord
    const paymentRecord: PaymentRecord = {
      paymentId: `pay_${cleanPayRef}`,
      paymentReference: cleanPayRef,
      tradeId,
      listingId: listing.listingId,
      transferId: listing.certificationType === "certified" ? transferId : undefined,
      payerId: buyerUid,
      payeeId: listing.sellerHolderId,
      amount: tradeValue + platformFeeAmount + (transferFeeRecord?.calculatedAmount || 0),
      currency,
      paymentType: "marketplace_purchase",
      paymentMethod: input.paymentMethod || "mtn_momo",
      paymentStatus: "completed",
      externalTransactionReference: input.externalTransactionReference,
      paidAt: now,
      createdAt: now,
    };
    tx.set(payRefDoc, cleanData(paymentRecord));

    // 8. Automatically Grant Seller Access Record to Buyer
    const accessId = `acc_${tradeId}`;
    const accessRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, accessId);
    const accessRecord: SellerAccessRecord = {
      accessId,
      listingId: listing.listingId,
      buyerId: buyerUid,
      sellerHolderId: listing.sellerHolderId,
      accessType: "on_platform_purchase",
      feePaid: 0,
      currency,
      accessStatus: "active",
      accessGrantedAt: now,
    };
    tx.set(accessRef, cleanData(accessRecord));

    return { trade: tradeRecord, destHolding: destHoldingResult };
  });
}

/**
 * Pays the Seller Information Access Fee to unlock seller contact information
 * and locks the listing status into "under_negotiation".
 */
export async function paySellerInfoAccessFee(
  input: PaySellerInfoAccessInput
): Promise<SellerAccessRecord> {
  const buyerUid = resolveAuthenticatedUserUid(input.buyerId);

  if (!input.listingId || !input.listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }

  const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, input.listingId.trim());

  return await runTransaction(db, async (tx) => {
    const listingSnap = await tx.get(listingRef);
    if (!listingSnap.exists()) {
      throw new Error(`Listing Error: Marketplace listing "${input.listingId}" does not exist.`);
    }
    const listing = listingSnap.data() as MarketplaceListing;

    if (listing.listingStatus === "under_negotiation") {
      throw new Error(
        "State Error: This cocoa lot is currently under negotiation. Seller contact access is locked."
      );
    }

    if (listing.listingStatus !== "available") {
      throw new Error(
        `State Error: Cannot initiate negotiation for listing in "${listing.listingStatus}" status. Listing must be "available".`
      );
    }

    const now = new Date().toISOString();
    const feeAmount = input.feeAmount ?? 5000; // Configurable default access fee
    const currency = (input.currency || listing.currency || "XAF").toUpperCase();
    const accessId = `acc_${listing.listingId}_${buyerUid}`;
    const accessRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, accessId);

    const accessRecord: SellerAccessRecord = {
      accessId,
      listingId: listing.listingId,
      buyerId: buyerUid,
      sellerHolderId: listing.sellerHolderId,
      accessType: "off_platform_negotiation",
      feePaid: feeAmount,
      currency,
      accessStatus: "active",
      accessGrantedAt: now,
    };

    tx.set(accessRef, cleanData(accessRecord));

    // Lock listing status to under_negotiation
    tx.update(listingRef, cleanData({
      listingStatus: "under_negotiation",
      updatedAt: now,
    }));

    // Record Payment
    const paymentId = `pay_access_${accessId}`;
    const paymentRef = doc(db, COLLECTIONS.PAYMENTS, paymentId);
    const paymentRecord: PaymentRecord = {
      paymentId,
      paymentReference: paymentId,
      listingId: listing.listingId,
      payerId: buyerUid,
      payeeId: "platform",
      amount: feeAmount,
      currency,
      paymentType: "seller_info_access",
      paymentMethod: input.paymentMethod || "mtn_momo",
      paymentStatus: "completed",
      externalTransactionReference: input.externalTransactionReference,
      paidAt: now,
      createdAt: now,
    };
    tx.set(paymentRef, cleanData(paymentRecord));

    return accessRecord;
  });
}

/**
 * Checks whether an authenticated buyer has a valid, non-revoked paid SellerAccessRecord
 * OR a prior completed trade, purchase order, or certificate transfer with a given seller
 * (either for this specific listing or a prior listing/lot from the same seller).
 */
export async function hasPaidSellerInfoAccess(
  buyerUid: string,
  sellerHolderId: string,
  listingId?: string
): Promise<{ hasAccess: boolean; accessRecord?: SellerAccessRecord }> {
  return verifyBuyerHasPriorSellerAccess(buyerUid, sellerHolderId, listingId);
}

export interface ListingNegotiationState {
  hasActiveNegotiationForListing: boolean;
  pendingTradeRequest: boolean;
  previousNegotiationConcluded: boolean;
  declinedTradeRequest: {
    declinedAt?: string;
    declineReason?: string;
  } | null;
  activePurchaseOrder: {
    poId: string;
    poNumber: string;
    status: string;
  } | null;
}

/**
 * Retrieves private seller contact information with strict server-side authorization.
 * Requires the caller to be the listing seller OR to have paid for seller info access
 * (for this listing or a previous listing from the same seller).
 */
export async function getSellerInfoForListing(
  listingId: string,
  buyerUid: string
): Promise<{
  sellerHolderId: string;
  sellerHolderType: string;
  contactName: string;
  phone: string;
  email: string;
  location: string;
  accessGrantedAt: string;
  unlockedViaPreviousSellerAccess?: boolean;
  negotiationState?: ListingNegotiationState;
}> {
  if (typeof buyerUid !== "string" || !buyerUid.trim()) {
    throw new Error("Authentication Error: A verified user is required.");
  }

  if (typeof listingId !== "string" || !listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }

  const verifiedBuyerUid = buyerUid.trim();
  const cleanListingId = listingId.trim();

  // Load the listing from the trusted server-side database.
  const listingSnap = await firebaseAdminDb
    .collection(COLLECTIONS.MARKETPLACE_LISTINGS)
    .doc(cleanListingId)
    .get();

  if (!listingSnap.exists) {
    throw new Error(
      `Lookup Error: Marketplace listing "${cleanListingId}" does not exist.`
    );
  }

  const listing = listingSnap.data() as MarketplaceListing;

  const isSeller =
    verifiedBuyerUid === listing.sellerHolderId ||
    verifiedBuyerUid === listing.createdByUid ||
    (await isCooperativeAuthorizedForHolding(verifiedBuyerUid, {
      holderId: listing.sellerHolderId,
      holderType: listing.sellerHolderType,
      lotId: listing.lotId,
    })) ||
    (await isPlatformAdmin(verifiedBuyerUid));

  let accessGrantedAt = listing.createdAt;
  let unlockedViaPreviousSellerAccess = false;

  if (!isSeller) {
    const accessCheck = await hasPaidSellerInfoAccess(
      verifiedBuyerUid,
      listing.sellerHolderId,
      cleanListingId
    );

    if (!accessCheck.hasAccess || !accessCheck.accessRecord) {
      throw new Error(
        "Access Denied (403): You must pay the seller information access fee before viewing seller contact details or buying cocoa."
      );
    }

    accessGrantedAt =
      accessCheck.accessRecord.accessGrantedAt ||
      accessCheck.accessRecord.createdAt ||
      new Date().toISOString();
    unlockedViaPreviousSellerAccess =
      accessCheck.accessRecord.listingId !== cleanListingId;
  }

  let negotiationState: ListingNegotiationState | undefined = undefined;
  if (!isSeller) {
    try {
      const buyerEntityIds = await resolveBuyerEntityIds(verifiedBuyerUid);
      const [listingAccSnap, listingPosSnap] = await Promise.all([
        firebaseAdminDb
          .collection(COLLECTIONS.SELLER_ACCESS_RECORDS)
          .where("listingId", "==", cleanListingId)
          .get(),
        firebaseAdminDb
          .collection("purchaseOrders")
          .where("listingId", "==", cleanListingId)
          .get(),
      ]);

      const buyerRecs = listingAccSnap.docs
        .map((d) => d.data() as SellerAccessRecord)
        .filter(
          (r) =>
            (r.buyerUid && buyerEntityIds.has(r.buyerUid)) ||
            (r.buyerId && buyerEntityIds.has(r.buyerId))
        );

      const buyerPos = listingPosSnap.docs
        .map(
          (d) =>
            d.data() as {
              poId?: string;
              poNumber?: string;
              buyerId?: string;
              status?: string;
              createdAt?: string;
            }
        )
        .filter((po) => po.buyerId && buyerEntityIds.has(po.buyerId));

      const hasActiveAccessRecord = buyerRecs.some((r) => {
        const st = String(r.accessStatus || r.status || "").trim();
        return st === "active";
      });
      const hasActiveNegotiationForListing =
        listing.listingStatus === "under_negotiation" && hasActiveAccessRecord;

      const pendingTradeRequest = buyerRecs.some(
        (r) => r.accessStatus === "pending_seller_confirmation"
      );

      const previousNegotiationConcluded =
        buyerRecs.some(
          (r) =>
            r.accessStatus === "concluded_sold" ||
            r.accessStatus === "deal_fell_through" ||
            r.accessStatus === "deal_fell_through_pending"
        ) || buyerPos.some((po) => po.status === "completed");

      const declinedRec = buyerRecs
        .filter((r) => r.accessStatus === "declined")
        .sort((a, b) =>
          (b.updatedAt || b.createdAt || "").localeCompare(
            a.updatedAt || a.createdAt || ""
          )
        )[0];

      const activePo = buyerPos
        .filter(
          (po) =>
            po.poId &&
            po.status !== "cancelled" &&
            po.status !== "completed"
        )
        .sort((a, b) =>
          (b.createdAt || "").localeCompare(a.createdAt || "")
        )[0];

      negotiationState = {
        hasActiveNegotiationForListing,
        pendingTradeRequest,
        previousNegotiationConcluded,
        declinedTradeRequest:
          !hasActiveNegotiationForListing && !pendingTradeRequest && declinedRec
            ? {
                declinedAt: declinedRec.declinedAt,
                declineReason: declinedRec.declineReason,
              }
            : null,
        activePurchaseOrder: activePo?.poId
          ? {
              poId: activePo.poId,
              poNumber: activePo.poNumber || activePo.poId,
              status: activePo.status || "po_submitted",
            }
          : null,
      };
    } catch {
      // Non-blocking fallback
    }
  }

  if (listing.sellerHolderType !== "farmer") {
    const candidateDocPromises = [
      firebaseAdminDb.collection("cooperatives").doc(listing.sellerHolderId).get(),
      firebaseAdminDb.collection("cooperative_organizations").doc(listing.sellerHolderId).get(),
      firebaseAdminDb.collection("cooperative_profiles").doc(listing.sellerHolderId).get(),
      firebaseAdminDb.collection("users").doc(listing.sellerHolderId).get(),
    ];
    if (listing.createdByUid && listing.createdByUid !== listing.sellerHolderId) {
      candidateDocPromises.push(
        firebaseAdminDb.collection("users").doc(listing.createdByUid).get()
      );
    }

    let contactName = "";
    let phone = "";
    let email = "";
    let location = "Cameroon";

    const snaps = await Promise.all(candidateDocPromises);
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const u = snap.data() || {};
      if (!contactName) {
        contactName =
          typeof u.organizationName === "string" && u.organizationName.trim()
            ? u.organizationName.trim()
            : typeof u.name === "string" && u.name.trim()
              ? u.name.trim()
              : typeof u.displayName === "string" && u.displayName.trim()
                ? u.displayName.trim()
                : "";
      }
      if (!phone) {
        phone =
          typeof u.phone === "string" && u.phone.trim()
            ? u.phone.trim()
            : typeof u.phoneNumber === "string" && u.phoneNumber.trim()
              ? u.phoneNumber.trim()
              : typeof u.contactPhone === "string" && u.contactPhone.trim()
                ? u.contactPhone.trim()
                : "";
      }
      if (!email) {
        email =
          typeof u.email === "string" && u.email.trim()
            ? u.email.trim()
            : typeof u.contactEmail === "string" && u.contactEmail.trim()
              ? u.contactEmail.trim()
              : "";
      }
      if (location === "Cameroon" && typeof u.location === "string" && u.location.trim()) {
        location = u.location.trim();
      } else if (location === "Cameroon" && typeof u.region === "string" && u.region.trim()) {
        location = [u.village, u.region, "Cameroon"].filter(Boolean).join(", ");
      }
    }

    if (contactName || phone || email) {
      return {
        sellerHolderId: listing.sellerHolderId,
        sellerHolderType: listing.sellerHolderType,
        contactName: contactName || `Verified Seller (${listing.sellerHolderId.slice(-6)})`,
        phone,
        email,
        location,
        accessGrantedAt,
        unlockedViaPreviousSellerAccess,
        negotiationState,
      };
    }

    throw new Error(
      "Lookup Error: A verified contact profile for this seller type is not configured."
    );
  }

  if (!listing.lotId) {
    throw new Error("Lookup Error: The listing has no backing cocoa lot.");
  }

  // Follow listing -> cocoa lot -> registered farm.
  const lotSnap = await firebaseAdminDb
    .collection("cocoaLots")
    .doc(listing.lotId)
    .get();

  if (!lotSnap.exists) {
    throw new Error("Lookup Error: The listing's cocoa lot was not found.");
  }

  const lot = lotSnap.data();

  if (
    lot?.originCountry !== "Cameroon" ||
    typeof lot?.farmId !== "string" ||
    !lot.farmId
  ) {
    throw new Error(
      "Security Error: The listing does not reference a valid Cameroon-origin farm."
    );
  }

  const farmSnap = await firebaseAdminDb
    .collection("farms")
    .doc(lot.farmId)
    .get();

  if (!farmSnap.exists) {
    throw new Error("Lookup Error: The registered origin farm was not found.");
  }

  const farm = farmSnap.data();

  if (
    typeof farm?.farmerId !== "string" ||
    farm.farmerId !== listing.sellerHolderId
  ) {
    throw new Error(
      "Security Error: The listing seller does not match the farm owner."
    );
  }

  // Return stored farm details, never fabricated contact information.
  const contactName =
    typeof farm.farmerName === "string" ? farm.farmerName.trim() : "";

  const phone =
    typeof farm.farmerPhone === "string" ? farm.farmerPhone.trim() : "";

  const email =
    typeof farm.farmerEmail === "string" ? farm.farmerEmail.trim() : "";

  const location = [
    typeof farm.village === "string" ? farm.village.trim() : "",
    typeof farm.region === "string" ? farm.region.trim() : "",
    "Cameroon",
  ]
    .filter(Boolean)
    .join(", ");

  if (!contactName && !phone && !email) {
    throw new Error(
      "Lookup Error: No verified contact details are recorded for this farm."
    );
  }

  return {
    sellerHolderId: listing.sellerHolderId,
    sellerHolderType: listing.sellerHolderType,
    contactName,
    phone,
    email,
    location,
    accessGrantedAt,
    unlockedViaPreviousSellerAccess,
    negotiationState,
  };
}

/**
 * Declares an off-platform trade negotiation settlement.
 * Deducts available listing quantity, transitions status to available (if partial) or sold (if complete),
 * and executes certificate transfer / holding splitting if the listing is certified.
 */
export async function declareOffPlatformSale(
  input: DeclareOffPlatformSaleInput
): Promise<TradeRecord> {
  const actorUid = resolveAuthenticatedUserUid(input.actorUid);

  if (!input.listingId || !input.listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }
  if (!input.quantityKg || input.quantityKg <= 0) {
    throw new Error("Validation Error: Quantity in kilograms must be greater than 0.");
  }
  if (!input.negotiatedPricePerKg || input.negotiatedPricePerKg <= 0) {
    throw new Error("Validation Error: Negotiated price per kilogram must be greater than 0.");
  }

  const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, input.listingId.trim());
  const preListingSnap = await getDoc(listingRef);
  let preSourceActiveQRs: QRCode[] = [];
  if (preListingSnap.exists()) {
    const preListing = preListingSnap.data() as MarketplaceListing;
    if (preListing.certificationType === "certified" && preListing.sourceHoldingId) {
      const qrSnap = await getDocs(
        query(collection(db, COLLECTIONS.QR_CODES), where("currentHoldingId", "==", preListing.sourceHoldingId))
      );
      preSourceActiveQRs = qrSnap.docs.map((d) => d.data() as QRCode);
    }
  }

  const candidateAccessId1 = `SAR-${input.listingId.trim()}-${input.buyerId.trim()}`;
  const candidateAccessId2 = `acc_${input.listingId.trim()}-${input.buyerId.trim()}`;
  const accRef1 = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, candidateAccessId1);
  const accRef2 = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, candidateAccessId2);

  return await runTransaction(db, async (tx) => {
    // 1. ALL READS MUST PRECEDE ALL WRITES
    const listingSnap = await tx.get(listingRef);
    if (!listingSnap.exists()) {
      throw new Error(`Lookup Error: Marketplace listing "${input.listingId}" does not exist.`);
    }
    const listing = listingSnap.data() as MarketplaceListing;

    const isDirectOwner =
      listing.sellerHolderId === actorUid ||
      listing.createdByUid === actorUid;
    const isAuthorizedCoopOrAdmin =
      isDirectOwner ||
      (await isCooperativeAuthorizedForHolding(actorUid, {
        holderId: listing.sellerHolderId,
        holderType: listing.sellerHolderType,
        lotId: listing.lotId,
      })) ||
      (await isPlatformAdmin(actorUid));
    if (!isAuthorizedCoopOrAdmin) {
      throw new Error(
        "Authorization Error: Only the listing seller or an authorized cooperative can declare an off-platform sale."
      );
    }

    let sourceHoldingSnap: any = null;
    if (listing.certificationType === "certified" && listing.sourceHoldingId) {
      const sourceHoldingRef = doc(db, COLLECTIONS.CERTIFICATE_HOLDINGS, listing.sourceHoldingId);
      sourceHoldingSnap = await tx.get(sourceHoldingRef);
    }

    const accSnap1 = await tx.get(accRef1);
    const accSnap2 = await tx.get(accRef2);

    // 2. VALIDATIONS
    if (input.quantityKg > listing.quantityAvailableKg) {
      throw new Error(
        `Validation Error: Purchased quantity (${input.quantityKg} kg) cannot exceed the available listing quantity (${listing.quantityAvailableKg} kg).`
      );
    }

    const now = new Date().toISOString();
    const tradeId = input.tradeId?.trim() || `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const tradeNumber = generateTradeNumber();
    const tradeValue = input.quantityKg * input.negotiatedPricePerKg;
    const transferId = `trans_${tradeId}`;

    const remainingQuantity = Math.max(0, listing.quantityAvailableKg - input.quantityKg);
    const newListingStatus: MarketplaceListingStatus = remainingQuantity <= 0 ? "sold" : "available";

    // 3. CERTIFICATE TRANSFER (if certified)
    let destHoldingResult: CertificateHolding | undefined = undefined;
    let transferFeeRecord: AppliedFeeRecord | undefined = undefined;

    if (listing.certificationType === "certified" && listing.sourceHoldingId) {
      if (!sourceHoldingSnap || !sourceHoldingSnap.exists()) {
        throw new Error(`Custody Error: Source holding "${listing.sourceHoldingId}" does not exist.`);
      }
      const sourceHolding = sourceHoldingSnap.data() as CertificateHolding;

      const buyerHolderType = input.buyerHolderType || "cooperative";
      const route = validateTransferRoute(sourceHolding.holderType, buyerHolderType);
      transferFeeRecord = calculateTransferFee(route, input.quantityKg, listing.currency, sourceHolding.holderId);

      const transferResult = executeCertificateTransferInTransaction({
        tx,
        transferId,
        sourceHolding,
        destinationHolderId: input.buyerId.trim(),
        destinationHolderType: buyerHolderType,
        quantityKg: input.quantityKg,
        actorUid: input.sellerHolderId.trim(),
        feeApplied: transferFeeRecord,
        route,
        transferredQrPackageIds:
          listing.inventoryMode === "QR_PACKAGES" && listing.currentQrPackageIds?.length
            ? listing.currentQrPackageIds
            : undefined,
        sourceActiveQRs: preSourceActiveQRs,
        now,
      });

      destHoldingResult = transferResult.destHolding;
    }

    // 4. WRITES
    tx.update(listingRef, cleanData({
      quantityAvailableKg: remainingQuantity,
      listingStatus: newListingStatus,
      pendingAccessIntent: null,
      updatedAt: now,
    }));

    const tradeRecord: TradeRecord = {
      tradeId,
      tradeNumber,
      listingId: listing.listingId,
      certificationType: listing.certificationType,
      lotId: listing.lotId,
      certificateId: listing.certificateId,
      sourceHoldingId: listing.sourceHoldingId,
      destHoldingId: destHoldingResult?.holdingId,
      transferId: listing.certificationType === "certified" ? transferId : undefined,
      sellerId: input.sellerHolderId.trim(),
      sellerHolderId: input.sellerHolderId.trim(),
      sellerHolderType: input.sellerHolderType,
      buyerId: input.buyerId.trim(),
      buyerHolderType: input.buyerHolderType,
      quantityKg: input.quantityKg,
      negotiatedPricePerKg: input.negotiatedPricePerKg,
      totalAmount: tradeValue,
      currency: (input.currency || listing.currency || "XAF").toUpperCase(),
      paymentChannel: "off_platform",
      tradeStatus: "pending",
      requiresBuyerConfirmation: true,
      buyerConfirmed: false,
      notes: input.notes?.trim() || "Declared off-platform sale (Pending Buyer Confirmation)",
      tradeDate: now,
      createdAt: now,
      updatedAt: now,
    };

    const tradeRef = doc(db, COLLECTIONS.TRADES, tradeId);
    tx.set(tradeRef, tradeRecord);

    if (accSnap1.exists()) {
      tx.update(accRef1, cleanData({
        accessStatus: "concluded_sold",
        dealOutcome: "sold",
        soldQuantityKg: input.quantityKg,
        agreedPricePerKg: input.negotiatedPricePerKg,
        tradeId,
        concludedAt: now,
        updatedAt: now,
      }));
    }
    if (accSnap2.exists()) {
      tx.update(accRef2, cleanData({
        accessStatus: "concluded_sold",
        dealOutcome: "sold",
        soldQuantityKg: input.quantityKg,
        agreedPricePerKg: input.negotiatedPricePerKg,
        tradeId,
        concludedAt: now,
        updatedAt: now,
      }));
    }

    return tradeRecord;
  });
}

/**
 * Concludes a buyer-seller negotiation on a cocoa listing.
 */
export async function concludeNegotiationDeal(
  input: ConcludeNegotiationInput
): Promise<ConcludeNegotiationResult> {
  if (!input.listingId || !input.listingId.trim()) {
    throw new Error("Validation Error: listingId is required.");
  }
  if (!input.sellerUid || !input.sellerUid.trim()) {
    throw new Error("Authentication Error: sellerUid is required.");
  }

  const cleanListingId = input.listingId.trim();
  const cleanSellerUid = input.sellerUid.trim();
  const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, cleanListingId);
  const preListingSnap = await getDoc(listingRef);
  let preSourceActiveQRs: QRCode[] = [];
  if (input.dealOutcome === "sold" && preListingSnap.exists()) {
    const preListing = preListingSnap.data() as MarketplaceListing;
    if (preListing.certificationType === "certified" && preListing.sourceHoldingId) {
      const qrSnap = await getDocs(
        query(collection(db, COLLECTIONS.QR_CODES), where("currentHoldingId", "==", preListing.sourceHoldingId))
      );
      preSourceActiveQRs = qrSnap.docs.map((d) => d.data() as QRCode);
    }
  }
  const buyerIdentifier = input.buyerId?.trim() || "buyer_off_platform";

  const accessIdClean = input.accessId?.trim();
  const accRef1 = accessIdClean
    ? doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, accessIdClean)
    : doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `SAR-${cleanListingId}-${buyerIdentifier}`);
  const accRef2: any = accessIdClean
    ? null
    : doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `acc_${cleanListingId}_${buyerIdentifier}`);
  const accRef3: any = accessIdClean
    ? null
    : doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `req_${cleanListingId}_${buyerIdentifier}`);

  return await runTransaction(db, async (tx) => {
    // 1. ALL READS MUST PRECEDE ALL WRITES
    const listingSnap = await tx.get(listingRef);
    if (!listingSnap.exists()) {
      throw new Error(`Lookup Error: Marketplace listing "${cleanListingId}" does not exist.`);
    }
    const listing = listingSnap.data() as MarketplaceListing;

    let sourceHoldingSnap: any = null;
    if (input.dealOutcome === "sold" && listing.certificationType === "certified" && listing.sourceHoldingId) {
      const sourceHoldingRef = doc(db, COLLECTIONS.CERTIFICATE_HOLDINGS, listing.sourceHoldingId);
      sourceHoldingSnap = await tx.get(sourceHoldingRef);
    }

    const accSnap1 = await tx.get(accRef1);
    const accSnap2 = accRef2 ? await tx.get(accRef2) : null;
    const accSnap3 = accRef3 ? await tx.get(accRef3) : null;

    // 2. VALIDATIONS
    const isOwner =
      listing.sellerHolderId === cleanSellerUid ||
      listing.createdByUid === cleanSellerUid ||
      (await isCooperativeAuthorizedForHolding(cleanSellerUid, {
        holderId: listing.sellerHolderId,
        holderType: listing.sellerHolderType,
        lotId: listing.lotId,
      })) ||
      (await isPlatformAdmin(cleanSellerUid));
    if (!isOwner) {
      throw new Error("Security Error: Only the owner/seller of this listing can conclude negotiations.");
    }

    const now = new Date().toISOString();

    // BRANCH 1: Deal Fell Through
    if (input.dealOutcome === "deal_fell_through") {
      const tradeId = `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const tradeNumber = generateTradeNumber();

      const tradeRecord: TradeRecord = {
        tradeId,
        tradeNumber,
        listingId: listing.listingId,
        certificationType: listing.certificationType,
        lotId: listing.lotId,
        certificateId: listing.certificateId,
        sourceHoldingId: listing.sourceHoldingId,
        sellerId: listing.sellerHolderId,
        sellerHolderId: listing.sellerHolderId,
        sellerHolderType: listing.sellerHolderType,
        buyerId: buyerIdentifier,
        buyerHolderType: input.buyerHolderType || "cooperative",
        quantityKg: listing.quantityAvailableKg,
        negotiatedPricePerKg: listing.pricePerKg,
        totalAmount: 0,
        currency: listing.currency,
        paymentChannel: "off_platform",
        tradeStatus: "pending",
        requiresBuyerConfirmation: true,
        buyerConfirmed: false,
        dealOutcome: "deal_fell_through",
        notes: input.cancellationReason?.trim() || "Deal fell through (Pending Buyer Confirmation)",
        tradeDate: now,
        createdAt: now,
        updatedAt: now,
      };

      const tradeRef = doc(db, COLLECTIONS.TRADES, tradeId);
      tx.set(tradeRef, cleanData(tradeRecord));

      const updatePayload = cleanData({
        accessStatus: "deal_fell_through_pending",
        dealOutcome: "deal_fell_through",
        tradeId,
        cancellationReason: input.cancellationReason?.trim() || "Deal fell through after negotiation",
        concludedAt: now,
        updatedAt: now,
      });

      if (accSnap1.exists()) {
        tx.update(accRef1, updatePayload);
      }
      if (accSnap2 && accSnap2.exists()) {
        tx.update(accRef2, updatePayload);
      }
      if (accSnap3 && accSnap3.exists()) {
        tx.update(accRef3, updatePayload);
      }

      return {
        success: true,
        listing,
        trade: tradeRecord,
        message: "Deal cancellation recorded. Awaiting buyer confirmation before releasing cocoa lot back to marketplace.",
      };
    }

    // BRANCH 2: Deal Succeeded / Sold
    const quantityKg = Number(input.quantityKg);
    if (!Number.isFinite(quantityKg) || quantityKg <= 0) {
      throw new Error("Validation Error: Amount bought must be greater than 0 kg.");
    }
    if (quantityKg > listing.quantityAvailableKg) {
      throw new Error(
        `Validation Error: Amount bought (${quantityKg} kg) cannot exceed the available quantity of this lot (${listing.quantityAvailableKg} kg).`
      );
    }

    const agreedPricePerKg = Number(
      input.agreedPricePerKg !== undefined && input.agreedPricePerKg > 0
        ? input.agreedPricePerKg
        : listing.pricePerKg
    );
    if (!Number.isFinite(agreedPricePerKg) || agreedPricePerKg <= 0) {
      throw new Error("Validation Error: Negotiated price per kg must be greater than 0.");
    }

    const tradeId = `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const tradeNumber = generateTradeNumber();
    const tradeValue = quantityKg * agreedPricePerKg;
    const transferId = `trans_${tradeId}`;

    const remainingQuantity = Math.max(0, listing.quantityAvailableKg - quantityKg);
    const newListingStatus: MarketplaceListingStatus = remainingQuantity <= 0 ? "sold" : "available";

    let destHoldingResult: CertificateHolding | undefined = undefined;
    let transferFeeRecord: AppliedFeeRecord | undefined = undefined;

    if (listing.certificationType === "certified" && listing.sourceHoldingId) {
      if (!sourceHoldingSnap || !sourceHoldingSnap.exists()) {
        throw new Error(`Custody Error: Source holding "${listing.sourceHoldingId}" does not exist.`);
      }
      const sourceHolding = sourceHoldingSnap.data() as CertificateHolding;

      const buyerHolderType = input.buyerHolderType || "cooperative";
      const route = validateTransferRoute(sourceHolding.holderType, buyerHolderType);
      transferFeeRecord = calculateTransferFee(route, quantityKg, listing.currency, sourceHolding.holderId);

      const transferResult = executeCertificateTransferInTransaction({
        tx,
        transferId,
        sourceHolding,
        destinationHolderId: buyerIdentifier,
        destinationHolderType: buyerHolderType,
        quantityKg,
        actorUid: cleanSellerUid,
        feeApplied: transferFeeRecord,
        route,
        transferredQrPackageIds:
          listing.inventoryMode === "QR_PACKAGES" && listing.currentQrPackageIds?.length
            ? listing.currentQrPackageIds
            : undefined,
        sourceActiveQRs: preSourceActiveQRs,
        now,
      });

      destHoldingResult = transferResult.destHolding;
    }

    tx.update(listingRef, cleanData({
      quantityAvailableKg: remainingQuantity,
      listingStatus: newListingStatus,
      pendingAccessIntent: null,
      updatedAt: now,
    }));

    const tradeRecord: TradeRecord = {
      tradeId,
      tradeNumber,
      listingId: listing.listingId,
      certificationType: listing.certificationType,
      lotId: listing.lotId,
      certificateId: listing.certificateId,
      sourceHoldingId: listing.sourceHoldingId,
      destHoldingId: destHoldingResult?.holdingId,
      transferId: listing.certificationType === "certified" ? transferId : undefined,
      sellerId: listing.sellerHolderId,
      sellerHolderId: listing.sellerHolderId,
      sellerHolderType: listing.sellerHolderType,
      buyerId: buyerIdentifier,
      buyerHolderType: input.buyerHolderType || "cooperative",
      quantityKg,
      negotiatedPricePerKg: agreedPricePerKg,
      totalAmount: tradeValue,
      currency: (input.currency || listing.currency || "XAF").toUpperCase(),
      paymentChannel: "off_platform",
      tradeStatus: "pending",
      requiresBuyerConfirmation: true,
      buyerConfirmed: false,
      notes: input.notes?.trim() || "Negotiated settlement after seller contact access (Pending Buyer Confirmation)",
      tradeDate: now,
      createdAt: now,
      updatedAt: now,
    };

    const tradeRef = doc(db, COLLECTIONS.TRADES, tradeId);
    tx.set(tradeRef, cleanData(tradeRecord));

    const soldUpdatePayload = cleanData({
      accessStatus: "concluded_sold",
      dealOutcome: "sold",
      soldQuantityKg: quantityKg,
      agreedPricePerKg,
      tradeId,
      concludedAt: now,
      updatedAt: now,
    });

    if (accSnap1.exists()) {
      tx.update(accRef1, soldUpdatePayload);
    }
    if (accSnap2 && accSnap2.exists()) {
      tx.update(accRef2, soldUpdatePayload);
    }
    if (accSnap3 && accSnap3.exists()) {
      tx.update(accRef3, soldUpdatePayload);
    }

    const updatedListing: MarketplaceListing = {
      ...listing,
      quantityAvailableKg: remainingQuantity,
      listingStatus: newListingStatus,
      pendingAccessIntent: undefined,
      updatedAt: now,
    };

    const statusNote = remainingQuantity <= 0
      ? "All available cocoa was bought. Listing marked as SOLD."
      : `Partial sale recorded (${quantityKg.toLocaleString()} kg). Remaining ${remainingQuantity.toLocaleString()} kg listed back as AVAILABLE on marketplace.`;

    return {
      success: true,
      listing: updatedListing,
      trade: tradeRecord,
      destHolding: destHoldingResult,
      message: `Sale successfully recorded! ${statusNote}`,
    };
  });
}

/**
 * Lists all cocoa lots where buyers have paid to access seller information
 * for a specific seller, enriched with listing data and buyer profiles.
 */
export async function listNegotiationsForSeller(
  sellerUid: string
): Promise<SellerNegotiationItem[]> {
  const cleanSellerUid = sellerUid.trim();

  // 1. Fetch all marketplace listings owned/created by this seller
  const listingsCol = collection(db, COLLECTIONS.MARKETPLACE_LISTINGS);
  const listingsSnap = await getDocs(listingsCol);
  const sellerListingsMap = new Map<string, MarketplaceListing>();

  for (const d of listingsSnap.docs) {
    const l = d.data() as MarketplaceListing;
    if (l.sellerHolderId === cleanSellerUid || l.createdByUid === cleanSellerUid) {
      sellerListingsMap.set(l.listingId, l);
    }
  }

  // 2. Fetch all seller access records for this seller or their listings
  const accessCol = collection(db, COLLECTIONS.SELLER_ACCESS_RECORDS);
  const accessSnap = await getDocs(accessCol);
  const relevantAccessRecords: SellerAccessRecord[] = [];

  for (const d of accessSnap.docs) {
    const r = d.data() as SellerAccessRecord;
    const isDirectSeller = r.sellerHolderId === cleanSellerUid || r.sellerId === cleanSellerUid;
    const isSellerListing = sellerListingsMap.has(r.listingId);
    if (isDirectSeller || isSellerListing) {
      relevantAccessRecords.push(r);
    }
  }

  // 3. Fallback: if a listing is currently "under_negotiation" without an explicit access record doc
  const coveredListingIds = new Set(relevantAccessRecords.map((r) => r.listingId));
  for (const [lid, l] of sellerListingsMap.entries()) {
    if (l.listingStatus === "under_negotiation" && !coveredListingIds.has(lid)) {
      relevantAccessRecords.push({
        accessId: `SAR-${lid}-active`,
        listingId: lid,
        lotId: l.lotId,
        buyerId: l.pendingAccessIntent?.buyerUid || "prospective_buyer",
        buyerUid: l.pendingAccessIntent?.buyerUid || "prospective_buyer",
        sellerHolderId: l.sellerHolderId,
        sellerId: l.sellerHolderId,
        feePaid: 0,
        currency: l.currency,
        accessStatus: "active",
        accessGrantedAt: l.updatedAt || new Date().toISOString(),
      });
    }
  }

  // 4. Enrich each record with buyer profile & full listing details
  const results: SellerNegotiationItem[] = [];

  for (const rec of relevantAccessRecords) {
    const listing = sellerListingsMap.get(rec.listingId) || (await getMarketplaceListing(rec.listingId));
    if (!listing) continue;

    let buyerProfile: SellerNegotiationItem["buyerProfile"] = undefined;
    const bId = rec.buyerUid || rec.buyerId;
    if (bId && bId !== "prospective_buyer" && bId !== "buyer_off_platform") {
      try {
        const uSnap = await getDoc(doc(db, "users", bId));
        if (uSnap.exists()) {
          const u = uSnap.data();
          buyerProfile = {
            userId: bId,
            displayName: u.displayName || u.name,
            email: u.email,
            phone: u.phone || u.phoneNumber,
            role: u.role,
          };
        }
      } catch {
        // Continue
      }
    }

    results.push({
      accessRecord: rec,
      listing,
      buyerProfile,
    });
  }

  // Sort by date (most recent first)
  return results.sort((a, b) => {
    const timeA = new Date(a.accessRecord.accessGrantedAt || a.accessRecord.createdAt || 0).getTime();
    const timeB = new Date(b.accessRecord.accessGrantedAt || b.accessRecord.createdAt || 0).getTime();
    return timeB - timeA;
  });
}

/**
 * Retrieves a TradeRecord by tradeId.
 */
export async function getTradeRecord(tradeId: string): Promise<TradeRecord | null> {
  if (!tradeId || !tradeId.trim()) return null;
  const tradeRef = doc(db, COLLECTIONS.TRADES, tradeId.trim());
  try {
    const snap = await getDoc(tradeRef);
    if (!snap.exists()) return null;
    return snap.data() as TradeRecord;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `${COLLECTIONS.TRADES}/${tradeId}`);
    return null;
  }
}

export interface TradeFilterOptions {
  buyerId?: string;
  sellerHolderId?: string;
  lotId?: string;
  certificateId?: string;
  tradeStatus?: TradeStatus;
}

export async function listTrades(filters?: TradeFilterOptions): Promise<TradeRecord[]> {
  const colRef = collection(db, COLLECTIONS.TRADES);
  const constraints = [];
  if (filters?.buyerId) constraints.push(where("buyerId", "==", filters.buyerId));
  if (filters?.sellerHolderId) constraints.push(where("sellerHolderId", "==", filters.sellerHolderId));
  if (filters?.lotId) constraints.push(where("lotId", "==", filters.lotId));
  if (filters?.certificateId) constraints.push(where("certificateId", "==", filters.certificateId));
  if (filters?.tradeStatus) constraints.push(where("tradeStatus", "==", filters.tradeStatus));

  const q = constraints.length > 0 ? query(colRef, ...constraints) : colRef;
  const snap = await getDocs(q);
  const trades = snap.docs.map((d) => d.data() as TradeRecord);

  return trades.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

/**
 * Confirms an off-platform or concluded trade from the buyer's Trade Management dashboard.
 */
export async function confirmTradeByBuyer(tradeId: string, buyerUid: string): Promise<TradeRecord> {
  const cleanTradeId = tradeId.trim();
  const cleanBuyerUid = buyerUid.trim();
  const tradeRef = doc(db, COLLECTIONS.TRADES, cleanTradeId);

  return await runTransaction(db, async (tx) => {
    const tradeSnap = await tx.get(tradeRef);
    if (!tradeSnap.exists()) {
      throw new Error(`Trade Record "${cleanTradeId}" does not exist.`);
    }

    const trade = tradeSnap.data() as TradeRecord;
    const isBuyer =
      trade.buyerId === cleanBuyerUid ||
      (await isCooperativeAuthorizedForHolding(cleanBuyerUid, {
        holderId: trade.buyerId,
        holderType: trade.buyerHolderType || "cooperative",
        lotId: trade.lotId,
      })) ||
      (await isPlatformAdmin(cleanBuyerUid));
    if (!isBuyer) {
      throw new Error("Authorization Error: Only the designated buyer can confirm this trade.");
    }

    const now = new Date().toISOString();

    if (trade.dealOutcome === "deal_fell_through") {
      // Release listing back to available
      const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, trade.listingId);
      const listingSnap = await tx.get(listingRef);
      if (listingSnap.exists()) {
        tx.update(listingRef, cleanData({
          listingStatus: "available",
          pendingAccessIntent: null,
          updatedAt: now,
        }));
      }

      // Update access records if they exist
      const accRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `acc_${trade.listingId}_${cleanBuyerUid}`);
      const sarRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `SAR-${trade.listingId}-${cleanBuyerUid}`);
      const reqRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, `req_${trade.listingId}_${cleanBuyerUid}`);
      const [accSnap, sarSnap, reqSnap] = await Promise.all([
        tx.get(accRef),
        tx.get(sarRef),
        tx.get(reqRef),
      ]);
      const fellThroughPayload = cleanData({
        accessStatus: "deal_fell_through",
        dealOutcome: "deal_fell_through",
        concludedAt: now,
        updatedAt: now,
      });
      if (accSnap.exists()) tx.update(accRef, fellThroughPayload);
      if (sarSnap.exists()) tx.update(sarRef, fellThroughPayload);
      if (reqSnap.exists()) tx.update(reqRef, fellThroughPayload);

      const updatedTrade: TradeRecord = {
        ...trade,
        tradeStatus: "cancelled",
        buyerConfirmed: true,
        buyerConfirmedAt: now,
        confirmedByBuyerUid: cleanBuyerUid,
        updatedAt: now,
      };

      tx.update(tradeRef, cleanData({
        tradeStatus: "cancelled",
        buyerConfirmed: true,
        buyerConfirmedAt: now,
        confirmedByBuyerUid: cleanBuyerUid,
        updatedAt: now,
      }));

      return updatedTrade;
    }

    if (trade.tradeStatus === "completed" && trade.buyerConfirmed) {
      return trade;
    }

    const updatedTrade: TradeRecord = {
      ...trade,
      tradeStatus: "completed",
      buyerConfirmed: true,
      buyerConfirmedAt: now,
      confirmedByBuyerUid: cleanBuyerUid,
      updatedAt: now,
    };

    tx.update(tradeRef, cleanData({
      tradeStatus: "completed",
      buyerConfirmed: true,
      buyerConfirmedAt: now,
      confirmedByBuyerUid: cleanBuyerUid,
      updatedAt: now,
    }));

    // Create holding only if certified transfer did not already provision trade.destHoldingId
    if (!trade.destHoldingId) {
      const holdingId = `hold_trade_${trade.tradeId}`;
      const holdingRef = doc(db, COLLECTIONS.CERTIFICATE_HOLDINGS, holdingId);
      const isUncertified = trade.certificationType === "uncertified";
      const holdingData = {
        holdingId,
        certificateId: isUncertified ? "uncertified" : (trade.certificateId || `cert_${trade.tradeId}`),
        certificateNumber: isUncertified ? "UNCERTIFIED COCOA" : (trade.certificateId ? `CERT-${trade.certificateId.slice(-6).toUpperCase()}` : `CERT-${trade.tradeId.slice(-6).toUpperCase()}`),
        lotId: trade.lotId || "",
        farmId: trade.sellerHolderId || trade.lotId || "",
        holderId: cleanBuyerUid,
        holderType: trade.buyerHolderType || "farmer",
        quantityKg: trade.quantityKg || 0,
        availableQuantityKg: trade.quantityKg || 0,
        sourceTransferId: trade.tradeId,
        status: "active",
        certificationType: isUncertified ? "uncertified" : "certified",
        isUncertified,
        createdAt: now,
        updatedAt: now,
      };
      tx.set(holdingRef, cleanData(holdingData), { merge: true });
    }

    return updatedTrade;
  });
}

/**
 * Rejects or disputes an unconfirmed declared trade.
 */
export async function rejectTradeByBuyer(
  tradeId: string,
  buyerUid: string,
  reason?: string
): Promise<TradeRecord> {
  const cleanTradeId = tradeId.trim();
  const cleanBuyerUid = buyerUid.trim();
  const tradeRef = doc(db, COLLECTIONS.TRADES, cleanTradeId);

  return await runTransaction(db, async (tx) => {
    const tradeSnap = await tx.get(tradeRef);
    if (!tradeSnap.exists()) {
      throw new Error(`Trade Record "${cleanTradeId}" does not exist.`);
    }

    const trade = tradeSnap.data() as TradeRecord;
    const isBuyer =
      trade.buyerId === cleanBuyerUid ||
      (await isCooperativeAuthorizedForHolding(cleanBuyerUid, {
        holderId: trade.buyerId,
        holderType: trade.buyerHolderType || "cooperative",
        lotId: trade.lotId,
      })) ||
      (await isPlatformAdmin(cleanBuyerUid));
    if (!isBuyer) {
      throw new Error("Authorization Error: Only the designated buyer can reject this trade.");
    }

    const now = new Date().toISOString();

    // 1. Release listing quantity back to available if listing exists
    if (trade.listingId) {
      const listingRef = doc(db, COLLECTIONS.MARKETPLACE_LISTINGS, trade.listingId);
      const listingSnap = await tx.get(listingRef);
      if (listingSnap.exists()) {
        const listing = listingSnap.data() as MarketplaceListing;
        const restoredQuantity = listing.quantityAvailableKg + (trade.quantityKg || 0);
        tx.update(listingRef, cleanData({
          quantityAvailableKg: restoredQuantity,
          listingStatus: "available",
          pendingAccessIntent: null,
          updatedAt: now,
        }));
      }

      // 2. Reopen Seller Access Record / negotiation back to active for the seller
      const c1 = `SAR-${trade.listingId}-${cleanBuyerUid}`;
      const c2 = `acc_${trade.listingId}-${cleanBuyerUid}`;
      for (const cid of [c1, c2]) {
        const accRef = doc(db, COLLECTIONS.SELLER_ACCESS_RECORDS, cid);
        const accSnap = await tx.get(accRef);
        if (accSnap.exists()) {
          tx.update(accRef, cleanData({
            accessStatus: "active",
            dealOutcome: null,
            cancellationReason: reason?.trim() || "Declined by buyer. Returned to pending negotiation.",
            updatedAt: now,
          }));
        }
      }
    }

    const updatedTrade: TradeRecord = {
      ...trade,
      tradeStatus: "cancelled",
      buyerConfirmed: false,
      notes: `${trade.notes || ""} [Declined by buyer: ${reason?.trim() || "Terms not agreed"}]`.trim(),
      updatedAt: now,
    };

    tx.update(tradeRef, cleanData({
      tradeStatus: "cancelled",
      buyerConfirmed: false,
      notes: updatedTrade.notes,
      updatedAt: now,
    }));

    return updatedTrade;
  });
}

