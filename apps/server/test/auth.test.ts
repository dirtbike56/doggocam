import { describe, expect, it } from 'vitest';
import { AuthService, hashPassword, verifyPassword } from '../src/auth.js';
import { SessionStore } from '../src/sessionStore.js';

describe('authentication primitives', () => {
  it('hashes and verifies passwords without storing the plaintext', () => {
    const encoded = hashPassword('a-long-enough-test-password');
    expect(encoded).not.toContain('a-long-enough-test-password');
    expect(verifyPassword('a-long-enough-test-password', encoded)).toBe(true);
    expect(verifyPassword('wrong-password', encoded)).toBe(false);
  });

  it('creates and resolves expiring authenticated sessions', () => {
    const store = new SessionStore(':memory:');
    const auth = new AuthService(store);
    const previous = process.env.SETUP_TOKEN;
    process.env.SETUP_TOKEN = 'test-setup-token';
    auth.setupAdmin('owner@example.test', 'a-long-enough-test-password', 'test-setup-token');
    const token = auth.authenticate('owner@example.test', 'a-long-enough-test-password');
    expect(token).not.toBeNull();
    expect(auth.resolve(token!)).toMatchObject({ email: 'owner@example.test', role: 'admin' });
    auth.revoke(token!);
    expect(auth.resolve(token!)).toBeNull();
    if (previous === undefined) delete process.env.SETUP_TOKEN;
    else process.env.SETUP_TOKEN = previous;
    store.close();
  });
});
