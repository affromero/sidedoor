import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccessService,
  accessStateSchema,
  initialAccessState,
  hashConfiguredPassword,
  type AccessState,
} from '../../../src/access';
import { createAccessHandler } from '../../../src/access/transport/http';
import { FileStateStore, type StateStore } from '../../../src/storage';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

const origin = 'https://app.example';
const pair = { ownerId: 'a', memberId: 'b', previousAttemptScope: 'shared-form' };
const owner = 'sample owner password';
const member = 'sample member password';
const source = '192.0.2.8';
const other = '198.51.100.7';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'sidedoor-pair-'));
  directories.push(directory);
  let now = Date.now();
  const store = new FileStateStore({
    path: join(directory, 'state.json'),
    initial: initialAccessState,
    parse: (value) => accessStateSchema.parse(value),
  });
  const ownerHash = await hashConfiguredPassword(owner);
  const memberHash = await hashConfiguredPassword(member);
  await store.transact((state) => {
    state.principals.push(
      { id: 'a', name: 'Owner', role: 'owner', passwordHash: ownerHash, epoch: 0, createdAt: now },
      { id: 'b', name: 'Family', role: 'member', passwordHash: memberHash, epoch: 0, createdAt: now },
    );
  });
  const service = (storage: StateStore<AccessState> = store) =>
    new AccessService({ store: storage, now: () => now, allowPrincipalAccessInHousehold: true });
  const access = service();
  const handle = createAccessHandler({ access, origin, name: 'Demo', householdPasswordPair: pair });
  const post = (password: string, address?: string, name?: string) =>
    handle(
      new Request(origin + '/login', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': other },
        body: JSON.stringify({ password, name, ownerId: 'b', memberId: 'a', clientAddress: other }),
      }),
      'login',
      address,
    );
  return {
    access,
    post,
    service,
    store,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

// A second writer runs after the reservation commits and before verification resumes.
function duringVerification(
  store: StateStore<AccessState>,
  change: () => void | Promise<void>,
): StateStore<AccessState> {
  let changed = false;
  return {
    read: () => store.read(),
    async transact(operation) {
      const result = await store.transact(operation);
      if (!changed && (await store.read()).failures.some((row) => row.household?.attempts.length)) {
        changed = true;
        await change();
      }
      return result;
    },
  };
}

describe('one password form for two principals', () => {
  it('uses only the configured pair and keeps the principal session and role', async () => {
    const { post, access } = await fixture();
    for (const [password, supplied, role] of [
      [member, 'Owner', 'member'],
      [owner, undefined, 'owner'],
    ] as const) {
      const response = await post(password, source, supplied);
      expect(response.status).toBe(200);
      const cookie = response.headers.get('set-cookie')!;
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      const token = cookie.split(';')[0]!.split('=')[1]!;
      expect((await access.authenticate(token)).principal?.role).toBe(role);
      if (role === 'member')
        await expect(access.authenticate(token, true)).rejects.toMatchObject({ code: 'forbidden' });
      else expect((await access.authenticate(token, true)).principal?.id).toBe('a');
    }
  });

  it('shares five failures across both passwords on one network and ten across the form', async () => {
    const { post, advance, store } = await fixture();
    for (let i = 0; i < 4; i++) expect((await post('wrong', source, 'Owner')).status).toBe(401);
    expect((await post(member, source)).status).toBe(200);
    expect((await post('wrong', '::ffff:192.0.2.8')).status).toBe(401);
    advance(60_001);
    const blocked = await post(owner, source);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('840');
    expect((await post(owner, other)).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await post('wrong', other)).status).toBe(401);
    expect((await post(member, '203.0.113.5')).status).toBe(429);
    const state = await store.read();
    expect(state.failures).toMatchObject([{ key: 'rate:household', count: 10 }]);
    expect(JSON.stringify(state.failures)).not.toContain(source);
    advance(840_000);
    expect((await post(member, source)).status).toBe(200);
    expect((await store.read()).failures).toEqual([]);
  }, 20_000);

  it('keeps the aggregate without a verified source and never reads a network from the body or headers', async () => {
    const { post, store } = await fixture();
    for (let i = 0; i < 6; i++) expect((await post('wrong')).status).toBe(401);
    const [row] = (await store.read()).failures;
    expect(row?.count).toBe(6);
    expect(row?.household?.attempts.every(({ source }) => source === null)).toBe(true);
  }, 15_000);

  it('counts older form failures only until their original expiry', async () => {
    const { access, post, advance, store } = await fixture();
    for (let i = 0; i < 9; i++) await access.reserveAttempt(pair.previousAttemptScope);
    advance(30_000);
    expect((await post(member, source)).status).toBe(200);
    expect((await post('wrong', source)).status).toBe(401);
    const response = await post(owner, other);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('870');
    advance(870_000);
    expect((await post(owner, source)).status).toBe(200);
    expect((await store.read()).failures).toMatchObject([{ key: 'rate:household', count: 1 }]);
  });

  it('reserves the final network slot across independent handlers sharing storage', async () => {
    const { access, service, store } = await fixture();
    const attempt = (instance: AccessService) =>
      instance.loginHouseholdPrincipal('wrong', pair, { clientAddress: source });
    for (let i = 0; i < 4; i++) await expect(attempt(access)).rejects.toMatchObject({ code: 'unauthorized' });
    const settled = await Promise.allSettled([attempt(access), attempt(service())]);
    expect(settled).toEqual(
      expect.arrayContaining([
        { status: 'rejected', reason: expect.objectContaining({ code: 'rate_limited' }) },
        { status: 'rejected', reason: expect.objectContaining({ code: 'unauthorized' }) },
      ]),
    );
    expect((await store.read()).failures).toMatchObject([{ count: 5 }]);
  }, 15_000);

  it('fails closed when two different hashes accept the same password', async () => {
    const { post, store } = await fixture();
    const second = await hashConfiguredPassword(owner);
    await store.transact((state) => {
      state.principals[1]!.passwordHash = second;
    });
    expect((await post(owner, source)).status).toBe(401);
    expect((await store.read()).sessions).toEqual([]);
  });

  it('preserves account limits and upgrades only the selected password', async () => {
    const { post, store, access, advance } = await fixture();
    await store.transact((state) => {
      for (const person of state.principals)
        person.passwordHash = person.passwordHash!.replace('scrypt:32768:', 'scrypt:imported:');
    });
    await access.reserveAttempt('password:owner');
    const { failures, principals } = await store.read();
    expect((await post(owner, source)).status).toBe(200);
    expect(await store.read()).toMatchObject({
      principals: [{ epoch: 1, passwordHash: expect.stringMatching(/^scrypt:32768:/) }, principals[1]],
      failures,
    });
    for (let i = 1; i < 10; i++) await access.reserveAttempt('password:owner');
    expect((await post(owner, source)).status).toBe(401);
    expect((await post(member, other)).status).toBe(200);
    expect((await store.read()).failures).toMatchObject([
      { key: 'rate:password:owner', count: 10 },
      { key: 'rate:household', count: 1 },
    ]);
    advance(900_000);
    expect((await post(owner, source)).status).toBe(200);
  });

  it.each(['member password', 'role', 'status', 'principal epoch', 'household epoch', 'policy', 'mode'])(
    'rejects a change to the %s while verifying the owner',
    async (change) => {
      const { store, service, post } = await fixture();
      expect((await post('wrong', source)).status).toBe(401);
      const { failures } = await store.read();
      const access = service(
        duringVerification(store, () =>
          store.transact((state) => {
            const person = state.principals[1]!;
            switch (change) {
              case 'member password':
                person.passwordHash = state.principals[0]!.passwordHash;
                break;
              case 'role':
                person.role = 'owner';
                break;
              case 'status':
                person.pendingRole = 'owner';
                break;
              case 'principal epoch':
                person.epoch++;
                break;
              case 'household epoch':
                state.householdEpoch++;
                break;
              case 'policy':
                state.policyEpoch++;
                break;
              case 'mode':
                state.mode = 'individual';
                break;
            }
          }),
        ),
      );
      await expect(access.loginHouseholdPrincipal(owner, pair)).rejects.toMatchObject({
        code: 'unauthorized',
      });
      expect(await store.read()).toMatchObject({ sessions: [], failures });
    },
  );

  it('honors a named lock that starts after reservation without blocking the other role', async () => {
    const { store, service, access, post } = await fixture();
    const signingIn = service(
      duringVerification(store, async () => {
        for (let i = 0; i < 10; i++) await access.reserveAttempt('password:family');
      }),
    );
    await expect(signingIn.loginHouseholdPrincipal(member, pair)).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect((await store.read()).sessions).toEqual([]);
    expect((await post(owner, source)).status).toBe(200);
  });

  it('keeps a failure from a new window when earlier verification completes', async () => {
    const { store, service, post, advance } = await fixture();
    const access = service(
      duringVerification(store, async () => {
        advance(900_000);
        expect((await post('wrong', source)).status).toBe(401);
      }),
    );
    const session = await access.loginHouseholdPrincipal(member, pair, { clientAddress: source });
    expect((await access.authenticate(session)).principal?.role).toBe('member');
    expect((await store.read()).failures).toMatchObject([{ count: 1 }]);
  });

  it('returns the reserved place when verification is busy', async () => {
    const { store, service, post } = await fixture();
    expect((await post('wrong', source)).status).toBe(401);
    const { failures } = await store.read();
    const pending: Promise<string>[] = [];
    const access = service(
      duringVerification(store, () => {
        for (let i = 0; i < 4; i++) pending.push(hashConfiguredPassword(member));
      }),
    );
    try {
      await expect(access.loginHouseholdPrincipal(owner, pair)).rejects.toThrow(
        'Password verification is busy',
      );
    } finally {
      await Promise.all(pending);
    }
    expect(await store.read()).toMatchObject({ failures, sessions: [] });
  });

  it('requires explicit principal access and a complete, unambiguous household', async () => {
    const { access, store, post } = await fixture();
    const plain = new AccessService({ store });
    await expect(plain.loginHouseholdPrincipal(owner, pair)).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(access.loginHouseholdPrincipal(owner, { ...pair, memberId: 'a' })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    await store.transact((state) => {
      state.mode = 'individual';
    });
    expect((await post(owner, source)).status).toBe(401);
    await store.transact((state) => {
      state.mode = 'household';
      state.householdPasswordHash = state.principals[0]!.passwordHash;
    });
    expect((await post(owner, source)).status).toBe(401);
    await store.transact((state) => {
      state.householdPasswordHash = null;
      state.principals[1]!.role = 'owner';
    });
    expect((await post(owner, source)).status).toBe(401);
    expect(await store.read()).toMatchObject({ failures: [], sessions: [] });
  });
});
