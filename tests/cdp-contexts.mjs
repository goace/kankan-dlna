const [webSocketUrl] = process.argv.slice(2);
if (!webSocketUrl) {
  process.stderr.write("usage: node cdp-contexts.mjs <websocket-url>\n");
  process.exit(2);
}

const socket = new WebSocket(webSocketUrl);
const contexts = [];
let sequence = 0;

socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.method === "Runtime.executionContextCreated") {
    const context = message.params.context;
    contexts.push({
      id: context.id,
      origin: context.origin,
      name: context.name,
      type: context.auxData?.type,
      isDefault: context.auxData?.isDefault
    });
  }
});

socket.addEventListener("open", () => {
  socket.send(JSON.stringify({
    id: ++sequence,
    method: "Runtime.enable",
    params: {}
  }));
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify(contexts, null, 2)}\n`);
    socket.close();
  }, 800);
});
