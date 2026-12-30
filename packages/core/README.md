# Sidedoor core

Server modules for applications that use user-configured AI providers and self-hosted infrastructure. Requires Node 22 or later. React is provided separately by `thesidedoor`.

This package is Sidedoor's shared backend. Follow the [repository verification guide](https://github.com/affromero/sidedoor#verification) to validate the current source. Public package availability depends on the latest completed release.

## Password login throttling

Create one access service at application startup and reuse it across requests. Its HTTP handler shares a budget of 60 password sign-in attempts per minute across account and household login. Supplying a trusted client address adds a limit of 10 attempts per minute for that address. Excess requests receive HTTP 429 with a `Retry-After` header in seconds.

```ts
import { createAccessHandler } from 'thesidedoor-core/access/http';

const handle = createAccessHandler({ access, origin, name: 'Private app' });

// In a direct Node HTTP adapter, incoming is the socket-backed IncomingMessage.
return handle(request, action, incoming.socket.remoteAddress);
```

Behind a reverse proxy, the socket address identifies the proxy. Supply the original client address only when your adapter verifies the proxy and the proxy overwrites client-supplied forwarding headers. Otherwise omit the third argument and apply per-client throttling at ingress. Each service instance has its own budget. Use a shared ingress limit across replicas.

The access store also tracks password failures in fixed 15-minute windows. An individual account allows ten failures per normalized name. The household password allows ten across all addresses. A verified IPv4 address or IPv6 /64 can use up to five of those ten. Devices behind the same router can share this limit. An IPv4 address and its IPv4-mapped IPv6 form share one allowance.

Without a verified IP address, only the household total applies to these attempts. The handler never takes a network identity from request headers. When calling `enterHousehold` directly, pass the verified address as the fourth argument. The store keeps a digest of the network with a new salt for each window. It never stores the address in the failure record.

Each password check reserves a place before verification. Success releases only that place. Earlier failures still count. At the limit, household password sign-in returns HTTP 429 with the remaining time in `Retry-After`. Passkeys stay available. Changing the household password resets its limits.

Drain older writers before upgrading a shared store. Existing failures still count toward the household total until expiry. Older versions can discard the new per-network counts when writing state.

### One form for two passwords

For a household with separate owner and member passwords, enable `allowPrincipalAccessInHousehold` on the service and configure both IDs on the server. Leave the shared household password unset.

```ts
const handle = createAccessHandler({
  access,
  origin,
  name: 'Private app',
  householdPasswordPair: { ownerId, memberId },
});
```

Send the password and an optional device name to `login`. The handler ignores any name or ID in the request. It checks both passwords and opens a session for the matching person. If both passwords match, sign-in fails. The two passwords share the household and network limits. A separate lock on one person's account blocks only that person. Passkeys keep working independently.

If the old form called `reserveAttempt`, set `previousAttemptScope` on the pair to that form's original scope. Its failures count toward the household limit until their original expiry. Drain old writers before switching. Without a pair, `login` still requires a name.

## AI

```ts
import { ProviderRegistry } from 'thesidedoor-core/ai';
import { apiProviders } from 'thesidedoor-core/ai/providers';

const registry = new ProviderRegistry({
  providers: apiProviders(),
  credentials: {
    async resolve(provider) {
      if (provider !== 'openai') throw new Error('Provider is not configured');
      return { apiKey: configuredKey };
    },
  },
});

for await (const event of registry.generate({
  provider: 'openai',
  model: configuredModel,
  messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  signal: requestSignal,
})) {
  if (event.type === 'text') writeText(event.text);
}
```

