import { firebaseAdminAuth, firebaseAdminDb } from "@/lib/firebaseAdmin";

export interface CooperativeActorInfo {
  isCooperative: boolean;
  isAdmin: boolean;
  cooperativeOrgIds: string[];
  primaryOrgId?: string;
}

/**
 * Checks if a user has platform administrator privileges via custom claims or admin documents.
 */
export async function isPlatformAdmin(userId: string): Promise<boolean> {
  if (!userId || !userId.trim()) return false;
  const cleanUid = userId.trim();

  try {
    const userRecord = await firebaseAdminAuth.getUser(cleanUid);
    if (userRecord.customClaims?.admin === true) {
      return true;
    }
  } catch {
    // Continue to database check
  }

  try {
    const adminDoc = await firebaseAdminDb.collection("admins").doc(cleanUid).get();
    if (adminDoc.exists) return true;

    const userDoc = await firebaseAdminDb.collection("users").doc(cleanUid).get();
    if (userDoc.exists) {
      const role = userDoc.data()?.role || userDoc.data()?.accountType;
      if (role === "admin") return true;
    }
  } catch {
    // Fails safe
  }

  return false;
}

/**
 * Retrieves cooperative profile and associated cooperative organization IDs for an actor.
 */
export async function getCooperativeActorInfo(userId: string): Promise<CooperativeActorInfo> {
  if (!userId || !userId.trim()) {
    return { isCooperative: false, isAdmin: false, cooperativeOrgIds: [] };
  }
  const cleanUid = userId.trim();

  const isAdmin = await isPlatformAdmin(cleanUid);

  const orgIds = new Set<string>();
  let isCoop = false;
  let primaryOrgId: string | undefined;

  try {
    // Check users collection
    const userDoc = await firebaseAdminDb.collection("users").doc(cleanUid).get();
    if (userDoc.exists) {
      const uData = userDoc.data();
      const role = uData?.role || uData?.accountType;
      if (
        role === "cooperative" ||
        uData?.isCooperative === true ||
        uData?.accountType === "cooperative"
      ) {
        isCoop = true;
        // The user ID itself can act as a direct cooperative holder ID
        orgIds.add(cleanUid);
      }
      if (uData?.cooperativeOrgId) {
        orgIds.add(String(uData.cooperativeOrgId));
        primaryOrgId = String(uData.cooperativeOrgId);
      }
      if (uData?.cooperativeId) {
        orgIds.add(String(uData.cooperativeId));
      }
      if (uData?.organizationId) {
        orgIds.add(String(uData.organizationId));
      }
    }
  } catch {
    // Continue
  }

  try {
    // Check cooperative_profiles collection (by UID, coop_usr_UID, or userId field)
    const [profileSnap, altProfileSnap, queryProfileSnap] = await Promise.all([
      firebaseAdminDb.collection("cooperative_profiles").doc(cleanUid).get(),
      firebaseAdminDb.collection("cooperative_profiles").doc(`coop_usr_${cleanUid}`).get(),
      firebaseAdminDb.collection("cooperative_profiles").where("userId", "==", cleanUid).get(),
    ]);

    for (const snap of [profileSnap, altProfileSnap, ...queryProfileSnap.docs]) {
      if (!snap.exists) continue;
      const pData = snap.data();
      isCoop = true;
      orgIds.add(cleanUid);
      if (pData?.cooperativeOrgId) {
        orgIds.add(String(pData.cooperativeOrgId));
        if (!primaryOrgId) primaryOrgId = String(pData.cooperativeOrgId);
      }
    }
  } catch {
    // Continue
  }

  try {
    // Check cooperatives or cooperative_organizations created by, administered by, or linked to user
    const [
      coopCreatedSnap,
      coopAdminSnap,
      coopUserSnap,
      orgCreatedSnap,
      orgAdminSnap,
      orgUserSnap,
    ] = await Promise.all([
      firebaseAdminDb.collection("cooperatives").where("createdBy", "==", cleanUid).get(),
      firebaseAdminDb.collection("cooperatives").where("adminId", "==", cleanUid).get(),
      firebaseAdminDb.collection("cooperatives").where("userId", "==", cleanUid).get(),
      firebaseAdminDb.collection("cooperative_organizations").where("createdBy", "==", cleanUid).get(),
      firebaseAdminDb.collection("cooperative_organizations").where("adminId", "==", cleanUid).get(),
      firebaseAdminDb.collection("cooperative_organizations").where("userId", "==", cleanUid).get(),
    ]);

    for (const snap of [coopCreatedSnap, coopAdminSnap, coopUserSnap]) {
      snap.forEach((doc) => {
        isCoop = true;
        orgIds.add(doc.id);
        const data = doc.data();
        if (data?.id) orgIds.add(String(data.id));
        if (!primaryOrgId) primaryOrgId = doc.id;
      });
    }

    for (const snap of [orgCreatedSnap, orgAdminSnap, orgUserSnap]) {
      snap.forEach((doc) => {
        isCoop = true;
        orgIds.add(doc.id);
        const data = doc.data();
        const resolvedId = data?.id ? String(data.id) : doc.id;
        orgIds.add(resolvedId);
        if (!primaryOrgId) primaryOrgId = resolvedId;
      });
    }
  } catch {
    // Continue
  }

  if (isCoop) {
    orgIds.add(cleanUid);
  }

  return {
    isCooperative: isCoop,
    isAdmin,
    cooperativeOrgIds: Array.from(orgIds),
    primaryOrgId,
  };
}

function isInactiveAssociationStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  const s = status.trim().toLowerCase();
  return s === "withdrawn" || s === "inactive" || s === "revoked" || s === "declined";
}

/**
 * Checks whether an actor is authorized for a specific farmer (either owner, admin, or affiliated cooperative).
 */
export async function isCooperativeAuthorizedForFarmer(
  actorUserId: string,
  farmerId: string
): Promise<boolean> {
  if (!actorUserId || !farmerId) return false;
  const cleanActor = actorUserId.trim();
  const cleanFarmer = farmerId.trim();

  if (cleanActor === cleanFarmer) return true;

  const actorInfo = await getCooperativeActorInfo(cleanActor);
  if (actorInfo.isAdmin) return true;
  if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) return false;

  const coopIds = new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]);

  try {
    // 1. Direct composite key lookup in farmerCooperativeAssociations
    for (const cId of coopIds) {
      const directKey = `${cleanFarmer}_${cId}`;
      const assocSnap = await firebaseAdminDb
        .collection("farmerCooperativeAssociations")
        .doc(directKey)
        .get();
      if (assocSnap.exists && !isInactiveAssociationStatus(assocSnap.data()?.status)) {
        return true;
      }
    }

    // 2. Query farmerCooperativeAssociations by farmerId
    const assocQuery = await firebaseAdminDb
      .collection("farmerCooperativeAssociations")
      .where("farmerId", "==", cleanFarmer)
      .get();

    for (const doc of assocQuery.docs) {
      const data = doc.data();
      if (isInactiveAssociationStatus(data.status)) continue;
      if (
        (typeof data.cooperativeUserId === "string" && coopIds.has(data.cooperativeUserId)) ||
        (typeof data.cooperativeOrgId === "string" && coopIds.has(data.cooperativeOrgId)) ||
        (typeof data.cooperativeId === "string" && coopIds.has(data.cooperativeId))
      ) {
        return true;
      }
    }

    // 3. Query cooperative_memberships by farmerId
    const memQuery = await firebaseAdminDb
      .collection("cooperative_memberships")
      .where("farmerId", "==", cleanFarmer)
      .get();

    for (const doc of memQuery.docs) {
      const data = doc.data();
      if (isInactiveAssociationStatus(data.status)) continue;
      if (
        (typeof data.cooperativeOrgId === "string" && coopIds.has(data.cooperativeOrgId)) ||
        (typeof data.cooperativeId === "string" && coopIds.has(data.cooperativeId)) ||
        (typeof data.cooperativeUserId === "string" && coopIds.has(data.cooperativeUserId))
      ) {
        return true;
      }
    }

    // 4. Check user profile of the farmer
    const farmerUserDoc = await firebaseAdminDb.collection("users").doc(cleanFarmer).get();
    if (farmerUserDoc.exists) {
      const fData = farmerUserDoc.data();
      if (
        (typeof fData?.cooperativeOrgId === "string" && coopIds.has(fData.cooperativeOrgId)) ||
        (typeof fData?.cooperativeId === "string" && coopIds.has(fData.cooperativeId)) ||
        (typeof fData?.cooperativeUserId === "string" && coopIds.has(fData.cooperativeUserId))
      ) {
        return true;
      }
    }

    // 5. Check if any farm registered to this farmer explicitly lists this cooperative
    const farmQuery = await firebaseAdminDb
      .collection("farms")
      .where("farmerId", "==", cleanFarmer)
      .limit(20)
      .get();

    for (const farmDoc of farmQuery.docs) {
      const f = farmDoc.data();
      if (
        (typeof f.cooperativeUserId === "string" && coopIds.has(f.cooperativeUserId)) ||
        (typeof f.cooperativeOrgId === "string" && coopIds.has(f.cooperativeOrgId)) ||
        (typeof f.cooperativeId === "string" && coopIds.has(f.cooperativeId))
      ) {
        return true;
      }
    }
  } catch (err) {
    console.warn("isCooperativeAuthorizedForFarmer check notice:", err);
  }

  return false;
}

