"use strict";

const byId = id => document.getElementById(id);
const token = document.querySelector('meta[name="tutor-token"]').content;
const conversation = byId("conversation");
const originalWelcome = byId("welcome").cloneNode(true);
const referencePanel = byId("lesson-reference");
let referenceCanvases = [];
const state = {messages: [], checks: [], path: "", revision: "", talk: false, checking: false, epoch: 0};
let editorPatch = null;
let checkedEditorPatch = null;
let useEditor = false;
let editorEnabled = false;
let followSaves = false;

function selection() {
  if (useEditor && editorPatch) return {path: editorPatch.name, patch_text: editorPatch.text};
  return {path: state.path};
}

function adjustButtons() {
  byId("runtime").disabled = useEditor || !state.path || state.checking;
  byId("audio").disabled = useEditor || !state.path || state.checking;
  byId("review").disabled = !selection().path || state.talk;
  byId("use-editor").disabled = !editorPatch;
  byId("use-editor").setAttribute("aria-pressed", String(useEditor));
  byId("open-in-editor").disabled = !editorPatch || !state.path;
  byId("follow-saves").disabled = !editorPatch || !state.path;
  byId("follow-saves").setAttribute("aria-pressed", String(followSaves));
}

async function api(path, body) {
  const options = {headers: {"X-Tutor-Token": token}};
  if (body !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The tutor request failed.");
  return data;
}

function watchStatus(text, type = "") {
  const status = byId("watch-status");
  status.textContent = text;
  status.className = type ? "status " + type : "status";
}

function showResult(result) {
  const region = byId("check-result");
  const summary = document.createElement("p");
  const passed = result.checks.filter(check => check.passed).length;
  const boxCount = result.canvases.reduce((total, canvas) => total + canvas.boxes.length, 0);
  const cordCount = result.canvases.reduce((total, canvas) => total + canvas.connections.length, 0);
  summary.textContent = result.checks.length
    ? passed + " of " + result.checks.length + " lesson checks passed."
    : boxCount + (boxCount === 1 ? " box · " : " boxes · ") + cordCount +
      (cordCount === 1 ? " cord across " : " cords across ") + result.canvases.length + " canvas" +
      (result.canvases.length === 1 ? "." : "es.");
  region.replaceChildren(summary);
  const list = document.createElement("ul");
  for (const check of result.checks) {
    const item = document.createElement("li");
    item.className = check.passed ? "passed" : "missing";
    const icon = document.createElement("span");
    icon.textContent = check.passed ? "✓" : "×";
    icon.setAttribute("aria-hidden", "true");
    const text = document.createElement("div");
    text.textContent = check.label;
    const detail = document.createElement("small");
    detail.textContent = check.detail;
    text.append(detail);
    item.append(icon, text);
    list.append(item);
  }
  if (list.childElementCount) region.append(list);
  const details = [...result.errors];
  if (result.runtime.status !== "skipped") {
    details.push(result.runtime.status === "accepted"
      ? "Vanilla Pd loaded this patch."
      : result.runtime.diagnostics || "Pure Data could not load this patch.");
  }
  if (result.audio?.status === "audible") {
    details.push("Audio passed · peak " + result.audio.peak.toFixed(3) +
      " · " + (result.audio.duration_ms / 1000).toFixed(1) + " s render");
  } else if (result.audio?.status === "failed") {
    details.push(result.audio.diagnostics);
  }
  if (details.length) {
    const text = document.createElement("p");
    text.className = result.valid && result.runtime.status === "accepted" ? "passed" : "missing";
    text.textContent = details.join("\n");
    region.append(text);
  }
  state.revision = result.revision;
  const ok = result.valid && passed === result.checks.length && result.audio?.status !== "failed" &&
    !["failed", "unavailable"].includes(result.runtime.status);
  watchStatus(ok ? (useEditor ? "Browser patch checked" : "Saved patch checked") : "Needs attention", ok ? "good" : "bad");
}

async function checkPatch(runtime = false, audio = false) {
  const patch = selection();
  if (!patch.path || state.checking) return;
  const snapshot = useEditor ? editorPatch : null;
  state.checking = true;
  byId("check").disabled = true;
  adjustButtons();
  const epoch = state.epoch;
  watchStatus(audio ? "Checking audio…" : runtime ? "Running Pd…" : "Checking…");
  try {
    const result = await api("/api/check", {...patch, checks: state.checks, runtime, audio});
    if (epoch === state.epoch && (snapshot ? useEditor && snapshot === editorPatch : !useEditor && patch.path === state.path)) {
      showResult(result);
      checkedEditorPatch = snapshot;
    }
  } catch (error) {
    if (epoch === state.epoch && (snapshot ? useEditor && snapshot === editorPatch : !useEditor && patch.path === state.path)) {
      const message = document.createElement("p");
      message.className = "missing";
      message.textContent = error.message;
      byId("check-result").replaceChildren(message);
      watchStatus(snapshot ? "Browser patch needs attention" : "Awaiting saved patch", "bad");
      checkedEditorPatch = snapshot;
    }
  } finally {
    state.checking = false;
    byId("check").disabled = false;
    adjustButtons();
  }
}

function addMessage(role, text) {
  conversation.querySelector("#welcome")?.remove();
  const article = document.createElement("article");
  article.className = "message " + role;
  article.textContent = text;
  conversation.append(article);
  conversation.scrollTop = conversation.scrollHeight;
  return article;
}

function showReferenceCanvas() {
  const canvas = referenceCanvases[Number(byId("reference-canvas").value || 0)];
  if (!canvas) {
    byId("reference-image").removeAttribute("src");
    return;
  }
  byId("reference-image").alt = "Read-only reference for " + canvas.title;
  byId("reference-image").src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(canvas.svg);
}

function updateReference(canvases) {
  const select = byId("reference-canvas");
  const previous = referenceCanvases[Number(select.value || 0)]?.title;
  referenceCanvases = canvases || [];
  referencePanel.hidden = !referenceCanvases.length;
  select.hidden = referenceCanvases.length < 2;
  select.replaceChildren(...referenceCanvases.map((canvas, index) => new Option(canvas.title, index)));
  const retained = referenceCanvases.findIndex(canvas => canvas.title === previous);
  if (retained >= 0) select.value = retained;
  if (referenceCanvases.length) conversation.append(referencePanel);
  else referencePanel.open = false;
  showReferenceCanvas();
}

byId("reference-canvas").addEventListener("change", showReferenceCanvas);

function scrollToReference() {
  if (!referencePanel.open || referencePanel.hidden) return;
  const panel = referencePanel.getBoundingClientRect();
  const viewport = conversation.getBoundingClientRect();
  if (panel.bottom > viewport.bottom) {
    conversation.scrollTop += Math.min(panel.top - viewport.top, panel.bottom - viewport.bottom);
  }
}

referencePanel.addEventListener("toggle", scrollToReference);
byId("reference-image").addEventListener("load", scrollToReference);

async function ask(text) {
  if (!text || state.talk) return;
  const prompt = byId("prompt");
  state.talk = true;
  byId("send").disabled = true;
  byId("review").disabled = true;
  byId("reset").disabled = true;
  prompt.value = "";
  addMessage("user", text);
  state.messages.push({role: "user", content: text});
  const pending = addMessage("assistant", "Qwen is thinking…");
  try {
    const reply = await api("/api/talk", {
      ...selection(), messages: state.messages.slice(-24), checks: state.checks,
    });
    pending.textContent = reply.reply;
    state.messages.push({role: "assistant", content: reply.reply});
    state.checks = reply.checks;
    updateReference(reply.reference);
    state.revision = "";
    checkedEditorPatch = null;
    if (selection().path) await checkPatch();
  } catch (error) {
    state.messages.pop();
    pending.classList.add("error");
    pending.textContent = error.message;
    if (!prompt.value) prompt.value = text;
  } finally {
    state.talk = false;
    byId("send").disabled = false;
    adjustButtons();
    byId("reset").disabled = false;
    conversation.scrollTop = conversation.scrollHeight;
    prompt.focus();
  }
}

byId("prompt-form").addEventListener("submit", event => {
  event.preventDefault();
  ask(byId("prompt").value.trim());
});
byId("prompt").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    byId("prompt-form").requestSubmit();
  }
});
byId("patch-form").addEventListener("submit", event => {
  event.preventDefault();
  state.path = byId("patch").value.trim();
  useEditor = false;
  state.revision = "";
  adjustButtons();
  checkPatch();
  if (followSaves && state.path) loadSavedInEditor(false);
});
byId("runtime").addEventListener("click", () => checkPatch(true));
byId("audio").addEventListener("click", () => checkPatch(true, true));
byId("review").addEventListener("click", () => ask("Check my current patch for this step. Tell me what to fix, or give me the next step if it passes."));
byId("reset").addEventListener("click", () => {
  state.messages = [];
  state.checks = [];
  updateReference([]);
  state.epoch += 1;
  state.revision = "";
  checkedEditorPatch = null;
  conversation.replaceChildren(originalWelcome.cloneNode(true));
  byId("prompt").value = "";
  if (selection().path) checkPatch();
  byId("prompt").focus();
});

