// A practice test can be the real exam's length: up to 40 questions and a countdown for the whole set; other sets stay short.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teach-practice-test-"));
Object.assign(process.env, { TEACH_DATA: path.join(tmp, "learning"), TEACH_STATE: path.join(tmp, "state") });
const ops = await import("../lib/ops.mjs");

test("a practice test takes up to 40 questions and a whole-set time limit; other sets stay at 8", () => {
  const qs = (n) => Array.from({ length: n }, (_, i) => ({ prompt: `q${i}`, options: ["a", "b", "c", "d"], answer: 0 }));
  const p = ops.normalizeAsk({ purpose: "practice", minutes: 110, questions: qs(30) });
  assert.equal(p.questions.length, 30); assert.equal(p.minutes, 110);
  assert.throws(() => ops.normalizeAsk({ purpose: "check", questions: qs(9) }), /1 to 8/);
  assert.throws(() => ops.normalizeAsk({ purpose: "practice", questions: qs(41) }), /1 to 40/);
  assert.equal(ops.normalizeAsk({ purpose: "check", minutes: 5, questions: qs(2) }).minutes, undefined);
});
