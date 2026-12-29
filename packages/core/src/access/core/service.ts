import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { StateStore } from '../../storage/index';
import { hashConfiguredPassword, hashPassword, passwordHashNeedsUpgrade, verifyPassword } from './password';
import type { AccessState, Principal, Session } from './state';
import { ACCESS_ERROR_BRAND, hasAccessErrorBrand } from './error-brand';
import { PrincipalManagement } from '../identity/principals';

export class AccessError extends Error {
  readonly [ACCESS_ERROR_BRAND] = 'access';
  constructor(
    public readonly code: 'unauthorized' | 'forbidden' | 'invalid' | 'rate_limited' | 'conflict',
    message: string = code,
    public readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'AccessError';
  }
}
export function isAccessError(error: unknown): error is AccessError {
  return (
    hasAccessErrorBrand(error, 'access') &&
    'code' in (error as Error) &&
    typeof (error as AccessError).code === 'string' &&
    ['unauthorized', 'forbidden', 'invalid', 'rate_limited', 'conflict'].includes((error as AccessError).code)
  );
}
export const tokenHash = (token: string): string =>
  // Tokens are 256-bit random credentials. Passwords use the password module's configured scrypt parameters.
  createHash('sha256').update(token).digest('hex');
export const rateLimitKey = (scope: string): string => `rate:${scope}`;
export const newToken = (): string => randomBytes(32).toString('base64url');

const householdKey = rateLimitKey('household');

function verifiedNetwork(address?: string): string | null {
  if (!address || address.includes('%')) return null;
  const family = isIP(address);
  if (!family) return null;
  // Normalize IPv4 and its mapped IPv6 spelling to the same /32.
  const literal = family === 4 ? `::ffff:${address}` : address;
  const host = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
  if (/^::ffff:[\da-f]+:[\da-f]+$/.test(host)) return host;
  // Expand the compressed part before selecting the first 64 bits.
  const [left, right] = host.split('::');
  const prefix = left ? left.split(':') : [];
  const suffix = right ? right.split(':') : [];
  const zeros = Array<string>(8 - prefix.length - suffix.length).fill('0');
  return [...prefix, ...zeros, ...suffix].slice(0, 4).join(':');
}

function limited(until: number, now: number): AccessError {
  return new AccessError('rate_limited', undefined, Math.max(1, Math.ceil((until - now) / 1000)));
}

function attemptWindow(state: AccessState, key: string, now: number): AccessState['failures'][number] {
  state.failures = state.failures.filter((item) => item.expiresAt > now);
  const current = state.failures.find((item) => item.key === key);
  if (current) {
    if (current.count >= 10) throw limited(current.expiresAt, now);
    return current;
  }
  if (state.failures.length >= 1000)
    throw limited(
      state.failures.reduce((first, item) => Math.min(first, item.expiresAt), Infinity),
      now,
    );
  const next = { key, count: 0, expiresAt: now + 15 * 60 * 1000 };
  state.failures.push(next);
  return next;
}

/** Server-selected principals for one password-only login form. */
export interface HouseholdPasswordPair {
  ownerId: string;
  memberId: string;
  /** Preserve the active budget of a form that previously called reserveAttempt. */
  previousAttemptScope?: string;
}

function pairedCredentials(state: AccessState, pair: HouseholdPasswordPair) {
  if (state.mode !== 'household' || state.householdPasswordHash !== null || pair.ownerId === pair.memberId)
    throw new AccessError('unauthorized');
  const select = (id: string, role: Principal['role']) => {
    const matches = state.principals.filter((item) => item.id === id);
    const [person] = matches;
    if (matches.length !== 1 || !person?.passwordHash || person.role !== role || person.pendingRole)
      throw new AccessError('unauthorized');
    const { name, epoch, passwordHash } = person;
    return { id, name, epoch, passwordHash };
  };
  return [select(pair.ownerId, 'owner'), select(pair.memberId, 'member')] as const;
}

