"use client";

import React, { useRef, useState, useEffect } from "react";
import { PenTool, Upload, Eraser, CheckCircle2, BookmarkCheck } from "lucide-react";
import { SavedSignatureMetadata, TradePartySignature } from "@/types/traceability";
import { useFirebase } from "@/context/FirebaseContext";

export interface SignatureFieldState {
  signerName: string;
  signerTitle: string;
  signatureFile: File | null;
  previewUrl: string | null;
  reusedSignatureUrl?: string | null;
  reusedSignaturePublicId?: string | null;
}

export function hasCapturedSignature(state: SignatureFieldState): boolean {
  return Boolean(
    state.signatureFile ||
      (state.reusedSignatureUrl && state.reusedSignaturePublicId)
  );
}

/**
 * Resolves a SignatureFieldState to a verified Cloudinary TradePartySignature.
 * - If reusing a saved Cloudinary signature, returns it directly without re-uploading.
 * - If a new drawn/uploaded file is present, uploads it to Cloudinary via /api/upload/trade-document
 *   and saves it to /api/user/signature for cross-platform reuse.
 */
export async function resolveAndPersistSignature(
  token: string,
  state: SignatureFieldState,
  onSaved?: (saved: SavedSignatureMetadata) => void
): Promise<{
  signature: TradePartySignature;
  savedSignature: SavedSignatureMetadata | null;
}> {
  const signerName = state.signerName.trim();
  const signerTitle = state.signerTitle.trim() || undefined;
  const now = new Date().toISOString();

  if (state.reusedSignatureUrl && state.reusedSignaturePublicId && !state.signatureFile) {
    return {
      signature: {
        signerName,
        ...(signerTitle ? { signerTitle } : {}),
        signatureImageUrl: state.reusedSignatureUrl,
        signaturePublicId: state.reusedSignaturePublicId,
        signedAt: now,
      },
      savedSignature: null,
    };
  }

  if (!state.signatureFile) {
    throw new Error("Please draw, upload, or select your saved signature first.");
  }

  const fd = new FormData();
  fd.append("file", state.signatureFile);
  fd.append("kind", "signature");

  const uploadRes = await fetch("/api/upload/trade-document", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: fd,
  });

  const uploadData = await uploadRes.json();
  if (!uploadRes.ok || !uploadData?.success || !uploadData?.asset?.secureUrl) {
    throw new Error(uploadData?.error || "Failed to upload signature image to Cloudinary.");
  }

  const secureUrl: string = uploadData.asset.secureUrl;
  const publicId: string = uploadData.asset.publicId;

  // Persist to user profile so it can be reused across certificates, POs, and other flows
  let savedSignature: SavedSignatureMetadata | null = {
    signatureUrl: secureUrl,
    signaturePublicId: publicId,
    ...(signerName ? { signerName } : {}),
    ...(signerTitle ? { signerTitle } : {}),
    updatedAt: now,
  };

  try {
    const saveRes = await fetch("/api/user/signature", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        signatureUrl: secureUrl,
        signaturePublicId: publicId,
        signerName: signerName || undefined,
        signerTitle,
      }),
    });
    const saveData = await saveRes.json();
    if (saveRes.ok && saveData?.success && saveData?.savedSignature) {
      savedSignature = saveData.savedSignature as SavedSignatureMetadata;
    }
  } catch {
    // Non-fatal if background profile save retries later, but Cloudinary upload succeeded
  }

  if (savedSignature && onSaved) {
    onSaved(savedSignature);
  }

  return {
    signature: {
      signerName,
      ...(signerTitle ? { signerTitle } : {}),
      signatureImageUrl: secureUrl,
      signaturePublicId: publicId,
      signedAt: now,
    },
    savedSignature,
  };
}

interface SignaturePadFieldProps {
  label?: string;
  value: SignatureFieldState;
  onChange: (next: SignatureFieldState) => void;
  savedSignature?: SavedSignatureMetadata | null;
  allowSavedReuse?: boolean;
  signerNamePlaceholder?: string;
  signerTitlePlaceholder?: string;
  helperNote?: string;
}

