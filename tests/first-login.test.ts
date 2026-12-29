import { beforeEach, describe, expect, it, vi } from 'vitest';

const findUnique = vi.fn();
vi.mock('../src/database/prisma.js', () => ({ prisma: { refreshSession: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));
vi.mock('../src/modules/auth/token.service.js', () => ({ verifyAccessToken: () => ({ sub: 'u1', sid: 's1', roles: ['DOCTOR'] }) }));

const { authenticate } = await import('../src/middlewares/authenticate.js');

function sessionWith(flags: { mustChangePassword?: boolean; mustAcceptTerms?: boolean }) {
  findUnique.mockResolvedValue({
    userId: 'u1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    mfaVerifiedAt: null,
    user: { status: 'ACTIVE', mustChangePassword: false, mustAcceptTerms: false, ...flags },
  });
}

async function hit(path: string) {
  const req = { headers: { authorization: 'Bearer t' }, originalUrl: path } as never;
  const next = vi.fn();
  try {
    await authenticate(req, {} as never, next);
    return next.mock.calls.length ? 'next' : 'none';
  } catch (err) {
    return (err as { code: string }).code;
  }
}

describe('first sign-in of an admin-made account', () => {
  beforeEach(() => findUnique.mockReset());

  it('asks for a new password before the terms', async () => {
    sessionWith({ mustChangePassword: true, mustAcceptTerms: true });
    expect(await hit('/api/v1/doctors/me')).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(await hit('/api/v1/auth/accept-terms')).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(await hit('/api/v1/auth/change-password')).toBe('next');
  });

  it('then only the terms, /auth/me and sign-out are open', async () => {
    sessionWith({ mustAcceptTerms: true });
    expect(await hit('/api/v1/doctors/me')).toBe('TERMS_ACCEPTANCE_REQUIRED');
    expect(await hit('/api/v1/auth/accept-terms/')).toBe('next');
    expect(await hit('/api/v1/auth/me?x=1')).toBe('next');
    expect(await hit('/api/v1/auth/logout')).toBe('next');
  });

  it('an account that did both is not held back', async () => {
    sessionWith({});
    expect(await hit('/api/v1/doctors/me')).toBe('next');
  });
});
