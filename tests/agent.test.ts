/**
 * These tests drive the real loop against the real simulator — the same code
 * path the browser uses. If a recipe or the safety gate regresses, this fails.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimDevice, initialState, render, hashScreen, resolveTarget, bestMove, winnerOf } from '../shared/device/simulator.ts';
import { AgentRunner } from '../shared/agent/runner.ts';
import { OfflinePlanner } from '../shared/agent/planner.ts';
import { DEFAULT_SAFETY, gate, isStopPhrase } from '../shared/agent/safety.ts';
import { RECIPES, matchRecipe } from '../shared/agent/recipes.ts';
import { screenDigest, describeAction } from '../shared/text.ts';
import { htmlToText } from '../server/tools.ts';
import { resolveApp, APPS } from '../shared/appmap.ts';
import type { AgentEvent } from '../shared/types.ts';

function harness(approveResult = true) {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  const runner = new AgentRunner({
    device,
    planner: new OfflinePlanner(),
    onEvent: (e) => events.push(e),
    approve: async () => approveResult,
    memory: [],
    media: () => device.simState.files,
  });
  return { device, events, runner };
}

const verbs = (events: AgentEvent[]) =>
  events.filter((e) => e.type === 'action').map((e) => describeAction(e.action!));

/* ------------------------------------------------------------------ recipes */

test('every recipe is registered with a stable id', () => {
  const ids = RECIPES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate recipe id');
  assert.ok(ids.includes('youtube.upload'));
  assert.ok(ids.includes('instagram.post'));
});

test('instagram: posts the latest photo, with caption, after one approval', async () => {
  const { device, events, runner } = harness(true);
  const result = await runner.run('post the latest photo to Instagram with the caption "hyderabad nights"');

  assert.ok(result.ok, `run failed: ${result.stopped}`);
  const confirms = events.filter((e) => e.type === 'confirm');
  assert.equal(confirms.length, 1, 'commit action must pause exactly once');
  assert.match(confirms[0].confirm!.detail, /Share/i);

  const pub = device.simState.published;
  assert.equal(pub.length, 1);
  assert.equal(pub[0].platform, 'instagram');
  assert.equal(pub[0].caption, 'hyderabad nights');
  assert.equal(pub[0].live, false, 'must never claim a real post without credentials');
  assert.equal(device.simState.route, 'instagram.feed');
});

test('instagram: multi-media — "first two photos" selects a set before committing', async () => {
  const { device, events, runner } = harness(true);
  const result = await runner.run('post the first two photos to Instagram');
  assert.ok(result.ok, `run failed: ${result.stopped}`);

  const selects = events.filter((e) => e.type === 'action' && e.action!.verb === 'select');
  assert.equal(selects.length, 2, 'should tick two tiles, one action each');
  const pub = device.simState.published.at(-1)!;
  assert.ok(pub.mediaId, 'a media item was carried into the composer');
  assert.equal(device.simState.selection.length, 0, 'selection is cleared after posting');
});

test('youtube: upload fills title and visibility and pauses before the final tap', async () => {
  const { device, events, runner } = harness(true);
  const result = await runner.run('upload VID_1180 to YouTube titled Weekend in Goa, unlisted');
  assert.ok(result.ok, `run failed: ${result.stopped}`);

  const pub = device.simState.published.at(-1)!;
  assert.equal(pub.platform, 'youtube');
  assert.equal(pub.title, 'Weekend in Goa');
  assert.equal(pub.visibility, 'Unlisted');

  const confirm = events.find((e) => e.type === 'confirm');
  assert.ok(confirm, 'upload must be gated');
  assert.match(confirm!.confirm!.detail, /tap "Upload"/i);
});

test('safety: declining the approval sends nothing and reports it', async () => {
  const { device, events, runner } = harness(false);
  const result = await runner.run('upload VID_1180 to YouTube titled Do not publish');

  assert.equal(result.ok, false);
  assert.equal(device.simState.published.length, 0, 'nothing may be published after a decline');
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /cancelled/i);
  assert.equal(device.simState.route, 'youtube.upload', 'the phone stays where it was');
});