/**
 * Checks whether an actor is authorized for a specific farm (as farmer, admin, or affiliated cooperative).
 */
export async function isCooperativeAuthorizedForFarm(
  actorUserId: string,
  farm: Record<string, unknown>
): Promise<boolean> {
  if (!actorUserId || !farm) return false;
  const cleanActor = actorUserId.trim();

  const farmerId = typeof farm.farmerId === "string" ? farm.farmerId.trim() : "";
  if (farmerId && cleanActor === farmerId) return true;

  const actorInfo = await getCooperativeActorInfo(cleanActor);
  if (actorInfo.isAdmin) return true;
  if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) return false;

  const coopIds = new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]);
  const farmId =
    typeof farm.farmId === "string" && farm.farmId.trim()
      ? farm.farmId.trim()
      : typeof farm.id === "string" && farm.id.trim()
        ? farm.id.trim()
        : "";

  // Check direct farm fields
  if (
    (typeof farm.cooperativeUserId === "string" && coopIds.has(farm.cooperativeUserId)) ||
    (typeof farm.cooperativeOrgId === "string" && coopIds.has(farm.cooperativeOrgId)) ||
    (typeof farm.cooperativeId === "string" && coopIds.has(farm.cooperativeId))
  ) {
    return true;
  }

  // Check if farm cooperativeOrgId contains cooperative ID string
  if (typeof farm.cooperativeOrgId === "string") {
    for (const cId of coopIds) {
      if (cId && farm.cooperativeOrgId.includes(cId)) return true;
    }
  }

  // Check farmer affiliation while respecting explicit single_farm delegation scope
  if (farmerId) {
    try {
      const assocQuery = await firebaseAdminDb
        .collection("farmerCooperativeAssociations")
        .where("farmerId", "==", farmerId)
        .get();

      const matchingAssocs = assocQuery.docs
        .map((d) => d.data())
        .filter(
          (data) =>
            !isInactiveAssociationStatus(data.status) &&
            ((typeof data.cooperativeUserId === "string" && coopIds.has(data.cooperativeUserId)) ||
              (typeof data.cooperativeOrgId === "string" && coopIds.has(data.cooperativeOrgId)) ||
              (typeof data.cooperativeId === "string" && coopIds.has(data.cooperativeId)))
        );

      if (matchingAssocs.length > 0) {
        for (const assoc of matchingAssocs) {
          const scope = typeof assoc.farmScope === "string" ? assoc.farmScope.toLowerCase() : "all";
          const delegated = Array.isArray(assoc.delegatedFarmIds)
            ? assoc.delegatedFarmIds.map((x: unknown) => String(x))
            : [];
          if (
            scope !== "single_farm" ||
            delegated.includes("ALL") ||
            assoc.manageEverything === true && delegated.length === 0 ||
            !farmId ||
            delegated.includes(farmId)
          ) {
            return true;
          }
        }
        return false;
      }
    } catch (err) {
      console.warn("isCooperativeAuthorizedForFarm association scope notice:", err);
    }

    return isCooperativeAuthorizedForFarmer(cleanActor, farmerId);
  }

  return false;
}

