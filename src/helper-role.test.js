import test from "node:test";
import assert from "node:assert/strict";
import { helperRole } from "./helper-role.js";

test("a valid role wins and edit calls are implementors", () => {
  for (const role of ["reader", "planner", "implementor", "auditor"]) {
    assert.equal(helperRole({ role, prompt: "Review this plan", readOnly: true }), role);
    assert.equal(helperRole({ role, prompt: "change it", readOnly: false }), role);
  }
  assert.equal(helperRole({ prompt: "Review this plan" }), "implementor");
  assert.equal(helperRole({ prompt: "fix the lock", readOnly: false }), "implementor");
  assert.equal(helperRole({ role: "unknown", prompt: "audit this", readOnly: true }), "auditor");
});

test("read-only prompts pick an auditor before a planner, with word boundaries", () => {
  assert.equal(helperRole({ prompt: "Review this plan", readOnly: true }), "auditor");
  assert.equal(helperRole({ prompt: "Please audit the lock code", readOnly: true }), "auditor");
  assert.equal(helperRole({ prompt: "I need a second opinion on the change", readOnly: true }), "auditor");
  assert.equal(helperRole({ prompt: "reviewing the diff", readOnly: true }), "auditor");
  assert.equal(helperRole({ prompt: "write a plan for the work", readOnly: true }), "planner");
  assert.equal(helperRole({ prompt: "design a schema", readOnly: true }), "planner");
  assert.equal(helperRole({ prompt: "read src/a.js and explain it", readOnly: true }), "reader");
  for (const prompt of ["the planet is far", "a preview of the file", "blueprint only", "designated driver"]) {
    assert.equal(helperRole({ prompt, readOnly: true }), "reader", prompt);
  }
});

test("only the first 2000 characters of the prompt are read", () => {
  const filler = "x ".repeat(1000);
  assert.equal(helperRole({ prompt: filler.slice(0, 1990) + " audit this", readOnly: true }), "auditor");
  assert.equal(helperRole({ prompt: filler + "audit this", readOnly: true }), "reader");
  assert.equal(helperRole({ prompt: 42, readOnly: true }), "reader");
  assert.equal(helperRole({ readOnly: true }), "reader");
});