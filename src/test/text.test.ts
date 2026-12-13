import assert from "node:assert/strict";
import test from "node:test";
import { findInstructionLine, indentationOf } from "../text";

test("indentationOf preserves tabs and spaces", () => {
  assert.equal(indentationOf("\t  return value"), "\t  ");
  assert.equal(indentationOf("return value"), "");
});

test("findInstructionLine finds a nearby unchanged instruction", () => {
  assert.equal(findInstructionLine(["def f():", "    # implement", "    pass"], 1, "    # implement"), 1);
});

test("findInstructionLine never selects changed or distant text", () => {
  assert.equal(findInstructionLine(["    # implement", "", "", "", "    # implement"], 0, "changed"), undefined);
  assert.equal(findInstructionLine(["    # implement", "", "", "", "    # implement"], 0, "    # implement"), 0);
});
