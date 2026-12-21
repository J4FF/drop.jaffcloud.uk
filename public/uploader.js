// Upload engine shared by the public page and the admin dashboard.
//
// - Small files go up in a single request, several of them side by side.
// - Large files are split into chunks that go up in parallel, spread over several
//   connections (lanes), because a single one is often slower than the line.
// - Failed requests are retried, and interrupted uploads continue where they
//   stopped, even after the page was reloaded and the same file is added again.
import { escapeHtml, formatBytes, formatDuration } from './common.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const SINGLE_REQUEST_LIMIT = 4 * MIB;
// Cloudflare rejects request bodies above 100 MB.
const MAX_CHUNK_SIZE = 90 * MIB;
const TARGET_MAX_CHUNKS = 10000;
const MAX_ATTEMPTS = 8;
const MAX_PARALLEL = 16;
const LANE_CHECK_TIMEOUT_MS = 5000;
const LANE_RETRY_MS = 30 * 1000;
const LANE_MAX_FAILURES = 4;
// When a whole chunk takes less than this, its connection idles too often between
// two chunks, so every connection gets two at a time.
const FAST_CHUNK_MS = 3000;
const STALL_TIMEOUT_MS = 120 * 1000;
const SPEED_WINDOW_MS = 6000;
const VISIBLE_ROWS = 40;
const RESUME_KEY = 'jaffdrop-resume';
const RESUME_TTL_MS = 47 * 60 * 60 * 1000;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 527, 530]);

const ERROR_TEXT = {
  chunk_too_large: 'The proxy or server rejected the chunk as too large.',
  file_not_found: 'File not found.',
  insufficient_storage: 'The server is out of storage space.',
  public_quota_reached: 'The storage for public uploads is full. Try again later.',
  too_many_open_uploads: 'Too many unfinished uploads. Try again later.',
  unauthorized: 'Session expired. Sign in again.',
  upload_not_found: 'The server no longer knows this upload.'
};

class UploadError extends Error {
  constructor(message, { status = 0, code = '', retryable = false, retryAfter = 0, data = null } = {}) {
    super(message);
    Object.assign(this, { status, code, retryable, retryAfter, data });
  }
}

// Pool of parallel requests. Earlier files go first, so large files finish one
// after the other. The pool shrinks while the connection fails and recovers later.
class Slots {
  constructor(max) {
    this.max = max;
    this.limit = max;
    this.active = 0;
    this.waiting = [];
    this.successes = 0;
    this.lastShrink = 0;
  }

  acquire(priority) {
    return new Promise((resolve) => {
      this.waiting.push({ priority, resolve });
      this.fill();
    });
  }

  release() {
    this.active -= 1;
    this.fill();
  }

  grow(max) {
    // Without recent problems the new room is used at once, otherwise step by step.
    if (this.limit === this.max) this.limit = Math.max(this.limit, max);
    this.max = Math.max(this.max, max);
    this.fill();
  }

  fill() {
    while (this.active < this.limit && this.waiting.length) {
      let first = 0;
      for (let index = 1; index < this.waiting.length; index += 1) {
        if (this.waiting[index].priority < this.waiting[first].priority) first = index;
      }
      this.active += 1;
      this.waiting.splice(first, 1)[0].resolve();
    }
  }

  succeeded() {
    this.successes += 1;
    if (this.limit < this.max && this.successes >= this.limit * 2) {
      this.limit += 1;
      this.successes = 0;
      this.fill();
    }
  }

  failed() {
    this.successes = 0;
    // One dropped connection fails all requests at once and counts only once.
    if (Date.now() - this.lastShrink > 5000) {
      this.limit = Math.max(1, Math.floor(this.limit / 2));
      this.lastShrink = Date.now();
    }
  }
}