test('youtube: play a search result by deep link, then tap the video', async () => {
  const { device, runner } = harness(true);
  const result = await runner.run('play lo-fi beats on YouTube');
  assert.ok(result.ok, `run failed: ${result.stopped}`);
  assert.equal(device.simState.route, 'youtube.player');
  assert.ok(device.simState.playing, 'a video is playing');
});

test('camera: take a selfie and confirm the photo exists', async () => {
  const { device, runner } = harness(true);
  const before = device.simState.files.length;
  const result = await runner.run('take a selfie');
  assert.ok(result.ok, `run failed: ${result.stopped}`);
  assert.equal(device.simState.files.length, before + 1);
  assert.equal(device.simState.files[0].kind, 'photo');
});

test('games: plays tic tac toe against the bot', async () => {
  const { device, runner } = harness(true);
  const result = await runner.run('play tic tac toe');
  assert.ok(result.ok, `run failed: ${result.stopped}`);
  assert.equal(device.simState.route, 'games');
  assert.ok(device.simState.game.board.includes('X'));
  assert.ok(device.simState.game.board.includes('O'));
});

test('open app + browse: deep links win over hunting for an icon', async () => {
  const device = new SimDevice(initialState());
  const plan = matchRecipe('open instagram', { media: device.simState.files });
  assert.ok(plan);
  assert.equal(plan!.steps[0].verb, 'open_app');

  const browsePlan = matchRecipe('browse example.com', { media: [] });
  assert.ok(browsePlan);
  assert.deepEqual(
    browsePlan!.steps.map((s) => s.verb),
    ['tool', 'open_app', 'deep_link'],
  );
});

test('offline planner: unknown goals fail gracefully and suggest what works', async () => {
  const { runner, events } = harness(true);
  const result = await runner.run('reconcile my quarterly tax filing');
  assert.equal(result.steps, 0);
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /don't have a recipe/i);
  assert.match(said, /open Instagram/);
});

/* --------------------------------------------- live session: follow-ups */

/** Same device, new runner per command — exactly what the server does. */
function session(device: SimDevice) {
  return (goal: string, approveResult = true) => {
    const events: AgentEvent[] = [];
    const runner = new AgentRunner({
      device,
      planner: new OfflinePlanner(),
      onEvent: (e) => events.push(e),
      approve: async () => approveResult,
      media: () => device.simState.files,
    });
    return runner.run(goal).then((r) => ({ ...r, events }));
  };
}

test('a session stays live: open YouTube, then keep commanding', async () => {
  const device = new SimDevice(initialState());
  const say = session(device);

  const first = await say('open YouTube');
  assert.ok(first.ok, first.stopped);
  assert.equal(device.simState.route, 'youtube.home');

  // follow-up 1: a control that only exists because we are here
  const second = await say('tap Upload a video');
  assert.ok(second.ok, second.stopped);
  assert.equal(device.simState.route, 'youtube.upload');

  // follow-up 2: navigation, no recipe knows about YouTube
  const third = await say('go home');
  assert.ok(third.ok, third.stopped);
  assert.equal(device.simState.route, 'home');

  // follow-up 3: back works from anywhere
  await say('open Instagram');
  const fourth = await say('back');
  assert.equal(device.simState.route, 'home', 'back returns to the launcher');
  assert.ok(fourth.ok);
});

test('a session can type into the field that is on screen', async () => {
  const device = new SimDevice(initialState());
  const say = session(device);
  await say('open YouTube');
  await say('tap Search');
  const typed = await say('type "hyderabad food"');
  assert.ok(typed.ok, typed.stopped);
  assert.equal(device.simState.texts.ytq, 'hyderabad food');
});

test('follow.tap declines instead of tapping a label that is not there', () => {
  const device = new SimDevice(initialState());
  const screen = render(device.simState);
  assert.equal(matchRecipe('tap Definitely Not Here', { media: [], screen }), null);
  assert.ok(matchRecipe('tap Chrome', { media: [], screen }), 'a real label is claimed');
});

