const headings = new Map([
  ['File', 0], ['Edit', 0], ['Put', 0], ['Find', 3],
  ['Media', 0], ['Window', 0], ['Tools', 0], ['Help', 0],
]);

export function pdMenus(popups, currentWindow, prepare) {
  const panels = new Map();
  let openMenu;

  function close(restoreFocus = false) {
    if (!openMenu) return;
    const { heading, panel } = openMenu;
    openMenu = undefined;
    heading.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
    if (restoreFocus) heading.focus({ preventScroll: true });
  }

  function position() {
    const { heading, panel } = openMenu;
    const anchor = heading.getBoundingClientRect();
    const below = Math.max(0, window.innerHeight - anchor.bottom);
    const above = Math.max(0, anchor.top);
    const flip = below < panel.scrollHeight + 2 && above > below;
    panel.style.maxHeight = `${flip ? above : below}px`;
    panel.style.left = `${Math.max(0, Math.min(anchor.left, window.innerWidth - panel.offsetWidth))}px`;
    panel.style.top = `${flip ? anchor.top - panel.offsetHeight : anchor.bottom}px`;
  }

  function open(heading) {
    close();
    const name = heading.dataset.menuHeading;
    const panel = panels.get(name);
    prepare(heading.closest('.pd-window'));
    heading.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    openMenu = { heading, panel };
    position();
  }

  function commands(panel) {
    return [...panel.querySelectorAll('button:enabled, input:enabled, select:enabled, summary')]
      .filter((element) => element.checkVisibility());
  }

  function adjacent(items, current, offset) {
    return items[(items.indexOf(current) + offset + items.length) % items.length];
  }

  for (const panel of popups.children) {
    const name = panel.dataset.menu;
    panel.id ||= `pd-menu-${name.toLowerCase()}`;
    panels.set(name, panel);
    panel.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button || button.closest('details, form')) return;
      close(panel.contains(document.activeElement));
    });
    panel.addEventListener('toggle', () => { if (openMenu?.panel === panel) position(); }, true);
    panel.addEventListener('keydown', (event) => {
      if (!openMenu || event.target.matches('input, select') ||
          !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      adjacent(commands(panel), event.target, event.key === 'ArrowDown' ? 1 : -1)?.focus();
    });
  }

  function mount(shell, isConsole = false) {
    const bar = document.createElement('nav');
    bar.className = 'pd-menubar';
    bar.setAttribute('aria-label', 'Pd menus');
    for (const [label, index] of headings) {
      if (isConsole && label === 'Put') continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.menuHeading = label;
      button.setAttribute('aria-controls', panels.get(label).id);
      button.setAttribute('aria-expanded', 'false');
      const underline = document.createElement('u');
      underline.textContent = label[index];
      button.append(label.slice(0, index), underline, label.slice(index + 1));
      button.addEventListener('click', () => {
        if (openMenu?.heading === button) close();
        else open(button);
      });
      button.addEventListener('pointerenter', ({ pointerType }) => {
        if (pointerType === 'mouse' && openMenu && openMenu.heading !== button &&
            openMenu.heading.parentElement === bar) open(button);
      });
      bar.append(button);
    }
    bar.addEventListener('keydown', (event) => {
      const heading = event.target.closest('[data-menu-heading]');
      if (!heading) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        open(heading);
        commands(openMenu.panel).at(event.key === 'ArrowDown' ? 0 : -1)?.focus();
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const next = adjacent([...bar.children], heading, event.key === 'ArrowRight' ? 1 : -1);
        next.focus();
        if (openMenu) open(next);
      }
    });
    shell.firstElementChild.after(bar);
  }

  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('.pd-menubar, #pd-menu-popups')) close();
  });
  document.addEventListener('focusin', (event) => {
    if (openMenu && !event.target.closest('.pd-menubar, #pd-menu-popups')) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && openMenu) {
      event.preventDefault();
      close(true);
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.defaultPrevented &&
        !document.querySelector('dialog[open]')) {
      const entry = [...headings].find(([label, index]) => label[index].toLowerCase() === event.key.toLowerCase());
      if (!entry) return;
      const heading = currentWindow()?.querySelector(`[data-menu-heading="${entry[0]}"]`);
      if (!heading) return;
      event.preventDefault();
      heading.focus({ preventScroll: true });
      open(heading);
      commands(openMenu.panel)[0]?.focus();
    }
  });
  window.addEventListener('resize', () => close());

  return { mount, close };
}
