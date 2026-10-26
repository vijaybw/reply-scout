// Stub the minimum chrome surface background.js touches at load time
// (top-level addListener calls) so it can be require()'d under plain Node.
// Everything under test here is pure logic with no chrome API calls, except
// getSettings() — storage.local.get is stubbed to mimic real chrome.storage
// behavior for empty storage: it just echoes back whatever defaults object
// it was passed, since nothing is actually stored.
global.chrome = {
  runtime: {
    onConnect: { addListener() {} },
    onMessage: { addListener() {} },
  },
  action: { onClicked: { addListener() {} } },
  storage: {
    local: {
      get(defaults) {
        return Promise.resolve({ ...defaults });
      },
    },
  },
};

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseResults,
  parseShortlistResult,
  parseDigestResult,
  draftLeaksSpecificPost,
  draftInventsOwnWork,
  draftInventsExternalStats,
  extractNumericClaims,
  dropFabricatedReplies,
  isSettingsError,
  looksLikeGarbageOcr,
  buildSystemPrompt,
  buildDigestSystemPrompt,
  getSettings,
} = require("../background.js");
const { DEFAULT_THESIS, DEFAULT_RUBRIC, DEFAULT_DIGEST_FOCUS, DEFAULT_VOICE } = require("../defaults.js");

