import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export interface StaffContext {
  staffId: string;
  staffRole: string;
  restaurantId: string;
}

// Who is calling: proven by the signed session token that staff-login issues
// (HS256 with STAFF_JWT_SECRET, or SUPABASE_JWT_SECRET if unset, sent as `x-staff-token`). A bare
// `x-staff-id` header proves nothing, since staff ids can be read with the
// public key; it is accepted only while STAFF_AUTH_ALLOW_LEGACY=true is set,
// for the short window while devices pick up the new app.

const enc = new TextEncoder();

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function bytesToB64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Sign a session token (used by staff-login). */
export async function signStaffToken(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = bytesToB64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = bytesToB64url(enc.encode(JSON.stringify(payload)));
  const sig = bytesToB64url(await hmac(secret, `${header}.${body}`));
  return `${header}.${body}.${sig}`;
}

/** The token's claims if its signature and expiry check out, otherwise null. */
export async function verifyStaffToken(token: string, secret: string): Promise<Record<string, any> | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    if (header.alg !== 'HS256') return null;
    const expected = await hmac(secret, `${parts[0]}.${parts[1]}`);
    if (!sameBytes(expected, b64urlToBytes(parts[2]))) return null;
    const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null;
    if (!claims.sub) return null;
    return claims;
  } catch {
    return null;
  }
}

const unauthorized = (message: string) => Object.assign(new Error(message), { status: 401 });

/** Find out who is calling. Throws a 401 error when that is not proven. */
export async function authenticate(req: Request): Promise<StaffContext> {
  const token = req.headers.get('x-staff-token');
  let staffId: string | null = null;

  if (token) {
    const secret = (Deno.env.get('STAFF_JWT_SECRET') || Deno.env.get('SUPABASE_JWT_SECRET'));
    if (!secret) throw Object.assign(new Error('Server configuration error'), { status: 500 });
    const claims = await verifyStaffToken(token, secret);
    if (!claims) throw unauthorized('Your session has expired. Log out and log in again.');
    staffId = String(claims.sub);
  } else if (Deno.env.get('STAFF_AUTH_ALLOW_LEGACY') === 'true') {
    staffId = req.headers.get('x-staff-id');
  }

  if (!staffId) throw unauthorized('Your session has expired. Log out and log in again.');

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  // Role and restaurant come from the staff table, not the token, so a role
  // change or a removed staff member takes effect straight away.
  const { data, error } = await admin
    .from('staff')
    .select('id, role, restaurant_id')
    .eq('id', staffId)
    .maybeSingle();

  if (error || !data) throw unauthorized('Invalid authentication');

  return { staffId: data.id, staffRole: data.role, restaurantId: data.restaurant_id };
}

/** Like authenticate, but returns null instead of throwing when nobody is logged in. */
export async function authenticateOptional(req: Request): Promise<StaffContext | null> {
  try {
    return await authenticate(req);
  } catch (e: any) {
    if (e?.status === 401) return null;
    throw e;
  }
}

export function requireRole(ctx: StaffContext, ...roles: string[]): void {
  if (!roles.includes(ctx.staffRole)) {
    throw Object.assign(new Error('Insufficient permissions'), { status: 403 });
  }
}
