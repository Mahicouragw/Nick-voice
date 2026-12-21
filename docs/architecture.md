# Nick Voice: architecture and implementation plan

> Historical design/roadmap. The current scaffold supports a narrower feature set; see [README](../README.md) and [build and release](build-and-release.md) for implemented behavior and limitations. References below to `reference/` describe the original sample and are superseded by `app/`.

## Boundaries and reference

The requested SkyDrive-style workflow is a conceptual reference only; no proprietary internals were inspected. This design does not promise to control every app: Android, device policy, app UI, Play policy, user permissions and OEM restrictions limit automation. UI automation is opt-in, visible, user-directed and must never bypass authentication, consent, secure windows or platform protections.

```text
 Push-to-talk / optional eligible wake trigger / text
                │
       Audio focus + VAD ── barge-in ──> stop TTS + cancel task
                │
   streaming STT (te-IN, en-IN, code-switching)
                │ partials (display only), final transcript
                ▼
 Consent/redaction ─> locale + context ─> planner (local rules / LLM)
                                            │ untrusted structured plan
                                            ▼
                   schema validation + risk policy + confirmation
                                            │
                 serialized, cancellable task graph executor
                  ┌──────────┬──────────────┼───────────────┐
                  ▼          ▼              ▼               ▼
              intents   accessibility   clipboard/SAF    workflow
                  └──────────┴──────────────┴───────────────┘
                                            │
                        observed outcomes / bounded retries
                                            ▼
              visual status + concise TTS + Stop / conditional Undo

 Update panel ─> trusted metadata ─> private cache ─> hash + signer + package
              ─> explicit user consent ─> Android package installer
```

## Modules and contracts

* `app`: Compose navigation, consent and accessible status, lifecycle, settings, update UI. Use a foreground activity for microphone/clipboard/UI actions.
* `voice`: AudioRecord/recognition adapter, VAD and TTS. Use Android SpeechRecognizer when its installed service supports the desired language and streaming partials; availability, network requirements, code-switching and recognition quality vary. Offer a separately consented streaming provider or on-device model and text fallback. Never assume te-IN + en-IN implies Tenglish support. Benchmark representative mixed-language and noisy samples; let users correct transcripts. Avoid audio uploads without explicit disclosure. Barge-in requires a tested full-duplex audio-focus/echo-cancellation strategy; otherwise provide a physical Stop button. A custom always-listening wake word requires a compliant foreground service, visible notification, battery budget and user control; Android background microphone and foreground-service start restrictions often prohibit starting it from the background. No covert listener.
* `planner`: deterministic intents first; optional LLM tool calls constrained to a versioned typed schema. The model's text, screen content, clipboard, documents and tool results are untrusted; none may change policy or grant permissions. Minimize/redact screen text before any remote request; explicitly disclose and obtain consent for external processing. Context is task-scoped, encrypted only where appropriate, retention-limited, revocable, and excludes passwords, authentication codes and secure content. Never use persistent memory by default.
* `policy`: validate step count, arguments, package/domain scope and per-action permissions. Confirm at execution time for irreversible actions, sending/sharing, purchases, deletion, external navigation and sensitive data access. Confirmation describes actual target and data and is invalidated if they change. Treat confirmation as a capability scoped to a single step, not a blanket authorization. No silent recovery of permissions.
* `execution`: serial task graph, cancellation, deadlines, bounded retry and postcondition checks. Persist only an explicit, non-sensitive checkpoint; after process death mark in-flight action **unknown**, do not replay non-idempotent actions, and request user reconciliation. Stop cancels audio, pending actions and retries; it cannot retract an action already sent to another app. Undo is offered only for a recorded, verifiable inverse (e.g. app-owned draft snapshot); otherwise clearly say unavailable. Never label an intent launch or node action as a completed user goal without verification.
* `android-tools`: scoped AccessibilityService, intent/deep-link routing, Android sharesheet, Storage Access Framework (SAF) and clipboard. Query only packages required using `<queries>`; user-selected apps should come from a system chooser where possible. Do not use broad package visibility without a justified policy basis. Accessibility must be enabled by the user in system settings and disclosed per distribution policy; never programmatically enable it. Respect TalkBack: never steal accessibility focus, change service configuration dynamically, dispatch gestures indiscriminately or retain stale nodes. UI element selection should combine app, view ID, role and text with ambiguity checks; re-query after every transition. Fail closed on password fields, secure windows, uncertain targets and unsupported editors.
* `updater`: isolated release metadata client, verified private-cache downloader, user-initiated platform installer and cleanup. Updater is optional and intended for private/enterprise distribution; Google Play distribution must comply with Play update and package-install policies (normally Play In-App Updates, not APK self-update). On managed devices DPC policy may prohibit unknown-source installs.

