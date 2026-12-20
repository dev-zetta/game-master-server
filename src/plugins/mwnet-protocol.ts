import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { isIP } from "node:net";

export const MWNET_SIGNATURE_DOMAIN = "MWNet discovery v1\n";
export const MWNET_MAX_PAYLOAD_BYTES = 256 * 1024;
export const MWNET_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MWNET_MAX_LISTINGS = 1000;
export const MWNET_MAX_STORED_BYTES = 16 * 1024 * 1024;

// ASN.1 SPKI DER prefix for raw 32-byte Ed25519 public keys (OID 1.3.101.112).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
// ASN.1 PKCS#8 DER prefix for raw 32-byte Ed25519 private seeds.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const LOWER_HEX_RE = /^[0-9a-f]*$/;
const SERVER_ID_RE = /^[0-9a-zA-Z_-]{43}$/;
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

export interface MwnetContentEntry {
  readonly name: string;
  readonly hashes: readonly number[];
}

export interface MwnetListing {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly version: string;
  readonly protocol: number;
  readonly players: number;
  readonly capacity: number;
  readonly password: boolean;
  readonly content: readonly MwnetContentEntry[];
}

export interface MwnetEnvelope {
  readonly origin: string;
  readonly operation: "announce" | "withdraw";
  readonly nonce: string;
  readonly publicKey: string;
  readonly payload: string;
  readonly signature: string;
}

export class MwnetProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MwnetProtocolError";
  }
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new MwnetProtocolError(message);
  }
}

export function isValidMwnetServerId(id: string): boolean {
  return SERVER_ID_RE.test(id);
}

export function isValidMwnetOrigin(origin: string): boolean {
  if (!origin.startsWith("https://") || origin.length <= 8 || origin.length > 300) {
    return false;
  }
  const authority = origin.slice(8);
  for (let i = 0; i < authority.length; i += 1) {
    const code = authority.charCodeAt(i);
    if (code < 33 || code >= 127) return false;
    const ch = authority[i];
    if (ch === "/" || ch === "\\" || ch === "?" || ch === "#" || ch === "@") return false;
  }
  return true;
}

export function unhexStrict(text: string, maxBytes: number): Buffer {
  assertCondition(
    text.length % 2 === 0 && text.length / 2 <= maxBytes && LOWER_HEX_RE.test(text),
    "invalid canonical lowercase hex",
  );
  return Buffer.from(text, "hex");
}

export function mwnetServerIdFromPublicKey(publicKeyHex: string): string {
  const keyBytes = unhexStrict(publicKeyHex, 32);
  assertCondition(keyBytes.length === 32, "invalid Ed25519 public key length");
  return keyBytes.toString("base64url");
}

