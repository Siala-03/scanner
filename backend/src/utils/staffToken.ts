import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

/**
 * Who is calling: proven by the signed session token that the staff-login
 * Edge Function issues (HS256 with STAFF_JWT_SECRET, or SUPABASE_JWT_SECRET if unset, sent as
 * `Authorization: Bearer <token>`). A bare `x-staff-id` header proves nothing,
 * since staff ids can be read with the public key; it is accepted only while
 * STAFF_AUTH_ALLOW_LEGACY=true is set, during the rollout.
 */

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The token's claims if its signature and expiry check out, otherwise null. */
export function verifyStaffToken(token: string, secret: string): Record<string, any> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (header.alg !== 'HS256') return null;
    const expected = Buffer.from(b64url(createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest()));
    const given = Buffer.from(parts[2]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null;
    if (!claims.sub) return null;
    return claims;
  } catch {
    return null;
  }
}

/** The calling staff member's id, or null when it is not proven. */
export function callerStaffId(req: Request): string | null {
  const auth = String(req.headers.authorization ?? '');
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const secret = process.env.STAFF_JWT_SECRET || process.env.SUPABASE_JWT_SECRET;

  // The anon key is also a JWT, but signed for role 'anon' with no staff id; it fails the sub check.
  if (token && secret) {
    const claims = verifyStaffToken(token, secret);
    if (claims) return String(claims.sub);
  }
  if (process.env.STAFF_AUTH_ALLOW_LEGACY === 'true') {
    const staffId = req.headers['x-staff-id'];
    return typeof staffId === 'string' && staffId ? staffId : null;
  }
  return null;
}