## Update trust and lifecycle

1. Obtain metadata from an authenticated, integrity-protected release channel anchored in the app (e.g. signed metadata with a bundled verification key and key rotation). TLS alone does not establish that a hash from the same compromised server is trustworthy. Implement metadata signature verification **before** constructing `VerifiedRelease`; include package, version code/name, changelog, URL, SHA-256, expiry and release sequence in the signed bytes. Enforce replay/rollback protection against persisted highest accepted sequence and installed version. Provision an immutable release-host allowlist and a pinned expected app signing certificate digest via a trusted build pipeline. Never derive the signer digest from metadata supplied by the download server. Key rotation needs a separately reviewed migration policy.
2. Only HTTPS exact-allowlisted hosts; no redirects, credentials, nonstandard ports or plaintext. Restrict metadata and APK sizes, network timeouts and changelog length. Server-side availability and metadata authenticity are distinct from APK integrity. Hash check alone is insufficient. Download in an IO coroutine with a mutex to a unique `.part` file inside `cacheDir/updates`, stream with a hard size cap, hash incrementally, `fsync`, then verify package name, strictly newer version code and signing certificate against the build-pinned digest. Android's installer independently verifies package signing compatibility; archive inspection is defense in depth, not a replacement. Reject multisigner/rotation cases unless explicitly supported and reviewed. Rename to `.apk` only after verification.
3. The panel lets the user initiate each operation. If `canRequestPackageInstalls()` is false, open the system per-source settings with an explanatory UI and require a fresh explicit tap on return. Grant read URI permission using a narrow FileProvider path, `ClipData` and `FLAG_GRANT_READ_URI_PERMISSION`. Launch installer from an Activity; never use `file://`, shared/public Downloads, silent installation, accessibility clicks on installer dialogs, or automatically resume installation. An installer intent is not proof of success: on app resume/package replacement compare installed version, otherwise show pending/unknown. Platform installers differ in return behavior.
4. On cancellation, error or explicit abandonment delete the current partial/verified file, unless the installer may still be reading it. On startup remove stale `.part` files and stale APKs older than a conservative grace period; do not delete an APK while an active installer may be reading it. After observed replacement, remove old files when the app next starts. Android can evict cache at any time, so re-download if missing. The reference uses a 24-hour grace period, not a guarantee against every installer; use a persisted install lease/status and platform-specific validation for production. Never delete unrelated cache files or follow symlinks.

## Configuration and security

See `reference/src/main/AndroidManifest.xml` and `res/xml/`. `RECORD_AUDIO` is runtime consent; `INTERNET` is normal. `REQUEST_INSTALL_PACKAGES` is optional for the private update flavor and restricted by store policy. The accessibility service's binding permission is on the service, not a requested app permission. Android 11+ package visibility for a known target is declared narrowly; no `QUERY_ALL_PACKAGES`, storage, overlay, background microphone, boot, notification listener or SMS permission is necessary for the baseline. Add `POST_NOTIFICATIONS` only for a separately implemented eligible foreground-service feature on Android 13+. SAF grants are obtained through user selection. Clipboard reads are subject to Android foreground/default-IME restrictions and should be initiated by the user; clipboard contents can be sensitive and other apps may change them. Use system-cleared sensitive clip flags where supported, do not log contents, and do not silently overwrite. FileProvider URI permissions are temporary; never export it.

