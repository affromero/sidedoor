import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import {
  AccessService,
  HouseholdProfileService,
  PrincipalManagement,
  DeviceService,
  accessStateSchema,
  executeAccessCommand,
  initialAccessState,
  removePrincipalFromState,
} from '../../src/access';
import { FileStateStore } from '../../src/storage';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'sidedoor-operator-'));
  directories.push(directory);
  const file = join(directory, 'access.json');
  const store = new FileStateStore({
    path: file,
    initial: initialAccessState,
    parse: (value) => accessStateSchema.parse(value),
  });
  return { file, store, access: new AccessService({ store }) };
}

it('rejects malformed or unsupported local commands before reading stored credentials', async () => {
  const { file, access } = await fixture();
  await writeFile(file, 'corrupt credential store');
  for (const args of [
    [],
    ['recover'],
    ['claim', 'extra'],
    ['list', 'extra'],
    ['recover', 'id', 'extra'],
    ['unknown'],
  ])
    await expect(executeAccessCommand(access, args)).rejects.toThrow('Use access list');
  await expect(executeAccessCommand(access, ['initialize'])).rejects.toThrow(
    'does not provide a local access initialization',
  );
  expect(await readFile(file, 'utf8')).toBe('corrupt credential store');
});

it('protects the last owner inside the shared removal primitive', async () => {
  const { access, store } = await fixture();
  const session = await access.claimOwner(
    await access.issueOperatorToken(),
    'Owner',
    'operator test owner password',
    'household',
  );
  const id = (await store.read()).principals.find((principal) => principal.role === 'owner')!.id;
  await new HouseholdProfileService(access).select(session, id);
  await expect(store.transact((state) => removePrincipalFromState(state, id))).rejects.toMatchObject({
    code: 'conflict',
  });
  expect((await access.authenticate(session, true)).principal?.id).toBe(id);
});

it('issues a usable local claim and lists identities without credentials', async () => {
  const { access } = await fixture();
  const result = JSON.parse(await executeAccessCommand(access, ['claim'])) as { code: string };
  const owner = await access.claimOwner(result.code, 'Owner', 'operator test owner password', 'household');
  const listing = await executeAccessCommand(access, ['list']);
  expect(JSON.parse(listing)).toMatchObject({ principals: [{ name: 'Owner', role: 'owner' }] });
  expect(listing).not.toContain(result.code);
  expect(listing).not.toContain(owner);
  expect(listing).not.toContain('passwordHash');
  await expect(executeAccessCommand(access, ['recover', 'Owner'])).rejects.toMatchObject({ code: 'invalid' });
});

it('creates the first Admin and shared password entirely from the local setup command', async () => {
  const { access, store } = await fixture();
  const result = await executeAccessCommand(access, ['setup'], {
    setupInput: async () => ({ name: 'Andres', password: 'one private household password' }),
  });
  expect(JSON.parse(result)).toEqual({ operation: 'setup', name: 'Andres' });
  const state = await store.read();
  expect(state.mode).toBe('household');
  expect(state.principals).toMatchObject([{ name: 'Andres', role: 'owner' }]);
  expect(state.householdPasswordHash).not.toBeNull();
  expect(result).not.toContain('password');
  await expect(
    executeAccessCommand(access, ['setup'], {
      setupInput: async () => ({ name: 'Stranger', password: 'another private password' }),
    }),
  ).rejects.toMatchObject({ code: 'conflict' });
});

it('resets the shared password locally and revokes prior household admission', async () => {
  const { access, store } = await fixture();
  await executeAccessCommand(access, ['setup'], {
    setupInput: async () => ({ name: 'Andres', password: 'original household password' }),
  });
  const oldSession = await access.enterHousehold('original household password');
  expect(
    JSON.parse(
      await executeAccessCommand(access, ['reset'], {
        resetInput: async () => 'replacement household password',
      }),
    ),
  ).toEqual({ operation: 'reset' });
  await expect(access.authenticate(oldSession)).rejects.toMatchObject({ code: 'unauthorized' });
  await expect(access.enterHousehold('original household password')).rejects.toMatchObject({
    code: 'unauthorized',
  });
  const newSession = await access.enterHousehold('replacement household password');
  expect((await access.authenticate(newSession)).principal).toBeNull();
  expect((await store.read()).principals[0]?.role).toBe('owner');
});

