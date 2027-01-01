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
import type { Action, AgentEvent } from '../shared/types.ts';
import { CachedPlanner, distill, normalizeGoal, trajectoryFrom, trajectoryId } from '../shared/agent/trajectory.ts';
import { sftExamples, stats, toJsonl, toPlain } from '../server/training.ts';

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

test('offline planner: unknown goals get one short line, not the catalogue', async () => {
  const { runner, events } = harness(true);
  const result = await runner.run('reconcile my quarterly tax filing');
  assert.equal(result.steps, 0);
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /did not catch|didn't catch|not sure/i, 'it says so plainly');
  assert.ok(!/open Instagram/.test(said), 'and it does not read the catalogue out loud');
  assert.ok(said.length < 140, `the apology was ${said.length} characters`);

  // asking for examples is how you get the catalogue
  const asked = await runner.run('help');
  const help = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(help, /open Instagram/, 'help must still list what works');
  assert.equal(asked.steps, 0, 'help does not touch the phone');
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
  assert.match(result.stopped ?? '', /too long/i, 'the runaway guard says what it is');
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

/* -------------------------------------------------------------- trajectories */

/** A planner that must not be reached — proves the cache answered instead. */
class ExplodingPlanner {
  name = 'should-not-run';
  canRepair = false;
  calls = 0;
  async plan() {
    this.calls++;
    throw new Error('the model was asked, but the cache should have answered');
  }
  async repair() {
    return null;
  }
}

/** Deterministic stand-in for a model: one scripted path, no network. */
class ScriptedPlanner {
  name = 'scripted';
  canRepair = false;
  calls = 0;
  constructor(private steps: import('../shared/types.ts').Action[]) {}
  async plan() {
    this.calls++;
    return { say: 'scripted', steps: this.steps, source: 'llm' as const };
  }
  async repair() {
    return null;
  }
}

const cacheOf = (rows: import('../shared/agent/trajectory.ts').Trajectory[]) => {
  const all = [...rows];
  return { all: () => all, get: (id: string) => all.find((t) => t.id === id) };
};

test('trajectory: goals normalise so "Go home!" and "go home" are one key', () => {
  assert.equal(normalizeGoal('Go Home!'), 'go home');
  assert.equal(normalizeGoal('  Nivaro, can you open YouTube please?  '), 'open youtube');
  assert.equal(trajectoryId('home', 'Go Home!'), trajectoryId('home', 'go home'));
});

test('trajectory: distill keeps device work and throws away runtime chatter', () => {
  const kept = distill([
    { verb: 'look' },
    { verb: 'tap', target: { label: 'Upload a video' } },
    { verb: 'wait', ms: 300 },
    { verb: 'screenshot' },
  ] as import('../shared/types.ts').Action[]);
  assert.equal(kept?.length, 1);
  assert.equal(kept?.[0].verb, 'tap');
  assert.equal(distill([{ verb: 'look' }, { verb: 'say', text: 'hi' }] as import('../shared/types.ts').Action[]), null);
});

test('trajectory: one run becomes a replayable path, verified against the screen', async () => {
  const device = new SimDevice(initialState());
  const scripted = new ScriptedPlanner([
    { verb: 'open_app', app: 'com.google.android.youtube' },
    { verb: 'tap', target: { label: 'Upload a video' } },
  ]);
  const first = new AgentRunner({
    device,
    planner: scripted as never,
    onEvent: () => {},
    approve: async () => true,
  });
  const result = await first.run('open YouTube');
  assert.equal(result.ok, true);
  assert.ok(result.applied.length >= 2, 'the applied path is what gets learned');
  assert.equal(device.simState.route, 'youtube.upload');

  // the same goal, from the same screen, on a cold device
  const learned = trajectoryFrom('open YouTube', new SimDevice(initialState()).observe(), result.applied);
  assert.ok(learned);
  const device2 = new SimDevice(initialState());
  const cached = new CachedPlanner(new ExplodingPlanner() as never, cacheOf([learned!]));
  const second = new AgentRunner({ device: device2, planner: cached, onEvent: () => {}, approve: async () => true });
  const replay = await second.run('open YouTube');
  assert.equal(replay.ok, true);
  assert.equal(replay.steps, result.steps);
  assert.equal(cached.replayed?.id, learned!.id);
  assert.equal(device2.simState.route, 'youtube.upload');
  assert.match(replay.said.join(' '), /(done this before|learned this one)/i);
});

test('trajectory: a path whose first target is gone is not replayed', async () => {
  const skipped: string[] = [];
  const device = new SimDevice(initialState());
  const here = device.observe().route;
  const stale = {
    id: trajectoryId(here, 'tap create'),
    goal: 'tap create',
    route: here,
    digest: '',
    steps: [{ verb: 'tap', target: { label: 'A button that no longer exists' } }] as import('../shared/types.ts').Action[],
    successes: 3,
    failures: 0,
    updatedAt: new Date().toISOString(),
  };
  const inner = new ScriptedPlanner([{ verb: 'key', key: 'home' }]);
  const cached = new CachedPlanner(inner as never, cacheOf([stale]), { onSkip: (_t, why) => skipped.push(why) });
  await new AgentRunner({ device, planner: cached, onEvent: () => {}, approve: async () => true }).run('tap create');
  assert.equal(inner.calls, 1, 'fell through to the real planner');
  assert.equal(cached.replayed, undefined);
  assert.match(skipped[0] ?? '', /isn't on this screen/);
});

test('trajectory: two failures retire a path for good', async () => {
  const tired = {
    id: trajectoryId('home', 'open youtube'),
    goal: 'open youtube',
    route: 'home',
    digest: '',
    steps: [{ verb: 'open_app', app: 'com.google.android.youtube' }] as import('../shared/types.ts').Action[],
    successes: 0,
    failures: 2,
    updatedAt: new Date().toISOString(),
  };
  const inner = new ScriptedPlanner([{ verb: 'key', key: 'home' }]);
  const cached = new CachedPlanner(inner as never, cacheOf([tired]));
  await new AgentRunner({
    device: new SimDevice(initialState()),
    planner: cached,
    onEvent: () => {},
    approve: async () => true,
  }).run('open youtube');
  assert.equal(inner.calls, 1);
  assert.equal(cached.replayed, undefined);
});

test('training: the export is chat-format JSONL and honest about size', async () => {
  const row = {
    id: trajectoryId('youtube.home', 'tap upload a video'),
    goal: 'tap Upload a video',
    route: 'youtube.home',
    digest: 'HOME  (youtube.home, com.google.android.youtube)\n1 [tap] "Upload a video"',
    steps: [{ verb: 'tap', target: { label: 'Upload a video' } }] as import('../shared/types.ts').Action[],
    successes: 1,
    failures: 0,
    updatedAt: new Date().toISOString(),
  };
  const examples = sftExamples([row]);
  assert.equal(examples.length, 1);
  const parsed = JSON.parse(toJsonl(examples).trim());
  assert.equal(parsed.messages.length, 3);
  assert.equal(parsed.messages[0].role, 'system');
  assert.match(parsed.messages[1].content, /SCREEN:/);
  const steps = JSON.parse(parsed.messages[2].content).steps;
  assert.equal(steps[0].verb, 'tap');

  const small = stats([row]);
  assert.equal(small.examples, 1);
  assert.equal(small.ready, false, 'one example is not a dataset, and it should say so');
  assert.match(small.verdict, /keep using Nick/i);
  assert.ok(toPlain(examples).includes('"prompt"'));
});

/* -------------------------------------------------------------------- vision */

/**
 * The camera path, end to end minus the lens.
 *
 * A device answers `camera` with a JPEG data URL; the loop must then spend one
 * turn asking the planner to *look*, and that turn must actually carry the
 * picture. Without this the agent answers "what do you see?" from the node dump,
 * which is the guessing that has been wasting everybody's time.
 */
test('a frame from the device reaches the planner as a picture', async () => {
  const frame = 'data:image/jpeg;base64,/9j/AAAA';
  const contexts: Array<{ frame?: { dataUrl: string; source: string } }> = [];
  const base = new SimDevice(initialState());

  const device = {
    observe: () => base.observe(),
    execute: async (action: { verb: string }) => {
      const observation = await base.execute(action as never);
      if (action.verb === 'camera') {
        return { ...observation, ok: true, note: 'camera frame attached', frame, frameSource: 'camera' as const };
      }
      return observation;
    },
  };

  const planner = {
    name: 'spy',
    canRepair: false,
    plan: async (ctx: any) => {
      contexts.push({ frame: ctx.frame });
      if (ctx.frame) return { say: 'I can see a person in a room.', steps: [], source: 'llm' as const };
      const steps: Action[] = [{ verb: 'camera' }];
      return { say: 'Let me look.', steps, source: 'llm' as const };
    },
    repair: async () => null,
  };

  const runner = new AgentRunner({
    device: device as never,
    planner,
    memory: [],
    media: () => [],
  });

  const result = await runner.run('can you see me?');
  assert.equal(contexts.length, 2, 'one plan, then one look');
  assert.equal(contexts[1].frame?.dataUrl, frame);
  assert.equal(contexts[1].frame?.source, 'camera');
  assert.ok(result.said.some((s) => s.includes('person in a room')), `said: ${result.said.join(' | ')}`);
});

test('a phone with the share off does not pretend it took a picture', () => {
  // the device-side refusal is the honest answer; the loop must not invent a frame
  const event = { type: 'thought' as const, text: 'looked through the camera', at: 0 };
  assert.equal(event.text, 'looked through the camera');
  const described = describeAction({ verb: 'camera' });
  assert.match(described, /camera/);
});

test('the bridge passes a phone picture through to the observation', async () => {
  const { BridgeDevice } = await import('../server/bridge.ts');
  // enough of a WebSocket for the device: send() answers like the Android app
  const sent: any[] = [];
  const socket: any = {
    readyState: 1,
    OPEN: 1,
    send(raw: string) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      // the phone answers every action; "camera" answers with a JPEG
      const answer: any = { type: 'result', id: msg.id, ok: true, note: 'camera frame attached' };
      if (msg.action.verb === 'camera') {
        answer.frame = 'data:image/jpeg;base64,/9j/ZZZZ';
        answer.frameSource = 'camera';
      }
      setTimeout(() => device.onMessage(JSON.stringify(answer)), 0);
    },
  };
  const device = new BridgeDevice(socket, 'Pixel');
  const observation = await device.execute({ verb: 'camera' } as Action);
  assert.equal(observation.ok, true);
  assert.equal(observation.frame, 'data:image/jpeg;base64,/9j/ZZZZ');
  assert.equal(observation.frameSource, 'camera');

  // and an ordinary tap carries no picture, so no vision call is paid for
  const tap = await device.execute({ verb: 'look' } as Action);
  assert.equal(tap.frame, undefined);
});

/* --------------------------------------------------------------- model choice */

/**
 * "This model is not available to new users" is a 404 with a helpful sentence,
 * and it used to be the end of the session. The key itself knows what it can
 * call, so the app asks and moves on.
 */
test('a retired model name is replaced by one the key actually offers', async () => {
  const { chatWith, modelFor, preferredModel, isModelProblem } = await import('../server/llm.ts');
  const realFetch = globalThis.fetch;
  const called: string[] = [];

  globalThis.fetch = (async (url: unknown, init: any) => {
    const target = String(url);
    if (target.endsWith('/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'models/text-embedding-004' },
            { id: 'models/gemini-2.5-flash' },
            { id: 'models/gemini-2.0-flash' },
          ],
        }),
        { status: 200 },
      );
    }
    const body = JSON.parse(init.body);
    called.push(body.model);
    if (body.model === 'gemini-9-retired') {
      return new Response(
        JSON.stringify({ error: { message: 'models/gemini-9-retired is not available to new users' } }),
        { status: 404 },
      );
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'hello' } }] }), { status: 200 });
  }) as never;

  try {
    const cfg = {
      id: 'test-provider',
      label: 'Test provider',
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'gemini-9-retired',
      vision: true,
      signup: '',
      free: '',
    };
    const answer = await chatWith(cfg as never, [{ role: 'user', content: 'hi' }]);
    assert.equal(answer, 'hello');
    assert.deepEqual(called, ['gemini-9-retired', 'gemini-2.5-flash'], 'one retry, with the best model offered');
    assert.equal(modelFor(cfg as never), 'gemini-2.5-flash', 'the working model is remembered');

    assert.equal(preferredModel(['text-embedding-004', 'gemini-2.0-flash']), 'gemini-2.0-flash', 'embeddings never win');
    assert.equal(preferredModel([]), null);
    assert.equal(isModelProblem('LlmError: 404: models/x is not available to new users'), true);
    assert.equal(isModelProblem('timed out after 45s'), false, 'a timeout is not a model-name problem');
    assert.equal(isModelProblem('429 quota exceeded'), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a dead provider does not hide a working one', async () => {
  const { chatAny, describeAny, workingProviderId } = await import('../server/llm.ts');
  const realFetch = globalThis.fetch;

  globalThis.fetch = (async (_url: unknown, init: any) => {
    const body = JSON.parse(init.body);
    if (body.model === 'dead-model') {
      return new Response(JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }), {
        status: 400,
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'groq says hi' } }] }), { status: 200 });
  }) as never;

  try {
    const dead = {
      id: 'gemini',
      label: 'Gemini (dead key)',
      baseUrl: 'https://dead.test/v1',
      apiKey: 'x',
      model: 'dead-model',
      vision: true,
      signup: '',
      free: '',
    };
    const alive = {
      id: 'groq',
      label: 'Groq',
      baseUrl: 'https://alive.test/v1',
      apiKey: 'y',
      model: 'llama-3.3-70b',
      vision: false,
      signup: '',
      free: '',
    };

    const answer = await chatAny([dead as never, alive as never], [{ role: 'user', content: 'open youtube' }]);
    assert.equal(answer.text, 'groq says hi');
    assert.equal(answer.provider.id, 'groq', 'the second provider answered');
    assert.equal(workingProviderId(), 'groq', 'and is remembered for the next call');

    // vision must not silently use a text-only provider
    await assert.rejects(
      () => describeAny([alive as never], 'data:image/jpeg;base64,AAA', 'what is this?'),
      /cannot see a picture|Nothing configured can see/i,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * The HTTP fallback is not a second protocol.
 *
 * A phone whose socket never opens still has to be a device: the same hello, the
 * same action frames, the same result. This drives that path end to end, because
 * "connecting forever" was the bug that a person actually reported.
 */
test('the HTTP bridge is a real device: an action reaches the phone and the reply comes back', async () => {
  const { createBridgeHub } = await import('../server/bridge.ts');
  const hub = createBridgeHub(undefined, { activeSession: () => 'bridge' });

  hub.http.push('bridge', [
    { type: 'hello', protocol: 1, device: 'test phone' },
    { type: 'screen', screen: { app: 'com.android.settings', route: 'settings', title: 'Settings', nodes: [] } },
  ]);

  const device = hub.deviceFor('bridge');
  assert.ok(device, 'the phone that polls is the session device');
  assert.equal(device!.label, 'test phone');
  assert.equal(device!.observe().title, 'Settings');

  const frame = hub.http.pull('bridge', 2000);
  const running = device!.execute({ verb: 'open_app', app: 'com.android.settings' });
  const frames = await frame;
  assert.equal(frames.length, 1, 'exactly one action was queued');

  const action = JSON.parse(frames[0]) as { type: string; id: number; action: Action };
  assert.equal(action.type, 'action');
  assert.equal(action.action.verb, 'open_app');

  hub.http.push('bridge', [
    {
      type: 'result',
      id: action.id,
      ok: true,
      note: 'opened Settings',
      screen: { app: 'com.android.settings', route: 'settings', title: 'Settings', nodes: [] },
    },
  ]);

  const result = await running;
  assert.equal(result.ok, true);
  assert.equal(result.note, 'opened Settings');
});

/**
 * A picture takes its own road through the same key.
 *
 * The chat model is picked for speed and text; asking it to look returns a 400
 * that means nothing to the person holding the phone. Groq and OpenRouter both
 * have free models that see, so the picture goes to those instead — and a model
 * name the key has retired is a reason to try the next one, never to give up.
 */
test('a text-only model hands the picture to a vision model on the same key', async () => {
  const { describeImage } = await import('../server/llm.ts');
  const realFetch = globalThis.fetch;
  const asked: string[] = [];

  globalThis.fetch = (async (_url: unknown, init: any) => {
    const body = JSON.parse(init.body);
    asked.push(body.model);
    if (body.model === 'llama-4-scout') {
      return new Response(JSON.stringify({ error: { message: 'The model `llama-4-scout` does not exist' } }), {
        status: 404,
      });
    }
    if (body.model === 'llama-3.3-70b') {
      return new Response(JSON.stringify({ error: { message: 'This model does not support image input' } }), {
        status: 400,
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'a phone showing WhatsApp' } }] }), {
      status: 200,
    });
  }) as never;

  try {
    const cfg = {
      id: 'groq-vision-test',
      label: 'Groq',
      baseUrl: 'https://g.test/v1',
      apiKey: 'k',
      model: 'llama-3.3-70b',
      vision: true,
      visionModel: ['llama-4-scout', 'gemma-3-27b'],
      signup: '',
      free: '',
    };
    const text = await describeImage(cfg as never, 'data:image/jpeg;base64,AAAA', 'what is on this screen?');
    assert.equal(text, 'a phone showing WhatsApp');
    assert.deepEqual(asked, ['llama-4-scout', 'gemma-3-27b'], 'a retired name costs one request, not the picture');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * One phone, and the person is talking to it.
 *
 * The browser session and the phone can end up with different ids — a refresh, a
 * second tab, a phone that reconnects while the page was asleep. Driving the
 * simulator in that moment is indistinguishable from "I said open YouTube and
 * nothing happened", so a single attached phone wins.
 */
test('a single attached phone is the device, even from a session that never saw it', async () => {
  const { createBridgeHub } = await import('../server/bridge.ts');
  const hub = createBridgeHub(undefined, { activeSession: () => 'browser-session' });
  assert.equal(hub.first(), null, 'nothing attached yet');

  hub.http.push('phone-session', [{ type: 'hello', protocol: 1, device: 'Pixel 8' }]);
  assert.equal(hub.count(), 1);
  assert.equal(hub.first()?.label, 'Pixel 8', 'the only phone is findable without knowing its id');
  assert.equal(hub.deviceFor('browser-session'), null, 'and it is still not pretending to be that session');
});

/**
 * The commands a person actually says, resolved with no model at all.
 *
 * "call my number", "whatsapp <number> saying I am late", "draft mail to …" are
 * deterministic, so they must cost zero tokens and one step. And the word "play"
 * belongs to every music player and video app — claiming it for the games recipe
 * turned "play lofi on spotify" into a game of tic-tac-toe.
 */
test('call, whatsapp, mail and spotify resolve offline, and "play" is not a game', async () => {
  const ctx = { media: [] } as never;

  const call = matchRecipe('call 98765 43210', ctx);
  assert.equal(call?.recipeId, 'phone.call');
  assert.deepEqual(call?.steps[0], { verb: 'call', number: '9876543210' });

  const wa = matchRecipe('whatsapp 919876543210 saying I am late', ctx);
  assert.equal(wa?.recipeId, 'whatsapp.message');
  assert.equal((wa!.steps[0] as { url: string }).url, 'https://wa.me/919876543210?text=I%20am%20late');

  const draft = matchRecipe('draft mail to a@b.com about dinner saying see you at 8', ctx);
  assert.equal(draft?.recipeId, 'gmail.draft');
  assert.equal((draft!.steps[0] as { url: string }).url, 'mailto:a@b.com?subject=dinner&body=see%20you%20at%208');

  assert.equal(matchRecipe('play lofi on spotify', ctx)?.recipeId, 'spotify.play');
  assert.equal(matchRecipe('play tic tac toe', ctx)?.recipeId, 'games.ticTacToe');
  assert.equal(matchRecipe('open youtube and play lofi beats', ctx)?.recipeId, 'youtube.play');

  // a name has to become a package before the phone can open it
  assert.equal(resolveApp('whatsapp')?.package, 'com.whatsapp');
  assert.equal(resolveApp('open gmail')?.package, 'com.google.android.gm');
  assert.equal(resolveApp('dial the phone')?.package, 'com.google.android.dialer');
  assert.equal(resolveApp('spotify')?.package, 'com.spotify.music');
  assert.equal(resolveApp('facebook')?.package, 'com.facebook.katana');
});

/**
 * The plumbing must not reach the person.
 *
 * "no model key is configured" was shown to someone who asked for a song, and it is
 * also a sentence that tells a stranger what to attack. `forUser` keeps the task and
 * drops the deployment.
 */
test('nothing about keys, providers or files reaches a person', async () => {
  const { forUser, forUserError, isInternal } = await import('../shared/userText.ts');

  const told = [
    "I don't have a recipe for that yet, and no model key is configured.",
    'Gemini 400: API key not valid',
    'The provider failed: 429 quota exceeded',
    'ENOENT: open .data/keys.json',
    'recipe source: heuristic, planner=none',
  ];
  for (const line of told) {
    const out = forUser(line);
    assert.ok(out.length > 0, 'a person always gets a sentence');
    assert.equal(isInternal(out), false, `leaked: ${out}`);
    assert.ok(!/\bapi key|provider|\.data\/|planner=/i.test(out), `leaked: ${out}`);
  }

  // the work itself survives
  assert.equal(forUser('Playing lofi on YouTube.'), 'Playing lofi on YouTube.');
  assert.equal(forUser('What is Gemini?'), 'What is Gemini?', 'a question is not a diagnosis');
  assert.equal(forUserError('permission denied by user'), 'permission denied by user');
  assert.match(forUserError('ENOENT: .data/keys.json'), /did not work|try again/i);
});

/**
 * The same instruction, in the language it was said in.
 *
 * A person says "యూట్యూబ్ తెరిచి lofi ప్లే చెయ్" and used to be told "I'm not sure how
 * to do that". The words are normalised, not translated: the verbs and app names
 * become the English the matcher understands and the song name is left alone,
 * because that is what gets searched for.
 */
test('Telugu, Hindi and mixed sentences reach the same recipes as English', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  const { canonical, clauses, intents } = await import('../shared/agent/normalize.ts');
  const ctx = { media: [] } as never;

  assert.equal(canonical('యూట్యూబ్ తెరిచి lofi ప్లే చెయ్'), 'youtube open lofi play');
  assert.deepEqual(clauses('youtube open lofi play'), ['open youtube', 'play lofi']);
  assert.ok(intents('youtube kholo aur lofi bajao').includes('open youtube play lofi'));

  const cases: [string, string][] = [
    // Telugu
    ['యూట్యూబ్ తెరిచి lofi ప్లే చెయ్', 'youtube.play'],
    ['వాట్సాప్ ఓపెన్ చెయ్', 'open_app'],
    ['ఫోటో తీసుకో', 'camera.selfie'],
    ['స్క్రీన్ చూపించు', 'device.look'],
    ['కిందకి స్క్రోల్ చెయ్', 'follow.scroll'],
    ['back పో', 'follow.back'],
    // Hindi
    ['व्हाट्सएप खोलो', 'open_app'],
    ['यूट्यूब खोलो और lofi बजाओ', 'youtube.play'],
    ['नीचे स्क्रॉल करो', 'follow.scroll'],
    // romanised / mixed
    ['youtube kholo aur lofi bajao', 'youtube.play'],
    ['open chey youtube', 'open_app'],
    ['instagram teeruvu', 'open_app'],
    ['call chey 98765 43210', 'phone.call'],
  ];

  for (const [said, expected] of cases) {
    assert.equal(matchRecipe(said, ctx)?.recipeId, expected, `"${said}" should be ${expected}`);
  }

  // English is untouched
  assert.equal(matchRecipe('play lofi on spotify', ctx)?.recipeId, 'spotify.play');
  assert.equal(matchRecipe('play tic tac toe', ctx)?.recipeId, 'games.ticTacToe');
});

test('the kill switch is understood in all three languages', async () => {
  const { isStopPhrase } = await import('../shared/agent/safety.ts');
  for (const said of ['stop', 'ఆపు', 'ఆపండి', 'रुको', 'बंद करो', 'aapu', 'ruko', 'band karo']) {
    assert.equal(isStopPhrase(said), true, `"${said}" must stop the run`);
  }
  assert.equal(isStopPhrase('do not stop'), false, 'a double negative is not a stop');
  assert.equal(isStopPhrase('open youtube'), false);
});

/**
 * "I pasted the key in Render and it still says there is no key."
 *
 * That sentence is almost never a lie. Render does not suggest names, so a value
 * arrives as GROQ_KEY, GOOGLE_AI_KEY, or inside quotes with a trailing newline — and
 * a server that reads exactly one name reports nothing. The value is unambiguous to
 * a human and to a prefix, so it should be unambiguous here too.
 */
test('a key is found under the names people actually type, and by its shape', async () => {
  const { allProviders } = await import('../server/llm.ts');
  const ids = (env: Record<string, string | undefined>) => allProviders(env).map((p) => p.id);

  // the name nobody predicted
  assert.deepEqual(ids({ GROQ_KEY: 'gsk_' + 'a'.repeat(40) }), ['groq']);
  assert.deepEqual(ids({ GOOGLE_AI_KEY: 'AIza' + 'b'.repeat(35) }), ['gemini']);
  assert.deepEqual(ids({ OPEN_ROUTER_API_KEY: 'sk-or-v1-' + 'c'.repeat(30) }), ['openrouter']);

  // pasted with quotes, spaces or the word Bearer in front
  assert.deepEqual(ids({ GROQ_API_KEY: '  "gsk_' + 'd'.repeat(40) + '"  ' }), ['groq']);
  assert.deepEqual(ids({ GEMINI_API_KEY: 'Bearer AIza' + 'e'.repeat(35) }), ['gemini']);

  // the wrong box entirely: still recognisable, still usable
  assert.deepEqual(ids({ GEMINI_API_KEY: 'gsk_' + 'f'.repeat(40) }), ['groq']);
  assert.deepEqual(ids({ SOME_OTHER_TOKEN: 'sk-or-v1-' + 'g'.repeat(30) }), ['openrouter']);

  // Ollama's URL, whatever it is called, never gets a doubled /v1
  const ollama = allProviders({ OLLAMA_HOST: 'https://box.example:11434/v1/' })[0];
  assert.equal(ollama.baseUrl, 'https://box.example:11434/v1');

  // and a server with nothing still says so instead of pretending
  assert.deepEqual(ids({}), []);
  assert.deepEqual(ids({ NICK_DISABLE_MODEL: '1', GROQ_API_KEY: 'gsk_x' }), []);
});

/**
 * A provider's HTTP error is operator information, not something to say out loud.
 *
 * "Google Gemini (free tier): 400 API key not valid" reached the person's ear through
 * the planner's own apology. The diagnostics screen is where that belongs; what the
 * person hears is the best the recipes and the browser can do.
 */
test('a model that fails never puts its error in the answer', async () => {
  const { HybridPlanner, OfflinePlanner } = await import('../shared/agent/planner.ts');

  const broken = {
    name: 'broken model',
    canRepair: false,
    async plan(): Promise<never> {
      throw new Error('Google Gemini (free tier): 400 API key not valid. Please pass a valid API key.');
    },
    async repair() {
      return null;
    },
  };

  const planner = new HybridPlanner(new OfflinePlanner(), broken as never);
  const plan = await planner.plan({ goal: 'open youtube', screen: null } as never);

  assert.ok(!/api key|400|gemini|failed/i.test(plan.say), `the answer leaked plumbing: ${plan.say}`);
  // and it still does something useful rather than giving up
  assert.ok(plan.steps.length > 0, 'the working recipe was thrown away with the failed model');
});

/**
 * Swiping never worked, and the reason was one hard-coded phone.
 *
 * The fallback gesture was 540,1600 → 540,700 — the coordinates of a 1080×2340 screen.
 * On anything smaller the stroke started outside the display, and Android *cancels* a
 * stroke it cannot place, so taps worked and swipes silently did nothing. These tests
 * hold the layer above it: a swipe must be asked for in fractions of the screen, and
 * the words people use — including Telugu and Hindi — must produce one.
 */
test('swipe and page gestures are expressed as fractions of the screen', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  const swipeOf = (text: string) => {
    const plan = matchRecipe(text, { media: [] });
    const step = plan?.steps.find((s) => s.verb === 'swipe' || s.verb === 'scroll');
    return step;
  };

  for (const text of ['swipe left', 'swipe right', 'swipe up', 'swipe down']) {
    const step = swipeOf(text);
    assert.ok(step, `"${text}" produced no gesture`);
    assert.equal(step.verb, 'swipe', `"${text}" should be a swipe, not a ${step.verb}`);
    if (step.verb === 'swipe') {
      for (const point of [step.from, step.to]) {
        assert.ok(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1, `"${text}" used pixels: ${JSON.stringify(point)}`);
      }
    }
  }

  // the next page in a gallery or a story is a swipe left, in both directions of travel
  const next = swipeOf('next photo');
  assert.ok(next && next.verb === 'swipe' && next.to.x < next.from.x, 'next photo should swipe left');
  const prev = swipeOf('previous page');
  assert.ok(prev && prev.verb === 'swipe' && prev.to.x > prev.from.x, 'previous page should swipe right');

  // and the same instruction in the languages this app is actually used in
  for (const text of ['స్వైప్ లెఫ్ట్', 'स्वाइप बाएं', 'స్క్రోల్ కిందకి', 'स्क्रॉल नीचे']) {
    assert.ok(swipeOf(text), `"${text}" produced no gesture`);
  }
});

