import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const directory = await mkdtemp(join(tmpdir(), 'sidedoor-artifact-'));
function run(command, args, cwd = directory) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 180_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} failed\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', directory], root));
  const artifact = packed[0]?.filename;
  assert.ok(artifact, 'npm pack must produce an artifact');
  const nativePacked = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', directory], join(root, '..', 'flock')),
  );
  const nativeArtifact = nativePacked[0]?.filename;
  assert.ok(nativeArtifact, 'npm pack must produce the native source artifact');
  assert.ok(
    !nativePacked[0].files.some((file) => file.path.startsWith('build/')),
    'native archive must not include local build output',
  );
  await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', [
    'install',
    '--no-audit',
    '--no-fund',
    join(directory, nativeArtifact),
    join(directory, artifact),
  ]);
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  for (const entry of Object.keys(manifest.exports)) {
    const specifier = `${manifest.name}/${entry.slice(2)}`;
    run(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1]);', specifier]);
    run(process.execPath, ['-e', 'require(process.argv[1]);', specifier]);
  }
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { DatabaseSync } from 'node:sqlite';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const api of [await import('thesidedoor-core/providers/availability'), require('thesidedoor-core/providers/availability')]) {
      const { sqlStateBackend } = await import('thesidedoor-core/storage/sql');
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE "SidedoorState" ("id" TEXT PRIMARY KEY, "revision" TEXT NOT NULL, "state" TEXT NOT NULL)');
        const database = { query: async (sql, values) => db.prepare(sql).all(...values) };
        const registry = new api.ProviderAvailability({ namespace: 'consumer', instanceId: 'installed', backend: id => sqlStateBackend(database, 'sqlite', id) });
        const account = registry.captureAccount({ provider: 'openai', origin: 'https://api.openai.com', credential: 'installed-key' });
        await registry.observeFailure(account, { status: 429, body: { error: { code: 'insufficient_quota' } } });
        await assert.rejects(registry.assertAvailable(account), { code: 'PROVIDER_CREDITS_EXHAUSTED' });
        const result = await registry.recheck(account, async () => 'validated result', async value => assert.equal(value, 'validated result'));
        assert.equal(result, 'validated result');
        assert.equal((await registry.status(account)).state, 'verified_available');
        const fish = { provider: 'fish', origin: 'https://api.fish.audio', credential: 'installed-fish-key' };
        const paid = registry.captureAccount({ ...fish, model: 'drama-3' });
        assert.equal(await registry.observeFailure(paid, { status: 402, body: { message: 'Insufficient API credit. API credit is managed independently from platform credit.' } }), true);
        const free = registry.captureAccount({ ...fish, model: 's2.1-pro-free' });
        await registry.assertAvailable(free);
        await registry.recheck(free, async () => 'free audio', async () => {});
        await assert.rejects(registry.assertAvailable(registry.captureAccount({ ...fish, model: 's2-pro' })), { code: 'PROVIDER_CREDITS_EXHAUSTED' });
      } finally { db.close(); }
    }
  `,
  ]);
  process.stdout.write('Installed ESM/CJS provider availability persists and verifies account state.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { randomUUID } from 'node:crypto';
    import { DatabaseSync } from 'node:sqlite';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const api of [await import('thesidedoor-core/storage'), require('thesidedoor-core/storage')]) {
      assert.equal(typeof api.writeSurvivorProjection, 'function');
      assert.equal(typeof api.storageRelocationSuccessorKey, 'function');
      assert.equal(typeof api.selectRelocationComponent, 'function');
      assert.equal(typeof api.validateStorageSurvivorPaths, 'function');
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE "SidedoorState" (id TEXT PRIMARY KEY, revision TEXT NOT NULL, state TEXT NOT NULL)');
        const executor = { query: async (sql, values) => db.prepare(sql).all(...values) };
        const transaction = async operation => {
          db.exec('BEGIN');
          try { const value = await operation(); db.exec('COMMIT'); return value; }
          catch (error) { db.exec('ROLLBACK'); throw error; }
        };
        const location = { kind: 'object', endpoint: 'https://storage.example', bucket: 'fixture' };
        const backend = api.prepareStorageBackend('app', {
          kind: 'object', location, binding: api.storageBackendBinding(location), publicUrl: 'https://media.example',
        });
        const scope = { subjectId: 'course:one', generation: 1 };
        const target = { backendId: backend.id, binding: backend.binding, key: 'worksheet.pdf' };
        const reference = api.prepareStorageReference({
          namespace: 'app', operationId: randomUUID(), reference: 'https://media.example/worksheet.pdf',
          target, scopes: [scope],
        });
        const registry = new api.StorageReferenceRegistry(executor, 'sqlite', 'app');
        const journal = new api.StorageCleanupJournal(executor, 'sqlite', 'app');
        const job = api.prepareStorageCleanup({ namespace: 'app', subjectId: 'class:one', generation: 2, retentionPolicy: 'job-id-snapshots-v1' });
        await transaction(async () => {
          await new api.StorageBackendRegistry(executor, 'sqlite', 'app').register(backend);
          await registry.replace({ consumer: 'class:one:worksheet', previousReference: null, next: reference });
          await journal.createJob(job);
        });
        const classifier = new api.StorageCleanupAttribution(executor, 'sqlite', 'app');
        await transaction(() => classifier.admitDelegatedAsset({
          jobId: job.id, epoch: job.epoch, subjectId: job.subjectId, generation: job.generation,
          originalScope: scope, consumer: 'class:one:worksheet', reference: reference.reference,
          verifyOwnership: async () => true, operationId: randomUUID(),
        }));
        const intent = api.prepareStorageWrite({ namespace: 'app', ...scope, target });
        await assert.rejects(transaction(() => new api.StorageWriteJournal(executor, 'sqlite', 'app').begin(intent, 1)), /target is retired/);
      } finally { db.close(); }
    }
  `,
  ]);
  process.stdout.write('Installed ESM/CJS delegated cleanup fences future writes.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const api of [await import('thesidedoor-core/providers/transport'), require('thesidedoor-core/providers/transport')]) {
      let awaitingRead;
      const reading = new Promise(resolve => { awaitingRead = resolve; });
      let canceled = false;
      const source = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('partial')); },
        pull() { awaitingRead(); },
        cancel() { canceled = true; },
      }, { highWaterMark: 0 });
      const consumed = [];
      const url = 'https://api.cartesia.ai/tts/bytes';
      const transport = api.createProviderTransport({
        rules: [{ method: 'POST', url }], admit: async () => {},
        implementation: async () => new Response(source, { status: 402 }),
      });
      const response = await transport.authenticatedFetch(url, { method: 'POST' }, {
        onDispatch() {}, onConsumed: value => consumed.push(value.status),
      });
      const reader = response.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), 'partial');
      const pending = reader.read();
      await reading;
      await reader.cancel();
      assert.equal((await pending).done, true);
      assert.equal(canceled, true);
      assert.deepEqual(consumed, []);
      assert.equal(source.locked, false);
      reader.releaseLock();
    }
  `,
  ]);
  process.stdout.write('Installed ESM/CJS transport leaves canceled partial responses unsettled.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const api of [await import('thesidedoor-core/ai/providers'), require('thesidedoor-core/ai/providers')]) {
      const selected = api.captureCompatibleModel({
        provider: 'consumer-server', label: 'Consumer server',
        endpoint: 'https://consumer.example/team/inference/', model: ' served:model ',
        apiKey: 'consumer-key',
        credentialBinding: { protocol: 'compatible', endpoint: 'https://consumer.example/team/inference' },
      });
      const registry = api.createSelectedApiRegistry(selected, {
        streaming: false, maxRetries: 0,
        fetch: async (url, init) => {
          assert.equal(String(url), 'https://consumer.example/team/inference/chat/completions');
          assert.equal(new Headers(init.headers).get('authorization'), 'Bearer consumer-key');
          assert.equal(JSON.parse(init.body).model, 'served:model');
          return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Installed answer' } }] });
        },
      });
      let answer = '';
      for await (const event of registry.generate({
        provider: selected.descriptor.id, model: selected.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Question' }] }],
      })) if (event.type === 'text') answer += event.text;
      assert.equal(answer, 'Installed answer');
      assert.throws(() => api.captureCompatibleApi({
        provider: 'consumer-server', label: 'Consumer server',
        endpoint: 'https://other.example/v1', apiKey: 'consumer-key',
        credentialBinding: { protocol: 'compatible', endpoint: selected.baseUrl },
      }), /different endpoint/);
    }
  `,
  ]);
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { FileStateStore } from 'thesidedoor-core/storage';
    import { AccessService, initialAccessState, accessStateSchema } from 'thesidedoor-core/access';
    const store = new FileStateStore({ path: './access.json', initial: initialAccessState, parse: value => accessStateSchema.parse(value) });
    const access = new AccessService({ store });
    const claim = await access.issueOperatorToken();
    const session = await access.claimOwner(claim, 'Owner', 'artifact verification password', 'individual');
    assert.equal((await access.authenticate(session, true)).principal.name, 'Owner');
  `,
  ]);
  process.stdout.write('Package exports and standalone access persistence passed.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const [cli, catalog] of [
      [await import('thesidedoor-core/runtime/cli'), await import('thesidedoor-core/ai/catalog')],
      [require('thesidedoor-core/runtime/cli'), require('thesidedoor-core/ai/catalog')],
    ]) {
      assert.equal(catalog.CLI_PROVIDERS.agy, 'agy');
      assert.ok(catalog.modelPresets('agy').some(model => model.id === 'gemini-4-neon-medium'));
      assert.ok(catalog.modelPresets('openai').some(model => model.id === 'gpt-6.3-astra'));
      assert.ok(catalog.modelPresets('claude-code').some(model => model.id === 'fable'));
      const decoder = new cli.AgyOutputDecoder();
      const events = [
        ...decoder.push(
          JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Installed agy' } }) + '\\n' +
          JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Installed agy', usage: { input_tokens: 12, cache_read_tokens: 4, output_tokens: 3, thinking_tokens: 1 } } }) + '\\n',
        ),
        ...decoder.finish(),
      ];
      assert.deepEqual(events, [
        { type: 'text', text: 'Installed agy' },
        { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 4, cacheWriteTokens: null, reasoningTokens: 1 } },
      ]);
    }
  `,
  ]);
  process.stdout.write('Installed ESM/CJS Antigravity CLI decoder and model catalogs passed.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    const source = \`
      const { localEncryptionKey } = require('thesidedoor-core/storage');
      const { createHash } = require('node:crypto');
      const { setTimeout: delay } = require('node:timers/promises');
      (async () => {
        for (let attempt = 0; attempt < 100; attempt++) {
          try {
            const key = localEncryptionKey('./concurrent.key', { create: true });
            process.stdout.write(createHash('sha256').update(key).digest('hex'));
            return;
          } catch (error) {
            if (error.code !== 'lock_busy') throw error;
            await delay(10);
          }
        }
        throw new Error('Key remained busy');
      })().catch(error => { console.error(error); process.exitCode = 1; });
    \`;
    const keys = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    })));
    assert.equal(new Set(keys).size, 1);
    assert.match(keys[0], /^[a-f0-9]{64}$/);
  `,
  ]);
  process.stdout.write('Concurrent processes retained one local encryption key.\n');
  run('mkfifo', ['fifo.key']);
  const fifo = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const assert = require('node:assert/strict');
    const { localEncryptionKey } = require('thesidedoor-core/storage');
    assert.throws(() => localEncryptionKey('./fifo.key', {create:false}), /regular 32-byte file/);
  `,
    ],
    { cwd: directory, encoding: 'utf8', timeout: 3000 },
  );
  assert.ifError(fifo.error);
  assert.equal(fifo.status, 0, fifo.stderr);
  process.stdout.write('Nonregular key files fail without blocking.\n');
  for (const format of ['esm', 'cjs']) {
    run(process.execPath, [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(process.cwd() + '/consumer.cjs');
      const load = ${JSON.stringify(format)} === 'cjs' ? async name => require(name) : async name => import(name);
      const usage = await load('thesidedoor-core/ai/usage');
      const otherUsage = ${JSON.stringify(format)} === 'cjs' ? await import('thesidedoor-core/ai/usage') : require('thesidedoor-core/ai/usage');
      const failure = new usage.IncompleteGenerationError('length', { inputTokens: 17, outputTokens: 4 });
      assert.equal(otherUsage.usageFromGenerationError(failure).inputTokens, 17);
      assert.equal(otherUsage.usageFromGenerationError(failure).outputTokens, 4);
      const { FileStateStore } = await load('thesidedoor-core/storage');
      const { AccessService, HouseholdProfileService, initialAccessState, accessStateSchema, hashPassword } = await load('thesidedoor-core/access');
      const { createAccessHandler } = await load('thesidedoor-core/access/http');
      const access = new AccessService({ store: new FileStateStore({ path: './${format}-http.json', initial: initialAccessState, parse: value => accessStateSchema.parse(value) }) });
      const handler = createAccessHandler({ access, origin: 'https://private.example', name: 'Artifact' });
      const post = (action, body, cookie = '') => handler(new Request('https://private.example/access/' + action, { method: 'POST', headers: { origin: 'https://private.example', 'content-type': 'application/json', cookie }, body: JSON.stringify(body) }), action);
      assert.equal((await handler(new Request('https://private.example/access/session'), 'session')).status, 401);
      const code = await access.issueOperatorToken();
      assert.equal((await post('claim', { token: code, name: 'Owner', password: 'short', mode: 'household' })).status, 400);
      const owner = await post('claim', { token: code, name: 'Owner', password: 'artifact owner password', mode: 'household' });
      assert.equal(owner.status, 200);
      const cookie = owner.headers.get('set-cookie');
      const ownerToken = cookie.split(';')[0].split('=')[1];
      const ownerId = (await access.store.read()).principals.find(principal => principal.role === 'owner').id;
      await new HouseholdProfileService(access).select(ownerToken, ownerId);
      const invitation = await post('issue-invitation', {}, cookie);
      assert.equal(invitation.status, 403);
      const admitted = await post('household', { password: 'artifact owner password' });
      assert.equal(admitted.status, 200);
      assert.equal((await post('issue-invitation', {}, admitted.headers.get('set-cookie'))).status, 403);
      let busy;
      await Promise.all(Array.from({ length: 5 }, async () => { try { await hashPassword('artifact concurrency password'); } catch (error) { busy = error; } }));
      assert.ok(busy);
      const unavailable = createAccessHandler({ access: new AccessService({ store: { read: async () => { throw busy; }, transact: async () => { throw busy; } } }), origin: 'https://private.example', name: 'Busy' });
      assert.equal((await unavailable(new Request('https://private.example/access/session'), 'session')).status, 429);
    `,
    ]);
  }
  process.stdout.write('ESM and CJS HTTP authorization and password errors passed.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { Worker } from 'node:worker_threads';
    import { once } from 'node:events';
    import { acquireFileLockSync } from 'thesidedoor-core/storage';
    const source = \`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const api = workerData.esm ? await import('thesidedoor-core/storage') : require('thesidedoor-core/storage');
        api.acquireFileLockSync(workerData.path, 'shared');
        parentPort.postMessage('locked');
        setInterval(() => {}, 1000);
      })().catch(error => { throw error; });
    \`;
    for (let iteration = 0; iteration < 4; iteration++) {
      const workers = [];
      try {
        const ready = [];
        for (let i = 0; i < 8; i++) {
          const worker = new Worker(source, { eval: true, execArgv: [], workerData: { esm: i % 2 === 0, path: './worker.guard' } });
          workers.push(worker);
          ready.push(once(worker, 'message'));
        }
        await Promise.all(ready);
        assert.throws(() => acquireFileLockSync('./worker.guard', 'exclusive'), { code: 'lock_busy' });
        await Promise.all(workers.slice(1).map(worker => worker.terminate()));
        assert.throws(() => acquireFileLockSync('./worker.guard', 'exclusive'), { code: 'lock_busy' });
        await workers[0].terminate();
        acquireFileLockSync('./worker.guard', 'exclusive')();
      } finally {
        await Promise.all(workers.map(worker => worker.terminate()));
      }
    }
  `,
  ]);
  process.stdout.write('Concurrent ESM/CJS worker locks and termination cleanup passed.\n');
  await rm(join(directory, 'node_modules', 'thesidedoor-flock'), { recursive: true, force: true });
  for (const specifier of ['storage', 'storage/sql', 'storage/optimistic', 'storage/instance']) {
    const name = `thesidedoor-core/${specifier}`;
    run(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1]);', name]);
    run(process.execPath, ['-e', 'require(process.argv[1]);', name]);
  }
  for (const esm of [true, false]) {
    run(process.execPath, [
      ...(esm ? ['--input-type=module'] : []),
      '-e',
      `${esm ? "import assert from 'node:assert/strict'; import { acquireFileLockSync } from 'thesidedoor-core/storage';" : "const assert = require('node:assert/strict'); const { acquireFileLockSync } = require('thesidedoor-core/storage');"}
       assert.throws(() => acquireFileLockSync('./missing-native.guard'), /Native file locking is unavailable/);`,
    ]);
  }
  process.stdout.write('Database storage imports work without optional native filesystem locking.\n');
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const api of [await import('thesidedoor-core/runtime/cli-bridge'), require('thesidedoor-core/runtime/cli-bridge')]) {
      assert.equal(api.CLI_BRIDGE_PROTOCOL_VERSION, 1);
      assert.deepEqual([...api.CLI_BRIDGE_PROVIDERS], ['claude-code', 'codex', 'agy']);
      assert.equal(api.parseCodexVersion('codex-cli 0.177.4')?.supportsDocumentHttp, true);
      assert.equal(api.resolveCliBridgeConfig({}), null);
    }
  `,
  ]);
  const bridgeHelp = run(join(directory, 'node_modules', '.bin', 'sidedoor-cli-bridge'), ['--help']);
  assert.match(bridgeHelp, /Usage: sidedoor-cli-bridge/);
  process.stdout.write('Installed ESM/CJS CLI bridge exports and sidedoor-cli-bridge bin passed.\n');
} finally {
  await rm(directory, { recursive: true, force: true });
}
