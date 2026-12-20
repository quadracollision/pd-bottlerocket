/* The Pd editor stays in charge of editing and playing the patch. */
export function connectTutor(readPatch, openPatch, inspectPatch) {
  if (window.parent === window) return;
  const origin = window.location.origin;
  let announced = false;
  let started = false;
  let inspecting = false;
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
  window.setInterval(async () => {
    const patch = readPatch();
    if (!patch || typeof patch.text !== "string" || patch.text.length > 2_000_000) return;
    if (!announced) {
      announced = true;
      window.parent.postMessage({type: "pd-bottlerocket:editor-ready"}, origin);
    }
    if (!started || inspecting) return;
    if (previous?.session === patch.session && previous?.name === patch.name && previous?.text === patch.text) return;
    inspecting = true;
    try {
      const unresolved = await inspectPatch?.();
      const current = readPatch();
      if (current?.session === patch.session && current?.name === patch.name && current.text === patch.text) {
        previous = patch;
        window.parent.postMessage({type: "pd-bottlerocket:snapshot", ...patch, unresolved}, origin);
      }
    } catch {
      // A canvas can close while the engine is being inspected. Retry the next snapshot.
    } finally {
      inspecting = false;
    }
  }, 300);
}
