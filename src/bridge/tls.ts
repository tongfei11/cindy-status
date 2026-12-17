import {
  X509Certificate,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface BridgeCertificate {
  certPem: string;
  keyPem: string;
  fingerprint: string;
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(value: Buffer | number): Buffer {
  if (typeof value === "number") {
    if (value < 0 || !Number.isInteger(value) || value > 0x7f) {
      throw new Error("Unsupported small DER integer");
    }
    return derTag(0x02, Buffer.from([value]));
  }
  let start = 0;
  while (start < value.length - 1 && value[start] === 0 && (value[start + 1] & 0x80) === 0) {
    start++;
  }
  let slice = value.subarray(start);
  if ((slice[0] & 0x80) !== 0) {
    slice = Buffer.concat([Buffer.from([0]), slice]);
  }
  return derTag(0x02, slice);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((part) => Number(part));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const stack: number[] = [];
    while (v > 0) {
      stack.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < stack.length - 1; j++) {
      stack[j] |= 0x80;
    }
    out.push(...stack);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, "utf8"));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}

function derExplicit(contextIndex: number, content: Buffer): Buffer {
  return derTag(0xa0 | contextIndex, content);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  const rest =
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    "Z";
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad2(year % 100)}${rest}`, "ascii"));
  }
  return derTag(0x18, Buffer.from(`${year}${rest}`, "ascii"));
}

function derToPem(label: string, der: Buffer): string {
  const base64 = der.toString("base64");
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function formatVerificationCode(fingerprint: string): string {
  const short = fingerprint.slice(0, 16).toUpperCase();
  const groups = short.match(/.{1,4}/g);
  return groups ? groups.join(" ") : "";
}

export function generateSelfSignedCert(
  commonName = "Cindy Status Bridge",
  nowMs = Date.now(),
): BridgeCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  // RFC 5758: ecdsa-with-SHA256 AlgorithmIdentifier must omit parameters.
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(commonName))));
  const validity = derSeq(
    derTime(new Date(nowMs - 5 * 60_000)),
    derTime(new Date(nowMs + 3650 * 86_400_000)),
  );
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const tbs = derSeq(
    derExplicit(0, derInt(2)),
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spki,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const certPem = derToPem("CERTIFICATE", certDer);
  const keyPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const fingerprint = createHash("sha256").update(certDer).digest("hex");

  return { certPem, keyPem, fingerprint };
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, filePath);
}

export async function ensureBridgeCertificate(
  dir: string,
  nowMs = Date.now(),
): Promise<BridgeCertificate> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const certPath = path.join(dir, "server.pem");
  const keyPath = path.join(dir, "server-key.pem");

  try {
    const [certPem, keyPem] = await Promise.all([
      readFile(certPath, "utf8"),
      readFile(keyPath, "utf8"),
    ]);
    const cert = new X509Certificate(certPem);
    const key = createPrivateKey(keyPem);
    const validTo = Date.parse(cert.validTo);
    const validFrom = Date.parse(cert.validFrom);
    if (
      cert.checkPrivateKey(key) &&
      Number.isFinite(validTo) &&
      Number.isFinite(validFrom) &&
      validFrom <= nowMs &&
      validTo > nowMs + 30 * 86_400_000
    ) {
      const fingerprint = createHash("sha256").update(cert.raw).digest("hex");
      return { certPem, keyPem, fingerprint };
    }
  } catch {
    // Missing, corrupted, mismatched, or expiring certificate -> regenerate.
  }

  const generated = generateSelfSignedCert("Cindy Status Bridge", nowMs);
  await Promise.all([
    writePrivateFile(keyPath, generated.keyPem),
    writePrivateFile(certPath, generated.certPem),
  ]);
  return generated;
}
