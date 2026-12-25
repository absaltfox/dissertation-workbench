#!/usr/bin/env node
/**
 * Generate Ed25519 JWT keys and signed bearer tokens for self-hosted libsql-server (sqld).
 *
 * Uses only Node's built-in node:crypto module (zero external dependencies).
 *
 * Usage:
 *   node scripts/libsql-jwt.mjs keygen [--days=365] [--no-expiry] [--access=rw|ro] [--private-key-out=.sqld-keys/jwt-private.pem]
 *   node scripts/libsql-jwt.mjs sign --private-key=.sqld-keys/jwt-private.pem [--days=365] [--no-expiry] [--access=rw|ro]
 *   node scripts/libsql-jwt.mjs verify --public-key=<base64url-or-pem> --token=<jwt>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_ACCESS = new Set(['rw', 'ro']);
// RFC 8410 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

/**
 * Generates an Ed25519 key pair in the formats sqld expects:
 * - publicKeyBase64Url: raw 32-byte Ed25519 public key in URL-safe base64 (ideal for SQLD_AUTH_JWT_KEY env var)
 * - publicKeyPem: SPKI PEM encoding (compatible with SQLD_AUTH_JWT_KEY_FILE)
 * - privateKeyPem: PKCS#8 PEM encoding (store offline to mint rotated tokens later)
 */
export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk?.x) {
    throw new Error('Failed to export Ed25519 public key bytes.');
  }
  return {
    publicKeyBase64Url: jwk.x,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/**
 * Normalizes either a PEM public key or a raw 32-byte base64url public key into a Node KeyObject.
 */
export function parseEd25519PublicKey(publicKeyInput) {
  const trimmed = String(publicKeyInput || '').trim();
  if (!trimmed) throw new Error('Public key is required.');
  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    return crypto.createPublicKey(trimmed);
  }
  const raw = base64UrlDecode(trimmed);
  if (raw.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key in base64url (got ${raw.length} bytes).`);
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
}

/**
 * Signs a libsql-server compatible EdDSA JWT.
 *
 * Claims:
 * - a: "rw" (read-write) or "ro" (read-only)
 * - iat: issued-at UNIX timestamp (seconds)
 * - exp: optional expiration UNIX timestamp (omitted when days === null)
 */
export function signLibsqlToken(privateKeyPem, { access = 'rw', days = 365, nowSeconds = null } = {}) {
  if (!VALID_ACCESS.has(access)) {
    throw new Error(`Invalid access level "${access}". Expected "rw" or "ro".`);
  }
  const iat = nowSeconds == null ? Math.floor(Date.now() / 1000) : Math.floor(Number(nowSeconds));
  const payload = { a: access, iat };
  if (days !== null && days !== undefined) {
    const parsedDays = Number(days);
    if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
      throw new Error(`Invalid --days value "${days}". Expected a positive number or --no-expiry.`);
    }
    payload.exp = iat + Math.round(parsedDays * 86400);
  }

  const header = { alg: 'EdDSA', typ: 'JWT' };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Verifies a libsql-server EdDSA JWT against either its PEM or base64url public key.
 */
export function verifyLibsqlToken(publicKeyInput, token, { nowSeconds = null } = {}) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'JWT must have 3 dot-separated segments.' };
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
  } catch (error) {
    return { valid: false, error: `Invalid JWT JSON encoding: ${error.message}` };
  }
  if (header?.alg !== 'EdDSA') {
    return { valid: false, error: `Unsupported alg "${header?.alg}". Expected "EdDSA".` };
  }
  if (!VALID_ACCESS.has(payload?.a)) {
    return { valid: false, error: `Invalid access claim "${payload?.a}".` };
  }
  let publicKey;
  try {
    publicKey = parseEd25519PublicKey(publicKeyInput);
  } catch (error) {
    return { valid: false, error: error.message };
  }
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = base64UrlDecode(signatureB64);
  const ok = crypto.verify(null, Buffer.from(signingInput, 'utf8'), publicKey, signature);
  if (!ok) {
    return { valid: false, error: 'Signature verification failed.' };
  }
  const now = nowSeconds == null ? Math.floor(Date.now() / 1000) : Math.floor(Number(nowSeconds));
  if (typeof payload.exp === 'number' && payload.exp <= now) {
    return { valid: false, error: `Token expired at ${new Date(payload.exp * 1000).toISOString()}.`, header, payload };
  }
  return { valid: true, header, payload };
}

function parseCliArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  for (const arg of rest) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags[arg.slice(2)] = true;
    } else {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return { command, flags };
}

function printUsage() {
  console.log(`Usage:
  node scripts/libsql-jwt.mjs keygen [--days=365] [--no-expiry] [--access=rw|ro] [--private-key-out=.sqld-keys/jwt-private.pem]
  node scripts/libsql-jwt.mjs sign --private-key=<path> [--days=365] [--no-expiry] [--access=rw|ro]
  node scripts/libsql-jwt.mjs verify --public-key=<base64url-or-pem-or-file> --token=<jwt>`);
}

function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  const access = String(flags.access || 'rw');
  const days = flags['no-expiry'] ? null : Number(flags.days ?? 365);

  if (command === 'keygen') {
    const { publicKeyBase64Url, privateKeyPem } = generateEd25519Keypair();
    const token = signLibsqlToken(privateKeyPem, { access, days });
    const outPath = typeof flags['private-key-out'] === 'string' ? flags['private-key-out'].trim() : '';
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, privateKeyPem, { mode: 0o600 });
      console.error(`Saved Ed25519 private key (0600) to ${outPath}`);
    } else {
      console.error('Note: pass --private-key-out=.sqld-keys/jwt-private.pem to retain the private key for future token rotation.');
    }
    console.log(`SQLD_AUTH_JWT_KEY=${publicKeyBase64Url}`);
    console.log(`TURSO_AUTH_TOKEN=${token}`);
    return;
  }

  if (command === 'sign') {
    const keyPath = typeof flags['private-key'] === 'string' ? flags['private-key'].trim() : '';
    if (!keyPath) {
      throw new Error('sign requires --private-key=<path-to-pem>');
    }
    const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
    const token = signLibsqlToken(privateKeyPem, { access, days });
    console.log(token);
    return;
  }

  if (command === 'verify') {
    let pubKey = typeof flags['public-key'] === 'string' ? flags['public-key'].trim() : '';
    const token = typeof flags.token === 'string' ? flags.token.trim() : '';
    if (!pubKey || !token) {
      throw new Error('verify requires --public-key=<base64url-or-pem-or-file> and --token=<jwt>');
    }
    if (fs.existsSync(pubKey)) {
      pubKey = fs.readFileSync(pubKey, 'utf8').trim();
    }
    const result = verifyLibsqlToken(pubKey, token);
    if (!result.valid) {
      console.error(`INVALID: ${result.error}`);
      process.exit(1);
    }
    const expStr = typeof result.payload.exp === 'number'
      ? new Date(result.payload.exp * 1000).toISOString()
      : 'never';
    console.log(`VALID: alg=${result.header.alg} access=${result.payload.a} exp=${expStr}`);
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}
