# @reincarn8/web

The Reincarn8 trace viewer: React, TypeScript and Vite, with React Router,
TanStack Query and Tailwind CSS.

## Develop

Start the server (`npm run dev` from the root, port 4000), then:

```bash
npm run dev:web        # from the root: Vite on http://localhost:5173
```

Vite proxies `/api`, `/v1` and `/health` to `http://127.0.0.1:4000` (set
`REINCARN8_DEV_API_URL` to point it elsewhere), so the page and the API
share an origin and no CORS setup is needed. The server's log has the link
that makes the first account: open it with `http://localhost:5173` in front
of `/create-account`.

```bash
npm test -w @reincarn8/web        # Vitest + Testing Library
npm run build -w @reincarn8/web   # production build in packages/web/dist
```

`npm start` from the root serves that build at http://localhost:4000. The
Playwright smoke test is in `e2e/`; the root README says how to run it.

| Path | Contents |
| --- | --- |
| `src/api/` | The API client (errors by kind: unauthorized, not found, network, another HTTP status, or a response that is not this API's JSON) and TanStack Query hooks |
| `src/connection/` | Who is signed in, or the API key saved in this browser; a 401 anywhere ends either |
| `src/pages/` | The trace list, the trace detail and the diff, Connect, plus the not-found and route-error pages |
| `src/pages/account/` | Before the runs: creating the owner's account, signing in, joining, a new password, and the first run |
| `src/pages/settings/` | API keys, people, and your account |
| `src/components/` | The span tree and waterfall, span panel, transcript view and JSON tree |
| `src/lib/` | Pure logic: formatting, waterfall maths, tree flattening, transcript parsing |
| `src/look/` | The colours, the fonts and the button styles, shared by the viewer and the demo |
| `public/theme.js` | Sets the light or dark theme before the first paint |

## Sessions and the API key

Somebody who signs in gets a session in a cookie that no script can read,
the viewer's included. The viewer asks `GET /api/session` who it is.

The Connect screen, for an API key without an account, checks the key with `GET /v1/traces?limit=1` and then
keeps it in this browser's `localStorage`, so a reload does not ask again.
**Disconnect** removes it, and so does any request the server answers with
401 (for example after the key is revoked). The theme button keeps its
choice there too, as `reincarn8-theme`.

Anything that runs in the page can read `localStorage`, and can call the
API as the person signed in. That is why two
rules are not negotiable here:

- **Every payload is rendered as text.** Agent inputs and outputs are
  untrusted: they can hold whatever a user or a model wrote. The UI never
  uses `dangerouslySetInnerHTML` and never renders Markdown or HTML from
  LLM output, so a payload like `<img src=x onerror=alert(1)>` shows up as
  those characters.
- **The key goes only in the `Authorization` header.** It is never put in
  a URL, a log line or an error message.

The server adds defence in depth when it serves the built UI: a
Content-Security-Policy that allows only same-origin scripts, styles and
connections, so injected markup could neither run nor send the key
elsewhere.