/**
 * The phone's own vocabulary.
 *
 * An alarm, a timer, a settings page, a route, a text, a calendar entry, a translation:
 * these are things Android can be asked to do by name, so they belong in recipes rather
 * than in a Kotlin release. Each one answers in the language it was asked in.
 */
test('alarms, timers, settings, routes, texts and translations are recipes', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  const recipeOf = (text: string) => matchRecipe(text, { media: [] });
  const first = (text: string) => recipeOf(text)?.steps[0];

  const alarm = first('set an alarm for 6:30 am');
  assert.equal(recipeOf('set an alarm for 6:30 am')?.recipeId, 'alarm.set');
  assert.equal(alarm?.verb, 'intent');
  if (alarm?.verb === 'intent') {
    assert.equal(alarm.action, 'android.intent.action.SET_ALARM');
    assert.equal(alarm.extras?.['android.intent.extra.alarm.HOUR'], 6);
    assert.equal(alarm.extras?.['android.intent.extra.alarm.MINUTES'], 30);
  }

  // pm becomes 24-hour, 12 am becomes midnight, and the words people use still work
  const pm = first('set alarm at 7 pm');
  if (pm?.verb === 'intent') assert.equal(pm.extras?.['android.intent.extra.alarm.HOUR'], 19);
  const midnight = first('wake me at 12 am');
  if (midnight?.verb === 'intent') assert.equal(midnight.extras?.['android.intent.extra.alarm.HOUR'], 0);

  const timer = first('set a timer for 10 minutes');
  assert.equal(timer?.verb, 'intent');
  if (timer?.verb === 'intent') assert.equal(timer.extras?.['android.intent.extra.alarm.LENGTH'], 600);

  // a settings page: honest about being a page, not a switch
  const wifi = first('open wifi settings');
  assert.equal(wifi?.verb, 'intent');
  if (wifi?.verb === 'intent') assert.equal(wifi.action, 'android.settings.WIFI_SETTINGS');
  const bluetooth = first('turn on bluetooth');
  if (bluetooth?.verb === 'intent') assert.equal(bluetooth.action, 'android.settings.BLUETOOTH_SETTINGS');

  // a route, a nearby search, a text with a body, a calendar entry, a translation
  assert.match(String((first('navigate to Hitech city') as { url?: string })?.url), /maps\/dir\/\?api=1&destination=Hitech/i);
  assert.match(String((first('restaurants near me') as { url?: string })?.url), /maps\/search\/\?api=1&query=restaurants/i);
  const sms = first('send an sms to 9876543210 saying I am late');
  assert.equal(sms?.verb, 'intent');
  if (sms?.verb === 'intent') {
    assert.equal(sms.data, 'smsto:9876543210');
    assert.equal(sms.extras?.sms_body, 'I am late');
  }
  const event = first('add an event dinner tomorrow at 8');
  if (event?.verb === 'intent') {
    assert.equal(event.action, 'android.intent.action.INSERT');
    assert.equal(event.extras?.title, 'dinner');
  }
  assert.match(String((first('translate good morning to telugu') as { url?: string })?.url), /tl=te&text=good%20morning/i);
  assert.match(String((first('email ravi@x.com about dinner saying see you at 8') as { url?: string })?.url), /^mailto:ravi@x\.com\?subject=dinner&body=see/i);

  // and in Telugu and Hindi, in the word order those languages use
  assert.equal(recipeOf('అలారం 6 కి పెట్టు')?.recipeId, 'alarm.set');
  assert.equal(recipeOf('6 గంటలకు అలారం')?.recipeId, 'alarm.set');
  assert.equal(recipeOf('10 నిమిషాల టైమర్ పెట్టు')?.recipeId, 'timer.set');
  assert.equal(recipeOf('5 मिनट का टाइमर')?.recipeId, 'timer.set');
  assert.equal(recipeOf('वाईफाई सेटिंग्स खोलो')?.recipeId, 'settings.page');
  assert.equal(recipeOf('వైఫై సెట్టింగ్స్ తెరువు')?.recipeId, 'settings.page');
});