## Delivery plan

1. Create a buildable multi-module Android project (current files are reference sources, not a Gradle project). Choose supported Android versions, pin and verify dependencies, configure CI, signing, secret management, privacy policy and telemetry opt-in.
2. Build accessible Compose shell, settings/consent, text pipeline and a deterministic planner. Implement actual role/package/argument validation and permission checks; inject the executor and a user-visible step confirmation gate. Add app-specific adapters and postcondition verifiers only with user consent.
3. Implement service binding and lifecycle, explicit screen scope, safe action selection, and test with TalkBack and differing app versions. Implement SAF/clipboard via foreground user actions. Add task-scoped draft transactions and inverses only where possible.
4. Integrate streaming STT/TTS, measured te-IN/en-IN/Tenglish evaluation, permission education, cancellation, audio focus, echo handling and privacy controls. Add an optional planner backend with schema validation, prompt-injection resistance and bounded costs.
5. Implement signed metadata verification and secure trusted configuration, persistent install lease and a view model for the update reference. Validate package archives and installer behavior across API levels and OEMs; choose a store-compliant distribution mechanism.
6. Instrument only consented, content-free reliability metrics; threat-model, audit, test with accessibility users, stage rollout and maintain release rollback/incident response. Release only after all gates pass.

## Edge cases and acceptance tests

* STT: mixed Telugu/English, noisy speech, silence, low confidence, language detection errors, permission denied, offline/provider unavailable, audio focus loss, TTS feedback and interruption. Partials never execute; ambiguous commands prompt.
* Execution: stale/missing/duplicate nodes, changing activity/package, password inputs, secure windows, multi-window, RTL/large text, IME state, keyboard focus, overlays and apps with no accessibility tree. No retries of non-idempotent actions without observed state. Stop prevents future steps; report in-flight outcome as unknown if necessary.
* Security: adversarial app content and model output cannot approve its own actions; sensitive/high-impact actions require separate fresh user confirmation. No logs/transcripts include secrets. Malformed plans, excessive steps, invalid coordinates and untrusted deep links are rejected.
* TalkBack: screen updates do not reset accessibility focus or repeatedly announce progress. Labels, roles, touch targets, high contrast and keyboard navigation work. Test on real devices with TalkBack on/off.
* Updates: reject malformed/expired/replayed metadata, wrong host, redirect, excessive size, truncated body, incorrect digest, package, version or signer; delete partials on exception/cancellation. Simulate process death and cache eviction. Verify denied unknown-sources settings does not trigger install, explicit install only, and abandoned/failed installs eventually clean up without interrupting active reads. SHA-256 is for integrity, not origin authentication.
* OEM/battery: exercise foreground/background, Doze, force-stop, reboot, app upgrade, network loss and process death. Never guarantee always-on operation or bypass battery optimization; WorkManager can do deferred metadata checks but cannot promise exact timing or start microphone/installer. No background UI automation resurrection. A stopped task stays stopped.
* Validation gate: unit tests for policies/schema/state machine/hash/cleanup, instrumentation tests for actual intents/installer on test devices, mock network security tests, accessibility tests and manual OEM matrix. The code here is not a substitute for those tests.

## Reference source constraints

The reference assumes API 28+ and AndroidX Core, Compose Material 3 and Kotlin coroutines. It is not wired into an application or a Gradle build. The orchestrator relies on **not-yet-implemented** fail-closed policy/consent/planner/executor adapters, not on model confidence as authorization. The accessibility sample cannot detect every secure surface or sensitive field and does not verify postconditions; add app-specific safety checks and do not ship as-is. The updater's metadata verifier, trusted configuration provisioning, persistent install lease, screen state holder, download cancellation UX, and installer reconciliation are intentionally not implemented; `VerifiedRelease` visibility alone is not a security boundary. Its archive check deliberately rejects signing key rotation and multisigner APKs. The Activity must handle settings/installer launch failure and the app must revalidate the cached artifact as needed. The example has not been compiled or tested in this environment.
