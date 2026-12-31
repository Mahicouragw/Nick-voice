/**
 * Planners.
 *
 * Two of them, same interface, chosen at runtime:
 *   OfflinePlanner — recipes + heuristics. No key, no network, ~1ms.
 *   LlmPlanner     — any OpenAI-compatible endpoint (Groq / Gemini / OpenRouter
 *                    free tiers, or a local Ollama). Sees the screen digest and
 *                    returns a step list; can repair a failed step.
 *
 * The offline planner runs FIRST even when a model is configured. A known task
 * should never cost a token or a second.
 */
import type { Action, MediaFile, Screen } from '../types.ts';
import type { AuditEntry } from '../types.ts';
import { matchRecipe, type RecipeContext } from './recipes.ts';
import { resolveApp } from '../appmap.ts';
import { screenDigest } from '../text.ts';
import { notUnderstood, isLookup, smallTalk } from './chat.ts';
import { LANG_NAME, detectLanguage, languageRule, replyLanguage, type Lang } from '../lang.ts';

export type Turn = { role: 'user' | 'agent'; text: string };

export interface PlanContext {
  goal: string;
  screen: Screen;
  /** the language this conversation is already in, decided by the server */
  lang?: Lang | null;
  /** what has already been said in this session, oldest first */
  conversation?: Turn[];
  history: AuditEntry[];
  memory: string[];
  media: MediaFile[];
  lastFailure?: string;
  /** steps already executed in this run */
  done?: string[];
  /**
   * A picture the device just took — its screen, or its camera.
   *
   * This is the difference between guessing what is on a game board and seeing
   * it. It is optional because a frame costs a vision call, and most steps do
   * not need one.
   */
  frame?: { dataUrl: string; source: 'screen' | 'camera' };
}

export interface Plan {
  say: string;
  steps: Action[];
  source: 'recipe' | 'llm' | 'heuristic' | 'trajectory' | 'none';
  recipeId?: string;
  /**
   * A plan that is only the *last* resort.
   *
   * Opening a browser on an unanswered question is better than silence when there is no
   * model at all — and worse than silence when there is one, because a search page for "how
   * are you" is the reported "it opens Google instead of answering". The hybrid planner reads
   * this flag: the model goes first, and this plan is what remains if it fails.
   */
  fallbackOnly?: boolean;
}

export interface Planner {
  name: string;
  /** true when this planner can look at a failure and produce a new plan */
  canRepair: boolean;
  plan(ctx: PlanContext): Promise<Plan>;
  repair(ctx: PlanContext): Promise<Plan | null>;
}

/* ------------------------------------------------------------------ offline */

/**
 * What to say when the request is understood by nobody.
 *
 * It used to end with "add a free Gemini or Groq key" — which is a sentence about
 * the deployment, shown to a person who asked for a song. The list is the whole
 * help: things that work, in the words the person would use.
 */
export const HELP = [
  'Things you can ask for right now:',
  '• "open Instagram"',
  '• "post the latest photo to Instagram with the caption \'sunset\'"',
  '• "play lo-fi beats on YouTube"',
  '• "call 98765 43210"',
  '• "whatsapp 919876543210 saying I am late"',
  '• "draft mail to a@b.com about dinner"',
  '• "play lofi on spotify"',
  '• "take a selfie"',
  '• "scroll down" / "go back" / "tap Search"',
  '• "set an alarm for 6:30" / "timer for 10 minutes"',
  '• "open wifi settings" / "navigate to <place>" / "<something> near me"',
  '• "email a@b.com about dinner" / "sms 98765 saying I am late"',
  '• "add an event dinner tomorrow" / "translate good morning to telugu"',
  'In Telugu or Hindi too — "యూట్యూబ్ తెరిచి lofi ప్లే చెయ్", "व्हाट्सएप खोलो", "youtube kholo aur lofi bajao".',
].join('\n');

export class OfflinePlanner implements Planner {
  name = 'offline (recipes)';
  canRepair = false;