export function mwnetFingerprintFromPublicKey(publicKeyHex: string): string {
  return `ed25519/${mwnetServerIdFromPublicKey(publicKeyHex)}`;
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validateListingFields(listing: MwnetListing): void {
  assertCondition(
    listing.name.length > 0 && listing.name.length <= 128 && listing.version.length <= 64,
    "invalid server name or version",
  );
  assertCondition(
    !hasControlCharacters(listing.name) &&
      !hasControlCharacters(listing.version) &&
      !hasControlCharacters(listing.host),
    "control character in discovery string",
  );
  assertCondition(
    Number.isInteger(listing.port) && listing.port >= 1 && listing.port <= 65535,
    "invalid server port",
  );
  assertCondition(
    Number.isInteger(listing.capacity) &&
      listing.capacity >= 1 &&
      listing.capacity <= 65535 &&
      Number.isInteger(listing.players) &&
      listing.players >= 0 &&
      listing.players <= listing.capacity &&
      Number.isInteger(listing.protocol) &&
      listing.protocol >= 1 &&
      listing.protocol <= 65535,
    "invalid server capacity or protocol",
  );
  assertCondition(
    listing.host.length > 0 && listing.host.length <= 253 && !listing.host.includes("%"),
    "invalid server endpoint",
  );
  assertCondition(listing.content.length <= 1000, "too many content files");
  const seen = new Set<string>();
  for (const item of listing.content) {
    assertCondition(
      item.name.length > 0 &&
        item.name.length <= 256 &&
        !hasControlCharacters(item.name) &&
        item.hashes.length <= 50 &&
        !seen.has(item.name),
      "invalid content requirements",
    );
    seen.add(item.name);
    for (const hash of item.hashes) {
      assertCondition(
        Number.isInteger(hash) && hash >= 0 && hash <= 0xffff_ffff,
        "invalid content hash",
      );
    }
  }
}

class BinaryWriter {
  private readonly chunks: Buffer[] = [];

  u32(value: number): void {
    const buf = Buffer.allocUnsafe(4);
    buf.writeUInt32LE(value >>> 0, 0);
    this.chunks.push(buf);
  }

  text(value: string): void {
    const encoded = Buffer.from(value, "utf8");
    this.u32(encoded.length);
    this.chunks.push(encoded);
  }

  bytes(value: Buffer): void {
    this.u32(value.length);
    this.chunks.push(value);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

class BinaryReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  u32(): number {
    assertCondition(this.remaining >= 4, "truncated discovery payload");
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  u16FromU32(): number {
    const value = this.u32();
    assertCondition(value <= 65535, "discovery integer out of range");
    return value;
  }

  text(maxBytes: number): string {
    const length = this.u32();
    assertCondition(
      length <= maxBytes && length <= this.remaining,
      "invalid discovery string length",
    );
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    let decoded: string;
    try {
      decoded = UTF8_STRICT.decode(slice);
    } catch {
      throw new MwnetProtocolError("invalid discovery UTF-8");
    }
    assertCondition(!hasControlCharacters(decoded), "control character in discovery string");
    return decoded;
  }
}

export function encodeMwnetListing(listing: MwnetListing): Buffer {
  validateListingFields(listing);
  const w = new BinaryWriter();
  w.u32(1);
  w.text(listing.host);
  w.u32(listing.port);
  w.text(listing.name);
  w.text(listing.version);
  w.u32(listing.protocol);
  w.u32(listing.players);
  w.u32(listing.capacity);
  w.u32(listing.password ? 1 : 0);
  w.u32(listing.content.length);
  for (const item of listing.content) {
    w.text(item.name);
    w.u32(item.hashes.length);
    for (const hash of item.hashes) {
      w.u32(hash);
    }
  }
  const output = w.finish();
  assertCondition(output.length <= MWNET_MAX_PAYLOAD_BYTES, "discovery payload too large");
  return output;
}

export function decodeMwnetListing(bytes: Buffer): MwnetListing {
  assertCondition(bytes.length <= MWNET_MAX_PAYLOAD_BYTES, "discovery payload too large");
  const r = new BinaryReader(bytes);
  assertCondition(r.u32() === 1, "unsupported discovery payload version");
  const host = r.text(253);
  const port = r.u16FromU32();
  const name = r.text(128);
  const version = r.text(64);
  const protocol = r.u16FromU32();
  const players = r.u16FromU32();
  const capacity = r.u16FromU32();
  const passwordFlag = r.u32();
  assertCondition(passwordFlag <= 1, "invalid password flag");
  const contentCount = r.u32();
  assertCondition(contentCount <= 1000, "too many content files");
  const content: MwnetContentEntry[] = [];
  for (let i = 0; i < contentCount; i += 1) {
    const contentName = r.text(256);
    const hashCount = r.u32();
    assertCondition(hashCount <= 50, "too many content hashes");
    const hashes: number[] = [];
    for (let j = 0; j < hashCount; j += 1) {
      hashes.push(r.u32());
    }
    content.push({ name: contentName, hashes });
  }
  assertCondition(r.remaining === 0, "trailing discovery payload bytes");
  const listing: MwnetListing = {
    host,
    port,
    name,
    version,
    protocol,
    players,
    capacity,
    password: passwordFlag !== 0,
    content,
  };
  validateListingFields(listing);
  return listing;
}

export function buildMwnetSigningBytes(envelope: Omit<MwnetEnvelope, "signature">): Buffer {
  assertCondition(
    isValidMwnetOrigin(envelope.origin),
    "directory must be an HTTPS origin without a path",
  );
  assertCondition(
    envelope.operation === "announce" || envelope.operation === "withdraw",
    "invalid discovery operation",
  );
  assertCondition(unhexStrict(envelope.nonce, 32).length === 32, "invalid challenge");
  assertCondition(unhexStrict(envelope.publicKey, 32).length === 32, "invalid public key");
  const payload = unhexStrict(envelope.payload, MWNET_MAX_PAYLOAD_BYTES);
  const w = new BinaryWriter();
  w.text(envelope.origin);
  w.text(envelope.operation);
  w.text(envelope.nonce);
  w.text(envelope.publicKey);
  w.bytes(payload);
  return w.finish();
}

export function signMwnetEnvelope(
  privateSeedBytes: Buffer,
  publicKeyBytes: Buffer,
  listing: MwnetListing,
  origin: string,
  operation: "announce" | "withdraw",
  nonce: string,
): MwnetEnvelope {
  assertCondition(
    privateSeedBytes.length === 32 && publicKeyBytes.length === 32,
    "invalid Ed25519 keypair",
  );
  const payloadHex = encodeMwnetListing(listing).toString("hex");
  const publicKeyHex = publicKeyBytes.toString("hex");
  const unsigned = {
    origin,
    operation,
    nonce,
    publicKey: publicKeyHex,
    payload: payloadHex,
  };
  const body = buildMwnetSigningBytes(unsigned);
  const message = Buffer.concat([Buffer.from(MWNET_SIGNATURE_DOMAIN, "ascii"), body]);
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, privateSeedBytes]),
    format: "der",
    type: "pkcs8",
  });
  const signature = sign(null, message, privateKey);
  return {
    ...unsigned,
    signature: signature.toString("hex"),
  };
}

