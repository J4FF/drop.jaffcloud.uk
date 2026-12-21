// Helpers shared by all pages.

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(value));
}

export function formatDuration(seconds) {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.round(seconds % 3600 / 60)} min`;
}

export async function loadConfig() {
  try {
    const response = await fetch('/api/config');
    return response.ok ? await response.json() : {};
  } catch {
    return {};
  }
}

export async function copyText(text) {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // Plain HTTP: everything outside an open dialog is inert and cannot be selected.
  const input = document.createElement('textarea');
  input.value = text;
  (document.querySelector('dialog[open]') || document.body).append(input);
  input.select();
  document.execCommand('copy');
  input.remove();
}

export async function copyFromButton(button) {
  button.dataset.label ||= button.textContent;
  await copyText(button.dataset.copy);
  button.textContent = 'Copied';
  setTimeout(() => {
    button.textContent = button.dataset.label;
  }, 1200);
}

export function previewMarkup(file, src) {
  if (file.preview === 'code' || file.preview === 'text') {
    return `<div class="preview code-preview"><pre><code data-text-src="${src}" data-size="${file.size}" data-kind="${file.preview}">Loading...</code></pre></div>`;
  }
  if (file.preview === 'video') {
    return `<div class="preview"><video controls preload="metadata" src="${src}"></video></div>`;
  }
  if (file.preview === 'audio') {
    return `<div class="preview"><audio controls preload="metadata" src="${src}"></audio></div>`;
  }
  if (file.preview === 'image') {
    return `<div class="preview"><img src="${src}" alt=""></div>`;
  }
  if (file.preview === 'pdf') {
    return `<div class="preview"><iframe src="${src}" title="Preview"></iframe></div>`;
  }
  return '<div class="preview empty-preview"><p class="muted">No preview available.</p></div>';
}

export async function hydrateTextPreview(root) {
  const code = root.querySelector('code[data-text-src]');
  if (!code) return;
  const limit = 1024 * 1024;
  const cropped = Number(code.dataset.size) > limit;
  try {
    const response = await fetch(code.dataset.textSrc, {
      headers: cropped ? { Range: `bytes=0-${limit - 1}` } : {}
    });
    if (!response.ok) {
      code.textContent = 'Preview unavailable.';
      return;
    }
    const text = `${await response.text()}${cropped ? '\n\n...' : ''}`;
    if (code.dataset.kind === 'code') code.innerHTML = highlightCode(text);
    else code.textContent = text;
  } catch {
    code.textContent = 'Preview unavailable.';
  }
}

const CODE_KEYWORDS = new Set([
  'and', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const',
  'continue', 'def', 'default', 'delete', 'do', 'elif', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'from', 'func', 'function', 'go', 'if',
  'import', 'in', 'interface', 'let', 'match', 'new', 'nil', 'not', 'null', 'or',
  'package', 'private', 'protected', 'public', 'return', 'self', 'static', 'struct',
  'switch', 'this', 'throw', 'true', 'try', 'type', 'undefined', 'var', 'void',
  'while', 'with', 'yield'
]);

const CODE_LITERALS = new Set(['true', 'false', 'null', 'nil', 'none', 'undefined']);

function highlightCode(source) {
  let html = '';
  let i = 0;
  const push = (className, value) => {
    html += className ? `<span class="${className}">${escapeHtml(value)}</span>` : escapeHtml(value);
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const value = source.slice(i, end === -1 ? source.length : end);
      push('tok-comment', value);
      i += value.length;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const value = source.slice(i, end === -1 ? source.length : end + 2);
      push('tok-comment', value);
      i += value.length;
      continue;
    }

    if (ch === '#' && (i === 0 || source[i - 1] === '\n')) {
      const end = source.indexOf('\n', i);
      const value = source.slice(i, end === -1 ? source.length : end);
      push('tok-comment', value);
      i += value.length;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      const value = source.slice(i, j);
      push('tok-string', value);
      i = j;
      continue;
    }

    if (/\d/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9a-fA-FxXoObB._]/.test(source[j])) j += 1;
      push('tok-number', source.slice(i, j));
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$-]/.test(source[j])) j += 1;
      const word = source.slice(i, j);
      const lower = word.toLowerCase();
      const after = source.slice(j).match(/^\s*\(/);
      if (CODE_LITERALS.has(lower)) push('tok-literal', word);
      else if (CODE_KEYWORDS.has(lower)) push('tok-keyword', word);
      else if (after) push('tok-function', word);
      else push('', word);
      i = j;
      continue;
    }

    if (/[{}()[\].,;:+\-*%=!<>|&?~^]/.test(ch)) {
      push('tok-operator', ch);
      i += 1;
      continue;
    }

    push('', ch);
    i += 1;
  }

  return html;
}
