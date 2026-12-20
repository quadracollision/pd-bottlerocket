/* The Pd editor stays in charge of editing and playing the patch. */
export function connectTutor(readPatch, openPatch) {
  if (window.parent === window) return;
  const origin = window.location.origin;
  let announced = false;
  let started = false;
  let previous;
  window.addEventListener("message", async event => {
    if (event.origin !== origin || event.source !== window.parent) return;
    const data = event.data;
    if (data?.type === "pd-bottlerocket:open" && typeof data.name === "string" &&
        typeof data.text === "string" && data.text.length <= 2_000_000) {
      await openPatch({name: data.name, text: data.text, editable: data.editable !== false});
      started = true;
    }
  });
  window.setInterval(() => {
    const patch = readPatch();
    if (!patch || typeof patch.text !== "string" || patch.text.length > 2_000_000) return;
    if (!announced) {
      announced = true;
      window.parent.postMessage({type: "pd-bottlerocket:editor-ready"}, origin);
    }
    if (!started) return;
    if (previous?.name === patch.name && previous?.text === patch.text) return;
    previous = patch;
    window.parent.postMessage({type: "pd-bottlerocket:snapshot", ...patch}, origin);
  }, 300);
}
