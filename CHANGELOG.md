# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0] - 2026-12-29

### Added

- Reuse Google AI Studio credentials for Gemini speech and transcription. Check direct Qwen speech keys against the Singapore model list without generating audio. Applications that exhaustively match `ServiceCredentialProtocol` should handle `qwen`. ([#160](https://github.com/affromero/sidedoor/issues/160))

## [0.8.3] - 2026-12-29

### Fixed

- Apply household and network limits to a single sign-in form for separate owner and member passwords. Set `householdPasswordPair` on the HTTP handler to use the form. Successful sign-ins preserve earlier failures.

## [0.8.2] - 2026-12-29

### Fixed

- Isolate each Codex bridge request from the host's configuration and disable shell access, apps, plugins and hooks. The bridge also drops the SSH agent socket from CLI environments.
- Keep answers that arrive after Codex reconnects and report errors when a run stops. ([#155](https://github.com/affromero/sidedoor/pull/155), closes [#154](https://github.com/affromero/sidedoor/issues/154))

### Changed

- Limit household password failures to five per verified network and ten across the household in a 15-minute window. Passkeys stay available.

## [0.8.1] - 2026-12-15

### Fixed

- Keep Codex connected until it returns the model list and subscription usage. This prevents empty model pickers and missing usage data when Codex replies asynchronously. ([a713875](https://github.com/affromero/sidedoor/commit/a713875af71cf1063e63cb4355ec7756fdb50b42))

## [0.8.0] - 2026-12-14

### Added

- Add the host CLI bridge (`thesidedoor-core/runtime/cli-bridge`) and `sidedoor-cli-bridge` binary so containerized apps can invoke host-installed `claude`, `codex`, and `agy` CLIs over a Unix domain socket or loopback HTTP with Bearer token auth, isolated execution directories, live model discovery, subscription usage inspection with HMAC account bindings, and streaming NDJSON responses. ([#140](https://github.com/affromero/sidedoor/pull/140), closes [#138](https://github.com/affromero/sidedoor/issues/138))

## [0.7.0] - 2026-12-13

### Added

- Support Antigravity CLI (`agy`) as a keyless subscription CLI provider with its current Gemini 4, Orchestrator, and Claude 5.5 models, token usage parsing (`cliTokenUsage('agy', ...)`), and `AgyOutputDecoder` (`thesidedoor-core/runtime/cli`). ([#135](https://github.com/affromero/sidedoor/pull/135), closes [#134](https://github.com/affromero/sidedoor/issues/134))
- Add GPT-6.3 Astra to OpenAI presets and OpenAI/Codex suggestions, update Claude Code presets to Claude 5.5 and Fable 5.2 (including `fable`), and expose current Claude and OpenAI models in shared provider descriptors. ([#135](https://github.com/affromero/sidedoor/pull/135), closes [#134](https://github.com/affromero/sidedoor/issues/134))

### Fixed

- Patch production and transitive dependency security advisories in `ws`, `cross-spawn`, and `minimatch`. ([#129](https://github.com/affromero/sidedoor/pull/129), closes [#128](https://github.com/affromero/sidedoor/issues/128); [#131](https://github.com/affromero/sidedoor/pull/131), closes [#130](https://github.com/affromero/sidedoor/issues/130); [#133](https://github.com/affromero/sidedoor/pull/133))

### Changed

- Update npm dependencies and GitHub Actions workflow pins. ([#126](https://github.com/affromero/sidedoor/pull/126), [#127](https://github.com/affromero/sidedoor/pull/127), [#132](https://github.com/affromero/sidedoor/pull/132), [#133](https://github.com/affromero/sidedoor/pull/133))

## [0.6.0] - 2026-11-26

### Added

- Share the provider and model picker across React apps, with capability filtering and credential fields for each transport. ([#123](https://github.com/affromero/sidedoor/pull/123))
- Issue short-lived receipts for tested provider settings. The server can verify the exact model, destination, and credentials before saving. ([#123](https://github.com/affromero/sidedoor/pull/123))

### Changed

- Update the OpenAI and Google SDKs and development tooling. ([#121](https://github.com/affromero/sidedoor/pull/121))

### Documentation

- Document the shared setup flow and how to integrate it into another project. ([#123](https://github.com/affromero/sidedoor/pull/123))

## [0.5.10] - 2026-11-22

### Added

- Add GPT-6.2 Sol, GPT-6.2 Astra, GPT-6.1 Terra and Claude Fable 5.2 to the model presets and document suggestions. ([#119](https://github.com/affromero/sidedoor/issues/119))

## [0.5.9] - 2026-11-22

### Fixed

- Restrict offline caching to public immutable assets and preserve other applications' caches during upgrades. Limit password login traffic before reading request bodies or accessing storage. ([#117](https://github.com/affromero/sidedoor/issues/117))
- Preserve cleanup ownership across shared storage relocations and confirmed transaction aborts. ([#109](https://github.com/affromero/sidedoor/pull/109), [#111](https://github.com/affromero/sidedoor/pull/111), [#113](https://github.com/affromero/sidedoor/pull/113))

### Changed

- Update dependencies and CI actions. ([#114](https://github.com/affromero/sidedoor/pull/114), [#115](https://github.com/affromero/sidedoor/pull/115), [#116](https://github.com/affromero/sidedoor/pull/116))

## [0.5.8] - 2026-11-08

### Fixed

- Protect delegated storage and job cleanup with ownership checks and target
  fencing that preserves shared files and rejects later writes.
  ([#106](https://github.com/affromero/sidedoor/pull/106), closes [#105](https://github.com/affromero/sidedoor/issues/105))

### Changed

- Update dependencies and development security tooling.
  ([#97](https://github.com/affromero/sidedoor/pull/97), [#99](https://github.com/affromero/sidedoor/pull/99), [#100](https://github.com/affromero/sidedoor/pull/100), [#101](https://github.com/affromero/sidedoor/pull/101), [#103](https://github.com/affromero/sidedoor/pull/103), [#104](https://github.com/affromero/sidedoor/pull/104))

## [0.5.7] - 2026-10-21

### Fixed

- Allow a scoped member session or device to delete its own household profile
  through an explicit transactional operation. Other profiles, protected owners
  and household management retain their authorization checks.
  ([#96](https://github.com/affromero/sidedoor/pull/96), closes [#95](https://github.com/affromero/sidedoor/issues/95))

## [0.5.6] - 2026-10-20

### Added

- Send original PDFs through the shared Anthropic, OpenAI Chat Completions,
  Responses and native Google transports. Document requests require vision
  capability and retain the selected provider and original bytes.
  ([#94](https://github.com/affromero/sidedoor/pull/94), closes [#93](https://github.com/affromero/sidedoor/issues/93))

## [0.5.5] - 2026-10-19

### Fixed

- Document suggestions and model presets include GPT-6.1 Sol, GPT-6 Astra,
  GPT-6 Sol, GPT-6 Luna, Claude Fable 5.1, and Claude Opus, Sonnet, and Haiku
  5.5. Existing extraction defaults and older selections remain available.
  ([#92](https://github.com/affromero/sidedoor/pull/92), closes [#91](https://github.com/affromero/sidedoor/issues/91))

### Changed

- Update package dependencies while preserving the Node 20 browser tooling,
  and update GitHub Actions pins.
  ([#86](https://github.com/affromero/sidedoor/pull/86), [#87](https://github.com/affromero/sidedoor/pull/87))

## [0.5.4] - 2026-10-16

### Fixed

- Recognize Fish Audio API credit exhaustion across paid models while keeping
  `s2.1-pro-free` available on the same key. Consumers can pass the selected model
  to `ProviderAvailability.captureAccount` to preserve independent credit access.
  ([#89](https://github.com/affromero/sidedoor/pull/89), closes [#88](https://github.com/affromero/sidedoor/issues/88))
- Recover omitted write-intent inventories during storage cleanup.
  ([`1d5bc25`](https://github.com/affromero/sidedoor/commit/1d5bc25))

## [0.5.3] - 2026-10-14

### Added

- Fish Audio speech credentials use an authenticated account voice listing for
  verification without generating audio. Paid API credit errors leave free-model
  access available.
  ([#85](https://github.com/affromero/sidedoor/pull/85), closes [#84](https://github.com/affromero/sidedoor/issues/84))
- Waiting cleanup jobs can recover exact inventories from settled writes for
  the same tombstoned subject and generation. Recovery validates backend
  bindings, preserves counters on replay, and completes pagination before
  executor startup.
  ([#85](https://github.com/affromero/sidedoor/pull/85))

### Changed

- Update compatible npm dependencies while retaining the Node 20 browser test
  toolchain.
  ([#80](https://github.com/affromero/sidedoor/pull/80))
- Update pinned CodeQL and repository maintenance actions.
  ([#81](https://github.com/affromero/sidedoor/pull/81))

## [0.5.2] - 2026-10-08

### Fixed

- Cancelling an incomplete provider response releases its reader without
  reporting the response as consumed. Pending reads cannot publish bytes or
  completion after cancellation.
  (Related to [#77](https://github.com/affromero/sidedoor/issues/77))

## [0.5.1] - 2026-10-08

### Added

- Provider account availability persists verified credit exhaustion across
  requests and restarts. Explicit checks clear it only after a validated
  operation, preserving concurrent failures. Applications keep authority over
  credentials, storage, and provider selection.
  ([#77](https://github.com/affromero/sidedoor/issues/77))

## [0.5.0] - 2026-10-01

### Added

- Applications can capture an explicit compatible endpoint, model, and optional
  key through the shared AI provider API. Saved credential bindings reject keys
  bound to another endpoint or protocol.
  ([#74](https://github.com/affromero/sidedoor/pull/74), closes [#73](https://github.com/affromero/sidedoor/issues/73))

### Changed

- Update the locked Undici version to 7.30.0.
  ([#74](https://github.com/affromero/sidedoor/pull/74))

## [0.4.1] - 2026-09-28

### Fixed

- Storage publication tolerates repeated Serializable transaction conflicts
  without repeating accepted external writes. Retry delay stays bounded,
  cancellation interrupts backoff, and final database errors remain intact.
  ([#70](https://github.com/affromero/sidedoor/pull/70), closes [#69](https://github.com/affromero/sidedoor/issues/69))

## [0.4.0] - 2026-09-27

### Added

- Applications can delegate bounded background work with durable revocation,
  request admission, replay protection, and explicit uncertain outcomes.
  ([#65](https://github.com/affromero/sidedoor/pull/65), closes [#60](https://github.com/affromero/sidedoor/issues/60))
- An optional Linux Docker runner contains executable agents and keeps provider
  credentials in a parent-owned broker. Existing local and SSH defaults remain.
  ([#65](https://github.com/affromero/sidedoor/pull/65), closes [#61](https://github.com/affromero/sidedoor/issues/61))
- Muse Spark Standard uses the existing provider configuration and compatible
  transport. Contributor training consent is never inferred.
  ([#65](https://github.com/affromero/sidedoor/pull/65), closes [#62](https://github.com/affromero/sidedoor/issues/62))

### Changed

- Remove unused exports and verify dead code and installed examples in CI.
  ([#64](https://github.com/affromero/sidedoor/pull/64))

## [0.3.4] - 2026-09-24

### Fixed

- Reloading shared-password entry resumes an existing session and continues to
  the app's profile routing. ([#57](https://github.com/affromero/sidedoor/pull/57))
- Successful passkey creation or sign-in stops repeated setup offers in that
  browser. New browsers can still enroll, and removing all passkeys restores
  the offer. Cancelling a prompt or blocking browser storage preserves access.
  ([#57](https://github.com/affromero/sidedoor/pull/57), closes [#56](https://github.com/affromero/sidedoor/issues/56))

## [0.3.3] - 2026-09-24

### Fixed

- Shared-password entry displays only Password and Continue. An invisible app
  label identifies the credential to browser password managers. ([#55](https://github.com/affromero/sidedoor/pull/55))
- Native passkey prompts use the application name. ([#55](https://github.com/affromero/sidedoor/pull/55))
- App access settings group passkeys, password changes, and signed-in browsers
  with explanations and expandable controls. Manual passkey setup no longer
  requires a name. Cancelling enrollment still lets visitors choose a profile. ([#55](https://github.com/affromero/sidedoor/pull/55), closes [#54](https://github.com/affromero/sidedoor/issues/54))
- Package checks reject invalid workspace dependency resolutions. ([#55](https://github.com/affromero/sidedoor/pull/55))

### Changed

- Update the Anthropic and Google provider SDKs and the native build dependency
  while retaining Node 20 support for the React package. ([#52](https://github.com/affromero/sidedoor/pull/52))
- Update the CodeQL workflow. ([#53](https://github.com/affromero/sidedoor/pull/53))

## [0.3.2] - 2026-09-23

### Changed

- Shared access forms explain when to enter a household, claim an instance, or
  recover access.
- Household password forms identify the shared account as "Household" so
  browser password managers have a stable name to save.

## [0.3.1] - 2026-09-23

### Fixed

- Devices paired to a selected household Admin profile can receive delegated
  owner scopes. The scopes are checked again whenever a device is used and
  disappear if that profile no longer has Admin authority.

## [0.3.0] - 2026-09-22

### Added

- Household passkeys that replace the shared password on later visits and keep
  the application's profile picker and owner permissions separate.
- A skippable native passkey offer after household password entry, household
  passkey sign-in, and owner controls to list or remove household passkeys.

### Security

- Household enrollment requires a recent, single-use password-entry grant.
  Password resets and access-mode changes revoke household passkeys.

## [0.2.0] - 2026-09-20

### Added

- Shared AI provider registry and transports for OpenAI, Anthropic, Google,
  OpenAI-compatible endpoints, local processes, and remote execution.
- Passwords, WebAuthn passkeys, sessions, recovery, invitations, profiles,
  household credential sharing, and device access.
- Local filesystem, Cloudflare R2, and generic S3 storage with immutable
  references, verified migration, cleanup journals, and recovery evidence.
- Transactional outbox work, execution journals, Redis capacity leases,
  notifications, setup checks, local metrics, and token accounting.
- Clean archive installation checks for ESM, CommonJS, native file locking,
  React exports, AI streaming, credential rejection, and cancellation.

### Changed

- All packages now release in version lockstep from one verified artifact set.
- Updated supported AI and WebAuthn SDKs while retaining the Node 20 UI test
  matrix and Node 22 server runtime.
- Expanded the README with architecture diagrams, integration guides, package
  badges, application references, and release details.

## [0.1.0] - 2026-06-11

Initial release. The private side door to your self hosted apps, extracted from
the connect flow in [Flight Finder](https://github.com/affromero/flight-finder).

### Added

- **`thesidedoor/react`.** `<ConnectPanel>` (the reach URL, a QR with an optional
  centre logo, a share sheet, and the add to home screen steps) and `<ReachGuide>`,
  a private first reach setup that lists same WiFi and Tailscale before fencing off
  the public options (Cloudflare, your own domain) behind a clear warning. Also
  `<QrCode>`, `<ShareButtons>`, `useInstallPrompt`, and `clientReachUrl`.
- **`thesidedoor/server`.** `resolveReachUrl`, a framework agnostic helper that
  honours `x-forwarded-*` headers, and `isPrivateReachUrl`.
- **`thesidedoor/pwa`.** `buildManifest`, `registerServiceWorker`, and a shipped
  network first service worker that never caches the HTML shell, so installing
  never serves a stale page after a redeploy.
- **`thesidedoor/install`.** A sourceable, consent first reach menu for a docker
  compose installer that exposes nothing by default.
- Themeable through `--sd-*` custom properties. React is an optional peer
  dependency, so the server, pwa, and install entry points carry no React. Built
  to ESM, CJS, and types.

[0.1.0]: https://github.com/affromero/sidedoor/releases/tag/v0.1.0
[0.5.1]: https://github.com/affromero/sidedoor/releases/tag/v0.5.1
[0.5.2]: https://github.com/affromero/sidedoor/releases/tag/v0.5.2
[0.2.0]: https://github.com/affromero/sidedoor/releases/tag/v0.2.0
[0.3.0]: https://github.com/affromero/sidedoor/releases/tag/v0.3.0
[0.3.1]: https://github.com/affromero/sidedoor/releases/tag/v0.3.1
[0.3.2]: https://github.com/affromero/sidedoor/releases/tag/v0.3.2
[0.3.4]: https://github.com/affromero/sidedoor/releases/tag/v0.3.4
[0.3.3]: https://github.com/affromero/sidedoor/releases/tag/v0.3.3
