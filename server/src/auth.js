// Minimal JWT (HS256) implementation on top of node:crypto — no dependency,
// no network, matching this project's "vendored / offline" posture.
//
// Stage 3 goal: joinRoom mints a signed token that carries { sub: peerId,
// roomId, role, iat, exp }. Every later signaling request must present it, and
// the server verifies signature + expiry before acting. Inside a single WS
// connection this is redundant, but it's the groundwork for the stateless,
// horizontally-scaled signaling (Redis room routing) planned next: any node can
// then trust a request by validating the token instead of holding session state.
import { createHmac, timingSafeEqual } from 'node:crypto';

// --- base64url helpers (JWT uses URL-safe base64 without padding) ------------

function base64urlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64urlDecode(str) {
  // Restore standard base64: swap the URL-safe chars and re-pad to a multiple
  // of 4 so Buffer can decode it.
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 ? 4 - (padded.length % 4) : 0;
  return Buffer.from(padded + '='.repeat(pad), 'base64');
}

const HEADER = base64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

function sign(signingInput, secret) {
  return base64urlEncode(createHmac('sha256', secret).update(signingInput).digest());
}

// Sign a payload object. `expiresInSec` sets `exp` relative to now; `iat` is
// always stamped. Returns the compact `header.payload.signature` string.
export function signToken(payload, secret, expiresInSec) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + expiresInSec, ...payload };
  const encodedBody = base64urlEncode(JSON.stringify(body));
  const signingInput = `${HEADER}.${encodedBody}`;
  return `${signingInput}.${sign(signingInput, secret)}`;
}

// Verify a compact token: correct shape, matching HS256 signature, and not
// expired. Returns the decoded payload, or throws with a terse reason. Callers
// map the throw to an `unauthorized` reply.
export function verifyToken(token, secret) {
  if (typeof token !== 'string') throw new Error('missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [header, body, signature] = parts;

  const expected = sign(`${header}.${body}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  // Length check first: timingSafeEqual throws on length mismatch.
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error('bad signature');
  }

  let payload;
  try {
    payload = JSON.parse(base64urlDecode(body).toString('utf8'));
  } catch {
    throw new Error('malformed payload');
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && now >= payload.exp) {
    throw new Error('token expired');
  }
  return payload;
}