test("getSettings: falls back to the default persona when nothing is stored, so scoring works before Settings is ever opened", async () => {
  const s = await getSettings();
  assert.equal(s.thesis, DEFAULT_THESIS);
  assert.equal(s.rubric, DEFAULT_RUBRIC);
  assert.equal(s.digestFocus, DEFAULT_DIGEST_FOCUS);
  assert.equal(s.voice, DEFAULT_VOICE);
  // A real thesis/rubric feeding into the actual scoring prompt, not just present in isolation.
  const prompt = buildSystemPrompt(s, false, false);
  assert.match(prompt, /Real, specific detail about what I'm building/);
});

test("buildDigestSystemPrompt: includes the user's actual voice samples", () => {
  const s = { voice: "A distinctive sample sentence nobody else would write." };
  const prompt = buildDigestSystemPrompt(s, false);
  assert.match(prompt, /A distinctive sample sentence nobody else would write\./);
});

test("buildDigestSystemPrompt: includes the AI-tells guardrails", () => {
  const prompt = buildDigestSystemPrompt({}, false);
  assert.match(prompt, /AVOID THESE AI TELLS/);
  assert.match(prompt, /delve, tapestry/);
  assert.match(prompt, /Pronoun choice/);
});

test("buildSystemPrompt and buildDigestSystemPrompt: ban all-questions-no-stance replies", () => {
  // Regression for a real observed draft: three stacked questions, no
  // opinion or fact of its own anywhere -- caught the "take a position"
  // rule too loosely worded to flag it.
  const mainPrompt = buildSystemPrompt({}, false, false);
  const digestPrompt = buildDigestSystemPrompt({}, false);
  for (const prompt of [mainPrompt, digestPrompt]) {
    assert.match(prompt, /entirely questions, with no stance or fact/);
    assert.match(prompt, /[Nn]ever stack more than one question/);
  }
});

test("buildDigestSystemPrompt: does not blanket-ban 'we' (voice samples should govern pronoun choice)", () => {
  const prompt = buildDigestSystemPrompt({}, false);
  assert.doesNotMatch(prompt, /never "we"/);
});

test("buildDigestSystemPrompt: scopes voice/tells to draft.text, not item summaries", () => {
  const prompt = buildDigestSystemPrompt({}, false);
  assert.match(prompt, /apply ONLY to draft\.text/);
});

test("buildDigestSystemPrompt: forbids inventing facts about the user's own team/process", () => {
  const prompt = buildDigestSystemPrompt({}, false);
  assert.match(prompt, /Never invent facts, numbers, outcomes, or specifics about the user's own team/);
});

test("buildSystemPrompt: forbids inventing facts about the user's own team/process (parity with digest)", () => {
  // Regression: a real digest draft claimed "our event-driven services" out
  // of nowhere -- the same class of bug the digest prompt was already fixed
  // for once, except buildSystemPrompt still had the old, much weaker
  // one-liner ("Never invent facts, numbers, outcomes, or program details.")
  // that doesn't name the "our team/process" failure mode at all.
  const prompt = buildSystemPrompt({}, false, false);
  assert.match(prompt, /Never invent facts, numbers, outcomes, or specifics about the user's own team/);
});

test("buildSystemPrompt and buildDigestSystemPrompt: always ban hype words and exclamation points, not just when voice is unset", () => {
  // Regression: this instruction used to live only inside the empty-voice
  // fallback string, so it silently stopped applying once getSettings()
  // started returning a populated DEFAULT_VOICE -- a real draft used against
  // the default persona then came back with an exclamation point.
  const s = { voice: "Some real voice sample text." };
  const mainPrompt = buildSystemPrompt(s, false, false);
  const digestPrompt = buildDigestSystemPrompt(s, false);
  for (const prompt of [mainPrompt, digestPrompt]) {
    assert.match(prompt, /No hype words, no exclamation points, no emojis, no hashtags/);
  }
});

test("buildDigestSystemPrompt: forbids pitching, link-dropping, sycophancy, and engagement-bait", () => {
  const prompt = buildDigestSystemPrompt({}, false);
  assert.match(prompt, /Never pitch or link-drop/);
  assert.match(prompt, /No sycophancy/);
  assert.match(prompt, /engagement-bait/);
});

test("buildSystemPrompt: still includes voice samples and AI-tells after the shared-section refactor", () => {
  const s = { voice: "Another distinctive sample line." };
  const prompt = buildSystemPrompt(s, false, false);
  assert.match(prompt, /Another distinctive sample line\./);
  assert.match(prompt, /AVOID THESE AI TELLS/);
  assert.match(prompt, /delve, tapestry/);
});

test("buildSystemPrompt and buildDigestSystemPrompt: ban 'Thanks for sharing/compiling' style openers", () => {
  // Regression: two separate real drafts opened with "Thanks for compiling
  // the Q2 2026 serverless highlights!" and "Thanks for sharing the link." --
  // the throat-clearing rule existed but its example list didn't cover this
  // exact shape, so it kept slipping through.
  const mainPrompt = buildSystemPrompt({}, false, false);
  const digestPrompt = buildDigestSystemPrompt({}, false);
  for (const prompt of [mainPrompt, digestPrompt]) {
    assert.match(prompt, /Thanks for sharing\/compiling\/posting/);
  }
});

test("buildSystemPrompt: falls back to the no-voice default when voice is unset", () => {
  const prompt = buildSystemPrompt({}, false, false);
  assert.match(prompt, /No voice samples set/);
});

test("parseResults: plain JSON array", () => {
  const out = parseResults('[{"id":"rs-1","score":7,"reason":"ok","reply":"hi"}]');
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "rs-1");
});

test("parseResults: markdown-fenced JSON", () => {
  const out = parseResults('```json\n[{"id":"rs-1","score":2,"reason":"no","reply":null}]\n```');
  assert.equal(out[0].score, 2);
});

test("parseResults: strips a <think> block before parsing", () => {
  const out = parseResults('<think>reasoning here</think>[{"id":"rs-1","score":5,"reason":"x","reply":null}]');
  assert.equal(out[0].id, "rs-1");
});

test("parseResults: extracts JSON array embedded in prose", () => {
  const out = parseResults('Sure, here you go:\n[{"id":"rs-1","score":5,"reason":"x","reply":null}]\nHope that helps.');
  assert.equal(out[0].id, "rs-1");
});

test("parseResults: throws on unparseable output", () => {
  assert.throws(() => parseResults("not json at all"));
});

test("parseShortlistResult: valid array of picks", () => {
  const out = parseShortlistResult('[{"url":"https://x.com/a/status/1","reason":"fits"}]');
  assert.equal(out.length, 1);
  assert.equal(out[0].url, "https://x.com/a/status/1");
});

test("parseShortlistResult: drops entries without a url", () => {
  const out = parseShortlistResult('[{"reason":"no url here"}, {"url":"https://x.com/a/status/1","reason":"ok"}]');
  assert.equal(out.length, 1);
});

test("parseShortlistResult: malformed input returns empty array, not a throw", () => {
  const out = parseShortlistResult("garbage, not json");
  assert.deepEqual(out, []);
});

test("parseDigestResult: keeps items whose url is in the valid set", () => {
  const validUrls = new Set(["https://x.com/a/status/1"]);
  const text = JSON.stringify({
    items: [{ url: "https://x.com/a/status/1", summary: "s", whyCare: "w" }],
    draft: { type: "reply", url: "https://x.com/a/status/1", why: "y", text: "reply text" },
  });
  const out = parseDigestResult(text, validUrls);
  assert.equal(out.items.length, 1);
  assert.equal(out.draft.type, "reply");
  assert.equal(out.draft.url, "https://x.com/a/status/1");
});

test("parseDigestResult: drops items whose url was never in the input (security)", () => {
  const validUrls = new Set(["https://x.com/a/status/1"]);
  const text = JSON.stringify({
    items: [
      { url: "https://x.com/a/status/1", summary: "real", whyCare: "w" },
      { url: "javascript:alert(1)", summary: "fabricated", whyCare: "w" },
    ],
    draft: null,
  });
  const out = parseDigestResult(text, validUrls);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].url, "https://x.com/a/status/1");
});

