/**
 * Certificate Authorization Module (Role 3 Security Boundary)
 * Cocoa Traceability, Certificate & Cross-Border Export Platform
 *
 * Responsibilities:
 * - Establishes an explicit authorization dependency for sensitive certificate operations:
 *   - reviewCertificateApplication
 *   - approveCertificateApplication
 *   - rejectCertificateApplication
 *   - issueTraceCertificate
 *   - readInternalCertificateApplication
 * - Enforces the required security contract:
 *   - Unauthenticated caller -> HTTP 401
 *   - Authenticated but unauthorized caller -> HTTP 403
 *   - Authenticated and authorized caller -> Operation proceeds
 * - Integrates with existing Firestore authorization structures:
 *   - admins/{userId} collection (established in firestore.rules)
 *   - users/{userId} role attribute ('admin')
 *   - Pluggable verifier interface for integration when Role 1 formalizes the certification officer account.
 */

import { doc, getDoc, collection, query, where, getDocs } from "firebase/firestore";
import { db } from "@/lib/firebase";

export type CertificateOperation =
  | "review"
  | "approve"
  | "reject"
  | "issue"
  | "read_internal";

export type EntityAuthorityVerifier = (
  actorUid: string,
  holderId: string,
  holderType: string,
  action: "transfer" | "manage"
) => Promise<boolean> | boolean;

let customEntityVerifier: EntityAuthorityVerifier | null = null;

/**
 * Allows the authentication/authorization team to register an entity authority verifier
 * for organizational holders (cooperatives, agents, warehouses).
 */
export function setEntityAuthorityVerifier(
  verifier: EntityAuthorityVerifier | null
): void {
  customEntityVerifier = verifier;
}

/**
 * Asserts that the authenticated actor is authorized to act on behalf of the holding entity.
 * Fails closed if unauthorized.
 */