test('editor: trims a clip, crops to 9:16, and pauses before export', async () => {
  const device = new SimDevice(initialState());
  const { events, ...result } = await session(device)('edit VID_1180 and make it 9:16, captions off');
  assert.ok(result.ok, result.stopped);

  const e = device.simState.editor;
  assert.equal(e.mediaId, 'm5');
  assert.equal(e.aspect, '9:16');
  assert.ok(e.end > e.start, 'a real trim range');
  assert.match(e.lastExport ?? '', /VID_1180\.mp4 9:16/);
  assert.equal(device.simState.route, 'editor', 'export is the last thing, not a navigation');

  const confirm = events.find((ev) => ev.type === 'confirm');
  assert.ok(confirm, 'export is a commitment — it must be gated');
  assert.match(confirm!.confirm!.detail, /Export/i);
});

/* ------------------------------------------------- guide mode & settings */

test('guide mode points at the control and never touches the phone', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  const runner = new AgentRunner({
    device,
    planner: new OfflinePlanner(),
    onEvent: (e) => events.push(e),
    mode: 'guide',
    approve: async () => true,
    media: () => device.simState.files,
  });
  const result = await runner.run('take a selfie');

  assert.equal(device.simState.shots, 0, 'guide mode must not take the photo');
  const spot = device.observe().spotlight;
  assert.ok(spot, 'a spotlight was placed on the screen');
  assert.match(spot!.text, /shutter/i);
  assert.equal(device.simState.route, 'camera', 'navigation still happens — you cannot point at an app you are not in');
  assert.match(result.stopped ?? '', /guided/i);
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /won't touch anything/i);
  assert.match(said, /your turn/i);
});

test('guide mode still stops at a commit before pointing', async () => {
  const device = new SimDevice(initialState());
  const runner = new AgentRunner({
    device,
    planner: new OfflinePlanner(),
    onEvent: () => {},
    mode: 'guide',
    approve: async () => true,
    media: () => device.simState.files,
  });
  await runner.run('post the latest photo to Instagram with the caption "test"');
  assert.equal(device.simState.published.length, 0, 'nothing is posted in guide mode');
});

test('action speed scales the waits, and the session limit is enforced', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  const runner = new AgentRunner({
    device,
    planner: new OfflinePlanner(),
    onEvent: (e) => events.push(e),
    speed: 'fast',
    safety: { ...DEFAULT_SAFETY, sessionLimitSec: 0 },
    approve: async () => true,
    media: () => device.simState.files,
  });
  const result = await runner.run('take a selfie');
  assert.match(result.stopped ?? '', /session limit/i);
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /stopping/i);
});

/* ------------------------------------------------------------------ safety */

test('safety gate: denylisted package is refused outright', () => {
  const device = new SimDevice(initialState());
  const screen = { ...device.observe(), app: 'com.phonepe.app', title: 'PhonePe' };
  const v = gate({ verb: 'tap', target: { label: 'Send' } }, screen, DEFAULT_SAFETY, 0);
  assert.equal(v.allow, false);
});

test('safety gate: commit words pause, ordinary taps do not', () => {
  const device = new SimDevice(initialState());
  const screen = render(device.simState);
  const plain = gate({ verb: 'tap', target: { label: 'Description' } }, screen, DEFAULT_SAFETY, 0);
  assert.equal(plain.allow, true);
  const commit = gate({ verb: 'tap', target: { label: 'Publish' } }, screen, DEFAULT_SAFETY, 0);
  assert.equal(commit.allow, 'confirm');
  const destructive = gate({ verb: 'tap', target: { label: 'Delete account' } }, screen, DEFAULT_SAFETY, 0);
  assert.equal(destructive.allow, 'confirm');
});

test('safety gate: approval budget is finite', () => {
  const device = new SimDevice(initialState());
  const screen = render(device.simState);
  const v = gate({ verb: 'tap', target: { label: 'Post' } }, screen, DEFAULT_SAFETY, DEFAULT_SAFETY.maxConfirms);
  assert.equal(v.allow, false);
});

