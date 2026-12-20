"use strict";

const byId = id => document.getElementById(id);
const token = document.querySelector('meta[name="tutor-token"]').content;
const conversation = byId("conversation");
const originalWelcome = byId("welcome").cloneNode(true);
const referencePanel = byId("lesson-reference");
const chat = byId("lesson-chat");
const chatToggle = byId("chat-toggle");
const chatTitlebar = byId("chat-titlebar");
const editorFrame = byId("pd-editor");
const blankPatch = {name: "untitled.pd", text: "#N canvas 80 80 720 480 12;\n"};
let referenceCanvases = [];
const state = {messages: [], instructions: "", checks: [], previousReview: null, talk: false, checking: false, epoch: 0};
let editorPatch = null;
let checkedEditorPatch = null;
let initialPatch = "";
let manualCheck = null;
let nextCheckId = 0;

function selection() {
  return editorPatch ? {path: editorPatch.name, patch_text: editorPatch.text} : {};
}

function adjustButtons() {
  byId("review").disabled = !editorPatch || state.talk;
  byId("use-editor").disabled = !editorPatch || Boolean(manualCheck);
}

function finishManualCheck(message) {
  clearTimeout(manualCheck.timeout);
  manualCheck = null;
  byId("editor-check-status").textContent = message;
  adjustButtons();
}

function positionChat(left, top) {
  const maxLeft = Math.max(8, window.innerWidth - chat.offsetWidth - 8);
  const maxTop = Math.max(8, window.innerHeight - chat.offsetHeight - 8);
  chat.style.setProperty("--chat-left", Math.min(Math.max(8, left), maxLeft) + "px");
  chat.style.setProperty("--chat-top", Math.min(Math.max(8, top), maxTop) + "px");
}

function showChat(visible) {
  chat.hidden = !visible;
  chatToggle.setAttribute("aria-expanded", String(visible));
  if (visible) {
    byId("prompt").focus();
  } else {
    chatToggle.focus();
  }
}

if (window.matchMedia("(max-width: 820px)").matches) {
  chat.hidden = true;
  chatToggle.setAttribute("aria-expanded", "false");
}
chatToggle.addEventListener("click", () => showChat(chat.hidden));
byId("chat-close").addEventListener("click", () => showChat(false));
chat.addEventListener("keydown", event => {
  if (event.key === "Escape") showChat(false);
});

let drag = null;
chatTitlebar.addEventListener("pointerdown", event => {
  if (event.button !== 0 || event.target.closest("button")) return;
  const bounds = chat.getBoundingClientRect();
  drag = {x: event.clientX - bounds.left, y: event.clientY - bounds.top};
  chatTitlebar.setPointerCapture(event.pointerId);
});
chatTitlebar.addEventListener("pointermove", event => {
  if (drag && chatTitlebar.hasPointerCapture(event.pointerId)) {
    positionChat(event.clientX - drag.x, event.clientY - drag.y);
  }
});
chatTitlebar.addEventListener("lostpointercapture", () => { drag = null; });
window.addEventListener("resize", () => {
  if (chat.hidden || !chat.style.getPropertyValue("--chat-left")) return;
  const bounds = chat.getBoundingClientRect();
  positionChat(bounds.left, bounds.top);
});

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
  if (details.length) {
    const text = document.createElement("p");
    text.className = "missing";
    text.textContent = details.join("\n");
    region.append(text);
  }
  const ok = result.valid && passed === result.checks.length;
  watchStatus(ok ? "Browser patch checked" : "Needs attention", ok ? "good" : "bad");
  return result.valid ? summary.textContent : "See errors in Patch check.";
}

