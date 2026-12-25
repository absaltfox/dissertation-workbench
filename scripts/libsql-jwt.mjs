#!/usr/bin/env node
/**
 * Generate Ed25519 JWT keys and signed bearer tokens for self-hosted libsql-server (sqld).
 *
 * Uses only Node's built-in node:crypto module (zero external dependencies).
 * Tokens are read from environment variables (never CLI flags) so secrets do not
 * leak into shell history or process lists.
 *
 * Usage:
 *   node scripts/libsql-jwt.mjs keygen [--days=365] [--access=rw|ro] [--private-key-out=.sqld-keys/jwt-private.pem] [--force]
 *   node scripts/libsql-jwt.mjs sign --private-key=.sqld-keys/jwt-private.pem [--days=365] [--access=rw|ro]
 *   SQLD_AUTH_JWT_KEY=... TURSO_AUTH_TOKEN=... node scripts/libsql-jwt.mjs verify [--public-key-file=<path>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_ACCESS = new Set(['rw', 'ro']);
const MAX_TOKEN_DAYS = 3650;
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
 * Signs a libsql-server compatible EdDSA JWT with a bounded expiration.
 *
 * Claims:
 * - a: "rw" (read-write) or "ro" (read-only)
 * - iat: issued-at UNIX timestamp (seconds)
 * - exp: expiration UNIX timestamp (seconds)
 */
export function signLibsqlToken(privateKeyPem, { access = 'rw', days = 365, nowSeconds = null } = {}) {
  if (!VALID_ACCESS.has(access)) {
    throw new Error(`Invalid access level "${access}". Expected "rw" or "ro".`);
  }
  const parsedDays = Number(days);
  if (!Number.isFinite(parsedDays) || parsedDays <= 0 || parsedDays > MAX_TOKEN_DAYS) {
    throw new Error(`Invalid --days value "${days}". Expected a number between 1 and ${MAX_TOKEN_DAYS}.`);
  }
  const iat = nowSeconds == null ? Math.floor(Date.now() / 1000) : Math.floor(Number(nowSeconds));
  const payload = {
    a: access,
    iat,
    exp: iat + Math.round(parsedDays * 86400),
  };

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

/**
 * Writes a private key PEM with 0700 parent directory permissions and 0600 file permissions.
 * Refuses to overwrite an existing key unless force is true.
 */
export function writePrivateKeyFile(outPath, privateKeyPem, { force = false } = {}) {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(resolved, privateKeyPem, { mode: 0o600, flag: force ? 'w' : 'wx' });
  fs.chmodSync(resolved, 0o600);
  return resolved;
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
  node scripts/libsql-jwt.mjs keygen [--days=365] [--access=rw|ro] [--private-key-out=.sqld-keys/jwt-private.pem] [--force]
  node scripts/libsql-jwt.mjs sign --private-key=<path> [--days=365] [--access=rw|ro]
  SQLD_AUTH_JWT_KEY=<base64url> TURSO_AUTH_TOKEN=<jwt> node scripts/libsql-jwt.mjs verify [--public-key-file=<path>]`);
}

function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  if (flags.token !== undefined) {
    throw new Error('Do not pass bearer tokens via --token (leaks to shell history and ps). Set TURSO_AUTH_TOKEN in the environment instead.');
  }
  if (flags['no-expiry']) {
    throw new Error('--no-expiry is disabled for safety. Pass a bounded --days value (1–3650) and rotate with the sign subcommand.');
  }

  const access = String(flags.access || 'rw');
  const days = Number(flags.days ?? 365);

  if (command === 'keygen') {
    const { publicKeyBase64Url, privateKeyPem } = generateEd25519Keypair();
    const token = signLibsqlToken(privateKeyPem, { access, days });
    const outPath = typeof flags['private-key-out'] === 'string' ? flags['private-key-out'].trim() : '';
    if (outPath) {
      writePrivateKeyFile(outPath, privateKeyPem, { force: Boolean(flags.force) });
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
    let pubKey = typeof flags['public-key-file'] === 'string'
      ? fs.readFileSync(flags['public-key-file'].trim(), 'utf8').trim()
      : String(process.env.SQLD_AUTH_JWT_KEY || '').trim();
    if (!pubKey && typeof flags['public-key'] === 'string') {
      const candidate = flags['public-key'].trim();
      pubKey = fs.existsSync(candidate) ? fs.readFileSync(candidate, 'utf8').trim() : candidate;
    }
    const token = String(process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN || '').trim();
    if (!pubKey || !token) {
      throw new Error('verify requires SQLD_AUTH_JWT_KEY (or --public-key-file=<path>) and TURSO_AUTH_TOKEN in the environment.');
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
