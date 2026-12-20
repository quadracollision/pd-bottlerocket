const root = '/Project';
const parentOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const basename = (path) => path.slice(path.lastIndexOf('/') + 1);
const projectPath = (path) => root + (path ? '/' + path : '');

function resolvePath(name, directory) {
  if (/[\\\0]/.test(name)) throw new Error('Enter a project path.');
  const absolute = name === root ? '' : name.startsWith(root + '/') ? name.slice(root.length) : name;
  const parts = name === root || absolute.startsWith('/') ? [] : directory.split('/').filter(Boolean);
  for (const part of absolute.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

export function createFilePanel(dialog) {
  const form = dialog.querySelector('form');
  const field = (name) => dialog.querySelector(`#pd-file-${name}`);
  const list = field('list'), picker = field('directory'), name = field('name'), type = field('type');
  const up = field('parent'), hidden = field('hidden'), confirm = field('confirm');
  const importer = field('import'), input = field('input'), error = field('error');
  let request, directory, selected, visible, cursor, replacement;

  function message(text) {
    error.hidden = !text;
    error.textContent = text;
  }

  function clearReplacement() {
    replacement = undefined;
    confirm.textContent = request.action;
    message('');
  }

  function renderSelection() {
    for (const [index, row] of [...list.children].entries()) {
      row.setAttribute('aria-selected', String(selected.has(visible[index].path)));
    }
    if (cursor >= 0) list.setAttribute('aria-activedescendant', list.children[cursor].id);
    else list.removeAttribute('aria-activedescendant');
  }

  function renderEntries() {
    const shown = (path) => parentOf(path) === directory && (hidden.checked || !basename(path).startsWith('.'));
    visible = request.folders.filter((path) => path && shown(path)).map((path) => ({ path, folder: true }));
    if (request.mode !== 'directory') {
      const files = [...request.files].filter((path) => shown(path) && (type.value === 'all' || path.endsWith('.pd')));
      visible.push(...files.map((path) => ({ path, folder: false })));
    }
    const rows = visible.map(({ path, folder }, index) => {
      const row = document.createElement('div');
      row.id = `pd-file-entry-${index}`;
      row.className = 'file-entry';
      row.setAttribute('role', 'option');
      const icon = document.createElement('span');
      icon.className = folder ? 'file-folder' : 'file-document';
      icon.setAttribute('aria-hidden', 'true');
      row.append(icon, basename(path));
      row.addEventListener('click', (event) => {
        list.focus({ preventScroll: true });
        select(index, event);
      });
      row.addEventListener('dblclick', () => activate(index));
      return row;
    });
    list.replaceChildren(...rows);
    cursor = -1;
    selected.clear();
    renderSelection();
  }

  function navigate(path) {
    directory = path;
    picker.value = directory;
    up.disabled = !directory;
    if (request.mode !== 'save') name.value = request.mode === 'directory' ? projectPath(path) : '';
    clearReplacement();
    renderEntries();
    list.scrollTo(0, 0);
  }

  function select(index, { ctrlKey, metaKey, shiftKey } = {}) {
    const { path, folder } = visible[index];
    const multiple = request.mode === 'multiple' && !folder;
    if (multiple && shiftKey && cursor >= 0) {
      const start = Math.min(cursor, index), end = Math.max(cursor, index);
      selected = new Set(visible.slice(start, end + 1).filter((entry) => !entry.folder).map((entry) => entry.path));
    } else if (multiple && (ctrlKey || metaKey) && ![...selected].some((entry) => request.folders.includes(entry))) {
      if (selected.has(path)) selected.delete(path);
      else selected.add(path);
    } else {
      selected = new Set([path]);
    }
    cursor = index;
    const names = [...selected].map(basename);
    if (request.mode === 'directory') name.value = projectPath(path);
    else if (!folder || request.mode !== 'save') name.value = names.length > 1 ? names.map((file) => JSON.stringify(file)).join(' ') : names[0] ?? '';
    clearReplacement();
    renderSelection();
    list.children[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function close(result) {
    if (!request) return;
    const resolve = request.resolve;
    request = undefined;
    dialog.close();
    input.value = '';
    resolve(result);
  }

  function submit() {
    try {
      if (!name.value && !selected.size && request.mode !== 'directory') throw new Error('Enter a file name.');
      const path = resolvePath(name.value, directory);
      if (request.mode === 'directory') {
        if (!request.folders.includes(path)) throw new Error('Choose a project directory.');
        close({ paths: [path] });
      } else if (request.mode === 'save') {
        if (!basename(name.value)) throw new Error('Enter a file name.');
        if (request.folders.includes(path)) {
          navigate(path);
          return;
        }
        const target = request.patch && !path.endsWith('.pd') ? path + '.pd' : path;
        if (request.folders.includes(target)) throw new Error('Enter a file name.');
        if (request.files.has(target) && replacement !== target) {
          replacement = target;
          confirm.textContent = 'Replace';
          message(`Replace “${basename(target)}”?`);
        } else close({ name: target });
      } else {
        const paths = selected.size ? [...selected] : [path];
        if (paths.length === 1 && request.folders.includes(paths[0])) {
          navigate(paths[0]);
          return;
        }
        if (!paths.every((entry) => request.files.has(entry) && (!request.patch || entry.endsWith('.pd')))) {
          throw new Error(request.patch ? 'Choose a Pd patch.' : 'Choose a project file.');
        }
        close({ paths });
      }
    } catch (failure) {
      message(failure.message);
    }
  }

  function activate(index) {
    const { path, folder } = visible[index];
    if (folder) navigate(path);
    else {
      if (!selected.has(path)) select(index);
      submit();
    }
  }

  list.addEventListener('keydown', (event) => {
    if (!visible.length) return;
    if (event.key === 'Enter' && cursor >= 0) {
      event.preventDefault();
      activate(cursor);
    } else {
      const directions = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -6, ArrowRight: 6 };
      const step = directions[event.key];
      if (!step) return;
      event.preventDefault();
      select(Math.max(0, Math.min(cursor + step, visible.length - 1)), event);
    }
  });
  picker.addEventListener('change', () => navigate(picker.value));
  up.addEventListener('click', () => navigate(parentOf(directory)));
  type.addEventListener('change', renderEntries);
  hidden.addEventListener('change', renderEntries);
  name.addEventListener('input', () => {
    selected.clear();
    cursor = -1;
    clearReplacement();
    renderSelection();
  });
  importer.addEventListener('click', () => input.click());
  input.addEventListener('change', () => { if (input.files.length) close({ files: [...input.files] }); });
  form.addEventListener('submit', (event) => { event.preventDefault(); submit(); });
  dialog.querySelectorAll('[data-cancel]').forEach((button) => button.addEventListener('click', () => close(null)));
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(null); });

  return function choose({ title, mode, files, folders, start, initialName = '', patch = false, importFiles = false }) {
    if (request) return Promise.resolve(null);
    const action = mode === 'save' ? 'Save' : mode === 'directory' ? 'OK' : 'Open';
    return new Promise((resolve) => {
      request = { resolve, mode, action, patch, files: new Set(files), folders: ['', ...folders] };
      selected = new Set();
      dialog.dataset.mode = mode;
      field('title').textContent = title;
      field('name-label').textContent = mode === 'directory' ? 'Selection:' : mode === 'multiple' ? 'File names:' : 'File name:';
      form.querySelectorAll('.file-types').forEach((element) => { element.hidden = mode === 'directory'; });
      form.querySelector('.file-hidden').hidden = mode === 'directory';
      form.querySelector('.file-settings').hidden = mode === 'directory' && !importFiles;
      list.setAttribute('aria-multiselectable', String(mode === 'multiple'));
      importer.hidden = !importFiles;
      importer.textContent = mode === 'directory' ? 'Import Folder...' : 'Import Files...';
      input.multiple = mode === 'multiple' || mode === 'directory';
      input.toggleAttribute('webkitdirectory', mode === 'directory');
      type.value = patch ? 'patch' : 'all';
      picker.replaceChildren(...request.folders.map((path) => new Option(projectPath(path), path)));
      name.value = initialName;
      let folder = resolvePath(start || '', '');
      while (folder && !request.folders.includes(folder)) folder = parentOf(folder);
      navigate(folder);
      dialog.showModal();
      name.focus({ preventScroll: true });
      name.select();
    });
  };
}
