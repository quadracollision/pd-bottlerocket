export function withPdSourceLocation(error, location) {
  if (location && !error.sourceLocation) {
    error.sourceLocation = location;
    error.message += ` ${location.file}:${location.line}:${location.column}`;
  }
  return error;
}

export function workflowNodeLocation(checks, { path, index }) {
  const canvas = [...checks].reverse().find((check) =>
    check.path.length <= path.length && check.path.every((part, depth) => path[depth] === part));
  if (!canvas) return;
  const depth = canvas.path.length;
  const node = canvas.ids[depth === path.length ? index : path[depth]];
  if (node !== undefined) return { path: [...canvas.names], node };
}

export function captureWorkflowDiagnostic(diagnostics, message, level, display, object, source, sourceLocation) {
  if (level > 1) return;
  const first = diagnostics.error;
  if (first === undefined) {
    diagnostics.error = { message: message.trim(), object, source, sourceLocation };
  } else if (level === 1 && object && first.object === object &&
      first.message.startsWith('verbose(0): ') && display?.trim() === "... couldn't create") {
    const box = first.message.slice('verbose(0): '.length);
    diagnostics.error = {
      message: `Pd could not create [${box}].`, object, source: source ?? first.source,
      sourceLocation: sourceLocation ?? first.sourceLocation,
    };
  }
}

export function captureWorkflowConnection(diagnostics, connection, source) {
  const { canvas, from, outlet, to, inlet } = connection;
  diagnostics.error ??= {
    message: `Pd rejected #X connect ${from} ${outlet} ${to} ${inlet} in ${canvas}.`, connection, source,
  };
}

export function workflowError(pd, checks = [], { message, object, connection, sourceLocation }, stage, cause) {
  const nativeLocation = object ? pd.findObject(object) : undefined;
  const location = nativeLocation && workflowNodeLocation(checks, nativeLocation);
  const label = location ? ` at ${[...location.path, location.node].join('/')}` :
    nativeLocation ? ` at Pd object ${[...nativeLocation.path, nativeLocation.index].join('/')}` : '';
  const error = new Error(`Pd reported an error while ${stage} the workflow${label}. ${message}`.trimEnd(), { cause });
  if (location) error.location = location;
  if (nativeLocation) error.nativeLocation = nativeLocation;
  if (connection) error.nativeConnection = connection;
  if (sourceLocation) error.sourceLocation = sourceLocation;
  return error;
}

export function workflowStepError(index, operation, cause) {
  const step = index + 1;
  const label = operation === undefined ? `Step ${step}` : `Step ${step} (${operation})`;
  const error = new Error(`${label}: ${cause?.message ?? cause}`, { cause });
  return Object.assign(error, workflowErrorDetails(cause), { step, operation });
}

export function workflowErrorDetails(error) {
  const details = {};
  for (const key of ['location', 'nativeLocation', 'nativeConnection', 'sourceLocation', 'link', 'manifest', 'missingBindings', 'step', 'operation', 'validation', 'request', 'timeoutMs']) {
    if (error?.[key] !== undefined) details[key] = error[key];
  }
  return details;
}

export function workflowValidationError(message, kind, path, rule) {
  return Object.assign(new Error(message), { validation: { kind, path, rule } });
}
