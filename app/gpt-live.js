// GPT-Live holds the spoken conversation. When it hands a task over, the same
// OpenAI model and checks that run a typed request carry it out.
const { ProxiedSocket } = require("./proxy");
const { OpenAI } = require("./openai");
const { spokenStop } = require("./languages");

const url = "wss://api.openai.com/v1/live/sessions";
const instructions = `You are Opensky, a quick, friendly voice for controlling this computer. Speak in short sentences. Whenever the user asks you to do something on the computer, or asks about what is on the screen, delegate it right away. You cannot see the screen or act yourself. Say something brief while the work runs. Never claim something was done until the result arrives.`;
// Trailing words can arrive just after the hand-off.
const settle = 200;
// A pause this long starts a new utterance.
const pause = 800;

function refused(status) {
  return (
    {
      401: "Check your OpenAI API key.",
      403: "Check your OpenAI API key and access to GPT-Live.",
      429: "OpenAI rate limit or quota reached. Check your usage and try again.",
    }[status] || "GPT-Live refused the connection."
  );
}

class GPTLive {
  constructor(key, callbacks, Socket = ProxiedSocket, Backend = OpenAI) {
    Object.assign(this, callbacks);
    this.turns = [];
    this.task = null;
    this.started = false;
    this.backend = new Backend(key, {
      ...callbacks,
      model: callbacks.backendModel || "gpt-6.1-terra",
      done: (message) => this.finished(message),
      error: (message) => this.fail(message),
    });
    this.ready = new Promise((resolve) => (this.opened = resolve));
    this.ws = new Socket(url, {
      headers: { Authorization: "Bearer " + key },
      perMessageDeflate: false,
      handshakeTimeout: 10000,
    });
    this.ws.on("open", () => {
      if (this.closed) return;
      this.send("session.start", {
        session: {
          model: "gpt-live-1.2",
          instructions:
            instructions + "\nUser preferences: " + this.preferences,
          audio: {
            format: { type: "audio/pcm", rate: 24000 },
            output: { voice: "marin" },
          },
          delegation: { type: "client" },
        },
      });
    });
    this.ws.on("message", (data) => {
      if (this.closed) return;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        return this.fail("Invalid GPT-Live message.");
      }
      this.receive(event ?? {});
    });
    this.ws.on("unexpected-response", (_, res) => {
      res.resume();
      this.fail(this.say(refused(res.statusCode)));
    });
    // ws errors can quote the server response or a network address.
    this.ws.on("error", () =>
      this.fail(this.say("GPT-Live connection failed. Try again.")),
    );
    this.ws.on("close", () => this.fail("Disconnected. Try again."));
  }
  say(message) {
    return this.tr?.(message) ?? message;
  }
  voiceReady() {
    return this.ready;
  }
  send(type, data = {}) {
    if (this.closed || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({ type, ...data }));
  }
  audio(bytes) {
    if (!this.started) return;
    this.send("session.input_audio.append", {
      audio: Buffer.from(bytes).toString("base64"),
    });
  }
  // Tell the voice something. "commentary" is spoken, "thinking" is not.
  tell(kind, id, content) {
    this.send(`session.${kind}.append`, {
      delegation_id: id,
      content: String(content).slice(0, 1500),
    });
  }
  receive(e) {
    switch (e.type) {
      case "session.started":
        this.started = true;
        this.opened();
        this.status("Listening…");
        break;
      case "session.input_transcript.delta":
        this.heard("User", e);
        break;
      case "session.output_transcript.delta":
        this.heard("Assistant", e);
        break;
      case "session.output_audio.delta":
        if (typeof e.delta === "string") this.play?.(e.delta);
        break;
      case "session.delegation.created":
        if (typeof e.delegation?.id === "string")
          this.delegate(e.delegation.id);
        break;
      case "session.closed":
        this.fail("Disconnected. Try again.");
        break;
      case "error":
        // A rejected update leaves a running session usable.
        if (!this.started)
          this.fail(e.error?.message || "GPT-Live request failed.");
        break;
    }
  }
  heard(who, { delta, start_ms, end_ms }) {
    if (typeof delta !== "string" || !delta) return;
    let turn = this.turns.at(-1);
    if (turn?.who !== who || start_ms - turn.end > pause) {
      turn = { who, text: "", end: 0 };
      this.turns = [...this.turns, turn].slice(-12);
    }
    turn.text += delta;
    turn.end = end_ms;
    // Stop works by voice, whatever GPT-Live makes of it.
    if (who === "User" && spokenStop(turn.text)) this.workflow?.(turn.text);
  }
  delegate(id) {
    if (this.task) this.interrupt();
    const task = (this.task = { id });
    task.timer = setTimeout(() => {
      if (this.closed || this.task !== task) return;
      const talk = this.turns
        .map(({ who, text }) => `${who}: ${text.trim()}`)
        .join("\n");
      this.backend.history = [];
      this.backend.ask(
        `Conversation so far:\n${talk}\n\nCarry out the user's latest request. Reply in one or two short sentences.`,
      );
    }, settle);
  }
  finished(message) {
    const { task } = this;
    this.task = null;
    // Typed requests have no hand-off, and aren't read aloud.
    if (task) this.tell("commentary", task.id, message);
    this.done(message);
  }
  ask(text) {
    if (this.closed) return;
    this.interrupt();
    return this.backend.ask(text);
  }
  interrupt() {
    const { task } = this;
    this.task = null;
    if (task) {
      clearTimeout(task.timer);
      this.tell("thinking", task.id, "The task was stopped before finishing.");
    }
    this.hush?.();
    // Also cancels the desktop actions.
    this.backend.interrupt();
  }
  close() {
    if (this.closed) return;
    clearTimeout(this.task?.timer);
    this.task = null;
    this.send("session.close");
    this.closed = true;
    this.opened();
    this.backend.close();
    this.ws.close();
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = GPTLive;
