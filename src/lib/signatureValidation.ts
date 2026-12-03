/**
 * Signature URL and Metadata Validation Helpers
 * Ensures all persisted signatures reference verified Cloudinary HTTPS URLs
 * and never store raw binary blobs or base64 data URLs in Firestore.
 */

import { SavedSignatureMetadata, TradePartySignature } from "@/types/traceability";

const ALLOWED_CLOUDINARY_HOSTS = new Set(["res.cloudinary.com"]);
const MAX_PUBLIC_ID_LENGTH = 300;
const MAX_NAME_LENGTH = 160;
const MAX_TITLE_LENGTH = 160;

export function assertValidCloudinarySignatureUrl(
  rawUrl: unknown,
  fieldLabel = "Signature image URL"
): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`Validation Error: ${fieldLabel} is required.`);
  }

  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
    throw new Error(
      `Validation Error: ${fieldLabel} must be an uploaded Cloudinary HTTPS URL, not an inline data URL.`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Validation Error: ${fieldLabel} must be a valid HTTPS URL.`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`Validation Error: ${fieldLabel} must use HTTPS.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`Validation Error: ${fieldLabel} contains invalid URL credentials.`);
  }

  if (!ALLOWED_CLOUDINARY_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Validation Error: ${fieldLabel} must point to a verified Cloudinary asset (res.cloudinary.com).`
    );
  }

  return parsed.toString();
}

export function validateSavedSignaturePayload(payload: unknown): SavedSignatureMetadata {
  if (!payload || typeof payload !== "object") {
    throw new Error("Validation Error: Request body must be a JSON object.");
  }

  const data = payload as Record<string, unknown>;
  const signatureUrl = assertValidCloudinarySignatureUrl(data.signatureUrl, "signatureUrl");

  const publicIdRaw = data.signaturePublicId;
  if (typeof publicIdRaw !== "string" || !publicIdRaw.trim()) {
    throw new Error("Validation Error: signaturePublicId is required.");
  }
  const signaturePublicId = publicIdRaw.trim();
  if (signaturePublicId.length > MAX_PUBLIC_ID_LENGTH) {
    throw new Error("Validation Error: signaturePublicId exceeds maximum length.");
  }

  const signerName =
    typeof data.signerName === "string" && data.signerName.trim()
      ? data.signerName.trim().slice(0, MAX_NAME_LENGTH)
      : undefined;

  const signerTitle =
    typeof data.signerTitle === "string" && data.signerTitle.trim()
      ? data.signerTitle.trim().slice(0, MAX_TITLE_LENGTH)
      : undefined;

  return {
    signatureUrl,
    signaturePublicId,
    ...(signerName ? { signerName } : {}),
    ...(signerTitle ? { signerTitle } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function validateTradePartySignatureInput(
  payload: unknown,
  fallbackSignerName?: string
): TradePartySignature {
  if (!payload || typeof payload !== "object") {
    throw new Error("Validation Error: Signature metadata must be an object.");
  }

  const data = payload as Record<string, unknown>;
  const signatureImageUrl = assertValidCloudinarySignatureUrl(
    data.signatureImageUrl,
    "applicantSignature.signatureImageUrl"
  );

  const publicIdRaw = data.signaturePublicId;
  if (typeof publicIdRaw !== "string" || !publicIdRaw.trim()) {
    throw new Error("Validation Error: applicantSignature.signaturePublicId is required.");
  }
  const signaturePublicId = publicIdRaw.trim().slice(0, MAX_PUBLIC_ID_LENGTH);

  const rawName = typeof data.signerName === "string" ? data.signerName.trim() : "";
  const signerName = (rawName || fallbackSignerName || "").trim().slice(0, MAX_NAME_LENGTH);
  if (!signerName) {
    throw new Error("Validation Error: Signer name is required.");
  }

  const signerTitle =
    typeof data.signerTitle === "string" && data.signerTitle.trim()
      ? data.signerTitle.trim().slice(0, MAX_TITLE_LENGTH)
      : undefined;

  const signedAt =
    typeof data.signedAt === "string" && data.signedAt.trim()
      ? data.signedAt.trim()
      : new Date().toISOString();

  return {
    signerName,
    ...(signerTitle ? { signerTitle } : {}),
    signatureImageUrl,
    signaturePublicId,
    signedAt,
  };
}
