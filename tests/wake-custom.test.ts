/**
 * A wake word set by the person works like the default one: strict, at the front,
 * and the request said in the same breath is kept instead of dropped.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { judge, wakeAtFront, wakeCandidate } from '../shared/wake.ts';
import { readFile } from 'node:fs/promises';

test('a custom wake word is strict and supports a short phrase', () => {
  assert.equal(judge('Jarvis', { wake: 'jarvis' }).kind, 'wake');
  assert.equal(judge('Nivaro', { wake: 'jarvis' }).kind, 'ignore');
  const custom = judge('Hey Jarvis, open YouTube', { wake: 'hey jarvis' });
  assert.equal(custom.kind, 'wake');
  assert.equal(custom.kind === 'wake' && custom.command, 'open youtube');
  assert.equal(wakeAtFront('Hey Jarvis open maps', 'hey jarvis').wake, true);
  assert.equal(wakeAtFront('Jarvis open maps', 'hey jarvis').wake, false);
  assert.equal(wakeCandidate(['hey jarvis open maps'], 'hey jarvis'), 'hey jarvis open maps');
});

test('the Android bridge reads the wake word from Settings and keeps the request', async () => {
  const prefs = await readFile('android/app/src/main/java/com/nick/bridge/NickPrefs.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const settings = await readFile('android/app/src/main/java/com/nick/bridge/SettingsActivity.kt', 'utf8');
  assert.match(prefs, /DEFAULT_WAKE_WORD = "nivaro"/, 'Nivaro stays the default');
  assert.match(prefs, /fun setWakeWord/, 'the wake word can be changed');
  assert.match(settings, /Save wake word/, 'Settings has the control');
  assert.match(service, /pendingWakeCommand/, 'a request said with the wake word is kept');
  assert.match(service, /wake = NickPrefs\.wakeWord\(this\)/, 'the judge uses the configured word');
  assert.match(service, /NickPrefs\.wakeRequired\(this\)/, 'the "wake word required" switch is honoured');
});

test('the listening loop cannot chime forever: one tap is one sentence', async () => {
  const talk = await readFile('android/app/src/main/java/com/nick/bridge/TalkActivity.kt', 'utf8');
  // no automatic listening when the screen opens, and no restart after a silent timeout
  const restart = talk.slice(talk.indexOf('private fun restartIfWanted()'), talk.indexOf('/* -------------------------------------------------------------------- run */'));
  assert.ok(!/startListening/.test(restart), 'a failed or silent session never restarts by itself');
  assert.match(restart, /stopListening\(\)/, 'it stops and waits for the next tap');
  const resume = talk.slice(talk.indexOf('private fun resumeListening()'), talk.indexOf('private fun restartIfWanted()'));
  assert.ok(!/startListening/.test(resume), 'after a reply the mic waits for a tap');
  const after = talk.slice(talk.indexOf('private fun resumeAfterSpeaking()'), talk.indexOf('override fun onPause()'));
  assert.ok(!/startListening/.test(after), 'after speech the mic waits for a tap');
  assert.match(talk, /override fun onPause\(\)/, 'leaving the screen closes its microphone');
  const pause = talk.slice(talk.indexOf('override fun onPause()'), talk.indexOf('override fun onDestroy()'));
  assert.match(pause, /recognizer\?\.cancel\(\)/, 'the screen recogniser is cancelled in the background');
});