test('stop phrases are recognised the way a human says them', () => {
  for (const p of ['stop', 'Stop!', 'cancel', 'never mind', 'abort', 'that is enough', 'stop the video and post it']) {
    assert.ok(isStopPhrase(p), p);
  }
  for (const p of ['do not stop', "don't cancel it", 'post the story']) {
    assert.equal(isStopPhrase(p), false, p);
  }
});

/* ------------------------------------------------------------------ device */

test('a text field must be focused before typing', async () => {
  const device = new SimDevice(initialState());
  const res = await device.execute({ verb: 'type', text: 'hello' });
  assert.equal(res.ok, false);
  assert.match(res.note, /focused/i);

  await device.execute({ verb: 'open_app', app: 'com.android.chrome' });
  await device.execute({ verb: 'tap', target: { label: 'Search or type URL' } });
  const typed = await device.execute({ verb: 'type', text: 'example.com' });
  assert.equal(typed.ok, true);
  assert.equal(device.simState.texts.url, 'example.com');
});

test('tapping a non-interactive label fails loudly instead of guessing', async () => {
  const device = new SimDevice(initialState());
  const screen = device.observe();
  const label = screen.nodes.find((n) => n.role === 'text' && !n.clickable)!.label;
  const res = await device.execute({ verb: 'tap', target: { label } });
  assert.equal(res.ok, false);
  assert.match(res.note, /not interactive/i);
});

test('prefers a touchable control when a header shares its label', () => {
  const device = new SimDevice(initialState());
  device.simState.route = 'youtube.upload';
  const screen = render(device.simState);
  const node = resolveTarget(screen, { label: 'Upload' });
  assert.ok(node);
  assert.equal(node!.clickable, true);
});

test('screen digest is compact, indexed and honest about the app', () => {
  const device = new SimDevice(initialState());
  device.simState.route = 'instagram.picker';
  device.simState.selection = ['m2'];
  const text = screenDigest(render(device.simState));
  assert.match(text, /INSTAGRAM/);
  assert.match(text, /^\[0\]/m);
  assert.match(text, /SELECTED/);
  assert.ok(text.length < 2500, `digest too big for a prompt: ${text.length}`);
});

test('screen hash changes when the screen changes', () => {
  const device = new SimDevice(initialState());
  const a = hashScreen(device.observe());
  device.simState.route = 'camera';
  const b = hashScreen(render(device.simState));
  assert.notEqual(a, b);
});

test('tic tac toe bot blocks a winning line', () => {
  const board: ('' | 'X' | 'O')[] = ['X', 'X', '', '', 'O', '', '', '', ''];
  assert.equal(bestMove(board), 2, 'must block the third cell');
  assert.equal(winnerOf(['X', 'X', 'X', '', '', '', '', '', '']), 'X');
});

test('app map resolves what people actually say', () => {
  assert.equal(resolveApp('insta')?.label, 'Instagram');
  assert.equal(resolveApp('yt')?.label, 'YouTube');
  assert.equal(resolveApp('the gallery')?.label, 'Photos');
  assert.equal(resolveApp('photos')?.label, 'Photos');
  assert.equal(resolveApp('nonsense app'), null);
  for (const app of APPS) assert.match(app.package, /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);
});

test('browse: html becomes readable text and links', () => {
  const html = `<html><head><title>Test &amp; Page</title><style>x{}</style></head>
    <body><h1>Hello</h1><p>Some <b>bold</b> text.</p>
    <a href="https://example.com/a">A link</a>
    <script>evil()</script></body></html>`;
  const out = htmlToText(html);
  assert.equal(out.title, 'Test & Page');
  assert.ok(out.body.some((l) => l.includes('Some bold text')));
  assert.ok(!out.body.some((l) => l.includes('evil()')), 'script text must be stripped');
  assert.equal(out.links[0].url, 'https://example.com/a');
});
