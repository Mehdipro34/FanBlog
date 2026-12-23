# FanBlog

FanBlog is a lightweight, browser-first social feed prototype built with HTML, CSS, JavaScript and Gun.js.

## Run locally

Run a local static web server in this folder:

```bash
python -m http.server 8000
```

Open http://localhost:8000.

## Publish with GitHub Pages

1. Open **Settings → Pages** in this repository.
2. Under **Build and deployment**, select **Deploy from a branch**.
3. Select branch **main** and folder **/(root)**, then Save.
4. GitHub publishes the site at `https://mehdipro34.github.io/FanBlog/` after the first deployment.

## Configure relays and GIF search

Edit `CONFIG` at the top of `app.js`:

- `RELAYS`: Gun relay URLs. Public peers may become unavailable; test and replace them as needed.
- `TENOR_API_KEY`: optional Tenor key for GIF search. A browser-side key is public, so use a key restricted by the provider where possible.

## Important limitations

This is a prototype, not a production-ready service. Public relay operators control their own availability and limits. Browser-side quotas are best-effort and can be bypassed with multiple identities or modified clients. Expiration tombstones cannot guarantee erasure from disconnected devices or third-party copies. The UI limits each feed and DOM rendering, but that is not a global network bandwidth guarantee.