let polling = false;
setInterval(async () => {
  if (useEditor) {
    if (editorPatch !== checkedEditorPatch) await checkPatch();
    return;
  }
  if (polling || state.checking || !state.path) return;
  polling = true;
  const path = state.path;
  try {
    const saved = await api("/api/revision?path=" + encodeURIComponent(path));
    if (path === state.path && saved.revision !== state.revision) {
      if (followSaves) await loadSavedInEditor(false);
      await checkPatch();
    }
  } catch (error) {
    if (path === state.path) watchStatus("Awaiting saved patch", "bad");
  } finally {
    polling = false;
  }
}, 1800);

window.addEventListener("message", event => {
  if (!editorEnabled || event.origin !== window.location.origin || event.source !== byId("pd-editor").contentWindow) return;
  const data = event.data;
  if (data?.type !== "pd-bottlerocket:snapshot" || typeof data.name !== "string" ||
      typeof data.text !== "string" || data.text.length > 2_000_000) return;
  const first = editorPatch === null;
  editorPatch = {name: data.name, text: data.text};
  if (first && !state.path) useEditor = true;
  adjustButtons();
  if (useEditor) checkPatch();
});

byId("use-editor").addEventListener("click", () => {
  if (!editorPatch) return;
  useEditor = !useEditor;
  if (useEditor) followSaves = false;
  checkedEditorPatch = null;
  state.revision = "";
  adjustButtons();
  if (selection().path) checkPatch();
  else watchStatus("No file selected");
});

