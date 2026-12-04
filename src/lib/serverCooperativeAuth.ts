import { firebaseAdminAuth, firebaseAdminDb } from "@/lib/firebaseAdmin";

export interface CooperativeActorInfo {
  isCooperative: boolean;
  isAdmin: boolean;
  cooperativeOrgIds: string[];
  primaryOrgId?: string;
}

const AUTH_CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 500;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const adminCache = new Map<string, CacheEntry<boolean>>();
const adminInFlight = new Map<string, Promise<boolean>>();

const actorInfoCache = new Map<string, CacheEntry<CooperativeActorInfo>>();
const actorInfoInFlight = new Map<string, Promise<CooperativeActorInfo>>();

const farmerIdsCache = new Map<string, CacheEntry<string[]>>();
const farmerIdsInFlight = new Map<string, Promise<string[]>>();

const farmIdsCache = new Map<string, CacheEntry<string[]>>();
const farmIdsInFlight = new Map<string, Promise<string[]>>();

function getCached<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string
): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function setCached<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: T
): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
}

export function invalidateCooperativeAuthCache(userId?: string): void {
  if (userId && userId.trim()) {
    const clean = userId.trim();
    adminCache.delete(clean);
    actorInfoCache.delete(clean);
    farmerIdsCache.delete(clean);
    farmIdsCache.delete(clean);
  } else {
    adminCache.clear();
    actorInfoCache.clear();
    farmerIdsCache.clear();
    farmIdsCache.clear();
  }
}

/**
 * Checks if a user has platform administrator privileges via custom claims or admin documents.
 */
export async function isPlatformAdmin(userId: string): Promise<boolean> {
  if (!userId || !userId.trim()) return false;
  const cleanUid = userId.trim();

  const cached = getCached(adminCache, cleanUid);
  if (cached !== undefined) return cached;

  const existingPromise = adminInFlight.get(cleanUid);
  if (existingPromise) return existingPromise;

  const promise = (async (): Promise<boolean> => {
    try {
      const [userRecord, adminDoc, userDoc] = await Promise.all([
        firebaseAdminAuth.getUser(cleanUid).catch(() => null),
        firebaseAdminDb.collection("admins").doc(cleanUid).get().catch(() => null),
        firebaseAdminDb.collection("users").doc(cleanUid).get().catch(() => null),
      ]);

      let result = false;
      if (userRecord?.customClaims?.admin === true) {
        result = true;
      } else if (adminDoc?.exists) {
        result = true;
      } else if (userDoc?.exists) {
        const role = userDoc.data()?.role || userDoc.data()?.accountType;
        if (role === "admin") result = true;
      }

      // Only cache if at least one DB/auth source answered without failing all lookups
      if (userRecord !== null || adminDoc !== null || userDoc !== null) {
        setCached(adminCache, cleanUid, result);
      }
      return result;
    } finally {
      adminInFlight.delete(cleanUid);
    }
  })();

  adminInFlight.set(cleanUid, promise);
  return promise;
}

/**
 * Retrieves cooperative profile and associated cooperative organization IDs for an actor.
 */
