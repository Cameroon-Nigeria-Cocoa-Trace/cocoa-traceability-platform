/**
 * User Saved Signature API Route
 * Endpoint: GET / POST / PUT /api/user/signature
 *
 * Persists and retrieves the authenticated user's reusable Cloudinary signature
 * metadata on users/{uid}.savedSignature in Firestore.
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { validateSavedSignaturePayload } from "@/lib/signatureValidation";
import { SavedSignatureMetadata } from "@/types/traceability";

export async function GET(req: NextRequest) {
  let user: AuthenticatedUser;
  try {
    user = await getAuthenticatedUser(req);
  } catch (authError: unknown) {
    const authMessage = authError instanceof Error ? authError.message : "Authentication Required";
    return NextResponse.json({ success: false, error: authMessage }, { status: 401 });
  }

  try {
    const userSnap = await firebaseAdminDb.collection("users").doc(user.userId).get();
    const userData = userSnap.exists ? userSnap.data() : null;
    const savedSignature = (userData?.savedSignature as SavedSignatureMetadata | undefined) || null;

    return NextResponse.json({
      success: true,
      savedSignature,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to load saved signature.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

async function upsertUserSignature(req: NextRequest) {
  let user: AuthenticatedUser;
  try {
    user = await getAuthenticatedUser(req);
  } catch (authError: unknown) {
    const authMessage = authError instanceof Error ? authError.message : "Authentication Required";
    return NextResponse.json({ success: false, error: authMessage }, { status: 401 });
  }

  try {
    const body = await req.json();
    const savedSignature = validateSavedSignaturePayload(body);

    await firebaseAdminDb.collection("users").doc(user.userId).set(
      {
        savedSignature,
        updatedAt: savedSignature.updatedAt,
      },
      { merge: true }
    );

    return NextResponse.json({
      success: true,
      savedSignature,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to save signature.";
    const status = message.includes("Validation Error") ? 400 : 500;
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

export async function POST(req: NextRequest) {
  return upsertUserSignature(req);
}

export async function PUT(req: NextRequest) {
  return upsertUserSignature(req);
}
