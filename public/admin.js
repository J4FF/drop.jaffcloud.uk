import {
  copyFromButton, escapeHtml, formatBytes, formatDate, hydrateTextPreview, loadConfig, previewMarkup
} from './common.js';
import { Uploader, bindFileSources } from './uploader.js';

const fileRows = document.querySelector('#file-rows');
const empty = document.querySelector('#empty');
const inspector = document.querySelector('#inspector');
const uploadList = document.querySelector('#uploads');
const shareDialog = document.querySelector('#share-dialog');
const shareContent = document.querySelector('#share-content');
const settingsDialog = document.querySelector('#settings-dialog');
const settingsForm = document.querySelector('#settings-form');
const directDownloadEnabled = document.querySelector('#direct-download-enabled');
const directDownloadAddress = document.querySelector('#direct-download-address');
const directDownloadStatus = document.querySelector('#direct-download-status');
const settingsError = document.querySelector('#settings-error');
const searchInput = document.querySelector('#search');
const sortSelect = document.querySelector('#sort');
const dropZone = document.querySelector('#drop-zone');
const fileInput = document.querySelector('#file-input');
const folderInput = document.querySelector('#folder-input');
const uploadError = document.querySelector('#upload-error');
const selectAll = document.querySelector('#select-all');
const selectionBar = document.querySelector('#selection-bar');
const selectedCount = document.querySelector('#selected-count');
const deleteSelectedButton = document.querySelector('#delete-selected');
const clearSelectionButton = document.querySelector('#clear-selection');

const passwordForm = document.querySelector('#password-form');
const passwordError = document.querySelector('#password-error');
const notice = document.querySelector('#notice');

const state = {
  files: [],
  selectedId: null,
  selectedIds: new Set()
};
let noticeTimer;

const uploader = new Uploader({
  basePath: '/api',
  list: uploadList,
  onIdle: () => loadFiles(false),
  onUnauthorized: showLogin
});

init();

async function init() {
  bindEvents();
  uploader.configure(await loadConfig());
  await loadFiles();
}

