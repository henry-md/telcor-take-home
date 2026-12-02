import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceDisplay } from "../src/lib/source-display.ts";

const selected = (display) => display.range && display.text.slice(display.range.start, display.range.end);

test("targets the specified JSON field when identical excerpts occur earlier", () => {
  const content = JSON.stringify({ er: { result: "Negative" }, pr: { result: "Negative" }, her2: { result: "Negative" } });
  const display = sourceDisplay(content, "json", { location: "json:/her2/result@0:8", exactExcerpt: "Negative" });
  assert.equal(selected(display), "Negative");
  assert.ok(display.range.start > display.text.indexOf('"her2"'));
  assert.equal(display.text, JSON.stringify(JSON.parse(content), null, 2));
});

test("maps decoded offsets through JSON escaping, pointer escaping, arrays, and Unicode", () => {
  const value = 'before\n"target"\\😀\u0001after';
  const excerpt = '"target"\\😀\u0001';
  const content = JSON.stringify({ "a/b~": [value] });
  const start = value.indexOf('"target"');
  const display = sourceDisplay(content, "json", { location: `json:/a~1b~0/0@${start}:${start + excerpt.length}`, exactExcerpt: excerpt });
  assert.equal(selected(display), JSON.stringify(excerpt).slice(1, -1));
  assert.equal(JSON.parse(display.text)["a/b~"][0], value);
});

test("text and Markdown citations use offsets rather than the first matching phrase", () => {
  const content = "Repeated finding.\n\nRepeated finding.";
  const start = content.lastIndexOf("Repeated");
  const display = sourceDisplay(content, "markdown", { location: `text@${start}:${content.length}`, exactExcerpt: "Repeated finding." });
  assert.equal(display.range.start, start);
  assert.equal(selected(display), "Repeated finding.");
  assert.equal(display.text, content);
});

test("invalid pointers, ranges, or quotes never fall back to a misleading text match", () => {
  const content = '{"result":"Negative"}';
  for (const citation of [
    { location: "json:/missing@0:8", exactExcerpt: "Negative" },
    { location: "json:/result@0:9", exactExcerpt: "Negative" },
    { location: "json:/result@0:8", exactExcerpt: "Positive" },
    { location: "json:/result@9007199254740992:9007199254741000", exactExcerpt: "Negative" },
  ]) assert.equal(sourceDisplay(content, "json", citation).range, null);
});

test("supports primitive JSON fields and a root JSON string", () => {
  assert.equal(selected(sourceDisplay('{"age":58}', "json", { location: "json:/age@0:2", exactExcerpt: "58" })), "58");
  assert.equal(selected(sourceDisplay('"Root string"', "json", { location: "json:/@5:11", exactExcerpt: "string" })), "string");
});
