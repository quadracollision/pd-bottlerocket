export function layoutFlow(nodes, links, firstRow) {
  const outgoing = new Map([...nodes.keys()].map((id) => [id, []]));
  const incoming = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const link of links) {
    if (!Array.isArray(link)) continue;
    const [from, to] = link;
    if (!nodes.has(from) || !nodes.has(to)) continue;
    outgoing.get(from).push(to);
    incoming.get(to).push(from);
  }

  // Find the strongly connected components without using the JS call stack.
  const visited = new Set();
  const finished = [];
  for (const id of nodes.keys()) {
    if (visited.has(id)) continue;
    visited.add(id);
    const pending = [[id, outgoing.get(id).values()]];
    while (pending.length) {
      const [current, edges] = pending.at(-1);
      const edge = edges.next();
      if (edge.done) {
        pending.pop();
        finished.push(current);
      } else if (!visited.has(edge.value)) {
        visited.add(edge.value);
        pending.push([edge.value, outgoing.get(edge.value).values()]);
      }
    }
  }

  // Reverse finish order visits components from sources to sinks.
  const componentOf = new Map();
  const rows = [];
  for (const id of finished.reverse()) {
    if (componentOf.has(id)) continue;
    const component = rows.length;
    const pending = [id];
    componentOf.set(id, component);
    let row = 0;
    while (pending.length) {
      for (const previous of incoming.get(pending.pop())) {
        const predecessor = componentOf.get(previous);
        if (predecessor === undefined) {
          componentOf.set(previous, component);
          pending.push(previous);
        } else if (predecessor !== component) {
          row = Math.max(row, rows[predecessor] + 1);
        }
      }
    }
    rows.push(row);
  }

  const nextColumn = new Map();
  return new Map(Array.from(nodes, ([id, width]) => {
    const row = rows[componentOf.get(id)];
    const x = nextColumn.get(row) ?? 48;
    nextColumn.set(row, x + Math.max(120, width + 40));
    return [id, [x, firstRow + 58 * row]];
  }));
}
