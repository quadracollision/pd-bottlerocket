import { connectTutor } from './tutor-bridge.mjs';

async function tutorUnresolvedBoxes() {
  const unresolved = [];
  const paths = [[]];
  for (let index = 0; index < paths.length; index++) {
    const canvas = paths[index];
    const snapshot = canvas.length ? await audio.command('snapshot', canvas) : rootWindow.view.snapshot;
    for (const node of snapshot.nodes) {
      if (node.name === 'text' && node.type === 1 && node.text?.trim()) {
        unresolved.push({ canvas, index: node.id });
        if (unresolved.length === 300) return unresolved;
      }
      if (node.subpatch && !node.abstraction && canvas.length < 64) paths.push([...canvas, node.id]);
    }
  }
  return unresolved;
}

connectTutor(
  () => current && !busy ? { name: current, text: sourceText(files.get(current)), session } : null,
  ({ name, text, editable }) => run(async () => {
    await open(name, new Map([[name, text]]));
    setEditing(editable);
  }),
  tutorUnresolvedBoxes,
);