test("parseDigestResult: drops a reply draft whose url isn't a kept item", () => {
  const validUrls = new Set(["https://x.com/a/status/1"]);
  const text = JSON.stringify({
    items: [{ url: "https://x.com/a/status/1", summary: "s", whyCare: "w" }],
    // draft targets a url that never made it into items (not in validUrls at all)
    draft: { type: "reply", url: "https://x.com/b/status/2", why: "y", text: "reply text" },
  });
  const out = parseDigestResult(text, validUrls);
  assert.equal(out.draft, null);
});

test("parseDigestResult: defaults validUrls to empty set (fails closed) if omitted", () => {
  const text = JSON.stringify({
    items: [{ url: "https://x.com/a/status/1", summary: "s", whyCare: "w" }],
    draft: null,
  });
  const out = parseDigestResult(text);
  assert.equal(out.items.length, 0);
});

test("parseDigestResult: keeps a standalone post draft regardless of items", () => {
  const validUrls = new Set();
  const text = JSON.stringify({ items: [], draft: { type: "post", why: "y", text: "a standalone idea" } });
  const out = parseDigestResult(text, validUrls);
  assert.equal(out.draft.type, "post");
  assert.equal(out.draft.text, "a standalone idea");
});

test("parseDigestResult: missing draft parses as null, not a throw", () => {
  const out = parseDigestResult(JSON.stringify({ items: [] }), new Set());
  assert.equal(out.draft, null);
});

test("parseDigestResult: throws on unparseable output", () => {
  assert.throws(() => parseDigestResult("not json", new Set()));
});

test("draftLeaksSpecificPost: true when a 'post' draft names a candidate's handle", () => {
  const candidates = [{ handle: "@MikeBradleyAI", author: "Mike Bradley" }];
  const draft = { type: "post", text: "Mike Bradley's note that cloud AI is common underscores a gap." };
  assert.equal(draftLeaksSpecificPost(draft, candidates), true);
});

test("draftLeaksSpecificPost: true when a 'post' draft names a candidate's display name only", () => {
  const candidates = [{ handle: "@sys_infra", author: "Infra Notes" }];
  const draft = { type: "post", text: "Building on what Infra Notes said, reproducibility matters." };
  assert.equal(draftLeaksSpecificPost(draft, candidates), true);
});

test("draftLeaksSpecificPost: false for a genuinely standalone post", () => {
  const candidates = [{ handle: "@sys_infra", author: "Infra Notes" }];
  const draft = { type: "post", text: "Reproducibility bugs are the quiet cost of distributed training." };
  assert.equal(draftLeaksSpecificPost(draft, candidates), false);
});

test("draftLeaksSpecificPost: false for reply-type drafts (naming is expected there)", () => {
  const candidates = [{ handle: "@sys_infra", author: "Infra Notes" }];
  const draft = { type: "reply", url: "https://x.com/a/status/1", text: "Infra Notes, great point." };
  assert.equal(draftLeaksSpecificPost(draft, candidates), false);
});

test("draftLeaksSpecificPost: false when draft is null", () => {
  assert.equal(draftLeaksSpecificPost(null, []), false);
});

test("isSettingsError: flags the three config-related failure messages", () => {
  assert.equal(isSettingsError("No API key set. Open settings and paste your Anthropic API key, or switch provider to Local (LM Studio)."), true);
  assert.equal(isSettingsError("API key rejected (401). Check the key in settings."), true);
  assert.equal(isSettingsError("Could not reach a local model server at http://localhost:1234/v1. Is it running?"), true);
});

