# Build, release and update contract

## Build

CI uses Java 17, Android SDK 35, Gradle 8.9 (distribution checksum pinned), and `./gradlew --no-daemon testDebugUnitTest assembleDebug`. Debug builds without update configuration are deliberately unable to check for updates. Release signing, key management, reproducible builds, dependency verification/locking and a signed release pipeline are not yet implemented. Never distribute a debug-signed APK as a release. APK sideload self-update is for a compliant private distribution; Play-distributed builds must follow Play policies and normally use Play In-App Updates. Consider removing `REQUEST_INSTALL_PACKAGES` in a Play flavor.

To enable private updates in a trusted release build, supply Gradle properties or environment variables (not from metadata):

* `NICK_UPDATE_METADATA_URL`: HTTPS URL at the one allowed host.
* `NICK_UPDATE_HOST`: exact host for metadata and APK; redirects and non-443 ports are rejected.
* `NICK_UPDATE_PUBLIC_KEY`: base64 X.509 SubjectPublicKeyInfo DER RSA public key (at least 2048 bits), not the private key.
* `NICK_UPDATE_SIGNER_SHA256`: 64 hex SHA-256 characters of the APK signing certificate DER, from trusted release configuration. The application package must match, and the installed signer must also be accepted by Android's installer. Rotation and multiple signers are rejected in this version.

The debug workflow forwards GitHub Actions repository variables with these names to Gradle. Leave them all unset for a disabled updater. Provision all four only from verified public release configuration through a trusted repository administrator; these values are not secrets. A CI debug key is not a stable production signing identity and debug APKs from different runners are not guaranteed to update one another. Use a separately managed stable signing key and release pipeline for real update tests.

All values are embedded in the application and are public; protect their integrity through release signing and the build pipeline. Keep the metadata signing private key offline or in a controlled signing service. Debug APKs have a different signing certificate from release APKs. Metadata host, pin and public key changes require a trusted app release. Handle key compromise and rotation in a reviewed release procedure.

## Signed wire format

The endpoint returns a UTF-8 JSON envelope of at most 64 KiB. It has `payload` and `signature`, each standard base64 without line breaks. `payload` is the exact UTF-8 JSON byte sequence signed by RSA SHA256withRSA (PKCS#1 v1.5); `signature` is the binary signature encoded in base64. Sign the exact bytes, not a reconstructed JSON document. The signed object contains `packageName` (the exact installed application ID), `versionCode` (integer strictly greater than installed), `versionName` (nonempty, max 100 characters), `sha256` (64 hex characters of the exact APK bytes), `apkUrl` (HTTPS, exact configured host), `expiresAt` (Unix epoch seconds), `sequence` (positive monotonically increasing integer) and optional `changelog` (max 5000 characters). The app checks signature, expiry, package, version, URL, digest and APK signing certificate. It persists the highest accepted sequence and payload hash; equal sequence is accepted only for identical bytes. App data clearing or reinstall may reset anti-replay state. Device clock integrity is not guaranteed. No redirect, key rotation, transparency log, revocation or trusted timestamp mechanism is implemented.

Use the same signing key as the currently installed package. A valid signature/hash does not itself prove an APK is safe. Platform install UI requires explicit user approval; opening it does not establish installation success. There is a 24-hour lease for a potentially active installer, and startup cleanup only removes files older than the grace period. A downloaded APK can be explicitly discarded before installer handoff; an APK under an active lease is not discarded. `.part` files are also removed on handled cancellation/failure; process death may leave them until a later startup. Cache can be evicted by Android at any time. Re-check and download if missing. The installer result is not reliably observable on all devices; update completion is recognized only on a later app start when the installed version is at least the target. Do not assume an installer has stopped reading when a user returns. A lease timeout cannot prove that it has finished, and requires device-specific validation.

## Current gaps before production

* Run CI; resolve any platform/build failures and perform the device matrix. Current tests do not exercise the Android installer, actual network, recognition providers, lifecycle races or accessibility tree.
* Expand deterministic routing and real consent/policy checks before exposing UI automation, sharing, editing, workflows or destructive actions. No claim of general LLM-driven control, persistent audit, rollback, wake word or offline STT is made. The current in-memory log is content-minimized and lost on process death.
* Add lifecycle-safe persistent update state, verified installer reconciliation and recovery, cancellation tests, release observability, signing/rotation/revocation and a formal threat model. The current 24-hour lease is a bounded compromise, not a guarantee. Background execution is intentionally not implemented.
* Obtain privacy/security/accessibility review, evaluate Telugu and code-switching with representative users, and verify distribution policy and runtime permission disclosures.
