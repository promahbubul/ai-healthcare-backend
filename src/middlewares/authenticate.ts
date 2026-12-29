import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../common/errors/app-error.js';
import { prisma } from '../database/prisma.js';
import { verifyAccessToken } from '../modules/auth/token.service.js';
import type { AuthContext } from '../types/express.js';

const PASSWORD_CHANGE_ALLOWED = new Set(['/api/v1/auth/me', '/api/v1/auth/change-password', '/api/v1/auth/logout', '/api/v1/auth/logout-all']);

/**
 * Requires a valid Bearer access token. The session is also checked in the
 * database so that logout, password reset and account suspension take
 * effect immediately rather than when the access token expires.
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw AppError.unauthorized();
  }

  const claims = verifyAccessToken(header.slice('Bearer '.length).trim());

  const session = await prisma.refreshSession.findUnique({
    where: { id: claims.sid },
    select: { userId: true, revokedAt: true, expiresAt: true, mfaVerifiedAt: true, user: { select: { status: true, mustChangePassword: true } } },
  });

  if (
    !session ||
    session.userId !== claims.sub ||
    session.revokedAt ||
    session.expiresAt <= new Date() ||
    session.user.status !== 'ACTIVE'
  ) {
    throw AppError.unauthorized('Session is no longer valid', 'SESSION_INVALID');
  }

  // An account an admin made with a temporary password may only change it (or sign out) first.
  if (session.user.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.has(req.originalUrl.split('?')[0]!.replace(/\/+$/, ''))) {
    throw AppError.forbidden('Choose a new password first', 'PASSWORD_CHANGE_REQUIRED');
  }

  req.auth = { userId: claims.sub, sessionId: claims.sid, roles: claims.roles, mfa: session.mfaVerifiedAt !== null };
  next();
}

/** Narrow helper for handlers that run after `authenticate`. */
export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw AppError.unauthorized();
  return req.auth;
}
