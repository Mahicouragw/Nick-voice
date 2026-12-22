# Physical-device QA checklist

- [ ] On API 28 and current Android, install CI debug APK; open app, deny/allow microphone, test text and en-IN/te-IN recognition, Tenglish corrections, noisy environments, unavailable/offline recognition, TTS, push-to-talk interruption and Stop. Confirm only final reviewed commands run.
- [ ] Confirm exact-name ambiguity and unknown commands fail closed; cancel and accept app-launch consent; verify audit never contains dictated content; Stop during confirmation does not launch. No Undo is promised.
- [ ] Enable/disable accessibility through settings, verify connection status and background/foreground transitions; test TalkBack on/off, large font and rotation. Status/progress changes must not steal focus or spam announcements; keyboard navigation and controls remain usable.
- [ ] With a controlled **private** signed release build, configured trust roots and a newer APK signed with the same app key, check notes, download, private-cache location, hash and signer checks, unknown-sources permission denial, return without auto-install, explicit installer tap, approval and cancellation. Verify installed version independently.
- [ ] Reject wrong metadata signature, package, hash, signer, version, expired and replayed metadata, redirect and oversized/incomplete downloads. Disconnect mid-download and cancel; discard a downloaded APK before installer handoff; inspect private cache via a debuggable test build. Process-kill, cache eviction and abandoned installer should not cause unsafe installation; stale files eventually disappear without deleting an active installer file.
- [ ] Test at least Pixel and major target OEM devices with Doze/battery restrictions, task removal, force-stop, reboot, rotation and process death. Foreground-only speech must stop in background; no claim of always-on wake or automatic background recovery. Record OS/device/provider versions and bugs before release.

## Instagram and multi-step smoke test

- [ ] Install Instagram and sign in. Enable Nick Voice Accessibility, then use push-to-talk: “open Instagram and go to my profile.” Verify the app opens, only a unique visible profile control is selected, and no payment, message, permission or other action occurs. Test Facebook, misspellings, duplicate app labels and accessibility disabled. UI versions differ; record when profile matching fails.
- [ ] Try unsupported or dangerous chains and background conversation: they must not execute. Confirm no always-on listening is advertised. Try Stop while the app remains in foreground and test cancellation at each step.
- [ ] With independently signed test releases, reject mismatched, rotated and multi-signing certificates and verify Android installer independently rejects incompatible keys.

## Media and inline update card

- [ ] With notification access disabled, media commands explain the permission; enable it explicitly and start exactly one media session. Test play, pause, toggle, next, previous and 15-second seek in each supported phrase language; verify actual playback, not merely a submitted action.
- [ ] Stop all sessions, then start multiple sessions; verify no blind action is sent. Revoke access while running, test unsupported seek/no duration and accessibility fallback with correct/incorrect foreground package. Test TalkBack and notification privacy on target OEMs.
- [ ] Check update card expand/collapse, version codes and state labels; verify no false APK verification status, no unsolicited install, and cancellation/discard/lease behavior using controlled signed test releases.

## Screen-label shortcut (experimental)

On the target device, enable Nick Voice's Accessibility service and assign its system accessibility shortcut. Open an app with non-sensitive, accessible labels; invoke the shortcut, confirm labels are spoken once, then invoke while speaking to stop. Check TalkBack coexistence, denied/revoked service, locked screen, secure/password and editable fields, app with no labels, rapid repeated activation, rotation, backgrounding and service disable/re-enable. No data should be stored by Nick Voice. Other labels can still contain private information and the TTS engine's network behavior depends on the device. This is not a test of screenshots, video understanding or continuous screen watching.

## Screen text session (experimental; device testing required)

Verify notification denial/channel blocked, permission cancellation, consent each session, app-window versus entire display, start failure, stop from notification and app, system capture stop, screen lock/off, 30-minute timeout, rotation/resizing, app backgrounding, process death, TTS disabled, blank/secure content, rapid Read/Stop, and screen-reader/TalkBack accessibility. Test performance and memory on the target Lenovo tablet. Check that no images or OCR text are written to files and no screen text appears in notifications, status or logs. The screen session is Latin OCR only and may read sensitive text. ML Kit can send operational metrics and the system speech engine may use the network.
