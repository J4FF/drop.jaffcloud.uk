# JaffDrop 🚀

Fast, lightweight, and self-hosted file sharing service. Powers `drop.jaffcloud.uk`.

---

## 🚀 Highlights

- **Performance-First**: Zero dependencies, built with native Node.js modules for maximum speed and a minimal footprint.
- **Fast Uploads**: Large files are sent in 4-90 MiB chunks over several parallel connections, small files in a single request. The checksum is calculated while the upload is running.
- **Resumable**: Failed chunks are retried automatically. After a reload or crash, add the same file again and it continues where it stopped (up to 47 hours).
- **Automatic Expiry**: Public uploads expire after 7 days at the latest. Uploaders can choose a shorter time, a password and a download limit, and can delete their own uploads.
- **Secure Sharing**:
    - Optional password protection for every share.
    - Set download limits and expiry timestamps. Links with a download limit have no preview, because the preview would deliver the whole file.
    - Admin dashboard for full control.
- **Rich Previews**: Native support for viewing images, videos, audio, PDFs, and syntax-highlighted code directly in the browser.
- **Direct Access**: Permanent direct download links via `/d/:token`.
- **Insights**: Real-time stats on storage usage, download counts, and upload activity.

---

## 🛠️ Tech Stack

- **Backend**: Node.js 20+ (Native `http`, `fs`, `crypto` modules)
- **Frontend**: Vanilla JS & CSS (Inter font, grey/black dark mode)
- **Database**: Atomic JSON-based storage (`db.json`)

---

## 📦 Quick Start

### Installation

```bash
git clone git@github.com:J4FF/drop.jaffcloud.uk.git
cd drop.jaffcloud.uk
npm start
```

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `DROP_PORT` | Port to listen on | `8787` |
| `DROP_HOST` | Host to bind to | `0.0.0.0` |
| `DROP_DATA_DIR` | Directory for DB and logs | `./data` |
| `DROP_FILE_DIR` | Directory for stored files | `./storage/files` |
| `DROP_PUBLIC_ORIGIN` | Public URL of the service | |
| `DROP_UPLOAD_BASE_URL` | Direct upload origin (bypass Cloudflare) | |
| `DROP_UPLOAD_PORTS` | Further HTTPS ports under which `DROP_PUBLIC_ORIGIN` is reachable, comma separated. Browsers open one more connection per port, which speeds up uploads. Cloudflare (also with a tunnel) offers `2053,2083,2087,2096,8443` without any setup | |
| `DROP_CORS_ORIGINS` | Extra origins that may call the API, comma separated. The page origin has to be listed here or in `DROP_PUBLIC_ORIGIN` when `DROP_UPLOAD_BASE_URL` is used | |
| `DROP_UPLOAD_PARALLEL` | Parallel upload connections per visitor (1-16, at most 5 are used over HTTP/1.1; `DROP_UPLOAD_PORTS` raises this to at least one per port) | `6` |
| `DROP_PUBLIC_MAX_FILE` | Largest public upload, for example `20G` | unlimited |
| `DROP_PUBLIC_QUOTA` | Total storage for public uploads, for example `200G` | unlimited |
| `DROP_MIN_FREE` | Uploads are refused when less than this would stay free on the disk | `1G` |
| `DROP_TRUSTED_PROXIES` | Proxy addresses besides localhost whose `X-Forwarded-*` headers are trusted, comma separated | |
| `DROP_COOKIE_SECURE` | `1` or `0` to force the `Secure` cookie flag on or off | automatic |
| `DROP_ADMIN_PASSWORD` | Admin password, only used on the very first start | generated |

If the reverse proxy or `cloudflared` does not run on the same machine (for example in a Docker network), set `DROP_TRUSTED_PROXIES`. Otherwise all visitors share one rate limit.

---

### Download Routing

The admin dashboard includes a **Download routing** setting:

- Disabled: share downloads use the current JaffDrop origin, including an existing Cloudflare Tunnel.
- Enabled with a bare IP or hostname: JaffDrop generates `http://ADDRESS:8787` download links.
- Enabled with a full URL: JaffDrop uses that HTTP(S) origin as entered, for example `https://dl.example.com`.

Only file downloads use the configured origin. Share pages, previews, uploads, and the admin dashboard remain on the primary JaffDrop origin. Password-protected shares receive a short-lived signed download URL after successful authorization.

Expose direct downloads through HTTPS whenever possible. A bare HTTP address publishes the JaffDrop port directly and does not provide transport encryption.

---

## ⚙️ Deployment

### Systemd

1. Copy the service file:
   ```bash
   sudo cp jaffdrop.service /etc/systemd/system/
   ```
2. Reload and start:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now jaffdrop
   ```

### Reverse Proxy (Caddy)

```caddy
drop.jaffcloud.uk {
    reverse_proxy localhost:8787
}
```

---

## 🛡️ Security

- **Admin Auth**: Password is generated on first run and stored in `data/admin-password.txt`. Change it in the dashboard under **Settings**, which also signs out all other devices.
- **Forgotten Password**: Stop the service, run `node server.js --reset-password` and start it again. The new password is in `data/admin-password.txt`.
- **Rate Limits**: Logins, share passwords and guessing share links are limited per visitor.
- **Isolated Content**: Uploaded HTML, SVG and scripts are only shown as text or inside a sandbox and never run on the JaffDrop origin.
- **Data Integrity**: SHA-256 metadata for every file.
- **Hardened Headers**: Content Security Policy, `X-Content-Type-Options: nosniff`, cross-site request checks and timing-safe comparisons for auth.

---

## 🧪 Tests

```bash
npm test
```

---
Built with ❤️ by [Jaff](https://github.com/J4FF)
