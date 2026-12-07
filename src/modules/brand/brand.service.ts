import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import { ApiError } from "../../utils/api-error.js";

export const BRAND_SLOTS = [
  "applicationLogo",
  "applicationLogoLight",
  "applicationLogoDark",
  "applicationIcon",
  "favicon",
  "loginLogo",
  "appIcon",
] as const;

export type BrandSlot = (typeof BRAND_SLOTS)[number];

const UPLOAD_ROOT = path.resolve(process.cwd(), "uploads", "brand");

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_FAVICON_BYTES = 1 * 1024 * 1024; // 1 MB
const MIN_DIMENSION = 16;
const MAX_DIMENSION = 4096;

export interface BrandConfigDTO {
  applicationName: string;
  applicationTagline: string;
  supportEmail: string;
  applicationLogo: string | null;
  applicationLogoLight: string | null;
  applicationLogoDark: string | null;
  applicationIcon: string | null;
  favicon: string | null;
  loginLogo: string | null;
  appIcon: string | null;
  version: number;
  updatedAt: string;
}

export const DEFAULT_BRAND_CONFIG: BrandConfigDTO = {
  applicationName: "Noxira",
  applicationTagline: "Powering Business Communication",
  supportEmail: "support@noxira.io",
  applicationLogo: null,
  applicationLogoLight: null,
  applicationLogoDark: null,
  applicationIcon: null,
  favicon: null,
  loginLogo: null,
  appIcon: null,
  version: 1,
  updatedAt: new Date(0).toISOString(),
};

function sanitizeSvg(svgBuffer: Buffer): Buffer {
  let svg = svgBuffer.toString("utf8");
  if (!/<svg[\s>]/i.test(svg)) {
    throw ApiError.badRequest("Invalid SVG file: missing <svg> root element");
  }
  // Remove dangerous tags and attributes
  svg = svg
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<(iframe|object|embed|applet)[\s\S]*?>[\s\S]*?<\/\1>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "");
  return Buffer.from(svg, "utf8");
}

function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

/**
 * Built-in edge-connected flood-fill background removal using Sharp.
 * Only removes pixels connected to the outer image boundary that match the
 * dominant corner background color, preserving interior logo artwork & text.
 */