async function checkPatch() {
  if (!editorPatch || state.checking) return;
  const snapshot = editorPatch;
  state.checking = true;
  const epoch = state.epoch;
  watchStatus("Checking…");
  try {
    const result = await api("/api/check", {...selection(), checks: state.checks});
    if (epoch === state.epoch && snapshot === editorPatch) {
      const summary = showResult(result);
      checkedEditorPatch = snapshot;
      if (manualCheck?.received) finishManualCheck(summary);
    }
  } catch (error) {
    if (epoch === state.epoch && snapshot === editorPatch) {
      const message = document.createElement("p");
      message.className = "missing";
      message.textContent = error.message;
      byId("check-result").replaceChildren(message);
      watchStatus("Browser patch needs attention", "bad");
      checkedEditorPatch = snapshot;
      if (manualCheck?.received) finishManualCheck("Check failed. See Patch check.");
    }
  } finally {
    state.checking = false;
    if (checkedEditorPatch !== editorPatch) checkPatch();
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

function updateReference(canvases, newStep = false) {
  const select = byId("reference-canvas");
  const previous = referenceCanvases[Number(select.value || 0)]?.title;
  const wasHidden = referencePanel.hidden;
  referenceCanvases = canvases || [];
  referencePanel.hidden = !referenceCanvases.length;
  select.hidden = referenceCanvases.length < 2;
  select.replaceChildren(...referenceCanvases.map((canvas, index) => new Option(canvas.title, index)));
  const retained = referenceCanvases.findIndex(canvas => canvas.title === previous);
  if (retained >= 0) select.value = retained;
  if (wasHidden || referencePanel.hidden || newStep) referencePanel.open = !referencePanel.hidden;
  showReferenceCanvas();
}

byId("reference-canvas").addEventListener("change", showReferenceCanvas);

async function ask(text, review = false) {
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
      ...selection(),
      goal: state.messages[0].content,
      instructions: state.instructions,
      messages: state.messages.slice(-5),
      checks: state.checks,
      previous_review: state.previousReview,
      review,
    });
    pending.textContent = reply.reply;
    state.messages.push({role: "assistant", content: reply.reply});
    const newStep = JSON.stringify(state.checks) !== JSON.stringify(reply.checks);
    state.checks = reply.checks;
    state.previousReview = reply.reviewed_patch ?? null;
    if (newStep || !state.instructions) state.instructions = reply.reply;
    updateReference(reply.reference, newStep);
    state.epoch += 1;
    checkedEditorPatch = null;
    await checkPatch();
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
    if (!chat.hidden) {
      conversation.scrollTop += pending.getBoundingClientRect().top - conversation.getBoundingClientRect().top;
    }
    if (chat.contains(document.activeElement)) prompt.focus();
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
byId("review").addEventListener("click", () => {
  showChat(true);
  ask("Check my current patch for this step. Tell me what to fix, or give me the next step if it passes.", true);
});
byId("reset").addEventListener("click", () => {
  state.messages = [];
  state.instructions = "";
  state.checks = [];
  state.previousReview = null;
  updateReference([]);
  state.epoch += 1;
  checkedEditorPatch = null;
  conversation.replaceChildren(originalWelcome.cloneNode(true));
  byId("prompt").value = "";
  checkPatch();
  byId("prompt").focus();
});

window.addEventListener("message", event => {
  if (event.origin !== window.location.origin || event.source !== editorFrame.contentWindow) return;
  const data = event.data;
  if (data?.type === "pd-bottlerocket:editor-ready") {
    loadInitialPatch(initialPatch);
    return;
  }
  if (data?.type !== "pd-bottlerocket:snapshot" || typeof data.name !== "string" ||
      typeof data.text !== "string" || data.text.length > 2_000_000) return;
  if (manualCheck && data.checkId === manualCheck.id) {
    clearTimeout(manualCheck.timeout);
    manualCheck.received = true;
  } else if (!manualCheck) {
    byId("editor-check-status").textContent = "";
  }
  editorPatch = {name: data.name, text: data.text};
  editorFrame.removeAttribute("data-loading");
  adjustButtons();
  checkPatch();
});

byId("use-editor").addEventListener("click", () => {
  if (!editorPatch || manualCheck) return;
  manualCheck = {id: ++nextCheckId, received: false};
  manualCheck.timeout = setTimeout(() => finishManualCheck("Browser Pd didn’t send a fresh patch."), 5000);
  byId("editor-check-status").textContent = "Checking…";
  adjustButtons();
  editorFrame.contentWindow.postMessage(
    {type: "pd-bottlerocket:check-patch", id: manualCheck.id}, window.location.origin,
  );
});

async function loadInitialPatch(path) {
  let patch = blankPatch;
  if (path) {
    try {
      patch = await api("/api/editor-open?path=" + encodeURIComponent(path));
    } catch (error) {
      watchStatus(error.message, "bad");
    }
  }
  editorFrame.contentWindow.postMessage(
    {type: "pd-bottlerocket:open", ...patch, editable: true}, window.location.origin,
  );
}

api("/api/session").then(session => {
  if (session.editor) {
    initialPatch = session.patch;
    document.body.classList.add("with-editor");
    byId("editor-pane").hidden = false;
    editorFrame.src = "/editor/";
  } else {
    watchStatus("Browser Pd unavailable");
  }
}).catch(error => {
  watchStatus(error.message, "bad");
});