`configuredKey`, `configuredModel`, `prompt`, `requestSignal` and `writeText` are application inputs. Resolve credentials only after authorizing the request. Keep credentials server-side. The [runnable example](https://github.com/affromero/sidedoor/blob/main/examples/ai-text.mjs) includes the process lifecycle.

For a new provider, implement `ProviderAdapter` and register it with `ProviderRegistry`. Declare actual capabilities, implement readiness and model discovery, and emit the common generation events. Add catalog metadata when the provider needs to appear in shared credential forms. Test the transport against an HTTP or process boundary, including cancellation and errors.

### Speech credentials

Use `providerCredentials` from `thesidedoor-core/providers/catalog` to build the key form. Google uses one AI Studio key for `text`, `speech` and `transcription`. For direct Qwen speech, select `qwen` and use a [Singapore API key](https://www.alibabacloud.com/help/en/model-studio/singapore-regional-access-information).

On the server, call `providerServiceProtocol` from `thesidedoor-core/providers/service-validation` with the same provider and modality. Pass that protocol, the origin selected for generation and the authorized credentials to `validateServiceCredentials`. Qwen accepts only `https://dashscope-intl.aliyuncs.com`. The check requests one page of the [model list](https://www.alibabacloud.com/help/en/model-studio/list-models) without sending any text or audio.

A valid result verifies authentication. Test the selected model and voice separately before saving a speech configuration. Applications supply their own speech clients.

## Modules

| Import                                                                  | Responsibility                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------ |
| `/ai`, `/ai/providers`, `/providers/catalog`                            | Generation, adapters, capabilities and credential metadata   |
| `/access`, `/access/http`, `/access/browser`                            | Accounts, sessions, passkeys, recovery and HTTP protocol     |
| `/configuration`                                                        | Encrypted instance configuration                             |
| `/configuration/owned-credentials`, `/configuration/credential-sharing` | Revisioned owner credentials and explicit sharing            |
| `/storage`, `/storage/sql`                                              | File/SQL persistence and transaction adapters                |
| `/runtime/process`, `/runtime/cli`, `/runtime/ssh`                      | Local and remote execution                                   |
| `/runtime/outbox`, `/runtime/task-loop`                                 | Durable work reconciliation and worker loops                 |
| `/runtime/semaphore`                                                    | Redis capacity leases with exact token ownership             |
| `/observability`, `/observability/store`, `/ai/usage`                   | Explicit metric collection, persistence and token accounting |
| `/setup`, `/notifications`                                              | Setup state and notification delivery primitives             |

See the [architecture guide](https://github.com/affromero/sidedoor/blob/main/docs/architecture.md) before integrating persistence, credentials or access. The caller owns authorization and the Serializable transaction that applies related state changes. Shared persistence methods do not grant authority by themselves.

`HouseholdProfileManagement.prepareRemoveSelf(id, epoch, confirmed)` permits an
authenticated principal-bound session or scoped device to delete its own member
profile. Apply it in the same transaction as application data deletion and
durable storage-cleanup admission. It revalidates credentials, scopes and the
profile epoch when applied, preserves protected owners and minimum profile
counts, and revokes the removed profile's associated access. Household
management, creation and updates retain their existing authorization rules.

`retrySerializableTransaction` retries recognized serialization conflicts and deadlocks
with ten fresh transactions and exponential equal jitter. Total backoff is bounded
at 2,130 ms, excluding transaction execution. Cancellation interrupts the wait;
exhaustion preserves the final database error. Keep external writes outside the
callback so retrying publication cannot upload or send again.

`runJobExecution()` from `/runtime/outbox` owns durable execution admission,
optional temporary workspaces, and cleanup receipts. Supply a fresh Serializable
transaction adapter, the executor instance UUID, authority validation, and an
existing trusted workspace root with its location UUID. Work starts only after
the workspace identity is recorded. Lost commit responses are reconciled against
the exact execution without replaying the work. Await all owned I/O or call
`markCleanupUnconfirmed()` when its outcome remains uncertain. Uncertainty raises
`JobExecutionCleanupError`, retains workspace evidence, and blocks settlement.
Already committed application results remain committed.

Workspace recovery requires independent proof that the exact executor and its
I/O have stopped. Read the current journal record before choosing recovery for
an unattached creation intent or removal using its recorded directory identity.
A missing directory, an expired queue lease, or a worker failure does not supply
termination proof. `openExecutionLocation(root, { create: true })` initializes a
new private location with an inode-bound marker; later calls verify that identity.
Existing roots with missing or invalid markers require operator repair. Opening
without `create` never recreates a missing location. Operator termination
verification remains an integration requirement; the filesystem helpers do not
provide it.

`copyOwnedReadableToFile()` from `/storage` copies an acquired Node stream to an
exclusive destination and waits for source and destination closure. Supply the
actual transport stream through `openSource`; late acquisitions retain cleanup
continuations after cancellation. Failed copies leave partial files in the
caller's workspace. Node stream errors can combine read and destruction failures,
so ambiguous errors raise `StorageReadCleanupError` and keep execution cleanup
unresolved. A transport with stronger release evidence can implement
`OwnedByteReader` and use `copyOwnedBytesToFile()` directly. Stream diagnostics
retain at most eight errors plus a count.

`RedisSemaphoreLease` supplies advisory capacity limits through a caller-owned Redis
`eval` connection. Commands must execute in order without replay after release.
Acquisition retries reuse the same token, and release removes only that token.
Each token belongs to one logical execution and one handle; never share it or reuse
it for later work. After connection loss, confirm the original session is drained
before issuing recovery commands on another connection.
`waitForSemaphore` owns cancellation during acquisition and waiting; unconfirmed
release raises `SemaphoreCleanupError`, which retains the parent execution guard.
Lease expiry allows advisory capacity reuse. It does not prove provider completion;
durable provider outcomes still need independent execution and settlement evidence.

`runStorageProbe()` raises `StorageProbeCleanupError` when upload or cleanup
ownership remains unresolved. The error retains the cleanup job ID and original
causes. Shared job execution recognizes it and preserves the owning workspace.
After a lost settlement response, the probe reads its exact execution receipt
before reporting uncertainty. Fully confirmed cleanup followed by revoked
authority still reports the authority failure.

`runStorageCleanup()` and `cleanupStorageProbe()` fence each exact target before
deletion. Authorization verifies the pending ticket, active execution, owning
tombstone, registered references and write intents in one Serializable transaction.
The caller must retain its backend lock through dispatch and settlement. All
writers and cleanup workers for a physical target must use the same database and
canonical backend binding; reconcile legacy references and drain older workers
before enabling this protocol. Uncertain writes and stopped-writer evidence that
does not prove remote completion remain blocked. A lost delete response remains
unconfirmed until the previous operation is proven settled.

Owned byte copies, Node readable copies and local reader copies return
`{ sha256, bytes }` after all bytes are written and handles are confirmed closed.
The digest covers detached source chunks. It proves copied content, not `fsync`
durability. Cancellation during closure rejects the copy instead of returning proof.

For verified migrations, supply `writeReferenceSet.verifyArtifact`. The captured
callback runs after each confirmed upload and before publication, outside database
retries. It receives the immutable operation identity, reference, target and backend
descriptor as detached values. Independently read back the destination and compare
its content evidence with the source copy. A failed verification retains the upload
as unreferenced, leaves later uploads unstarted and preserves cleanup errors.

`writeReferenceSet` owns every distinct input stream from entry and confirms their
closure concurrently before returning. A close failure after publication leaves
the committed references intact and reports cleanup uncertainty to the execution
lifecycle. Streams must emit `close` after destruction; `emitClose: false` cannot
provide that confirmation and times out conservatively.

`StorageRelocationRegistry` preserves explicit file-migration provenance without
changing sealed job results. The copy orchestrator must hash source bytes, upload
to an immutable destination, and independently read back and hash the destination.
Record matching hashes and byte counts in the same Serializable transaction as
reference replacement and application URL updates. The registry checks exact
consumer transfers, retirement evidence and preserved ownership scopes. Supplied
readback evidence is trusted application testimony; the registry does not perform
the copy itself.

`resolve()` follows only recorded relocation edges for the requested consumer.
It rejects ordinary regeneration gaps and erased scopes. Supply an explicit
`maxHops` and an optional cancellation signal; exceeding the limit rejects proof.
An unchanged asset returns `content: null`. `listForSubject()` discovers retained
receipts in pages of 100, including after tombstoning or asset metadata removal.
`eraseForSubject()` requires the exact preparing cleanup job, tombstone, generation,
epoch and snapshot retention policy. In the caller's Serializable transaction it
retains both endpoint dependencies in immutable cleanup manifests, then removes a
bounded page of receipts and their scope indexes. Missing asset attribution stays
explicitly unresolved. The cleanup resolver must handle these dependencies before
freezing discovery. An opaque allocation marker prevents erased operation reuse.
Historical aliases and source objects must remain available while jobs depend on them.

`verifySuccessorInventory()` compares every receipt consumer with the paginated
successor inventory in the caller's Serializable transaction. It rejects missing,
orphaned and mismatched successors, and requires an explicit entry limit. This
comparison does not establish application ownership or copy provenance.
`selectRelocationComponent()` selects connected receipt endpoints from complete
inventories and reports related outside records, missing evidence and unresolved
references for the application to classify. Its entry and data limits bound the
supplied snapshot. It cannot detect omitted inventory pages or authorize changes.

`writeSurvivorProjection()` rewrites a complete, independently verified shared
history under the exact preparing cleanup jobs and tombstones. Its application
verifier must read authoritative ownership, associations, copy provenance,
replacement boundaries and later-erasure evidence in the same transaction. It
must prove each removal belongs to an authorized scope and that the original
copy jobs are settled and drained. Original claims cannot be replayed after
projection. Validation rejects more than one million total path visits. Roll back
the entire transaction on any failure. Empty records need
separate coordinated erasure. Upgrade all readers before using this operation.

Projected relocation receipts use schema version 2. Upgrade all relocation readers
and cleanup workers, and drain older transactions before writing them. Older
clients reject version 2. To erase a projected receipt, `eraseForSubject()`
requires an application callback that verifies every consumer, downstream
lineage and owning scope against authoritative records in the same Serializable
transaction. It also rejects receipts whose endpoint assets retain a listed
consumer or whose known endpoints lack the cleanup subject's scope. The callback
must verify authority over the physical targets and all of their owners. The
endpoint check does not replace the application's downstream verification. All
writers that create references or lineage dependencies must
check the owning scopes' tombstones in their transaction and validate the
referenced evidence. `StorageReferenceRegistry.replaceMany()` rejects tombstoned
scopes in both the new and any attributed previous references. Roll back the
entire transaction if any verification or write fails.

`StorageCleanupAttribution.inspectPage()` classifies persisted manifest entries
under the exact preparing job and tombstone. It validates canonical asset,
retirement and relocation attribution against the historical backend, including
after asset metadata removal. Missing attribution, unsupported raw entries and
registered consumers remain unresolved. Its proposed targets do not authorize
deletion; collector coverage, write drainage and execution ownership still apply.

`/providers/transport` supplies `createProviderTransport()` for authenticated HTTP. Capture explicit destination and method rules, then provide an `admit` callback that rechecks the request or job authority and the selected credential revision. Inject `authenticatedFetch` into the provider or SDK so each HTTP attempt passes admission, including retries and polling. Generation destinations need their own rules; a credential-validation endpoint does not authorize generation URLs. Keep unauthenticated output downloads separate. The transport rejects redirects, combines cancellation signals and bounds failed-body cleanup to one second. Admission callbacks must check their signal before committing side effects.

Use `OwnedCredentials.resolve()` for execution. An authorized settings editor can use `readForEdit(target, expectedRevision)` to repair a disabled credential. That read requires the exact displayed revision and leaves availability unchanged. Keep its values server-side and publish edits through the validated replacement flow.

`createMediaTransport()` from `/providers/transport` downloads reference audio and generated media as bounded bytes. Supply `maxBytes`, `timeoutMs`, and an `admit` callback that checks both destination policy and the original execution authority on every redirect hop. Call `downloadMedia(url, { signal })`; it sends GET requests without credentials or caller-supplied headers, preserves signed query strings, and follows at most 20 redirects. Media admission should validate saved credential metadata without recording provider usage. The downloader bounds actual streamed bytes, includes body reads in its deadline, and cancels discarded bodies. Provider credentials belong only on the separate authenticated transport.

`/configuration/credential-client` provides browser-safe edit schemas, immutable drafts and lost-response reconciliation. Prepare from the displayed owner, scope and revision. Confirming an unverified save reuses that draft. Reconciliation checks a fresh authenticated snapshot and never resubmits a mutation. A confirmed write can now be disabled, so inspect the returned key's availability. Applications supply HTTP transport and authorization.

`ProcessRunner.streamBytes()` returns owned `Uint8Array` chunks from stdout and
stderr through the same process lifecycle as text execution. Use it for decoded
audio and other binary output. `maxBufferedBytes` controls the queue high-water
mark; pipe chunks and Node stream buffers add bounded overhead. Slow consumers
pause both pipes. Set `maxOutputBytes: null` explicitly when cumulative output
must be unlimited, and consume chunks without retaining the full result. Text
execution keeps its existing buffering behavior and output limits. Cancellation terminates the process
group independently of consumer progress and reports unconfirmed cleanup.