test("isSettingsError: does not flag transient/runtime errors", () => {
  assert.equal(isSettingsError("Rate limited (429). Wait a moment and scan again."), false);
  assert.equal(isSettingsError("Anthropic request timed out after 60s. Try again."), false);
  assert.equal(isSettingsError("Could not parse the model's response as JSON. Local models sometimes ramble — try again."), false);
});

test("draftInventsOwnWork: true for real observed fabrications", () => {
  // Regression: the prompt-level rule against inventing team/process
  // specifics kept getting violated by the local model in slightly
  // different words each time real digest output was checked -- these are
  // the three actual phrasings that showed up.
  assert.equal(draftInventsOwnWork({ type: "reply", text: 'Relevant to our internal review process.' }), true);
  assert.equal(draftInventsOwnWork({ type: "reply", text: "Especially relevant for our event-driven services." }), true);
  assert.equal(
    draftInventsOwnWork({
      type: "reply",
      text: "In my own work, we've used prompt-based retrieval to surface old archives, and the engagement spike was measurable.",
    }),
    true
  );
});

test("draftInventsOwnWork: true for 'our own roadmap' in draft.text", () => {
  const draft = { type: "reply", text: "It'll help us weigh the trade-offs in our own roadmap." };
  assert.equal(draftInventsOwnWork(draft), true);
});

test("draftInventsOwnWork: true for an invented claim in draft.why, not just draft.text", () => {
  // Regression: draft.why (rendered to the user as "Today's move") isn't
  // scoped out of the fact-invention rule, but the checker used to only
  // look at draft.text -- a real draft invented "our engineering budget
  // decisions" in why while text itself was otherwise clean.
  const draft = {
    type: "reply",
    why: "The cost analysis is the most actionable insight for our engineering budget decisions today.",
    text: "The article's breakdown of hidden costs clarifies the DIY-vs-buy trade-off well.",
  };
  assert.equal(draftInventsOwnWork(draft), true);
});

test("draftInventsOwnWork: true for 'our own models' (ML-specific phrasing)", () => {
  const draft = {
    type: "reply",
    text: "It would be useful to test this constraint on our own models and see if it improves convergence or reduces over-fitting.",
  };
  assert.equal(draftInventsOwnWork(draft), true);
});

test("draftInventsOwnWork: false for a reply grounded only in the post's own content", () => {
  const draft = { type: "reply", text: "Linear-time attention mattering this much for scaling is easy to miss until you hit the wall yourself." };
  assert.equal(draftInventsOwnWork(draft), false);
});

test("draftInventsOwnWork: false when draft is null or has no text", () => {
  assert.equal(draftInventsOwnWork(null), false);
  assert.equal(draftInventsOwnWork({ type: "post" }), false);
});

test("draftInventsExternalStats: true for real observed fabrication (invented trial/cost figures)", () => {
  // Regression: a scoring reply about a cancer-vaccine post confidently
  // cited a "~2000 driver mutation" sequencing panel, a specific
  // progression-free-survival jump, a manufacturing timeline, and a
  // cost-per-dose trajectory -- none of which appeared in the post it was
  // replying to, and none of which held up against real reporting.
  const post = "The newer generation cancer vaccines aren't like the HPV shot. These are therapeutic, they treat cancer you already have.";
  const reply =
    "The key is the post-surgery sequencing step: a panel capturing ~2000 driver mutations. " +
    "Median progression-free survival jumped from 6 months with standard chemo to 14 months. " +
    "Each patient's library takes ~4 weeks to synthesize, and cost per dose has dropped from $10k in 2022 to about $3.5k now.";
  assert.equal(draftInventsExternalStats(reply, post), true);
});

test("draftInventsExternalStats: false when the reply only cites numbers already in the post", () => {
  const post = "We cut our p95 latency from 400ms to 120ms after switching to a connection pool.";
  const reply = "Going from 400ms to 120ms is a big win -- did the connection pool change help with tail latency too?";
  assert.equal(draftInventsExternalStats(reply, post), false);
});

test("draftInventsExternalStats: false when the reply has no numbers at all", () => {
  const post = "Some post with no numbers in it.";
  const reply = "Interesting point, though I'd push back on the framing a little.";
  assert.equal(draftInventsExternalStats(reply, post), false);
});

test("draftInventsExternalStats: false when reply or source is missing", () => {
  assert.equal(draftInventsExternalStats("", "anything"), false);
  assert.equal(draftInventsExternalStats(null, "anything"), false);
});

