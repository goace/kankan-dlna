"use strict";

const MAX_MESSAGE_BYTES = 1024 * 1024;

function encodeMessage(value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function createMessageReader(onMessage, { maxBytes = MAX_MESSAGE_BYTES } = {}) {
  let buffer = Buffer.alloc(0);
  let closed = false;

  function push(chunk) {
    if (closed) {
      return;
    }
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > maxBytes) {
        throw new Error("Invalid native message length");
      }
      if (buffer.length < length + 4) {
        return;
      }
      const body = buffer.subarray(4, length + 4).toString("utf8");
      buffer = buffer.subarray(length + 4);
      onMessage(JSON.parse(body));
    }
  }

  function finish() {
    closed = true;
    if (buffer.length !== 0) {
      throw new Error("Truncated native message");
    }
  }

  return { push, finish };
}

module.exports = {
  MAX_MESSAGE_BYTES,
  createMessageReader,
  encodeMessage
};