export function verifyMwnetEnvelope(envelope: MwnetEnvelope, expectedOrigin: string): MwnetListing {
  assertCondition(envelope.origin === expectedOrigin, "wrong directory origin");
  const body = buildMwnetSigningBytes(envelope);
  const message = Buffer.concat([Buffer.from(MWNET_SIGNATURE_DOMAIN, "ascii"), body]);
  const keyBytes = unhexStrict(envelope.publicKey, 32);
  const sigBytes = unhexStrict(envelope.signature, 64);
  assertCondition(keyBytes.length === 32 && sigBytes.length === 64, "invalid discovery signature");
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]),
    format: "der",
    type: "spki",
  });
  assertCondition(verify(null, message, publicKey, sigBytes), "invalid discovery signature");
  return decodeMwnetListing(unhexStrict(envelope.payload, MWNET_MAX_PAYLOAD_BYTES));
}

function parseIpv4Bytes(address: string): [number, number, number, number] | null {
  if (isIP(address) !== 4) return null;
  const parts = address.split(".").map((p) => Number.parseInt(p, 10));
  const [a, b, c, d] = parts;
  if (
    parts.length !== 4 ||
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return [a, b, c, d];
}

function parseIpv6Bytes(address: string): Uint8Array | null {
  if (isIP(address) !== 6) return null;
  const lower = address.toLowerCase();
  const [headPart, tailPart] = lower.split("::");
  const parseGroup = (segment: string): number[] => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const result: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const v4 = parseIpv4Bytes(token);
        if (!v4) return [];
        result.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        result.push(Number.parseInt(token, 16));
      }
    }
    return result;
  };
  const head = parseGroup(headPart ?? "");
  const tail = tailPart !== undefined ? parseGroup(tailPart) : [];
  const missing = 8 - (head.length + tail.length);
  if (missing < 0 || (tailPart === undefined && missing !== 0)) return null;
  const groups = [...head, ...Array<number>(missing).fill(0), ...tail];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const value = groups[i] ?? 0;
    out[i * 2] = (value >> 8) & 0xff;
    out[i * 2 + 1] = value & 0xff;
  }
  return out;
}

export function isPermittedMwnetAddress(host: string, localTest: boolean): boolean {
  const ipVersion = isIP(host);
  if (ipVersion === 0) return false;
  if (ipVersion === 4) {
    const b = parseIpv4Bytes(host);
    if (!b) return false;
    const isUnspecified = b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0;
    const isMulticast = b[0] >= 224 && b[0] <= 239;
    if (isUnspecified || isMulticast) return false;
    if (localTest) return true;
    return (
      b[0] !== 0 &&
      b[0] !== 10 &&
      b[0] !== 127 &&
      b[0] < 224 &&
      !(b[0] === 100 && (b[1] & 192) === 64) &&
      !(b[0] === 169 && b[1] === 254) &&
      !(b[0] === 172 && b[1] >= 16 && b[1] <= 31) &&
      !(
        b[0] === 192 &&
        ((b[1] === 0 && (b[2] === 0 || b[2] === 2)) || b[1] === 168 || (b[1] === 88 && b[2] === 99))
      ) &&
      !(b[0] === 198 && (b[1] === 18 || b[1] === 19 || (b[1] === 51 && b[2] === 100))) &&
      !(b[0] === 203 && b[1] === 0 && b[2] === 113)
    );
  }
  const b = parseIpv6Bytes(host);
  if (!b) return false;
  const isUnspecified = b.every((v) => v === 0);
  const isMulticast = b[0] === 0xff;
  if (isUnspecified || isMulticast) return false;
  if (localTest) return true;
  // Global unicast 2000::/3, excluding special-use, documentation (2001:db8::/32),
  // 6to4 (2002::/16), and 6bone (3ffe::/16).
  const b0 = b[0] ?? 0;
  const b1 = b[1] ?? 0;
  const b2 = b[2] ?? 0;
  const b3 = b[3] ?? 0;
  return (
    (b0 & 224) === 32 &&
    !(b0 === 32 && b1 === 1 && b2 < 2) &&
    !(b0 === 32 && b1 === 1 && b2 === 13 && b3 === 184) &&
    !(b0 === 32 && b1 === 2) &&
    !(b0 === 63 && b1 === 255)
  );
}

export function canonicalSourceKey(rawIp: string): string {
  const cleaned =
    rawIp.startsWith("::ffff:") && isIP(rawIp.slice(7)) === 4 ? rawIp.slice(7) : rawIp;
  if (isIP(cleaned) === 4) return cleaned;
  const v6 = parseIpv6Bytes(cleaned);
  if (!v6) return cleaned;
  // Group IPv6 clients by /64 prefix to match MWNet directory rate/challenge isolation.
  const prefix = [
    (((v6[0] ?? 0) << 8) | (v6[1] ?? 0)).toString(16),
    (((v6[2] ?? 0) << 8) | (v6[3] ?? 0)).toString(16),
    (((v6[4] ?? 0) << 8) | (v6[5] ?? 0)).toString(16),
    (((v6[6] ?? 0) << 8) | (v6[7] ?? 0)).toString(16),
  ].join(":");
  return `${prefix}::/64`;
}
