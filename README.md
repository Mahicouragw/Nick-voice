# Nick Voice

A CI-buildable Android project in development for a foreground, user-controlled multilingual voice assistant. The current command grammar supports **opening an installed app by exact name**, with explicit confirmation; unsupported commands fail closed. Speech uses the device recognition service (en-IN or te-IN), with transcript review and text fallback. Tenglish recognition depends on the installed provider and is not guaranteed. The accessibility controller is present but intentionally not exposed for arbitrary automation. Stop cancels pending work; Undo is unavailable for external app launches.

**Not production-ready or verified:** no Android SDK/Java is available in this workspace, so CI and real-device results are still required. The metadata/update mechanism needs release keys, endpoint configuration, security review, signed builds, installer testing and store-policy review before deployment. Refer to [build and release](docs/build-and-release.md), [device QA](docs/device-qa.md), and the [original architecture and remaining roadmap](docs/architecture.md).

CI runs `./gradlew --no-daemon testDebugUnitTest assembleDebug` with Java 17 and uploads the debug APK. APK self-update is disabled by default until all four trusted build-time settings are supplied. No credentials or private signing keys belong in this repository.