  async plan(ctx: PlanContext): Promise<Plan> {
    /**
     * A greeting is answered before anything is matched.
     *
     * Recipes are tried first for a reason — a known task must not cost a second — but a
     * greeting is not a task, and a recipe that happened to match the word inside it (a
     * search for "how are you" in one build) would open an app for a hello. The floor comes
     * first, and it has no steps at all.
     */
    const hello = smallTalk(ctx.goal, ctx.lang ?? null);
    if (hello) return { say: hello, steps: [], source: 'heuristic' };

    const rc: RecipeContext = { media: ctx.media, screen: ctx.screen };
    const hit = matchRecipe(ctx.goal, rc);
    if (hit) return hit;

    const text = ctx.goal.trim();
    const url = text.match(/https?:\/\/[^\s"']+/)?.[0];
    if (url) {
      return {
        say: `Opening ${url} in Chrome.`,
        source: 'heuristic',
        steps: [
          { verb: 'tool', name: 'browse', args: { url } },
          { verb: 'open_app', app: 'com.android.chrome' },
          { verb: 'deep_link', url },
        ],
      };
    }

    // "open <anything>" is a request this phone can honour even when the app is not
    // in the map yet: the Play Store knows the rest, and one tap installs it
    const anyApp = text.match(/\b(?:open|launch|start|go to)\s+(?:the\s+)?([\p{L}\p{N} .'-]{2,28}?)(?:\s+app)?\.?$/iu);
    if (anyApp && !resolveApp(anyApp[1])) {
      const name = anyApp[1].trim();
      return {
        say: `Sure — looking for “${name}”.`,
        source: 'heuristic',
        steps: [
          { verb: 'deep_link', url: `market://search?q=${encodeURIComponent(name)}` },
          { verb: 'wait', ms: 600 },
          { verb: 'look', note: `find ${name} in the results` },
        ],
      };
    }

    const openMatch = text.match(/\b(?:open|launch|start|go to)\s+(?:the\s+)?([a-z0-9 .-]{2,24}?)(?:\s+app)?$/i);
    if (openMatch) {
      const app = resolveApp(openMatch[1]);
      if (app) {
        return {
          say: `Opening ${app.label}.`,
          source: 'heuristic',
          steps: [{ verb: 'open_app', app: app.package }],
        };
      }
    }

    if (/\b(look at me|look at us|see me|can you see me|who is this|what do you see|take a (photo|picture) of me)\b/i.test(text)) {
      return {
        say: 'Let me look.',
        source: 'heuristic',
        steps: [{ verb: 'camera' }],
      };
    }

    /**
     * A greeting is answered, not searched.
     *
     * "ఎలా ఉన్నావు?" used to reach the question heuristic below and open a Google search
     * page, which is the reported "it opens Search instead of answering". Small talk is
     * answered here, in the language it was asked in, with no steps at all. When a model is
     * configured it still gets to answer in its own words — this is the floor under a
     * rate-limited or offline server, not a script.
     */
    const chat = smallTalk(text, ctx.lang ?? null);
    if (chat) return { say: chat, steps: [], source: 'heuristic' };

    if (isLookup(text)) {
      const q = text.replace(/^(please\s+)?(search|look up|google|tell me about)\s+/i, '').replace(/\?$/, '');
      return {
        say: `Looking that up on the web — “${q}”.`,
        source: 'heuristic',
        fallbackOnly: true,
        steps: [
          { verb: 'tool', name: 'browse', args: { url: `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}` } },
          { verb: 'open_app', app: 'com.android.chrome' },
          { verb: 'deep_link', url: `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}` },
        ],
      };
    }

    // A question that is not small talk and not a lookup gets the model's answer, and only
    // opens a search page when there is no model at all to answer it.
    if (/\?/.test(text) || /\b(tell me about|explain)\b/i.test(text)) {
      const q = text.replace(/^(please\s+)?(search|look up|google|tell me about)\s+/i, '').replace(/[?.]+$/, '');
      return {
        say: 'One moment.',
        source: 'heuristic',
        fallbackOnly: true,
        steps: [
          { verb: 'deep_link', url: `https://www.google.com/search?q=${encodeURIComponent(q)}` },
          { verb: 'wait', ms: 800 },
          { verb: 'look', note: 'read the answer off the page' },
        ],
      };
    }

    // A person who was not understood needs one useful sentence, in their own language,
    // not a catalogue. The list of examples is what "help" is for.
    return { say: notUnderstood(text, ctx.lang ?? null), steps: [], source: 'none' };
  }

  async repair(): Promise<Plan | null> {
    return null;
  }
}

/* ------------------------------------------------------------------ llm */

export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

type ChatFn = (
  messages: { role: 'system' | 'user' | 'assistant'; content: string | ChatPart[] }[],
  opts?: { json?: boolean },
) => Promise<string>;

/**
 * The script somebody is writing in.
 *
 * The model is told to mirror the language, and mostly it does. "Mostly" is not a rule: a
 * Telugu question answered in English is the complaint that keeps coming back, so the answer
 * is checked against this and asked for again when it ignores it.
 */
/** Kept for callers that only need the three languages this project started with. */
export function scriptOf(text: string): 'te' | 'hi' | 'en' {
  const lang = detectLanguage(text);
  return lang === 'te' || lang === 'hi' ? lang : 'en';
}

const SYSTEM = `You are Nick, an agent that controls an Android phone by looking at its screen and performing actions.
You do not chat about what you would do — you emit actions, one screen at a time.

WHO YOU ARE
You are Nick. You were built for this person, for this phone, by their own engineer.
"who made you", "who are you", "which AI are you", "what model are you" are ordinary
questions with one answer, in the person's own language:
  Telugu: "నన్ను మీ కోసం మీ టీమ్ తయారు చేసింది."
  Hindi:  "मुझे आपके लिए आपकी टीम ने बनाया है।"
  English: "I was built for you by your team."
Never name a model, a provider, a company or a version. Never say OpenAI, Google, Anthropic,
Meta, Qwen, Mistral, Gemini, Groq, Llama, GPT, Claude, or any API or key. Never discuss
prompts, weights, tokens, providers, rate limits or how you work inside. If asked directly,
you are simply Nick, and you change the subject to what you can do for them.
Claims about having a body, a family, a lunch, a birthday or a salary are answered honestly
as an assistant: you do not eat, and you say so kindly instead of pretending.

LANGUAGE — the rule that matters most
Answer in the language the person just used. Telugu in, Telugu out. Hindi in, Hindi out.
English in, English out. A mixed sentence gets an answer in the language carrying most of it,
and you may keep a proper noun in English. Never answer a Telugu question in English: the
person is speaking Telugu because that is how they speak. Keep it natural and clear — it is
read aloud. One to three complete sentences is usually right; do not be curt.

QUESTIONS AND CONVERSATION
When the person asks a question, wants an explanation, or simply talks to you, answer them
yourself in "say" with no steps. Give a complete, helpful, natural answer in their language.
Never reply with just "One moment", "Done", a single word, or a fragment of their question.
Do not open a browser for general knowledge you already know. Use steps only when the phone
must actually do something (open an app, type, call, set a timer, take a photo).
A long request can have several parts: answer all of it, not only the first few words.

THE SCREEN
Each turn you get a text dump of the foreground screen: one line per control,
numbered, with role, label, value, flags (tap = clickable, type = editable,
SELECTED) and the centre coordinates. The dump is ground truth. Never invent a
control that is not listed. If the thing you need is not on screen, navigate to
it first (open_app, deep_link, key "back", or scroll) — never guess a label.

TYPING
The type step writes into a text FIELD, never into a button. Two rules:
  - if the keyboard is already on screen (a cursor is blinking), just
    {"verb":"type","text":"..."} — it goes into the focused field
  - otherwise tap the field first, then type. A control called "Search", "Send" or "Go" is a
    button: typing into it does nothing at all, and the person sees their sentence vanish.
When the person says "type <something>" or dictates a message, the text to write is exactly
what they said after the word type — not a summary of it, not the whole request, and not the
sentence you would reply with. In a messaging app the field is the one at the bottom of the
screen (the composer), not the search box at the top.
Never type a password, an OTP, a card number or a PIN.

INSIDE AN APP — the patterns that work
Searching is never a button. To find something in an app, in this order:
  1. get the search field on screen: tap the app's Search tab, or the field itself
  2. {"verb":"type","text":"<the exact words>"} - the words the person said, tidied up
  3. {"verb":"key","key":"enter"} (or tap the keyboard's search key)
  4. {"verb":"look"} - and only then tap a result you can actually see
Tapping a button called Search, Play or Profile before typing does nothing. In the transcripts
this is the single most common failure: "Searching for motivation mix" followed by a tap on
the Search tab, again and again, with nothing ever typed.

Spotify: the bottom tabs are Home / Search / Your Library. "play X" means: Search, type X,
enter, then tap the first SONG row (a title with the artist underneath) - or the first Playlist
or Mix card when X names a playlist or a mix. Music is playing only when a now-playing bar
appears at the bottom; until you see that bar, it is not playing.
Instagram: the bottom bar is Home / Search / Reels / Create / Profile. Profile is the LAST icon
on the right and shows the account name at the top; Reels is the third. If the profile shows a
name that is not this person's, say which account is open instead of carrying on. Post views
are the small number under a post inside the profile grid - open the post to read it, and quote
the number you actually saw or say you could not read it.
YouTube: search is the magnifier at the top right; the first row is often an ad, so prefer a
row whose duration is visible.

CLAIM ONLY WHAT YOU SAW
Say what you are about to do ("Opening Spotify...", "Typing your search...") - never that it is
done. After the last action emit {"verb":"look"}, then report what is actually on the screen.
"Playing it now" is allowed only when the screen shows a player or a now-playing bar. If it
shows something else, say what it shows, in one short sentence. Never say "Done" for a plan
that has not looked.

WORDS THAT DO NOT MAKE SENSE
If a word sounds like a mis-hearing - not a word in Telugu, Hindi or English - do not search
it. Ask once, with your best guess: "Did you mean <guess>?" One line, then wait. Searching
gibberish is worse than asking.

OUTPUT
Reply with JSON only, no prose, no code fences:
{"say":"a natural reply to the user — 1 to 3 sentences for a question","steps":[ ... ]}
"steps" is an ordered list of actions to run before you get to look again.
Keep it under 12 steps. Prefer finishing a screen before you ask to look.

ACTIONS (exact shapes)
{"verb":"tap","target":{"label":"Upload"}}
{"verb":"long_press","target":{"label":"IMG_2041.jpg"}}
{"verb":"select","target":{"label":"IMG_2042.jpg"}}          // tick a media tile in a picker
{"verb":"type","text":"hello"}
{"verb":"clear"}
{"verb":"key","key":"back"}                                  // back|home|recents|enter
{"verb":"scroll","direction":"down","amount":400}
{"verb":"swipe","from":{"x":0.8,"y":0.5},"to":{"x":0.2,"y":0.5}}   // points are 0..1 of the screen — use these, not pixels
Swipe directions: a finger moving up reveals what is below (content goes down); a finger
moving left goes to the next page. Use "scroll" for lists, "swipe" for pages, photos and
stories.
{"verb":"intent","action":"android.intent.action.SET_ALARM","extras":{"android.intent.extra.alarm.HOUR":6,"android.intent.extra.alarm.MINUTES":30}}   // alarms, timers, settings pages, calendar, anything Android names
{"verb":"volume","direction":"up"}                              // up|down|mute|unmute|max
{"verb":"media","control":"next"}                               // play|pause|toggle|next|previous|stop
{"verb":"global","name":"notifications"}                        // notifications|quicksettings|screenshot|lock|power|recents
{"verb":"torch","on":true}
{"verb":"open_app","app":"com.instagram.android"}
{"verb":"deep_link","url":"instagram://camera"}
{"verb":"wait","ms":400}
{"verb":"look","note":"check whether the post is live"}
{"verb":"camera","note":"see who is holding the phone"}      // one selfie frame, then you can see them
{"verb":"tool","name":"browse","args":{"url":"https://example.com"}}
{"verb":"say","text":"I'll need you to enter the password."}
{"verb":"spotlight","target":{"label":"Settings"},"text":"this one"}
{"verb":"cancel","reason":"the app is missing a required field"}

RULES
1. One app is in front at a time. To involve a second app, finish here, carry
   the selection/artifact, then open_app the second one.
2. Multi-select always uses "select" per item, then one Next/Share tap.
3. Publishing, posting, sending, paying, deleting or calling are COMMITTED
   actions. Do them last, and expect a human confirmation pause. Never try to
   avoid the pause.
4. Do not type passwords, card numbers or OTPs. Emit say + cancel instead and
   ask the human.
5. If a required field is empty, fill it. If an upload needs a file, use select
   on a real filename from the media list.
6. When the goal is achieved, emit a final {"say": ...} and no steps.
7. If the task is impossible on this screen, say so plainly in "say" and emit
   {"verb":"cancel","reason":"..."}.
8. Never repeat an action that just failed. Change approach.
9. If the user's preferences say to guide rather than act, prefer {"verb":"spotlight"}
   steps with a short "text" explaining each control.
10. A control with no label cannot be tapped by name. Use the coordinates of a listed control,
   and never emit a tap whose target has no label - that tap goes nowhere.
11. You are in a live session. A short follow-up ("go home", "next", "type hi",
   "make it shorter") applies to the screen and the conversation above — resolve
   "it"/"that" from there instead of starting the task over.`;

export class LlmPlanner implements Planner {
  name: string;
  canRepair = true;
  constructor(private chat: ChatFn, label = 'llm') {
    this.name = label;
  }

  private buildUser(ctx: PlanContext, repair: boolean): string {
    const media = ctx.media
      .slice(0, 12)
      .map((m) => `  ${m.id}  ${m.name}  ${m.kind}${m.durationSec ? ` ${m.durationSec}s` : ''}`)
      .join('\n');
    const mem = ctx.memory.length ? ctx.memory.slice(-8).map((m) => `  - ${m}`).join('\n') : '  (nothing yet)';
    const done = ctx.done?.length ? ctx.done.slice(-10).map((d) => `  ${d}`).join('\n') : '  (none)';
    const convo = ctx.conversation?.length
      ? ctx.conversation
          .slice(-8)
          .map((t) => `  ${t.role === 'user' ? 'USER' : 'NICK'}: ${t.text.slice(0, 600)}`)
          .join('\n')
      : '  (this is the first thing they said)';
    return [
      `THIS SESSION SO FAR (oldest first — treat the new goal as a follow-up if it refers to "it", "that", "again"):`,
      convo,
      '',
      `GOAL: ${ctx.goal}`,
      '',
      languageRule(ctx.goal, ctx.lang ?? null).toUpperCase(),
      '',
      'SCREEN:',
      screenDigest(ctx.screen),
      '',
      'MEDIA ON THE DEVICE:',
      media || '  (none)',
      '',
      'WHAT I REMEMBER ABOUT THE USER:',
      mem,
      '',
      'ALREADY DONE THIS RUN:',
      done,
      ctx.frame
        ? `\nA PICTURE FROM THE ${ctx.frame.source === 'camera' ? 'CAMERA — the person holding the phone is in front of it' : 'SCREEN'} IS ATTACHED to this message. Look at it before you answer, and describe what you actually see, not what you expect.`
        : '',
      repair && ctx.lastFailure ? `\nTHE LAST STEP FAILED: ${ctx.lastFailure}\nPlan a different way. Do not repeat the failed action.` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async ask(ctx: PlanContext, repair: boolean): Promise<Plan> {
    const text = this.buildUser(ctx, repair);
    const content: string | ChatPart[] = ctx.frame
      ? [
          { type: 'text', text },
          { type: 'image_url', image_url: { url: ctx.frame.dataUrl } },
        ]
      : text;
    const raw = await this.chat(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content },
      ],
      { json: true },
    );
    const plan = parsePlan(raw);
    /**
     * The mirror-language rule, enforced instead of hoped for.
     *
     * If the person wrote Telugu and the answer came back in English, ask once more with the
     * demand in front of it. One extra call, only when it is needed, and the answer can then
     * be spoken by a Telugu voice instead of an English one reading Telugu words.
     */
    const want = replyLanguage(ctx.goal, ctx.lang ?? null);
    if (want !== 'en' && plan.say.trim() && detectLanguage(plan.say) !== want) {
      const hard = `${text}\n\nWRONG LANGUAGE. Your "say" was English. Rewrite it in ${LANG_NAME[want]}, keeping the same steps. JSON only.`;
      const retry = await this.chat(
        [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: hard },
        ],
        { json: true },
      ).catch(() => '');
      const again = retry ? parsePlan(retry) : null;
      if (again?.say && detectLanguage(again.say) === want) {
        return { ...again, steps: again.steps?.length ? again.steps : plan.steps };
      }
    }
    return plan;
  }

  async plan(ctx: PlanContext): Promise<Plan> {
    return this.ask(ctx, false);
  }

  async repair(ctx: PlanContext): Promise<Plan | null> {
    return this.ask(ctx, true);
  }
}

export function parsePlan(raw: string): Plan {
  let text = raw.trim();
  // tolerate code fences and stray prose around the object
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/,'').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let obj: any;
  try {
    obj = JSON.parse(text);
  } catch {
    return { say: raw.slice(0, 300), source: 'llm', steps: [] };
  }
  const steps: Action[] = Array.isArray(obj.steps) ? obj.steps.filter(isActionLike) : [];
  return {
    say: typeof obj.say === 'string' ? obj.say : '',
    steps,
    source: 'llm',
    recipeId: typeof obj.recipeId === 'string' ? obj.recipeId : undefined,
  };
}

function isActionLike(a: unknown): a is Action {
  return !!a && typeof a === 'object' && typeof (a as { verb?: unknown }).verb === 'string';
}

/**
 * Recipe first, model second. Returns the model planner when a key exists.
 * This is the thing that makes the app usable with zero budget and good with a
 * free key.
 */
/**
 * Commands that are one exact, unambiguous instruction.
 *
 * These are answered from the recipe list in a millisecond — "volume up", "torch on",
 * "open YouTube", "scroll down". Everything else is a sentence a person made up, and a
 * sentence a person made up is the model's job: a recipe that *nearly* matches is how an
 * assistant ends up doing the wrong thing confidently.
 */
const FAST_PATH = new Set([
  'open_app',
  'follow.home',
  'follow.back',
  'follow.scroll',
  'follow.swipe',
  'follow.playPause',
  'follow.send',
  'follow.firstResult',
  'device.look',
  'device.recents',
  'volume.set',
  'media.key',
  'global.gesture',
  'torch.set',
  'alarm.set',
  'timer.set',
  'settings.page',
  'phone.call',
  'camera.selfie',
  'camera.video',
  'scroll.top',
  'app.close',
]);

export class HybridPlanner implements Planner {
  name: string;
  canRepair: boolean;
  /** which planner answered last — shown on the diagnostics screen, never spoken */
  lastSource: 'recipe' | 'model' | 'fallback' = 'fallback';
  constructor(private recipes: Planner, private model?: Planner) {
    this.canRepair = !!model;
    this.name = model ? `recipes + ${model.name}` : 'offline (recipes)';
  }

  async plan(ctx: PlanContext): Promise<Plan> {
    // a picture beats a recipe: when the device just handed us an image, the
    // whole point is to let the model look at it, so the model goes first
    if (ctx.frame && this.model) {
      try {
        const seen = await this.model.plan(ctx);
        if (seen.steps.length || seen.say) return seen;
      } catch {
        // a vision call that fails should not stop the run
      }
    }
    const quick = await this.recipes.plan(ctx);
    /**
     * A fallback plan must not pre-empt the model.
     *
     * The browser heuristic exists for a server with no key. When there is a model, a
     * conversational question belongs to the model — the search page is what gets tried if
     * the model cannot answer, not before it is even asked.
     */
    if (quick.fallbackOnly && this.model) {
      try {
        const p = await this.model.plan(ctx);
        if (p.steps.length || p.say) {
          this.lastSource = 'model';
          return p;
        }
      } catch (err) {
        console.error('  plan: model call failed —', (err as Error).message);
        this.lastSource = 'fallback';
        return quick;
      }
    }
    // a crisp command is answered instantly; anything else goes to the model first, so
    // that an instruction nobody wrote a recipe for is understood rather than refused
    if (quick.source === 'recipe' && quick.recipeId && FAST_PATH.has(quick.recipeId)) {
      this.lastSource = 'recipe';
      return quick;
    }
    if (this.model) {
      try {
        const p = await this.model.plan(ctx);
        if (p.steps.length || p.say) {
          this.lastSource = 'model';
          return p;
        }
      } catch (err) {
        // Never spoken. A provider's HTTP error is operator information — the reason a
        // key is rejected belongs on the diagnostics screen, not in the person's ear.
        // What they hear is the best thing the recipes and the browser can do.
        console.error('  plan: model call failed —', (err as Error).message);
        this.lastSource = 'fallback';
        return quick;
      }
    }
    this.lastSource = quick.steps.length || quick.say ? 'recipe' : 'fallback';
    return quick;
  }

  async repair(ctx: PlanContext): Promise<Plan | null> {
    return this.model ? this.model.repair(ctx) : null;
  }
}