function reserveHouseholdAttempt(
  state: AccessState,
  now: number,
  id: string,
  network: string | null,
  previousScope?: string,
): void {
  const row = attemptWindow(state, householdKey, now);
  if (previousScope !== undefined) {
    if (!previousScope.trim() || previousScope === 'household' || previousScope.startsWith('password:'))
      throw new AccessError('invalid');
    const previous = state.failures.find((item) => item.key === rateLimitKey(previousScope));
    if (previous && previous.count + row.count >= 10)
      throw limited(Math.min(previous.expiresAt, row.expiresAt), now);
  }
  const window = (row.household ??= { salt: id, attempts: [] });
  const source = network && createHmac('sha256', window.salt).update(network).digest('hex');
  if (source && window.attempts.filter((attempt) => attempt.source === source).length >= 5)
    throw limited(row.expiresAt, now);
  row.count++;
  window.attempts.push({ id, source });
}

export function clearHouseholdAttempts(state: AccessState): void {
  state.failures = state.failures.filter((item) => item.key !== householdKey);
}

function releaseHouseholdAttempt(state: AccessState, id: string): void {
  const row = state.failures.find((item) => item.key === householdKey);
  if (!row?.household) return;
  const index = row.household.attempts.findIndex((attempt) => attempt.id === id);
  if (index < 0) return;
  row.household.attempts.splice(index, 1);
  row.count--;
  if (row.count === 0) clearHouseholdAttempts(state);
}

/** Apply a mode transition inside an already-authorized storage transaction. */
export function transitionAccessMode(state: AccessState, mode: AccessState['mode']): void {
  if (state.mode === mode) return;
  state.mode = mode;
  clearHouseholdAttempts(state);
  state.policyEpoch++;
  state.householdEpoch++;
  state.passkeys = state.passkeys.filter((key) => key.scope !== 'household');
  state.challenges = state.challenges.filter((challenge) => !challenge.kind.endsWith('-household'));
  state.sessions = state.sessions.filter((session) => session.principalId !== null);
  state.deviceTokens = state.deviceTokens.filter((device) => device.principalId !== null);
  state.tokens = state.tokens.filter((token) => token.kind !== 'pair' || token.principalId !== null);
  state.invitations = [];
}
export interface AccessOptions {
  store: StateStore<AccessState>;
  sessionTtlMs?: number;
  householdSessionTtlMs?: number;
  recentAuthMs?: number;
  allowOpenHousehold?: boolean;
  allowHouseholdInvitations?: boolean;
  allowPrincipalAccessInHousehold?: boolean;
  now?: () => number;
}
export interface AuthenticatedSession {
  session: Session;
  principal: Omit<Principal, 'passwordHash'> | null;
}

export class AccessService {
  readonly store: StateStore<AccessState>;
  readonly now: () => number;
  readonly recentAuthMs: number;
  private readonly ttl: number;
  private readonly householdTtl: number;
  private readonly allowOpenHousehold: boolean;
  readonly allowHouseholdInvitations: boolean;
  readonly allowPrincipalAccessInHousehold: boolean;