async function removeBackgroundLocally(inputBuffer: Buffer): Promise<{ buffer: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(inputBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height, channels } = info;
  if (channels !== 4 || width < 4 || height < 4) {
    throw ApiError.badRequest("Image is too small or unsupported for background removal");
  }

  // Sample 4 corners to determine background color
  const cornerCoords = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let opaqueCorners = 0;

  for (const [cx, cy] of cornerCoords) {
    const idx = (cy * width + cx) * 4;
    if (data[idx + 3] > 200) {
      sumR += data[idx];
      sumG += data[idx + 1];
      sumB += data[idx + 2];
      opaqueCorners++;
    }
  }

  if (opaqueCorners === 0) {
    throw ApiError.badRequest("This image already has a transparent background.");
  }

  const bgR = Math.round(sumR / opaqueCorners);
  const bgG = Math.round(sumG / opaqueCorners);
  const bgB = Math.round(sumB / opaqueCorners);

  const hardTolSq = 32 * 32 * 3;
  const softTolSq = 54 * 54 * 3;
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;

  const enqueueIfBg = (x: number, y: number) => {
    const p = y * width + x;
    if (visited[p]) return;
    const idx = p * 4;
    const a = data[idx + 3];
    if (a < 15) {
      visited[p] = 1;
      queue[tail++] = p;
      return;
    }
    const dSq = colorDistSq(data[idx], data[idx + 1], data[idx + 2], bgR, bgG, bgB);
    if (dSq <= hardTolSq) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  };

  // Seed flood-fill from all 4 outer borders
  for (let x = 0; x < width; x++) {
    enqueueIfBg(x, 0);
    enqueueIfBg(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    enqueueIfBg(0, y);
    enqueueIfBg(width - 1, y);
  }

  let removedCount = 0;
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    data[p * 4 + 3] = 0;
    removedCount++;

    if (x > 0) enqueueIfBg(x - 1, y);
    if (x < width - 1) enqueueIfBg(x + 1, y);
    if (y > 0) enqueueIfBg(x, y - 1);
    if (y < height - 1) enqueueIfBg(x, y + 1);
  }

  if (removedCount < width * height * 0.01) {
    throw ApiError.badRequest(
      "Could not detect a uniform edge background to remove automatically. Please upload a transparent PNG/WebP manually or configure REMOVE_BG_API_KEY.",
    );
  }

  // Soft feather pass on immediate neighbors of removed pixels
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const p = y * width + x;
      if (visited[p]) continue;
      const hasRemovedNeighbor =
        visited[p - 1] || visited[p + 1] || visited[p - width] || visited[p + width];
      if (!hasRemovedNeighbor) continue;
      const idx = p * 4;
      const dSq = colorDistSq(data[idx], data[idx + 1], data[idx + 2], bgR, bgG, bgB);
      if (dSq <= softTolSq) {
        const ratio = Math.max(0, (dSq - hardTolSq) / (softTolSq - hardTolSq));
        data[idx + 3] = Math.round(data[idx + 3] * ratio);
      }
    }
  }

  const outBuffer = await sharp(data, {
    raw: { width, height, channels: 4 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  return { buffer: outBuffer, width, height };
}

async function removeBackgroundViaApi(inputBuffer: Buffer, fileName: string): Promise<Buffer> {
  if (!env.REMOVE_BG_API_KEY) {
    throw ApiError.badRequest("REMOVE_BG_API_KEY is not configured");
  }
  const form = new FormData();
  form.append("image_file", new Blob([new Uint8Array(inputBuffer)]), fileName);
  form.append("size", "auto");

  const res = await fetch("https://api.remove.bg/v1.0/removebg", {
    method: "POST",
    headers: {
      "X-Api-Key": env.REMOVE_BG_API_KEY,
    },
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "External background removal failed");
    throw new ApiError(502, `Background removal service failed (${res.status}): ${errText.slice(0, 180)}`);
  }

  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

function toDTO(row: {
  applicationName: string;
  applicationTagline: string;
  supportEmail: string;
  applicationLogo: string | null;
  applicationLogoLight: string | null;
  applicationLogoDark: string | null;
  applicationIcon: string | null;
  favicon: string | null;
  loginLogo: string | null;
  appIcon: string | null;
  version: number;
  updatedAt: Date;
}): BrandConfigDTO {
  return {
    applicationName: row.applicationName,
    applicationTagline: row.applicationTagline,
    supportEmail: row.supportEmail,
    applicationLogo: row.applicationLogo,
    applicationLogoLight: row.applicationLogoLight,
    applicationLogoDark: row.applicationLogoDark,
    applicationIcon: row.applicationIcon,
    favicon: row.favicon,
    loginLogo: row.loginLogo,
    appIcon: row.appIcon,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function ensureSettingsRow() {
  return prisma.platformBrandSettings.upsert({
    where: { key: "default" },
    update: {},
    create: {
      key: "default",
      applicationName: "Noxira",
      applicationTagline: "Powering Business Communication",
      supportEmail: "support@noxira.io",
      version: 1,
    },
  });
}

export const brandService = {
  async getPublicBrandConfig(): Promise<BrandConfigDTO> {
    try {
      const row = await ensureSettingsRow();
      return toDTO(row);
    } catch {
      return DEFAULT_BRAND_CONFIG;
    }
  },

  async updateBrandTextSettings(
    input: { applicationName?: string; applicationTagline?: string; supportEmail?: string },
    userId: string,
  ): Promise<BrandConfigDTO> {
    await ensureSettingsRow();
    const row = await prisma.platformBrandSettings.update({
      where: { key: "default" },
      data: {
        ...(input.applicationName !== undefined ? { applicationName: input.applicationName.trim() } : {}),
        ...(input.applicationTagline !== undefined ? { applicationTagline: input.applicationTagline.trim() } : {}),
        ...(input.supportEmail !== undefined ? { supportEmail: input.supportEmail.trim() } : {}),
        updatedById: userId,
        version: { increment: 1 },
      },
    });
    return toDTO(row);
  },

  async uploadBrandAsset(
    slot: BrandSlot,
    file: { fileName: string; mimeType: string; contentBase64: string },
    userId: string,
  ) {
    if (!ALLOWED_MIME_TYPES.has(file.mimeType)) {
      throw ApiError.badRequest("Unsupported file type. Allowed: PNG, JPG, JPEG, SVG, WebP.");
    }

    const base64Clean = file.contentBase64.replace(/^data:[^;]+;base64,/, "");
    let buffer: Buffer = Buffer.from(base64Clean, "base64");

    const maxBytes = slot === "favicon" ? MAX_FAVICON_BYTES : MAX_LOGO_BYTES;
    if (buffer.length === 0 || buffer.length > maxBytes) {
      throw ApiError.badRequest(
        `File size must be between 1 byte and ${Math.round(maxBytes / (1024 * 1024))}MB.`,
      );
    }

    let width: number | null = null;
    let height: number | null = null;
    let isTransparent = false;
    let ext = path.extname(file.fileName).toLowerCase().replace(/[^a-z0-9.]/g, "");

    if (file.mimeType === "image/svg+xml") {
      buffer = sanitizeSvg(buffer);
      ext = ".svg";
      isTransparent = true;
    } else if (file.mimeType === "image/x-icon" || file.mimeType === "image/vnd.microsoft.icon") {
      ext = ".ico";
      isTransparent = true;
    } else {
      const meta = await sharp(buffer).metadata().catch(() => null);
      if (!meta || !meta.width || !meta.height) {
        throw ApiError.badRequest("Invalid or corrupted image file.");
      }
      if (
        meta.width < MIN_DIMENSION ||
        meta.height < MIN_DIMENSION ||
        meta.width > MAX_DIMENSION ||
        meta.height > MAX_DIMENSION
      ) {
        throw ApiError.badRequest(
          `Image dimensions must be between ${MIN_DIMENSION}x${MIN_DIMENSION} and ${MAX_DIMENSION}x${MAX_DIMENSION} pixels.`,
        );
      }
      width = meta.width;
      height = meta.height;
      isTransparent = Boolean(meta.hasAlpha);
      if (!ext) {
        ext = file.mimeType === "image/png" ? ".png" : file.mimeType === "image/webp" ? ".webp" : ".jpg";
      }
    }

    fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
    const storageKey = `${slot}-${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(UPLOAD_ROOT, storageKey), buffer);

    const asset = await prisma.brandAsset.create({
      data: {
        slot,
        fileName: file.fileName.slice(0, 120),
        mimeType: file.mimeType,
        sizeBytes: buffer.length,
        width,
        height,
        storageKey,
        isTransparent,
        createdById: userId,
      },
    });

    await ensureSettingsRow();
    const assetUrl = `/api/v1/brand/assets/${storageKey}`;
    const brandRow = await prisma.platformBrandSettings.update({
      where: { key: "default" },
      data: {
        [slot]: assetUrl,
        updatedById: userId,
        version: { increment: 1 },
      },
    });

    return {
      brand: toDTO(brandRow),
      asset: {
        id: asset.id,
        slot: asset.slot,
        url: assetUrl,
        width: asset.width,
        height: asset.height,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        isTransparent: asset.isTransparent,
      },
    };
  },

  async removeBackground(assetId: string, userId: string) {
    const original = await prisma.brandAsset.findUnique({ where: { id: assetId } });
    if (!original) {
      throw ApiError.notFound("Original brand asset not found");
    }

    if (original.mimeType === "image/svg+xml" || original.mimeType.includes("icon")) {
      throw ApiError.badRequest("SVG and ICO assets already support transparency natively.");
    }

    const originalPath = path.join(UPLOAD_ROOT, original.storageKey);
    if (!fs.existsSync(originalPath)) {
      throw ApiError.notFound("Original asset file is missing from storage");
    }

    const originalBuffer = fs.readFileSync(originalPath);
    let processedBuffer: Buffer;
    let width = original.width;
    let height = original.height;

    if (env.REMOVE_BG_API_KEY) {
      processedBuffer = await removeBackgroundViaApi(originalBuffer, original.fileName);
      const meta = await sharp(processedBuffer).metadata().catch(() => null);
      if (meta?.width && meta?.height) {
        width = meta.width;
        height = meta.height;
      }
    } else {
      const localResult = await removeBackgroundLocally(originalBuffer);
      processedBuffer = localResult.buffer;
      width = localResult.width;
      height = localResult.height;
    }

    fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
    const storageKey = `${original.slot}-nobg-${crypto.randomUUID()}.png`;
    fs.writeFileSync(path.join(UPLOAD_ROOT, storageKey), processedBuffer);

    const processed = await prisma.brandAsset.create({
      data: {
        slot: original.slot,
        fileName: `${path.parse(original.fileName).name}-transparent.png`,
        mimeType: "image/png",
        sizeBytes: processedBuffer.length,
        width,
        height,
        storageKey,
        isTransparent: true,
        originalAssetId: original.id,
        createdById: userId,
      },
    });

    return {
      originalAsset: {
        id: original.id,
        url: `/api/v1/brand/assets/${original.storageKey}`,
      },
      processedAsset: {
        id: processed.id,
        slot: processed.slot,
        url: `/api/v1/brand/assets/${processed.storageKey}`,
        width: processed.width,
        height: processed.height,
        mimeType: processed.mimeType,
        sizeBytes: processed.sizeBytes,
        isTransparent: true,
      },
    };
  },

  async acceptProcessedAsset(slot: BrandSlot, processedAssetId: string, userId: string): Promise<BrandConfigDTO> {
    const processed = await prisma.brandAsset.findUnique({ where: { id: processedAssetId } });
    if (!processed) {
      throw ApiError.notFound("Processed asset not found");
    }

    await ensureSettingsRow();
    const assetUrl = `/api/v1/brand/assets/${processed.storageKey}`;
    const row = await prisma.platformBrandSettings.update({
      where: { key: "default" },
      data: {
        [slot]: assetUrl,
        updatedById: userId,
        version: { increment: 1 },
      },
    });
    return toDTO(row);
  },

  async clearBrandSlot(slot: BrandSlot, userId: string): Promise<BrandConfigDTO> {
    await ensureSettingsRow();
    const row = await prisma.platformBrandSettings.update({
      where: { key: "default" },
      data: {
        [slot]: null,
        updatedById: userId,
        version: { increment: 1 },
      },
    });
    return toDTO(row);
  },

  async resetToDefaults(userId: string): Promise<BrandConfigDTO> {
    await ensureSettingsRow();
    const row = await prisma.platformBrandSettings.update({
      where: { key: "default" },
      data: {
        applicationName: "Noxira",
        applicationTagline: "Powering Business Communication",
        supportEmail: "support@noxira.io",
        applicationLogo: null,
        applicationLogoLight: null,
        applicationLogoDark: null,
        applicationIcon: null,
        favicon: null,
        loginLogo: null,
        appIcon: null,
        updatedById: userId,
        version: { increment: 1 },
      },
    });
    return toDTO(row);
  },

  async getAssetFile(storageKey: string): Promise<{ filePath: string; mimeType: string }> {
    const cleanKey = path.basename(storageKey);
    if (!cleanKey || cleanKey !== storageKey || cleanKey.includes("..")) {
      throw ApiError.badRequest("Invalid asset key");
    }

    const asset = await prisma.brandAsset.findUnique({ where: { storageKey: cleanKey } });
    if (!asset) {
      throw ApiError.notFound("Brand asset not found");
    }

    const filePath = path.join(UPLOAD_ROOT, cleanKey);
    if (!fs.existsSync(filePath)) {
      throw ApiError.notFound("Brand asset file missing");
    }

    return { filePath, mimeType: asset.mimeType };
  },
};
