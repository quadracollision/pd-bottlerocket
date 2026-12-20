function place(shell, x, y, keepVisible) {
  const desktop = shell.parentElement;
  const width = keepVisible ? Math.min(120, shell.offsetWidth) : shell.offsetWidth;
  const height = keepVisible ? shell.firstElementChild.offsetHeight : shell.offsetHeight;
  shell.style.left = `${Math.round(Math.max(0, Math.min(x, desktop.clientWidth - width)))}px`;
  shell.style.top = `${Math.round(Math.max(0, Math.min(y, desktop.clientHeight - height)))}px`;
}

export function windowHeaderHeight(shell) {
  return shell.firstElementChild.offsetHeight + (shell.querySelector('.pd-menubar')?.offsetHeight ?? 0);
}

export function setWindowGeometry(shell, { x, y, width, height }) {
  shell.style.width = `${Math.max(0, width) + 2}px`;
  shell.style.height = `${Math.max(0, height) + windowHeaderHeight(shell) + 2}px`;
  place(shell, x, y, false);
}

export function keepWindowVisible(shell) {
  if (shell.getClientRects().length) place(shell, shell.offsetLeft, shell.offsetTop, true);
}

export function centerWindow(shell, parent) {
  const x = parent.offsetLeft + (parent.offsetWidth - shell.offsetWidth) / 2;
  const y = parent.offsetTop + (parent.offsetHeight - shell.offsetHeight) / 2;
  place(shell, x, y, false);
}

export function enableWindowControls(shell, activate, rememberBounds = () => {}) {
  const bar = shell.firstElementChild;
  const grip = shell.querySelector('.window-resize');
  shell.addEventListener('pointerdown', activate);
  shell.addEventListener('focusin', activate);
  for (const handle of grip ? [bar, grip] : [bar]) {
    const resizing = handle === grip;
    let gesture;
    handle.addEventListener('pointerdown', (event) => {
      if (gesture || event.button !== 0 || (!resizing && event.target.closest('button'))) return;
      gesture = {
        pointer: event.pointerId, x: event.clientX, y: event.clientY,
        left: shell.offsetLeft, top: shell.offsetTop, width: shell.offsetWidth, height: shell.offsetHeight,
      };
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (gesture?.pointer !== event.pointerId) return;
      const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
      if (resizing) resize(shell, gesture.width + dx, gesture.height + dy);
      else place(shell, gesture.left + dx, gesture.top + dy, true);
    });
    handle.addEventListener('lostpointercapture', () => {
      if (!gesture) return;
      const { left, top, width, height } = gesture;
      if (left !== shell.offsetLeft || top !== shell.offsetTop ||
          width !== shell.offsetWidth || height !== shell.offsetHeight) rememberBounds();
      gesture = undefined;
    });
  }
  grip?.addEventListener('keydown', (event) => {
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault();
    const [dx, dy] = direction;
    resize(shell, shell.offsetWidth + 12 * dx, shell.offsetHeight + 12 * dy);
    rememberBounds();
  });
}

function resize(shell, width, height) {
  const desktop = shell.parentElement;
  shell.style.width = `${Math.max(0, Math.min(width, desktop.clientWidth - shell.offsetLeft))}px`;
  shell.style.height = `${Math.max(0, Math.min(height, desktop.clientHeight - shell.offsetTop))}px`;
}