export async function assertActorCanActForHolder(
  actorUid: string,
  holderId: string,
  holderType: string,
  action: "transfer" | "manage" = "transfer"
): Promise<void> {
  if (!actorUid || !actorUid.trim()) {
    throw new Error("Authentication Required: You must be authenticated to perform this operation.");
  }
  if (!holderId || !holderId.trim()) {
    throw new Error("Validation Error: holderId is required for authorization verification.");
  }

  const cleanActorUid = actorUid.trim();
  const cleanHolderId = holderId.trim();

  // 1. Pluggable entity verifier override (if registered by Auth module or test suite)
  if (customEntityVerifier) {
    const isAuthorized = await customEntityVerifier(cleanActorUid, cleanHolderId, holderType, action);
    if (isAuthorized) return;
  }

  // 2. Server-side cooperative, admin & organizational membership check (via Admin SDK)
  if (typeof window === "undefined") {
    try {
      const { isCooperativeAuthorizedForHolding } = await import("@/lib/serverCooperativeAuth");
      const authorized = await isCooperativeAuthorizedForHolding(cleanActorUid, {
        holderId: cleanHolderId,
        holderType,
      });
      if (authorized) return;
    } catch {
      // Continue to client/fallback checks
    }
  }

  // 3. Platform Admins have universal operational authority
  try {
    const adminSnap = await getDoc(doc(db, "admins", cleanActorUid));
    if (adminSnap.exists()) return;
  } catch {
    // Continue
  }

  try {
    const userSnap = await getDoc(doc(db, "users", cleanActorUid));
    if (userSnap.exists()) {
      const userData = userSnap.data();
      if (userData?.role === "admin" || userData?.accountType === "admin") return;

      // Check organization membership link if present on user profile
      if (
        holderType !== "farmer" &&
        (cleanActorUid === cleanHolderId ||
          userData?.organizationId === cleanHolderId ||
          userData?.cooperativeId === cleanHolderId ||
          userData?.cooperativeOrgId === cleanHolderId ||
          userData?.agentId === cleanHolderId ||
          userData?.warehouseId === cleanHolderId)
      ) {
        return;
      }
    }
  } catch {
    // Continue
  }

  // Cooperative: Actor UID may directly match holding entity or belong to cooperative profile/org
  if (holderType === "cooperative") {
    if (cleanActorUid === cleanHolderId) return;
    try {
      const profileSnap = await getDoc(doc(db, "cooperative_profiles", cleanActorUid));
      if (profileSnap.exists() && profileSnap.data()?.cooperativeOrgId === cleanHolderId) {
        return;
      }
      const altProfile = await getDoc(doc(db, "cooperative_profiles", `coop_usr_${cleanActorUid}`));
      if (altProfile.exists() && altProfile.data()?.cooperativeOrgId === cleanHolderId) {
        return;
      }
    } catch {
      // Continue
    }
  }

  // 4. Farmer: Personal holding, actor must match farmer UID OR actor is authorized cooperative for this farmer
  if (holderType === "farmer") {
    if (cleanActorUid === cleanHolderId) return;

    try {
      const userSnap = await getDoc(doc(db, "users", cleanActorUid));
      if (userSnap.exists()) {
        const userData = userSnap.data();
        const role = userData?.role || userData?.accountType;
        const coopOrgId = userData?.cooperativeOrgId || userData?.cooperativeId;

        if (role === "cooperative" || userData?.isCooperative) {
          const directKey1 = `${cleanHolderId}_${cleanActorUid}`;
          const assocSnap1 = await getDoc(doc(db, "farmerCooperativeAssociations", directKey1));
          if (assocSnap1.exists() && assocSnap1.data()?.status === "active") return;

          if (coopOrgId) {
            const directKey2 = `${cleanHolderId}_${coopOrgId}`;
            const assocSnap2 = await getDoc(doc(db, "farmerCooperativeAssociations", directKey2));
            if (assocSnap2.exists() && assocSnap2.data()?.status === "active") return;
          }

          const qAssoc = query(
            collection(db, "farmerCooperativeAssociations"),
            where("farmerId", "==", cleanHolderId),
            where("status", "==", "active")
          );
          const qAssocSnap = await getDocs(qAssoc);
          for (const d of qAssocSnap.docs) {
            const data = d.data();
            if (
              data.cooperativeUserId === cleanActorUid ||
              data.cooperativeOrgId === cleanActorUid ||
              (coopOrgId && data.cooperativeOrgId === coopOrgId)
            ) {
              return;
            }
          }

          const qMem = query(
            collection(db, "cooperative_memberships"),
            where("farmerId", "==", cleanHolderId),
            where("status", "==", "active")
          );
          const qMemSnap = await getDocs(qMem);
          for (const d of qMemSnap.docs) {
            const data = d.data();
            if (
              (coopOrgId && data.cooperativeOrgId === coopOrgId) ||
              data.cooperativeOrgId === cleanActorUid
            ) {
              return;
            }
          }
        }
      }
    } catch {
      // Continue
    }

    throw new Error(
      `Authorization Error: Actor "${cleanActorUid}" is not authorized to act on behalf of farmer "${cleanHolderId}".`
    );
  }

  // 5. Organizational holder (Cooperative, Agent, Warehouse):
  throw new Error(
    `Authorization Error: Actor "${cleanActorUid}" is not authorized to act on behalf of ${holderType} entity "${cleanHolderId}".`
  );
}

export type DestinationEntityValidator = (
  holderId: string,
  holderType: string
) => Promise<boolean> | boolean;

let customDestinationValidator: DestinationEntityValidator | null = null;

/**
 * Registers an entity validator for destination holding verification.
 */
export function setDestinationEntityValidator(
  validator: DestinationEntityValidator | null
): void {
  customDestinationValidator = validator;
}

/**
 * Asserts that the destination entity is valid, supported, and exists according to the project's entity model.
 * Fails safely: does NOT accept arbitrary unverified entity IDs or create missing entities.
 */