async function loadSavedInEditor(editable) {
  if (!state.path) return;
  const path = state.path;
  try {
    const patch = await api("/api/editor-open?path=" + encodeURIComponent(path));
    if (state.path !== path || (!editable && !followSaves)) return;
    byId("pd-editor").contentWindow.postMessage(
      {type: "pd-bottlerocket:open", ...patch, editable}, window.location.origin,
    );
  } catch (error) {
    watchStatus(error.message, "bad");
  }
}

byId("open-in-editor").addEventListener("click", async () => {
  followSaves = false;
  useEditor = true;
  adjustButtons();
  await loadSavedInEditor(true);
});

byId("follow-saves").addEventListener("click", async () => {
  followSaves = !followSaves;
  if (followSaves) {
    useEditor = false;
    state.revision = "";
  }
  adjustButtons();
  if (followSaves) {
    await loadSavedInEditor(false);
    await checkPatch();
  }
});

api("/api/session").then(session => {
  byId("workspace").textContent = session.workspace;
  if (session.editor) {
    editorEnabled = true;
    document.body.classList.add("with-editor");
    byId("editor-pane").hidden = false;
    byId("pd-editor").src = "/editor/";
  }
  for (const path of session.files) {
    const option = document.createElement("option");
    option.value = path;
    byId("patches").append(option);
  }
  if (session.patch) {
    byId("patch").value = session.patch;
    byId("patch-form").requestSubmit();
  }
}).catch(error => {
  watchStatus(error.message, "bad");
});
