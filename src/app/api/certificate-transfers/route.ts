/**
 * Certificate Transfers API Route
 * Endpoint: /api/certificate-transfers
 *
 * Provides a secure server-side boundary for Role 3:
 * - POST: Executes an atomic certificate transfer between eligible holders.
 * - GET: Queries transfer records by certificateId or holderId.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  initiateCertificateTransfer,
  listCertificateTransfersByCertificate,
  listCertificateTransfersByHolder,
} from "@/services/transferService";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { CertificateTransfer } from "@/types/traceability";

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

  // 2. Parse & Validate Payload
  try {
    const body = await req.json();

    const transfer = await initiateCertificateTransfer({
      ...body,
      actorUid: user.userId,
    });

    return NextResponse.json({
      success: true,
      transfer,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";

    const status = message.includes("Authentication Required")
      ? 401
      : message.includes("Authorization Error")
      ? 403
      : message.includes("Destination Entity Error")
      ? 422
      : message.includes("Unsupported Transfer Route") ||
        message.includes("Negotiation Required Error") ||
        message.includes("Validation Error")
      ? 400
      : message.includes("Quantity Error") || message.includes("Transfer Error")
      ? 409
      : 500;

    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

export async function GET(req: NextRequest) {
  let user: AuthenticatedUser | null = null;
  try {
    user = await getAuthenticatedUser(req);
  } catch {
    // Optional
  }

  try {
    const { searchParams } = new URL(req.url);
    const certificateId = searchParams.get("certificateId");
    const holderId = searchParams.get("holderId");

    if (certificateId) {
      try {
        const transfers = await listCertificateTransfersByCertificate(certificateId);
        return NextResponse.json({ success: true, transfers });
      } catch {
        const snap = await firebaseAdminDb
          .collection("certificateTransfers")
          .where("certificateId", "==", certificateId.trim())
          .get();
        const transfers = snap.docs.map((d) => d.data() as CertificateTransfer);
        return NextResponse.json({ success: true, transfers });
      }
    }

    if (holderId && (!user || holderId.trim() !== user.userId)) {
      const cleanId = holderId.trim();
      const [srcSnap, destSnap] = await Promise.all([
        firebaseAdminDb.collection("certificateTransfers").where("sourceHolderId", "==", cleanId).get(),
        firebaseAdminDb.collection("certificateTransfers").where("destinationHolderId", "==", cleanId).get(),
      ]);
      const map = new Map<string, CertificateTransfer>();
      srcSnap.docs.forEach((d) => map.set(d.id, d.data() as CertificateTransfer));
      destSnap.docs.forEach((d) => map.set(d.id, d.data() as CertificateTransfer));
      const transfers = Array.from(map.values()).sort((a, b) =>
        (b.completedAt || b.initiatedAt).localeCompare(a.completedAt || a.initiatedAt)
      );
      return NextResponse.json({ success: true, transfers });
    }

    if (user) {
      const {
        getAffiliatedFarmerIds,
        getCooperativeActorInfo,
      } = await import("@/lib/serverCooperativeAuth");

      const actorInfo = await getCooperativeActorInfo(user.userId);
      const targetHolders = new Set<string>([user.userId]);

      if (actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0) {
        actorInfo.cooperativeOrgIds.forEach((id) => targetHolders.add(id));
        const memberFarmerIds = await getAffiliatedFarmerIds(user.userId);
        memberFarmerIds.forEach((id) => targetHolders.add(id));
      }

      const map = new Map<string, CertificateTransfer>();
      const holderList = Array.from(targetHolders);

      for (let i = 0; i < holderList.length; i += 10) {
        const chunk = holderList.slice(i, i + 10);
        if (chunk.length === 0) continue;

        const [srcSnap, destSnap] = await Promise.all([
          firebaseAdminDb.collection("certificateTransfers").where("sourceHolderId", "in", chunk).get(),
          firebaseAdminDb.collection("certificateTransfers").where("destinationHolderId", "in", chunk).get(),
        ]);

        srcSnap.docs.forEach((d) => map.set(d.id, d.data() as CertificateTransfer));
        destSnap.docs.forEach((d) => map.set(d.id, d.data() as CertificateTransfer));
      }

      const transfers = Array.from(map.values()).sort((a, b) =>
        (b.completedAt || b.initiatedAt).localeCompare(a.completedAt || a.initiatedAt)
      );
      return NextResponse.json({ success: true, transfers });
    }

    return NextResponse.json(
      { success: false, error: "Query parameter 'certificateId' or 'holderId' is required." },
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
