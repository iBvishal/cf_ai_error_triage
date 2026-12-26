// Chat client. Talks to the session's TriageAgent over one WebSocket.
// All model output is inserted with textContent, never as HTML.

const SAMPLES = {
  "JS TypeError": `TypeError: Cannot read properties of undefined (reading 'email')
    at formatUser (/srv/app/src/users/format.js:42:18)
    at /srv/app/src/routes/profile.js:17:22
    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)`,
  "Same bug, other host": `2026-12-20T09:14:02.113Z ERROR TypeError: Cannot read properties of undefined (reading 'email')
    at formatUser (/home/deploy/releases/88/src/users/format.js:57:9)
    at /home/deploy/releases/88/src/routes/profile.js:19:22
    at Layer.handle [as handle_request] (/home/deploy/releases/88/node_modules/express/lib/router/layer.js:95:5)`,
  "Python KeyError": `Traceback (most recent call last):
  File "/app/worker.py", line 88, in run
    handle(job)
  File "/app/jobs/billing.py", line 31, in handle
    total = invoice["lines"][0]["amount"]
KeyError: 'lines'`,
  "Go panic": `panic: runtime error: invalid memory address or nil pointer dereference
[signal SIGSEGV: segmentation violation code=0x1 addr=0x18 pc=0x4a2f3c]

goroutine 1 [running]:
main.(*Server).handle(0x0, 0xc000012345)
	/home/ci/build/server.go:42 +0x1c
main.main()
	/home/ci/build/main.go:17 +0x25`,
};

const STAGES = [
  ["fingerprint", "Fingerprint"],
  ["recall", "Check memory"],
  ["triage", "Triage"],
  ["gate", "Gatekeeper"],
  ["revise", "Revise"],
  ["regate", "Re-check"],
  ["remember", "Remember"],
];
const GATE_LABEL = {
  approved: "Approved by gatekeeper",
  revised: "Revised, then approved",
  unverified: "Not verified",
};

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const inputEl = $("input");
const sendEl = $("send");

/** Tiny DOM builder: h("div", { class: "x" }, "text", childNode) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "onclick") el.addEventListener("click", value);
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) el.append(child);
  }
  return el;
}

/** Plain text with ``` fenced blocks and `inline code`, built as DOM nodes. */
function rich(text) {
  const out = [];
  String(text)
    .split(/```(?:\w+)?\n?/)
    .forEach((part, i) => {
      if (i % 2 === 1) return out.push(h("pre", {}, part.replace(/\n$/, "")));
      for (const para of part.split(/\n{2,}/)) {
        if (!para.trim()) continue;
        const pieces = para.split(/`([^`\n]+)`/).map((p, j) => (j % 2 === 1 ? h("code", {}, p) : p));
        out.push(h("p", {}, pieces));
      }
    });
  return out;
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

// ---- Rendering --------------------------------------------------------------

function renderTriage(card) {
  const { outcome } = card;
  const t = outcome.triage;
  const repeat = card.count > 1;
  return h(
    "article",
    { class: "card" },
    repeat &&
      h(
        "div",
        { class: "recall" },
        h("strong", {}, `Seen before · ${card.count}×`),
        ` Same fingerprint as the error you first sent ${ago(card.firstSeen)}.`,
        card.fromMemory ? " Reusing the stored verdict, so no model was called." : " Re-triaged on request.",
      ),
    h(
      "header",
      { class: "card-head" },
      h("span", { class: `sev sev-${t.severity}` }, t.severity),
      h("h3", {}, card.title),
    ),
    h(
      "div",
      { class: "meta" },
      h("code", { title: "SHA-256 of the normalised error type, message and top frames" }, card.fingerprint),
      h("span", {}, card.language),
      h("span", {}, `confidence ${Math.round(t.confidence * 100)}%`),
      h("span", { class: `gate gate-${outcome.gate}` }, GATE_LABEL[outcome.gate]),
    ),
    h("p", { class: "summary" }, t.summary),
    h("h4", {}, "Likely cause"),
    rich(t.likelyCause),
    t.evidence.length > 0 && [h("h4", {}, "Evidence"), h("ul", { class: "evidence" }, t.evidence.map((e) => h("li", {}, e)))],
    h("h4", {}, "Proposed fix"),
    rich(t.proposedFix),
    h(
      "details",
      {},
      h("summary", {}, "How this was produced"),
      h(
        "dl",
        {},
        h("dt", {}, "Gatekeeper"),
        h("dd", {}, outcome.gateNote || "No note."),
        outcome.objections.length > 0 && [
          h("dt", {}, outcome.gate === "revised" ? "Objections to the first draft" : "Open objections"),
          h("dd", {}, h("ul", {}, outcome.objections.map((o) => h("li", {}, o)))),
        ],
        h("dt", {}, "Model calls"),
        h("dd", {}, card.fromMemory ? `0 this time (${outcome.llmCalls} when first triaged)` : String(outcome.llmCalls)),
        h("dt", {}, "Fingerprint input"),
        h("dd", {}, h("pre", {}, card.canonical)),
      ),
      card.fromMemory &&
        h("button", { type: "button", class: "link", onclick: () => socket.send(JSON.stringify({ type: "retriage", fingerprint: card.fingerprint })) }, "Triage it again anyway"),
    ),
  );
}

