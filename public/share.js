import { copyFromButton, escapeHtml, formatBytes, formatDate, hydrateTextPreview, previewMarkup } from './common.js';

const root = document.querySelector('#share-root');
const token = readToken();

root.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-copy]');
  if (button) copyFromButton(button);
});
loadShare().catch(() => renderError('Could not load the file. Check your connection.'));

function readToken() {
  try {
    return decodeURIComponent(location.pathname.split('/')[2] || '');
  } catch {
    return '';
  }
}

async function loadShare() {
  if (!token) {
    renderError('Link not found.');
    return;
  }

  const response = await fetch(`/s/${encodeURIComponent(token)}/info`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    renderError(errorText(data.error));
    return;
  }

  document.title = `${data.name} · JaffDrop`;
  if (data.passwordRequired && !data.authorized) {
    renderPassword(data);
    return;
  }

  renderShare(data);
}

function renderPassword(data) {
  root.innerHTML = `
    <p class="eyebrow">Protected link</p>
    <h1 class="share-title">${escapeHtml(data.name || 'Shared file')}</h1>
    <p class="muted">${formatBytes(data.size || 0)}</p>
    <form id="password-form" class="field">
      <span>Password</span>
      <input name="password" type="password" autocomplete="current-password" required autofocus>
      <button class="primary" type="submit">Unlock</button>
      <p id="password-error" class="error" role="alert"></p>
    </form>
  `;
  root.querySelector('#password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = new FormData(event.target).get('password');
    const response = await fetch(`/s/${encodeURIComponent(token)}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    if (!response.ok) {
      root.querySelector('#password-error').textContent = response.status === 429
        ? 'Too many attempts. Try again in a few minutes.'
        : 'Invalid password.';
      return;
    }
    await loadShare();
  });
}

function renderShare(data) {
  const raw = `/s/${encodeURIComponent(token)}/raw`;
  const download = escapeHtml(data.directUrl || `/s/${encodeURIComponent(token)}/download`);
  // The authorized link of a protected share expires quickly, so offer the lasting one.
  const direct = escapeHtml(new URL(data.passwordRequired ? `/s/${encodeURIComponent(token)}` : data.directUrl, location.origin).href);
  root.innerHTML = `
    <div class="share-main">
      <div>
        <p class="eyebrow">Shared file</p>
        <h1 class="share-title">${escapeHtml(data.name)}</h1>
        <p class="muted">${formatBytes(data.size)} · ${escapeHtml(data.mime || 'file')}</p>
      </div>
      ${data.maxDownloads
        ? '<p class="muted">No preview, because this link has a download limit.</p>'
        : previewMarkup(data, raw)}
      <div class="public-actions">
        <a class="button primary" href="${download}">Download</a>
        <button class="secondary" type="button" data-copy="${direct}">Copy link</button>
      </div>
      <div class="details">
        <div class="detail-row"><span>Expires</span><span>${data.expiresAt ? formatDate(data.expiresAt) : 'Never'}</span></div>
        <div class="detail-row"><span>Downloads</span><span>${data.maxDownloads ? `${data.downloadCount}/${data.maxDownloads}` : data.downloadCount}</span></div>
        ${data.sha256 ? `<div class="detail-row"><span>SHA-256</span><code>${escapeHtml(data.sha256)}</code></div>` : ''}
      </div>
    </div>
  `;
  hydrateTextPreview(root);
}

function renderError(message) {
  root.innerHTML = `
    <p class="eyebrow">JaffDrop</p>
    <h1>Unavailable</h1>
    <p class="error">${escapeHtml(message)}</p>
  `;
}

function errorText(code) {
  const messages = {
    share_not_found: 'Link not found.',
    file_not_found: 'File not found.',
    share_expired: 'This link has expired.',
    download_limit_reached: 'The download limit has been reached.',
    password_required: 'Password required.',
    too_many_attempts: 'Too many requests. Try again in a few minutes.'
  };
  return messages[code] || 'The file is unavailable.';
}
