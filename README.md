# Sidedoor

Shared TypeScript infrastructure for open-source, self-hosted AI applications. Users bring their own provider access and operators keep control of the server, database, files, credentials, and telemetry.

[![npm: thesidedoor-core](https://img.shields.io/npm/v/thesidedoor-core?label=thesidedoor-core&logo=npm)](https://www.npmjs.com/package/thesidedoor-core)
[![npm: thesidedoor](https://img.shields.io/npm/v/thesidedoor?label=thesidedoor&logo=npm)](https://www.npmjs.com/package/thesidedoor)
[![npm: thesidedoor-flock](https://img.shields.io/npm/v/thesidedoor-flock?label=thesidedoor-flock&logo=npm)](https://www.npmjs.com/package/thesidedoor-flock)
[![CI](https://img.shields.io/github/actions/workflow/status/affromero/sidedoor/ci.yml?branch=main&label=CI)](https://github.com/affromero/sidedoor/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/affromero/sidedoor/codeql.yml?branch=main&label=CodeQL)](https://github.com/affromero/sidedoor/actions/workflows/codeql.yml)
[![Gitleaks](https://img.shields.io/github/actions/workflow/status/affromero/sidedoor/gitleaks.yml?branch=main&label=Gitleaks)](https://github.com/affromero/sidedoor/actions/workflows/gitleaks.yml)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MIT license](https://img.shields.io/github/license/affromero/sidedoor)](https://github.com/affromero/sidedoor/blob/main/LICENSE)

Sidedoor puts the backend pieces shared by self-hosted AI products in versioned npm packages. A provider addition, passkey fix, storage safety change, or telemetry update can ship once and reach each application through a dependency update.

It is an embedded library. There is no central Sidedoor service, hosted control plane, or required account. Applications retain their product behavior, prompts, authorization policy, database, and deployment.

## What it provides

| Area         | Included behavior                                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI providers | OpenAI, Anthropic, Google, OpenAI-compatible endpoints, Claude Code, Codex, and Antigravity (`agy`) subscriptions, model discovery, streaming, tools, usage, and cancellation |
| Credentials  | Encrypted, revisioned credentials per owner, explicit household sharing, validation tickets, endpoint binding, and lost-response reconciliation                               |
| Access       | Passwords, passkeys, sessions, recovery, invitations, profiles, device credentials, owner claim, and browser-safe HTTP schemas                                                |
| Storage      | Local filesystem, Cloudflare R2, generic S3, immutable references, backend migration, multipart cleanup, deletion journals, and recovery evidence                             |
| Work         | Transactional outbox records, durable execution journals, task loops, Redis capacity leases, local processes, SSH execution, and retained cleanup state                       |
| Operations   | Setup checks, notifications, private connectivity, QR codes, PWA helpers, local metrics, token accounting, and versioned pricing                                              |

## Architecture

```mermaid
flowchart TB
  User[User or household member]
  App[Application routes, UI, prompts, and policy]
  UI["thesidedoor: React access, connectivity, and PWA"]
  Core[thesidedoor-core]
  Access[Access and credentials]
  AI[Provider registry and admitted transports]
  Work[Outbox, execution, processes, and SSH]
  Storage[Storage references and cleanup]
  Observe[Local metrics and usage]
  DB[(Application database)]
  Files[(Local filesystem)]
  Objects[(R2 or S3)]
  Redis[(Redis)]
  Models[Configured AI providers or local runtimes]
  Flock["thesidedoor-flock: native file locking"]

  User --> App
  App --> UI
  App --> Core
  Core --> Access
  Core --> AI
  Core --> Work
  Core --> Storage
  Core --> Observe
  Access --> DB
  Work --> DB
  Work --> Redis
  Storage --> DB
  Storage --> Files
  Storage --> Objects
  Files --> Flock
  AI --> Models
```

The application authenticates and authorizes each operation. Sidedoor captures the selected provider, credential revision, storage destination, execution identity, and other evidence needed to finish or recover that operation safely.

```mermaid
sequenceDiagram
  actor User
  participant App as Application
  participant Tx as Serializable transaction
  participant SD as Sidedoor
  participant Provider as Selected provider

  User->>App: Start an AI operation
  App->>Tx: Check authority and capture configuration
  Tx-->>App: Provider, model, credential revision, execution ID
  App->>SD: Generate with captured inputs and AbortSignal
  SD->>App: Recheck admission
  SD->>Provider: Authenticated request
  Provider-->>SD: Event stream or explicit error
  SD-->>App: Normalized events and usage
  App->>Tx: Commit result and durable settlement
  Tx-->>App: Completed or recovery required
```

Read the [architecture guide](https://github.com/affromero/sidedoor/blob/main/docs/architecture.md) for authority boundaries, credential replacement, durable jobs, storage lifecycle, and telemetry rules.

## Packages

| Package                                                                | Install when you need                                                                         | Runtime                                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`thesidedoor-core`](https://www.npmjs.com/package/thesidedoor-core)   | AI, access, credentials, storage, jobs, notifications, setup, metrics, processes, or SSH      | Node.js 22 or later                                                          |
| [`thesidedoor`](https://www.npmjs.com/package/thesidedoor)             | React access UI, private connection guides, URL resolution, QR codes, sharing, or PWA helpers | React 18 or later for React exports                                          |
| [`thesidedoor-flock`](https://www.npmjs.com/package/thesidedoor-flock) | Native OS locking for file-backed state                                                       | Installed as an optional core dependency; native compiler toolchain required |

All packages use the same version. Install the parts your application imports:

```bash
npm install thesidedoor-core thesidedoor
```

## Start with an AI request

```ts
import { ProviderRegistry } from 'thesidedoor-core/ai';
import { apiProviders } from 'thesidedoor-core/ai/providers';

const registry = new ProviderRegistry({
  providers: apiProviders(),
  credentials: {
    async resolve(provider) {
      const credential = await loadAuthorizedCredential(provider);
      return { apiKey: credential.apiKey, baseUrl: credential.baseUrl };
    },
  },
});

for await (const event of registry.generate({
  provider: selectedProvider,
  model: selectedModel,
  messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  signal: request.signal,
})) {
  if (event.type === 'text') response.write(event.text);
}
```

The caller resolves credentials after authorization and keeps them on the server. The selected backend returns its own error if it fails. Applications make any alternative provider choice explicitly.

`thesidedoor-core/providers/availability` tracks confirmed credit exhaustion for
an authenticated provider account through an application-owned atomic state
backend. It shares the observation across modalities using the same credential,
provider, instance, and canonical billing origin. An explicit check runs one
operation and validates its result before clearing an exhausted state. Concurrent
failures remain blocked. See the [account availability contract](docs/provider-availability.md).
Pass Fish Audio's selected model so free access stays independent of paid API credits.

Run the complete [Node example](https://github.com/affromero/sidedoor/blob/main/examples/ai-text.mjs) against your provider:

```bash
SIDEDOOR_AI_PROVIDER=openai \
SIDEDOOR_AI_MODEL=gpt-5-mini \
SIDEDOOR_AI_API_KEY=... \
node examples/ai-text.mjs 'Explain why leaves change color.'
```

### Build provider settings

1. Use Sidedoor's provider catalog and the selected adapter's model list. Filter by the capabilities the feature actually needs. Offer a custom model ID when the provider supports it, and verify it through the same test as a listed model.
2. Make the transport explicit. Show API credential fields for API providers. Show installation and login status for supported CLI providers, which use the operator's subscription login. Use fixed application-owned commands and a restricted process environment.
3. Keep drafts separate from saved settings. Capture the selected endpoint and protocol before resolving credentials. Test the exact draft provider, endpoint, model and credential on the server. Use a representative request for the feature. A credential probe alone cannot verify model access, image input, or structured output.
4. Save only a currently tested selection. Invalidate the test when its inputs change. Leave settings intact on failure, keep secrets and raw provider errors out of browser responses, and test the save gate independently of the UI.

Papernook provides the model picker, explicit model test, and keyless CLI login patterns. Sotto captures the credential destination first and binds credentials to that endpoint and protocol. Use both patterns together when building a new integration.

Use `ProviderPicker` from `thesidedoor/react` with your app's provider descriptors and required capabilities. It offers compatible models, renders credential fields for API providers, and shows CLI setup guidance for keyless providers. It clears the model and credential draft when the provider changes.

[Watch the provider settings demo](docs/provider-settings-demo.gif).

Use `createProviderTestGate` from `thesidedoor-core/ai` on the server. After authorizing the request, resolve the draft's effective credentials and approved destination. Call `gate.test(scope, draft, probe, signal)` with a probe for the feature. A successful probe returns a receipt that the browser can send with Save. The receipt carries no credential values. Clear it in the UI when the draft changes.

Build the scope on the server from the app instance, authorized user, probe purpose and configuration revision. When saving, authorize again and resolve the draft and scope inside the write transaction. Call `gate.accepts(scope, draft, receipt)` before persisting and advance the revision after saving. The revision makes a receipt stale after the first successful write. Use a dedicated server secret of at least 32 bytes and share it only across replicas that accept the same receipts. The application still owns destination policy, probe rate limits, and CLI isolation.

### Use a local or custom compatible server

`captureCompatibleModel` captures a model, an explicit OpenAI-compatible endpoint,
and an optional key. The provider ID and model ID come from your application and
server. Ollama, vLLM, LM Studio, and compatible proxies use the same API.

```ts
import { captureCompatibleModel, createSelectedApiRegistry } from 'thesidedoor-core/ai/providers';

const credential = await loadAuthorizedCredential(selectedProvider);
const selected = captureCompatibleModel({
  provider: selectedProvider,
  label: 'My model server',
  endpoint: configuredEndpoint,
  model: configuredModel,
  apiKey: credential?.apiKey,
  credentialBinding: credential?.binding,
});
const registry = createSelectedApiRegistry(selected);
for await (const event of registry.generate({
  provider: selected.descriptor.id,
  model: selected.model,
  messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  signal: request.signal,
})) {
  if (event.type === 'text') response.write(event.text);
}
```

Supply the binding with every saved key. A different endpoint path or protocol
rejects that key before a request. New keys can be captured without a binding for
validation, then stored through the application's authorized credential flow.
`captureCompatibleApi` captures the same connection without requiring a model,
so configuration checks and credential probes can use it. Pass `requiresKey: true`
for probes of saved credentials; their descriptor transport stays `api`.

The helpers validate HTTP(S) URLs, preserve custom API paths, and trim model IDs.
They do not append `/v1`, read environment keys, or choose an alternative backend.
Only the SDK endpoint is normalized. Keep the reviewed configuration and stored
credential binding consistent in your application's transactions. A reachable
compatible server can produce an inconclusive credential result; reachability
alone does not verify a key.

Sotto uses these helpers behind its own settings and learning rules. Flight Finder
and Papernook can use the same API after upgrading Sidedoor and adding their own
configuration UI. The helpers have no dependency on those applications.

## Use Claude Code, Codex, or Antigravity subscriptions

Sidedoor treats Claude Code, Codex, and Antigravity (`agy`) as keyless CLI providers. They use the user's existing CLI subscription login instead of an API key. `thesidedoor-core/runtime/cli` decodes each command's structured output, returns answer text, rejects incomplete or conflicting terminal records, and reports the usage fields emitted by the CLI.

The application owns the process boundary, or delegates it to the shared host CLI bridge exported by `thesidedoor-core/runtime/cli-bridge` (and runnable on the host as `sidedoor-cli-bridge`). The host bridge keeps `claude`, `codex`, and `agy` executables and their OAuth logins strictly on the host, accepts only typed semantic requests over an authenticated Unix domain socket or loopback HTTP endpoint, builds locked-down read-only and no-MCP invocations, and returns normalized status, live model lists, quota usage with non-secret HMAC account bindings, and streaming NDJSON responses.

Codex runs without its shell, its tools for pictures, plugins, hooks and goals, without the apps connected to the ChatGPT account and without the skills of the host. Every request gets a home of its own that only links to `auth.json` and `installation_id`, so the `AGENTS.md`, the memories and the helper agents of the host user stay out of it. The sign-in has to be in that file, which is Codex's default, or in `CODEX_API_KEY`, and Windows has to allow symbolic links. Requests fail with an error when an update of Codex no longer knows one of the features that are switched off. A new tool that a later version switches on by default is not covered (checked with Codex 0.177.4). Some models still get tools that no switch covers, such as `apply_patch` or helper agents, and those stay inside Codex's read-only sandbox. That sandbox does not keep files of the host user from being read. When text of strangers reaches Codex, run the bridge as a user of its own that has no private files.

```ts
import {
  CliBridgeClient,
  resolveCliBridgeConfig,
  startCliBridgeServer,
} from 'thesidedoor-core/runtime/cli-bridge';

// Host side (or run `sidedoor-cli-bridge --socket /run/sidedoor/cli.sock --token-file ...`):
const server = await startCliBridgeServer({
  listen: { socketPath: '/run/sidedoor/cli.sock' },
  token: hostSecretToken,
});

// Container side:
const config = resolveCliBridgeConfig(process.env);
if (config) {
  const client = new CliBridgeClient(config);
  const reply = await client.exec({
    provider: 'agy',
    model: 'gemini-4-neon-high',
    prompt: 'Summarize the passage in one sentence.',
  });
}
```

For apps running directly on the host without a bridge process, `LocalCliExecutor` exposes the exact same locked-down status, model discovery, usage, and execution contract, while `thesidedoor-core/runtime/cli` continues to export the standalone decoders:

```ts
import { AgyOutputDecoder, ClaudeOutputDecoder, CodexOutputDecoder } from 'thesidedoor-core/runtime/cli';

const decoder =
  provider === 'codex'
    ? new CodexOutputDecoder()
    : provider === 'agy'
      ? new AgyOutputDecoder()
      : new ClaudeOutputDecoder();
for await (const chunk of commandStdout) {
  for (const event of decoder.push(chunk)) {
    if (event.type === 'text') response.write(event.text);
    if (event.type === 'usage') recordUsage(event.usage);
    if (event.type === 'failure') throw new Error(event.message);
  }
}
for (const event of decoder.finish()) {
  if (event.type === 'usage') recordUsage(event.usage);
}
```

The [CLI subscription contract tests](https://github.com/affromero/sidedoor/blob/main/packages/core/tests/runtime/process/cli-subscription-contract.test.ts) cover all three provider identities, the absence of API-key fields, answer extraction, terminal completion, and token accounting. Application integration tests remain responsible for their command arguments, credential mounts, refresh writeback, and SSH policy.

## Add password and passkey access

The core access service owns password verification, WebAuthn passkeys, sessions, recovery, invitations, profiles, and device credentials. Your application supplies the relying-party origin, HTTP mounting, storage transaction, and profile mapping.

```mermaid
flowchart LR
  Setup[Local server setup creates first Admin and shared password] --> Gate[One shared password]
  Gate --> Entry[Continue]
  Entry --> Save[Offer native passkey enrollment]
  Save --> Picker[Application profile picker]
  Entry --> Picker
  Save --> Later[Passkey sign-in on a later visit]
  Later --> Picker
  Picker --> Admin[First profile: Admin settings]
  Picker --> Member[Other profiles: personal content]
```

The server operator runs local `access setup` to create the first Admin profile and shared password before opening the app. Visitors enter that one password and select Continue. There is no account name to enter. `AccessForm` then offers an optional passkey through Apple Passwords or another WebAuthn manager, followed by the application's profile picker. A saved passkey opens the same picker on later visits.

Use `initialMode="household"` and `modes={["household"]}` for this shared-password flow. Set `copy.householdAccount` to your app name so password managers can label the saved credential without displaying a username field. The core access service's relying-party name also labels native passkey prompts. These options do not create separate user accounts.

Anyone admitted with the shared password or a passkey can choose Admin and change app settings. Choosing another profile removes that authority. Changing the shared password revokes shared sessions and passkeys. If the password is lost, the server operator runs local `access reset`; no recovery code is needed. Invitations cannot bypass the shared password.

Import `thesidedoor/styles.css` for the shared settings layout. Set `showRecoveryCodes={false}` and `copy.passwordManagerName` to your app name on `AccessSecurity`. Passkey enrollment and password changes have expandable explanations, while other signed-in browsers appear in a separate expandable list. Application classes supply colors and typography.

The [`access` modules](https://github.com/affromero/sidedoor/tree/main/packages/core/src/access) and [HTTP contract](https://github.com/affromero/sidedoor/blob/main/packages/core/src/access/transport/http.ts) show how to mount this flow. Public hosted apps that need separate account login can opt in with `allowPrincipalAccessInHousehold`.

Reuse one access service across requests. The HTTP handler allows 60 password sign-in attempts per minute per service. Pass a verified client address as the third argument to limit that address to 10 attempts per minute. Only trust forwarding headers that your proxy overwrites. In a 15-minute window, the shared password allows five failures per verified network and ten across the household. People on the same Wi-Fi can share a limit. Passkeys stay available. See [password login throttling](packages/core/README.md#password-login-throttling).

When an owner and a member use separate passwords on one form, configure [a household password pair](packages/core/README.md#one-form-for-two-passwords). Both passwords share the same limits and each person keeps their own role.

## Choose storage

Local filesystem storage is a production option alongside R2 and S3. Every backend uses the same ownership, migration, and deletion model.

```mermaid
flowchart LR
  Write[Authorized write intent] --> Registry[Immutable backend registration]
  Registry --> Local[(Persistent local volume)]
  Registry --> R2[(Cloudflare R2)]
  Registry --> S3[(Amazon S3 or compatible)]
  Local --> Reference[Owned application reference]
  R2 --> Reference
  S3 --> Reference
  Reference --> Migration[Verified migration]
  Reference --> Cleanup[Journaled deletion and absence check]
```

A backend change affects new writes. Existing references retain their recorded physical destination until a verified migration replaces them. See the [storage guide](https://github.com/affromero/sidedoor/blob/main/docs/storage.md).

## Add connection and install UI

```tsx
import 'thesidedoor/styles.css';
import { ConnectPanel } from 'thesidedoor/react';

export function ConnectPage() {
  return <ConnectPanel appName="My App" port="3000" />;
}
```

`ConnectPanel` renders a reachable URL, QR code, share controls, and home-screen instructions. It supports LAN, Tailscale, and an explicitly configured public endpoint. Importing Sidedoor does not create a tunnel or expose a port. See the [connectivity guide](https://github.com/affromero/sidedoor/blob/main/docs/connectivity.md) and [React example](https://github.com/affromero/sidedoor/blob/main/examples/react-usage.tsx).

## Metrics and privacy

Sidedoor records metrics through an explicit local sink. It starts no hosted exporter and sends no telemetry to the Sidedoor project. The event schema excludes prompt content, credentials, URLs, and raw exception messages. Applications choose identifiers, retention, persistence, and any export destination.

Token accounting records measured usage with a pricing version. Missing provider usage stays unknown. The library does not invent cost data.

## Integration map

| Goal                                                  | Reference                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand package and application boundaries         | [Architecture](https://github.com/affromero/sidedoor/blob/main/docs/architecture.md)                                                                                                                                                                                                                                                                      |
| Configure AI and add a provider                       | [Core package guide](https://github.com/affromero/sidedoor/blob/main/packages/core/README.md), [provider catalog](https://github.com/affromero/sidedoor/blob/main/packages/core/src/providers/catalog.ts)                                                                                                                                                 |
| Use Claude Code, Codex, or Antigravity subscriptions  | [CLI runtime](https://github.com/affromero/sidedoor/blob/main/packages/core/src/runtime/process/cli.ts), [Host CLI bridge](https://github.com/affromero/sidedoor/tree/main/packages/core/src/runtime/cli-bridge), [contract tests](https://github.com/affromero/sidedoor/blob/main/packages/core/tests/runtime/process/cli-subscription-contract.test.ts) |
| Mount passwords, passkeys, sessions, and recovery     | [Access modules](https://github.com/affromero/sidedoor/tree/main/packages/core/src/access), [HTTP schemas](https://github.com/affromero/sidedoor/blob/main/packages/core/src/access/transport/http.ts)                                                                                                                                                    |
| Store credentials per owner and share them explicitly | [Configuration modules](https://github.com/affromero/sidedoor/tree/main/packages/core/src/configuration)                                                                                                                                                                                                                                                  |
| Use local files, R2, or S3                            | [Storage guide](https://github.com/affromero/sidedoor/blob/main/docs/storage.md)                                                                                                                                                                                                                                                                          |
| Run durable jobs and bounded workers                  | [Runtime modules](https://github.com/affromero/sidedoor/tree/main/packages/core/src/runtime)                                                                                                                                                                                                                                                              |
| Add local metrics and token accounting                | [Observability modules](https://github.com/affromero/sidedoor/tree/main/packages/core/src/observability)                                                                                                                                                                                                                                                  |
| Add QR codes, private access, and PWA installation    | [Connectivity guide](https://github.com/affromero/sidedoor/blob/main/docs/connectivity.md)                                                                                                                                                                                                                                                                |
| Publish verified package archives                     | [Release operations](https://github.com/affromero/sidedoor/blob/main/docs/release.md)                                                                                                                                                                                                                                                                     |
| Report a vulnerability                                | [Security policy](https://github.com/affromero/sidedoor/security/policy)                                                                                                                                                                                                                                                                                  |
| Review shipped changes                                | [Changelog](https://github.com/affromero/sidedoor/blob/main/CHANGELOG.md)                                                                                                                                                                                                                                                                                 |

## Distribution

```mermaid
flowchart LR
  Change[Sidedoor change] --> CI[Node 20 and 22 CI, CodeQL, Gitleaks]
  CI --> Pack[Build exact npm archives]
  Pack --> Install[Clean install, ESM, CommonJS, native lock, and AI fixture checks]
  Install --> Publish[npm release with provenance]
  Publish --> Apps[Application dependency updates]
  Apps --> AppCI[Application tests, builds, migrations, and deployment checks]
```

Consumers use versioned npm dependencies rather than a Git submodule. Their lockfiles record the exact archive integrity. A consumer stays on its installed version until its operator upgrades it.

Release verification packs all three packages, serves those exact bytes through a temporary registry, installs them in a clean consumer, compiles the native locking dependency, checks ESM and CommonJS exports, exercises real file locking, and runs an AI request against a local fixture. The release workflow publishes the same retained archives in dependency order and verifies a fresh public install. See [release operations](https://github.com/affromero/sidedoor/blob/main/docs/release.md).

## Develop

Use Node.js 22 or later and a native compiler toolchain:

```bash
npm ci
npm run check
npm run format:check
npm run test:package-install
```

`npm run check` runs lint, strict type checks, unit and integration tests, release tests, and all package builds. The installed pre-commit hook rejects source files over 1,000 lines and new source files in directories that already contain 10 files.

Provider contributions must implement a working adapter for every declared capability. Include HTTP or process-boundary tests for success, rejection, timeouts, cancellation, and cleanup. Storage, access, credential, and execution changes must preserve authority and recovery evidence across lost responses.

## Used by

Sidedoor is the shared backend boundary for [Flight Finder](https://github.com/affromero/flight-finder), [Papernook](https://github.com/affromero/papernook), and [Sotto](https://github.com/affromero/Sotto). Their integration suites verify the package against flight search, document research, and language-learning workloads.

## Security and license

Report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/affromero/sidedoor/security/advisories/new) or follow the [security policy](https://github.com/affromero/sidedoor/security/policy). Do not open a public issue for a suspected vulnerability.

Sidedoor is available under the [MIT License](https://github.com/affromero/sidedoor/blob/main/LICENSE).

## Dead-code checks

The `Dead code` workflow runs on pull requests, main-branch pushes, and weekly.
It uses the pinned [shared maintenance action](https://github.com/affromero/repo-maintenance)
to reject new findings, stale reviewed exceptions, and scanner failures. Reports
are attached to each workflow run. Dependabot updates the shared action and Knip.

Keep runtime entry points in `knip.json`. Any retained finding in
`.maintenance-exceptions.json` needs an exact identity and a review reason.
