/**
 * Approve Certificate Application API Route
 * Endpoint: POST /api/certificate-applications/[applicationId]/approve
 */

import { NextRequest, NextResponse } from "next/server";
import { approveCertificateApplication } from "@/services/certificateService";
import { issueApprovedApplicationWithFallback } from "@/lib/serverCertificateIssuance";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ applicationId: string }> }
) {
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
    const { applicationId } = await params;
    const application = await approveCertificateApplication(applicationId, user.userId);
    const certificate = await issueApprovedApplicationWithFallback(
      application.applicationId || applicationId,
      user.userId
    );

    return NextResponse.json({
      success: true,
      application,
      certificate,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    const status = message.includes("Authorization Error")
      ? 403
      : message.includes("not exist")
      ? 404
      : message.includes("State Transition Error") ||
        message.includes("Issuance Error") ||
        message.includes("Quantity Error") ||
        message.includes("Capacity Exceeded Error")
      ? 409
      : 500;

    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}
