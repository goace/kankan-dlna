"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMessageReader, encodeMessage, MAX_MESSAGE_BYTES } = require("../native/lib/protocol");

test("native messaging handles split and joined frames", () => {
  const received = [];
  const reader = createMessageReader((value) => received.push(value));
  const first = encodeMessage({ type: "hello", value: 1 });
  const second = encodeMessage({ type: "status", value: 2 });
  const joined = Buffer.concat([first, second]);

  reader.push(joined.subarray(0, 2));
  reader.push(joined.subarray(2, 9));
  reader.push(joined.subarray(9));
  reader.finish();

  assert.deepEqual(received, [
    { type: "hello", value: 1 },
    { type: "status", value: 2 }
  ]);
});

test("native messaging rejects invalid lengths", () => {
  const reader = createMessageReader(() => {});
  const header = Buffer.alloc(4);
  header.writeUInt32LE(MAX_MESSAGE_BYTES + 1, 0);
  assert.throws(() => reader.push(header), /Invalid native message length/);
});
