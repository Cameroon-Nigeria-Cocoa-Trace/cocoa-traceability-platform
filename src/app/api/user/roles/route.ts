/**
 * Authenticated User Roles API Route
 * Endpoint: GET /api/user/roles
 *
 * Returns the verified identity role(s) held by the authenticated user
 * for Purchase Order issuance and role-locked buyer forms.
 */

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, AuthenticatedUser } from "@/lib/authServer";
import { resolveUserBuyerRoles } from "@/lib/buyerRoles";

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
    const { roles, primaryRole } = await resolveUserBuyerRoles(user.userId);
    return NextResponse.json({
      success: true,
      roles,
      primaryRole,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to load user roles.";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
