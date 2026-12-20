"use strict";

const byId = id => document.getElementById(id);
const token = document.querySelector('meta[name="tutor-token"]').content;
const hosted = token === "__TUTOR_TOKEN__";
const conversation = byId("conversation");
const referencePanel = byId("lesson-reference");
const referencePane = byId("reference-pane");
const referenceBoxes = byId("reference-boxes");
const referenceHelp = byId("reference-help");
const referenceHelpContent = byId("reference-help-content");
const referenceHelpDownload = byId("reference-help-download");
const chat = byId("lesson-chat");
const editorPane = byId("editor-pane");
const editorFrame = byId("pd-editor");
const blankPatch = {name: "untitled.pd", text: "#N canvas 80 80 720 480 12;\n"};
let referenceCanvases = [];
let selectedHelpBox = null;
let helpDownloadUrl;
let helpRequest = 0;
const state = {messages: [], instructions: "", checks: [], previousReview: null, talk: false, checking: false, epoch: 0};
let editorPatch = null;
let checkedEditorPatch = null;
let initialPatch = "";
let connector = hosted ? null : {base: "", token};
let agentLabel = "Agent";

function selection() {
  return editorPatch ? {path: editorPatch.name, patch_text: editorPatch.text, unresolved: editorPatch.unresolved} : {};
}

function adjustButtons() {
  byId("review").disabled = !connector || !editorPatch || state.talk;
  byId("send").disabled = !connector || state.talk;
}

const settings = byId("settings");
const themeChoice = byId("theme");
const connectionStatus = byId("connection-status");
byId("settings-open").addEventListener("click", () => settings.showModal());
byId("settings-close").addEventListener("click", () => settings.close());

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  themeChoice.value = value;
}

try {
  setTheme(localStorage.getItem("pd-bottlerocket-theme") === "dark" ? "dark" : "light");
} catch {
  setTheme("light");
}
themeChoice.addEventListener("change", () => {
  setTheme(themeChoice.value);
  try {
    localStorage.setItem("pd-bottlerocket-theme", themeChoice.value);
  } catch {
    // The setting still applies in this tab when storage is unavailable.
  }
});

function useAgent(label) {
  agentLabel = label || "Agent";
  const buttonLabel = agentLabel.length <= 18 && agentLabel !== "Agent" ? agentLabel : "agent";
  byId("review").textContent = `Ask ${buttonLabel} to review`;
}

byId("connection-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.talk) {
    connectionStatus.textContent = "Wait for the current reply before changing agents.";
    return;
  }
  const port = byId("connector-port").valueAsNumber;
  const code = byId("connector-code");
  const candidate = {base: `http://127.0.0.1:${port}`, token: code.value.trim()};
  byId("connect").disabled = true;
  connectionStatus.textContent = "Connecting…";
  try {
    const session = await api("/api/session", undefined, candidate);
    connector = candidate;
    useAgent(session.agent);
    code.value = "";
    connectionStatus.textContent = `Connected to ${agentLabel}.`;
    byId("disconnect").hidden = false;
    state.epoch += 1;
    checkedEditorPatch = null;
    adjustButtons();
    checkPatch();
  } catch (error) {
    connectionStatus.textContent = error instanceof TypeError
      ? "Could not reach the connector. Check the port and allow local network access if your browser asks."
      : error.message;
  } finally {
    byId("connect").disabled = false;
  }
});

byId("disconnect").addEventListener("click", () => {
  if (state.talk) {
    connectionStatus.textContent = "Wait for the current reply before disconnecting.";
    return;
  }
  connector = null;
  state.epoch += 1;
  useAgent("Agent");
  byId("disconnect").hidden = true;
  connectionStatus.textContent = "Disconnected.";
  watchStatus("Connect an agent in Settings");
  adjustButtons();
});

function positionPanel(panel, left, top) {
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const maxLeft = Math.max(8, window.innerWidth - width - 8);
  const maxTop = Math.max(8, window.innerHeight - height - 8);
  panel.style.setProperty("--panel-left", Math.min(Math.max(8, left), maxLeft) + "px");
  panel.style.setProperty("--panel-top", Math.min(Math.max(8, top), maxTop) + "px");
}

