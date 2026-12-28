/**
 * The conversation language must survive a follow-up.
 *
 * The server knew the language of the talk but did not pass it to the agent, so an English
 * command inside a Telugu, Hindi, Tamil or Kannada talk was planned and answered in English.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner } from '../shared/agent/runner.ts';
import { OfflinePlanner, LlmPlanner } from '../shared/agent/planner.ts';
import { languageRequest } from '../shared/lang.ts';

test('a language switch can be asked for by name or in the language itself', () => {
  assert.equal(languageRequest('speak in English'), 'en');
  assert.equal(languageRequest('ఇప్పుడు తెలుగులో మాట్లాడు'), 'te');
  assert.equal(languageRequest('now speak Hindi'), 'hi');
  assert.equal(languageRequest('speak in Tamil'), 'ta', 'Tamil can be asked for by name');
  assert.equal(languageRequest('speak in Kannada'), 'kn');
  assert.equal(languageRequest('தமிழில் பேசு'), 'ta');
  assert.equal(languageRequest('ಕನ್ನಡದಲ್ಲಿ ಮಾತನಾಡು'), 'kn');
});

test('a remembered conversation language reaches the planner for English follow-ups', async () => {
  const seen: Array<{ goal: string; lang?: string | null }> = [];
  const spy = {
    name: 'spy',
    canRepair: false,
    plan: async (ctx: { goal: string; lang?: string | null }) => {
      seen.push({ goal: ctx.goal, lang: ctx.lang });
      return { say: 'సరే.', steps: [], source: 'llm' as const };
    },
    repair: async () => null,
  };
  const device = { observe: () => ({ title: 'Home', nodes: [] }) } as never;
  await new AgentRunner({ device, planner: spy as never, lang: 'te', onEvent: () => {} }).run('scroll down');
  assert.equal(seen[0].lang, 'te', 'the server language reaches the planner');

  const prompts: string[] = [];
  const llm = new LlmPlanner((async (messages: Array<{ role: string; content: unknown }>) => {
    prompts.push(String(messages[1].content));
    return JSON.stringify({ say: 'స్క్రోల్ చేస్తున్నాను.', steps: [{ verb: 'scroll', direction: 'down', amount: 0 }] });
  }) as never);
  await llm.plan({
    goal: 'scroll down',
    lang: 'te',
    screen: { title: 'Home', nodes: [] },
    media: [],
    memory: [],
    history: [],
    conversation: [],
    done: [],
  } as never);
  assert.match(prompts[0], /speaking Telugu/i, 'an English follow-up is planned in the remembered Telugu');

  const base = { screen: { title: 'Home', nodes: [] } as never, media: [], memory: [], history: [] };
  const offline = new OfflinePlanner();
  const hello = await offline.plan({ ...base, goal: 'hello', lang: 'hi' } as never);
  assert.match(hello.say, /[\u0900-\u097F]/, 'a greeting in a Hindi conversation is answered in Hindi');
  const lost = await offline.plan({ ...base, goal: 'xyzzy plugh', lang: 'ta' } as never);
  assert.match(lost.say, /[\u0B80-\u0BFF]/, 'and an unheard sentence is answered in the remembered language');
});