export async function getCooperativeActorInfo(userId: string): Promise<CooperativeActorInfo> {
  if (!userId || !userId.trim()) {
    return { isCooperative: false, isAdmin: false, cooperativeOrgIds: [] };
  }
  const cleanUid = userId.trim();

  const cached = getCached(actorInfoCache, cleanUid);
  if (cached !== undefined) return cached;

  const existingPromise = actorInfoInFlight.get(cleanUid);
  if (existingPromise) return existingPromise;

  const promise = (async (): Promise<CooperativeActorInfo> => {
    try {
      let hadQuotaOrDbError = false;
      const trackErr = () => {
        hadQuotaOrDbError = true;
        return null;
      };

      const [
        userRecord,
        adminDoc,
        userDoc,
        profileSnap,
        altProfileSnap,
        queryProfileSnap,
        coopCreatedSnap,
        coopAdminSnap,
        coopUserSnap,
        coopOwnerSnap,
        coopRepSnap,
        orgCreatedSnap,
        orgAdminSnap,
        orgUserSnap,
        orgOwnerSnap,
        orgRepSnap,
      ] = await Promise.all([
        firebaseAdminAuth.getUser(cleanUid).catch(() => null),
        firebaseAdminDb.collection("admins").doc(cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("users").doc(cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_profiles").doc(cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_profiles").doc(`coop_usr_${cleanUid}`).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_profiles").where("userId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperatives").where("createdBy", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperatives").where("adminId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperatives").where("userId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperatives").where("ownerId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperatives").where("representativeUserId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_organizations").where("createdBy", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_organizations").where("adminId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_organizations").where("userId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_organizations").where("ownerId", "==", cleanUid).get().catch(trackErr),
        firebaseAdminDb.collection("cooperative_organizations").where("representativeUserId", "==", cleanUid).get().catch(trackErr),
      ]);

      const uData = userDoc && userDoc.exists ? userDoc.data() : undefined;
      const actorEmail =
        (typeof userRecord?.email === "string" && userRecord.email.trim()) ||
        (typeof uData?.email === "string" && uData.email.trim()) ||
        "";

      const roleFromUser = uData?.role || uData?.accountType;
      const isAdmin =
        userRecord?.customClaims?.admin === true ||
        Boolean(adminDoc?.exists) ||
        roleFromUser === "admin";

      if (userRecord !== null || adminDoc !== null || userDoc !== null) {
        setCached(adminCache, cleanUid, isAdmin);
      }

      const orgIds = new Set<string>();
      let isCoop = false;
      let primaryOrgId: string | undefined;

      if (uData) {
        if (
          roleFromUser === "cooperative" ||
          uData.isCooperative === true ||
          uData.accountType === "cooperative"
        ) {
          isCoop = true;
          orgIds.add(cleanUid);
        }
        if (uData.cooperativeOrgId) {
          orgIds.add(String(uData.cooperativeOrgId));
          primaryOrgId = String(uData.cooperativeOrgId);
        }
        if (uData.cooperativeId) {
          orgIds.add(String(uData.cooperativeId));
        }
        if (uData.organizationId) {
          orgIds.add(String(uData.organizationId));
        }
        for (const arrField of ["cooperativeOrgIds", "organizationIds"] as const) {
          const arr = uData[arrField];
          if (Array.isArray(arr)) {
            for (const entry of arr) {
              if (typeof entry === "string" && entry.trim()) {
                orgIds.add(entry.trim());
                if (!primaryOrgId) primaryOrgId = entry.trim();
              }
            }
          }
        }
      }

      for (const snap of [profileSnap, altProfileSnap, ...(queryProfileSnap?.docs || [])]) {
        if (!snap || !snap.exists) continue;
        const pData = snap.data();
        isCoop = true;
        orgIds.add(cleanUid);
        for (const key of ["cooperativeOrgId", "cooperativeId", "organizationId", "orgId"] as const) {
          const val = pData?.[key];
          if (typeof val === "string" && val.trim()) {
            orgIds.add(val.trim());
            if (!primaryOrgId) primaryOrgId = val.trim();
          }
        }
      }

      for (const snap of [coopCreatedSnap, coopAdminSnap, coopUserSnap, coopOwnerSnap, coopRepSnap]) {
        if (!snap) continue;
        snap.forEach((doc) => {
          isCoop = true;
          orgIds.add(doc.id);
          const data = doc.data();
          if (data?.id) orgIds.add(String(data.id));
          if (!primaryOrgId) primaryOrgId = doc.id;
        });
      }

      for (const snap of [orgCreatedSnap, orgAdminSnap, orgUserSnap, orgOwnerSnap, orgRepSnap]) {
        if (!snap) continue;
        snap.forEach((doc) => {
          isCoop = true;
          orgIds.add(doc.id);
          const data = doc.data();
          const resolvedId = data?.id ? String(data.id) : doc.id;
          orgIds.add(resolvedId);
          if (!primaryOrgId) primaryOrgId = resolvedId;
        });
      }

      if (actorEmail) {
        const [
          coopByEmail,
          coopByContactEmail,
          orgByEmail,
          orgByContactEmail,
        ] = await Promise.all([
          firebaseAdminDb.collection("cooperatives").where("email", "==", actorEmail).get().catch(trackErr),
          firebaseAdminDb.collection("cooperatives").where("contactEmail", "==", actorEmail).get().catch(trackErr),
          firebaseAdminDb.collection("cooperative_organizations").where("email", "==", actorEmail).get().catch(trackErr),
          firebaseAdminDb.collection("cooperative_organizations").where("contactEmail", "==", actorEmail).get().catch(trackErr),
        ]);

        for (const snap of [coopByEmail, coopByContactEmail, orgByEmail, orgByContactEmail]) {
          if (!snap) continue;
          snap.forEach((doc) => {
            isCoop = true;
            orgIds.add(doc.id);
            const data = doc.data();
            if (data?.id) orgIds.add(String(data.id));
            if (data?.cooperativeOrgId) orgIds.add(String(data.cooperativeOrgId));
            if (!primaryOrgId) primaryOrgId = data?.id ? String(data.id) : doc.id;
          });
        }
      }

      if (isCoop) {
        orgIds.add(cleanUid);
        orgIds.add(`org_coop_${cleanUid}`);
        orgIds.add(`coop_usr_${cleanUid}`);
      }

      const info: CooperativeActorInfo = {
        isCooperative: isCoop,
        isAdmin,
        cooperativeOrgIds: Array.from(orgIds),
        primaryOrgId,
      };

      if (!hadQuotaOrDbError) {
        setCached(actorInfoCache, cleanUid, info);
      }
      return info;
    } finally {
      actorInfoInFlight.delete(cleanUid);
    }
  })();

  actorInfoInFlight.set(cleanUid, promise);
  return promise;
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
        uData?.warehouseId === cleanHolderId ||
        (Array.isArray(uData?.cooperativeOrgIds) && uData.cooperativeOrgIds.includes(cleanHolderId)) ||
        (Array.isArray(uData?.organizationIds) && uData.organizationIds.includes(cleanHolderId))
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
        if (
          d?.createdBy === cleanActor ||
          d?.adminId === cleanActor ||
          d?.userId === cleanActor ||
          d?.ownerId === cleanActor ||
          d?.representativeUserId === cleanActor
        ) {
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

async function queryAdminInChunks(
  collectionName: string,
  field: string,
  ids: string[]
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    if (chunk.length === 0) continue;
    const snap =
      chunk.length === 1
        ? await firebaseAdminDb.collection(collectionName).where(field, "==", chunk[0]).get()
        : await firebaseAdminDb.collection(collectionName).where(field, "in", chunk).get();
    docs.push(...snap.docs);
  }
  return docs;
}

/**
 * Retrieves all affiliated member farmer IDs for a cooperative actor.
 */
export async function getAffiliatedFarmerIds(actorUserId: string): Promise<string[]> {
  const cleanActor = actorUserId.trim();
  if (!cleanActor) return [];

  const cached = getCached(farmerIdsCache, cleanActor);
  if (cached !== undefined) return cached;

  const existingPromise = farmerIdsInFlight.get(cleanActor);
  if (existingPromise) return existingPromise;

  const promise = (async (): Promise<string[]> => {
    try {
      const actorInfo = await getCooperativeActorInfo(cleanActor);
      if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) {
        setCached(farmerIdsCache, cleanActor, []);
        return [];
      }

      const coopIds = Array.from(new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]));
      const farmerIds = new Set<string>();

      try {
        const [
          assocUserDocs,
          assocOrgDocs,
          assocCoopDocs,
          memOrgDocs,
          memCoopDocs,
          farmUserDocs,
          farmOrgDocs,
          farmCoopDocs,
        ] = await Promise.all([
          queryAdminInChunks("farmerCooperativeAssociations", "cooperativeUserId", coopIds),
          queryAdminInChunks("farmerCooperativeAssociations", "cooperativeOrgId", coopIds),
          queryAdminInChunks("farmerCooperativeAssociations", "cooperativeId", coopIds),
          queryAdminInChunks("cooperative_memberships", "cooperativeOrgId", coopIds),
          queryAdminInChunks("cooperative_memberships", "cooperativeId", coopIds),
          queryAdminInChunks("farms", "cooperativeUserId", coopIds),
          queryAdminInChunks("farms", "cooperativeOrgId", coopIds),
          queryAdminInChunks("farms", "cooperativeId", coopIds),
        ]);

        for (const doc of [...assocUserDocs, ...assocOrgDocs, ...assocCoopDocs, ...memOrgDocs, ...memCoopDocs]) {
          const d = doc.data();
          if (isInactiveAssociationStatus(d.status)) continue;
          if (d.farmerId) farmerIds.add(d.farmerId);
        }

        for (const doc of [...farmUserDocs, ...farmOrgDocs, ...farmCoopDocs]) {
          const fid = doc.data().farmerId;
          if (fid) farmerIds.add(fid);
        }

        const result = Array.from(farmerIds);
        setCached(farmerIdsCache, cleanActor, result);
        return result;
      } catch (err) {
        console.warn("Error resolving affiliated farmer IDs for cooperative:", err);
        return Array.from(farmerIds);
      }
    } finally {
      farmerIdsInFlight.delete(cleanActor);
    }
  })();

  farmerIdsInFlight.set(cleanActor, promise);
  return promise;
}

