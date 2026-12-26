// What the tutor can do to a topic. The MCP server (mcp.mjs, inside the app) and the `teach` CLI (a chat
// outside the app) both call these, so a session anywhere leaves the same state behind.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  getTopic, mutateTopic, getDeck, saveDeck, topicDir, STATUSES, PHASES, STEP_STATUSES, WHYS,
} from "./store.mjs";
import { normalizeAllowance, ACTIONS, KINDS as ACTION_KINDS, STATES } from "./actions.mjs";

const str = (v, max = 4000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const fail = (msg) => { throw new Error(msg); };

// ---------- update: the topic's frame, knowledge map, fact-check notes, sources, resume note ----------

export function update(slug, inp) {
  return mutateTopic(slug, (t) => {
    for (const k of ["title", "goal", "course", "next", "integrity"]) if (typeof inp[k] === "string") t[k] = str(inp[k]);
    if (typeof inp.why === "string") t.why = WHYS.includes(inp.why) ? inp.why : fail(`why must be one of ${WHYS.join(", ")}`);
    if (typeof inp.deadline === "string") {
      if (inp.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(inp.deadline)) fail("deadline must be YYYY-MM-DD or empty");
      t.deadline = inp.deadline;
    }
    if (inp.status) t.status = STATUSES.includes(inp.status) ? inp.status : fail(`status must be one of ${STATUSES.join(", ")}`);
    if (inp.phase) t.phase = PHASES.includes(inp.phase) ? inp.phase : fail(`phase must be one of ${PHASES.join(", ")}`);
    if (Array.isArray(inp.map)) {
      t.map = inp.map.map((s) => ({
        strand: str(s.strand, 120) || fail("each map entry needs a strand"),
        has: str(s.has, 600), missing: str(s.missing, 600), misconception: str(s.misconception, 600),
      }));
    }
    if (inp.allowance !== undefined) t.allowance = normalizeAllowance(inp.allowance);
    if (Array.isArray(inp.suggest)) {
      t.suggest = inp.suggest.map((x) => (typeof x === "string" ? { kind: x } : x)).filter((x) => ACTIONS[x?.kind])
        .map((x) => ({ kind: x.kind, why: str(x.why, 200) })).filter((x, i, a) => a.findIndex((y) => y.kind === x.kind) === i).slice(0, 8);
    }
    if (Array.isArray(inp.facts_add)) t.facts.push(...inp.facts_add.map((f) => str(f, 800)).filter(Boolean));
    if (Array.isArray(inp.sources_add)) {
      for (const s of inp.sources_add) {
        const src = { label: str(s.label, 200) || str(s.path, 200) || str(s.url, 200), path: str(s.path, 500), url: str(s.url, 500) };
        if (src.label && !t.sources.some((x) => x.label === src.label)) t.sources.push(src);
      }
    }
  });
}

// ---------- outputs: what the end-of-session actions made (lib/actions.mjs) ----------

// Change one action's record in topic.json (outputs[kind]); returns the topic.
export function setOutput(slug, kind, patch) {
  if (!ACTIONS[kind]) fail(`kind must be one of ${ACTION_KINDS.join(", ")}`);
  if (patch.state && !STATES.includes(patch.state)) fail(`state must be one of ${STATES.join(", ")}`);
  return mutateTopic(slug, (t) => {
    t.outputs = t.outputs || {};
    const o = t.outputs[kind] || { kind, state: "idle", files: [] };
    t.outputs[kind] = { ...o, ...patch };
  });
}

// The tutor finished an action: its files (rendered with `document`, or named here) and a one-line summary.
export function deliver(slug, inp) {
  const kind = String(inp.kind || "");
  const t = getTopic(slug) || fail(`no topic "${slug}"`);
  const o = t.outputs?.[kind] || fail(`nothing is being made for "${kind}" (one of ${ACTION_KINDS.join(", ")})`);
  if (!["working", "queued"].includes(o.state)) fail(`"${kind}" isn't being made right now (it's ${o.state})`);
  const dir = topicDir(slug);
  const files = [...(o.files || [])];
  for (const f of inp.files || []) {
    const p = path.resolve(dir, String(f.path || f));
    if (!p.startsWith(dir + path.sep) || !fs.existsSync(p)) fail(`no file ${p} in the topic folder`);
    if (!files.some((x) => x.path === p)) files.push({ label: str(f.label, 60) || path.basename(p), path: p });
  }
  if (ACTIONS[kind].generative && !["cards", "practice"].includes(kind) && !files.some((x) => x.path.endsWith(".pdf"))) fail(`render it with document (for "${kind}") before you deliver: no PDF yet`);
  if (kind === "cards") {   // the deck they asked for goes into review, daily until the exam when they chose that
    mutateTopic(slug, (x) => { x.settings.review = true; x.settings.cramUntil = o.settings?.schedule === "exam" && x.deadline ? x.deadline : ""; });
  }
  return setOutput(slug, kind, { state: "ready", files, summary: str(inp.summary, 200), at: new Date().toISOString(), error: "", progress: "" });
}

// ---------- plan: the dependency path, one node per reasoning step ----------

// An exam's official scope, one level down: each line of the scope sheet, the lecture(s) that taught it, and the
// sub-topics those lectures cover. A heading like "Polarization 5-10 pts" hides what it means (polarizer chains AND
// polarization by reflection / Brewster's angle), so coverage is checked per sub-topic, not per heading.
// An empty list records that the course published no scope.
export function normalizeScope(scope) {
  if (!Array.isArray(scope)) fail("scope must be a list of the exam's scope lines");
  return scope.map((l) => {
    const line = str(l?.line, 200) || fail("each scope entry needs its line, in the scope sheet's words");
    const taught_in = (Array.isArray(l.taught_in) ? l.taught_in : [l.taught_in]).map((x) => str(x, 300)).filter(Boolean);
    if (!taught_in.length) fail(`scope line "${line}": name the lecture(s) or reading that taught it (taught_in), and read them for its sub-topics`);
    const subtopics = (Array.isArray(l.subtopics) ? l.subtopics : []).map((s) => ({
      name: str(typeof s === "string" ? s : s?.name, 200),
      nodes: [s?.nodes].flat().filter((x) => typeof x === "string" || typeof x === "number").map((x) => str(String(x), 40)).filter(Boolean),
      skip: str(s?.skip, 300),
    })).filter((s) => s.name);
    if (!subtopics.length) fail(`scope line "${line}": list the sub-topics its lecture(s) teach (subtopics), not just the heading`);
    return { line, source: str(l.source, 300), taught_in, subtopics };
  });
}

// Sub-topics of the scope that no live plan step covers (a step marked skipped doesn't count) and that weren't skipped
// with a reason of their own.
export function uncovered(t) {
  const ids = new Set(t.plan.filter((n) => n.status !== "skipped").map((n) => n.id));
  return (Array.isArray(t.scope) ? t.scope : []).flatMap((l) => (l?.subtopics || [])
    .filter((s) => !s.skip && !(s.nodes || []).some((id) => ids.has(id))).map((s) => ({ line: l.line, ...s, nodes: s.nodes || [] })));
}

const gapText = (gaps) => `${gaps.length} scope sub-topic${gaps.length === 1 ? " has" : "s have"} no step: ` +
  gaps.map((g) => `"${g.name}" (${g.line}${g.nodes.length ? `; names step ${g.nodes.join(", ")}, which isn't in the plan or is skipped` : ""})`).join("; ") + ". " +
  "Add a step for each (or list it on an existing step's `nodes`), or give it a `skip` reason in `scope` (the instructor said it's out). " +
  "If the topic moved on to a different exam, pass that exam's `scope` (or [] if it has none).";

export function scopeSummary(t) {
  if (!Array.isArray(t.scope)) {
    return t.why === "exam" ? "No exam scope recorded. Find the official scope (the exam's page, the review slides, the syllabus), open the lecture(s) that taught each line, and set `scope` on plan with every sub-topic they teach, each tied to the step(s) that cover it." : "";
  }
  if (!t.scope.length) return "Scope: recorded as none published.";
  const subs = t.scope.flatMap((l) => l?.subtopics || []), skipped = subs.filter((s) => s.skip);
  return `Scope: ${t.scope.length} line${t.scope.length === 1 ? "" : "s"}, ${subs.length} sub-topic${subs.length === 1 ? "" : "s"}, all covered${skipped.length ? ` (${skipped.length} skipped: ${skipped.map((s) => `${s.name}, ${s.skip}`).join("; ")})` : ""}.`;
}

export function plan(slug, inp) {
  if (!Array.isArray(inp.nodes) || !inp.nodes.length) fail("plan needs nodes");
  const scope = inp.scope !== undefined ? normalizeScope(inp.scope) : undefined;
  return mutateTopic(slug, (t) => {
    const old = new Map(t.plan.map((n) => [n.id, n]));
    const ids = new Set();
    t.plan = inp.nodes.map((n, i) => {
      const id = str(String(n.id ?? i + 1), 40) || String(i + 1);
      if (ids.has(id)) fail(`duplicate step id ${id}`);
      ids.add(id);
      const prev = old.get(id) || {};
      return {
        id, title: str(n.title, 200) || fail(`step ${id} needs a title`), detail: str(n.detail, 1500),
        deps: Array.isArray(n.deps) ? n.deps.map(String) : [],
        status: STEP_STATUSES.includes(n.status) ? n.status : prev.status || "todo",
        result: str(n.result, 40) || prev.result || "", note: str(n.note, 800) || prev.note || "",
      };
    });
    for (const n of t.plan) n.deps = n.deps.filter((d) => ids.has(d) && d !== n.id);
    if (scope) t.scope = scope;
    const gaps = uncovered(t);   // a re-plan keeps the recorded scope, so it can't quietly drop a sub-topic
    if (gaps.length) {
      fail(`plan not set: ${gapText(gaps)}`);
    }
    if (t.phase === "frame" || t.phase === "probe") t.phase = "plan";
  });
}

// ---------- step: mark progress on one plan node ----------

export function step(slug, inp) {
  return mutateTopic(slug, (t) => {
    const id = String(inp.id ?? "");
    const n = t.plan.find((x) => x.id === id) || fail(`no step "${id}" in the plan (ids: ${t.plan.map((x) => x.id).join(", ")})`);
    if (inp.status) {
      if (!STEP_STATUSES.includes(inp.status)) fail(`status must be one of ${STEP_STATUSES.join(", ")}`);
      if (inp.status === "current") for (const x of t.plan) if (x.status === "current") x.status = "todo";
      n.status = inp.status;
      const gaps = inp.status === "skipped" ? uncovered(t) : [];
      if (gaps.length) fail(`step ${id} not skipped: without it, ${gapText(gaps)}`);
    }
    if (typeof inp.result === "string") n.result = str(inp.result, 40);
    if (typeof inp.note === "string") n.note = str(inp.note, 800);
    if (t.phase !== "review" && t.phase !== "close") t.phase = "teach";
  });
}

// ---------- cards: review items ----------

const ITEM_TYPES = {
  card: (x) => ({ front: str(x.front) || fail("card needs front"), back: str(x.back) || fail("card needs back") }),
  mcq: (x) => {
    const options = (x.options || []).map((o) => str(o, 600)).filter(Boolean);
    if (options.length < 2) fail("mcq needs 2+ options");
    const answer = Number.isInteger(x.answer) && x.answer >= 0 && x.answer < options.length ? x.answer : fail("mcq answer must be an option index");
    return { prompt: str(x.prompt) || fail("mcq needs prompt"), options, answer, why: str(x.why, 800) };
  },
  recall: (x) => {
    const accept = str(x.accept, 300);
    if (accept) try { new RegExp(accept, "i"); } catch { fail(`bad accept regex: ${accept}`); }
    return { prompt: str(x.prompt) || fail("recall needs prompt"), answer: str(x.answer, 300) || fail("recall needs answer"), accept };
  },
  trap: (x) => ({ wrong: str(x.wrong) || fail("trap needs wrong"), right: str(x.right) || fail("trap needs right") }),
  order: (x) => ({
    title: str(x.title, 200) || "Put these in order",
    items: (x.items || []).map((i) => ({ label: str(i.label, 60), text: str(i.text, 300) || fail("order items need text") })),
  }),
  outline: (x) => ({
    title: str(x.title, 200) || "Outline", minutes: Number(x.minutes) || 5,
    sections: (x.sections || []).map((s) => ({
      title: str(s.title, 200) || fail("outline sections need a title"), minutes: Number(s.minutes) || 10,
      keywords: (s.keywords || []).map((k) => (typeof k === "string" ? { label: str(k, 120), pattern: "" }
        : { label: str(k.label, 120), pattern: str(k.pattern, 300) })),
    })),
  }),
};

export const itemId = (item) => crypto.createHash("sha1")
  .update(JSON.stringify([item.type, item.front || item.prompt || item.wrong || item.title || ""])).digest("hex").slice(0, 10);

export function cards(slug, inp) {
  if (!getTopic(slug)) fail(`no topic "${slug}"`);
  const deck = getDeck(slug);
  const have = new Set(deck.items.map((i) => i.id));
  let added = 0;
  for (const raw of inp.items || []) {
    const make = ITEM_TYPES[raw.type] || fail(`item type must be one of ${Object.keys(ITEM_TYPES).join(", ")}`);
    const item = { type: raw.type, group: str(raw.group, 60), node: str(String(raw.node ?? ""), 40), ...make(raw) };
    item.id = str(raw.id, 40) || itemId(item);
    if (have.has(item.id)) continue;
    have.add(item.id);
    deck.items.push(item);
    added++;
  }
  if (inp.groups && typeof inp.groups === "object") Object.assign(deck.groups, inp.groups);
  for (const c of inp.checks || []) {
    try { new RegExp(c.pattern, "i"); } catch { fail(`bad check pattern: ${c.pattern}`); }
    if (!deck.checks.some((x) => x.pattern === c.pattern)) deck.checks.push({ pattern: c.pattern, message: str(c.message, 300), unless: str(c.unless, 200) });
  }
  saveDeck(slug, deck);
  return { added, total: deck.items.length };
}

// ---------- ask: validate a question set (the app shows it; answers come back as the next message) ----------

const KINDS = ["choice", "multi", "text", "number", "order", "task"];
export const PRACTICE_MAX = 40;
const PURPOSES = ["probe", "check", "review", "setup", "approve", "practice", "break"];

// A break card: the tutor offers a stop. The app writes the options, and each says what it does (`stops`, one per
// option): "now" ends the session the way the Pause button does, "after" does once step `finish` is through, "" is
// an answer like any other. So picking a stop and pressing Pause can't drift apart (server.mjs endSession).
export const BREAK = { now: "Stop here for today", after: (id) => `Do step ${id} and then stop`, on: "Keep going" };
function breakAsk(inp, box) {
  const q = (Array.isArray(inp.questions) ? inp.questions[0] : null) || {};
  const prompt = str(q.prompt) || str(inp.prompt) || "A good place to stop. Your call?";
  const finish = str(String(inp.finish ?? ""), 40);
  const options = [BREAK.now, ...(finish ? [BREAK.after(finish)] : []), BREAK.on];
  const stops = ["now", ...(finish ? ["after"] : []), ""];
  return { purpose: "break", node: "", intro: str(inp.intro, 2000), ...(finish ? { finish } : {}), ...(box ? { box } : {}),
    questions: [{ n: 1, kind: "choice", prompt, options, stops, idk: false, own: true }] };
}

// Which stop a break card's answers picked: "now", "after" or null (keep going, their own words, skipped).
export function breakStop(ask, answers) {
  if (ask?.purpose !== "break") return null;
  const q = ask.questions[0], a = answers?.[0] || {};
  if (!q || a.skip || a.idk || a.own || !Number.isInteger(a.choice)) return null;
  return q.stops?.[a.choice] || null;
}

export function normalizeAsk(inp) {
  const box = Array.isArray(inp.box) && inp.box.length === 4 && inp.box.every((v) => Number.isFinite(Number(v))) ? inp.box.map(Number) : undefined;
  if (inp.purpose === "break") return breakAsk(inp, box);
  const qs = Array.isArray(inp.questions) ? inp.questions : fail("ask needs questions");
  // A practice test can be the real exam's length (a 30-question bubble sheet); anything else stays a short set.
  const most = inp.purpose === "practice" ? PRACTICE_MAX : 8;
  if (!qs.length || qs.length > most) fail(`ask takes 1 to ${most} questions${inp.purpose === "practice" ? "" : ` (a practice test, purpose practice, up to ${PRACTICE_MAX})`}`);
  return {
    purpose: PURPOSES.includes(inp.purpose) ? inp.purpose : "check",
    node: str(String(inp.node ?? ""), 40), intro: str(inp.intro, 2000), ...(box ? { box } : {}),
    ...(inp.purpose === "practice" && Number(inp.minutes) > 0 ? { minutes: Math.min(Number(inp.minutes), 240) } : {}),
    questions: qs.map((q, i) => {
      const kind = KINDS.includes(q.kind) ? q.kind : "choice";
      const out = { n: i + 1, kind, prompt: str(q.prompt) || fail(`question ${i + 1} needs a prompt`) };
      if (["choice", "multi", "order"].includes(kind)) {
        out.options = (q.options || []).map((o) => str(String(o), 800)).filter(Boolean);
        // The card has its own "I don't know"; drop a written-in one and keep the key pointing at the same option.
        const idk = kind !== "order" ? out.options.findIndex((o) => /^(i )?don['’]?t know\.?$|^not sure\.?$/i.test(o)) : -1;
        if (idk >= 0) {
          out.options.splice(idk, 1);
          if (Number.isInteger(q.answer) && q.answer > idk) q = { ...q, answer: q.answer - 1 };
          else if (q.answer === idk) q = { ...q, answer: undefined };
          if (Array.isArray(q.answer)) q = { ...q, answer: q.answer.filter((a) => a !== idk).map((a) => (a > idk ? a - 1 : a)) };
        }
        if (out.options.length < 2) fail(`question ${i + 1} needs at least 2 options`);
      }
      if (kind === "choice" && q.answer !== undefined) {
        if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= out.options.length) fail(`question ${i + 1}: answer must be an option index (0-based)`);
        out.answer = q.answer;
      }
      if (kind === "multi" && Array.isArray(q.answer)) out.answer = q.answer.filter((a) => Number.isInteger(a) && a >= 0 && a < out.options.length);
      if (kind === "number" && q.answer !== undefined) {
        out.answer = Number(q.answer);
        if (!Number.isFinite(out.answer)) fail(`question ${i + 1}: answer must be a number`);
        out.tolerance = Number(q.tolerance) > 0 ? Number(q.tolerance) : Math.abs(out.answer) * 0.01 || 1e-9;
      }
      for (const k of ["why", "unit", "placeholder", "image"]) if (str(q[k])) out[k] = str(q[k], 1500);
      if (Number(q.minutes) > 0) out.minutes = Math.min(Number(q.minutes), 180);
      if (Number(q.words) > 0) out.words = Number(q.words);
      out.idk = q.idk !== undefined ? !!q.idk : ["choice", "multi", "number"].includes(kind) && inp.purpose !== "setup" && inp.purpose !== "approve";
      out.own = q.own !== undefined ? !!q.own : kind === "choice";
      return out;
    }),
  };
}

// Graded choice questions are shuffled so the right answer isn't always first; `order` items always are.
// The shuffle is seeded by the question set's id, so a reload shows the same order.
export function shuffleAsk(ask, seed) {
  let h = crypto.createHash("sha1").update(String(seed)).digest().readUInt32LE(0);
  const rand = () => { h = (h + 0x6d2b79f5) >>> 0; let t = h; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (const q of ask.questions) {
    const graded = q.kind === "choice" && q.answer !== undefined;
    if (!(graded || q.kind === "order")) continue;
    const idx = q.options.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    if (q.kind === "order" && idx.every((v, i) => v === i) && idx.length > 1) [idx[0], idx[1]] = [idx[1], idx[0]];
    if (q.kind === "order") { q.correct = q.options.slice(); q.options = idx.map((i) => q.correct[i]); continue; }
    q.options = idx.map((i) => q.options[i]);
    q.answer = idx.indexOf(q.answer);
  }
  return ask;
}

// Grade one answer. Returns { ok: true|false|null, text } — text is how the tutor reads it.
export function grade(q, a = {}) {
  if (a.skip) return { ok: null, text: "(skipped)" };
  if (a.idk) return { ok: false, text: "I don't know" };
  if (a.own) return { ok: null, text: `in my own words: "${a.own}"` };
  switch (q.kind) {
    case "choice": {
      const pick = q.options[a.choice];
      if (pick === undefined) return { ok: null, text: "(no answer)" };
      const ok = q.answer === undefined ? null : a.choice === q.answer;
      return { ok, text: `"${pick}"${ok === null ? "" : ok ? " (correct)" : ` (wrong; correct: "${q.options[q.answer]}")`}` };
    }
    case "multi": {
      const picks = (a.choices || []).filter((i) => q.options[i] !== undefined).sort();
      const ok = q.answer === undefined ? null : JSON.stringify(picks) === JSON.stringify([...q.answer].sort());
      const text = picks.length ? picks.map((i) => `"${q.options[i]}"`).join(", ") : "(none)";
      return { ok, text: text + (ok === null ? "" : ok ? " (correct)" : ` (wrong; correct: ${q.answer.map((i) => `"${q.options[i]}"`).join(", ") || "none"})`) };
    }
    case "number": {
      const v = Number(String(a.value ?? "").replace(/,/g, ""));
      if (!Number.isFinite(v) || a.value === "" || a.value === undefined) return { ok: null, text: "(no answer)" };
      const ok = q.answer === undefined ? null : Math.abs(v - q.answer) <= q.tolerance;
      return { ok, text: `${v}${q.unit ? " " + q.unit : ""}${ok === null ? "" : ok ? " (correct)" : ` (wrong; expected ${q.answer}${q.unit ? " " + q.unit : ""})`}` };
    }
    case "order": {
      const seq = (a.order || []).map((i) => q.options[i]).filter((x) => x !== undefined);
      const ok = q.correct ? JSON.stringify(seq) === JSON.stringify(q.correct) : null;
      return { ok, text: seq.map((s, i) => `${i + 1}) ${s}`).join("  ") + (ok === null ? "" : ok ? " (correct order)" : " (not the right order)") };
    }
    case "task":
      return { ok: a.task === "done" ? true : a.task === "stuck" ? false : null, text: a.task === "done" ? "Done" : a.task === "stuck" ? `Stuck${a.text ? `: "${a.text}"` : ""}` : a.text ? `"${a.text}"` : "(no answer)" };
    default:
      return { ok: null, text: a.text ? `"${a.text}"` : "(no answer)" };
  }
}

// The message the tutor receives when the learner submits a question set.
export function answersMessage(id, ask, answers) {
  const lines = [`[Answers to question set ${id}]`];
  let right = 0, graded = 0;
  ask.questions.forEach((q, i) => {
    const g = grade(q, answers[i]);
    if (g.ok !== null) { graded++; if (g.ok) right++; }
    lines.push(`${q.n}. ${q.prompt.split("\n")[0].slice(0, 160)}\n   → ${g.text}`);
  });
  if (graded) lines.push(`Score: ${right}/${graded}. The app already showed which were right and your "why" lines; don't repeat them, react to what the answers reveal.`);
  return { text: lines.join("\n"), right, graded };
}

// ---------- show: a figure, image or interactive page in the lesson ----------

// The file an html figure lives in: named by its content, so the tool, the live stream and a lesson read back from
// its transcript later all land on the same file (the page then gets the figure kit: the theme, fonts, KaTeX and
// fit-to-width). Written if it isn't there yet.
export function showFile(slug, inp) {
  const html = String(inp.html);
  const dir = path.join(topicDir(slug), "figures");
  const hash = crypto.createHash("sha256").update(html).digest("hex").slice(0, 10);
  const file = path.join(dir, `${str(inp.name, 60).replace(/[^a-z0-9-]/gi, "-").replace(/-?\.?html?$/i, "") || "widget"}-${hash}.html`);
  if (!fs.existsSync(file)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, html); }
  return file;
}

export function normalizeShow(slug, inp) {
  const out = { title: str(inp.title, 200), caption: str(inp.caption, 600), height: Math.min(Math.max(Number(inp.height) || 420, 120), 1600) };
  if (str(inp.html)) {
    out.path = showFile(slug, inp);
  } else if (str(inp.path)) {
    out.path = path.resolve(str(inp.path, 500));
    if (!fs.existsSync(out.path)) fail(`no file at ${out.path}`);
  } else fail("show needs path or html");
  out.kind = /\.html?$/i.test(out.path) ? "html" : "image";
  return out;
}

// A scene for a block on the board (chalk's scene format; chalk validates the objects when it draws). Prediction
// gates become graded questions the stage asks before the step they reveal.
export function normalizeScene(inp) {
  const scene = inp.scene && typeof inp.scene === "object" ? (inp.scene.scene && typeof inp.scene.scene === "object" ? inp.scene.scene : inp.scene) : null;
  if (!scene || !Array.isArray(scene.objects) || !scene.objects.length) fail("scene needs a spec with objects (see chalk's scene.md)");
  const steps = Array.isArray(scene.steps) ? scene.steps.length : 1;
  const predict = (Array.isArray(inp.predict) ? inp.predict : []).map((p) => {
    const step = Math.trunc(Number(p.step));
    if (!(step >= 1 && step < steps)) fail(`predict.step ${p.step}: a reveal is a later step, 1 to ${steps - 1} (0-based)`);
    const kind = p.kind === "number" ? "number" : "choice";
    const q = { step, kind, prompt: str(p.prompt, 600) || fail("predict needs a prompt"), why: str(p.why, 600) };
    if (kind === "choice") {
      q.options = (Array.isArray(p.options) ? p.options : []).map((o) => str(String(o), 200)).filter(Boolean);
      if (q.options.length < 2) fail("a choice prediction needs 2+ options");
      if (Number.isInteger(p.answer) && q.options[p.answer] !== undefined) q.answer = p.answer;
    } else {
      if (Number.isFinite(Number(p.answer))) q.answer = Number(p.answer);
      q.unit = str(p.unit, 20);
      if (q.answer !== undefined) q.tolerance = Number(p.tolerance) > 0 ? Number(p.tolerance) : Math.abs(q.answer) * 0.05 || 1e-9;
    }
    return q;
  }).sort((a, b) => a.step - b.step);
  return { scene, predict, replaces: str(inp.replaces, 80) || undefined, title: str(scene.title, 120) };
}
