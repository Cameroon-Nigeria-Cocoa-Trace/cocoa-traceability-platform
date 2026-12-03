/* eslint-disable react-hooks/set-state-in-effect */
"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import { onAuthStateChanged, User } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
} from "firebase/firestore";
import { CooperativeProfile } from "@/types/cooperative";
import { SavedSignatureMetadata } from "@/types/traceability";
import {
  auth,
  db,
  loginWithGoogle as authLoginWithGoogle,
  loginWithEmail as authLoginWithEmail,
  signUpWithEmail as authSignUpWithEmail,
  checkRedirectAuthResult,
  logoutUser,
} from "@/lib/firebase";
import { Product } from "@/data/products";
import { validateCameroonFarmLocation } from "@/lib/geo/cameroonBoundary";
import {
  savePendingFarmDraft,
  getPendingFarmDrafts,
  removePendingFarmDraft,
  PendingFarmDraft,
} from "@/lib/cocoaDb";

export interface FarmRecord {
  id: string;
  farmUniqueId?: string;
  farmerId: string;
  farmerName?: string;
  farmerPhone?: string;
  farmerEmail?: string;
  farmName: string;
  region: string;
  village?: string;
  lga?: string;
  state?: string;
  cooperative?: string;
  geolocation: string;
  sizeHectares?: number;
  registrationDate?: string;
  cocoaVariety?: string;
  harvestSeason?: string;
  estimatedAnnualYieldKg?: number;
  quantityHarvestedKg?: number;
  batchNumber?: string;
  aggregatorCenter?: string;
  batchMovementRoute?: string;
  processorExporter?: string;
  designatedBuyer?: string;
  landDocType?: string;
  landDocReference?: string;
  deforestationRisk?: string;
  auditStatus?: string;
  auditCertificateNumber?: string;
  auditorName?: string;
  auditDate?: string;
  paymentMethod?: string;
  transactionReference?: string;
  transactionAmount?: string;
  eudrCompliant?: boolean;
  geofencePolygon?: [number, number][];
  geofenceAreaHa?: number;
  geofencePointCount?: number;
  cooperativeOrgId?: string;
  cooperativeUserId?: string;
  cooperativeEmail?: string;
  cooperativePhone?: string;
  cooperativeDelegated?: boolean;
  delegatedAt?: string;
  updatedAt?: string;
  createdAt: string;
}

export interface UserProfileData {
  id: string;
  displayName: string;
  email: string;
  role: "farmer" | "cooperative" | "buyer" | "admin" | "agent" | "warehouse";
  accountType?: string;
  onboardingCompleted?: boolean;
  cooperativeOrgId?: string;
  cooperativeOrgName?: string;
  cooperativeId?: string;
  agencyId?: string;
  agencyName?: string;
  facilityId?: string;
  facilityName?: string;
  organizationId?: string;
  savedSignature?: SavedSignatureMetadata | null;
}

interface FirebaseContextType {
  user: User | null;
  loading: boolean;
  needsOnboarding: boolean;
  onboardingChecked: boolean;
  userRole: "farmer" | "cooperative" | "buyer" | "admin" | "agent" | "warehouse";
  isCooperative: boolean;
  isAgent: boolean;
  isWarehouse: boolean;
  isAdmin: boolean;
  userProfile: UserProfileData | null;
  cooperativeProfile: CooperativeProfile | null;
  setUserRole: (role: "farmer" | "cooperative" | "agent" | "warehouse" | "admin") => void;
  setSavedSignatureLocal: (sig: SavedSignatureMetadata | null) => void;
  refreshUserProfile: () => Promise<void>;
  login: () => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  signUpWithEmail: (email: string, pass: string, displayName?: string) => Promise<void>;
  loginAsDemo: (profile?: { displayName?: string; email?: string }) => void;
  logout: () => Promise<void>;
  lots: Product[];
  farms: FarmRecord[];
  farmsLoading: boolean;
  pendingDrafts: PendingFarmDraft[];
  syncPendingDrafts: () => Promise<void>;
  registerFarm: (farm: Omit<FarmRecord, "id" | "farmerId" | "createdAt">) => Promise<FarmRecord>;
  updateFarm: (farmId: string, updates: Partial<Omit<FarmRecord, "id" | "farmerId" | "createdAt">>) => Promise<void>;
}

const FirebaseContext = createContext<FirebaseContextType>({
  user: null,
  loading: true,
  needsOnboarding: false,
  onboardingChecked: false,
  userRole: "farmer",
  isCooperative: false,
  isAgent: false,
  isWarehouse: false,
  isAdmin: false,
  userProfile: null,
  cooperativeProfile: null,
  setUserRole: () => {},
  setSavedSignatureLocal: () => {},
  refreshUserProfile: async () => {},
  login: async () => {},
  loginWithGoogle: async () => {},
  loginWithEmail: async () => {},
  signUpWithEmail: async () => {},
  loginAsDemo: () => {},
  logout: async () => {},
  lots: [],
  farms: [],
  farmsLoading: false,
  pendingDrafts: [],
  syncPendingDrafts: async () => {},
  registerFarm: async () => {
    throw new Error("Provider not initialized");
  },
  updateFarm: async () => {
    throw new Error("Provider not initialized");
  },
});

