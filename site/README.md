# everlit.drk1rd.com

The project site: one static page, no framework and no web fonts.

- `index.html`, `style.css`, `favicon.svg`, `assets/`: the page.
- `build.mjs`: copies the page into `dist/` and adds `scripts/install.sh`, which the page's install command fetches from `https://everlit.drk1rd.com/install.sh`.
- `_headers`: security headers, and `install.sh` served as plain text.

## Cloudflare Pages

- Framework preset: None
- Build command: `node site/build.mjs`
- Build output directory: `site/dist`
- Root directory: the repository root
- Custom domain: `everlit.drk1rd.com`

Preview locally: `node site/build.mjs && npx serve site/dist` (or any static server).

The screenshots in `assets/` come from `pnpm screenshots` (docs/screenshots), resized for the web.
