/**
 * Trades API Route
 * Endpoint: /api/marketplace/trades
 * Lists trades for authenticated users (as buyer, seller, or specific filters)
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { TradeRecord, TradeStatus } from "@/types/traceability";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { getAffiliatedFarmerIds, getCooperativeActorInfo } from "@/lib/serverCooperativeAuth";
import { getFirestoreQuotaMessage, isFirestoreQuotaError } from "@/lib/firestoreError";

async function queryTradesInChunks(
  field: string,
  values: string[]
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (let i = 0; i < values.length; i += 10) {
    const chunk = values.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const snap =
      chunk.length === 1
        ? await firebaseAdminDb.collection("trades").where(field, "==", chunk[0]).get()
        : await firebaseAdminDb.collection("trades").where(field, "in", chunk).get();
    docs.push(...snap.docs);
  }
  return docs;
}

export async function GET(req: NextRequest) {
  let user: AuthenticatedUser;
  try {
    user = await getAuthenticatedUser(req);
  } catch (authError: unknown) {
    const authMessage = authError instanceof Error ? authError.message : "Authentication Required";
    return NextResponse.json({ success: false, error: authMessage }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const role = searchParams.get("role"); // "buyer" | "seller" | "all"
    const lotId = searchParams.get("lotId") || undefined;
    const certificateId = searchParams.get("certificateId") || undefined;
    const tradeStatus = (searchParams.get("tradeStatus") as TradeStatus) || undefined;
    const sellerHolderId = searchParams.get("sellerHolderId") || undefined;
    const buyerId = searchParams.get("buyerId") || undefined;

    const actorInfo = await getCooperativeActorInfo(user.userId);
    const buyerEntityList = Array.from(
      new Set<string>([user.userId, ...actorInfo.cooperativeOrgIds].filter(Boolean))
    );

    const shouldQuerySeller = role !== "buyer" && !buyerId;
    const shouldQueryBuyer = role !== "seller" && !sellerHolderId;

    const affiliatedFarmerIds =
      shouldQuerySeller && (actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0)
        ? await getAffiliatedFarmerIds(user.userId)
        : [];

    const sellerEntityList = Array.from(
      new Set<string>([
        user.userId,
        ...actorInfo.cooperativeOrgIds,
        ...affiliatedFarmerIds,
      ].filter(Boolean))
    );

    const queryPromises: Promise<FirebaseFirestore.QueryDocumentSnapshot[]>[] = [];

    if (buyerId) {
      queryPromises.push(queryTradesInChunks("buyerId", [buyerId]));
    } else if (shouldQueryBuyer) {
      queryPromises.push(queryTradesInChunks("buyerId", buyerEntityList));
      queryPromises.push(queryTradesInChunks("confirmedByBuyerUid", [user.userId]));
    }

    if (sellerHolderId) {
      queryPromises.push(queryTradesInChunks("sellerHolderId", [sellerHolderId]));
      queryPromises.push(queryTradesInChunks("sellerId", [sellerHolderId]));
    } else if (shouldQuerySeller) {
      queryPromises.push(queryTradesInChunks("sellerHolderId", sellerEntityList));
      queryPromises.push(queryTradesInChunks("sellerId", sellerEntityList));
    }

    const resultSets = await Promise.all(queryPromises);
    const tradeMap = new Map<string, TradeRecord>();
    for (const docs of resultSets) {
      for (const d of docs) {
        tradeMap.set(d.id, d.data() as TradeRecord);
      }
    }

    let trades = Array.from(tradeMap.values());

    if (lotId) trades = trades.filter((t) => t.lotId === lotId);
    if (certificateId) trades = trades.filter((t) => t.certificateId === certificateId);
    if (tradeStatus) trades = trades.filter((t) => t.tradeStatus === tradeStatus);

    trades.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    return NextResponse.json({ success: true, trades });
  } catch (error: unknown) {
    if (isFirestoreQuotaError(error)) {
      return NextResponse.json(
        { success: false, error: getFirestoreQuotaMessage() },
        { status: 429 }
      );
    }
    const message = error instanceof Error ? error.message : "Internal Server Error";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