export class Uploader {
  constructor({ basePath, list, shareOptions = () => null, onDone = () => {}, onIdle = () => {}, onUnauthorized = () => {} }) {
    Object.assign(this, { basePath, list, shareOptions, onDone, onIdle, onUnauthorized });
    this.items = [];
    this.rows = new Map();
    this.nextOrder = 0;
    this.running = 0;
    this.transferred = 0;
    this.samples = [];
    this.ticker = null;
    this.baseUrl = '';
    this.maxFileBytes = 0;
    this.slots = new Slots(4);
    this.lanes = [createLane('')];

    this.list.innerHTML = `
      <div class="upload-summary">
        <div><strong></strong><span></span></div>
        <progress max="1" value="0" aria-label="Total progress"></progress>
        <button class="ghost" type="button"></button>
      </div>
      <div class="upload-rows"></div>
    `;
    this.summary = this.list.querySelector('.upload-summary');
    this.rowsRoot = this.list.querySelector('.upload-rows');
    this.summary.querySelector('button').addEventListener('click', () => {
      if (this.pending().length) this.cancelAll();
      else this.clearFinished();
    });
    this.rowsRoot.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-act]');
      const item = button && this.items.find((entry) => entry.id === button.closest('[data-id]').dataset.id);
      if (!item) return;
      if (button.dataset.act === 'retry') this.retry(item);
      else this.cancel(item);
    });
    window.addEventListener('beforeunload', (event) => {
      if (this.pending().length) event.preventDefault();
    });
  }

  configure(config) {
    this.baseUrl = otherOrigin(config.uploadBaseUrl);
    this.maxFileBytes = this.basePath.endsWith('/public') ? Number(config.publicMaxFileBytes) || 0 : 0;
    // Over HTTP/1.1 browsers open six connections per host. Keep one for the rest of the page.
    const protocol = performance.getEntriesByType('navigation')[0]?.nextHopProtocol || '';
    const multiplexed = !this.baseUrl && /^h[23]/.test(protocol);
    const wanted = Number(config.uploadParallel) || 6;
    this.slots.max = multiplexed ? wanted : Math.min(wanted, 5);
    this.slots.limit = this.slots.max;
    // Each origin is the same server on another port and gets its own connection.
    const origins = this.baseUrl ? [] : (config.uploadOrigins || []).map(otherOrigin).filter(Boolean);
    this.lanes = [createLane(this.baseUrl), ...origins.map(createLane)];
    this.lanes[0].ready = true;
    for (const lane of this.lanes.slice(1)) this.checkLane(lane);
  }

  // Some networks block unusual ports, so a lane is only used once it has answered.
  async checkLane(lane) {
    lane.checkAt = Infinity;
    try {
      const response = await fetch(`${lane.origin}/api/health`, {
        cache: 'no-store',
        // Browsers keep requests with and without cookies on separate connections.
        credentials: 'include',
        signal: AbortSignal.timeout(LANE_CHECK_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error('Not available.');
      lane.ready = true;
      const ready = this.lanes.filter((entry) => entry.ready).length;
      if (ready > this.slots.max) this.slots.grow(ready);
    } catch {
      this.closeLane(lane);
    }
  }

  closeLane(lane) {
    // All requests on a broken connection fail together and count once.
    if (lane.ready || lane.checkAt === Infinity) lane.failures += 1;
    lane.ready = false;
    lane.checkAt = lane.failures < LANE_MAX_FAILURES ? Date.now() + LANE_RETRY_MS : Infinity;
  }

  pickLane() {
    let best = this.lanes[0];
    for (const lane of this.lanes) {
      if (lane.ready && lane.active < best.active) best = lane;
      if (!lane.ready && lane.checkAt <= Date.now()) this.checkLane(lane);
    }
    return best;
  }

  add(entries) {
    const share = this.shareOptions();
    for (const { file, name } of entries) {
      const tooLarge = this.maxFileBytes > 0 && file.size > this.maxFileBytes;
      this.items.push({
        id: createId(),
        order: this.nextOrder++,
        file,
        name,
        share,
        total: file.size,
        confirmed: 0,
        inFlight: new Map(),
        state: tooLarge ? 'failed' : 'queued',
        error: tooLarge ? `Too large, the limit is ${formatBytes(this.maxFileBytes)}.` : '',
        permanent: tooLarge,
        uploadId: null,
        controller: new AbortController()
      });
    }
    this.schedule();
  }

  pending() {
    return this.items.filter((item) => item.state === 'queued' || isActive(item));
  }

  schedule() {
    for (const item of this.items) {
      if (this.running >= this.slots.max) break;
      if (item.state === 'queued') this.run(item);
    }
    if (this.running && !this.ticker) {
      this.ticker = setInterval(() => this.render(), 300);
    }
    if (!this.running && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
      this.samples = [];
      this.onIdle({ failed: this.items.filter((item) => item.state === 'failed').length });
    }
    this.render();
  }

  async run(item) {
    this.running += 1;
    item.state = 'uploading';
    let result = null;
    try {
      result = item.file.size <= SINGLE_REQUEST_LIMIT ? await this.sendWhole(item) : await this.sendInChunks(item);
      item.state = 'done';
      item.confirmed = item.total;
    } catch (error) {
      if (item.state !== 'cancelled') {
        item.state = 'failed';
        item.error = error.message || 'Upload failed.';
        if (error.status === 401) this.onUnauthorized();
      }
    }
    item.inFlight.clear();
    this.running -= 1;
    if (result) this.onDone(result, item);
    this.schedule();
  }

  sendWhole(item) {
    const headers = {
      'Content-Type': item.file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(item.name),
      // Makes a retry after a lost response return the first result instead of a duplicate.
      'X-Upload-Id': item.id
    };
    if (item.share) headers['X-Share-Options'] = encodeURIComponent(JSON.stringify(item.share));
    return this.request(item, { path: '/files', headers, body: item.file, progressKey: 'file' }).then(({ data }) => data);
  }

  async sendInChunks(item) {
    const session = await this.resume(item) || await this.open(item);
    const received = new Set(session.received);
    for (let round = 0; round < 3; round += 1) {
      item.state = 'uploading';
      await this.sendMissing(item, session, received);
      item.state = 'finalizing';
      this.render();
      try {
        const result = await this.complete(item, session);
        forgetResume(item);
        return result;
      } catch (error) {
        if (error.code !== 'chunks_missing') throw error;
        received.clear();
        for (const index of error.data.received) received.add(index);
      }
    }
    throw new UploadError('The server is missing parts of this file.');
  }

  async open(item) {
    const { data } = await this.request(item, {
      path: '/uploads',
      json: {
        name: item.name,
        size: item.file.size,
        mime: item.file.type || 'application/octet-stream',
        chunkSize: chunkSizeFor(item.file.size),
        share: item.share || undefined
      }
    });
    item.uploadId = data.uploadId;
    rememberResume(item);
    return data;
  }

  async resume(item) {
    const uploadId = item.uploadId || findResume(item);
    const usedElsewhere = this.items.some((other) => other !== item && other.uploadId === uploadId);
    if (!uploadId || usedElsewhere) return null;
    try {
      const { data } = await this.request(item, { method: 'GET', path: `/uploads/${uploadId}` });
      if (data.size !== item.file.size) return null;
      item.uploadId = uploadId;
      return data;
    } catch (error) {
      if (error.status !== 404) throw error;
      item.uploadId = null;
      forgetResume(item);
      return null;
    }
  }

  async sendMissing(item, session, received) {
    const { chunkSize, totalChunks } = session;
    const sizeOf = (index) => Math.min(chunkSize, item.file.size - index * chunkSize);
    const missing = [];
    item.confirmed = 0;
    for (let index = 0; index < totalChunks; index += 1) {
      if (received.has(index)) item.confirmed += sizeOf(index);
      else missing.push(index);
    }

    let failure = null;
    const worker = async () => {
      while (!failure && missing.length) {
        const index = missing.shift();
        const start = index * chunkSize;
        try {
          await this.request(item, {
            path: `/uploads/${session.uploadId}/chunks/${index}`,
            headers: { 'Content-Type': 'application/octet-stream' },
            body: item.file.slice(start, start + sizeOf(index)),
            progressKey: index
          });
          received.add(index);
          item.confirmed += sizeOf(index);
        } catch (error) {
          failure ||= error;
        }
      }
    };
    // Two more than the pool can ever hold, so the next chunk of this file is always waiting.
    const workers = Math.min(missing.length, MAX_PARALLEL + 2);
    await Promise.all(Array.from({ length: workers }, worker));
    if (failure) throw failure;
  }

  async complete(item, session) {
    for (;;) {
      const { status, data } = await this.request(item, { path: `/uploads/${session.uploadId}/complete`, json: {} });
      if (status !== 202) return data;
      await sleep(1500, item.controller.signal);
    }
  }

  async request(item, { method = 'POST', path, headers = {}, json, body, progressKey }) {
    const { signal } = item.controller;
    for (let attempt = 1; ; attempt += 1) {
      await this.slots.acquire(item.order);
      const lane = progressKey === undefined ? this.lanes[0] : this.pickLane();
      const startedAt = performance.now();
      lane.active += 1;
      try {
        const response = await sendRequest({
          method,
          url: `${lane.origin}${this.basePath}${path}`,
          headers: json ? { ...headers, 'Content-Type': 'application/json' } : headers,
          body: json ? JSON.stringify(json) : body,
          signal,
          onProgress: progressKey === undefined ? null : (loaded) => {
            this.transferred += Math.max(0, loaded - (item.inFlight.get(progressKey) || 0));
            item.inFlight.set(progressKey, loaded);
          }
        });
        this.slots.succeeded();
        lane.failures = 0;
        if (this.lanes.length > 1 && body?.size >= MIB && performance.now() - startedAt < FAST_CHUNK_MS) {
          this.slots.grow(Math.min(this.lanes.filter((entry) => entry.ready).length * 2, MAX_PARALLEL));
        }
        item.note = '';
        return response;
      } catch (error) {
        if (signal.aborted) throw error;
        if (lane !== this.lanes[0] && !error.status) {
          // Only this extra connection is broken: send the piece again over another one.
          this.closeLane(lane);
          attempt -= 1;
          continue;
        }
        if (!error.retryable || attempt >= MAX_ATTEMPTS) throw error;
        this.slots.failed();
        item.note = 'Connection problem, retrying';
        item.wait = Math.max(error.retryAfter * 1000, Math.min(1000 * 2 ** (attempt - 1), 20000) * (0.75 + Math.random() / 2));
      } finally {
        item.inFlight.delete(progressKey);
        lane.active -= 1;
        this.slots.release();
      }
      await untilOnline(signal);
      await sleep(item.wait, signal);
    }
  }

  retry(item) {
    if (item.permanent) return;
    item.state = 'queued';
    item.error = '';
    item.controller = new AbortController();
    this.schedule();
  }

  cancel(item) {
    if (isActive(item) || item.uploadId) {
      const { uploadId } = item;
      const wasDone = item.state === 'done';
      item.state = 'cancelled';
      item.controller.abort();
      if (uploadId && !wasDone) {
        forgetResume(item);
        fetch(`${this.baseUrl}${this.basePath}/uploads/${uploadId}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
      }
    }
    this.items = this.items.filter((other) => other !== item);
    this.schedule();
  }

  cancelAll() {
    for (const item of this.pending()) this.cancel(item);
  }

  clearFinished() {
    this.items = this.items.filter((item) => item.state !== 'done' && item.state !== 'failed');
    this.render();
  }

  render() {
    this.list.hidden = this.items.length === 0;
    if (this.list.hidden) {
      this.rowsRoot.replaceChildren();
      this.rows.clear();
      return;
    }
    this.renderSummary();

    const rank = { finalizing: 0, uploading: 0, failed: 1, queued: 2, done: 3 };
    const visible = this.items
      .slice()
      .sort((a, b) => rank[a.state] - rank[b.state] || (a.state === 'done' ? b.order - a.order : a.order - b.order))
      .slice(0, VISIBLE_ROWS);
    const keep = new Set(visible.map((item) => item.id));
    for (const [id, row] of this.rows) {
      if (!keep.has(id)) {
        row.remove();
        this.rows.delete(id);
      }
    }
    visible.forEach((item, position) => {
      const row = this.rows.get(item.id) || this.createRow(item);
      this.updateRow(row, item);
      // Moving a row only when needed keeps its buttons clickable during updates.
      if (this.rowsRoot.children[position] !== row) {
        this.rowsRoot.insertBefore(row, this.rowsRoot.children[position] || null);
      }
    });
  }

  createRow(item) {
    const row = document.createElement('div');
    row.className = 'upload-item';
    row.dataset.id = item.id;
    row.innerHTML = `
      <div><strong>${escapeHtml(item.name)}</strong><span></span></div>
      <progress max="1" value="0" aria-label="Progress"></progress>
      <div class="upload-actions">
        <button class="ghost" type="button" data-act="retry">Retry</button>
        <button class="ghost" type="button" data-act="cancel"></button>
      </div>
    `;
    this.rows.set(item.id, row);
    return row;
  }

  updateRow(row, item) {
    const loaded = loadedBytes(item);
    const label = {
      queued: 'Queued',
      uploading: item.note || 'Uploading',
      finalizing: 'Finalizing',
      done: 'Done',
      failed: 'Failed'
    }[item.state];
    const size = item.state === 'done' ? formatBytes(item.total) : `${formatBytes(loaded)} / ${formatBytes(item.total)}`;
    setText(row.querySelector('span'), [label, size, item.error].filter(Boolean).join(' · '));
    row.classList.toggle('failed', item.state === 'failed');
    row.querySelector('progress').value = item.total ? loaded / item.total : Number(item.state === 'done');
    row.querySelector('[data-act="retry"]').hidden = item.state !== 'failed' || item.permanent;
    setText(row.querySelector('[data-act="cancel"]'), item.state === 'done' || item.state === 'failed' ? 'Remove' : 'Cancel');
  }

  renderSummary() {
    const pending = this.pending();
    const done = this.items.filter((item) => item.state === 'done').length;
    const failed = this.items.filter((item) => item.state === 'failed').length;
    const total = this.items.reduce((sum, item) => sum + item.total, 0);
    const loaded = this.items.reduce((sum, item) => sum + loadedBytes(item), 0);
    const speed = pending.length ? this.speed() : 0;
    const remaining = pending.reduce((sum, item) => sum + item.total - loadedBytes(item), 0);

    setText(this.summary.querySelector('strong'), `${done} of ${this.items.length} file${this.items.length === 1 ? '' : 's'}`);
    setText(this.summary.querySelector('span'), [
      `${formatBytes(loaded)} of ${formatBytes(total)}`,
      speed > 0 ? `${formatBytes(speed)}/s` : '',
      speed > 0 && remaining > 0 ? `${formatDuration(remaining / speed)} left` : '',
      failed ? `${failed} failed` : ''
    ].filter(Boolean).join(' · '));
    this.summary.querySelector('progress').value = total ? loaded / total : Number(!pending.length);
    setText(this.summary.querySelector('button'), pending.length ? 'Cancel all' : 'Clear list');
  }

  speed() {
    const now = performance.now();
    this.samples.push({ at: now, bytes: this.transferred });
    while (this.samples.length > 2 && now - this.samples[0].at > SPEED_WINDOW_MS) this.samples.shift();
    const elapsed = now - this.samples[0].at;
    return elapsed > 500 ? (this.transferred - this.samples[0].bytes) / elapsed * 1000 : 0;
  }
}

// Connects buttons, inputs, drag and drop (anywhere on the page) and paste.
export function bindFileSources({ dropZone, fileInput, folderInput, fileButton, folderButton, onFiles, onError }) {
  for (const [button, input] of [[fileButton, fileInput], [folderButton, folderInput]]) {
    button.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      accept(normalizeFiles(input.files));
      input.value = '';
    });
  }

  function accept(entries) {
    if (entries.length) onFiles(entries);
    else onError('No files found.');
  }

  // Page-wide, because dropping a file next to the box would otherwise open it
  // in this tab and throw away all running uploads.
  window.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dropZone.classList.add('dragging');
  });
  window.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) dropZone.classList.remove('dragging');
  });
  window.addEventListener('drop', async (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dropZone.classList.remove('dragging');
    try {
      accept(await droppedFiles(event.dataTransfer));
    } catch {
      onError('Could not read the dropped files.');
    }
  });
  window.addEventListener('paste', (event) => {
    const files = Array.from(event.clipboardData?.files || []);
    if (!files.length || event.target.closest?.('input, textarea')) return;
    event.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    accept(files.map((file) => ({
      file,
      // Browsers call every pasted screenshot "image.png".
      name: cleanName(file.name === 'image.png' ? `screenshot-${stamp}.png` : file.name)
    })));
  });
}

function sendRequest({ method, url, headers, body, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadError('Upload cancelled.'));
      return;
    }
    const xhr = new XMLHttpRequest();
    let stallTimer;
    const watch = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => xhr.abort(), STALL_TIMEOUT_MS);
    };
    const abort = () => xhr.abort();
    const settle = (callback, value) => {
      clearTimeout(stallTimer);
      signal.removeEventListener('abort', abort);
      callback(value);
    };

    xhr.open(method, url);
    xhr.withCredentials = true;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        watch();
        onProgress(event.loaded);
      };
    }
    xhr.onload = () => {
      const data = parseJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300 && data) {
        settle(resolve, { status: xhr.status, data });
        return;
      }
      settle(reject, responseError(xhr, data));
    };
    xhr.onerror = () => settle(reject, new UploadError('Connection lost.', { retryable: true }));
    xhr.onabort = () => settle(reject, signal.aborted
      ? new UploadError('Upload cancelled.')
      : new UploadError('The connection stalled.', { retryable: true }));
    signal.addEventListener('abort', abort);
    watch();
    xhr.send(body);
  });
}

function responseError(xhr, data) {
  const code = data?.error || (xhr.status === 413 ? 'chunk_too_large' : '');
  const message = code === 'file_too_large'
    ? `Too large, the limit is ${formatBytes(data.maxBytes)}.`
    : ERROR_TEXT[code] || `Upload failed (${code || `HTTP ${xhr.status}`}).`;
  return new UploadError(message, {
    status: xhr.status,
    code,
    data,
    retryable: RETRYABLE_STATUS.has(xhr.status),
    retryAfter: Number(data?.retryAfter) || 0
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function chunkSizeFor(size) {
  // Small chunks spread evenly over the connections, large ones save round trips.
  const base = size <= GIB / 4 ? 4 * MIB : size <= 4 * GIB ? 8 * MIB : size <= 20 * GIB ? 16 * MIB : 32 * MIB;
  const needed = Math.ceil(size / TARGET_MAX_CHUNKS / MIB) * MIB;
  return Math.min(Math.max(base, needed), MAX_CHUNK_SIZE);
}

function isActive(item) {
  return item.state === 'uploading' || item.state === 'finalizing';
}

function loadedBytes(item) {
  let loaded = item.confirmed;
  for (const bytes of item.inFlight.values()) loaded += bytes;
  return Math.min(loaded, item.total);
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function createLane(origin) {
  return { origin, ready: false, active: 0, failures: 0, checkAt: Infinity };
}

function otherOrigin(value) {
  try {
    const { origin } = new URL(value);
    return origin === window.location.origin ? '' : origin;
  } catch {
    return '';
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      reject(new UploadError('Upload cancelled.'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, ms);
    if (signal.aborted) cancelled();
    else signal.addEventListener('abort', cancelled, { once: true });
  });
}

async function untilOnline(signal) {
  while (navigator.onLine === false) await sleep(1000, signal);
}

function createId() {
  // randomUUID is missing on plain HTTP origins.
  if (crypto.randomUUID) return crypto.randomUUID();
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

// --- Resume list -----------------------------------------------------------

function resumeKey(item) {
  // A changed password could not be told apart, so protected uploads do not
  // resume across reloads and nothing about the password is stored here.
  if (item.share?.password) return null;
  const { expiresInSeconds = '', maxDownloads = '' } = item.share || {};
  return [window.location.pathname, item.name, item.file.size, item.file.lastModified, expiresInSeconds, maxDownloads || ''].join('|');
}

function readResumes() {
  try {
    const entries = Object.entries(JSON.parse(localStorage.getItem(RESUME_KEY)) || {});
    return Object.fromEntries(entries.filter(([, entry]) => Date.now() - entry.at < RESUME_TTL_MS));
  } catch {
    return {};
  }
}

function updateResumes(change) {
  try {
    const resumes = readResumes();
    change(resumes);
    localStorage.setItem(RESUME_KEY, JSON.stringify(resumes));
  } catch {
    // Without storage uploads still work, they just cannot resume after a reload.
  }
}

function findResume(item) {
  const key = resumeKey(item);
  return key ? readResumes()[key]?.uploadId || null : null;
}

function rememberResume(item) {
  const key = resumeKey(item);
  if (key) updateResumes((resumes) => { resumes[key] = { uploadId: item.uploadId, at: Date.now() }; });
}

function forgetResume(item) {
  const key = resumeKey(item);
  if (key) updateResumes((resumes) => { delete resumes[key]; });
}

// --- Files and folders -----------------------------------------------------

function normalizeFiles(files) {
  return Array.from(files || []).map((file) => ({ file, name: cleanName(file.webkitRelativePath || file.name) }));
}

async function droppedFiles(dataTransfer) {
  // Both lists are only readable during the event, so take them before awaiting.
  const plainFiles = normalizeFiles(dataTransfer.files);
  const entries = Array.from(dataTransfer.items || [])
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  const resolved = [];
  for (const entry of entries) resolved.push(...await readEntry(entry, ''));
  return resolved.length || entries.some((entry) => entry.isDirectory) ? resolved : plainFiles;
}

async function readEntry(entry, prefix) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ file, name: cleanName(`${prefix}${file.name}`) }];
  }
  if (!entry.isDirectory) return [];

  const reader = entry.createReader();
  const files = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return files;
    for (const child of batch) files.push(...await readEntry(child, `${prefix}${entry.name}/`));
  }
}

function cleanName(name) {
  const cleaned = String(name || '')
    .replace(/[\0\r\n]/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/')
    .slice(0, 512);
  // encodeURIComponent throws on half emojis that slice() may leave behind.
  return cleaned.replace(/[\ud800-\udbff]$/, '') || 'upload.bin';
}