export function SignaturePadField({
  label = "Authorized Signature",
  value,
  onChange,
  savedSignature,
  allowSavedReuse = true,
  signerNamePlaceholder = "Full name of authorized signatory",
  signerTitlePlaceholder = "e.g. Farm Owner, Cooperative Manager (optional)",
  helperNote,
}: SignaturePadFieldProps) {
  const { userProfile, user } = useFirebase();
  const effectiveSavedSignature =
    allowSavedReuse
      ? savedSignature !== undefined
        ? savedSignature
        : userProfile?.savedSignature ?? null
      : null;

  const hasSaved = Boolean(effectiveSavedSignature?.signatureUrl && effectiveSavedSignature?.signaturePublicId);

  const [manualMode, setManualMode] = useState<"saved" | "draw" | "upload" | null>(null);
  const mode: "saved" | "draw" | "upload" = manualMode ?? (hasSaved ? "saved" : "draw");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const hasStrokesRef = useRef(false);
  const initializedSavedRef = useRef(false);
  const [hasDrawing, setHasDrawing] = useState(false);

  // Sync saved Cloudinary signature into parent form state once when available
  useEffect(() => {
    if (!hasSaved || !effectiveSavedSignature || initializedSavedRef.current) return;
    if (value.signatureFile || manualMode === "draw" || manualMode === "upload") return;

    initializedSavedRef.current = true;
    onChange({
      ...value,
      signerName:
        value.signerName.trim() ||
        effectiveSavedSignature.signerName ||
        user?.displayName ||
        "",
      signerTitle:
        value.signerTitle.trim() ||
        effectiveSavedSignature.signerTitle ||
        "",
      signatureFile: null,
      previewUrl: effectiveSavedSignature.signatureUrl,
      reusedSignatureUrl: effectiveSavedSignature.signatureUrl,
      reusedSignaturePublicId: effectiveSavedSignature.signaturePublicId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasSaved, effectiveSavedSignature?.signatureUrl, effectiveSavedSignature?.signaturePublicId, manualMode]);

  // Initialize crisp canvas backing store when drawing
  useEffect(() => {
    if (mode !== "draw") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // White background so PNG exports cleanly into PDFs and Cloudinary
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#0b3528";
    ctx.lineWidth = 2.6;
  }, [mode]);

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    canvas.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const pt = getCanvasPoint(e);
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const pt = getCanvasPoint(e);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    hasStrokesRef.current = true;
    if (!hasDrawing) setHasDrawing(true);
  };

  const exportCanvasToState = () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasStrokesRef.current) return;
    const dataUrl = canvas.toDataURL("image/png");
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `signature-${Date.now()}.png`, {
          type: "image/png",
        });
        onChange({
          ...value,
          signatureFile: file,
          previewUrl: dataUrl,
          reusedSignatureUrl: null,
          reusedSignaturePublicId: null,
        });
      },
      "image/png",
      0.95
    );
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
    exportCanvasToState();
  };

  const handleClearCanvas = () => {
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
    }
    hasStrokesRef.current = false;
    setHasDrawing(false);
    onChange({
      ...value,
      signatureFile: null,
      previewUrl: null,
      reusedSignatureUrl: null,
      reusedSignaturePublicId: null,
    });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      onChange({
        ...value,
        signatureFile: file,
        previewUrl: typeof reader.result === "string" ? reader.result : null,
        reusedSignatureUrl: null,
        reusedSignaturePublicId: null,
      });
    };
    reader.readAsDataURL(file);
  };

  const switchToSaved = () => {
    if (!effectiveSavedSignature) return;
    setManualMode("saved");
    hasStrokesRef.current = false;
    setHasDrawing(false);
    onChange({
      ...value,
      signerName:
        value.signerName.trim() ||
        effectiveSavedSignature.signerName ||
        user?.displayName ||
        "",
      signerTitle:
        value.signerTitle.trim() ||
        effectiveSavedSignature.signerTitle ||
        "",
      signatureFile: null,
      previewUrl: effectiveSavedSignature.signatureUrl,
      reusedSignatureUrl: effectiveSavedSignature.signatureUrl,
      reusedSignaturePublicId: effectiveSavedSignature.signaturePublicId,
    });
  };

  const switchToDraw = () => {
    setManualMode("draw");
    hasStrokesRef.current = false;
    setHasDrawing(false);
    onChange({
      ...value,
      signatureFile: null,
      previewUrl: null,
      reusedSignatureUrl: null,
      reusedSignaturePublicId: null,
    });
  };

  const switchToUpload = () => {
    setManualMode("upload");
    hasStrokesRef.current = false;
    setHasDrawing(false);
    onChange({
      ...value,
      signatureFile: null,
      previewUrl: null,
      reusedSignatureUrl: null,
      reusedSignaturePublicId: null,
    });
  };

  return (
    <div className="rounded-2xl border border-[#dfe7d8] bg-[#fafcf9] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-bold text-[#10251d] flex items-center gap-1.5">
          <PenTool size={14} className="text-[#2d6130]" />
          {label}
        </span>

        <div className="inline-flex flex-wrap rounded-full border border-[#dfe7d8] bg-white p-0.5 text-[11px] font-bold">
          {hasSaved && (
            <button
              type="button"
              onClick={switchToSaved}
              className={`rounded-full px-3 py-1 transition cursor-pointer whitespace-nowrap inline-flex items-center gap-1 ${
                mode === "saved"
                  ? "bg-[#0b3528] text-white"
                  : "text-[#2d6130] hover:bg-[#edf7e8]"
              }`}
            >
              <BookmarkCheck size={12} /> Saved Signature
            </button>
          )}
          <button
            type="button"
            onClick={switchToDraw}
            className={`rounded-full px-3 py-1 transition cursor-pointer whitespace-nowrap ${
              mode === "draw"
                ? "bg-[#0b3528] text-white"
                : "text-[#57655d] hover:text-[#10251d]"
            }`}
          >
            {hasSaved ? "Draw New" : "Draw Signature"}
          </button>
          <button
            type="button"
            onClick={switchToUpload}
            className={`rounded-full px-3 py-1 transition cursor-pointer whitespace-nowrap ${
              mode === "upload"
                ? "bg-[#0b3528] text-white"
                : "text-[#57655d] hover:text-[#10251d]"
            }`}
          >
            {hasSaved ? "Upload New" : "Upload Image"}
          </button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="block text-[11px] font-semibold text-[#57655d] mb-1">
            Authorized Signer Name *
          </label>
          <input
            type="text"
            required
            value={value.signerName}
            onChange={(e) => onChange({ ...value, signerName: e.target.value })}
            placeholder={signerNamePlaceholder}
            className="w-full rounded-xl border border-[#dfe7d8] bg-white px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130]"
          />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-[#57655d] mb-1">
            Title / Designation
          </label>
          <input
            type="text"
            value={value.signerTitle}
            onChange={(e) => onChange({ ...value, signerTitle: e.target.value })}
            placeholder={signerTitlePlaceholder}
            className="w-full rounded-xl border border-[#dfe7d8] bg-white px-3 py-2 text-xs font-medium text-[#10251d] outline-none focus:border-[#2d6130]"
          />
        </div>
      </div>

      {mode === "saved" && effectiveSavedSignature ? (
        <div className="rounded-xl border border-[#cdebc2] bg-white p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-[#2d6130]">
              <CheckCircle2 size={14} /> Using Saved Signature from Cloudinary Profile
            </span>
            {effectiveSavedSignature.updatedAt && (
              <span className="text-[10px] text-[#6f7e73]">
                Saved {new Date(effectiveSavedSignature.updatedAt).toLocaleDateString()}
              </span>
            )}
          </div>
          <div className="flex items-center justify-center rounded-lg border border-[#edf1ea] bg-[#fafcf9] p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={effectiveSavedSignature.signatureUrl}
              alt="Saved authorized signature"
              referrerPolicy="no-referrer"
              className="max-h-20 max-w-[260px] object-contain"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#57655d]">
            <span>This signature is automatically reused across certificates and trade orders.</span>
            <button
              type="button"
              onClick={switchToDraw}
              className="font-bold text-[#0b3528] hover:underline cursor-pointer"
            >
              Replace Signature
            </button>
          </div>
        </div>
      ) : mode === "draw" ? (
        <div className="space-y-2">
          <div className="relative overflow-hidden rounded-xl border border-dashed border-[#b6cab0] bg-white">
            <canvas
              ref={canvasRef}
              width={600}
              height={170}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={handlePointerUp}
              className="block h-[130px] w-full cursor-crosshair touch-none"
            />
            {!hasDrawing && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-[#8a998f]">
                Sign here using your mouse, trackpad, or finger
              </div>
            )}
          </div>
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#57655d]">
              {value.signatureFile ? (
                <span className="inline-flex items-center gap-1 font-semibold text-[#2d6130]">
                  <CheckCircle2 size={13} /> Signature captured — will be saved to Cloudinary for future reuse
                </span>
              ) : (
                helperNote || "Required: draw your signature above (saved securely for future reuse)"
              )}
            </span>
            <button
              type="button"
              onClick={handleClearCanvas}
              className="inline-flex items-center gap-1 rounded-full border border-[#dfe7d8] bg-white px-3 py-1 font-bold text-[#57655d] hover:bg-[#f0f4ec] cursor-pointer whitespace-nowrap"
            >
              <Eraser size={12} /> Clear
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-[#b6cab0] bg-white px-4 py-5 text-center transition hover:bg-[#f4f8f1]">
            <Upload size={18} className="text-[#2d6130]" />
            <span className="mt-1.5 text-xs font-bold text-[#10251d]">
              {value.signatureFile ? value.signatureFile.name : "Upload Signature Image (PNG, JPG, WEBP)"}
            </span>
            <span className="mt-0.5 text-[11px] text-[#57655d]">
              Uploaded to Cloudinary and saved on your profile for reuse
            </span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleFileUpload}
              className="hidden"
            />
          </label>
          {value.previewUrl && !value.reusedSignatureUrl && (
            <div className="flex items-center justify-between rounded-xl border border-[#dfe7d8] bg-white p-2.5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={value.previewUrl}
                alt="Uploaded signature preview"
                className="max-h-14 max-w-[200px] object-contain"
              />
              <button
                type="button"
                onClick={() =>
                  onChange({
                    ...value,
                    signatureFile: null,
                    previewUrl: null,
                    reusedSignatureUrl: null,
                    reusedSignaturePublicId: null,
                  })
                }
                className="rounded-full border border-[#dfe7d8] px-3 py-1 text-[11px] font-bold text-gray-600 hover:bg-gray-50 cursor-pointer"
              >
                Remove
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