/**
 * Retrieves all affiliated farm IDs for a cooperative actor.
 */
export async function getAffiliatedFarmIds(actorUserId: string): Promise<string[]> {
  const cleanActor = actorUserId.trim();
  if (!cleanActor) return [];

  const cached = getCached(farmIdsCache, cleanActor);
  if (cached !== undefined) return cached;

  const existingPromise = farmIdsInFlight.get(cleanActor);
  if (existingPromise) return existingPromise;

  const promise = (async (): Promise<string[]> => {
    try {
      const actorInfo = await getCooperativeActorInfo(cleanActor);
      if (!actorInfo.isCooperative && actorInfo.cooperativeOrgIds.length === 0) {
        setCached(farmIdsCache, cleanActor, []);
        return [];
      }

      const coopIds = Array.from(new Set<string>([cleanActor, ...actorInfo.cooperativeOrgIds]));
      const farmIds = new Set<string>();

      try {
        const [farmUserDocs, farmOrgDocs, farmCoopDocs, memberFarmerIds] = await Promise.all([
          queryAdminInChunks("farms", "cooperativeUserId", coopIds),
          queryAdminInChunks("farms", "cooperativeOrgId", coopIds),
          queryAdminInChunks("farms", "cooperativeId", coopIds),
          getAffiliatedFarmerIds(cleanActor),
        ]);

        for (const doc of [...farmUserDocs, ...farmOrgDocs, ...farmCoopDocs]) {
          farmIds.add(doc.id);
        }

        if (memberFarmerIds.length > 0) {
          const farmerFarmDocs = await queryAdminInChunks("farms", "farmerId", memberFarmerIds);
          for (const doc of farmerFarmDocs) {
            farmIds.add(doc.id);
          }
        }

        const result = Array.from(farmIds);
        setCached(farmIdsCache, cleanActor, result);
        return result;
      } catch (err) {
        console.warn("Error resolving affiliated farm IDs for cooperative:", err);
        return Array.from(farmIds);
      }
    } finally {
      farmIdsInFlight.delete(cleanActor);
    }
  })();

  farmIdsInFlight.set(cleanActor, promise);
  return promise;
}
