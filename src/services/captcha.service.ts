import crypto from "crypto";
import { sha256 } from "../utils/crypto.js";

const CAPTCHA_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CAPTCHA_TTL_MS = 5 * 60 * 1000;

interface StoredCaptchaChallenge {
  id: string;
  answerHash: string;
  ipAddress?: string;
  expiresAt: Date;
  usedAt: Date | null;
}

const globalCaptchaStore = globalThis as unknown as {
  __smsunmukt_backend_captcha_store?: Map<string, StoredCaptchaChallenge>;
};

if (!globalCaptchaStore.__smsunmukt_backend_captcha_store) {
  globalCaptchaStore.__smsunmukt_backend_captcha_store = new Map<string, StoredCaptchaChallenge>();
}

const captchaStore = globalCaptchaStore.__smsunmukt_backend_captcha_store;

function pruneExpiredChallenges() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  captchaStore.forEach((entry, id) => {
    if (entry.expiresAt.getTime() < cutoff) {
      captchaStore.delete(id);
    }
  });
}

function randomText(length = 6): string {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CAPTCHA_CHARS[bytes[i]! % CAPTCHA_CHARS.length];
  }
  return out;
}

function buildDistortedSvg(code: string): string {
  const width = 200;
  const height = 64;
  const lines: string[] = [];
  const dots: string[] = [];

  for (let i = 0; i < 6; i++) {
    const x1 = crypto.randomInt(0, 30);
    const y1 = crypto.randomInt(5, height - 5);
    const x2 = crypto.randomInt(width - 30, width);
    const y2 = crypto.randomInt(5, height - 5);
    const cx = crypto.randomInt(50, width - 50);
    const cy = crypto.randomInt(0, height);
    const colors = ["#3b82f6", "#6366f1", "#0ea5e9", "#64748b", "#ef4444"];
    const stroke = colors[i % colors.length];
    lines.push(
      `<path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" stroke="${stroke}" stroke-width="${(
        1 +
        Math.random() * 1.2
      ).toFixed(1)}" fill="none" opacity="0.55"/>`,
    );
  }

  for (let i = 0; i < 45; i++) {
    const cx = crypto.randomInt(4, width - 4);
    const cy = crypto.randomInt(4, height - 4);
    const r = (0.8 + Math.random() * 1.4).toFixed(1);
    dots.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="#94a3b8" opacity="0.5"/>`);
  }

  const chars = code
    .split("")
    .map((ch, idx) => {
      const x = 22 + idx * 28 + crypto.randomInt(-3, 4);
      const y = 40 + crypto.randomInt(-6, 7);
      const rot = crypto.randomInt(-22, 23);
      const size = crypto.randomInt(24, 30);
      const palette = ["#0f172a", "#1e3a8a", "#1e293b", "#312e81", "#0f766e"];
      const fill = palette[crypto.randomInt(0, palette.length)];
      return `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-family="monospace, sans-serif" font-weight="800" transform="rotate(${rot} ${x} ${y})">${ch}</text>`;
    })
    .join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" rx="8" fill="#f8fafc"/>
    ${dots.join("")}
    ${lines.join("")}
    ${chars}
  </svg>`;

  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

export const captchaService = {
  async generate(ipAddress?: string, oldCaptchaId?: string) {
    if (oldCaptchaId) {
      const existing = captchaStore.get(oldCaptchaId);
      if (existing && !existing.usedAt) {
        existing.usedAt = new Date();
      }
    }

    // Opportunistic cleanup of expired challenges
    pruneExpiredChallenges();

    const code = randomText(6);
    const answerHash = sha256(code.toUpperCase());
    const expiresAt = new Date(Date.now() + CAPTCHA_TTL_MS);
    const id = crypto.randomUUID();

    captchaStore.set(id, {
      id,
      answerHash,
      ipAddress,
      expiresAt,
      usedAt: null,
    });

    return {
      captchaId: id,
      captchaImage: buildDistortedSvg(code),
      expiresAt,
    };
  },

  async verifyAndConsume(captchaId: string, captchaCode: string): Promise<{ valid: boolean; error?: string }> {
    const cleanId = captchaId.trim();
    const cleanCode = captchaCode.trim().toUpperCase();
    if (!cleanId || !cleanCode) {
      return { valid: false, error: "CAPTCHA challenge and code are required" };
    }

    const challenge = captchaStore.get(cleanId);

    if (!challenge) {
      return { valid: false, error: "Invalid CAPTCHA challenge. Please refresh." };
    }

    if (challenge.usedAt) {
      return { valid: false, error: "CAPTCHA already used. Please refresh and try again." };
    }

    // Single-use: invalidate immediately regardless of outcome
    challenge.usedAt = new Date();

    if (challenge.expiresAt.getTime() < Date.now()) {
      return { valid: false, error: "CAPTCHA expired. Please refresh and try again." };
    }

    const providedHash = sha256(cleanCode);
    const valid = crypto.timingSafeEqual(
      Buffer.from(providedHash, "hex"),
      Buffer.from(challenge.answerHash, "hex"),
    );

    if (!valid) {
      return { valid: false, error: "Incorrect security code. Please try again." };
    }

    return { valid: true };
  },
};
