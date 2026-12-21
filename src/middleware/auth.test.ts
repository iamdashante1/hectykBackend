import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The real middleware, with Clerk's session reading and user lookup stood in for.
const session = { userId: 'user_a' as string | null, sessionClaims: null as Record<string, unknown> | null };
const getUser = vi.fn();
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_q: unknown, _s: unknown, next: () => void) => next(),
  getAuth: () => session,
  clerkClient: { users: { getUser: (id: string) => getUser(id) } },
}));
vi.mock('../models/Team.js', () => ({ Membership: { findOne: () => ({ lean: async () => null }) } }));

let auth: typeof import('./auth.js');
beforeAll(async () => {
  process.env.CLERK_SECRET_KEY = 'sk_test_x'; process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_x';
  vi.resetModules();
  auth = await import('./auth.js');
});
afterEach(() => { getUser.mockReset(); session.sessionClaims = null; session.userId = 'user_a'; });

async function principal() {
  const req: any = {};
  let err: unknown;
  await auth.requireAuth(req, {} as never, (e?: unknown) => { err = e; });
  return { p: req.principal, err };
}

describe('role resolution', () => {
  it('uses the signed session claim when the token carries metadata, without calling Clerk', async () => {
    session.sessionClaims = { metadata: { role: 'admin' } };
    expect((await principal()).p.role).toBe('admin');
    expect(getUser).not.toHaveBeenCalled();
  });

  it('reads the role from the Clerk profile when the token has no metadata, and caches it', async () => {
    session.userId = 'user_b';
    getUser.mockResolvedValue({ publicMetadata: { role: 'admin' } });
    expect((await principal()).p.role).toBe('admin');
    expect((await principal()).p.role).toBe('admin');
    expect(getUser).toHaveBeenCalledTimes(1);
    auth.forgetRole('user_b');
    getUser.mockResolvedValue({ publicMetadata: {} });
    expect((await principal()).p.role).toBe('client'); // a removed role takes effect at once
  });

  it('falls back to client (least privilege) when Clerk is unreachable, and does not cache that', async () => {
    session.userId = 'user_c';
    getUser.mockRejectedValueOnce(new Error('down'));
    expect((await principal()).p.role).toBe('client');
    getUser.mockResolvedValueOnce({ publicMetadata: { role: 'team' } });
    expect((await principal()).p.role).toBe('team');
  });

  it('ignores anything that is not a known role', async () => {
    session.userId = 'user_d';
    getUser.mockResolvedValue({ publicMetadata: { role: 'superuser' } });
    expect((await principal()).p.role).toBe('client');
  });

  it('is unauthorised without a session', async () => {
    session.userId = null;
    expect((await principal()).err).toMatchObject({ status: 401 });
  });
});
