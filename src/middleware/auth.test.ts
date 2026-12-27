import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The real middleware, with Clerk's session reading and user lookup stood in for.
const session = { userId: 'user_a' as string | null, sessionClaims: null as Record<string, unknown> | null };
const getUser = vi.fn();
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_q: unknown, _s: unknown, next: () => void) => next(),
  getAuth: () => session,
  clerkClient: { users: { getUser: (id: string) => getUser(id) } },
}));
let closure: { state: string; closesAt: Date } | null = null;
vi.mock('../models/Closure.js', () => ({ Closure: { findOne: () => ({ select: () => ({ lean: async () => closure }) }) } }));
vi.mock('../models/Ban.js', () => ({ Ban: { find: () => ({ select: () => ({ lean: async () => [] }) }) } }));
vi.mock('../services/orgs.js', async (orig) => ({ ...(await orig<object>()), openOrganization: async (id: string) => ({ account: id }), personOf: async (id: string) => id }));

let auth: typeof import('./auth.js');
beforeAll(async () => {
  process.env.CLERK_SECRET_KEY = 'sk_test_x'; process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_x';
  vi.resetModules();
  auth = await import('./auth.js');
});
afterEach(() => { getUser.mockReset(); session.sessionClaims = null; session.userId = 'user_a'; closure = null; });

async function principal(baseUrl = '/api/projects') {
  const req: any = { baseUrl, path: '/', method: 'GET', header: () => undefined };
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

describe('an account being deleted', () => {
  const client = () => { session.sessionClaims = { metadata: {} }; };
  const inDays = (n: number) => new Date(Date.now() + n * 864e5);

  it('answers only /api/me until the date, with the date', async () => {
    client(); closure = { state: 'scheduled', closesAt: inDays(1) };
    expect((await principal('/api/me')).p.closesAt).toEqual(closure.closesAt);
    for (const url of ['/api/projects', '/api/invoices', '/api/files', '/api/me/x', '']) expect((await principal(url)).err).toMatchObject({ status: 403, code: 'account_closing' });
  });

  it('refuses everything from the date on, even if the job has not run yet', async () => {
    client(); closure = { state: 'scheduled', closesAt: inDays(-0.001) };
    for (const url of ['/api/me', '/api/projects']) expect((await principal(url)).err).toMatchObject({ status: 403, code: 'account_closed' });
    closure = { state: 'cleared', closesAt: inDays(5) };
    expect((await principal('/api/me')).err).toMatchObject({ code: 'account_closed' });
  });

  it('treats them as a visitor where signing in is optional', async () => {
    client(); closure = { state: 'scheduled', closesAt: inDays(1) };
    const req: any = {};
    await auth.optionalAuth(req, {} as never, () => {});
    expect(req.principal).toBeUndefined();
  });
});
