const args = process.argv.slice(2);
const [webSocketUrlOrEndpoint, maybeContextId, maybeExpression] = args;
const expression = args.length === 3 ? maybeExpression : maybeContextId;
const contextId = args.length === 3 ? Number(maybeContextId) : undefined;
if (!webSocketUrlOrEndpoint || !expression) {
  process.stderr.write(
    "usage: node cdp-eval.mjs <websocket-url> [execution-context-id] <expression>\n"
  );
  process.exit(2);
}

async function resolveWebSocketUrl(value) {
  if (value.startsWith("ws://")) {
    return value;
  }
  const endpoint = new URL(value);
  const extensionId = endpoint.searchParams.get("extensionId");
  const targetType = endpoint.searchParams.get("type");
  const listUrl = `${endpoint.protocol}//${endpoint.host}/json/list`;
  const targets = await fetch(listUrl).then((response) => response.json());
  const target = targets.find((item) => (
    (!extensionId || item.url.includes(extensionId))
    && (!targetType || item.type === targetType)
  ));
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("No matching CDP target");
  }
  return target.webSocketDebuggerUrl;
}

const webSocketUrl = await resolveWebSocketUrl(webSocketUrlOrEndpoint).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
const socket = new WebSocket(webSocketUrl);
const pending = new Map();
let sequence = 0;

socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (!message.id || !pending.has(message.id)) {
    return;
  }
  const { resolve, reject } = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) {
    reject(new Error(message.error.message));
  } else {
    resolve(message.result);
  }
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

socket.addEventListener("open", async () => {
  try {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      ...(contextId ? { contextId } : {})
    });
    process.stdout.write(`${JSON.stringify(result.result?.value ?? result, null, 2)}\n`);
    socket.close();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    socket.close();
    process.exitCode = 1;
  }
});

socket.addEventListener("error", () => {
  process.stderr.write("CDP websocket failed\n");
  process.exitCode = 1;
});