/**
 * Checks whether an actor is authorized to access or manage a CertificateHolding.
 */
export async function isCooperativeAuthorizedForHolding(
  actorUserId: string,
  holding: { holderId?: string; holderType?: string; lotId?: string }
): Promise<boolean> {
  if (!actorUserId || !holding || !holding.holderId) return false;
  const cleanActor = actorUserId.trim();
  const cleanHolderId = holding.holderId.trim();

  if (cleanActor === cleanHolderId) return true;

  const actorInfo = await getCooperativeActorInfo(cleanActor);
  if (actorInfo.isAdmin) return true;

  const coopIds = new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]);
  if (coopIds.has(cleanHolderId)) return true;

  const holderType = (holding.holderType || "").toLowerCase();
  if (holderType === "farmer") {
    if (await isCooperativeAuthorizedForFarmer(cleanActor, cleanHolderId)) {
      return true;
    }

    // Fallback: check origin lot -> farm delegation
    if (holding.lotId && holding.lotId.trim()) {
      try {
        const lotSnap = await firebaseAdminDb.collection("cocoaLots").doc(holding.lotId.trim()).get();
        const lotData = lotSnap.exists ? lotSnap.data() : null;
        if (lotData && typeof lotData.farmId === "string" && lotData.farmId.trim()) {
          const farmSnap = await firebaseAdminDb.collection("farms").doc(lotData.farmId.trim()).get();
          if (farmSnap.exists) {
            const farmData = { ...(farmSnap.data() || {}), farmId: farmSnap.id };
            if (await isCooperativeAuthorizedForFarm(cleanActor, farmData)) {
              return true;
            }
          }
        }
      } catch {
        // Non-blocking fallback
      }
    }

    return false;
  }

  try {
    const userDoc = await firebaseAdminDb.collection("users").doc(cleanActor).get();
    if (userDoc.exists) {
      const uData = userDoc.data();
      if (
        uData?.organizationId === cleanHolderId ||
        uData?.cooperativeOrgId === cleanHolderId ||
        uData?.cooperativeId === cleanHolderId ||
        uData?.agentId === cleanHolderId ||
        uData?.warehouseId === cleanHolderId
      ) {
        return true;
      }
    }

    if (holderType === "cooperative") {
      const [coopDoc, orgDoc, coopProfileSnap] = await Promise.all([
        firebaseAdminDb.collection("cooperatives").doc(cleanHolderId).get(),
        firebaseAdminDb.collection("cooperative_organizations").doc(cleanHolderId).get(),
        firebaseAdminDb
          .collection("cooperative_profiles")
          .where("userId", "==", cleanActor)
          .where("cooperativeOrgId", "==", cleanHolderId)
          .limit(1)
          .get(),
      ]);

      if (!coopProfileSnap.empty) return true;

      for (const orgSnap of [coopDoc, orgDoc]) {
        if (!orgSnap.exists) continue;
        const d = orgSnap.data();
        if (d?.createdBy === cleanActor || d?.adminId === cleanActor || d?.userId === cleanActor) {
          return true;
        }
      }
    }

    const orgCollections =
      holderType === "agent"
        ? ["agents", "agent_organizations"]
        : holderType === "warehouse"
          ? ["warehouses", "warehouse_facilities", "warehouse_organizations"]
          : [];

    for (const col of orgCollections) {
      const orgSnap = await firebaseAdminDb.collection(col).doc(cleanHolderId).get();
      if (
        orgSnap.exists &&
        (orgSnap.data()?.createdBy === cleanActor ||
          orgSnap.data()?.adminId === cleanActor ||
          orgSnap.data()?.userId === cleanActor)
      ) {
        return true;
      }
    }
  } catch {
    // Non-blocking fallback
  }

  return false;
}

