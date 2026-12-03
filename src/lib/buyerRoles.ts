/**
 * Server-Side Buyer Role Resolution Helper
 *
 * Determines the authoritative platform identity role(s) held by an
 * authenticated Firebase user across `users`, `farms`, `cooperative_*`,
 * `agent_profiles`, `warehouse_facilities`, and `admins`.
 */

import { firebaseAdminDb } from "@/lib/firebaseAdmin";
import { CertificateHolderType } from "@/types/traceability";

const VALID_BUYER_ROLES = new Set<string>([
  "farmer",
  "cooperative",
  "agent",
  "warehouse",
  "buyer",
  "admin",
]);

const ROLE_ORDER: CertificateHolderType[] = [
  "cooperative",
  "agent",
  "warehouse",
  "farmer",
  "buyer",
  "admin",
];

function normalizeValidRole(val: unknown): CertificateHolderType | null {
  if (typeof val !== "string") return null;
  const clean = val.trim().toLowerCase();
  return VALID_BUYER_ROLES.has(clean) ? (clean as CertificateHolderType) : null;
}

export interface UserBuyerRolesResult {
  roles: CertificateHolderType[];
  primaryRole: CertificateHolderType;
}

/**
 * Resolves all verified identity roles owned by `uid` from Firestore.
 * Guarantees that affiliated member farmers do not falsely inherit "cooperative"
 * unless they explicitly hold cooperative credentials/admin records.
 */
export async function resolveUserBuyerRoles(
  uid: string
): Promise<UserBuyerRolesResult> {
  const cleanUid = uid.trim();
  if (!cleanUid) {
    return { roles: ["buyer"], primaryRole: "buyer" };
  }

  const [
    userSnap,
    adminSnap,
    coopProfByIdSnap,
    coopProfByUidSnap,
    coopProfQuerySnap,
    coopAdminSnap,
    coopUserSnap,
    coopCreatedSnap,
    orgAdminSnap,
    orgUserSnap,
    orgCreatedSnap,
    agentByIdSnap,
    agentByUidSnap,
    agentQuerySnap,
    whByManagerSnap,
    whByUserSnap,
    farmerFarmSnap,
  ] = await Promise.all([
    firebaseAdminDb.collection("users").doc(cleanUid).get().catch(() => null),
    firebaseAdminDb.collection("admins").doc(cleanUid).get().catch(() => null),
    firebaseAdminDb
      .collection("cooperative_profiles")
      .doc(`coop_usr_${cleanUid}`)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperative_profiles")
      .doc(cleanUid)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperative_profiles")
      .where("userId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperatives")
      .where("adminId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperatives")
      .where("userId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperatives")
      .where("createdBy", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperative_organizations")
      .where("adminId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperative_organizations")
      .where("userId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("cooperative_organizations")
      .where("createdBy", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("agent_profiles")
      .doc(`agt_usr_${cleanUid}`)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("agent_profiles")
      .doc(cleanUid)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("agent_profiles")
      .where("userId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("warehouse_facilities")
      .where("managerUserId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("warehouse_facilities")
      .where("userId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
    firebaseAdminDb
      .collection("farms")
      .where("farmerId", "==", cleanUid)
      .limit(1)
      .get()
      .catch(() => null),
  ]);

  const roleSet = new Set<CertificateHolderType>();
  let explicitPrimary: CertificateHolderType | null = null;

  if (userSnap && userSnap.exists) {
    const u = userSnap.data() || {};
    const mainRole = normalizeValidRole(u.role);
    const accRole = normalizeValidRole(u.accountType);

    if (mainRole) {
      roleSet.add(mainRole);
      explicitPrimary = mainRole;
    }
    if (accRole) {
      roleSet.add(accRole);
      if (!explicitPrimary) explicitPrimary = accRole;
    }
    if (u.isCooperative === true) {
      roleSet.add("cooperative");
    }
    if (Array.isArray(u.roles)) {
      for (const item of u.roles) {
        const r = normalizeValidRole(item);
        if (r) roleSet.add(r);
      }
    }
  }

  if (adminSnap && adminSnap.exists) {
    roleSet.add("admin");
  }

  const hasCoopRecord = Boolean(
    (coopProfByIdSnap && coopProfByIdSnap.exists) ||
      (coopProfByUidSnap && coopProfByUidSnap.exists) ||
      (coopProfQuerySnap && !coopProfQuerySnap.empty) ||
      (coopAdminSnap && !coopAdminSnap.empty) ||
      (coopUserSnap && !coopUserSnap.empty) ||
      (coopCreatedSnap && !coopCreatedSnap.empty) ||
      (orgAdminSnap && !orgAdminSnap.empty) ||
      (orgUserSnap && !orgUserSnap.empty) ||
      (orgCreatedSnap && !orgCreatedSnap.empty)
  );
  if (hasCoopRecord) {
    roleSet.add("cooperative");
  }

  const hasAgentRecord = Boolean(
    (agentByIdSnap && agentByIdSnap.exists) ||
      (agentByUidSnap && agentByUidSnap.exists) ||
      (agentQuerySnap && !agentQuerySnap.empty)
  );
  if (hasAgentRecord) {
    roleSet.add("agent");
  }

  const hasWarehouseRecord = Boolean(
    (whByManagerSnap && !whByManagerSnap.empty) ||
      (whByUserSnap && !whByUserSnap.empty)
  );
  if (hasWarehouseRecord) {
    roleSet.add("warehouse");
  }

  if (farmerFarmSnap && !farmerFarmSnap.empty) {
    roleSet.add("farmer");
  }

  if (roleSet.size === 0) {
    return { roles: ["buyer"], primaryRole: "buyer" };
  }

  const orderedRoles = ROLE_ORDER.filter((r) => roleSet.has(r));
  // Ensure primary role appears first if present in roleSet
  const primaryRole =
    explicitPrimary && roleSet.has(explicitPrimary)
      ? explicitPrimary
      : orderedRoles[0];

  const sortedRoles: CertificateHolderType[] = [
    primaryRole,
    ...orderedRoles.filter((r) => r !== primaryRole),
  ];

  return {
    roles: sortedRoles,
    primaryRole,
  };
}