  constructor(options: AccessOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.ttl = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.householdTtl = options.householdSessionTtlMs ?? this.ttl;
    this.allowOpenHousehold = options.allowOpenHousehold ?? false;
    this.allowHouseholdInvitations = options.allowHouseholdInvitations ?? false;
    this.allowPrincipalAccessInHousehold = options.allowPrincipalAccessInHousehold ?? false;
    this.recentAuthMs = options.recentAuthMs ?? 5 * 60 * 1000;
    if (
      ![this.ttl, this.householdTtl, this.recentAuthMs].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      )
    )
      throw new AccessError('invalid');
  }

  sessionFromState(state: AccessState, token: string, owner = false, recent = false): AuthenticatedSession {
    const session = state.sessions.find((item) => item.id === tokenHash(token));
    if (!session || session.expiresAt <= this.now()) throw new AccessError('unauthorized');
    const principal = session.principalId
      ? state.principals.find((item) => item.id === session.principalId)
      : null;
    if (session.principalId && (!principal || principal.epoch !== session.epoch))
      throw new AccessError('unauthorized');
    if (!principal && (state.mode !== 'household' || state.householdEpoch !== session.epoch))
      throw new AccessError('unauthorized');
    const selectedOwner = this.householdOwnerForSession(state, session);
    if (owner && principal?.role !== 'owner' && !selectedOwner) throw new AccessError('forbidden');
    if (recent && session.authenticatedAt + this.recentAuthMs <= this.now() && !selectedOwner)
      throw new AccessError('unauthorized');
    const authorizedPrincipal = principal ?? (owner ? selectedOwner : null);
    const safePrincipal = authorizedPrincipal
      ? {
          id: authorizedPrincipal.id,
          name: authorizedPrincipal.name,
          role: authorizedPrincipal.role,
          epoch: authorizedPrincipal.epoch,
          createdAt: authorizedPrincipal.createdAt,
        }
      : null;
    return { session, principal: safePrincipal };
  }

  householdOwnerForSession(state: AccessState, session: Session): Principal | null {
    if (
      state.mode !== 'household' ||
      !state.sessions.includes(session) ||
      session.expiresAt <= this.now() ||
      session.epoch !== state.householdEpoch ||
      session.principalId !== null ||
      (state.householdProfiles !== undefined) !== (session.selectedProfileSource === 'explicit')
    )
      return null;
    const profile = state.householdProfiles?.find((item) => item.id === session.selectedProfileId);
    const implicit =
      state.householdProfiles === undefined
        ? state.principals.find((item) => item.id === session.selectedProfileId && !item.pendingRole)
        : null;
    if (profile && profile.epoch !== session.selectedProfileEpoch) return null;
    if (implicit && implicit.epoch !== session.selectedProfileEpoch) return null;
    if (!profile && !implicit) return null;
    return (
      state.principals.find(
        (item) =>
          item.id === (profile?.ownerPrincipalId ?? profile?.id ?? implicit?.id) && item.role === 'owner',
      ) ?? null
    );
  }

  householdOwnerFromState(state: AccessState, token: string): boolean {
    const auth = this.sessionFromState(state, token);
    return auth.principal?.role === 'owner' || this.householdOwnerForSession(state, auth.session) !== null;
  }

  async authenticate(token: string, owner = false, recent = false): Promise<AuthenticatedSession> {
    return this.sessionFromState(await this.store.read(), token, owner, recent);
  }

  issueSession(
    state: AccessState,
    principalId: string | null,
    name: string,
    householdEnrollmentAvailable = false,
    admission?: Session['admission'],
  ): string {
    const principal = principalId ? state.principals.find((item) => item.id === principalId) : null;
    if (principalId && !principal) throw new AccessError('unauthorized');
    const raw = newToken();
    const now = this.now();
    state.sessions = state.sessions.filter((session) => session.expiresAt > now);
    if (
      state.sessions.length >= 10_000 ||
      (!principal && state.sessions.filter((session) => session.principalId === null).length >= 1000)
    )
      throw new AccessError('rate_limited');
    state.sessions.push({
      id: tokenHash(raw),
      principalId,
      epoch: principal?.epoch ?? state.householdEpoch,
      name: name.slice(0, 100),
      createdAt: now,
      authenticatedAt: now,
      expiresAt: now + (principal ? this.ttl : this.householdTtl),
      ...(householdEnrollmentAvailable ? { householdEnrollmentAvailable: true } : {}),
      ...(admission ? { admission } : {}),
    });
    return raw;
  }

  /** Operator-only primitive. Expose through a local command, never an unauthenticated HTTP route. */
  async issueOperatorToken(principalId?: string): Promise<string> {
    return this.store.transact((state) => {
      const principal = state.principals.find((item) => item.id === principalId);
      if (principalId && !principal) throw new AccessError('invalid');
      if (principalId && state.mode === 'household' && !this.allowPrincipalAccessInHousehold)
        throw new AccessError('forbidden');
      if (!principalId && state.principals.some((item) => item.role === 'owner'))
        throw new AccessError('conflict');
      const raw = newToken();
      state.tokens = state.tokens.filter(
        (item) =>
          item.expiresAt > this.now() &&
          (principalId ? item.kind !== 'recover' || item.principalId !== principalId : item.kind !== 'claim'),
      );
      state.tokens.push({
        id: tokenHash(raw),
        kind: principalId ? 'recover' : 'claim',
        principalId: principalId ?? null,
        epoch: principal?.epoch,
        activatePendingOwner: principal?.pendingRole === 'owner' ? true : undefined,
        expiresAt: this.now() + 15 * 60 * 1000,
      });
      return raw;
    });
  }

  async claimOwner(
    token: string,
    name: string,
    password: string,
    mode: AccessState['mode'],
  ): Promise<string> {
    const normalized = this.validName(name);
    const snapshot = await this.store.read();
    if (
      !snapshot.tokens.some(
        (item) => item.id === tokenHash(token) && item.kind === 'claim' && item.expiresAt > this.now(),
      )
    )
      throw new AccessError('unauthorized');
    const passwordHash = await hashPassword(password);
    return this.store.transact((state) => {
      const claim = state.tokens.find(
        (item) => item.id === tokenHash(token) && item.kind === 'claim' && item.expiresAt > this.now(),
      );
      if (!claim || state.principals.some((item) => item.role === 'owner'))
        throw new AccessError('unauthorized');
      if (state.principals.some((item) => item.name.toLowerCase() === normalized.toLowerCase()))
        throw new AccessError('conflict');
      state.tokens = state.tokens.filter((item) => item.id !== claim.id);
      const principal: Principal = {
        id: randomUUID(),
        name: normalized,
        passwordHash,
        role: 'owner',
        epoch: 0,
        createdAt: this.now(),
      };
      state.principals.push(principal);
      state.mode = mode;
      clearHouseholdAttempts(state);
      if (mode === 'household') state.householdPasswordHash = passwordHash;
      return mode === 'household'
        ? this.issueSession(state, null, 'Household setup', true, 'password')
        : this.issueSession(state, principal.id, 'Owner setup');
    });
  }

  private validName(name: string): string {
    const value = name.trim();
    if (!value || value.length > 100) throw new AccessError('invalid');
    return value;
  }

  async addMember(ownerToken: string, name: string, password: string): Promise<string> {
    if (!password) throw new AccessError('invalid');
    return new PrincipalManagement(this).mutate(ownerToken, { kind: 'create', name, password });
  }

  /** Reserve an attempt before expensive verification, including concurrent requests. */
  async reserveAttempt(scope: string): Promise<void> {
    await this.store.transact((state) => {
      attemptWindow(state, rateLimitKey(scope), this.now()).count++;
    });
  }

  async login(name: string, password: string, deviceName = 'Browser'): Promise<string> {
    const normalized = name.trim().toLowerCase();
    await this.reserveAttempt(`password:${normalized}`);
    const snapshot = await this.store.read();
    if (snapshot.mode === 'household' && !this.allowPrincipalAccessInHousehold)
      throw new AccessError('unauthorized');
    const candidates = snapshot.principals.filter((item) => item.name.toLowerCase() === normalized);
    const principal =
      candidates.find((item) => item.name === name.trim()) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    // The fixed dummy hash has the same work factor as a real stored hash.
    const encoded = principal?.passwordHash ?? `scrypt:32768:${'0'.repeat(32)}:${'0'.repeat(128)}`;
    const valid = await verifyPassword(password, encoded);
    if (!principal || !valid) throw new AccessError('unauthorized');
    const replacement = passwordHashNeedsUpgrade(encoded) ? await hashConfiguredPassword(password) : encoded;
    return this.store.transact((state) => {
      const current = state.principals.find((item) => item.id === principal.id);
      if (!current || current.passwordHash !== encoded || current.epoch !== principal.epoch)
        throw new AccessError('unauthorized');
      if (replacement !== encoded) {
        current.passwordHash = replacement;
        current.epoch++;
      }
      state.failures = state.failures.filter((item) => item.key !== rateLimitKey(`password:${normalized}`));
      return this.issueSession(state, current.id, deviceName);
    });
  }

  async configureHousehold(ownerToken: string, password: string | null): Promise<void> {
    await this.authenticate(ownerToken, true, true);
    if (password === null && !this.allowOpenHousehold) throw new AccessError('forbidden');
    const encoded = password === null ? null : await hashPassword(password);
    await this.store.transact((state) => {
      this.sessionFromState(state, ownerToken, true, true);
      state.householdPasswordHash = encoded;
      clearHouseholdAttempts(state);
      state.householdEpoch++;
      for (const principal of state.principals) {
        if (principal.role !== 'owner') continue;
        if (encoded !== null) principal.passwordHash = encoded;
        principal.epoch++;
      }
      state.passkeys = state.passkeys.filter((key) => key.scope !== 'household');
      state.challenges = state.challenges.filter((challenge) => !challenge.kind.endsWith('-household'));
      state.recoveryCodes = [];
      state.tokens = state.tokens.filter((token) => token.kind !== 'recover');
      state.sessions = [];
    });
  }

  /** Local operator only. Replace the shared password when the server owner loses access. */
  async resetHouseholdPasswordForOperator(password: string): Promise<void> {
    const encoded = await hashPassword(password);
    await this.store.transact((state) => {
      if (state.mode !== 'household' || !state.principals.some((principal) => principal.role === 'owner'))
        throw new AccessError('conflict');
      state.householdPasswordHash = encoded;
      clearHouseholdAttempts(state);
      state.householdEpoch++;
      for (const principal of state.principals) {
        if (principal.role !== 'owner') continue;
        principal.passwordHash = encoded;
        principal.epoch++;
      }
      state.passkeys = state.passkeys.filter((key) => key.scope !== 'household');
      state.challenges = state.challenges.filter((challenge) => !challenge.kind.endsWith('-household'));
      state.recoveryCodes = [];
      state.tokens = state.tokens.filter((token) => token.kind !== 'recover');
      state.sessions = [];
    });
  }

  async setRole(ownerToken: string, principalId: string, role: Principal['role']): Promise<void> {
    await new PrincipalManagement(this).mutate(ownerToken, { kind: 'update', id: principalId, role });
  }

  async setMode(ownerToken: string, mode: AccessState['mode']): Promise<void> {
    await this.store.transact((state) => {
      this.sessionFromState(state, ownerToken, true, true);
      transitionAccessMode(state, mode);
    });
  }

  private async passwordProof(auth: AuthenticatedSession, password: string) {
    if (!auth.principal) throw new AccessError('forbidden');
    await this.reserveAttempt(`password:${auth.principal.name.toLowerCase()}`);
    const snapshot = await this.store.read();
    const principal = snapshot.principals.find((item) => item.id === auth.principal?.id);
    if (!principal?.passwordHash || !(await verifyPassword(password, principal.passwordHash)))
      throw new AccessError('unauthorized');
    return principal;
  }

  async reauthenticate(token: string, password: string): Promise<string> {
    const auth = await this.authenticate(token);
    if ((await this.store.read()).mode === 'household' && !this.allowPrincipalAccessInHousehold)
      throw new AccessError('forbidden');
    const principal = await this.passwordProof(auth, password);
    return this.store.transact((state) => {
      this.sessionFromState(state, token);
      const current = state.principals.find((item) => item.id === principal.id);
      if (!current || current.epoch !== principal.epoch || current.passwordHash !== principal.passwordHash)
        throw new AccessError('unauthorized');
      state.sessions = state.sessions.filter((item) => item.id !== auth.session.id);
      state.failures = state.failures.filter(
        (item) => item.key !== rateLimitKey(`password:${principal.name.toLowerCase()}`),
      );
      return this.issueSession(state, principal.id, auth.session.name);
    });
  }

  async rotatePrincipalCredential(
    token: string,
    password: string,
    currentPassword?: string,
  ): Promise<string> {
    const auth = await this.authenticate(token, false, currentPassword === undefined);
    if ((await this.store.read()).mode === 'household' && !this.allowPrincipalAccessInHousehold)
      throw new AccessError('forbidden');
    const proof = currentPassword === undefined ? null : await this.passwordProof(auth, currentPassword);
    if (!auth.principal) throw new AccessError('forbidden');
    const encoded = await hashPassword(password);
    return this.store.transact((state) => {
      const current = this.sessionFromState(state, token, false, proof === null);
      const principal = state.principals.find((item) => item.id === current.principal?.id);
      if (!principal) throw new AccessError('forbidden');
      if (proof && (principal.epoch !== proof.epoch || principal.passwordHash !== proof.passwordHash))
        throw new AccessError('unauthorized');
      principal.passwordHash = encoded;
      principal.epoch++;
      state.sessions = state.sessions.filter((item) => item.principalId !== principal.id);
      state.challenges = state.challenges.filter((item) => item.principalId !== principal.id);
      state.tokens = state.tokens.filter(
        (item) => item.principalId !== principal.id || item.kind !== 'recover',
      );
      state.failures = state.failures.filter(
        (item) => item.key !== rateLimitKey(`password:${principal.name.toLowerCase()}`),
      );
      return this.issueSession(state, principal.id, auth.session.name);
    });
  }

  /** One server-selected owner and member. Only supply a client address verified by the transport. */
  async loginHouseholdPrincipal(
    password: string,
    configuredPair: HouseholdPasswordPair,
    { deviceName = 'Browser', clientAddress }: { deviceName?: string; clientAddress?: string } = {},
  ): Promise<string> {
    if (!this.allowPrincipalAccessInHousehold) throw new AccessError('unauthorized');
    const pair = { ...configuredPair };
    const network = verifiedNetwork(clientAddress);
    const id = randomUUID();
    const snapshot = await this.store.transact((state) => {
      const credentials = pairedCredentials(state, pair);
      const now = this.now();
      reserveHouseholdAttempt(state, now, id, network, pair.previousAttemptScope);
      return { credentials, policyEpoch: state.policyEpoch, householdEpoch: state.householdEpoch };
    });
    let token: string | null = null;
    try {
      // Check both outside the store lock, even when the first password matches.
      const [owner, member] = snapshot.credentials;
      const ownerMatches = await verifyPassword(password, owner.passwordHash);
      const memberMatches = await verifyPassword(password, member.passwordHash);
      if (ownerMatches !== memberMatches) {
        const selected = ownerMatches ? owner : member;
        const replacement = passwordHashNeedsUpgrade(selected.passwordHash)
          ? await hashConfiguredPassword(password)
          : null;
        token = await this.store.transact((state) => {
          // A named lock only blocks its holder. Keep the response and charge
          // indistinguishable from a wrong password on this anonymous form.
          const key = rateLimitKey(`password:${selected.name.trim().toLowerCase()}`);
          if (state.failures.some((row) => row.key === key && row.count >= 10 && row.expiresAt > this.now()))
            return null;
          releaseHouseholdAttempt(state, id);
          if (state.policyEpoch !== snapshot.policyEpoch || state.householdEpoch !== snapshot.householdEpoch)
            return null;
          const current = pairedCredentials(state, pair);
          if (
            current.some(({ name, epoch, passwordHash }, index) => {
              const before = snapshot.credentials[index]!;
              return before.name !== name || before.epoch !== epoch || before.passwordHash !== passwordHash;
            })
          )
            return null;
          if (replacement) {
            const person = state.principals.find((item) => item.id === selected.id)!;
            person.passwordHash = replacement;
            person.epoch++;
          }
          return this.issueSession(state, selected.id, deviceName);
        });
      }
    } catch (error) {
      await this.store.transact((state) => releaseHouseholdAttempt(state, id));
      throw error;
    }
    if (!token) throw new AccessError('unauthorized');
    return token;
  }

  async enterHousehold(
    password: string,
    deviceName = 'Household browser',
    policy?: { householdEpoch: number; policyEpoch: number },
    clientAddress?: string,
  ): Promise<string> {
    const network = verifiedNetwork(clientAddress);
    const id = randomUUID();
    const encoded = await this.store.transact((state) => {
      if (state.mode !== 'household' || !state.householdPasswordHash) throw new AccessError('unauthorized');
      reserveHouseholdAttempt(state, this.now(), id, network);
      return state.householdPasswordHash;
    });
    let token: string | null = null;
    try {
      if (await verifyPassword(password, encoded)) {
        const replacement = passwordHashNeedsUpgrade(encoded)
          ? await hashConfiguredPassword(password)
          : encoded;
        token = await this.store.transact((state) => {
          // Only discount this verification. Concurrent and earlier failures stay charged.
          releaseHouseholdAttempt(state, id);
          if (state.mode !== 'household' || state.householdPasswordHash !== encoded) return null;
          if (
            policy &&
            (state.householdEpoch !== policy.householdEpoch || state.policyEpoch !== policy.policyEpoch)
          )
            return null;
          if (replacement !== encoded) {
            state.householdPasswordHash = replacement;
            state.householdEpoch++;
            for (const key of state.passkeys) {
              if (key.scope === 'household') key.householdEpoch = state.householdEpoch;
            }
            state.sessions = state.sessions.filter((item) => item.principalId !== null);
          }
          return this.issueSession(state, null, deviceName, true, 'password');
        });
      }
    } catch (error) {
      await this.store.transact((state) => releaseHouseholdAttempt(state, id));
      throw error;
    }
    if (!token) throw new AccessError('unauthorized');
    return token;
  }

  /** Explicitly enabled household convenience. This grants no authenticated identity. */
  async enterOpenHousehold(deviceName = 'Household browser', existingToken?: string): Promise<string> {
    return this.store.transact((state) => this.issueOpenHouseholdSession(state, deviceName, existingToken));
  }

  /** Compose admission with other state mutations in the caller's transaction. */
  issueOpenHouseholdSession(
    state: AccessState,
    deviceName = 'Household browser',
    existingToken?: string,
  ): string {
    if (!this.allowOpenHousehold) throw new AccessError('forbidden');
    if (
      state.mode !== 'household' ||
      state.householdPasswordHash !== null ||
      !state.principals.some((principal) => principal.role === 'owner')
    )
      throw new AccessError('forbidden');
    const now = this.now();
    if (
      existingToken &&
      state.sessions.some(
        (session) =>
          session.id === tokenHash(existingToken) &&
          session.principalId === null &&
          session.epoch === state.householdEpoch &&
          session.expiresAt > now,
      )
    )
      return existingToken;
    state.failures = state.failures.filter((attempt) => attempt.expiresAt > now);
    const key = rateLimitKey('open-household');
    const attempts = state.failures.find((attempt) => attempt.key === key);
    if (attempts && attempts.count >= 120) throw new AccessError('rate_limited');
    if (attempts) attempts.count++;
    else {
      if (state.failures.length >= 1000) throw new AccessError('rate_limited');
      state.failures.push({ key, count: 1, expiresAt: now + 60_000 });
    }
    return this.issueSession(state, null, deviceName, false, 'open');
  }

  async supportsOpenHousehold(): Promise<boolean> {
    if (!this.allowOpenHousehold) return false;
    const state = await this.store.read();
    return (
      state.mode === 'household' &&
      state.householdPasswordHash === null &&
      state.principals.some((principal) => principal.role === 'owner')
    );
  }

  async sessions(token: string): Promise<Session[]> {
    const state = await this.store.read();
    const auth = this.sessionFromState(state, token);
    return state.sessions.filter(
      (session) =>
        session.expiresAt > this.now() &&
        (this.householdOwnerFromState(state, token) ||
          (auth.principal ? session.principalId === auth.principal.id : session.id === auth.session.id)),
    );
  }

  async revokeSession(token: string, id: string): Promise<void> {
    await this.store.transact((state) => {
      const auth = this.sessionFromState(state, token);
      const target = state.sessions.find((item) => item.id === id);
      if (!target) return;
      if (
        !this.householdOwnerFromState(state, token) &&
        (auth.principal ? target.principalId !== auth.principal.id : target.id !== auth.session.id)
      )
        throw new AccessError('forbidden');
      state.sessions = state.sessions.filter((item) => item.id !== id);
    });
  }

  async logout(token: string): Promise<void> {
    await this.store.transact((state) => {
      state.sessions = state.sessions.filter((session) => session.id !== tokenHash(token));
    });
  }

  async recoveryCodes(token: string): Promise<string[]> {
    return this.store.transact((state) => {
      if (state.mode === 'household' && !this.allowPrincipalAccessInHousehold)
        throw new AccessError('forbidden');
      const { principal } = this.sessionFromState(state, token, state.mode === 'household', true);
      if (!principal) throw new AccessError('forbidden');
      const codes = Array.from({ length: 8 }, newToken);
      state.recoveryCodes = state.recoveryCodes.filter((item) => item.principalId !== principal.id);
      state.recoveryCodes.push(...codes.map((code) => ({ id: tokenHash(code), principalId: principal.id })));
      return codes;
    });
  }

  async recover(code: string, password: string): Promise<string> {
    const snapshot = await this.store.read();
    if (snapshot.mode === 'household' && !this.allowPrincipalAccessInHousehold)
      throw new AccessError('forbidden');
    const hash = tokenHash(code);
    if (
      !snapshot.recoveryCodes.some((item) => item.id === hash) &&
      !snapshot.tokens.some(
        (item) => item.id === hash && item.kind === 'recover' && item.expiresAt > this.now(),
      )
    )
      throw new AccessError('unauthorized');
    const encoded = await hashPassword(password);
    return this.store.transact((state) => {
      const saved = state.recoveryCodes.find((item) => item.id === hash);
      const operator = state.tokens.find(
        (item) => item.id === hash && item.kind === 'recover' && item.expiresAt > this.now(),
      );
      const principal = state.principals.find(
        (item) => item.id === (saved?.principalId ?? operator?.principalId),
      );
      if (!principal) throw new AccessError('unauthorized');
      if (!saved && operator?.epoch !== undefined && operator.epoch !== principal.epoch)
        throw new AccessError('unauthorized');
      if (!saved && operator?.activatePendingOwner) {
        if (operator.epoch === undefined || principal.pendingRole !== 'owner')
          throw new AccessError('unauthorized');
        principal.role = 'owner';
        delete principal.pendingRole;
      }
      if (state.mode === 'household' && !this.allowPrincipalAccessInHousehold) {
        if (principal.role !== 'owner') throw new AccessError('forbidden');
        state.householdPasswordHash = encoded;
        clearHouseholdAttempts(state);
        state.householdEpoch++;
        state.passkeys = state.passkeys.filter((key) => key.scope !== 'household');
        state.sessions = [];
        state.challenges = state.challenges.filter((item) => !item.kind.endsWith('-household'));
      }
      principal.passwordHash = encoded;
      principal.epoch++;
      state.sessions = state.sessions.filter((item) => item.principalId !== principal.id);
      state.recoveryCodes = state.recoveryCodes.filter((item) => item.principalId !== principal.id);
      state.tokens = state.tokens.filter((item) => item.principalId !== principal.id);
      state.challenges = state.challenges.filter((item) => item.principalId !== principal.id);
      return state.mode === 'household' && !this.allowPrincipalAccessInHousehold
        ? this.issueSession(state, null, 'Recovered household', true, 'password')
        : this.issueSession(state, principal.id, 'Recovered browser');
    });
  }
}
