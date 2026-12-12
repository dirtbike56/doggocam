import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { User } from './sessionStore.js';
import { SessionStore } from './sessionStore.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_PREFIX = 'scrypt';

export interface AuthenticatedUser extends User {}

export class AccountAlreadyExistsError extends Error {}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `${PASSWORD_PREFIX}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export function verifyPassword(password: string, encoded: string): boolean {
  const [prefix, saltText, hashText] = encoded.split('$');
  if (prefix !== PASSWORD_PREFIX || !saltText || !hashText) return false;
  try {
    const expected = Buffer.from(hashText, 'base64url');
    const actual = scryptSync(password, Buffer.from(saltText, 'base64url'), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export class AuthService {
  constructor(private readonly store: SessionStore) {}

  setupAdmin(email: string, password: string, setupToken: string | undefined): void {
    const expectedToken = process.env.SETUP_TOKEN;
    if (!expectedToken || !setupToken || setupToken !== expectedToken) {
      throw new Error('setup is not enabled');
    }
    if (this.store.countUsers() !== 0) throw new Error('an administrator already exists');
    this.store.createUser(randomUUID(), email, hashPassword(password), 'admin');
  }

  registerUser(email: string, password: string): void {
    if (this.store.findUserByEmail(email)) throw new AccountAlreadyExistsError();
    this.store.createUser(randomUUID(), email, hashPassword(password), 'viewer');
  }

  authenticate(email: string, password: string): string | null {
    const user = this.store.findUserByEmail(email);
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    const token = randomBytes(32).toString('base64url');
    this.store.createAuthSession(
      tokenHash(token),
      user.id,
      new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    );
    return token;
  }

  resolve(token: string | undefined): AuthenticatedUser | null {
    if (!token) return null;
    const session = this.store.findAuthSession(tokenHash(token));
    if (!session) return null;
    return this.store.findUserById(session.userId);
  }

  revoke(token: string): void {
    this.store.deleteAuthSession(tokenHash(token));
  }
}
