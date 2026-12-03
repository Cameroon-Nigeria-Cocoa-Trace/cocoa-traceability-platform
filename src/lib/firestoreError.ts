/**
 * Shared Firestore / gRPC Error Classification Helpers
 */

export function isFirestoreQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && /RESOURCE_EXHAUSTED|Quota exceeded/i.test(error);
  }
  const errObj = error as { code?: unknown; message?: unknown; details?: unknown };
  if (errObj.code === 8 || errObj.code === "8" || errObj.code === "RESOURCE_EXHAUSTED" || errObj.code === "resource-exhausted") {
    return true;
  }
  const text = `${String(errObj.message || "")} ${String(errObj.details || "")}`;
  return /RESOURCE_EXHAUSTED|Quota exceeded/i.test(text);
}

export function getFirestoreQuotaMessage(): string {
  return "Database read quota exceeded on Firebase Firestore. Reads will resume automatically after the daily quota resets (midnight PT) or after upgrading the Firebase plan.";
}