it('keeps independent operator recovery codes usable for each account', async () => {
  const { access, store } = await fixture();
  await store.transact((state) => {
    state.mode = 'individual';
    state.principals.push(
      { id: 'first', name: 'First', role: 'owner', passwordHash: null, epoch: 0, createdAt: 1 },
      { id: 'second', name: 'Second', role: 'owner', passwordHash: null, epoch: 0, createdAt: 1 },
    );
  });
  const first = await access.issueOperatorToken('first');
  const second = await access.issueOperatorToken('second');
  expect(
    (await access.authenticate(await access.recover(first, 'first recovered password'))).principal?.id,
  ).toBe('first');
  expect(
    (await access.authenticate(await access.recover(second, 'second recovered password'))).principal?.id,
  ).toBe('second');
});

it('resets the one household password and revokes existing admission and passkeys', async () => {
  const { access, store } = await fixture();
  const owner = await access.claimOwner(
    await access.issueOperatorToken(),
    'Owner',
    'operator test owner password',
    'household',
  );
  const principalId = (await store.read()).principals[0]!.id;
  await new HouseholdProfileService(access).select(owner, principalId);
  await store.transact((state) => {
    state.failures.push({ key: 'rate:household', count: 10, expiresAt: access.now() + 60_000 });
  });
  await new PrincipalManagement(access).resetPasswordForOperator(
    principalId,
    'replacement household password',
  );
  await expect(access.authenticate(owner)).rejects.toMatchObject({ code: 'unauthorized' });
  await expect(access.enterHousehold('operator test owner password')).rejects.toMatchObject({
    code: 'unauthorized',
  });
  const admitted = await access.enterHousehold('replacement household password');
  await new HouseholdProfileService(access).select(admitted, principalId);
  expect((await access.authenticate(admitted, true)).principal?.id).toBe(principalId);
});

it('issues a scoped device credential only through an application-provided local operator service', async () => {
  const { access } = await fixture();
  await access.claimOwner(
    await access.issueOperatorToken(),
    'Owner',
    'operator test owner password',
    'household',
  );
  const principalId = (await access.store.read()).principals.find(
    (principal) => principal.role === 'owner',
  )!.id;
  const devices = new DeviceService({ access, scopesFor: () => ['api'], tokenPrefix: 'test_' });
  await expect(executeAccessCommand(access, ['device', principalId])).rejects.toThrow(
    'does not provide local device credentials',
  );
  const output = JSON.parse(
    await executeAccessCommand(access, ['device', principalId, 'Backup'], {
      devices: { service: devices, scopes: ['api'] },
    }),
  ) as { token: string; expiresAt: number };
  expect(output.token).toMatch(/^test_/);
  expect(output.expiresAt).toBeGreaterThan(Date.now());
  expect(await devices.authenticate(output.token, ['api'])).toMatchObject({
    principal: { id: principalId, role: 'owner' },
    name: 'Backup',
    scopes: ['api'],
  });
});

it('reports callback completion only after local initialization succeeds', async () => {
  const { access, store } = await fixture();
  expect(
    JSON.parse(
      await executeAccessCommand(access, ['initialize'], {
        initialize: async () => {
          await store.transact((state) => {
            state.initializations.push('operator-test');
          });
          return { warnings: ['Retained orphan directory'] };
        },
      }),
    ),
  ).toEqual({ operation: 'initialize', warnings: ['Retained orphan directory'] });
  expect((await store.read()).initializations).toContain('operator-test');
});