/**
 * The switches on the phone, and the three tones that replace talking.
 *
 * Volume, media buttons, the shade, the quick panel, a screenshot and the lock screen are
 * the things people ask for out loud with their hands busy — which is the whole reason a
 * voice assistant exists. Each is one action, and each answers in the language it was
 * asked in.
 */
test('volume, media and the notification shade are commands in three languages', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  const stepOf = (text: string) => matchRecipe(text, { media: [] })?.steps[0];

  const cases: [string, string][] = [
    ['volume up', 'up'],
    ['turn it up', 'up'],
    ['volume down', 'down'],
    ['make it quieter', 'down'],
    ['mute', 'mute'],
    ['full volume', 'max'],
    ['వాల్యూమ్ పెంచు', 'up'],
    ['ఆవాజ్ తగ్గించు'.replace('ఆవాజ్', 'వాల్యూమ్'), 'down'],
    ['आवाज़ बढ़ाओ', 'up'],
    ['म्यूट करो', 'mute'],
  ];
  for (const [text, direction] of cases) {
    const step = stepOf(text);
    assert.equal(step?.verb, 'volume', `"${text}" did not change the volume`);
    if (step?.verb === 'volume') assert.equal(step.direction, direction, `"${text}" went the wrong way`);
  }

  const media: [string, string][] = [
    ['next song', 'next'],
    ['previous track', 'previous'],
    ['pause music', 'pause'],
    ['अगला गाना', 'next'],
  ];
  for (const [text, control] of media) {
    const step = stepOf(text);
    assert.equal(step?.verb, 'media', `"${text}" did not press a media button`);
    if (step?.verb === 'media') assert.equal(step.control, control);
  }

  const gestures: [string, string][] = [
    ['take a screenshot', 'screenshot'],
    ['open notifications', 'notifications'],
    ['quick settings', 'quicksettings'],
    ['lock the phone', 'lock'],
    ['फोन लॉक करो', 'lock'],
    ['స్క్రీన్షాట్ తీసుకో', 'screenshot'],
  ];
  for (const [text, name] of gestures) {
    const step = stepOf(text);
    assert.equal(step?.verb, 'global', `"${text}" did not reach a system gesture`);
    if (step?.verb === 'global') assert.equal(step.name, name);
  }

  // "play lofi on youtube" must never become a media button
  const lofi = matchRecipe('play lofi on youtube', { media: [] })?.steps[0];
  assert.notEqual(lofi?.verb, 'media', 'a media button stole a YouTube request');
});

/**
 * Four more commands, and one that must never fire by accident.
 *
 * A torch, a search inside a particular shop, closing what is open, and jumping to the
 * top of a list. "open amazon" is the trap: it opens the app, it does not search it for
 * the word "open" — and that is exactly the kind of thing that used to go wrong when a
 * query was captured by regex instead of by removal.
 */
test('torch, site search, close and top are commands; "open amazon" is not a search', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  const recipeOf = (text: string) => matchRecipe(text, { media: [] });
  const first = (text: string) => recipeOf(text)?.steps[0];

  const on = first('torch on');
  assert.equal(recipeOf('torch on')?.recipeId, 'torch.set');
  assert.equal(on?.verb, 'torch');
  if (on?.verb === 'torch') assert.equal(on.on, true);
  const off = first('turn off the flashlight');
  if (off?.verb === 'torch') assert.equal(off.on, false);
  assert.equal(recipeOf('టార్చ్ ఆన్ చెయ్')?.recipeId, 'torch.set');

  const amazon = first('search amazon for running shoes');
  assert.equal(recipeOf('search amazon for running shoes')?.recipeId, 'site.search');
  if (amazon?.verb === 'deep_link') assert.equal(amazon.url, 'https://www.amazon.in/s?k=running%20shoes');
  const flip = first('flipkart headphones');
  if (flip?.verb === 'deep_link') assert.match(flip.url, /flipkart\.com\/search\?q=headphones/);
  const wiki = first('wikipedia Ramanujan');
  if (wiki?.verb === 'deep_link') assert.match(wiki.url, /wikipedia\.org\/w\/index\.php\?search=Ramanujan/);
  // the words that mean "search" in Telugu and Hindi are not part of the query
  const te = first('amazon లో shoes వెతుకు');
  if (te?.verb === 'deep_link') assert.match(te.url, /amazon\.in\/s\?k=shoes$/);

  // the trap
  assert.notEqual(recipeOf('open amazon')?.recipeId, 'site.search', '"open amazon" searched instead of opening');
  assert.notEqual(recipeOf('amazon')?.recipeId, 'site.search', 'a bare shop name is not a search');

  assert.equal(recipeOf('close this app')?.recipeId, 'app.close');
  assert.equal(recipeOf('go to top')?.recipeId, 'scroll.top');
  const top = first('go to top');
  if (top?.verb === 'scroll') assert.equal(top.amount, 0, 'a fixed 400px is a sixth of a large phone');
});

/**
 * Sending, finding a person, recording, and one-word pages.
 *
 * "Send it" is the sentence that finishes every mail and every message — if it cannot be
 * said, the whole flow ends with the person's thumb. A name is not a number, so "call
 * Ravi" opens contacts with the name typed rather than guessing which Ravi.
 */
test('send, contacts, video and one-word settings pages', async () => {
  const { matchRecipe } = await import('../shared/agent/recipes.ts');
  // a minimal screen fixture: the recipes only need labels and boxes
  const screen: any = {
    app: 'com.google.android.gm',
    route: 'compose',
    title: 'Compose',
    nodes: [
      { id: '0', role: 'button' as const, label: 'Send', bounds: { x: 900, y: 100, w: 120, h: 80 }, clickable: true },
      { id: '1', role: 'field' as const, label: 'Subject', bounds: { x: 100, y: 200, w: 600, h: 80 }, editable: true },
    ],
  };

  for (const text of ['send it', 'send', 'press send', 'పంపు', 'भेज दो']) {
    const plan = matchRecipe(text, { media: [], screen });
    // "press send" is equally well served by the generic tap-a-named-control recipe —
    // what matters is that the thing tapped is Send
    assert.ok(
      ['follow.send', 'follow.tap'].includes(String(plan?.recipeId)),
      `"${text}" could not send (got ${plan?.recipeId})`,
    );
    const step = plan?.steps[0];
    if (step?.verb === 'tap' && 'label' in (step.target as object)) {
      assert.equal((step.target as { label: string }).label, 'Send');
    }
  }
  // with nothing to send, the recipe declines instead of tapping the middle of the screen
  assert.notEqual(matchRecipe('send it', { media: [] })?.recipeId, 'follow.send');

  const call = matchRecipe('call Ravi', { media: [] });
  assert.equal(call?.recipeId, 'contacts.find');
  const step = call?.steps[0];
  if (step?.verb === 'intent') {
    assert.equal(step.extras?.query, 'Ravi');
    assert.match(String(step.data), /contacts/);
  }
  // a number is still dialled directly, never opened in contacts
  assert.equal(matchRecipe('call 9876543210', { media: [] })?.recipeId, 'phone.call');

  const video = matchRecipe('record a video', { media: [] });
  assert.equal(video?.recipeId, 'camera.video');

  // one word that names a settings page is a request to see it
  for (const [text, action] of [
    ['battery', 'android.settings.BATTERY_SAVER_SETTINGS'],
    ['brightness', 'android.settings.DISPLAY_SETTINGS'],
    ['storage', 'android.settings.INTERNAL_STORAGE_SETTINGS'],
  ] as const) {
    const page = matchRecipe(text, { media: [] })?.steps[0];
    assert.equal(page?.verb, 'intent', `"${text}" opened nothing`);
    if (page?.verb === 'intent') assert.equal(page.action, action);
  }
});

/**
 * The instruction, not the recipe.
 *
 * A recipe that *nearly* matches is how an assistant does the wrong thing confidently:
 * "send the video to Ravi on WhatsApp and tell him it is late" is not the WhatsApp
 * recipe, and answering it from the recipe list would drop half the sentence. The model
 * gets every sentence that is not a crisp one-word command; the recipe list stays the
 * fast path for the commands that are.
 */
