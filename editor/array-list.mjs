import { parsePdNumber } from './pd-message.mjs';
export { parsePdNumber } from './pd-message.mjs';

export const arrayPageSize = 1000;
const maxPage = Math.floor(2147483647 / arrayPageSize);

function displayNumber(value) {
  return Number.isFinite(value) ? String(Number(value.toPrecision(6))) : String(value);
}

export function bindArrayList(shell, { read, write, close }) {
  const body = shell.querySelector('tbody');
  const list = shell.querySelector('.array-lists');
  const pageInput = shell.querySelector('[name=page]');
  const total = shell.querySelector('.array-pages span');
  const error = shell.querySelector('.dialog-error');
  let page = 0, ticket = 0;
  let active;

  const fail = (failure) => {
    error.textContent = failure.message;
    error.hidden = false;
  };

  function select(button) {
    if (!button) return;
    if (active) {
      active.tabIndex = -1;
      active.closest('tr').classList.remove('selected');
    }
    active = button;
    button.tabIndex = 0;
    button.closest('tr').classList.add('selected');
  }

  async function show(requested = page, index) {
    const request = ++ticket;
    try {
      const result = await read(Math.max(0, Math.min(maxPage, Math.trunc(requested))));
      if (!shell.isConnected || request !== ticket) return;
      const { name, length, offset, data } = result;
      page = Math.floor(offset / arrayPageSize);
      shell.querySelector('.window-title').textContent = `${name} (list view)`;
      shell.querySelector('.array-list-name').textContent = name;
      pageInput.value = page;
      const pages = Math.ceil(length / arrayPageSize);
      total.textContent = pages;
      pageInput.max = pages - 1;
      shell.querySelector('[data-page="-1"]').disabled = page === 0;
      shell.querySelector('[data-page="1"]').disabled = page + 1 >= pages;
      const rows = document.createDocumentFragment();
      for (let i = 0; i < data.length; i++) {
        const row = document.createElement('tr');
        const label = row.insertCell();
        label.textContent = offset + i;
        const button = document.createElement('button');
        button.type = 'button';
        button.tabIndex = -1;
        button.dataset.index = offset + i;
        button.textContent = displayNumber(data[i]);
        row.insertCell().append(button);
        rows.append(row);
      }
      active = undefined;
      body.replaceChildren(rows);
      const button = index === undefined ? body.querySelector('button') : body.querySelector(`[data-index="${index}"]`);
      select(button);
      if (index === undefined) list.scrollTop = 0;
      else button?.focus({ preventScroll: true });
      error.hidden = true;
    } catch (failure) {
      if (shell.isConnected && request === ticket) fail(failure);
    }
  }

  async function update(button, text) {
    const values = text.trim().split(/[\s,]+/, arrayPageSize + 1).map(parsePdNumber);
    const index = Number(button.dataset.index);
    try {
      const written = await write(index, values);
      if (written) await show(page, index);
      return written;
    } catch (failure) {
      fail(failure);
      return false;
    }
  }

  function edit(button) {
    if (button.hidden) return;
    const input = document.createElement('input');
    input.inputMode = 'decimal';
    input.setAttribute('aria-label', `Value at index ${button.dataset.index}`);
    input.value = button.textContent;
    button.hidden = true;
    button.after(input);
    input.focus({ preventScroll: true });
    input.select();
    input.addEventListener('keydown', async (event) => {
      if (!['Escape', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Enter') {
        if (input.readOnly) return;
        input.readOnly = true;
        if (await update(button, input.value)) return;
        input.readOnly = false;
        input.focus();
        return;
      }
      input.remove();
      button.hidden = false;
      button.focus();
    });
  }

  body.addEventListener('click', (event) => {
    if (!event.target.matches('button[data-index]')) return;
    select(event.target);
    if (event.detail === 0) edit(event.target);
  });
  body.addEventListener('dblclick', (event) => {
    if (event.target.matches('button[data-index]')) edit(event.target);
  });
  body.addEventListener('keydown', (event) => {
    const row = event.target.closest('tr');
    if (!event.target.matches('button[data-index]') || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const next = event.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
    const button = next?.querySelector('button');
    if (!button) return;
    event.preventDefault();
    select(button);
    button.focus();
  });
  body.addEventListener('copy', (event) => {
    if (!event.target.matches('button[data-index]') || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', event.target.textContent);
    event.preventDefault();
  });
  body.addEventListener('paste', (event) => {
    if (!event.target.matches('button[data-index]') || !event.clipboardData) return;
    event.preventDefault();
    update(event.target, event.clipboardData.getData('text/plain'));
  });
  for (const button of shell.querySelectorAll('[data-page]')) {
    button.addEventListener('click', () => show(page + Number(button.dataset.page)));
  }
  pageInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !Number.isFinite(pageInput.valueAsNumber)) return;
    event.preventDefault();
    show(pageInput.valueAsNumber);
  });
  shell.querySelector('.window-close').addEventListener('click', close);
  shell.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  show();
  return { reload: () => show(page) };
}