function renderMessage(message) {
  let body;
  if (message.kind === "triage") body = renderTriage(message.card);
  else if (message.role === "user" && message.text.includes("\n")) body = h("pre", { class: "bubble" }, message.text);
  else body = h("div", { class: "bubble" }, rich(message.text));
  return h("div", { class: `msg ${message.role} ${message.kind}`, "data-id": message.id }, body);
}

function addMessage(message) {
  if (messagesEl.querySelector(`[data-id="${CSS.escape(message.id)}"]`)) return;
  messagesEl.querySelector(".empty")?.remove();
  messagesEl.append(renderMessage(message));
  placeProgress();
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderHistory(messages) {
  messagesEl.replaceChildren();
  if (messages.length === 0) {
    messagesEl.append(
      h(
        "div",
        { class: "empty" },
        h("h2", {}, "Paste an error to start"),
        h("p", {}, "Each error gets a fingerprint. Send the same bug twice, even from another host or deploy, and it is recognised instead of triaged again."),
      ),
    );
  }
  for (const message of messages) messagesEl.append(renderMessage(message));
  placeProgress();
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ---- Live progress of the running Workflow ------------------------------------

let progress = null; // { runId, stages: { [stage]: { status, detail } } }
const progressEl = h("div", { class: "msg assistant progress" });

function placeProgress() {
  if (!progress) return progressEl.remove();
  const seen = Object.keys(progress.stages);
  const steps = STAGES.filter(([key]) => seen.includes(key) || !["revise", "regate"].includes(key));
  progressEl.replaceChildren(
    h(
      "ol",
      { class: "steps" },
      steps.map(([key, label]) => {
        const s = progress.stages[key];
        return h("li", { "data-status": s?.status ?? "pending" }, label, s?.detail && h("small", {}, s.detail));
      }),
    ),
  );
  messagesEl.append(progressEl);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function onState(state) {
  const mode = $("mode");
  mode.hidden = state.llmMode !== "mock";
  mode.textContent = "mock model (offline)";

  const running = state.activeRun;
  if (!running) progress = null;
  else if (progress?.runId !== running.id) progress = { runId: running.id, stages: {} };
  placeProgress();
  sendEl.disabled = Boolean(running);

  $("incidents").replaceChildren(
    ...(state.incidents.length === 0
      ? [h("li", { class: "none" }, "Nothing yet.")]
      : state.incidents.map((i) =>
          h(
            "li",
            {},
            h("span", { class: `dot sev-${i.severity}`, title: i.severity }),
            h("div", {}, h("strong", {}, i.title), h("div", { class: "meta" }, h("code", {}, i.fingerprint), h("span", {}, `seen ${i.count}×`), h("span", {}, ago(i.lastSeen)))),
          ),
        )),
  );
}

// ---- Connection ---------------------------------------------------------------

function sessionId() {
  let id = localStorage.getItem("triage-session");
  if (!id) localStorage.setItem("triage-session", (id = crypto.randomUUID()));
  return id;
}

let socket;
let retryMs = 500;

function connect() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${scheme}://${location.host}/agents/triage-agent/${sessionId()}`);
  $("conn").dataset.state = "connecting";
  $("conn").textContent = "connecting";

  socket.addEventListener("open", () => {
    retryMs = 500;
    $("conn").dataset.state = "open";
    $("conn").textContent = "connected";
  });
  socket.addEventListener("message", (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data.type === "cf_agent_state") onState(data.state);
    else if (data.type === "history") renderHistory(data.messages);
    else if (data.type === "message") addMessage(data.message);
    else if (data.type === "progress" && progress?.runId === data.runId) {
      progress.stages[data.stage] = { status: data.status, detail: data.detail };
      placeProgress();
    }
  });
  socket.addEventListener("close", () => {
    $("conn").dataset.state = "closed";
    $("conn").textContent = "reconnecting";
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 8000);
  });
}

function send(text) {
  const trimmed = text.trim();
  if (!trimmed || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "chat", text: trimmed }));
}

// ---- Input ----------------------------------------------------------------------

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  if (sendEl.disabled) return;
  send(inputEl.value);
  inputEl.value = "";
});
inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
});
for (const [label, text] of Object.entries(SAMPLES)) {
  $("samples").append(
    h("button", { type: "button", class: "chip", onclick: () => ((inputEl.value = text), inputEl.focus()) }, label),
  );
}
$("reset").addEventListener("click", () => {
  if (confirm("Clear this session's messages and remembered errors?")) socket.send(JSON.stringify({ type: "reset" }));
});

renderHistory([]);
connect();