export function FirebaseProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [userRole, setUserRoleState] = useState<"farmer" | "cooperative" | "buyer" | "admin" | "agent" | "warehouse">(() => {
    if (typeof window !== "undefined") {
      const cached = localStorage.getItem("cocoatrace_user_role");
      if (
        cached === "cooperative" ||
        cached === "farmer" ||
        cached === "buyer" ||
        cached === "admin" ||
        cached === "agent" ||
        cached === "warehouse"
      ) {
        return cached;
      }
    }
    return "farmer";
  });
  const [userProfile, setUserProfile] = useState<UserProfileData | null>(null);
  const [cooperativeProfile, setCooperativeProfile] = useState<CooperativeProfile | null>(null);
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [lots] = useState<Product[]>([]);
  const [farms, setFarms] = useState<FarmRecord[]>([]);
  const [farmsLoading, setFarmsLoading] = useState(true);
  const [pendingDrafts, setPendingDrafts] = useState<PendingFarmDraft[]>([]);

  const setUserRole = useCallback((newRole: "farmer" | "cooperative" | "agent" | "warehouse" | "admin") => {
    setUserRoleState(newRole);
    setNeedsOnboarding(false);
    if (typeof window !== "undefined") {
      localStorage.setItem("cocoatrace_user_role", newRole);
    }
    if (auth.currentUser?.uid) {
      updateDoc(doc(db, "users", auth.currentUser.uid), {
        role: newRole,
        accountType: newRole,
      }).catch(() => {});
    }
  }, []);

  const setSavedSignatureLocal = useCallback((sig: SavedSignatureMetadata | null) => {
    setUserProfile((prev) => (prev ? { ...prev, savedSignature: sig } : prev));
  }, []);

  const syncUserProfileFromFirestore = useCallback(async (currentUser: User | null) => {
    if (!currentUser) {
      if (typeof window !== "undefined" && !localStorage.getItem("cocoatrace_is_demo")) {
        setUser(null);
        setUserProfile(null);
        setCooperativeProfile(null);
        setUserRoleState("farmer");
        setNeedsOnboarding(false);
        localStorage.removeItem("cocoatrace_auth_user");
        localStorage.removeItem("cocoatrace_user_role");
        localStorage.removeItem("cocoatrace_pending_role");
      }
      setOnboardingChecked(true);
      return;
    }

    if (currentUser.uid.startsWith("demo_producer_")) {
      setNeedsOnboarding(false);
      setOnboardingChecked(true);
      return;
    }

    setUser(currentUser);
    if (typeof window !== "undefined") {
      localStorage.setItem(
        "cocoatrace_auth_user",
        JSON.stringify({
          uid: currentUser.uid,
          displayName: currentUser.displayName,
          email: currentUser.email,
        })
      );
    }

    // Check role-specific profiles and existing onboarding evidence in Firestore
    let coopProf: CooperativeProfile | null = null;
    let coopOrgId: string | undefined = undefined;
    let coopOrgName: string | undefined = undefined;
    let hasAgentProfile = false;
    let agentProfData: Record<string, unknown> | null = null;
    let hasWarehouseFacility = false;
    let warehouseFacData: Record<string, unknown> | null = null;
    let hasExistingFarm = false;

    try {
      const coopProfSnap = await getDoc(doc(db, "cooperative_profiles", `coop_usr_${currentUser.uid}`));
      if (coopProfSnap.exists()) {
        coopProf = coopProfSnap.data() as CooperativeProfile;
      } else {
        const q = query(collection(db, "cooperative_profiles"), where("userId", "==", currentUser.uid), limit(1));
        const qs = await getDocs(q);
        if (!qs.empty) {
          coopProf = qs.docs[0].data() as CooperativeProfile;
        }
      }
    } catch {
      // Fallback handled
    }

    if (!coopProf) {
      try {
        const orgQ1 = query(collection(db, "cooperative_organizations"), where("createdBy", "==", currentUser.uid), limit(1));
        const orgQs1 = await getDocs(orgQ1);
        if (!orgQs1.empty) {
          const orgData = orgQs1.docs[0].data();
          coopOrgId = orgData.id;
          coopOrgName = orgData.name;
        } else {
          const orgQ2 = query(collection(db, "cooperative_organizations"), where("adminId", "==", currentUser.uid), limit(1));
          const orgQs2 = await getDocs(orgQ2);
          if (!orgQs2.empty) {
            const orgData = orgQs2.docs[0].data();
            coopOrgId = orgData.id;
            coopOrgName = orgData.name;
          } else {
            const coopQ1 = query(collection(db, "cooperatives"), where("createdBy", "==", currentUser.uid), limit(1));
            const coopQs1 = await getDocs(coopQ1);
            if (!coopQs1.empty) {
              const coopData = coopQs1.docs[0].data();
              coopOrgId = coopQs1.docs[0].id;
              coopOrgName = coopData.name;
            } else {
              const coopQ2 = query(collection(db, "cooperatives"), where("adminId", "==", currentUser.uid), limit(1));
              const coopQs2 = await getDocs(coopQ2);
              if (!coopQs2.empty) {
                const coopData = coopQs2.docs[0].data();
                coopOrgId = coopQs2.docs[0].id;
                coopOrgName = coopData.name;
              }
            }
          }
        }
      } catch {
        // Fallback handled
      }
    }

    // Check agent profile
    try {
      const agtSnap = await getDoc(doc(db, "agent_profiles", `agt_usr_${currentUser.uid}`));
      if (agtSnap.exists()) {
        hasAgentProfile = true;
        agentProfData = agtSnap.data() as Record<string, unknown>;
      } else {
        const agtQ = query(collection(db, "agent_profiles"), where("userId", "==", currentUser.uid), limit(1));
        const agtQs = await getDocs(agtQ);
        if (!agtQs.empty) {
          hasAgentProfile = true;
          agentProfData = agtQs.docs[0].data() as Record<string, unknown>;
        }
      }
    } catch {
      // Fallback handled
    }

    // Check warehouse facility
    try {
      const whQ = query(collection(db, "warehouse_facilities"), where("managerUserId", "==", currentUser.uid), limit(1));
      const whQs = await getDocs(whQ);
      if (!whQs.empty) {
        hasWarehouseFacility = true;
        warehouseFacData = whQs.docs[0].data() as Record<string, unknown>;
      }
    } catch {
      // Fallback handled
    }

    // Check if user has already registered at least one farm (legacy onboarded farmers)
    try {
      const farmQ = query(collection(db, "farms"), where("farmerId", "==", currentUser.uid), limit(1));
      const farmQs = await getDocs(farmQ);
      hasExistingFarm = !farmQs.empty;
    } catch {
      hasExistingFarm = false;
    }

    try {
      const userRef = doc(db, "users", currentUser.uid);
      const userSnap = await getDoc(userRef);

      let hasAdminDoc = false;
      try {
        const adminDocSnap = await getDoc(doc(db, "admins", currentUser.uid));
        hasAdminDoc = adminDocSnap.exists();
      } catch {
        hasAdminDoc = false;
      }

      const cachedPendingRole =
        typeof window !== "undefined" ? localStorage.getItem("cocoatrace_pending_role") : null;
      let roleToSet: "farmer" | "cooperative" | "buyer" | "admin" | "agent" | "warehouse" = "farmer";
      let isOnboarded = false;

      if (userSnap.exists()) {
        const existingData = userSnap.data();
        const storedRole = (existingData.role || existingData.accountType) as string | undefined;

        // Self-heal: if an account has an explicit non-admin role in Firestore (e.g. "farmer")
        // but carries a stale client-generated admins/{uid} doc, remove the stale admins doc.
        if (hasAdminDoc && storedRole && storedRole !== "admin") {
          await deleteDoc(doc(db, "admins", currentUser.uid)).catch(() => {});
          hasAdminDoc = false;
        }

        // Determine authoritative role strictly from this user's Firestore records
        if (storedRole === "admin" || (!storedRole && hasAdminDoc)) {
          roleToSet = "admin";
        } else if (storedRole === "warehouse" || (!storedRole && hasWarehouseFacility)) {
          roleToSet = "warehouse";
        } else if (storedRole === "agent" || (!storedRole && hasAgentProfile)) {
          roleToSet = "agent";
        } else if (storedRole === "cooperative" || coopProf || coopOrgId) {
          roleToSet = "cooperative";
        } else if (storedRole === "buyer") {
          roleToSet = "buyer";
        } else if (storedRole === "farmer" || hasExistingFarm) {
          roleToSet = "farmer";
        }

        const hasTrustedRoleRecord = Boolean(
          hasAdminDoc ||
          coopProf ||
          coopOrgId ||
          hasAgentProfile ||
          hasWarehouseFacility ||
          hasExistingFarm ||
          existingData.cooperativeUserId ||
          existingData.cooperativeOrgId
        );

        if (existingData.onboardingCompleted === true) {
          isOnboarded = true;
        } else if (existingData.onboardingCompleted === false) {
          isOnboarded = hasTrustedRoleRecord;
        } else if (
          roleToSet === "admin" ||
          roleToSet === "cooperative" ||
          roleToSet === "agent" ||
          roleToSet === "warehouse" ||
          roleToSet === "buyer"
        ) {
          isOnboarded = Boolean(storedRole || hasTrustedRoleRecord);
        } else if (roleToSet === "farmer") {
          // A user doc with role: "farmer" created previously without completing farm onboarding
          // must still go through onboarding unless they have a registered farm or cooperative linkage.
          isOnboarded = Boolean(
            hasExistingFarm ||
            existingData.cooperativeUserId ||
            existingData.cooperativeOrgId ||
            cachedPendingRole === "farmer"
          );
        }

        if (!isOnboarded) {
          setUserProfile(null);
          setCooperativeProfile(null);
          setNeedsOnboarding(true);
          setUserRoleState("farmer");
          if (typeof window !== "undefined") {
            localStorage.removeItem("cocoatrace_user_role");
            localStorage.removeItem("cocoatrace_pending_role");
          }
          setOnboardingChecked(true);
          return;
        }

        if (
          (currentUser.displayName && existingData.displayName !== currentUser.displayName) ||
          existingData.role !== roleToSet ||
          existingData.onboardingCompleted !== true
        ) {
          await updateDoc(userRef, {
            displayName: currentUser.displayName || existingData.displayName || "User",
            role: roleToSet,
            accountType: roleToSet,
            onboardingCompleted: true,
          }).catch(() => {});
        }

        setUserProfile({
          id: currentUser.uid,
          displayName: currentUser.displayName || existingData.displayName || "User",
          email: currentUser.email || existingData.email || "",
          role: roleToSet,
          accountType: roleToSet,
          onboardingCompleted: true,
          cooperativeOrgId: existingData.cooperativeOrgId || coopProf?.cooperativeOrgId || coopOrgId,
          cooperativeOrgName: existingData.cooperativeOrgName || coopProf?.cooperativeOrgName || coopOrgName,
          agencyId: existingData.agencyId || (agentProfData?.agencyId as string | undefined),
          agencyName: existingData.agencyName || (agentProfData?.agencyName as string | undefined),
          facilityId: existingData.facilityId || (warehouseFacData?.id as string | undefined),
          facilityName: existingData.facilityName || (warehouseFacData?.name as string | undefined),
          organizationId: existingData.organizationId || (warehouseFacData?.organizationId as string | undefined),
          savedSignature: (existingData.savedSignature as SavedSignatureMetadata | undefined) || null,
        });
      } else {
        // No users/{uid} document exists yet.
        // Only assign a role & create users/{uid} if the user has trusted role-specific records
        // or completed an explicit role onboarding form submission (cachedPendingRole).
        if (hasAdminDoc) {
          roleToSet = "admin";
          isOnboarded = true;
        } else if (hasWarehouseFacility || cachedPendingRole === "warehouse") {
          roleToSet = "warehouse";
          isOnboarded = true;
        } else if (hasAgentProfile || cachedPendingRole === "agent") {
          roleToSet = "agent";
          isOnboarded = true;
        } else if (coopProf || coopOrgId || cachedPendingRole === "cooperative") {
          roleToSet = "cooperative";
          isOnboarded = true;
        } else if (hasExistingFarm || cachedPendingRole === "farmer") {
          roleToSet = "farmer";
          isOnboarded = true;
        } else {
          // Brand-new Google/email user without an account or completed onboarding form:
          // DO NOT auto-assign "farmer" and DO NOT create users/{uid}!
          setUserProfile(null);
          setCooperativeProfile(null);
          setNeedsOnboarding(true);
          setUserRoleState("farmer");
          if (typeof window !== "undefined") {
            localStorage.removeItem("cocoatrace_user_role");
            localStorage.removeItem("cocoatrace_pending_role");
          }
          setOnboardingChecked(true);
          return;
        }

        const newProf: UserProfileData = {
          id: currentUser.uid,
          displayName: currentUser.displayName || "User",
          email: currentUser.email || "",
          role: roleToSet,
          accountType: roleToSet,
          onboardingCompleted: true,
          cooperativeOrgId: coopProf?.cooperativeOrgId || coopOrgId || "",
          cooperativeOrgName: coopProf?.cooperativeOrgName || coopOrgName || "",
          agencyId: (agentProfData?.agencyId as string | undefined) || undefined,
          agencyName: (agentProfData?.agencyName as string | undefined) || undefined,
          facilityId: (warehouseFacData?.id as string | undefined) || undefined,
          facilityName: (warehouseFacData?.name as string | undefined) || undefined,
        };

        await setDoc(
          userRef,
          {
            ...newProf,
            createdAt: new Date().toISOString(),
          },
          { merge: true }
        ).catch(() => {});

        setUserProfile(newProf);
      }

      if (typeof window !== "undefined") {
        localStorage.removeItem("cocoatrace_pending_role");
      }

      if (coopProf) {
        setCooperativeProfile(coopProf);
      } else if (roleToSet === "cooperative") {
        const userSnapData = userSnap.exists() ? userSnap.data() : null;
        const orgId = userSnapData?.cooperativeOrgId || coopOrgId || `org_coop_${currentUser.uid}`;
        const orgName =
          userSnapData?.cooperativeOrgName ||
          coopOrgName ||
          (currentUser.displayName ? `${currentUser.displayName} Cooperative Society` : "Cooperative Society");
        setCooperativeProfile({
          id: `coop_usr_${currentUser.uid}`,
          userId: currentUser.uid,
          fullName: currentUser.displayName || userSnapData?.displayName || "Cooperative Representative",
          email: currentUser.email || userSnapData?.email || "",
          phone: userSnapData?.phone || "",
          accountType: userSnapData?.accountType === "personal" ? "personal" : "organizational",
          cooperativeOrgId: orgId,
          cooperativeOrgName: orgName,
          role: userSnapData?.cooperativeRole || "manager",
          status: "active",
          createdAt: userSnapData?.createdAt || new Date().toISOString(),
          updatedAt: userSnapData?.updatedAt || new Date().toISOString(),
        });
      } else {
        setCooperativeProfile(null);
      }

      setNeedsOnboarding(false);
      setUserRoleState(roleToSet);
      if (typeof window !== "undefined") {
        localStorage.setItem("cocoatrace_user_role", roleToSet);
      }
    } catch (err) {
      console.warn("Could not sync user profile to Firestore:", err);
      if (!coopProf && !coopOrgId && !hasAgentProfile && !hasWarehouseFacility && !hasExistingFarm) {
        setNeedsOnboarding(true);
      }
    } finally {
      setOnboardingChecked(true);
    }
  }, []);

  const refreshUserProfile = useCallback(async () => {
    await syncUserProfileFromFirestore(auth.currentUser);
  }, [syncUserProfileFromFirestore]);

  // Auth Listener and Redirect Handler
  useEffect(() => {
    // Check redirect result
    checkRedirectAuthResult().catch((err) => {
      console.warn("Redirect result check warning:", err);
    });

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      // Never retain the previous account's farms across auth changes.
      setFarms([]);
      setLoading(true);
      setOnboardingChecked(false);
      await syncUserProfileFromFirestore(currentUser);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [syncUserProfileFromFirestore]);


  // Fetch Farms from Firestore (Scoped securely by authenticated user UID and cooperative associations)
  useEffect(() => {
    let active = true;

    // Clear stale records as soon as this subscription is established.
    setFarms([]);

    const ownerUid = user?.uid;

    // Demo identities are not Firebase-authenticated identities.
    if (
      !ownerUid ||
      ownerUid.startsWith("demo_producer_") ||
      auth.currentUser?.uid !== ownerUid
    ) {
      setFarmsLoading(false);
      return () => {
        active = false;
      };
    }

    setFarmsLoading(true);

    const isInactiveStatus = (status: unknown): boolean => {
      if (typeof status !== "string") return false;
      const s = status.trim().toLowerCase();
      return s === "withdrawn" || s === "inactive" || s === "revoked" || s === "declined";
    };

    const loadAllFarms = async () => {
      try {
        const fetchedFarmsMap = new Map<string, FarmRecord>();
        const farmsRef = collection(db, "farms");

        // 1. Fetch own farms
        const ownSnap = await getDocs(query(farmsRef, where("farmerId", "==", ownerUid)));
        ownSnap.forEach((docSnap) => {
          fetchedFarmsMap.set(docSnap.id, { ...docSnap.data(), id: docSnap.id } as FarmRecord);
        });

        // 2. If cooperative, fetch associated farmers and their farms
        const isCoopUser =
          userRole === "cooperative" ||
          userProfile?.role === "cooperative" ||
          cooperativeProfile != null;

        if (isCoopUser) {
          const candidateCoopIds = new Set<string>([ownerUid]);
          if (cooperativeProfile?.cooperativeOrgId) candidateCoopIds.add(cooperativeProfile.cooperativeOrgId);
          if (userProfile?.cooperativeOrgId) candidateCoopIds.add(userProfile.cooperativeOrgId);
          if (userProfile?.cooperativeId) candidateCoopIds.add(userProfile.cooperativeId);
          if (userProfile?.organizationId) candidateCoopIds.add(userProfile.organizationId);
          candidateCoopIds.add(`org_coop_${ownerUid}`);
          candidateCoopIds.add(`org_coop_${ownerUid.slice(0, 8)}`);

          try {
            const [coopOrgSnaps, coopSnaps] = await Promise.all([
              Promise.all([
                getDocs(query(collection(db, "cooperative_organizations"), where("createdBy", "==", ownerUid))),
                getDocs(query(collection(db, "cooperative_organizations"), where("adminId", "==", ownerUid))),
                getDocs(query(collection(db, "cooperative_organizations"), where("userId", "==", ownerUid))),
              ]),
              Promise.all([
                getDocs(query(collection(db, "cooperatives"), where("createdBy", "==", ownerUid))),
                getDocs(query(collection(db, "cooperatives"), where("adminId", "==", ownerUid))),
                getDocs(query(collection(db, "cooperatives"), where("userId", "==", ownerUid))),
              ]),
            ]);

            for (const snap of [...coopOrgSnaps, ...coopSnaps]) {
              snap.forEach((d) => {
                candidateCoopIds.add(d.id);
                const data = d.data() as Record<string, unknown>;
                if (typeof data.id === "string" && data.id) {
                  candidateCoopIds.add(data.id);
                }
              });
            }
          } catch (orgErr) {
            console.warn("Coop org discovery warning:", orgErr);
          }

          const memberFarmerIds = new Set<string>();
          const delegatedSingleFarmIds = new Set<string>();

          const handleAssocDoc = (data: Record<string, unknown>) => {
            if (isInactiveStatus(data.status)) return;
            const scope = typeof data.farmScope === "string" ? data.farmScope.toLowerCase() : "all";
            const delegated = Array.isArray(data.delegatedFarmIds)
              ? data.delegatedFarmIds.map((x) => String(x)).filter(Boolean)
              : [];

            if (
              scope === "single_farm" &&
              delegated.length > 0 &&
              !delegated.includes("ALL")
            ) {
              delegated.forEach((fId) => delegatedSingleFarmIds.add(fId));
            } else if (typeof data.farmerId === "string" && data.farmerId) {
              memberFarmerIds.add(data.farmerId);
            }
          };

          try {
            const assocCol = collection(db, "farmerCooperativeAssociations");
            const memCol = collection(db, "cooperative_memberships");
            const coopIdList = Array.from(candidateCoopIds);

            const assocQueries = [
              ...coopIdList.map((cid) => getDocs(query(assocCol, where("cooperativeOrgId", "==", cid)))),
              ...coopIdList.map((cid) => getDocs(query(assocCol, where("cooperativeId", "==", cid)))),
              getDocs(query(assocCol, where("cooperativeUserId", "==", ownerUid))),
              ...(user?.email ? [getDocs(query(assocCol, where("cooperativeEmail", "==", user.email)))] : []),
            ];

            const memQueries = [
              ...coopIdList.map((cid) => getDocs(query(memCol, where("cooperativeOrgId", "==", cid)))),
              ...coopIdList.map((cid) => getDocs(query(memCol, where("cooperativeId", "==", cid)))),
              getDocs(query(memCol, where("cooperativeUserId", "==", ownerUid))),
            ];

            const directFarmQueries = [
              ...coopIdList.map((cid) => getDocs(query(farmsRef, where("cooperativeOrgId", "==", cid)))),
              ...coopIdList.map((cid) => getDocs(query(farmsRef, where("cooperativeId", "==", cid)))),
              getDocs(query(farmsRef, where("cooperativeUserId", "==", ownerUid))),
              ...(user?.email ? [getDocs(query(farmsRef, where("cooperativeEmail", "==", user.email)))] : []),
            ];

            const [assocResults, memResults, directFarmResults] = await Promise.all([
              Promise.allSettled(assocQueries),
              Promise.allSettled(memQueries),
              Promise.allSettled(directFarmQueries),
            ]);

            assocResults.forEach((res) => {
              if (res.status === "fulfilled") {
                res.value.forEach((d) => handleAssocDoc(d.data() as Record<string, unknown>));
              }
            });

            memResults.forEach((res) => {
              if (res.status === "fulfilled") {
                res.value.forEach((d) => {
                  const data = d.data() as Record<string, unknown>;
                  if (!isInactiveStatus(data.status) && typeof data.farmerId === "string" && data.farmerId) {
                    memberFarmerIds.add(data.farmerId);
                  }
                });
              }
            });

            directFarmResults.forEach((res) => {
              if (res.status === "fulfilled") {
                res.value.forEach((d) => {
                  const f = { ...d.data(), id: d.id } as FarmRecord;
                  fetchedFarmsMap.set(f.id, f);
                });
              }
            });
          } catch (e) {
            console.warn("Coop association load warning:", e);
          }

          await Promise.all([
            ...Array.from(delegatedSingleFarmIds).map(async (fId) => {
              if (fetchedFarmsMap.has(fId)) return;
              try {
                const farmSnap = await getDoc(doc(db, "farms", fId));
                if (farmSnap.exists()) {
                  fetchedFarmsMap.set(farmSnap.id, { ...farmSnap.data(), id: farmSnap.id } as FarmRecord);
                }
              } catch (e) {
                console.warn("Delegated farm load warning:", e);
              }
            }),
            ...Array.from(memberFarmerIds).map(async (fId) => {
              try {
                const fSnap = await getDocs(query(farmsRef, where("farmerId", "==", fId)));
                fSnap.forEach((d) => {
                  const f = { ...d.data(), id: d.id } as FarmRecord;
                  fetchedFarmsMap.set(f.id, f);
                });
              } catch (e) {
                console.warn("Member farm load warning:", e);
              }
            }),
          ]);
        }

        if (active && auth.currentUser?.uid === ownerUid) {
          setFarms(Array.from(fetchedFarmsMap.values()));
        }
      } catch (err) {
        console.error("Error loading farms:", err);
      } finally {
        if (active && auth.currentUser?.uid === ownerUid) {
          setFarmsLoading(false);
        }
      }
    };

    loadAllFarms();

    return () => {
      active = false;
    };
  }, [user, userRole, userProfile, cooperativeProfile]);


  const loginWithGoogle = async () => {
    try {
      if (typeof window !== "undefined") {
        localStorage.removeItem("cocoatrace_user_role");
      }
      setUserProfile(null);
      setCooperativeProfile(null);
      setOnboardingChecked(false);
      const cred = await authLoginWithGoogle();
      if (cred?.user) {
        const signedInUser = cred.user as unknown as User;
        setUser(signedInUser);
        await syncUserProfileFromFirestore(signedInUser);
      }
    } catch (error) {
      console.error("Google login failed:", error);
      throw error;
    }
  };

  const loginWithEmail = async (email: string, pass: string) => {
    try {
      if (typeof window !== "undefined") {
        localStorage.removeItem("cocoatrace_user_role");
        localStorage.removeItem("cocoatrace_pending_role");
      }
      setUserProfile(null);
      setCooperativeProfile(null);
      setOnboardingChecked(false);
      const cred = await authLoginWithEmail(email, pass);
      if (cred?.user) {
        const signedInUser = cred.user as unknown as User;
        setUser(signedInUser);
        await syncUserProfileFromFirestore(signedInUser);
      }
    } catch (error) {
      console.error("Email login failed:", error);
      throw error;
    }
  };

  const signUpWithEmail = async (email: string, pass: string, displayName?: string) => {
    try {
      if (typeof window !== "undefined") {
        localStorage.removeItem("cocoatrace_user_role");
      }
      setUserProfile(null);
      setCooperativeProfile(null);
      setOnboardingChecked(false);
      const cred = await authSignUpWithEmail(email, pass, displayName);
      if (cred?.user) {
        const signedInUser = cred.user as unknown as User;
        setUser(signedInUser);
        await syncUserProfileFromFirestore(signedInUser);
      }
    } catch (error) {
      console.error("Email sign up failed:", error);
      throw error;
    }
  };

  const loginAsDemo = (profile?: { displayName?: string; email?: string }) => {
    const demoUser = {
      uid: "demo_producer_" + Date.now().toString().slice(-6),
      displayName: profile?.displayName || "Alain Nkweta (Verified Producer)",
      email: profile?.email || "alain.nkweta@cocoatrace.cm",
      emailVerified: true,
      isAnonymous: false,
    } as unknown as User;

    setUser(demoUser);
    setNeedsOnboarding(false);
    setOnboardingChecked(true);
    if (typeof window !== "undefined") {
      localStorage.setItem("cocoatrace_is_demo", "true");
      localStorage.setItem("cocoatrace_auth_user", JSON.stringify(demoUser));
    }
  };

  const login = loginWithGoogle;

  const logout = async () => {
    try {
      if (typeof window !== "undefined") {
        localStorage.removeItem("cocoatrace_is_demo");
        localStorage.removeItem("cocoatrace_auth_user");
        localStorage.removeItem("cocoatrace_user_role");
        localStorage.removeItem("cocoatrace_pending_role");
      }
      setUser(null);
      setUserProfile(null);
      setCooperativeProfile(null);
      setUserRoleState("farmer");
      setNeedsOnboarding(false);
      setOnboardingChecked(true);
      await logoutUser();
      if (typeof window !== "undefined") {
        window.location.href = "/";
      }
    } catch (error) {
      console.error("Logout failed:", error);
    }
  };

  // Load pending drafts on mount or when user changes
  useEffect(() => {
    const loadDrafts = async () => {
      try {
        const drafts = await getPendingFarmDrafts(user?.uid);
        setPendingDrafts(drafts);
      } catch (err) {
        console.warn("Could not load pending drafts from IndexedDB:", err);
      }
    };
    loadDrafts();
  }, [user]);

  // Sync pending drafts when online
  const syncPendingDrafts = useCallback(async (): Promise<void> => {
    if (!user || user.uid.startsWith("demo_producer_")) return;
    try {
      const drafts = await getPendingFarmDrafts(user.uid);
      if (drafts.length === 0) return;
      const idToken = await user.getIdToken();
      for (const draft of drafts) {
        try {
          const res = await fetch("/api/farms", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify(draft.farmData),
          });
          if (res.ok) {
            const { farm: registeredFarm } = await res.json();
            await removePendingFarmDraft(draft.draftId);
            setFarms((prev) => [registeredFarm, ...prev.filter((f) => f.id !== registeredFarm.id)]);
            setPendingDrafts((prev) => prev.filter((d) => d.draftId !== draft.draftId));
          }
        } catch {
          // Keep draft in IndexedDB for subsequent retry
        }
      }
    } catch (syncErr) {
      console.warn("Background draft sync error:", syncErr);
    }
  }, [user]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => {
      syncPendingDrafts();
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [syncPendingDrafts]);

  const registerFarm = async (
    data: Omit<FarmRecord, "id" | "farmerId" | "createdAt">
  ): Promise<FarmRecord> => {
    // 1. Enforce authoritative Cameroon location validation immediately
    validateCameroonFarmLocation({
      region: data.region,
      state: data.state,
      village: data.village,
      geolocation: data.geolocation,
      geofencePolygon: data.geofencePolygon,
    });

    const farmId = `farm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const uniqueSuffix = Math.random().toString(36).substring(2, 8).toUpperCase();
    const generatedUniqueId = `TTN-CM-2026-${uniqueSuffix}`;
    const nowIso = new Date().toISOString();
    const activeUser = user || auth.currentUser;
    const effectiveFarmerId = activeUser?.uid || "demo_producer_local";

    const farmPayload = {
      ...data,
      farmId,
      farmUniqueId: data.farmUniqueId || generatedUniqueId,
      farmerId: effectiveFarmerId,
      farmerName: data.farmerName || activeUser?.displayName || "Registered Farmer",
      sizeHectares: Number(data.sizeHectares) || 2.5,
      createdAt: nowIso,
      registrationDate: data.registrationDate || nowIso.split("T")[0],
      eudrCompliant: data.eudrCompliant ?? true,
    };

    const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

    if (isOffline) {
      // Offline mode: store purely in local IndexedDB draft store
      // DO NOT write to Firestore via client SDK, DO NOT add to registered farms state
      await savePendingFarmDraft(farmId, effectiveFarmerId, farmPayload);
      const updatedDrafts = await getPendingFarmDrafts(activeUser?.uid);
      setPendingDrafts(updatedDrafts);
      throw new Error(
        "Offline Pending Draft: Network is unavailable. Your farm has been securely saved locally to IndexedDB as an unvalidated draft. It will be submitted for official server validation and registration when you are back online."
      );
    }

    // Online path: Must pass through server-side authenticated validation endpoint
    if (!activeUser) {
      throw new Error("Authentication Required: You must be signed in to officially register a farm plot.");
    }

    try {
      const idToken = await activeUser.getIdToken();
      const res = await fetch("/api/farms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(farmPayload),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `Server registration failed with status ${res.status}`);
      }

      const resData = await res.json();
      const registeredFarm: FarmRecord = resData.farm;

      // Ensure farmer user profile is marked onboarded unless caller already holds a distinct role
      if (needsOnboarding || !userProfile) {
        await setDoc(
          doc(db, "users", activeUser.uid),
          {
            id: activeUser.uid,
            displayName: data.farmerName || activeUser.displayName || "Registered Farmer",
            email: data.farmerEmail || activeUser.email || "",
            phone: data.farmerPhone || "",
            role: "farmer",
            accountType: "farmer",
            onboardingCompleted: true,
            updatedAt: nowIso,
          },
          { merge: true }
        ).catch(() => {});
        await syncUserProfileFromFirestore(activeUser);
      }

      // Add to registered farms state only upon confirmed server validation
      setFarms((prev) => [registeredFarm, ...prev.filter((f) => f.id !== registeredFarm.id)]);
      await removePendingFarmDraft(farmId);
      setPendingDrafts((prev) => prev.filter((d) => d.draftId !== farmId));

      return registeredFarm;
    } catch (networkOrServerErr: unknown) {
      const errorMsg = networkOrServerErr instanceof Error ? networkOrServerErr.message : "Registration failed";
      if (errorMsg.includes("Validation") || errorMsg.includes("Registration Policy")) {
        throw networkOrServerErr;
      }

      // If connection was dropped or server was unreachable, store draft locally in IndexedDB
      await savePendingFarmDraft(farmId, effectiveFarmerId, farmPayload);
      const updatedDrafts = await getPendingFarmDrafts(user?.uid);
      setPendingDrafts(updatedDrafts);

      throw new Error(
        `Network Unreachable: ${errorMsg}. Your farm has been preserved as a local pending draft in IndexedDB awaiting server validation.`
      );
    }
  };

  
  const updateFarm = async (
    farmId: string,
    updates: Partial<Omit<FarmRecord, "id" | "farmerId" | "createdAt">>
  ): Promise<void> => {
    if (!farmId || typeof farmId !== "string") {
      throw new Error("A valid farm ID is required.");
    }

    // Demo accounts can modify only their local demo state.
    // They must never be treated as authenticated Firebase users.
    if (user?.uid.startsWith("demo_producer_")) {
      setFarms((prev) =>
        prev.map((farm) =>
          farm.id === farmId ? { ...farm, ...updates } : farm
        )
      );
      return;
    }

    if (!user) {
      throw new Error(
        "Authentication Required: Sign in before updating a farm."
      );
    }

    const ownerUid = user.uid;

    // Ensure the active Firebase session still belongs to this user.
    if (auth.currentUser?.uid !== ownerUid) {
      throw new Error(
        "Your authentication session has changed. Please try again."
      );
    }

    // All real farm updates must go through the server API.
    // The server is responsible for checking ownership and validating
    // location changes, geofencing, and cadastral-review safeguards.
    const idToken = await user.getIdToken();

    const response = await fetch("/api/farms", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        farmId,
        ...updates,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));

      throw new Error(
        errorData.error ||
          `Farm update failed with status ${response.status}.`
      );
    }

    const result = await response.json();

    if (!result.farm || typeof result.farm !== "object") {
      throw new Error(
        "Farm update response did not contain the updated farm."
      );
    }

    // Never inject a response from a previous account into the
    // currently signed-in user's farm state.
    if (auth.currentUser?.uid !== ownerUid) {
      return;
    }

    const updatedFarm = {
      ...result.farm,
      id: result.farm.id || farmId,
    } as FarmRecord;

    setFarms((prev) =>
      prev.map((farm) =>
        farm.id === farmId ? { ...farm, ...updatedFarm } : farm
      )
    );
  };

  return (
    <FirebaseContext.Provider
      value={{
        user,
        loading,
        needsOnboarding,
        onboardingChecked,
        userRole,
        isCooperative: userRole === "cooperative",
        isAgent: userRole === "agent",
        isWarehouse: userRole === "warehouse",
        isAdmin: userRole === "admin",
        userProfile,
        cooperativeProfile,
        setUserRole,
        setSavedSignatureLocal,
        refreshUserProfile,
        login,
        loginWithGoogle,
        loginWithEmail,
        signUpWithEmail,
        loginAsDemo,
        logout,
        lots,
        farms,
        farmsLoading,
        pendingDrafts,
        syncPendingDrafts,
        registerFarm,
        updateFarm,
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
}

export function useFirebase() {
  const context = useContext(FirebaseContext);
  if (!context) {
    throw new Error("useFirebase must be used within a FirebaseProvider");
  }
  return context;
}
