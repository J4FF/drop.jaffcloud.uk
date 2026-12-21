import { copyFromButton, escapeHtml, formatBytes, formatDate, loadConfig } from './common.js';
import { Uploader, bindFileSources } from './uploader.js';

const results = document.querySelector('#public-results');
const uploadError = document.querySelector('#public-upload-error');
const optionsForm = document.querySelector('#public-options');

const HISTORY_KEY = 'jaffdrop-uploads';
const HISTORY_LIMIT = 500;
const VISIBLE_RESULTS = 50;

let history = readHistory();
let renderQueued = false;

const uploader = new Uploader({
  basePath: '/api/public',
  list: document.querySelector('#public-uploads'),
  shareOptions: readShareOptions,
  onDone: addResult
});
const configReady = loadConfig().then((config) => uploader.configure(config));

bindFileSources({
  dropZone: document.querySelector('#public-drop-zone'),
  fileInput: document.querySelector('#public-file-input'),
  folderInput: document.querySelector('#public-folder-input'),
  fileButton: document.querySelector('#public-choose-files'),
  folderButton: document.querySelector('#public-choose-folder'),
  onFiles: async (entries) => {
    uploadError.textContent = '';
    await configReady;
    uploader.add(entries);
  },
  onError: (message) => {
    uploadError.textContent = message;
  }
});

optionsForm.addEventListener('submit', (event) => event.preventDefault());
results.addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.copy) await copyFromButton(button);
  if (button.dataset.delete) await deleteUpload(button.dataset.delete);
  if (button.dataset.act === 'clear') {
    history = [];
    saveHistory();
    renderResults();
  }
});
renderResults();

function readShareOptions() {
  const form = new FormData(optionsForm);
  return {
    expiresInSeconds: Number(form.get('expiresInSeconds')),
    maxDownloads: Number(form.get('maxDownloads')) || null,
    password: String(form.get('password') || '')
  };
}

function addResult(result) {
  history.unshift({
    id: result.file.id,
    name: result.file.name,
    size: result.file.size,
    shareUrl: new URL(result.shareUrl, location.origin).href,
    // A protected file has no usable direct link without its password.
    directUrl: result.share.passwordProtected ? '' : new URL(result.directUrl, location.origin).href,
    protected: result.share.passwordProtected,
    maxDownloads: result.share.maxDownloads,
    expiresAt: result.expiresAt,
    deleteToken: result.deleteToken
  });
  history = history.slice(0, HISTORY_LIMIT);
  // Many small files can finish within one frame.
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    saveHistory();
    renderResults();
  }, 100);
}

async function deleteUpload(id) {
  const entry = history.find((item) => item.id === id);
  if (!entry || !confirm(`Delete ${entry.name} from the server?`)) return;
  const response = await fetch(`/api/public/files/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'X-Delete-Token': entry.deleteToken }
  }).catch(() => null);
  // 404 means it is already gone, for example expired.
  if (!response || (!response.ok && response.status !== 404)) {
    uploadError.textContent = `Could not delete ${entry.name}.`;
    return;
  }
  history = history.filter((item) => item !== entry);
  saveHistory();
  renderResults();
}

function readHistory() {
  try {
    const entries = JSON.parse(localStorage.getItem(HISTORY_KEY)) || [];
    return entries.filter((entry) => new Date(entry.expiresAt).getTime() > Date.now());
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // The list then only lasts until the page is closed.
  }
}

function renderResults() {
  results.hidden = history.length === 0;
  const hidden = history.length - VISIBLE_RESULTS;
  results.innerHTML = `
    <div class="results-head">
      <div>
        <h2>Your uploads</h2>
        <p class="muted">This list is only stored in this browser.</p>
      </div>
      <div class="button-row">
        ${history.length > 1 ? `<button class="secondary" type="button" data-copy="${escapeHtml(history.map((entry) => entry.shareUrl).join('\n'))}">Copy all links</button>` : ''}
        <button class="ghost" type="button" data-act="clear">Clear list</button>
      </div>
    </div>
    ${history.slice(0, VISIBLE_RESULTS).map(resultMarkup).join('')}
    ${hidden > 0 ? `<p class="muted">${hidden} more, included in "Copy all links".</p>` : ''}
  `;
}

function resultMarkup(entry) {
  const shareUrl = escapeHtml(entry.shareUrl);
  const directUrl = escapeHtml(entry.directUrl);
  const details = [
    formatBytes(entry.size),
    `expires ${formatDate(entry.expiresAt)}`,
    entry.protected ? 'password' : '',
    entry.maxDownloads ? `max. ${entry.maxDownloads} download${entry.maxDownloads === 1 ? '' : 's'}` : ''
  ].filter(Boolean).join(' · ');
  return `
    <article class="result-item">
      <div>
        <h3>${escapeHtml(entry.name)}</h3>
        <p class="muted">${escapeHtml(details)}</p>
      </div>
      <div class="copy-field">
        <input readonly value="${shareUrl}" aria-label="Share link">
        <button class="primary" type="button" data-copy="${shareUrl}">Copy link</button>
      </div>
      <div class="button-row">
        <a class="button secondary" href="${shareUrl}" target="_blank" rel="noopener">Open</a>
        ${directUrl ? `<button class="secondary" type="button" data-copy="${directUrl}">Copy direct link</button>` : ''}
        <button class="danger" type="button" data-delete="${escapeHtml(entry.id)}">Delete</button>
      </div>
    </article>
  `;
}