/**
 * Retrieves all affiliated member farmer IDs for a cooperative actor.
 */
export async function getAffiliatedFarmerIds(actorUserId: string): Promise<string[]> {
  const cleanActor = actorUserId.trim();
  const actorInfo = await getCooperativeActorInfo(cleanActor);
  if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) {
    return [];
  }

  const coopIds = Array.from(new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]));
  const farmerIds = new Set<string>();

  try {
    // 1. Query farmerCooperativeAssociations
    const assocSnaps = await Promise.all([
      ...coopIds.map((id) =>
        firebaseAdminDb
          .collection("farmerCooperativeAssociations")
          .where("cooperativeUserId", "==", id)
          .get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb
          .collection("farmerCooperativeAssociations")
          .where("cooperativeOrgId", "==", id)
          .get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb
          .collection("farmerCooperativeAssociations")
          .where("cooperativeId", "==", id)
          .get()
      ),
    ]);

    for (const snap of assocSnaps) {
      snap.forEach((doc) => {
        const d = doc.data();
        if (isInactiveAssociationStatus(d.status)) return;
        if (d.farmerId) farmerIds.add(d.farmerId);
      });
    }

    // 2. Query cooperative_memberships
    const memSnaps = await Promise.all([
      ...coopIds.map((id) =>
        firebaseAdminDb
          .collection("cooperative_memberships")
          .where("cooperativeOrgId", "==", id)
          .get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb
          .collection("cooperative_memberships")
          .where("cooperativeId", "==", id)
          .get()
      ),
    ]);

    for (const snap of memSnaps) {
      snap.forEach((doc) => {
        const d = doc.data();
        if (isInactiveAssociationStatus(d.status)) return;
        if (d.farmerId) farmerIds.add(d.farmerId);
      });
    }

    // 3. Query farms affiliated with this cooperative
    const farmSnaps = await Promise.all([
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeUserId", "==", id).get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeOrgId", "==", id).get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeId", "==", id).get()
      ),
    ]);

    for (const snap of farmSnaps) {
      snap.forEach((doc) => {
        const fid = doc.data().farmerId;
        if (fid) farmerIds.add(fid);
      });
    }
  } catch (err) {
    console.warn("Error resolving affiliated farmer IDs for cooperative:", err);
  }

  return Array.from(farmerIds);
}

/**
 * Retrieves all affiliated farm IDs for a cooperative actor.
 */
export async function getAffiliatedFarmIds(actorUserId: string): Promise<string[]> {
  const cleanActor = actorUserId.trim();
  const actorInfo = await getCooperativeActorInfo(cleanActor);
  if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) {
    return [];
  }

  const coopIds = Array.from(new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]));
  const farmIds = new Set<string>();

  try {
    // 1. Direct cooperative links on farms
    const farmSnaps = await Promise.all([
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeUserId", "==", id).get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeOrgId", "==", id).get()
      ),
      ...coopIds.map((id) =>
        firebaseAdminDb.collection("farms").where("cooperativeId", "==", id).get()
      ),
    ]);

    for (const snap of farmSnaps) {
      snap.forEach((doc) => farmIds.add(doc.id));
    }

    // 2. Farms belonging to affiliated farmers
    const memberFarmerIds = await getAffiliatedFarmerIds(cleanActor);
    const chunkedFarmers: string[][] = [];
    for (let i = 0; i < memberFarmerIds.length; i += 10) {
      chunkedFarmers.push(memberFarmerIds.slice(i, i + 10));
    }

    for (const chunk of chunkedFarmers) {
      if (chunk.length === 0) continue;
      const snap = await firebaseAdminDb
        .collection("farms")
        .where("farmerId", "in", chunk)
        .get();
      snap.forEach((doc) => farmIds.add(doc.id));
    }
  } catch (err) {
    console.warn("Error resolving affiliated farm IDs for cooperative:", err);
  }

  return Array.from(farmIds);
}
