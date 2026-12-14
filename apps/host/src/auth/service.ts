import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  AuthError,
  ConflictError,
  decryptSecret,
  encryptSecret,
  EverlitError,
  hashToken,
  humanCode,
  nowIso,
  randomToken,
} from '@everlit/core';
import type { Device, Store, User } from '@everlit/store';
import { hashPassword, verifyPassword } from './password.js';
import { newTotpSecret, otpauthUri, verifyTotp } from './totp.js';

/** Who a request comes from. */
export interface Principal {
  userId: string;
  /** The device: a paired laptop (token) or a signed-in browser (cookie). */
  deviceId: string;
  kind: 'laptop' | 'browser';
  via: 'token' | 'cookie';
  /** For cookie principals, the web session (logout revokes it). */
  webSessionId?: string;
}

export interface AuthConfig {
  /** The dashboard's origin, e.g. https://everlit.tailnet.ts.net. */
  origin: string;
  /** Relying party id for passkeys: the origin's hostname. */
  rpID: string;
  /** Other origins passkeys may be used from: v0.2's public address (same hostname). */
  extraOrigins?: string[];
  rpName?: string;
  secretKey: Buffer;
}

export const SESSION_DAYS = 14;
const PAIRING_MINUTES = 10;
const FLOW_MINUTES = 10;

/**
 * Owner sign-up and sign-in (a passkey, or a password plus TOTP), browser sessions, device
 * tokens and pairing codes. Tokens and codes are random and stored only as hashes.
 */
export class AuthService {
  constructor(
    private store: Store,
    private cfg: AuthConfig,
  ) {}

  needsSetup(): boolean {
    return this.store.users.count() === 0;
  }

  private requireSetup(): void {
    if (!this.needsSetup()) throw new ConflictError('the owner account already exists');
  }

  private expiresIn(minutes: number): string {
    return new Date(Date.now() + minutes * 60_000).toISOString();
  }

  // -------------------------------------------------------------------------
  // Password + TOTP
  // -------------------------------------------------------------------------

  /** Step 1: remember the name and password hash, hand out a TOTP secret to scan. */
  async beginPasswordSetup(name: string, password: string) {
    this.requireSetup();
    const secret = newTotpSecret();
    const state = randomToken(18);
    this.store.flowStates.put(
      state,
      'setup_password',
      {
        name,
        password_hash: await hashPassword(password),
        totp_enc: encryptSecret(this.cfg.secretKey, secret),
      },
      this.expiresIn(FLOW_MINUTES),
    );
    return { state, totp_secret: secret, otpauth_uri: otpauthUri(secret, name) };
  }

  /** Step 2: a valid code proves the authenticator app has the secret; create the owner. */
  finishPasswordSetup(state: string, code: string): User {
    this.requireSetup();
    const data = this.store.flowStates.take<{
      name: string;
      password_hash: string;
      totp_enc: string;
    }>(state, 'setup_password');
    if (!data) throw new EverlitError('setup_expired', 'this setup has expired; start again');
    const secret = decryptSecret(this.cfg.secretKey, data.totp_enc);
    if (!verifyTotp(secret, code)) {
      // Give the same state back so the owner can retry with the next code.
      this.store.flowStates.put(state, 'setup_password', data, this.expiresIn(FLOW_MINUTES));
      throw new AuthError('that code is not right; check the time on your phone and try again');
    }
    const user = this.store.users.create(data.name);
    this.store.credentials.add({
      user_id: user.id,
      kind: 'password',
      credential_id: null,
      public_key: null,
      counter: null,
      transports_json: null,
      password_hash: data.password_hash,
      totp_secret_enc: data.totp_enc,
    });
    return user;
  }

  async loginPassword(password: string, code: string): Promise<User> {
    const fail = () => new AuthError('wrong password or code');
    const owner = this.store.users.owner();
    if (!owner) throw fail();
    const cred = this.store.credentials.forUser(owner.id, 'password')[0];
    if (!cred?.password_hash || !cred.totp_secret_enc) throw fail();
    const okPassword = await verifyPassword(password, cred.password_hash);
    const okCode = verifyTotp(decryptSecret(this.cfg.secretKey, cred.totp_secret_enc), code);
    if (!okPassword || !okCode) throw fail();
    return owner;
  }