export async function assertDestinationEntityValid(
  destinationHolderId: string,
  destinationHolderType: string
): Promise<void> {
  if (!destinationHolderId || !destinationHolderId.trim()) {
    throw new Error("Validation Error: destinationHolderId is required.");
  }
  if (!destinationHolderType || !destinationHolderType.trim()) {
    throw new Error("Validation Error: destinationHolderType is required.");
  }

  const cleanHolderId = destinationHolderId.trim();
  const cleanType = destinationHolderType.trim().toLowerCase();

  const supportedTypes = ["farmer", "cooperative", "agent", "warehouse"];
  if (!supportedTypes.includes(cleanType)) {
    throw new Error(
      `Validation Error: destinationHolderType "${destinationHolderType}" is not supported. Supported types: ${supportedTypes.join(", ")}.`
    );
  }

  // 1. Pluggable entity validator (registered by Auth/Actor module or test suite)
  if (customDestinationValidator) {
    const isValid = await customDestinationValidator(cleanHolderId, cleanType);
    if (!isValid) {
      throw new Error(
        `Destination Entity Error: Destination entity "${cleanHolderId}" of type "${cleanType}" does not exist or could not be verified.`
      );
    }
    return;
  }

  // 2. Server-side entity verification via Admin SDK when running on server
  if (typeof window === "undefined") {
    try {
      const { firebaseAdminDb } = await import("@/lib/firebaseAdmin");

      if (cleanType === "farmer") {
        const userSnap = await firebaseAdminDb.collection("users").doc(cleanHolderId).get();
        if (userSnap.exists) {
          const userData = userSnap.data();
          const role = userData?.role || userData?.accountType;
          if (!role || role === "farmer") return;
          throw new Error(
            `Destination Entity Error: Destination user "${cleanHolderId}" has role "${role}", which does not match requested destinationHolderType "farmer".`
          );
        }
      } else if (cleanType === "cooperative") {
        const [coopSnap, orgCoopSnap, orgSnap, userSnap, profQuerySnap] = await Promise.all([
          firebaseAdminDb.collection("cooperatives").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("cooperative_organizations").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("organizations").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("users").doc(cleanHolderId).get(),
          firebaseAdminDb
            .collection("cooperative_profiles")
            .where("cooperativeOrgId", "==", cleanHolderId)
            .limit(1)
            .get(),
        ]);

        if (coopSnap.exists) {
          const coopData = coopSnap.data();
          if (coopData?.type && coopData.type !== "cooperative") {
            throw new Error(
              `Destination Entity Error: Cooperative entity "${cleanHolderId}" has mismatched type "${coopData.type}", which does not match requested destinationHolderType "cooperative".`
            );
          }
          return;
        }
        if (orgCoopSnap.exists || !profQuerySnap.empty) {
          return;
        }
        if (orgSnap.exists) {
          const orgData = orgSnap.data();
          const orgType = String(orgData?.type || orgData?.organizationType || "").toLowerCase();
          if (orgType && orgType !== "cooperative") {
            throw new Error(
              `Destination Entity Error: Organization entity "${cleanHolderId}" has type "${orgType}", which does not match requested destinationHolderType "cooperative".`
            );
          }
          return;
        }
        if (userSnap.exists) {
          const uData = userSnap.data();
          const uRole = String(uData?.role || uData?.accountType || "").toLowerCase();
          if (uRole === "cooperative" || uData?.isCooperative === true) {
            return;
          }
        }
      } else if (cleanType === "agent") {
        const [agentSnap, orgSnap, userSnap] = await Promise.all([
          firebaseAdminDb.collection("agents").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("organizations").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("users").doc(cleanHolderId).get(),
        ]);
        if (agentSnap.exists) {
          const agentData = agentSnap.data();
          if (agentData?.type && agentData.type !== "agent") {
            throw new Error(
              `Destination Entity Error: Agent entity "${cleanHolderId}" has mismatched type "${agentData.type}", which does not match requested destinationHolderType "agent".`
            );
          }
          return;
        }
        if (orgSnap.exists) {
          const orgData = orgSnap.data();
          const orgType = String(orgData?.type || orgData?.organizationType || "").toLowerCase();
          if (orgType && orgType !== "agent") {
            throw new Error(
              `Destination Entity Error: Organization entity "${cleanHolderId}" has type "${orgType}", which does not match requested destinationHolderType "agent".`
            );
          }
          return;
        }
        if (userSnap.exists && (userSnap.data()?.role === "agent" || userSnap.data()?.accountType === "agent")) {
          return;
        }
      } else if (cleanType === "warehouse") {
        const [whSnap, userSnap] = await Promise.all([
          firebaseAdminDb.collection("warehouses").doc(cleanHolderId).get(),
          firebaseAdminDb.collection("users").doc(cleanHolderId).get(),
        ]);
        if (whSnap.exists) {
          const whData = whSnap.data();
          if (whData?.type && whData.type !== "warehouse") {
            throw new Error(
              `Destination Entity Error: Warehouse entity "${cleanHolderId}" has mismatched type "${whData.type}", which does not match requested destinationHolderType "warehouse".`
            );
          }
          return;
        }
        if (userSnap.exists && (userSnap.data()?.role === "warehouse" || userSnap.data()?.accountType === "warehouse")) {
          return;
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Destination Entity Error")) throw err;
    }
  }

  // 3. Default entity checks against client Firestore fallback:
  if (cleanType === "farmer") {
    try {
      const userSnap = await getDoc(doc(db, "users", cleanHolderId));
      if (userSnap.exists()) {
        const userData = userSnap.data();
        const role = userData?.role || userData?.accountType;
        if (!role || role === "farmer") {
          return;
        }
        throw new Error(
          `Destination Entity Error: Destination user "${cleanHolderId}" has role "${role}", which does not match requested destinationHolderType "farmer".`
        );
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Destination Entity Error")) throw err;
    }
  } else if (cleanType === "cooperative") {
    try {
      const coopSnap = await getDoc(doc(db, "cooperatives", cleanHolderId));
      if (coopSnap.exists()) {
        const coopData = coopSnap.data();
        if (coopData?.type && coopData.type !== "cooperative") {
          throw new Error(
            `Destination Entity Error: Cooperative entity "${cleanHolderId}" has mismatched type "${coopData.type}", which does not match requested destinationHolderType "cooperative".`
          );
        }
        return;
      }
      const coopOrgSnap = await getDoc(doc(db, "cooperative_organizations", cleanHolderId));
      if (coopOrgSnap.exists()) {
        return;
      }
      const orgSnap = await getDoc(doc(db, "organizations", cleanHolderId));
      if (orgSnap.exists()) {
        const orgData = orgSnap.data();
        const orgType = (orgData?.type || orgData?.organizationType || "").toLowerCase();
        if (orgType && orgType !== "cooperative") {
          throw new Error(
            `Destination Entity Error: Organization entity "${cleanHolderId}" has type "${orgType}", which does not match requested destinationHolderType "cooperative".`
          );
        }
        return;
      }
      const userSnap = await getDoc(doc(db, "users", cleanHolderId));
      if (userSnap.exists()) {
        const uData = userSnap.data();
        const uRole = String(uData?.role || uData?.accountType || "").toLowerCase();
        if (uRole === "cooperative" || uData?.isCooperative === true) {
          return;
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Destination Entity Error")) throw err;
    }
  } else if (cleanType === "agent") {
    try {
      const agentSnap = await getDoc(doc(db, "agents", cleanHolderId));
      if (agentSnap.exists()) {
        const agentData = agentSnap.data();
        if (agentData?.type && agentData.type !== "agent") {
          throw new Error(
            `Destination Entity Error: Agent entity "${cleanHolderId}" has mismatched type "${agentData.type}", which does not match requested destinationHolderType "agent".`
          );
        }
        return;
      }
      const orgSnap = await getDoc(doc(db, "organizations", cleanHolderId));
      if (orgSnap.exists()) {
        const orgData = orgSnap.data();
        const orgType = (orgData?.type || orgData?.organizationType || "").toLowerCase();
        if (orgType && orgType !== "agent") {
          throw new Error(
            `Destination Entity Error: Organization entity "${cleanHolderId}" has type "${orgType}", which does not match requested destinationHolderType "agent".`
          );
        }
        return;
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Destination Entity Error")) throw err;
    }
  } else if (cleanType === "warehouse") {
    try {
      const whSnap = await getDoc(doc(db, "warehouses", cleanHolderId));
      if (whSnap.exists()) {
        const whData = whSnap.data();
        if (whData?.type && whData.type !== "warehouse") {
          throw new Error(
            `Destination Entity Error: Warehouse entity "${cleanHolderId}" has mismatched type "${whData.type}", which does not match requested destinationHolderType "warehouse".`
          );
        }
        return;
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Destination Entity Error")) throw err;
    }
  }

  // Fail safe: If the entity cannot be verified and no validator approved it, fail safely
  throw new Error(
    `Destination Entity Error: Destination entity "${cleanHolderId}" of type "${cleanType}" does not exist or could not be verified.`
  );
}

export type CertificateAuthorityVerifier = (
  userId: string,
  operation: CertificateOperation
) => Promise<boolean> | boolean;

let customVerifier: CertificateAuthorityVerifier | null = null;

/**
 * Allows the authentication/authorization team to register a custom verifier
 * without altering Role 3 domain logic.
 */
export function setCertificateAuthorityVerifier(
  verifier: CertificateAuthorityVerifier | null
): void {
  customVerifier = verifier;
}

/**
 * Checks whether an authenticated Firebase UID is authorized to perform
 * a sensitive certificate operation.
 */
export async function isAuthorizedForCertificateOperation(
  userId: string,
  operation: CertificateOperation
): Promise<boolean> {
  if (!userId || typeof userId !== "string" || !userId.trim()) {
    return false;
  }

  const cleanUserId = userId.trim();

  // 1. Pluggable verifier override (if registered by Auth module or test suite)
  if (customVerifier) {
    try {
      const authorized = await customVerifier(cleanUserId, operation);
      return Boolean(authorized);
    } catch {
      return false;
    }
  }

  // 2. Server-side check via Admin SDK when running on server
  if (typeof window === "undefined") {
    try {
      const { getCooperativeActorInfo } = await import("@/lib/serverCooperativeAuth");
      const actorInfo = await getCooperativeActorInfo(cleanUserId);
      if (actorInfo.isAdmin) return true;

      const { firebaseAdminDb } = await import("@/lib/firebaseAdmin");
      const userSnap = await firebaseAdminDb.collection("users").doc(cleanUserId).get();
      if (userSnap.exists && userSnap.data()?.isCertificateAuthority === true) {
        return true;
      }

      if (operation === "read_internal" && (actorInfo.isCooperative || actorInfo.cooperativeOrgIds.length > 0)) {
        return true;
      }
    } catch {
      // Continue to client fallback checks
    }
  }

  // 3. Check admins/{userId} collection (recognized by firestore.rules)
  try {
    const adminSnap = await getDoc(doc(db, "admins", cleanUserId));
    if (adminSnap.exists()) {
      return true;
    }
  } catch {
    // Continue to next check
  }

  // 4. Check users/{userId} document for 'admin' role or certificate authority capability
  try {
    const userSnap = await getDoc(doc(db, "users", cleanUserId));
    if (userSnap.exists()) {
      const userData = userSnap.data();
      if (userData?.role === "admin" || userData?.isCertificateAuthority === true || userData?.accountType === "admin") {
        return true;
      }
      if (
        operation === "read_internal" &&
        (userData?.role === "cooperative" || userData?.isCooperative === true || userData?.accountType === "cooperative")
      ) {
        return true;
      }
    }
  } catch {
    // Continue
  }

  // 5. Check cooperative_profiles for read_internal
  if (operation === "read_internal") {
    try {
      const coopSnap = await getDoc(doc(db, "cooperative_profiles", cleanUserId));
      if (coopSnap.exists() && coopSnap.data()?.status === "active") {
        return true;
      }
      const altCoopSnap = await getDoc(doc(db, "cooperative_profiles", `coop_usr_${cleanUserId}`));
      if (altCoopSnap.exists() && altCoopSnap.data()?.status === "active") {
        return true;
      }
    } catch {
      // Continue
    }
  }

  // Default deny: ordinary authenticated users (standard farmers, buyers, etc.)
  // are NOT authorized to review, approve, reject, or issue certificates.
  return false;
}

/**
 * Asserts that the authenticated user is authorized for the given certificate operation.
 * Throws an explicit Authorization Error if unauthorized.
 */
export async function assertAuthorizedForCertificateOperation(
  userId: string,
  operation: CertificateOperation
): Promise<void> {
  const authorized = await isAuthorizedForCertificateOperation(userId, operation);
  if (!authorized) {
    throw new Error(
      `Authorization Error: User "${userId}" is not authorized to perform certificate operation "${operation}".`
    );
  }
}
