# xterm-web

Authenticated, multi-tab browser terminal for this instance using **xterm.js**, **node-pty**, and **WebSockets**.

## Features

- Real PTY shell (`/bin/bash -l`) with full 256-color/truecolor, resize, Vim/htop/tmux support
- Multiple terminal tabs (`+`, `Ctrl+Shift+T`, `Alt+1..9`, double-click tab to rename, `×` to close)
- Scrollback replay on browser refresh or temporary disconnect (128 KB buffer per session)
- Built-in password auth (random password auto-generated in `.env` with `0600` permissions), `HttpOnly; SameSite=Strict` session cookie, WebSocket origin validation, and login rate limiting
- Local vendor assets served from `node_modules` (no external CDN dependency)

## Configuration (`.env`)

Created automatically on first run (mode `0600`):

- `TERM_PASSWORD` — password required on the login screen
- `HOST` — bind address (default `127.0.0.1`)
- `PORT` — port (default `7681`)
- `TERM_SHELL` — optional shell override (default `$SHELL` or `/bin/bash`)
- `TERM_CWD` — optional starting directory (default `$HOME`)

## Start

```bash
./start.sh
```

## Connect Safely via SSH Tunnel

From your local machine:

```bash
ssh -L 7681:127.0.0.1:7681 ubuntu@<your-instance-ip>
```

Then open <http://localhost:7681> in your browser and sign in with `TERM_PASSWORD` from `.env`.

## Optional: Expose Behind Nginx + HTTPS (e.g. Cloudflare)

Never expose this server over plain HTTP to the public internet. Example Nginx server block for a TLS-terminated subdomain:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name term.resrve.xyz;

    location / {
        proxy_pass http://127.0.0.1:7681;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```