  // -------------------------------------------------------------------------
  // Passkeys
  // -------------------------------------------------------------------------

  /** Registration options, for the first owner (setup) or an extra passkey (signed in). */
  async passkeyRegistrationOptions(forUser: User | { name: string }) {
    if (!('id' in forUser)) this.requireSetup();
    const existing = 'id' in forUser ? this.store.credentials.forUser(forUser.id, 'passkey') : [];
    const options = await generateRegistrationOptions({
      rpName: this.cfg.rpName ?? 'Everlit',
      rpID: this.cfg.rpID,
      userName: forUser.name,
      attestationType: 'none',
      excludeCredentials: existing
        .filter((c) => c.credential_id)
        .map((c) => ({ id: c.credential_id! })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    });
    const state = randomToken(18);
    this.store.flowStates.put(
      state,
      'passkey_register',
      {
        challenge: options.challenge,
        user_id: 'id' in forUser ? forUser.id : null,
        name: forUser.name,
      },
      this.expiresIn(FLOW_MINUTES),
    );
    return { state, options };
  }

  async passkeyRegistrationVerify(state: string, response: Record<string, unknown>): Promise<User> {
    const data = this.store.flowStates.take<{
      challenge: string;
      user_id: string | null;
      name: string;
    }>(state, 'passkey_register');
    if (!data)
      throw new EverlitError('passkey_expired', 'this passkey request has expired; try again');
    const v = await verifyRegistrationResponse({
      response: response as never,
      expectedChallenge: data.challenge,
      expectedOrigin: [this.cfg.origin, ...(this.cfg.extraOrigins ?? [])],
      expectedRPID: this.cfg.rpID,
    });
    if (!v.verified) throw new AuthError('the passkey could not be verified');
    let user: User;
    if (data.user_id) {
      const u = this.store.users.get(data.user_id);
      if (!u) throw new AuthError();
      user = u;
    } else {
      this.requireSetup();
      user = this.store.users.create(data.name);
    }
    const cred = v.registrationInfo.credential;
    this.store.credentials.add({
      user_id: user.id,
      kind: 'passkey',
      credential_id: cred.id,
      public_key: Buffer.from(cred.publicKey).toString('base64url'),
      counter: cred.counter,
      transports_json: cred.transports ? JSON.stringify(cred.transports) : null,
      password_hash: null,
      totp_secret_enc: null,
    });
    return user;
  }

  async passkeyLoginOptions() {
    const creds = this.store.credentials.all('passkey');
    if (!creds.length)
      throw new EverlitError('no_passkeys', 'no passkey is registered; sign in with your password');
    const options = await generateAuthenticationOptions({
      rpID: this.cfg.rpID,
      userVerification: 'preferred',
      allowCredentials: creds
        .filter((c) => c.credential_id)
        .map((c) => ({
          id: c.credential_id!,
          ...(c.transports_json ? { transports: JSON.parse(c.transports_json) as string[] } : {}),
        })),
    });
    const state = randomToken(18);
    this.store.flowStates.put(
      state,
      'passkey_login',
      { challenge: options.challenge },
      this.expiresIn(FLOW_MINUTES),
    );
    return { state, options };
  }

  async passkeyLoginVerify(state: string, response: Record<string, unknown>): Promise<User> {
    const data = this.store.flowStates.take<{ challenge: string }>(state, 'passkey_login');
    if (!data) throw new EverlitError('passkey_expired', 'this sign-in has expired; try again');
    const cred =
      typeof response.id === 'string'
        ? this.store.credentials.byCredentialId(response.id)
        : undefined;
    if (!cred?.credential_id || !cred.public_key) throw new AuthError('unknown passkey');
    const v = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge: data.challenge,
      expectedOrigin: [this.cfg.origin, ...(this.cfg.extraOrigins ?? [])],
      expectedRPID: this.cfg.rpID,
      credential: {
        id: cred.credential_id,
        publicKey: new Uint8Array(Buffer.from(cred.public_key, 'base64url')),
        counter: cred.counter ?? 0,
      },
    });
    if (!v.verified) throw new AuthError('the passkey could not be verified');
    this.store.credentials.updateCounter(cred.id, v.authenticationInfo.newCounter);
    const user = this.store.users.get(cred.user_id);
    if (!user) throw new AuthError();
    return user;
  }

  // -------------------------------------------------------------------------
  // Browser sessions
  // -------------------------------------------------------------------------

  /** A signed-in browser: a device row (so it can be revoked) and a cookie token. */
  createBrowserSession(
    user: User,
    deviceName = 'Browser',
  ): { token: string; expiresAt: string; device: Device } {
    const device = this.store.devices.create({
      user_id: user.id,
      name: deviceName.slice(0, 100),
      kind: 'browser',
      token_hash: null,
    });
    const token = randomToken();
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
    this.store.webSessions.create(user.id, hashToken(token), expiresAt, device.id);
    this.store.devices.touch(device.id);
    return { token, expiresAt, device };
  }

  logout(principal: Principal): void {
    if (principal.webSessionId) this.store.webSessions.revoke(principal.webSessionId);
    if (principal.kind === 'browser') this.store.devices.revoke(principal.deviceId);
  }

  // -------------------------------------------------------------------------
  // Resolving requests
  // -------------------------------------------------------------------------

  private lastTouch = new Map<string, number>();

  private touch(deviceId: string): void {
    const now = Date.now();
    if ((this.lastTouch.get(deviceId) ?? 0) + 60_000 < now) {
      this.lastTouch.set(deviceId, now);
      this.store.devices.touch(deviceId);
    }
  }

  /** Resolve a bearer device token or a session cookie to a principal, or null. */
  resolve(bearer: string | undefined, cookie: string | undefined): Principal | null {
    if (bearer) {
      const d = this.store.devices.activeByTokenHash(hashToken(bearer));
      if (!d) return null;
      this.touch(d.id);
      return { userId: d.user_id, deviceId: d.id, kind: d.kind, via: 'token' };
    }
    if (cookie) {
      const ws = this.store.webSessions.active(hashToken(cookie), nowIso());
      if (!ws?.device_id) return null;
      const d = this.store.devices.get(ws.device_id);
      if (!d || d.revoked_at) return null;
      this.touch(d.id);
      return {
        userId: ws.user_id,
        deviceId: d.id,
        kind: 'browser',
        via: 'cookie',
        webSessionId: ws.id,
      };
    }
    return null;
  }

  /** Is this principal still valid? (Checked on open sockets after a revocation.) */
  stillValid(p: Principal): boolean {
    // Revoking a device also revokes its browser sessions, so the device row is the source of truth.
    const d = this.store.devices.get(p.deviceId);
    return !!d && !d.revoked_at;
  }

  // -------------------------------------------------------------------------
  // Pairing
  // -------------------------------------------------------------------------

  createPairingCode(
    userId: string,
    kind: Device['kind'] = 'laptop',
  ): { code: string; expiresAt: string } {
    const code = humanCode(8);
    const expiresAt = this.expiresIn(PAIRING_MINUTES);
    this.store.pairingCodes.create(hashToken(code), userId, kind, expiresAt);
    return { code, expiresAt };
  }

  /** Exchange a one-time code for a device and its token (shown once). */
  pair(code: string, name: string): { device: Device; token: string } {
    const row = this.store.pairingCodes.consume(
      hashToken(code.trim().toUpperCase().replace(/[\s-]/g, '')),
    );
    if (!row)
      throw new AuthError('that code is wrong, used or expired; make a new one on the dashboard');
    const token = randomToken();
    const device = this.store.devices.create({
      user_id: row.user_id,
      name,
      kind: row.kind,
      token_hash: hashToken(token),
    });
    return { device, token };
  }

  /** Revoke a device; its token and any browser session stop working at once. */
  revokeDevice(deviceId: string): boolean {
    const ok = this.store.devices.revoke(deviceId);
    this.store.webSessions.revokeForDevice(deviceId);
    this.lastTouch.delete(deviceId);
    return ok;
  }
}