function bindEvents() {
  document.querySelector('#logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    state.files = [];
    state.selectedId = null;
    showLogin();
  });

  document.querySelector('#refresh').addEventListener('click', () => loadFiles());
  document.querySelector('#open-settings').addEventListener('click', openSettings);
  bindFileSources({
    dropZone,
    fileInput,
    folderInput,
    fileButton: document.querySelector('#choose-files'),
    folderButton: document.querySelector('#choose-folder'),
    onFiles: (entries) => {
      uploadError.textContent = '';
      uploader.add(entries);
    },
    onError: (message) => {
      uploadError.textContent = message;
    }
  });
  // Failed actions would otherwise only show up in the console.
  window.addEventListener('unhandledrejection', (event) => showNotice(event.reason?.message || 'Something went wrong.'));
  searchInput.addEventListener('input', renderFiles);
  sortSelect.addEventListener('change', renderFiles);
  selectAll.addEventListener('change', () => toggleVisibleSelection(selectAll.checked));
  deleteSelectedButton.addEventListener('click', deleteSelectedFiles);
  clearSelectionButton.addEventListener('click', clearSelection);
  directDownloadEnabled.addEventListener('change', syncSettingsForm);
  directDownloadAddress.addEventListener('input', syncSettingsForm);
  settingsForm.addEventListener('submit', saveSettings);
  passwordForm.addEventListener('submit', changePassword);

  fileRows.addEventListener('click', async (event) => {
    const checkbox = event.target.closest('input[data-select]');
    const button = event.target.closest('button[data-action]');
    const row = event.target.closest('tr[data-id]');
    if (!row) return;
    const file = state.files.find((item) => item.id === row.dataset.id);
    if (!file) return;
    if (checkbox) {
      event.stopPropagation();
      setFileSelected(file.id, checkbox.checked);
      return;
    }
    if (button) {
      event.stopPropagation();
      await runAction(button.dataset.action, file);
      return;
    }
    selectFile(file.id);
  });

  shareContent.addEventListener('click', async (event) => {
    const copyButton = event.target.closest('button[data-copy]');
    if (copyButton) {
      await copyFromButton(copyButton);
      return;
    }

    const revokeButton = event.target.closest('button[data-revoke]');
    if (revokeButton) {
      await revokeShare(revokeButton.dataset.revoke);
    }
  });

  shareContent.addEventListener('submit', async (event) => {
    if (event.target.id !== 'share-form') return;
    event.preventDefault();
    const file = currentFile();
    if (!file) return;
    const form = new FormData(event.target);
    const payload = {
      expiresInSeconds: Number(form.get('expiresInSeconds')),
      maxDownloads: Number(form.get('maxDownloads')) || null,
      password: String(form.get('password') || ''),
      note: String(form.get('note') || '')
    };
    await api(`/api/files/${file.id}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    event.target.reset();
    await loadFiles(false);
    renderShareDialog(currentFile());
    renderInspector(currentFile());
  });
}

function showNotice(message) {
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice.hidden = true;
  }, 6000);
}

function showLogin() {
  window.location.replace('/login');
}

async function api(url, options) {
  const response = await fetch(url, options);
  if (response.status === 401) {
    showLogin();
    throw new Error('Unauthorized');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

async function loadFiles(showLoading = true) {
  if (showLoading) {
    empty.textContent = 'Loading files.';
    empty.hidden = false;
  }
  const data = await api('/api/files');
  state.files = data.files || [];
  pruneSelection();
  updateStats(data.stats || {});
  renderFiles();
  if (state.selectedId && currentFile()) {
    renderInspector(currentFile());
  } else if (state.files.length) {
    selectFile(state.files[0].id);
  } else {
    inspector.innerHTML = '<p class="muted">Select a file.</p>';
  }
}

function renderFiles() {
  const files = filteredFiles();
  empty.hidden = files.length > 0;
  empty.textContent = state.files.length ? 'No files match the current filter.' : 'No files yet.';
  fileRows.innerHTML = files.map((file) => {
    const rowClasses = [
      file.id === state.selectedId ? 'selected' : '',
      state.selectedIds.has(file.id) ? 'checked' : ''
    ].filter(Boolean).join(' ');
    return `
    <tr data-id="${escapeHtml(file.id)}" class="${rowClasses}">
      <td class="select-cell">
        <input data-select="${escapeHtml(file.id)}" type="checkbox" ${state.selectedIds.has(file.id) ? 'checked' : ''} aria-label="Select ${escapeHtml(file.name)}">
      </td>
      <td>
        <div class="file-name">
          <strong>${escapeHtml(file.name)}</strong>
          <span class="meta">${escapeHtml(file.sha256.slice(0, 16))}</span>
        </div>
      </td>
      <td>${formatBytes(file.size)}</td>
      <td><span class="pill">${escapeHtml(typeLabel(file))}</span></td>
      <td>${file.shares.length}</td>
      <td>${file.downloads}</td>
      <td>${formatDate(file.createdAt)}</td>
      <td>
        <div class="row-actions">
          <button class="ghost" data-action="share" type="button">Share</button>
          <button class="ghost" data-action="download" type="button">Download</button>
        </div>
      </td>
    </tr>
  `;
  }).join('');
  updateSelectionUi(files);
}

function filteredFiles() {
  const query = searchInput.value.trim().toLowerCase();
  const files = state.files.filter((file) => {
    if (!query) return true;
    return `${file.name} ${file.mime} ${file.sha256}`.toLowerCase().includes(query);
  });
  const sort = sortSelect.value;
  files.sort((a, b) => {
    if (sort === 'name-asc') return a.name.localeCompare(b.name);
    if (sort === 'size-desc') return b.size - a.size;
    if (sort === 'downloads-desc') return b.downloads - a.downloads;
    return b.createdAt.localeCompare(a.createdAt);
  });
  return files;
}

function selectFile(id) {
  state.selectedId = id;
  renderFiles();
  renderInspector(currentFile());
}

function currentFile() {
  return state.files.find((file) => file.id === state.selectedId) || null;
}

function renderInspector(file) {
  if (!file) {
    inspector.innerHTML = '<p class="muted">Select a file.</p>';
    return;
  }

  inspector.innerHTML = `
    <div>
      <p class="eyebrow">${escapeHtml(typeLabel(file))}</p>
      <h2>${escapeHtml(file.name)}</h2>
    </div>
    ${previewMarkup(file, `/api/files/${encodeURIComponent(file.id)}/raw`)}
    <div class="button-row">
      <button class="primary" type="button" data-inspector="share">Share</button>
      <button class="secondary" type="button" data-inspector="download">Download</button>
      <button class="ghost" type="button" data-inspector="rename">Rename</button>
      <button class="danger" type="button" data-inspector="delete">Delete</button>
    </div>
    <div class="details">
      <div class="detail-row"><span>Size</span><strong>${formatBytes(file.size)}</strong></div>
      <div class="detail-row"><span>MIME</span><span>${escapeHtml(file.mime)}</span></div>
      <div class="detail-row"><span>Source</span><span>${escapeHtml(file.source === 'public' ? 'public upload' : 'admin')}</span></div>
      <div class="detail-row"><span>Expires</span><span>${file.expiresAt ? formatDate(file.expiresAt) : 'Never'}</span></div>
      <div class="detail-row"><span>SHA-256</span><code>${escapeHtml(file.sha256)}</code></div>
      <div class="detail-row"><span>Uploaded</span><span>${formatDate(file.createdAt)}</span></div>
      <div class="detail-row"><span>Downloads</span><span>${file.downloads}</span></div>
    </div>
    <div class="share-list">
      <h3>Links</h3>
      ${file.shares.length ? file.shares.slice(0, 4).map((share) => shareSummary(share)).join('') : '<p class="muted">No links.</p>'}
    </div>
  `;

  inspector.querySelector('[data-inspector="share"]').addEventListener('click', () => openShare(file));
  inspector.querySelector('[data-inspector="download"]').addEventListener('click', () => {
    window.location.href = `/api/files/${encodeURIComponent(file.id)}/download`;
  });
  inspector.querySelector('[data-inspector="rename"]').addEventListener('click', () => renameFile(file));
  inspector.querySelector('[data-inspector="delete"]').addEventListener('click', () => deleteFile(file));
  hydrateTextPreview(inspector);
}

async function runAction(action, file) {
  if (action === 'share') {
    openShare(file);
  }
  if (action === 'download') {
    window.location.href = `/api/files/${encodeURIComponent(file.id)}/download`;
  }
}

async function renameFile(file) {
  const name = prompt('New name', file.name);
  if (!name || name === file.name) return;
  await api(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  });
  await loadFiles(false);
}

async function deleteFile(file) {
  if (!confirm(`Delete ${file.name}?`)) return;
  await api(`/api/files/${file.id}`, { method: 'DELETE' });
  state.selectedId = null;
  state.selectedIds.delete(file.id);
  await loadFiles(false);
}

async function deleteSelectedFiles() {
  const files = selectedFiles();
  if (!files.length) return;
  if (!confirm(`Delete ${files.length} selected file${files.length === 1 ? '' : 's'}?`)) return;

  deleteSelectedButton.disabled = true;
  deleteSelectedButton.textContent = 'Deleting';
  try {
    for (const file of files) {
      await api(`/api/files/${file.id}`, { method: 'DELETE' }).catch((error) => {
        // Expired in the meantime, which is what we wanted anyway.
        if (error.message !== 'file_not_found') throw error;
      });
    }
    state.selectedIds.clear();
    if (state.selectedId && !state.files.some((file) => file.id === state.selectedId && !files.some((selected) => selected.id === file.id))) {
      state.selectedId = null;
    }
    await loadFiles(false);
  } finally {
    deleteSelectedButton.disabled = false;
    deleteSelectedButton.textContent = 'Delete selected';
  }
}

function selectedFiles() {
  return state.files.filter((file) => state.selectedIds.has(file.id));
}

function setFileSelected(id, selected) {
  if (selected) {
    state.selectedIds.add(id);
  } else {
    state.selectedIds.delete(id);
  }
  renderFiles();
}

function toggleVisibleSelection(selected) {
  for (const file of filteredFiles()) {
    if (selected) {
      state.selectedIds.add(file.id);
    } else {
      state.selectedIds.delete(file.id);
    }
  }
  renderFiles();
}

function clearSelection() {
  state.selectedIds.clear();
  renderFiles();
}

function pruneSelection() {
  const existing = new Set(state.files.map((file) => file.id));
  for (const id of Array.from(state.selectedIds)) {
    if (!existing.has(id)) {
      state.selectedIds.delete(id);
    }
  }
}

function updateSelectionUi(visibleFiles = filteredFiles()) {
  const count = state.selectedIds.size;
  selectionBar.hidden = count === 0;
  selectedCount.textContent = `${count} selected`;
  const visibleSelected = visibleFiles.filter((file) => state.selectedIds.has(file.id)).length;
  selectAll.checked = visibleFiles.length > 0 && visibleSelected === visibleFiles.length;
  selectAll.indeterminate = visibleSelected > 0 && visibleSelected < visibleFiles.length;
}

function openShare(file) {
  state.selectedId = file.id;
  renderShareDialog(file);
  shareDialog.showModal();
}

function renderShareDialog(file) {
  if (!file) return;
  shareContent.innerHTML = `
    <div class="share-main">
      <div>
        <p class="muted">${escapeHtml(file.name)}</p>
      </div>
      <form id="share-form" class="share-form">
        <label class="field">
          <span>Expires</span>
          <select name="expiresInSeconds">
            <option value="0">Never</option>
            <option value="3600">1 hour</option>
            <option value="86400">24 hours</option>
            <option value="604800">7 days</option>
            <option value="2592000">30 days</option>
          </select>
        </label>
        <label class="field">
          <span>Download limit</span>
          <input name="maxDownloads" type="number" min="1" placeholder="Unlimited">
        </label>
        <label class="field">
          <span>Password</span>
          <input name="password" type="password" autocomplete="new-password" placeholder="Optional">
        </label>
        <label class="field">
          <span>Note</span>
          <input name="note" maxlength="200" placeholder="Optional">
        </label>
        <div class="share-actions full">
          <button class="primary" type="submit">Create link</button>
        </div>
      </form>
      <div class="share-list">
        ${file.shares.length ? file.shares.map(fullShareItem).join('') : '<p class="muted">No links yet.</p>'}
      </div>
    </div>
  `;
}

function fullShareItem(share) {
  const links = [['Share page', `/s/${encodeURIComponent(share.token)}`]];
  // Without the password the direct link only leads back to the share page.
  if (!share.passwordProtected) links.push(['Direct download', share.directUrl]);
  return `
    <div class="share-item">
      ${shareSummary(share)}
      ${links.map(([label, path]) => {
        const url = escapeHtml(new URL(path, location.origin).href);
        return `
          <div class="copy-field">
            <input readonly value="${url}" aria-label="${label}">
            <button class="secondary" type="button" data-copy="${url}">Copy</button>
          </div>
        `;
      }).join('')}
      <div>
        <button class="danger" type="button" data-revoke="${escapeHtml(share.token)}">Revoke</button>
      </div>
    </div>
  `;
}

function shareSummary(share) {
  const parts = [
    share.active ? '' : 'inactive',
    share.expiresAt ? `expires ${formatDate(share.expiresAt)}` : 'no expiry',
    share.maxDownloads ? `${share.downloadCount}/${share.maxDownloads} downloads` : `${share.downloadCount} downloads`,
    share.passwordProtected ? 'password' : 'open',
    share.note
  ];
  return `<p class="meta">${escapeHtml(parts.filter(Boolean).join(' · '))}</p>`;
}

async function revokeShare(token) {
  if (!confirm('Revoke this link?')) return;
  await api(`/api/shares/${token}`, { method: 'DELETE' });
  await loadFiles(false);
  renderShareDialog(currentFile());
  renderInspector(currentFile());
}

async function openSettings() {
  settingsError.textContent = '';
  passwordError.textContent = '';
  passwordForm.reset();
  const settings = await api('/api/settings');
  directDownloadEnabled.checked = settings.directDownloadsEnabled === true;
  directDownloadAddress.value = settings.directDownloadAddress || '';
  renderSettingsRoute(settings.activeDirectDownloadOrigin || '');
  syncSettingsForm();
  settingsDialog.showModal();
}

function syncSettingsForm() {
  directDownloadAddress.disabled = !directDownloadEnabled.checked;
  renderSettingsRoute(directDownloadEnabled.checked ? directDownloadAddress.value.trim() : '');
}

function renderSettingsRoute(origin) {
  directDownloadStatus.textContent = origin || 'Tunnel';
}

async function saveSettings(event) {
  event.preventDefault();
  settingsError.textContent = '';
  try {
    const settings = await api('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        directDownloadsEnabled: directDownloadEnabled.checked,
        directDownloadAddress: directDownloadAddress.value.trim()
      })
    });
    directDownloadAddress.value = settings.directDownloadAddress || '';
    renderSettingsRoute(settings.activeDirectDownloadOrigin || '');
    await loadFiles(false);
    settingsDialog.close();
  } catch (error) {
    settingsError.textContent = error.message === 'direct_download_address_required'
      ? 'Enter a valid IP address, host, or HTTP(S) URL.'
      : error.message;
  }
}

async function changePassword(event) {
  event.preventDefault();
  passwordError.textContent = '';
  const form = new FormData(passwordForm);
  try {
    await api('/api/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: form.get('currentPassword'),
        newPassword: form.get('newPassword')
      })
    });
    passwordForm.reset();
    settingsDialog.close();
    showNotice('Password changed. All other devices were signed out.');
  } catch (error) {
    passwordError.textContent = {
      invalid_password: 'The current password is wrong.',
      password_too_short: 'Use at least 10 characters.',
      too_many_attempts: 'Too many attempts. Try again in a few minutes.'
    }[error.message] || error.message;
  }
}

function updateStats(stats) {
  document.querySelector('#stat-files').textContent = stats.fileCount || 0;
  document.querySelector('#stat-stored').textContent = formatBytes(stats.storedBytes || 0);
  document.querySelector('#stat-free').textContent = stats.freeBytes === null ? '-' : formatBytes(stats.freeBytes);
  document.querySelector('#stat-shares').textContent = stats.activeShareCount || 0;
  document.querySelector('#stat-downloads').textContent = stats.downloads || 0;
}

function typeLabel(file) {
  if (file.preview) return file.preview;
  return file.mime?.split('/')[1] || 'file';
}
