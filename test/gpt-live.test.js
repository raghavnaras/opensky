const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");
const GPTLive = require("../app/gpt-live");

class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
  }
  event(data) {
    this.emit("message", Buffer.from(JSON.stringify(data)));
  }
}
class Backend {
  asked = [];
  interrupts = 0;
  constructor(key, callbacks) {
    this.callbacks = callbacks;
  }
  ask(text) {
    this.asked.push(text);
  }
  interrupt() {
    this.interrupts++;
  }
  close() {
    this.closed = true;
  }
}
function setup() {
  const seen = { done: [], errors: [], played: [], stops: [], hushed: 0 };
  const client = new GPTLive(
    "fake",
    {
      preferences: "",
      status: () => {},
      done: (s) => seen.done.push(s),
      error: (s) => seen.errors.push(s),
      play: (s) => seen.played.push(s),
      hush: () => seen.hushed++,
      workflow: (s) => seen.stops.push(s),
    },
    Socket,
    Backend,
  );
  const { ws, backend } = client;
  ws.emit("open");
  ws.event({ type: "session.started" });
  const say = (delta, start_ms = 0) =>
    ws.event({
      type: "session.input_transcript.delta",
      delta,
      start_ms,
      end_ms: start_ms + 100,
    });
  const hand = (id) =>
    ws.event({ type: "session.delegation.created", delegation: { id } });
  return { client, ws, backend, seen, say, hand };
}

test("starts a client delegation session, then streams sound both ways", () => {
  const { client, ws, seen } = setup();
  assert.equal(ws.sent[0].type, "session.start");
  assert.deepEqual(ws.sent[0].session.delegation, { type: "client" });
  client.audio(new Uint8Array([1, 0]));
  assert.equal(ws.sent[1].type, "session.input_audio.append");
  ws.event({ type: "session.output_audio.delta", delta: "AQA=" });
  assert.deepEqual(seen.played, ["AQA="]);
});

test("a hand-off runs the latest request and speaks the result", async () => {
  const { ws, backend, seen, say, hand } = setup();
  hand("d1");
  say("open Safari");
  await wait(250);
  assert.match(backend.asked[0], /User: open Safari/);
  backend.callbacks.done("Safari is open");
  const spoken = ws.sent.find((e) => e.type === "session.commentary.append");
  assert.equal(spoken.delegation_id, "d1");
  assert.equal(spoken.content, "Safari is open");
  assert.deepEqual(seen.done, ["Safari is open"]);
});

test("interrupting or replacing a hand-off cancels its actions", async () => {
  const { client, backend, seen, hand } = setup();
  hand("d1");
  client.interrupt();
  await wait(250);
  assert.deepEqual(backend.asked, []);
  assert.equal(backend.interrupts, 1);
  assert.equal(seen.hushed, 1);
  hand("d2");
  await wait(250);
  hand("d3");
  assert.equal(backend.interrupts, 2);
  client.close();
});

test("a spoken stop reaches Opensky's own stop, after a pause too", () => {
  const { seen, say } = setup();
  say("open Safari", 0);
  say("stop", 5000);
  assert.deepEqual(seen.stops, ["stop"]);
});

test("closing sends nothing more and runs no pending hand-off", async () => {
  const { client, ws, backend, seen, hand } = setup();
  hand("d1");
  client.close();
  const sent = ws.sent.length;
  client.audio(new Uint8Array([1, 0]));
  await wait(250);
  assert.equal(ws.sent.length, sent);
  assert.equal(ws.sent.at(-1).type, "session.close");
  assert.deepEqual(backend.asked, []);
  assert.equal(backend.closed, true);
  assert.deepEqual(seen.errors, []);
});