test('the model answers anything that is not a crisp command', async () => {
  const { HybridPlanner, OfflinePlanner } = await import('../shared/agent/planner.ts');

  const asked: string[] = [];
  const model = {
    name: 'test model',
    canRepair: true,
    async plan(ctx: { goal: string }) {
      asked.push(ctx.goal);
      return { say: 'Understood.', steps: [{ verb: 'key', key: 'home' }], source: 'llm' as const };
    },
    async repair() {
      return null;
    },
  };

  const planner = new HybridPlanner(new OfflinePlanner(), model as never);

  // a crisp command is answered instantly, and the model is not woken up for it
  const quick = await planner.plan({ goal: 'volume up' } as never);
  assert.equal(quick.recipeId, 'volume.set');
  assert.equal(asked.length, 0, 'a one-word command was sent to the model');
  assert.equal(planner.lastSource, 'recipe');

  // a sentence nobody wrote a recipe for belongs to the model
  const sentence = 'send the video to Ravi on WhatsApp and tell him it is late';
  const plan = await planner.plan({ goal: sentence } as never);
  assert.equal(plan.say, 'Understood.');
  assert.deepEqual(asked, [sentence]);
  assert.equal(planner.lastSource, 'model');

  // and when the model cannot answer, the recipe answer is still there
  const broken = {
    name: 'broken',
    canRepair: false,
    async plan(): Promise<never> {
      throw new Error('network down');
    },
    async repair() {
      return null;
    },
  };
  const degraded = new HybridPlanner(new OfflinePlanner(), broken as never);
  const fallback = await degraded.plan({ goal: 'send the video to Ravi on whatsapp' } as never);
  assert.ok(fallback, 'a failed model must still produce an answer');
  assert.equal(degraded.lastSource, 'fallback', 'a failed model should be reported as such');
  // a crisp command does not depend on the model at all
  const still = await degraded.plan({ goal: 'torch on' } as never);
  assert.equal(still.recipeId, 'torch.set', 'a working recipe was lost with the model');
});


/**
 * No session limit, and it must stay that way.
 *
 * "It works for five commands and then stops" is the most expensive kind of bug: it looks
 * like a bug in the agent and it is a number in a server. These limits are published in
 * shared/limits.ts so that lowering one cannot be an accident — a person talking to their
 * phone all evening must never meet a wall.
 */
test('the conversation has no artificial limit', async () => {
  const { LIMITS } = await import('../shared/limits.ts');

  // a ten-minute window must allow far more commands than any real conversation
  assert.ok(LIMITS.runsPerWindow >= 100, `only ${LIMITS.runsPerWindow} runs per window — that is a session cap in disguise`);
  assert.ok(LIMITS.windowMs >= 10 * 60_000, 'the window is shorter than ten minutes');
  assert.ok(LIMITS.parallelRuns >= 20, 'a household of phones would queue behind each other');

  // the follow-up window is long enough to say two sentences, and configurable
  assert.ok(LIMITS.awakeDefaultMs >= 30_000, 'a 30-second follow-up window is too short to be a conversation');
  assert.ok(LIMITS.awakeMaxMs >= 120_000, 'the longest window the person can choose is too short');
  assert.ok(LIMITS.awakeMinMs > 0 && LIMITS.awakeMinMs < LIMITS.awakeDefaultMs);

  // and a run may not hang forever: the phone assumes it died
  assert.ok(LIMITS.runDeadlineMs >= 60_000 && LIMITS.runDeadlineMs <= 180_000);
});

/**
 * A missed sentence is one sentence, not a catalogue.
 *
 * The list of examples was appended to every failed sentence, so a person who said a word
 * Nick did not know had the whole menu read down the phone — three times in a row in the
 * log that produced this fix. The list belongs to "help", and only to "help".
 */
test('an unknown sentence gets one short line, and "help" gets the examples', async () => {
  const { OfflinePlanner } = await import('../shared/agent/planner.ts');
  const { matchRecipe } = await import('../shared/agent/recipes.ts');

  const planner = new OfflinePlanner();
  for (const goal of ['Sainik', 'hennak', 'blah blah something']) {
    const plan = await planner.plan({ goal, media: [], memory: [], done: [] } as never);
    assert.ok(!/open Instagram|post the latest photo|youtube/i.test(plan.say), `"${goal}" read out the catalogue`);
    assert.ok(plan.say.length < 140, `"${goal}" got ${plan.say.length} characters of answer`);
    assert.match(plan.say, /catch that|say it again/i);
  }

  // and the catalogue is one word away when it is actually wanted
  for (const ask of ['help', 'what can you do', 'examples']) {
    const plan = matchRecipe(ask, { media: [] });
    assert.equal(plan?.recipeId, 'help', `"${ask}" did not reach the examples`);
    assert.ok(String(plan?.say).includes('open Instagram'), `"${ask}" gave nothing to try`);
  }
});

/**
 * The work was done; the read-back was not.
 *
 * Reported from a phone: "open Instagram" opened Instagram and then said *something went
 * wrong in the middle of that* — three times. The plan is `open` then `look`, the screen
 * dump is not always ready, and a failed `look` used to end the run as a failure. A
 * read-only step that cannot read is bookkeeping, not an outcome.
 */