function trackPanelGesture(event, className, update) {
  event.preventDefault();
  const events = new AbortController();
  const options = {signal: events.signal};
  document.body.classList.add(className);
  const finish = () => {
    events.abort();
    document.body.classList.remove(className);
  };
  document.addEventListener("pointermove", next => {
    if (next.pointerId !== event.pointerId) return;
    if (next.buttons & 1) update(next.clientX - event.clientX, next.clientY - event.clientY);
    else finish();
  }, options);
  for (const type of ["pointerup", "pointercancel"]) {
    document.addEventListener(type, next => {
      if (next.pointerId === event.pointerId) finish();
    }, options);
  }
  window.addEventListener("blur", finish, options);
}

function resizeEditor(width, height) {
  editorPane.style.width = `${Math.max(0, width)}px`;
  editorPane.style.height = `${Math.max(0, height)}px`;
}

const editorResize = byId("editor-resize");
editorResize?.addEventListener("pointerdown", event => {
  if (event.button !== 0 || !event.isPrimary) return;
  const {width, height} = editorPane.getBoundingClientRect();
  trackPanelGesture(event, "resizing-editor", (dx, dy) => resizeEditor(width + dx, height + dy));
});
editorResize?.addEventListener("keydown", event => {
  const directions = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]};
  const offset = directions[event.key];
  if (!offset || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  const step = event.shiftKey ? 48 : 12;
  const {width, height} = editorPane.getBoundingClientRect();
  resizeEditor(width + offset[0] * step, height + offset[1] * step);
});

const layoutKey = "pd-bottlerocket-layout";
const panelChoices = [...settings.querySelectorAll("[data-panel]")];
const chatLayout = settings.querySelector('[data-panel="lesson-chat"]');
let layout;
try {
  layout = JSON.parse(localStorage.getItem(layoutKey));
} catch {
  // Keep the default positions when storage is unavailable.
}
let panelOrder = 1;

function updatePanelVisibility(panel) {
  panel.hidden = panel.hasAttribute("data-layout-hidden") ||
    (panel === referencePane && referencePanel.hidden) ||
    (panel === editorPane && !editorFrame.hasAttribute("src"));
}

function setPanelMode(choice, mode) {
  const panel = byId(choice.dataset.panel);
  choice.value = mode;
  panel.toggleAttribute("data-layout-hidden", mode === "hide");
  if (mode !== "hide") {
    const floating = mode === "float";
    if (panel.classList.contains("floating") !== floating) {
      panel.classList.toggle("floating", floating);
      panel.style.removeProperty("width");
      panel.style.removeProperty("height");
    }
    if (floating) panel.style.setProperty("--panel-order", ++panelOrder);
  }
  updatePanelVisibility(panel);
}

function savePanelLayout() {
  try {
    localStorage.setItem(layoutKey, JSON.stringify(Object.fromEntries(
      panelChoices.map(choice => [choice.dataset.panel, choice.value]),
    )));
  } catch {
    // The chosen layout still applies in this tab.
  }
}

function showChat(visible) {
  if (visible && chatLayout.value !== "hide") {
    if (chat.classList.contains("floating")) chat.style.setProperty("--panel-order", ++panelOrder);
  } else {
    setPanelMode(chatLayout, visible ? (chat.classList.contains("floating") ? "float" : "dock") : "hide");
    savePanelLayout();
  }
  byId(visible ? "prompt" : "settings-open").focus();
}

for (const choice of panelChoices) {
  const panel = byId(choice.dataset.panel);
  const handle = panel.querySelector("[data-drag]");
  const stored = layout?.[panel.id];
  const fallback = panel === chat && window.matchMedia("(max-width: 820px)").matches ? "hide" : choice.value;
  const mode = ["float", "dock", "hide"].includes(stored) ? stored : fallback;
  setPanelMode(choice, mode);
  choice.addEventListener("change", () => {
    setPanelMode(choice, choice.value);
    savePanelLayout();
  });
  panel.addEventListener("pointerdown", () => {
    if (panel.classList.contains("floating")) panel.style.setProperty("--panel-order", ++panelOrder);
  });
  handle.addEventListener("pointerdown", event => {
    if (!panel.classList.contains("floating") || event.button !== 0 ||
        !event.isPrimary || event.target.closest("button, a")) return;
    const bounds = panel.getBoundingClientRect();
    trackPanelGesture(event, "dragging-panel", (dx, dy) => positionPanel(panel, bounds.left + dx, bounds.top + dy));
  });
}
byId("chat-close").addEventListener("click", () => showChat(false));
chat.addEventListener("keydown", event => {
  if (event.key === "Escape") showChat(false);
});
window.addEventListener("resize", () => {
  for (const panel of document.querySelectorAll(".floating:not([hidden])")) {
    if (!panel.style.getPropertyValue("--panel-left")) continue;
    const bounds = panel.getBoundingClientRect();
    positionPanel(panel, bounds.left, bounds.top);
  }
});

