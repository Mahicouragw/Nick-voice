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