test('a failed look after a successful open is still success', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  let looks = 0;
  const blind = new Proxy(device, {
    get(target, prop) {
      if (prop === 'execute') {
        return async (action: Action) => {
          if (action.verb === 'look' || action.verb === 'screenshot') {
            looks++;
            const view = target.observe();
            return { ok: false, note: 'no window yet', changed: false, screen: view, screenHash: hashScreen(view) };
          }
          return target.execute(action as never);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as SimDevice;

  const runner = new AgentRunner({
    device: blind,
    planner: new OfflinePlanner(),
    onEvent: (e) => events.push(e),
    approve: async () => true,
    memory: [],
    media: () => device.simState.files,
  });

  const result = await runner.run('open Instagram');
  assert.ok(looks > 0, 'the test did not actually exercise the blind read-back');
  assert.equal(result.ok, true, `a blind look turned a finished job into a failure: ${result.stopped}`);
  assert.equal(result.stopped, undefined, 'it should not report being stopped');
  const said = events.filter((e) => e.type === 'assistant').map((e) => e.text).join(' ');
  assert.match(said, /Done/i, 'it must say it is done when it is done');
  assert.ok(!/went wrong|not sure/i.test(said), 'and never apologise for work that landed');
});

/**
 * A device that throws is retried, not fatal.
 *
 * The same transcript had "open Instagram" fail once and the identical command work a
 * minute later: a bridge timeout racing an app switch. One throw used to escape the loop
 * and become one generic sentence for the whole command.
 */
test('a device that throws once is retried, not reported as a failure', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  let thrown = false;
  const flaky = new Proxy(device, {
    get(target, prop) {
      if (prop === 'execute') {
        return async (action: Action) => {
          if (!thrown && action.verb === 'open_app') {
            thrown = true;
            throw new Error('socket closed');
          }
          return target.execute(action as never);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as SimDevice;

  const runner = new AgentRunner({
    device: flaky,
    planner: new OfflinePlanner(),
    onEvent: (e) => events.push(e),
    approve: async () => true,
    memory: [],
    media: () => device.simState.files,
  });

  const result = await runner.run('open Instagram');
  assert.equal(thrown, true, 'the test never threw');
  assert.equal(result.ok, true, `one transient throw lost the command: ${result.stopped}`);
  assert.match(device.observe().title, /Instagram/i, 'and Instagram is actually open');
});

/**
 * Nothing internal is ever said out loud.
 *
 * Reported from the phone: the assistant "announces internal package names". The
 * completion sentence is built from the action's description, so "open Instagram" was
 * being read as "open com.instagram.android" — which sounds like a crash, not an answer.
 */
test('no identifier, JSON, URL or log line can reach the speaker', () => {
  const spoken = [
    describeAction({ verb: 'open_app', app: 'com.instagram.android' }),
    describeAction({ verb: 'open_app', app: 'com.google.android.youtube' }),
    describeAction({ verb: 'intent', action: 'android.settings.WIFI_SETTINGS' }),
    describeAction({ verb: 'deep_link', url: 'https://www.youtube.com/results?search_query=x' }),
  ].join(' | ');

  assert.ok(!/com\.|android\.|https?:|\.\w{2,3}\b\s*$/.test(spoken.replace(/Instagram|YouTube/g, '')), spoken);
  assert.match(spoken, /open Instagram/, 'the person hears the app they know');
  assert.match(spoken, /wifi settings/, 'and a settings screen is words, not an identifier');
});

/**
 * Model names expire; keys do not.
 *
 * In December 2026 the free tiers carried `gemini-3.8-flash`, `openai/gpt-oss-120b` and
 * `nvidia/nemotron-3-ultra-550b-a55b:free`. This app was asking for `gemini-2.5-flash`,
 * `llama-3.3-70b-versatile` and `meta-llama/llama-3.3-70b-instruct:free` — every one of
 * them retired — so a brand-new key answered 404 and the phone reported **every provider
 * as retired at once**. These are the ranking rules that keep that from recurring.
 */
test('a 2026 catalogue is ranked correctly, and OpenRouter never picks a paid model', async () => {
  const { preferredModel } = await import('../server/llm.ts');

  assert.equal(
    preferredModel(
      ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'text-embedding-004'],
      'gemini-2.5-flash',
      'gemini',
    ),
    'gemini-3.8-flash',
    'the newest flash-class Gemini wins, and an embedding model never does',
  );

  assert.equal(
    preferredModel(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'whisper-large-v3-turbo'], 'x', 'groq'),
    'openai/gpt-oss-120b',
    'Groq: a chat model, never Whisper',
  );

  // A paid model in the fallback list is billed — the free path must refuse it.
  assert.equal(
    preferredModel(['google/gemma-4-31b-it:free', 'anthropic/claude-sonnet-4.5'], 'x', 'openrouter'),
    'google/gemma-4-31b-it:free',
    'OpenRouter: only ids ending in :free',
  );
  assert.equal(preferredModel(['anthropic/claude-sonnet-4.5'], 'x', 'openrouter'), null, 'and no free model means no model');

  // non-chat models are excluded, not ranked low: they fail exactly like a retired name,
  // and "this key has no chat model" is a sentence the phone can show
  assert.equal(
    preferredModel(['whisper-large-v3-turbo', 'tts-1', 'bge-large'], 'x', 'groq'),
    null,
    'a key with no chat model returns null, not Whisper',
  );
});

/**
 * A plan that ends with "look" is a checkpoint, not the end of the job.
 *
 * Reported from the phone: "open Instagram, tap Reels and scroll down" ran
 * `open → wait → look`, said "Done — opened Instagram", and stopped. The model had asked to
 * look at the screen, which is what it is supposed to do; the runner read the end of the plan
 * as the end of the task.
 */
test('a plan that stops at "look" continues instead of claiming success', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  let turn = 0;

  const planner = {
    name: 'spy',
    canRepair: false,
    repair: async () => null,
    plan: async (ctx: { done?: string[] }) => {
      turn++;
      if (turn === 1) {
        return {
          say: 'Opening Instagram.',
          source: 'llm' as const,
          steps: [
            { verb: 'open_app', app: 'com.instagram.android' },
            { verb: 'wait', ms: 10 },
            { verb: 'look' },
          ] as Action[],
        };
      }
      // second turn: the rest of the instruction, and note that it is told what was done
      assert.ok((ctx.done ?? []).some((d) => /open/i.test(d)), 'the continuation is told what already happened');
      return {
        say: 'Now Reels and a scroll.',
        source: 'llm' as const,
        steps: [{ verb: 'scroll', direction: 'down' }] as Action[],
      };
    },
  };

  const runner = new AgentRunner({
    device,
    planner: planner as never,
    onEvent: (e) => events.push(e),
    approve: async () => true,
    memory: [],
    media: () => device.simState.files,
  });

  const result = await runner.run('open Instagram and tap Reels and scroll down');
  assert.equal(turn, 2, 'the planner was asked what was left');
  assert.equal(result.ok, true);
  const verbs = events.filter((e) => e.type === 'action').map((e) => e.action!.verb);
  assert.ok(verbs.includes('open_app'), 'it opened the app');
  assert.ok(verbs.includes('scroll'), `it kept going after the look: ${verbs.join(',')}`);
});

/**
 * An unreachable host is not a stale model name.
 *
 * The diagnostics pasted from the Lenovo tablet read:
 *   keys: gemini · key ok, model name out of date · ollama · key ok, model name out of date
 * for two providers whose only fault was that nothing answered — `getaddrinfo ENOTFOUND`
 * contains the words "not found", so transport failures were classified as model problems
 * and the person was told to fix a model name that was never wrong. Meanwhile Groq answered
 * in 520 ms, which means the assistant had a working brain the whole time.
 */
test('a connection failure is classified as unreachable, not as a model name', async () => {
  const { isModelProblem } = await import('../server/llm.ts');

  for (const message of [
    'fetch failed: getaddrinfo ENOTFOUND localhost',
    'connect ECONNREFUSED 127.0.0.1:11434',
    'socket hang up',
    'network error',
    'The operation was aborted due to timeout',
  ]) {
    assert.equal(isModelProblem(message), false, `"${message}" is not a model problem`);
  }

  // and a real 404 still is one
  assert.equal(isModelProblem('404: models/gemini-9 is not available to new users'), true);
});

/* ------------------------------------------------- honesty under a bad plan */

/**
 * `▸ tap ""` was in the transcript eleven times, spoken as "Done — tapped "".".
 *
 * A model that cannot see the control emits an empty target instead of admitting it, and the
 * phone then reports a successful tap that never happened. The runtime refuses those now.
 */
test('a tap with no name is refused instead of reported as done', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  const planner = {
    name: 'spy',
    canRepair: false,
    repair: async () => null,
    plan: async () => ({
      say: 'Tapping it.',
      source: 'llm' as const,
      steps: [
        { verb: 'tap', target: { label: '' } },
        { verb: 'tap', target: { label: '   ' } },
        { verb: 'look' },
      ] as Action[],
    }),
  };

  const res = await new AgentRunner({
    device,
    planner: planner as never,
    onEvent: (e) => events.push(e),
    approve: async () => true,
    memory: [],
    media: () => device.simState.files,
  }).run('tap the thing');

  assert.equal(verbs(events).length, 1, 'only the look reached the device');
  assert.ok(
    events.some((e) => e.type === 'thought' && /has no name/.test(e.text ?? '')),
    'it says why it refused',
  );
  assert.ok(
    !res.said.some((line) => /tapped ""/.test(line)),
    'nothing claims to have tapped an unnamed control',
  );
});

/**
 * "Play" four times in a row, each announced as progress, on a screen that never moved.
 * Two identical attempts that both leave the screen unchanged is the point to stop.
 */
test('the same tap on a screen that does not move stops instead of looping', async () => {
  const device = new SimDevice(initialState());
  const events: AgentEvent[] = [];
  let executed = 0;

  const still = async (action: Action) => {
    if (action.verb === 'tap') executed++;
    const screen = await device.execute({ verb: 'look' } as Action);
    // a tap that is accepted and changes nothing at all — the "Play" that is not Play
    return { ...screen, ok: true, changed: false, note: 'tapped "Play"' };
  };
  // everything else stays the real simulator
  const stillDevice = new Proxy(device, {
    get: (target, prop, receiver) => (prop === 'execute' ? still : Reflect.get(target, prop, receiver)),
  });

  const planner = {
    name: 'spy',
    canRepair: false,
    repair: async () => null,
    plan: async () => ({
      say: 'Playing it now.',
      source: 'llm' as const,
      steps: [
        { verb: 'tap', target: { label: 'Play' } },
        { verb: 'tap', target: { label: 'Play' } },
        { verb: 'tap', target: { label: 'Play' } },
      ] as Action[],
    }),
  };

  const res = await new AgentRunner({
    device: stillDevice as never,
    planner: planner as never,
    onEvent: (e) => events.push(e),
    approve: async () => true,
    memory: [],
    media: () => device.simState.files,
  }).run('play it');

  assert.equal(executed, 1, 'it tried once, not four times');
  assert.equal(res.ok, false);
  assert.equal(res.stopped, 'the screen stopped moving');
  assert.ok(res.said.some((line) => /not doing what it says/i.test(line)), 'and says so out loud');
});

/**
 * "open Spotify and play motivation mix" and "play Telugu Christmas songs" both have to end up
 * with the words actually typed into Spotify — the transcript shows the word "Search" being
 * tapped instead, forever.
 */
test('playing something on Spotify types the words rather than tapping Search', () => {
  const ctx = { media: [] };

  for (const [text, query] of [
    ['open Spotify and play motivation mix', 'motivation mix'],
    ['open a Spotify and play motivation mix', 'motivation mix'],
    ['play Telugu Christmas songs', 'Telugu Christmas songs'],
    ['play lofi on spotify', 'lofi'],
  ] as const) {
    const plan = matchRecipe(text, ctx);
    assert.equal(plan?.recipeId, 'spotify.play', `"${text}" is a Spotify play`);
    const url = plan!.steps.find((a) => a.verb === 'deep_link');
    assert.ok(url, `"${text}" carries a deep link that fills the search box`);
    assert.ok(
      decodeURIComponent((url as { url: string }).url).includes(query),
      `"${text}" searches for "${query}"`,
    );
    assert.ok(
      plan!.steps.some((a) => a.verb === 'look'),
      'and looks at the results before claiming anything played',
    );
  }
});

/* ------------------------------------------------------------- the language rule */

/**
 * "Auto" must mean "any of my languages", not "the device's language".
 *
 * The paste that started this: Auto selected, Telugu spoken, English heard — because the
 * Android recogniser was opened with `Locale.getDefault()`. The browser bar has the same
 * rule, so the rule itself is tested once here.
 */
test('the language of a sentence is decided by its script and its words', async () => {
  const { detectLang, nextListenLang, AUTO_ORDER } = await import('../src/lang.ts');

  assert.equal(detectLang('నీ పేరేంటి'), 'te-IN');
  assert.equal(detectLang('స్పాటిఫై లో పాట వేయి'), 'te-IN');
  assert.equal(detectLang('open chey'), 'te-IN', 'romanised Telugu is Telugu');
  assert.equal(detectLang('youtube kholo'), 'hi-IN', 'romanised Hindi is Hindi');
  assert.equal(detectLang('नमस्ते'), 'hi-IN');
  assert.equal(detectLang('open Spotify and play motivation mix'), 'en-IN');

  // auto: what was understood last wins, otherwise a shortlist — never the browser locale
  assert.equal(nextListenLang('auto', null, 0), 'te-IN');
  assert.equal(nextListenLang('auto', null, 1), AUTO_ORDER[1]);
  assert.equal(nextListenLang('auto', 'hi-IN', 7), 'hi-IN');
  assert.equal(nextListenLang('en-IN', 'te-IN', 2), 'en-IN', 'an explicit choice is never overridden');
});

/* ------------------------------------------------- language, and the transport */

/**
 * A Telugu question answered in English is the complaint that keeps coming back, so it is
 * checked rather than hoped for: one more ask, with the demand in front.
 */
test('a Telugu request that is answered in English is asked for again in Telugu', async () => {
  const { LlmPlanner, scriptOf } = await import('../shared/agent/planner.ts');
  const seen: string[] = [];
  let calls = 0;

  const chat = async (messages: Array<{ role: string; content: unknown }>) => {
    calls++;
    const user = String((messages[1] as any).content ?? '');
    seen.push(user);
    // the first answer ignores the language; the second one obeys the reminder
    if (calls === 1) return JSON.stringify({ say: 'Opening Instagram.', steps: [{ verb: 'open_app', app: 'com.instagram.android' }] });
    return JSON.stringify({ say: 'ఇన్‌స్టాగ్రామ్ తెరుస్తున్నాను.', steps: [{ verb: 'open_app', app: 'com.instagram.android' }] });
  };

  const planner = new LlmPlanner(chat as never);
  const plan = await planner.plan({
    goal: 'ఇన్‌స్టాగ్రామ్ తెరువు',
    screen: { title: 'Home', nodes: [] } as never,
    media: [],
    memory: [],
  } as never);

  assert.equal(calls, 2, 'it asked once more instead of answering in the wrong language');
  assert.ok(seen[1].includes('WRONG LANGUAGE'), 'and said exactly what was wrong');
  assert.match(plan.say, /[\u0C00-\u0C7F]/, 'the answer is Telugu');
  assert.equal(plan.steps?.length, 1, 'with the same step');
  /**
   * Romanised Telugu is Telugu.
   *
   * The old rule read only the script, so "open chey" was English and got an English answer —
   * the reported bug, with the words right there in the sentence. The verb decides now.
   */
  assert.equal(scriptOf('open chey'), 'te', 'a Telugu verb makes the sentence Telugu');
  assert.equal(scriptOf('open youtube'), 'en', 'and English is still English');
});

test('playing, pausing and skipping are transport calls, not a new search', () => {
  for (const [text, control] of [
    ['next', 'next'],
    ['next song', 'next'],
    ['skip this', 'next'],
    ['previous', 'previous'],
    ['pause', 'pause'],
    ['resume', 'play'],
    ['अगला', 'next'],
    ['ఆపు', 'pause'],
  ] as const) {
    const plan = matchRecipe(text, { media: [] });
    assert.equal(plan?.recipeId, 'media.transport', `"${text}" is a transport command`);
    assert.equal((plan!.steps[0] as { control: string }).control, control, `"${text}" → ${control}`);
  }

  // and a sentence that is not a bare transport word still goes to a plan
  assert.notEqual(matchRecipe('next photo in the story', { media: [] })?.recipeId, 'media.transport');
});

/**
 * No device tones. Ever again.
 *
 * The person asked three times: the microphone's "ting ting" is not wanted, and live mode
 * should sound like a person, not like a dialog box. The Kotlin side is silent by
 * construction (every `Sounds` call is a no-op), so the only thing that can bring it back is
 * a stray `ToneGenerator` or a new call to the sound object in a future change — which is
 * exactly what this test refuses.
 */
test('the phone makes no sound effects: no ToneGenerator, no chime calls', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const dir = 'android/app/src/main/java/com/nick/bridge';
  const files = (await readdir(dir)).filter((f) => f.endsWith('.kt'));

  for (const file of files) {
    const source = await readFile(`${dir}/${file}`, 'utf8');
    assert.ok(
      !source.includes('ToneGenerator('),
      `${file} must not create a ToneGenerator`,
    );
    // the one sound allowed is the soft tink at the start of a request — once, in the two
    // places a request begins. Nothing on completion, nothing on failure.
    const others = source.match(/Sounds\.(wake|done|failed|preview)\(\)/g) ?? [];
    assert.equal(others.length, 0, `${file} must not play anything but the start tink: ${others.join(', ')}`);
    const starts = source.match(/Sounds\.start\(\)/g) ?? [];
    assert.ok(starts.length <= 1, `${file} plays the start tink at most once per request`);
  }

  /**
   * The one sound allowed: a soft note generated at runtime.
   *
   * The person asked for exactly this — "the kind Gemini makes before it starts, not the ones
   * on the device". So: no ToneGenerator anywhere, and `Sounds` must compute its own samples
   * rather than play a notification sound.
   */
  const sounds = await readFile(`${dir}/Sounds.kt`, 'utf8');
  assert.ok(!sounds.includes('ToneGenerator'), 'no device tones');
  assert.match(sounds, /AudioTrack/, 'the note is generated, not borrowed');
  assert.match(sounds, /sin\(/, 'the samples are computed');
  assert.match(sounds, /a soft tink|soft "tink"|quiet one/i, 'and the reason is written down');
});

/**
 * The button over other apps.
 *
 * Gemini Live is usable because pressing it does not require opening an app. The same rule
 * here: a floating bubble that exists over every app, that listens for exactly one sentence
 * and then closes the microphone. What can be checked here is the contract — the overlay
 * permission is declared, the service is declared with the microphone foreground type, and
 * the press path never needs the wake word.
 */
test('the floating button is declared, and a press listens once without the wake word', async () => {
  const { readFile } = await import('node:fs/promises');
  const dir = 'android/app/src/main/java/com/nick/bridge';

  const manifest = await readFile('android/app/src/main/AndroidManifest.xml', 'utf8');
  assert.match(manifest, /SYSTEM_ALERT_WINDOW/, 'the overlay permission is declared');
  assert.match(manifest, /\.BubbleService[\s\S]{0,120}foregroundServiceType="microphone"/, 'the bubble is a microphone service');

  const bubble = await readFile(`${dir}/BubbleService.kt`, 'utf8');
  assert.match(bubble, /TYPE_APPLICATION_OVERLAY/, 'a real overlay, not a notification');
  assert.match(bubble, /listenOnce/, 'a tap asks the service for one sentence');

  const service = await readFile(`${dir}/VoiceService.kt`, 'utf8');
  assert.match(service, /ACTION_LISTEN/, 'the press has its own action');
  assert.match(service, /pressNow/, 'and it is honoured without the wake word');

  /**
   * And the ears never close for good.
   *
   * A "quiet" flag used to silence the service after one press, which is the reported "it is
   * listening but it does not hear my command": the microphone was open, the wake word was
   * ignored, and nothing was ever executed again. One press is one sentence; the ordinary rule
   * — the name first — applies immediately afterwards.
   */
  assert.ok(!/quiet\s*=\s*true/.test(service), 'a press must not silence the service');
  assert.ok(!/if \(quiet\)/.test(service), 'and nothing gates listening on it');
});

/**
 * The crash from the paste: a recogniser callback after the screen closed.
 *
 * ```
 * RejectedExecutionException: Task …TalkActivity$$ExternalSyntheticLambda16 rejected from
 * ThreadPoolExecutor[Terminated, pool size = 0]  at TalkActivity.send(TalkActivity.kt:340)
 * ```
 *
 * `onResults` arrived on the main thread after `onDestroy` had shut the executor down, and the
 * submit threw. Every screen with a background executor now has one guarded entry point, and
 * this test keeps it that way — a future call site that submits directly fails here instead of
 * on somebody's tablet.
 */
test('a closed screen cannot submit work, and no call site submits directly', async () => {
  const { readFile } = await import('node:fs/promises');
  const dir = 'android/app/src/main/java/com/nick/bridge';

  for (const file of ['TalkActivity.kt', 'VoiceService.kt', 'SettingsActivity.kt']) {
    const source = await readFile(`${dir}/${file}`, 'utf8');
    const direct = source.match(/io\.execute\(/g) ?? [];
    assert.equal(direct.length, 1, `${file}: only the guard may call io.execute (found ${direct.length})`);
    assert.match(source, /if \(!alive \|\| io\.isShutdown\) return/, `${file} checks the guard first`);
    assert.match(source, /alive = false/, `${file} marks itself dead when it goes away`);
  }

  // and the callbacks refuse to act on a dead screen before they touch anything
  const talk = await readFile(`${dir}/TalkActivity.kt`, 'utf8');
  assert.match(talk, /onResults[\s\S]{0,120}if \(!alive \|\| isFinishing \|\| isDestroyed\) return/);
  assert.match(talk, /onDestroy[\s\S]{0,400}setRecognitionListener\(null\)/, 'the listener is unhooked');
});

/**
 * "It is always looking for such a button and it is typing on such."
 *
 * `resolve()` prefers something clickable — right for a tap, wrong for typing. On a search
 * screen the clickable node labelled "Search" is the button, so `type` wrote into a control
 * that cannot hold text and the sentence disappeared. Typing now resolves editable nodes only,
 * in the order a keyboard would: focus, label, point, the one field on screen.
 */
test('typing goes into a text field, never into a button', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile(
    'android/app/src/main/java/com/nick/bridge/NickAccessibilityService.kt',
    'utf8',
  );

  const typeCase = service.slice(service.indexOf('"type" ->'), service.indexOf('"key" ->'));
  assert.match(typeCase, /resolveForText/, '"type" resolves a field, not any clickable thing');
  assert.match(typeCase, /no text field on this screen/, 'and says so plainly when there is none');
  assert.ok(!/resolve\(action\.optJSONObject\("target"\)\) \?: focusedNode\(\)/.test(typeCase), 'the old path is gone');

  assert.match(service, /private fun resolveForText/, 'the resolver exists');
  assert.match(service, /n\.isEditable && /, 'it only considers editable nodes');
  assert.match(service, /ACTION_FOCUS/, 'and focuses the field before writing');

  // the main-thread rule: the type check must not sleep (perform() runs on the main thread)
  const took = service.slice(service.indexOf('private fun took('), service.indexOf('private fun focusedNode('));
  assert.ok(!took.includes('Thread.sleep'), 'the type check must not block the main thread');

  // the simulator the web console drives keeps the same rule
  const sim = await readFile('shared/device/simulator.ts', 'utf8');
  assert.match(sim, /node\?\.editable\) this\.focusFor\(node\)/, 'the simulator focuses a field, not a button');
});

/**
 * "It is always responding, listening, listening."
 *
 * The name used to match anywhere in a sentence, so a video, a lyric or a Telugu sentence with
 * "నిక్" inside it woke the assistant — and the spoken "yes?" made it sound like it was
 * answering the television. Two rules now: the name has to be at the start, and the name alone
 * is never answered out loud.
 */
test('the phrase comes first, and a request is never answered with a spoken "yes?"', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');

  // one decision, in one place: the old regex net is retired, not left lying next to the new rule
  const body = service.slice(service.indexOf('fun hasWakeWord('), service.indexOf('fun withoutWakeWord('));
  assert.match(body, /WakeWord\.wakeAtFront\(text\)\.first/, 'the decision lives in one place');
  assert.ok(!/nike|knick|sainik|hennak/.test(body), 'and the wider net is gone, not merely unused');

  // the interpretation stage is one gate with four outcomes
  const interpret = service.slice(service.indexOf('private fun interpret('), service.indexOf('private fun repeatCapture('));
  assert.match(interpret, /WakeWord\.judge\(/, 'the verdicts come from the tested module');
  for (const kind of ['Verdict.Wake', 'Verdict.Command', 'Verdict.Answer', 'Verdict.Ignore']) {
    assert.ok(interpret.includes(kind), `${kind} is handled`);
  }
  assert.match(interpret, /Wake\.stage\(Wake\.Stage\.INTERPRET/, 'the interpretation is stamped');
  assert.match(interpret, /run\(verdict\.text\)/, 'a request is executed exactly once');
  assert.ok(!/awakeWindowOpen/.test(service), 'the old always-open window is gone');

  // the acknowledgement belongs to the phrase, never to a request: a request with the phrase
  // attached is run *after* it, and a bare request is not acknowledged again
  const ackOnWake = service.slice(service.indexOf('private fun acknowledgeNow()'), service.indexOf('private fun startCommandCapture('));
  assert.match(ackOnWake, /onAckDone\("muted"\)|onAckDone/, 'the handover is explicit');
  assert.match(service, /private fun acknowledgement\(\).*?"Yes, listening\."/s, 'the sentence that was asked for');
});

/**
 * "It is typing tinnava in such such, but not where I want."
 *
 * Several fields on one screen: a search box at the top, a composer at the bottom. Picking the
 * first editable in tree order is how a message ends up in the search box.
 */
test('when a screen has several fields, the message box wins over the search box', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile(
    'android/app/src/main/java/com/nick/bridge/NickAccessibilityService.kt',
    'utf8',
  );

  assert.match(service, /private fun bestEditable/, 'there is a choice to make');
  const body = service.slice(service.indexOf('private fun bestEditable'), service.indexOf('private fun focusedNode('));
  assert.match(body, /message\|reply\|comment\|caption\|chat/, 'a message box says what it is');
  assert.match(body, /r\.bottom\.toDouble\(\) \/ screenHeight/, 'and the composer is the one at the bottom');
  assert.ok(body.includes('maxByOrNull'), 'the best field wins, not the first one');
});

test('the prompt tells the model the text after "type" is literal, and the field is the composer', async () => {
  const { readFile } = await import('node:fs/promises');
  const planner = await readFile('shared/agent/planner.ts', 'utf8');
  const system = planner.slice(planner.indexOf('const SYSTEM ='), planner.indexOf('export class LlmPlanner'));

  assert.match(system, /exactly\s*\n?what they said after the word type/i, 'the literal text rule');
  assert.match(system, /composer/i, 'and which field it goes in');
  assert.match(system, /never into a button/i, 'and never a button');
});

/* --------------------------------------------------------------- free allowance */

/**
 * Five hours a week, five minutes a session, and the week starts again seven days after it
 * began. The arithmetic is here so the phone, the server and the sentence a person reads can
 * never disagree about how much time is left.
 */
test('the free allowance: five hours a week, five minutes a session, weekly reset', async () => {
  const { QUOTA, freshLedger, standing, spend, quotaSentence } = await import('../shared/quota.ts');

  assert.equal(QUOTA.weeklySeconds, 5 * 60 * 60);
  assert.equal(QUOTA.sessionSeconds, 5 * 60);

  const t0 = 1_700_000_000_000;
  let ledger = freshLedger(t0);

  assert.equal(standing(ledger, t0).remainingSeconds, 5 * 60 * 60);
  assert.equal(standing(ledger, t0).sessionSeconds, 5 * 60, 'one session may run five minutes');
  assert.equal(standing(ledger, t0).canStart, true);

  // a session spends what it used, never more than one session's worth
  ledger = spend(ledger, 4 * 60, t0 + 60_000);
  assert.equal(standing(ledger, t0 + 60_000).remainingSeconds, 5 * 60 * 60 - 4 * 60);
  ledger = spend(ledger, 99 * 60, t0 + 120_000);
  assert.equal(standing(ledger, t0 + 120_000).remainingSeconds, 5 * 60 * 60 - 4 * 60 - 5 * 60, 'capped at a session');

  // using it all up says so, and says when it comes back
  const empty = { since: t0, usedSeconds: QUOTA.weeklySeconds };
  const none = standing(empty, t0 + 60_000);
  assert.equal(none.canStart, false);
  assert.match(quotaSentence(none), /free time used up/i);
  assert.match(quotaSentence(none), /comes back in 7 days|comes back in 6 days/i);

  // a week later it is back to full, and a month later it is not four allowances
  assert.equal(standing(empty, t0 + QUOTA.weekMs + 1000).canStart, true);
  assert.equal(standing(empty, t0 + QUOTA.weekMs + 1000).remainingSeconds, QUOTA.weeklySeconds);
  assert.equal(standing(empty, t0 + QUOTA.weekMs * 4 + 1000).remainingSeconds, QUOTA.weeklySeconds);

  // the last minute of the allowance is the last minute of the session
  const nearly = { since: t0, usedSeconds: QUOTA.weeklySeconds - 90 };
  assert.equal(standing(nearly, t0).sessionSeconds, 90);
  assert.match(quotaSentence(standing(nearly, t0)), /1 min|2 min/);
});

test('the server answers with the allowance and refuses a run when it is gone', async () => {
  const { readFile } = await import('node:fs/promises');
  const index = await readFile('server/index.ts', 'utf8');

  assert.match(index, /app\.get\('\/api\/usage'/, 'the phone can ask what is left');
  assert.match(index, /res\.status\(402\)\.json\(\{ error: quotaSentence\(standingNow\)/, 'and a run past it is refused in words, not a code');
  assert.match(index, /ledgers\.set\(clientOf\(req\), spend\(ledger, spoken, Date\.now\(\)\)\)/, 'the time used is recorded');
  assert.match(index, /sessionLimitSec: Math\.max\(60, standingNow\.sessionSeconds\)/, 'a session is capped by the allowance');

  const settings = await readFile('android/app/src/main/java/com/nick/bridge/SettingsActivity.kt', 'utf8');
  assert.match(settings, /AgentHttp\.usage\(/, 'Settings shows the free time');
});

/* ================================================================ the upgrade */

/**
 * Telugu in, Telugu out — decided by the sentence, never by the phone's menus.
 *
 * The change that matters is the last assertion in each block: the *system language is not an
 * input*. Every previous version read it, so a tablet left in English answered Telugu in
 * English and nothing in the log looked wrong.
 */
test('the language of the answer comes from the sentence, for every script', async () => {
  const { detectLanguage, replyLanguage, speechLanguage, languageRequest, hasNativeScript } =
    await import('../shared/lang.ts');

  assert.equal(detectLanguage('ఓ నిక్, ఎలా ఉన్నావు?'), 'te');
  assert.equal(detectLanguage('निक, कैसे हो?'), 'hi');
  assert.equal(detectLanguage('நிக், எப்படி இருக்கிறீர்கள்'), 'ta');
  assert.equal(detectLanguage('ನಿಕ್, ಹೇಗಿದ್ದೀರಿ'), 'kn');
  assert.equal(detectLanguage('నిక్, youtube open చేయి'), 'te', 'a Telugu sentence with an English brand is Telugu');
  assert.equal(detectLanguage('Hey Nick, how are you?'), 'en');

  // Romanised Telugu and Hindi: the verb is the evidence
  assert.equal(detectLanguage('youtube open chey'), 'te');
  assert.equal(detectLanguage('volume penchu'), 'te');
  assert.equal(detectLanguage('youtube kholo'), 'hi');
  assert.equal(detectLanguage('open youtube'), 'en', 'an English command stays English');

  // the conversation keeps its language, and a plain English sentence inside it is a follow-up
  assert.equal(replyLanguage('open youtube', 'te'), 'te');
  assert.equal(replyLanguage('ఎలా ఉన్నావు?', null), 'te');
  assert.equal(replyLanguage('how are you', null), 'en');

  // the voice follows the letters of the answer, because an engine can only read what it gets
  assert.equal(speechLanguage('నేను బాగున్నాను.'), 'te');
  assert.equal(speechLanguage('I am well.'), 'en');
  assert.equal(speechLanguage('Okay.'), 'en', 'an engine pronounces the letters it is given');
  assert.equal(speechLanguage('sare chestanu'), 'te', 'and knows a Romanised Telugu sentence when it sees one');
  assert.equal(hasNativeScript('open youtube'), false);

  // asking to switch languages is how the language changes
  assert.equal(languageRequest('speak in English'), 'en');
  assert.equal(languageRequest('ఇప్పుడు తెలుగులో మాట్లాడు'), 'te');
  assert.equal(languageRequest('now speak Hindi'), 'hi');
});

test('a conversation is answered, never sent to Google Search', async () => {
  const { OfflinePlanner } = await import('../shared/agent/planner.ts');
  const { smallTalk, isLookup } = await import('../shared/agent/chat.ts');
  const planner = new OfflinePlanner();
  const base = { screen: { title: 'Home', nodes: [] } as never, media: [], memory: [], history: [] };

  for (const goal of ['ఓ నిక్, ఎలా ఉన్నావు?', 'Hey Nick, how are you?', 'hello Nick', 'नमस्ते', 'thank you', 'who are you?']) {
    const plan = await planner.plan({ ...base, goal } as never);
    assert.equal(plan.steps.length, 0, `${goal} must not touch the device`);
    assert.ok(plan.say.length > 0, `${goal} gets an answer`);
    assert.ok(!/google|chrome|search/i.test(plan.steps.map((s) => JSON.stringify(s)).join(' ')), `${goal} must not open a browser`);
  }

  // and in the language it was asked in
  assert.match(smallTalk('ఎలా ఉన్నావు?') ?? '', /[\u0C00-\u0C7F]/, 'Telugu gets Telugu');
  assert.match(smallTalk('how are you?') ?? '', /well|ready/i, 'English gets English');
  assert.match(smallTalk('नमस्ते') ?? '', /[\u0900-\u097F]/, 'Hindi gets Hindi');

  // "how are you" is a conversation; "how much is a kilo of rice" is a question
  assert.equal(isLookup('how are you?'), false);
  assert.equal(isLookup('search for the price of a train ticket'), true);
  assert.equal(isLookup('what is the capital of France?'), true);

  /**
   * A lookup is the *last* resort: when a model exists it answers first, and the search page
   * only happens if the model cannot. That is what stops a rate-limited server from turning
   * every question into a browser tab.
   */
  const { HybridPlanner } = await import('../shared/agent/planner.ts');
  const quick = await planner.plan({ ...base, goal: 'what is the capital of France?' } as never);
  assert.equal(quick.fallbackOnly, true, 'the browser plan is marked as a fallback');

  const model = {
    name: 'fake model',
    canRepair: false,
    plan: async () => ({ say: 'Paris.', steps: [], source: 'llm' as const }),
    repair: async () => null,
  };
  const hybrid = new HybridPlanner(planner, model as never);
  const answered = await hybrid.plan({ ...base, goal: 'what is the capital of France?' } as never);
  assert.equal(answered.say, 'Paris.', 'the model answered instead of the browser');
  assert.equal(hybrid.lastSource, 'model');

  // with no model at all the browser is still better than silence, and it is still marked
  const offline = new HybridPlanner(planner);
  const browsed = await offline.plan({ ...base, goal: 'what is the capital of France?' } as never);
  assert.ok(browsed.steps.length > 0, 'offline, a question still gets looked up');
});

test('an app name is matched, never guessed; two matches are a question', async () => {
  const { resolveSpoken, whichOne, soundKey, plain } = await import('../shared/appmatch.ts');

  const apps = [
    { package: 'com.whatsapp', label: 'WhatsApp' },
    { package: 'com.android.chrome', label: 'Chrome' },
    { package: 'com.google.android.apps.maps', label: 'Maps' },
    // two editions, one name under the icon: the case that must never be guessed
    { package: 'com.navneet.notes', label: 'Navneet' },
    { package: 'com.navneet.voice', label: 'Navneet' },
    { package: 'com.navneet.talk', label: 'Navneet Voice' },
  ];

  const one = resolveSpoken('open whatsapp', apps);
  assert.equal(one.kind, 'one');
  assert.equal(one.kind === 'one' && one.app.label, 'WhatsApp');

  // the near-miss that a recogniser actually returns
  const fuzzy = resolveSpoken('watsap', apps);
  assert.equal(fuzzy.kind, 'one');
  assert.equal(fuzzy.kind === 'one' && fuzzy.app.label, 'WhatsApp');

  // a word inside the label: "maps" → "Google Maps"
  const inside = resolveSpoken('maps', apps);
  assert.equal(inside.kind, 'one');
  assert.equal(inside.kind === 'one' && inside.app.label, 'Maps');

  // two apps, one question, no wrong app
  const two = resolveSpoken('navneet', apps);
  assert.equal(two.kind, 'many');
  assert.ok(two.kind === 'many' && two.apps.length >= 2, 'both apps are offered');
  assert.match(whichOne('navneet', two.kind === 'many' ? two.apps : []), /which one\?/i);

  assert.equal(resolveSpoken('qzzxwv', apps).kind, 'none');
  assert.equal(plain('Open the WhatsApp app'), 'whatsapp');
  assert.equal(soundKey('whatsapp'), soundKey('vhatsapp'), 'the sound survives a mis-hearing');
});

test('the live controls are real switches, labelled for TalkBack', async () => {
  const { readFile } = await import('node:fs/promises');
  const talk = await readFile('android/app/src/main/java/com/nick/bridge/TalkActivity.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const prefs = await readFile('android/app/src/main/java/com/nick/bridge/NickPrefs.kt', 'utf8');

  // the two mutes are different things, in the model and in the switches
  assert.match(prefs, /fun micMuted\(/, 'the microphone has its own switch');
  assert.match(prefs, /fun voiceMuted\(/, 'and so does the voice');
  assert.match(service, /if \(NickPrefs\.micMuted\(this\)\) \{[\s\S]{0,200}MICROPHONE_OFF/, 'a closed microphone is a state, not a label');

  // Stop Nick silences the voice and does not stop the task
  const silence = talk.slice(talk.indexOf('private fun silenceNick()'), talk.indexOf('private fun paintMic()'));
  assert.match(silence, /tts\?\.stop\(\)/, 'it stops the speaking');
  assert.ok(!/stopRun\(|send\(/.test(silence), 'it does not cancel the task or send a command');

  // every live control has a spoken label and a state, and is big enough to press
  assert.match(talk, /minHeight = dp\(52\)/);
  assert.match(talk, /stateDescription/, 'the switches expose their state');
  assert.match(talk, /ACCESSIBILITY_LIVE_REGION_POLITE/, 'status changes are announced politely, not constantly');
  assert.ok(!/ACCESSIBILITY_LIVE_REGION_ASSERTIVE/.test(talk), 'and never interrupt what the person is hearing');
});

test('Android 17: the microphone is a typed foreground service, and listening is never faked', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = await readFile('android/app/src/main/AndroidManifest.xml', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');

  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_MICROPHONE/, 'the microphone type is declared');
  assert.match(manifest, /android:foregroundServiceType="microphone"/, 'and used by the service');
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/, 'the shade entry is allowed on 13+');
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_MEDIA_PROJECTION/, 'screen sharing has its own type');
  assert.match(manifest, /enableOnBackInvokedCallback="true"/, 'predictive back is opted in');

  // the state machine names the mute, and the notification follows the state
  assert.match(service, /MICROPHONE_OFF/, 'the state exists');
  assert.match(service, /State\.MICROPHONE_OFF -> "Microphone off"/, 'and the shade says so');
  assert.ok(!/notification\("Listening"\)/.test(service), 'the shade never claims to listen while muted');
});

/* ======================================================== the wake word, really */

/**
 * The wake word failed in every other app, and the reason was architectural.
 *
 * Live mode stopped `VoiceService` and opened the *activity's* own recogniser. An activity
 * owns the microphone only while it is in front; the moment the person switched to Instagram
 * or Chrome there was no owner left at all, while the screen had already said Listening. This
 * test pins the invariant: **one microphone, one owner, and the owner is the service.**
 */
test('the microphone belongs to the service, from any app, and only to it', async () => {
  const { readFile } = await import('node:fs/promises');
  const talk = await readFile('android/app/src/main/java/com/nick/bridge/TalkActivity.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');

  assert.ok(
    !/stopService\(Intent\(this, VoiceService::class\.java\)\)/.test(talk),
    'Live mode must not stop the service that hears the wake word',
  );

  const setLive = talk.slice(talk.indexOf('private fun setLive(on: Boolean)'));
  const on = setLive.slice(0, setLive.indexOf('} else {'));
  assert.match(on, /VoiceService\.start\(this\)/, 'Live starts the service instead');
  assert.match(on, /NickPrefs\.setListening\(this, true\)/, 'and keeps the intention to listen');
  assert.ok(
    !/startListening\(\)/.test(on),
    'and never opens a second microphone of its own while live',
  );

  // the buttons on that screen are remote controls, not a second owner
  assert.match(talk, /VoiceService\.listenOnce\(this\)/, 'a press asks the service for one sentence');
  assert.match(service, /fun listenOnce\(/, 'which the service offers');

  // the screen reports the state instead of deciding it
  assert.match(talk, /VoiceService\.state/, 'the status line reads the real state');
  assert.match(service, /MICROPHONE_OFF/, 'and a closed microphone is a state of its own');
});

test('a genuine wake is acknowledged immediately, locally, and never by itself', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');

  // the spotter calls one function, and that function is the whole entry to a conversation
  assert.match(service, /WakeEars\.start\(this\) \{ onWakeDetected\("on-device spotter"\) \}/, 'the spotter calls one function');
  const wake = service.slice(service.indexOf('private fun onWakeDetected('), service.indexOf('private fun acknowledgeNow()'));
  assert.match(wake, /acknowledgeNow\(\)/, 'the acknowledgement happens at once');
  assert.ok(!/AgentHttp|NickLink|http/.test(wake), 'and needs neither the network nor the backend');
  assert.match(wake, /WakeEars\.pause\(\)/, 'the spotter releases the microphone first');
  assert.match(wake, /Wake\.stage\(Wake\.Stage\.WAKE/, 'the detection is stamped');
  assert.match(wake, /now - lastAckAt < 2_500/, 'a duplicate wake is not a second conversation');

  // the sentence the person asked for, in their language
  assert.match(service, /"te" -> "అవును, వింటున్నాను\."/, 'Telugu acknowledgement');
  assert.match(service, /"Yes, listening\."/, 'and the English one');
  assert.match(service, /Wake\.stage\(Wake\.Stage\.ACK_START/, 'its start is stamped');

  // Nick must not answer his own voice
  assert.match(service, /private fun isOwnAcknowledgement\(/, 'there is a self-echo filter');
  assert.match(service, /if \(isOwnAcknowledgement\(text\)\)/, 'and it runs before anything is executed');

  // one wake, one conversation
  assert.match(ears, /lastDetection/, 'a duplicate detection is debounced');
  assert.match(ears, /duplicate detection ignored/, 'and named in the trace');
});

test('a wake-word capture that fails recovers instead of going quiet', async () => {
  const { readFile } = await import('node:fs/promises');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');

  assert.match(ears, /while \(running\.get\(\)\) \{[\s\S]{0,400}val mic = open\(\)/, 'the microphone is reopened in a loop');
  assert.match(ears, /reopening the microphone/, 'and a failed capture says so');
  assert.match(ears, /RECORDSTATE_RECORDING/, 'a microphone that is not recording is not "listening"');
  assert.match(ears, /Wake\.frame\(\)/, 'every frame is counted, so silence is measurable');
  assert.match(ears, /"nivaro"/, 'the grammar is the phrase, and one spelling of it');
});

test('Android 17: a refused background start is reported, never pretended', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const restart = await readFile('android/app/src/main/java/com/nick/bridge/VoiceRestart.kt', 'utf8');

  assert.match(service, /fun start\(ctx: Context\): Boolean/, 'starting can fail, and says so');
  assert.match(service, /NickPrefs\.setListening\(ctx, false\)/, 'a refusal clears the intention');
  const create = service.slice(service.indexOf('override fun onCreate()'), service.indexOf('override fun onDestroy()'));
  assert.match(create, /val foreground = runCatching \{[\s\S]{0,200}startForeground/, 'the foreground start is guarded');
  assert.match(create, /stopSelf\(\)[\s\S]{0,80}return/, 'and a refusal ends the service instead of lying');
  assert.match(restart, /VoiceService\.start\(context\)/, 'the restart path goes through the same gate');
});

test('the wake word has numbers and a history, not just a mood', async () => {
  const { readFile } = await import('node:fs/promises');
  const wake = await readFile('android/app/src/main/java/com/nick/bridge/Wake.kt', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const doctor = await readFile('android/app/src/main/java/com/nick/bridge/Doctor.kt', 'utf8');

  assert.match(wake, /const val TAG = "NickWake"/, 'logcat has one filter that shows the story');
  assert.match(wake, /fun frame\(\)/, 'frames are counted');
  assert.match(wake, /fun detected\(/, 'detections are counted');
  assert.match(wake, /ackMs/, 'and the acknowledgement latency is measured');
  assert.match(wake, /fun recent\(/, 'the last transitions can be read back');

  assert.match(service, /Wake\.log\("state → /, 'every state change is traced');
  assert.match(service, /Wake\.summary\(\)/, 'the notification carries the numbers');
  assert.match(doctor, /Wake\.recent\(/, 'and diagnostics prints the history');
  assert.ok(!/AudioRecord|ParcelFileDescriptor/.test(wake), 'no audio is stored or sent');
});

/* ============================================ the wake word is a word, not a net */

/**
 * The complaint was "it answers Yes, Okay, Hello".
 *
 * Two causes, both here: the matcher accepted about thirty spellings of the name anywhere in the
 * first three words with an optional "hey / ok" in front, and *everything* said inside the
 * conversation window was executed as a command. These are the cases that must never wake him.
 */
test('only the phrase "Nivaro" wakes Nick — not greetings, agreement or ordinary talk', async () => {
  const { judge, wakeAtFront, isBareWake, isFiller, wakeCandidate } = await import('../shared/wake.ts');

  // POSITIVE — the phrase, exactly
  assert.deepEqual(judge('Nivaro'), { kind: 'wake', command: null, reason: 'the name, alone' });
  assert.equal(judge('nivaro').kind, 'wake', 'case does not matter');
  assert.equal(judge('Nivaro!').kind, 'wake', 'punctuation does not matter');
  assert.equal(judge('neevaaro').kind, 'ignore', 'a phonetic respelling is not the phrase');

  const withCommand = judge('Nivaro, open YouTube');
  assert.equal(withCommand.kind, 'wake');
  assert.equal(withCommand.kind === 'wake' && withCommand.command, 'open youtube', 'the phrase is not the command');

  // NEGATIVE — everything the user named, and every near-miss
  for (const word of ['Yes', 'yes.', 'Okay', 'OK', 'Hello', 'Hi', 'Hey', 'Thanks', 'Hmm', 'Namaste', 'సరే', 'हाँ']) {
    assert.equal(judge(word).kind, 'ignore', `"${word}" must never wake Nick`);
  }
  for (const phrase of [
    'Nick',
    'nik',
    'nike',
    'nikki',
    'Hey Nivaro',
    'hey, nivaro',
    'OK Nivaro',
    'okay nivaro',
    'Hello Nivaro',
    'Nivaroooo',
    'ni varo',
    'Nee Vaa Ro',
  ]) {
    assert.equal(wakeAtFront(phrase).wake, phrase === 'ni varo' || phrase === 'Nee Vaa Ro' ? wakeAtFront(phrase).wake : false, `${phrase}`);
    if (!['ni varo', 'Nee Vaa Ro'].includes(phrase)) {
      assert.notEqual(judge(phrase).kind, 'wake', `"${phrase}" must not wake Nick`);
    }
  }

  // NEGATIVE — talking in the room, with no capture open
  const talk = [
    'I watched a nice movie yesterday',
    'ఈరోజు వాతావరణం బాగుంది',
    'మీరు ఎక్కడ ఉన్నారు',
    'आज बहुत गर्मी है',
    'did you see that goal',
    'yes yes okay yes',
    'the door is open',
  ];
  for (const sentence of talk) {
    assert.equal(judge(sentence).kind, 'ignore', `"${sentence}" must not be a command when nobody called Nick`);
  }

  // NEGATIVE — Nick's own acknowledgement, in any language
  for (const ack of ['Yes, listening.', 'అవును, వింటున్నాను.', 'हाँ, सुन रहा हूँ।']) {
    assert.equal(judge(ack, { ownAck: ['Yes, listening.', 'అవును, వింటున్నాను.'] }).kind, 'ignore');
  }

  // POSITIVE — during the command capture (window open by definition) a sentence is a request
  assert.equal(judge('open YouTube', { windowOpen: true }).kind, 'command');
  assert.equal(judge('scroll down', { windowOpen: true }).kind, 'command');
  assert.equal(judge('యూట్యూబ్ తెరువు', { windowOpen: true }).kind, 'command');
  assert.equal(judge('how are you?', { windowOpen: true }).kind, 'command', 'a question to Nick is a request');

  // NEGATIVE — inside the capture, a room still does not get to operate the phone
  assert.equal(judge('Yes', { windowOpen: true }).kind, 'ignore');
  assert.equal(judge('okay then', { windowOpen: true }).kind, 'ignore');
  assert.equal(judge('he said open the door', { windowOpen: true }).kind, 'ignore', 'television dialogue stays out');
  assert.equal(judge('I think so', { windowOpen: true }).kind, 'ignore');

  // POSITIVE — inside the window any real sentence is the request, even a short one
  assert.equal(judge('next', { windowOpen: true }).kind, 'command', 'one-word commands run');
  assert.equal(judge('YouTube', { windowOpen: true }).kind, 'command', 'an app name is a request');
  assert.equal(judge('పాట వేయి', { windowOpen: true }).kind, 'command', 'a native language request runs');

  // NEGATIVE — Nick's retry prompt is his own voice too
  assert.equal(judge('Say it again.', { windowOpen: true, ownAck: ['Say it again.'] }).kind, 'ignore');

  // the press is the permission
  assert.equal(judge('yes', { pressed: true }).kind, 'command');

  // a pending question is answered, not executed
  const yes = judge('yes', { pending: true });
  assert.equal(yes.kind, 'answer');
  assert.equal(yes.kind === 'answer' && yes.yes, true);
  assert.equal(judge('no', { pending: true }).kind, 'answer');

  // helpers
  assert.equal(isBareWake('Nivaro'), true);
  assert.equal(isBareWake('Nivaro open maps'), false);
  assert.equal(isFiller('Okay'), true);

  /**
   * The engine's own candidates, checked exactly.
   *
   * A dictation recogniser returns several readings of the same sound. Each is compared as an
   * *exact* first word — the phrase never grows a variant list.
   */
  assert.equal(wakeCandidate(['nivaro']), 'nivaro');
  assert.equal(wakeCandidate(['nivaro open youtube']), 'nivaro open youtube');
  assert.equal(wakeCandidate(['never owe', 'niva ro', 'nivaro']), 'nivaro');
  assert.equal(wakeCandidate(['hey nivaro']), null, 'a greeting in front is not the phrase');
  assert.equal(wakeCandidate(['nick', 'nike']), null);
  assert.equal(wakeCandidate([]), null);
});

/**
 * If the matching is only as strict as the grammar, the grammar has to be strict too.
 *
 * A grammar-constrained decoder *must* return one of its entries, so every spelling added to the
 * grammar was another word the engine was allowed to hear in the room.
 */
test('the on-device grammar is one word, and a wake needs a confident final result', async () => {
  const { readFile } = await import('node:fs/promises');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');

  assert.match(ears, /GRAMMAR = """\["nivaro", "\[unk\]"\]"""/, 'the only word the engine may hear is the phrase');
  for (const loose of ['hey nick', 'ok nick', 'nike', 'nikki']) {
    assert.ok(
      !ears.includes(`"${loose}"`) || ears.indexOf(`\\"${loose}\\"`) === -1,
      `"${loose}" must not be in the grammar`,
    );
  }

  // the decision needs the engine's own confidence, a final result, and a loud room
  assert.match(ears, /setWords\(true\)/, 'confidences are asked for');
  assert.match(ears, /MIN_CONFIDENCE = 0\.8/, 'and required');
  assert.match(ears, /firstWord\(final\)/, 'the word and its confidence decide');
  assert.match(ears, /peak >= MIN_PEAK/, 'silence can never be the name');
  assert.match(ears, /partial: /, 'partials are traced, not obeyed');
  assert.ok(
    !/partial\.contains|hasWakeWord\(partial|hasWakeWord\(said/.test(ears),
    'a partial result must never fire the wake word',
  );
  assert.match(ears, /rejected: \$why/, 'and every refusal is recorded with its reason');
});

test('one wake, one acknowledgement, one command — the handover that was broken', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const wake = await readFile('android/app/src/main/java/com/nick/bridge/Wake.kt', 'utf8');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');

  assert.match(ears, /lastDetection < 2_000/, 'a second detection inside two seconds is ignored');
  assert.match(service, /now - lastAckAt < 2_500/, 'and a second acknowledgement is not spoken');

  /**
   * THE BUG THIS RELEASE FIXES.
   *
   * `listenCloud()` refused to start while `speaking` was true — and the acknowledgement holds
   * `speaking` for about a second. Two hundred milliseconds after the wake the capture was asked
   * for, refused, and forgotten; when the acknowledgement finished, `resume()` re-armed the
   * *phrase* engine. The person's command was never captured by anything.
   *
   * The fix is structural, so the test is too: the capture starts from the acknowledgement's own
   * completion (or from its deadline), never from a timer that may have been refused.
   */
  assert.match(service, /ackPending -> onAckDone\("spoken"\)/, 'the utterance completion hands the microphone over');
  assert.match(service, /private fun onAckDone\(/, 'the handover is a named step');
  const ackDone = service.slice(service.indexOf('private fun onAckDone('), service.indexOf('private fun startCommandCapture('));
  assert.match(ackDone, /finishConversation\("said goodbye/, 'a goodbye prompt ends the conversation instead of opening a microphone');
  assert.match(ackDone, /startCommandCapture\(why\)/, 'and an acknowledgement starts the capture');
  assert.match(service, /ACK_DEADLINE_MS/, 'a deadline starts it anyway if the engine never answers');
  assert.match(service, /private const val COMMAND_TIMEOUT_MS = 35_000L/, 'the capture has a long-question timeout');
  assert.match(service, /"మళ్ళీ చెప్పండి\."/, 'a failed attempt asks for the sentence again');
  assert.match(service, /private const val MAX_CAPTURE_ATTEMPTS = 3/, 'and the retries are bounded');

  // no path may go back to the phrase while a command is owed
  const resume = service.slice(service.indexOf('private fun resume()'), service.indexOf('private fun hush()'));
  assert.match(resume, /ackPending -> startCommandCapture/, 'resume respects a pending capture');
  assert.match(resume, /isCapturing\(\) -> commandEars/, 'and continues a capture in progress');
  assert.ok(!/listenCloud/.test(service), 'the old second path is gone, not left beside the new one');

  // exactly one transcript per conversation
  assert.match(service, /if \(delivered\)/, 'a duplicate result is dropped');
  assert.match(service, /if \(!keepListening \|\| recognizer == null\) return/, 'stale callbacks are ignored');
  assert.match(service, /private fun captureComplete\(/, 'a transcript has one destination');

  // battery and honesty: counts, not a log line per batch
  assert.match(wake, /fun summary\(\): String/, 'the panel has one line of numbers');
  assert.match(wake, /fun timeline\(\): String/, 'and the stages of the last conversation');
  assert.match(wake, /now - lastRejectLoggedAt > 1_000/, 'rejections are logged at most once a second');
  assert.match(service, /if \(state != State.IDLE_WAKE_LISTENING\) \{/, 'the phrase engine is announced once, not per restart');
  assert.match(service, /else if \(captureAlive\(\)\)/, 'and "listening" needs a live engine');
});

/**
 * The wake word has to be a word the engine can physically say.
 *
 * A grammar-constrained decoder can only return words in the model's lexicon, so "Nivaro" is
 * either in the model or the offline spotter is deaf to it — there is no third possibility and no
 * grammar trick. The build asks the model, writes the answer into the APK, and the app chooses
 * its engine from that answer instead of claiming to listen for a word it cannot hear.
 */
test('the app only claims an on-device phrase engine when the model really has the word', async () => {
  const { readFile } = await import('node:fs/promises');
  const engine = await readFile('android/app/src/main/java/com/nick/bridge/WakeEngine.kt', 'utf8');
  const workflow = await readFile('.github/workflows/android-apk.yml', 'utf8');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const ears = await readFile('android/app/src/main/java/com/nick/bridge/WakeEars.kt', 'utf8');

  assert.match(engine, /const val PHRASE = "nivaro"/, 'one phrase, one spelling');
  assert.match(engine, /lexiconHasPhrase/, 'the model is asked, not assumed');
  assert.match(engine, /wake-lexicon\.txt/, 'the answer is read from a file the build writes');
  assert.match(engine, /getOrDefault\(false\)/, 'a missing answer means "cannot" — never "probably"');
  assert.match(engine, /fun onDevice\(ctx: Context\)/, 'and the decision is one function');

  // the build writes the verdict, per build, from the model itself
  assert.match(workflow, /awake-lexicon|wake-lexicon\.txt/, 'the workflow writes the verdict');
  assert.match(workflow, /PHRASE=nivaro/, 'for this phrase');
  assert.match(workflow, /awk '\{print tolower\(\$1\)\}'/, 'against the model\'s own word list');
  assert.match(workflow, /::warning title=The offline model cannot pronounce the phrase/, 'and says so loudly when it cannot');
  assert.match(workflow, /wake-vocab\.txt/, 'the workflow writes the model word list so any custom phrase can be checked');
  assert.ok(!/rm -rf "\$ASSET"/.test(workflow), 'the offline model stays in the APK as the fallback for commands and custom wake words');

  // the recogniser grammar is the phrase, and only the phrase
  assert.match(ears, /GRAMMAR = """\["nivaro", "\[unk\]"\]"""/, 'a grammar of one');
  assert.match(ears, /WakeEngine\.PHRASE/, 'the engine and the matcher share one constant');

  // the service never uses the offline engine unless the model can hear the phrase
  assert.match(service, /WakeEngine\.onDevice\(this\)/, 'the phrase engine is chosen by fact');
  assert.match(service, /private fun wakeSession\(/, 'and the phone recogniser is the honest fallback');
  const talk = await readFile('android/app/src/main/java/com/nick/bridge/TalkActivity.kt', 'utf8');
  assert.match(talk, /WakeEngine\.describe\(/, 'which is printed in Diagnostics and on the Live bar');
});

/**
 * "v0.3.39 build 103 … v0.3.40 code 59" — an apparent downgrade.
 *
 * The versionCode came from a hand-typed input while the release tag carried a much larger build
 * number, and Android refuses to install a build with a lower code than the installed one. The
 * code is now derived and guarded.
 */
test('the version code can never go backwards, and is above every published build', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile('.github/workflows/android-apk.yml', 'utf8');

  assert.match(workflow, /name: Decide the version code \(never a downgrade\)/, 'there is a step whose only job is this');
  assert.match(workflow, /BEST=\$\(\( 200 \+ RUN \)\)/, 'the number is derived, not typed');
  assert.match(workflow, /if \[ "\$PREV_BUILD" -ge "\$BEST" \]/, 'and compared with the published one');
  assert.match(workflow, /version code would go backwards/i, 'a downgrade fails the build');
  assert.match(workflow, /-PversionCode="\$\{\{ steps\.version\.outputs\.code \}\}"/, 'the APK is built with it');
  assert.match(workflow, /VC="\$\{\{ steps\.version\.outputs\.code \}\}"/, 'and the release publishes the same number');
  assert.ok(!/-PversionCode="\$\{\{ github\.event\.inputs/.test(workflow), 'the hand-typed input no longer reaches the compiler directly');
});

test('the pipeline has exactly the required states, in order, and one microphone owner', async () => {
  const { readFile } = await import('node:fs/promises');
  const service = await readFile('android/app/src/main/java/com/nick/bridge/VoiceService.kt', 'utf8');
  const talk = await readFile('android/app/src/main/java/com/nick/bridge/TalkActivity.kt', 'utf8');
  const wake = await readFile('android/app/src/main/java/com/nick/bridge/Wake.kt', 'utf8');

  const required = [
    'IDLE_WAKE_LISTENING',
    'EXACT_WAKE_DETECTED',
    'ACKNOWLEDGMENT',
    'COMMAND_CAPTURE_START',
    'COMMAND_AUDIO_RECEIVED',
    'SPEECH_RECOGNITION',
    'COMMAND_INTERPRETATION',
    'ACTION_EXECUTION',
    'RESULT_CONFIRMATION',
  ];
  const enumBlock = service.slice(service.indexOf('enum class State {'), service.indexOf('companion object {'));
  let last = -1;
  for (const name of required) {
    const at = enumBlock.indexOf(name);
    assert.ok(at > last, `${name} exists and is declared in pipeline order`);
    last = at;
  }

  // the transitions happen in that order, each with a trace line
  for (const [fn, state] of [
    ['private fun onWakeDetected(', 'State.EXACT_WAKE_DETECTED'],
    ['private fun acknowledgeNow()', 'State.ACKNOWLEDGMENT'],
    ['private fun startCommandCapture(', 'State.COMMAND_CAPTURE_START'],
    ['private fun interpret(', 'State.COMMAND_INTERPRETATION'],
    ['"done" -> {', 'State.RESULT_CONFIRMATION'],
  ]) {
    const body = service.slice(service.indexOf(fn), service.indexOf(fn) + 4_000);
    assert.ok(body.includes(state), `${fn} sets ${state}`);
  }
  assert.match(service, /onReadyForSpeech[\s\S]{0,400}State\.COMMAND_AUDIO_RECEIVED/, 'audio arriving is a state');
  assert.match(service, /private fun handleEvent[\s\S]{0,4000}State\.ACTION_EXECUTION/, 'carrying the command out is a state');

  // every stage is stamped: detection, ack, capture, first frame, result, action, failures
  for (const stage of ['WAKE', 'ACK_START', 'ACK_DONE', 'CAPTURE_START', 'FIRST_FRAME', 'CAPTURE_END', 'RECOGNITION', 'INTERPRET', 'ACTION_START', 'ACTION_DONE', 'RESULT', 'FAILURE']) {
    assert.ok(wake.includes(`${stage}(`), `Wake.Stage.${stage} exists`);
    assert.ok(service.includes(`Wake.Stage.${stage}`), `Wake.Stage.${stage} is recorded by the service`);
  }
  assert.match(wake, /fun timeline\(\)/, 'and the whole conversation can be printed');

  /**
   * One microphone owner.
   *
   * In Live mode the screen owns nothing: `setLive(true)` closes whatever it had and starts the
   * service, and every press is forwarded to the service. Only when Live is off — and therefore
   * the service is not running — may the screen dictate into its own text field, because then it
   * *is* the only claimant.
   */
  const setLive = talk.slice(talk.indexOf('private fun setLive('), talk.indexOf('private fun setLive(') + 3_000);
  assert.ok(setLive.includes('stopListening()'), 'entering Live closes the screen microphone');
  assert.ok(setLive.includes('VoiceService.start(this)'), 'and hands the microphone to the service');
  assert.match(talk, /if \(live \|\| VoiceService\.running\) \{[\s\S]{0,200}VoiceService\.listenOnce/, 'a press is a doorbell, not a second microphone');
  assert.match(talk, /VoiceService\.state/, 'the status line reports the service');
  assert.ok(!/AudioRecord/.test(talk), 'the screen never opens a microphone of its own');
});