test('the wake word listener uses AudioRecord or the model, never the chime loop', async () => {
  const cloud = await readFile('android/app/src/main/java/com/nick/bridge/WakeCloud.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const server = await readFile('server/index.ts', 'utf8');
  const llm = await readFile('server/llm.ts', 'utf8');

  assert.match(cloud, /AudioRecord\(/, 'the online wake loop records directly, with no system recogniser chime');
  assert.ok(!/createSpeechRecognizer|startListening/.test(cloud), 'it never starts the phone speech service');
  assert.match(cloud, /WakeWord\.wakeNearFront\(text, wake\)/, 'the online rule keeps the strict front match and allows a filler before the name');
  assert.match(cloud, /Wake\.frame\(\)/, 'audio frames are counted, so the watchdog can tell it is alive');
  assert.match(service, /WakeCloud\.start\(this\)/, 'the service arms the silent online spotter');
  assert.match(service, /WakeCloud\.pause\(\)/, 'and releases it before a command or speech');
  assert.match(server, /'\/api\/transcribe'/, 'the server offers one short transcription');
  assert.match(llm, /whisper-large-v3-turbo/, 'Groq Whisper is the speech-to-text model');
  assert.match(llm, /inline_data/, 'and a Gemini key can transcribe the clip too');
});

test('quiet ears never duck other audio, use plain MIC, and capture long commands', async () => {
  const cloud = await readFile('android/app/src/main/java/com/nick/bridge/WakeCloud.kt', 'utf8');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const acc = await readFile('android/app/src/main/java/com/nick/bridge/NickAccessibilityService.kt', 'utf8');
  assert.ok(!/AudioSource\.VOICE_RECOGNITION/.test(cloud), 'wake loop uses plain MIC, not call-mode processing');
  assert.ok(!/AudioSource\.VOICE_RECOGNITION/.test(ears), 'on-device ears use plain MIC too');
  assert.ok(!/requestAudioFocus/.test(service), 'Nick never asks Android to duck or pause other audio');
  assert.ok(!/VoiceService\.kick/.test(acc), 'accessibility events do not reopen the microphone');
  assert.match(cloud, /fun capture\(/, 'a long command or question is captured quietly');
  assert.match(service, /WakeCloud\.capture\(this, 30_000L\)/, 'the service uses the quiet ears for commands');
});

test('a new wake word in Settings reopens the online loop instead of matching the old one', async () => {
  const cloud = await readFile('android/app/src/main/java/com/nick/bridge/WakeCloud.kt', 'utf8');
  assert.match(cloud, /activeKey == key/, 'the running loop is only reused for the same phrase and server');
  assert.match(cloud, /reopening for the new settings/, 'a changed phrase reopens the loop');
  assert.match(cloud, /Wake\.rejected\("not the phrase/, 'a wrong phrase is counted in diagnostics');
});

test('online speech-to-text is told the wake name, and a quiet voice still triggers it', async () => {
  const cloud = await readFile('android/app/src/main/java/com/nick/bridge/WakeCloud.kt', 'utf8');
  const http = await readFile('android/app/src/main/java/com/nick/bridge/AgentHttp.kt', 'utf8');
  const server = await readFile('server/index.ts', 'utf8');
  const llm = await readFile('server/llm.ts', 'utf8');
  const wake = await readFile('android/app/src/main/java/com/nick/bridge/WakeWord.kt', 'utf8');
  assert.match(http, /api\/transcribe\$hint/, 'the phone sends the wake name with the clip');
  assert.match(server, /req\.query as any\)\?\.wake/, 'the server reads the wake name');
  assert.match(llm, /form\.append\('prompt'/, 'Groq Whisper is biased toward the name');
  assert.match(cloud, /AgentHttp\.transcribe\(base, wav, wake\)/, 'wake clips carry the name');
  assert.ok(!/SPEECH_PEAK/.test(cloud), 'the fixed loudness gate is gone');
  assert.match(cloud, /coerceIn\(SPEECH_MIN, SPEECH_MAX\)/, 'the gate follows the room noise');
  assert.match(wake, /fun wakeNearFront\(/, 'a filler before the name does not lose the wake');
});

test('a command capture does not record the own prompt and answers once', async () => {
  const cloud = await readFile('android/app/src/main/java/com/nick/bridge/WakeCloud.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const wake = await readFile('android/app/src/main/java/com/nick/bridge/WakeWord.kt', 'utf8');
  assert.match(cloud, /GUARD_FRAMES/, 'the capture ignores the first half second');
  assert.match(cloud, /voiceFrames >= 4/, 'and needs real speech before silence can end it');
  assert.match(service, /lastSpokenAt \+ 500L/, 'the microphone opens only after the prompt has left the air');
  assert.match(service, /startCommandCapture\("own voice ignored"\)/, 'his own echo is retried without asking again');
  assert.match(service, /for \(ack in acknowledgements\(\)\)/, 'the retry prompt is filtered as his own voice');
  assert.ok(!/t\.length > 300/.test(wake), 'a long natural command is no longer refused');
  assert.match(wake, /t\.length > 1200/, 'the same 1200 limit as the server');
});