async function api(path, body, connection = connector) {
  if (!connection) throw new Error("Connect an agent in Settings.");
  const options = {headers: {"X-Tutor-Token": connection.token}, credentials: "omit", redirect: "error"};
  if (connection.base) options.targetAddressSpace = "loopback";
  if (body !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(connection.base + path, options);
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
  watchStatus(ok ? "" : "Needs attention", ok ? "" : "bad");
}

async function checkPatch() {
  if (!connector || !editorPatch || state.checking) return;
  const snapshot = editorPatch;
  state.checking = true;
  const epoch = state.epoch;
  watchStatus("Checking…");
  try {
    const result = await api("/api/check", {...selection(), checks: state.checks});
    if (epoch === state.epoch && snapshot === editorPatch) {
      showResult(result);
      checkedEditorPatch = snapshot;
    }
  } catch (error) {
    if (epoch === state.epoch && snapshot === editorPatch) {
      const message = document.createElement("p");
      message.className = "missing";
      message.textContent = error.message;
      byId("check-result").replaceChildren(message);
      watchStatus("Browser patch needs attention", "bad");
      checkedEditorPatch = snapshot;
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
  if (role === "assistant") article.dataset.agent = agentLabel;
  article.textContent = text;
  conversation.append(article);
  conversation.scrollTop = conversation.scrollHeight;
  return article;
}

function closeReferenceHelp(restoreFocus = false) {
  helpRequest += 1;
  if (selectedHelpBox) {
    selectedHelpBox.setAttribute("aria-expanded", "false");
    if (restoreFocus) selectedHelpBox.focus();
    selectedHelpBox = null;
  }
  referenceHelp.hidden = true;
  referenceHelpContent.replaceChildren();
  referenceHelpDownload.hidden = true;
  referenceHelpDownload.removeAttribute("href");
  if (helpDownloadUrl) {
    URL.revokeObjectURL(helpDownloadUrl);
    helpDownloadUrl = undefined;
  }
}

async function showReferenceHelp(box, button) {
  closeReferenceHelp();
  const request = helpRequest;
  selectedHelpBox = button;
  button.setAttribute("aria-expanded", "true");
  byId("reference-help-title").textContent = `[${box.label}]`;
  referenceHelpContent.textContent = "Loading Pd help…";
  referenceHelp.hidden = false;
  referenceHelp.scrollIntoView({block: "nearest"});
  try {
    const help = await api("/api/pd-help?operator=" + encodeURIComponent(box.operator));
    if (helpRequest !== request) return;
    const comments = help.comments.map(text => {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      return paragraph;
    });
    referenceHelpContent.replaceChildren(...comments.slice(0, 5));
    if (comments.length > 5) {
      const more = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "More from Pd help";
      more.append(summary, ...comments.slice(5));
      referenceHelpContent.append(more);
    }
    helpDownloadUrl = URL.createObjectURL(new Blob([help.source], {type: "text/plain"}));
    referenceHelpDownload.href = helpDownloadUrl;
    referenceHelpDownload.download = help.filename;
    referenceHelpDownload.hidden = false;
  } catch (error) {
    if (helpRequest === request) referenceHelpContent.textContent = error.message;
  }
}

byId("reference-help-close").addEventListener("click", () => closeReferenceHelp(true));

function showReferenceCanvas() {
  const canvas = referenceCanvases[Number(byId("reference-canvas").value || 0)];
  closeReferenceHelp();
  referenceBoxes.replaceChildren();
  if (!canvas) {
    byId("reference-image").removeAttribute("src");
    return;
  }
  byId("reference-image").alt = "Read-only reference for " + canvas.title;
  byId("reference-image").src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(canvas.svg);
  for (const box of canvas.boxes ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reference-box";
    button.title = `Pd help for ${box.label}`;
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-controls", "reference-help");
    button.setAttribute("aria-expanded", "false");
    Object.assign(button.style, {
      left: box.x + "px", top: box.y + "px", width: box.width + "px", height: box.height + "px",
    });
    button.addEventListener("click", () => {
      if (selectedHelpBox === button) closeReferenceHelp(true);
      else showReferenceHelp(box, button);
    });
    referenceBoxes.append(button);
  }
}

function updateReference(canvases, newStep = false) {
  const select = byId("reference-canvas");
  const previous = referenceCanvases[Number(select.value || 0)]?.title;
  const wasHidden = referencePanel.hidden;
  referenceCanvases = canvases || [];
  referencePanel.hidden = !referenceCanvases.length;
  updatePanelVisibility(referencePane);
  select.hidden = referenceCanvases.length < 2;
  select.replaceChildren(...referenceCanvases.map((canvas, index) => new Option(canvas.title, index)));
  const retained = referenceCanvases.findIndex(canvas => canvas.title === previous);
  if (retained >= 0) select.value = retained;
  if (wasHidden || referencePanel.hidden || newStep) referencePanel.open = !referencePanel.hidden;
  showReferenceCanvas();
}

byId("reference-canvas").addEventListener("change", showReferenceCanvas);

async function ask(text, review = false) {
  if (!text || state.talk || !connector) return;
  const prompt = byId("prompt");
  state.talk = true;
  byId("send").disabled = true;
  byId("review").disabled = true;
  prompt.value = "";
  addMessage("user", text);
  state.messages.push({role: "user", content: text});
  const pending = addMessage("assistant", `${agentLabel} is thinking…`);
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
    adjustButtons();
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

window.addEventListener("message", event => {
  if (event.origin !== window.location.origin || event.source !== editorFrame.contentWindow) return;
  const data = event.data;
  if (data?.type === "pd-bottlerocket:editor-ready") {
    loadInitialPatch(initialPatch);
    return;
  }
  if (data?.type !== "pd-bottlerocket:snapshot" || typeof data.name !== "string" ||
      typeof data.text !== "string" || data.text.length > 2_000_000) return;
  const unresolved = Array.isArray(data.unresolved) ? data.unresolved : undefined;
  editorPatch = {name: data.name, text: data.text, unresolved};
  editorFrame.removeAttribute("data-loading");
  adjustButtons();
  checkPatch();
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

function mountEditor() {
  document.body.classList.add("with-editor");
  editorFrame.src = editorFrame.dataset.src;
  updatePanelVisibility(editorPane);
}

function openPairingSettings() {
  const prefix = "#connect?";
  if (!location.hash.startsWith(prefix)) return;
  const pairing = new URLSearchParams(location.hash.slice(prefix.length));
  history.replaceState(history.state, "", location.pathname + location.search);
  const port = pairing.get("port");
  const code = pairing.get("code");
  if (/^\d{1,5}$/.test(port ?? "") && Number(port) > 0 && Number(port) <= 65535 &&
      /^[A-Za-z0-9_-]{32}$/.test(code ?? "")) {
    byId("connector-port").value = port;
    byId("connector-code").value = code;
    if (!settings.open) settings.showModal();
    settings.scrollTop = 0;
    byId("connect").focus();
  }
}

if (hosted) {
  window.addEventListener("hashchange", openPairingSettings);
  openPairingSettings();
  adjustButtons();
  watchStatus("Connect an agent in Settings");
  mountEditor();
} else {
  api("/api/session").then(session => {
    useAgent(session.agent);
    byId("local-agent-status").textContent = `Using ${agentLabel}.`;
    if (session.editor) {
      initialPatch = session.patch;
      mountEditor();
    } else {
      watchStatus("Browser Pd unavailable");
    }
  }).catch(error => {
    byId("local-agent-status").textContent = error.message;
    watchStatus(error.message, "bad");
  });
}
