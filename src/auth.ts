import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

const SCRYPT_KEY_LENGTH = 64;

export interface JwtClaims {
  readonly iss: string;
  readonly sub: string;
  readonly iat: number;
  readonly exp: number;
  readonly [key: string]: unknown;
}

export interface JwkKey {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly alg: "EdDSA";
  readonly use: "sig";
  readonly kid: string;
  readonly x: string;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !expectedHex) return false;
  const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Ed25519 (`EdDSA`) JWT & JWKS authority.
 * Game servers can fetch `/.well-known/jwks.json` once and verify player/session tickets offline.
 */
export class EdDsaTokenAuthority {
  public readonly issuer: string;
  public readonly keyId: string;
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly jwk: JwkKey;

  public constructor(options?: {
    readonly issuer?: string;
    readonly privateKeyPem?: string;
  }) {
    this.issuer = options?.issuer ?? "game-master-server";
    if (options?.privateKeyPem) {
      this.privateKey = createPrivateKey(options.privateKeyPem);
      this.publicKey = createPublicKey(this.privateKey);
    } else {
      const pair = generateKeyPairSync("ed25519");
      this.privateKey = pair.privateKey;
      this.publicKey = pair.publicKey;
    }
    const exported = this.publicKey.export({ format: "jwk" }) as { x?: string };
    if (!exported.x) {
      throw new Error("Failed to export Ed25519 public JWK");
    }
    this.keyId = createHash("sha256").update(exported.x).digest("base64url").slice(0, 16);
    this.jwk = {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: this.keyId,
      x: exported.x,
    };
  }

  public jwks(): { readonly keys: readonly JwkKey[] } {
    return { keys: [this.jwk] };
  }

  public sign(
    subject: string,
    extraClaims: Record<string, unknown>,
    ttlSeconds: number,
  ): { readonly token: string; readonly expiresAt: number } {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const exp = nowSeconds + ttlSeconds;
    const header = base64UrlEncode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: this.keyId }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iss: this.issuer,
        sub: subject,
        iat: nowSeconds,
        exp,
        ...extraClaims,
      }),
    );
    const signingInput = `${header}.${payload}`;
    const signature = sign(null, Buffer.from(signingInput, "utf8"), this.privateKey).toString(
      "base64url",
    );
    return {
      token: `${signingInput}.${signature}`,
      expiresAt: exp * 1000,
    };
  }

  public verify(token: string): JwtClaims | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, signaturePart] = parts;
    if (!headerPart || !payloadPart || !signaturePart) return null;
    try {
      const header = JSON.parse(base64UrlDecode(headerPart).toString("utf8")) as {
        alg?: string;
        kid?: string;
      };
      if (header.alg !== "EdDSA") return null;
      const signingInput = `${headerPart}.${payloadPart}`;
      const ok = verify(
        null,
        Buffer.from(signingInput, "utf8"),
        this.publicKey,
        base64UrlDecode(signaturePart),
      );
      if (!ok) return null;
      const claims = JSON.parse(base64UrlDecode(payloadPart).toString("utf8")) as JwtClaims;
      if (claims.iss !== this.issuer || typeof claims.sub !== "string") return null;
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
      return claims;
    } catch {
      return null;
    }
  }
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim() || null;
}

export function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