test("extractNumericClaims: normalizes matching figures regardless of spacing/case", () => {
  assert.deepEqual(extractNumericClaims("$10k in 2022, then 14 Months later"), ["$10k", "2022", "14months"]);
});

test("draftInventsOwnWork: true for invented personal anecdotes (real observed per-post reply)", () => {
  // Regression: a per-post reply to a race-condition post invented a prior
  // incident. No team/process noun in it, so the original regex missed it.
  const observed =
    "Had a similar one where the timeout fired a second request before the first's response landed, " +
    "so the handler saw two writes and only one succeeded silently. Test for the double-fire was the right fix.";
  assert.equal(draftInventsOwnWork({ text: observed }), true);
  assert.equal(draftInventsOwnWork({ text: "I've seen this pattern at scale and it never gets easier." }), true);
  assert.equal(draftInventsOwnWork({ text: "we hit the same thing last quarter" }), true);
  assert.equal(draftInventsOwnWork({ text: "Same issue here, it bit us right after the migration." }), true);
  assert.equal(draftInventsOwnWork({ text: "i spent a week on exactly this once" }), true);
});

test("draftInventsOwnWork: false for hedged opinions and third-person remarks about the post's subject", () => {
  assert.equal(draftInventsOwnWork({ text: "I suspect the bottleneck is org structure, not tooling." }), false);
  assert.equal(draftInventsOwnWork({ text: "I wonder if the retry is double-firing under load." }), false);
  assert.equal(draftInventsOwnWork({ text: "Their earlier model had a similar failure mode, so the fix probably carries over." }), false);
  assert.equal(draftInventsOwnWork({ text: "RNG state in the data loader is an easy one to miss after a restore." }), false);
});

test("dropFabricatedReplies: nulls anecdotes, own-work claims and unsourced stats; keeps clean replies and scores", () => {
  const posts = [
    { id: "a", text: "Spent two days chasing a race condition under load." },
    { id: "b", text: "Our p95 went from 400ms to 120ms after pooling." },
    { id: "c", text: "Linear-time attention matters for scaling." },
    { id: "d", text: "Cancer vaccines are now therapeutic." },
    { id: "e", text: "Shipped the new onboarding flow." },
  ];
  const results = [
    { id: "a", score: 7.5, reason: "r", reply: "Had a similar one where the timeout double-fired. Test was the right fix." },
    { id: "b", score: 6.5, reason: "r", reply: "400ms to 120ms is a big drop. Did tail latency improve too?" },
    { id: "c", score: 6, reason: "r", reply: "It's easy to miss until you hit the wall yourself." },
    { id: "d", score: 8, reason: "r", reply: "Median PFS jumped from 6 months to 14 months in early trials." },
    { id: "e", score: 6, reason: "r", reply: "This is exactly what our internal review process needed." },
    { id: "z", score: 2, reason: "r", reply: null },
  ];
  const out = dropFabricatedReplies(results, posts);
  const byId = Object.fromEntries(out.map((r) => [r.id, r]));
  assert.equal(byId.a.reply, null);
  assert.equal(byId.a.score, 7.5, "score and reason survive a dropped reply");
  assert.equal(byId.b.reply, "400ms to 120ms is a big drop. Did tail latency improve too?", "numbers copied from the post are fine");
  assert.ok(byId.c.reply);
  assert.equal(byId.d.reply, null);
  assert.equal(byId.e.reply, null);
  assert.equal(byId.z.reply, null);
});

test("buildSystemPrompt: the fact-invention rule also forbids made-up personal anecdotes", () => {
  const prompt = buildSystemPrompt({ thesis: "t", rubric: "r", voice: "", minScore: 6 }, false, false);
  assert.match(prompt, /personal anecdotes/i);
  assert.match(prompt, /had a similar bug/i);
});

test("looksLikeGarbageOcr: true for coordinate-only grounding output", () => {
  assert.equal(looksLikeGarbageOcr("(21,9),(984,983)"), true);
});

test("looksLikeGarbageOcr: true for empty/whitespace text", () => {
  assert.equal(looksLikeGarbageOcr("   "), true);
});

test("looksLikeGarbageOcr: true when there are no real words", () => {
  assert.equal(looksLikeGarbageOcr("### --- ***"), true);
});

test("looksLikeGarbageOcr: false for genuine transcribed text", () => {
  assert.equal(looksLikeGarbageOcr("HAWK-HEADED PARROTS come say hello"), false);
});
