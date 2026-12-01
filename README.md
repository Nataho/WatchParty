# Watch Party

A local watch party server. The host runs the server, movies live in `videos/`, and every browser
downloads its own copy into IndexedDB or streams from the server. Playback controls are shared, the
host can run a folder as a series playlist, seeks require a majority vote, and the admin page manages
the movie library on disk.

## Requirements

- Windows laptop for the `.bat` launcher, or an Android phone running HomeDroid. The server is plain
  Node, so it also runs in Termux or any normal Linux environment.
- Node.js 18 or newer: <https://nodejs.org>
- Chrome or Edge. The cache and player are tuned for Chromium browsers.
- Viewers on the same LAN, or on a ZeroTier/Tailscale network. No public internet exposure is required.

## Quick start

1. Put MP4 files into the `videos` folder, or use **Add movie** in the app.
2. Double-click `start.bat`.
   - The first run installs dependencies.
   - The server opens `http://localhost:3210`.
   - Windows Firewall may ask for permission. Allow Node on **Private** networks.
3. Choose **Host a party**, pick a movie, and share the invite link.
4. Guests open the link, enter a name, and choose download or stream.
5. Anyone can press play or pause. Dragging the timeline starts a skip vote. The host can move to the next or previous episode in the folder.

For HomeDroid, see [HomeDroid (phone as server)](#homedroid-phone-as-server).

## Admin (`/admin`)

Open `http://localhost:3210/admin` (or the same path on your LAN/ZeroTier address).

- Default login: **`admin` / `admin123`**.
- The password is stored as a scrypt hash in `config.json` in the data folder (`data/` by default),
  not in the repository.
- Change it from the admin topbar or the default-password banner. The login is rate-limited.
- The admin page manages only the contents of `videos/`:
  - Create, rename, move, copy, and delete folders.
  - Rename, move, copy, and delete files.
  - Upload movies into the current folder.
  - See disk space and which videos are in use by an active party.
- Moving, renaming, or deleting a video that an active party is using is blocked.
- The default password is convenient on a private network, but change it before exposing the server
  to a Funnel or the public internet.

## Folders, series, and seasons

`videos/` is a tree. This works:

```text
videos/
  Series Name/
    Season 1/
      Episode 01.mp4
      Episode 02.mp4
    Season 2/
      Episode 01.mp4
  A standalone movie.mp4
```

- Create the series/season folders in `/admin`.
- The host screen browses the same tree with a breadcrumb.
- The upload dialog lets you choose any existing folder.
- Moving or renaming a file keeps its content-based ID, so viewers' cached copies and resume points
  still match. Copies share the same cache entry.
- Empty folders are kept, so you can create a season before uploading into it.

## Series playlist

Picking an episode in a folder creates a playlist from every video in that same folder.

- Episodes are sorted naturally, so `Episode 2` comes before `Episode 10`.
- The selected episode is the queue start.
- **Previous** and **Next** are host-only. Guests see the current position in the playlist and the
  next episode.
- The playlist stays inside the folder, so each season is its own queue. It does not automatically
  cross into another season folder.
- A movie at the root of `videos/` is a one-item playlist. This avoids queueing unrelated standalone
  movies together.
- When a playing episode ends, the host automatically advances to the next episode. The next episode
  loads on each viewer using their existing download or stream choice, then starts when the host is
  ready. If the party was paused, Next switches episodes and stays paused.
- Previous/Next saves the resume point of the episode being left, 10 seconds before the current
  position. Returning to it later starts from that saved point. Episodes that played to the end reset
  to the beginning.
- The playlist lives in server memory for that party only. It is not persisted across a server
  restart.

## Uploads

- **Add movie** is available on the host screen and in the party sidebar.
- Choose a destination folder and one or more MP4/M4V/WebM files.
- Uploads are chunked at 2 MB and can resume after a dropped connection or page reload.
- Progress, speed, and cancel are shown; uploads are written to `data/uploads/` first and moved into
  `videos/` only when complete.
- Files up to 8 GB are accepted, but playback is reliable only under roughly 2 GB. Larger files may
  upload successfully and then fail to play.
- Uploads add to the library for a future party; they do not change the movie in the current party.
- Uploads are **open to anyone who can reach the server**. Keep the server on ZeroTier/LAN, or add
  authentication before exposing it publicly.
- If a file with the same name exists, a numbered name is chosen instead of overwriting.

## Shared playback

- The server is authoritative for play and pause. The host does not have exclusive playback controls.
- Any participant can play or pause. The host's player applies a guest's pause, and vice versa.
- The host owns the playlist and can end the party.
- The host's heartbeat reports the position; the server broadcasts a heartbeat every second so every
  client can correct drift.
- If the host's browser disconnects, the room pauses for 10 seconds. The original host can reclaim it
  with the same key. If it does not return, the host role is handed to another viewer.

## Seek vote

Dragging the progress bar prompts:

> Go to 0:00? This starts a vote to skip.

- Confirming starts a 20-second vote. The initiator's Yes is counted automatically.
- Every eligible participant chooses **Yes**, **No**, or **Skip (no vote)**.
- **Yes > No passes.** Skip is an abstention and does not count. A tie fails.
- If it passes, the server seeks everyone to the target. If it fails, playback stays where it was.
- The vote ends early when every eligible participant has voted.
- Late joiners see the vote but cannot vote. Disconnecting voters are removed.
- The host has no veto and votes like everyone else.
- If the party ends, an active vote is discarded.

## Host handoff

When the host's connection drops:

1. Playback pauses at the current position and the room waits 10 seconds.
2. If the host reconnects with its key, it keeps hosting and the room resumes where it paused.
3. If the host does not return, the server promotes another connected guest.
4. A guest marked **Ready** is preferred. Among ready guests, the choice is random. If none are
   ready, the guest with the most download/buffer progress is chosen. If no guests remain, the party
   ends and saves the resume point.
5. The new host gets a fresh host key, the same party code, current episode, playlist, and paused
   position. The browser stores the key for refresh recovery.
6. Everyone else sees who the new host is. The old host key is retired. If the old host comes back,
   it joins as a normal guest instead of ending or hijacking the room.
7. The new host sees **You are hosting now** and a paused player. Pressing **Play** resumes the room
   for everyone from the handoff position.

The handoff keeps the party alive when a host tab closes, sleeps, or loses its connection. It cannot
save the party if the server machine itself goes offline. In that case there is no server left to
promote anyone, so run the server on the phone/Termux if the laptop may leave. The playlist and
current position are not persisted across a server restart.

## Download or stream

When a movie is not already cached, each viewer chooses how to watch it:

- **Download everything** — wait for the full copy, stored in IndexedDB. Smoothest playback and
  available for future parties.
- **Stream now** — the app downloads the first 50 MB into the browser's HTTP cache, then plays the
  server's video directly over HTTP Range. The rest loads as you watch; nothing is saved in the app's
  IndexedDB cache. Seeks fetch the target range from the server. For a late joiner, the 50 MB head
  start is fetched from the current party position instead of the beginning.

The choice is per viewer, not per party. Guests can stream while the host downloads. The host should
usually download first for the most stable party clock. Cached movies skip the choice and play
locally.

The 50 MB head start is a real download, not just the browser's normal media buffer. The overlay
shows the downloaded bytes and a **Download instead** option. The native player can use the head
start from the browser's HTTP cache as it plays. A stream that stops after starting shows a buffering
overlay and resumes automatically. If the stream fails before it is ready, the player offers
**Download instead**.

The participant list shows **Buffering X%** for streamers, **Downloading X%** for downloaders, and
**Ready** when playback can start. Streaming requires the server to stay reachable for the whole
movie; downloading does not.

## Video format

- MP4 with H.264 video and AAC audio is the safe choice.
- Chrome/Edge can also play WebM. Uploads accept `.mp4`, `.m4v`, and `.webm`.
- MKV, HEVC, AC3, and DTS often will not play. Convert to MP4 H.264/AAC if the player reports
  "This file will not play".
- Keep individual movies under roughly 2 GB for reliable playback.

## How it works

- The server recursively scans `videos/`, fingerprints each file from its size and first/last 1 MB,
  and streams it with HTTP Range support.
- In download mode, each browser downloads the movie in 8 MB chunks into IndexedDB and resumes
  missing chunks. Playback uses a local Blob URL, so it does not depend on the network.
- In stream mode, the app fetches the first 50 MB through HTTP Range into the browser's HTTP cache,
  then the native video element keeps streaming the file from the server.
- Play/pause and the vote result are server-authoritative. The host's local player is the position
  clock, but it applies controls from the server like every other client.
- The playlist is the selected video's folder, sorted numerically and kept in the party state.
- When the host disconnects, the room waits 10 seconds, then promotes a ready guest or ends if no
  guest is available. A promoted host receives a new key and continues with the existing playlist.
- If the party ends because the host left and nobody could take over, the resume point is saved
  10 seconds before the last known position. **End party** saves the exact position.
- Resume points live in `state.json` in the data folder, keyed by the movie fingerprint.

## Port and network

- The default port is **3210**. Override it with `set PORT=4000` before `node server.js`, or
  `PORT=4000 npm start`.
- The startup log prints local, LAN, ZeroTier, Tailscale, and admin URLs.
- The invite link uses the address in your browser:
  - If you open the app at `http://localhost:3210`, it uses the preferred LAN address.
  - For ZeroTier guests, open the app at `http://<zerotier-ip>:3210` before creating the party, or
    send the ZeroTier URL manually. Otherwise guests receive the Wi-Fi address, which may not be
    reachable for them.
  - Guests on the same Wi-Fi should use the `192.168.x.x` link.
- Set `WATCHPARTY_PUBLIC_URL` when the host opens the app locally but invite links should use a
  public tunnel or reverse-proxy URL.
- For remote friends, use ZeroTier or Tailscale on both sides. Tailscale Funnel is public and
  bandwidth-limited; it is not suitable for multi-GB video.
- On the first LAN run, allow Node through Windows Firewall on Private networks.

## Subpath hosting and reverse proxies

The app runs at `/` by default. It can also live under a path such as `/watchparty` on a shared
hostname, alongside other services.

When the proxy **strips** the prefix before forwarding, no base-path setting is required. The app
derives the base path from the browser URL. Tailscale Serve/Funnel, Caddy's `handle_path`, and nginx
with a trailing slash on `proxy_pass` all work this way.

Tailscale Serve/Funnel example:

```sh
tailscale funnel --bg --set-path=/watchparty 3210
```

Caddy:

```caddy
handle_path /watchparty* {
    reverse_proxy 127.0.0.1:3210
}
```

Nginx:

```nginx
location = /watchparty {
    return 301 /watchparty/;
}

location /watchparty/ {
    proxy_pass http://127.0.0.1:3210/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_request_buffering off;
}
```

If the proxy **preserves** the prefix instead of stripping it, set:

```sh
WATCHPARTY_BASE_PATH=/watchparty
```

That also enables path-scoped admin cookies and server-side prefix normalization. The server then
accepts both `/watchparty/api/...` and `/api/...`.

`WATCHPARTY_PUBLIC_URL` is optional. Set it to the full URL users will open:

```sh
WATCHPARTY_PUBLIC_URL=https://host.example.com/watchparty
```

It is used for invite links and, when the base path is not set, for the admin cookie path. It may be
set on its own with a stripping proxy.

The proxy must forward WebSocket upgrades. For video streaming, do not enable response buffering or
caching in front of `/api/`. The app scopes the admin cookie to the base path when one is configured
or inferred from the public URL.

## Cache

- Movies are cached in IndexedDB, not the HTTP cache.
- Streaming does not create a persistent cache entry; use **Download everything** if you want the
  movie saved for next time.
- The home screen lists cached movies and can delete them.
- On plain HTTP LAN/ZeroTier, `navigator.storage.persist()` may be unavailable. Chrome can evict
  best-effort storage under disk pressure. Keep some free space.
- A 2 GB movie uses 2 GB on every viewer's disk.

## HomeDroid (phone as server)

HomeDroid can deploy this repository directly and supervise the Node process. Deployments replace
the app folder on each update, so `start.sh` keeps movies and app data in sibling folders outside it.

1. In HomeDroid, open **Deployments → New deployment → From Git**.
2. Use:
   - Name: `WatchParty`
   - Port: `3210`
   - Repository: `https://github.com/Nataho/WatchParty.git`
   - Branch: `master`
   - Runtime: **Node.js** (`auto` also detects `package.json`)
   - Build command: leave empty
   - Start command: `sh start.sh`
3. Create the deployment and wait for the build to finish.
4. Open `http://<phone-ip>:3210`.

With the default deployment name, `start.sh` uses:

- `/srv/watchparty-media` for the movie library
- `/srv/watchparty-data` for admin config, resume points, uploads, and the library cache

These are siblings of `/srv/watchparty`. HomeDroid deletes and replaces the app folder on redeploy,
but not those sibling folders, so a code update does not erase your movies or resume points. The
exact paths are printed in the deployment log and by the server at startup.

- Put MP4s in the media folder, or use the app's **/admin** upload page at `http://<phone-ip>:3210/admin`.
- Override the locations with `WATCHPARTY_VIDEOS_DIR` and `WATCHPARTY_DATA_DIR` in the deployment's
  environment. Use absolute paths.
- To serve it under a path, point Tailscale Serve/Funnel, Caddy, or another stripping proxy at it.
  The app derives `/watchparty` from the browser URL, so no deployment environment is required.
  Add `WATCHPARTY_PUBLIC_URL` if invite links should always use the public address, or
  `WATCHPARTY_BASE_PATH` if the proxy preserves the prefix. HomeDroid's own Tailscale Funnel switch
  publishes the dashboard on `8800`, not this app; use the Tailscale CLI in Alpine or a Cloudflare
  Tunnel for a public route.
- If you rename the deployment, set those environment variables to keep using the old folders.
- Deleting the deployment removes its app folder but leaves the sibling media and data folders.
- No wake lock is needed; HomeDroid's supervisor keeps the deployment running.
- The Windows launcher still uses the repository's `videos/` and `data/` folders when those
  environment variables are unset.

## Termux (alternative phone server)

Copy the project folder to the phone, install Termux from F-Droid, then:

```sh
pkg update
pkg install nodejs
cd ~/watchparty
bash start-termux.sh
```

- Keep the phone charging and disable battery optimization for Termux.
- The script takes a Termux wake lock so Android does not sleep the server mid-movie.
- Put MP4s in `videos/`. Run `termux-setup-storage` if you want to read files from shared storage.
- The laptop can be the host player; it downloads the movie from the phone like any guest.

## Security

- The admin password is hashed, sessions are HttpOnly cookies, and logins are rate-limited.
- The default `admin123` is public in this README. Change it.
- Uploads are unauthenticated by design for a private network. Do not expose the app to the public
  internet without adding access control.
- HTTP on a LAN is not encrypted. ZeroTier/Tailscale encrypt the link. Use HTTPS if you expose it.
- The admin page and the video library API are reachable by anyone on the network unless you add
  network-level restrictions.

## Troubleshooting

- **Port already in use**: another service is on 3210. Start with a different port:

  ```bat
  set PORT=4000
  node server.js
  ```

- **Guests cannot connect**: check the LAN/ZeroTier URL, Windows Firewall, router client isolation,
  and that all devices are on the same network.
- **File will not play**: convert it to MP4 with H.264 video and AAC audio.
- **Upload fails**: check free disk space and the file name (Windows disallows `< > : " | ? *`).
- **Download fails**: check free disk space, remove old cached movies, and try again.
- **Resume point is 10 seconds early**: intentional when a party ends because the host left and no
  guest could take over. **End party** saves the exact position.
- **A guest has no sound**: Chrome may block autoplay until a click. The guest can press
  **Join playback** on the video.
- **Blank page or missing assets under `/watchparty`**: if the proxy preserves the prefix, set
  `WATCHPARTY_BASE_PATH=/watchparty` and restart. If it strips the prefix, hard-refresh first; the
  app should derive the path from the browser URL.
- **Party joins fail behind a reverse proxy**: forward WebSocket upgrades (`Upgrade` and
  `Connection` headers), and make sure the proxy either strips the prefix or `WATCHPARTY_BASE_PATH`
  matches the public path.
- **Admin login fails**: default is `admin` / `admin123`. If it was changed and forgotten, stop the
  server, delete `config.json` from the data folder, and restart to restore the default.

## Project layout

```text
server.js                 HTTP + WebSocket server
lib/admin-auth.js         admin config, password hashing, sessions
lib/files.js              admin folder/file operations
lib/library.js            recursive scan and fingerprints
lib/party-hub.js          parties, playlist, votes, host handoff
lib/paths.js              path validation and safe resolution
lib/resume.js             data/state.json persistence
lib/uploads.js            chunked uploads
lib/disk.js               disk-space helper
public/                   watch party UI
public/admin.html         admin page
public/js/admin.js        admin UI
public/js/base.js         base-path URL helpers
public/js/upload.js       resumable uploader
public/js/upload-ui.js    upload dialog
public/js/vote-ui.js      seek vote dialog
videos/                   movie library (gitignored)
data/                     config, state, uploads (gitignored)
start.bat                 Windows launcher
start.sh                  HomeDroid/Linux launcher with persistent folders
start-termux.sh           Termux launcher
```

## Not in v1

- Chat
- Cross-season or whole-series playlists (the playlist stops at the selected folder)
- Persisting the playlist and current index across a server restart
- Pre-downloading the next episode before the current one ends
- Waiting for every guest to be ready before an auto-advanced episode starts
- Choosing a specific successor instead of random promotion
- Subtitle files
- Pure peer-to-peer transfer with a TURN relay
