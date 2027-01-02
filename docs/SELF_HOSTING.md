# Self-hosting

Reincarn8 runs as one container, holding both the API and the web UI, next to a PostgreSQL database.

| | Image or file |
| --- | --- |
| Server image | `ghcr.io/harshdeepsingh888-ps/reincarn8-server`, for x86-64 and ARM, or built from the [`Dockerfile`](../Dockerfile) |
| Base | `node:22-slim` |
| User | `node` (non-root) |
| Port | 4000 |
| Health check | Built in: `/healthz` |
| Database | PostgreSQL 16, which [`docker-compose.full.yml`](../docker-compose.full.yml) runs beside the server |

## Quick start

You need Docker with Compose v2. Run these from a checkout of this repository. To run the published image instead, see
[Without a clone](#without-a-clone-the-published-image); without Docker, see [Without Docker](#without-docker).

1. Choose a database password before the first start. The database keeps it.

   ```bash
   # bash
   export POSTGRES_PASSWORD='choose-a-long-random-password'
   ```

   ```powershell
   # PowerShell
   $env:POSTGRES_PASSWORD = "choose-a-long-random-password"
   ```

2. Build and start the stack:

   ```bash
   docker compose -f docker-compose.full.yml up -d --build --wait
   ```

   `--wait` returns once the database and the server pass their health checks.

3. Make your account. The link is in the server's log:

   ```bash
   docker compose -f docker-compose.full.yml logs server
   ```

   The first start prints these lines:

   ```text
   Reincarn8: your first API key (shown once, save it now): at_...
   Open the UI already connected: http://localhost:4000/connect#key=at_...
   Create your account on this server: http://localhost:4000/create-account#...
   (It works once, for 7 days. If you open Reincarn8 at another address, put that address in front of /create-account.)
   ```

   Open the link after `Create your account on this server`, and choose a name, an email and a password. You now own the server, and the next page shows an API key and the lines to add to your agent. Without an agent at hand, press **Load sample runs** there: four runs to look around in, which **Delete the samples** removes again. If you set `REINCARN8_PORT`, use that port in the link.

Point the SDK at the server with `REINCARN8_BASE_URL=http://127.0.0.1:4000` and `REINCARN8_API_KEY`. [Accounts](#accounts) has the rest: inviting others, and what to do when a password is forgotten.

The first line's API key works too, for a script or a CI job with nobody to sign in. The link under it opens the viewer with that key and no account.

What happens on start:
- The server applies any pending migrations (`MIGRATE_ON_START=1`) before it listens.
- If they fail, it exits without starting, and Compose restarts it.
- Once it listens, if the database has never had an API key (none, not even a revoked one), it makes one for the project `default` and prints it. Servers starting at once against one database make one key between them. Restarts print nothing, so a lost key is not shown again: make another in the viewer's **Settings**, or with `docker compose -f docker-compose.full.yml exec server npm run keys:create -- --project <name>` (without Docker, `npm run keys:create -- --project <name>` in the clone).
- If nobody has made the owner's account yet, it prints the link that makes it. Each start prints one more until somebody does, and the ones before keep working for their 7 days. Making the account ends them all.
- That key stays in the container's log (`docker compose logs`) for as long as the log is kept. On a shared machine, or wherever others can read your logs, replace it: make another key under **API keys** in the viewer, move your clients to it, then revoke the first key (see [Revoking a key](#revoking-a-key)).
- Whoever uses the account's link first owns the server, so make your account soon after the first start.

`npm run self-host:smoke` runs the whole path, the same as CI does:
1. builds and starts the stack;
2. checks `/healthz`;
3. creates a key;
4. ingests `examples/trace.json`;
5. reads the trace back;
6. checks that `GET /` serves the web UI;
7. revokes the key with `keys:revoke`, and checks that it then gets a 401;
8. removes the stack and its volume.

## Without a clone: the published image

You need Docker with Compose v2, and one file, [`docker-compose.image.yml`](../docker-compose.image.yml). It runs the
same stack as above, with the server's image from GitHub's container registry instead of a build.

1. In an empty folder, download the file:

   ```bash
   # bash
   curl -fsSLO https://raw.githubusercontent.com/harshdeepsingh888-ps/reincarn8/master/docker-compose.image.yml
   ```

   ```powershell
   # Windows PowerShell, where curl is another command
   curl.exe -fsSLO https://raw.githubusercontent.com/harshdeepsingh888-ps/reincarn8/master/docker-compose.image.yml
   ```

2. Choose a database password, as in step 1 of the [quick start](#quick-start), then start the stack:

   ```bash
   docker compose -f docker-compose.image.yml up -d --wait
   ```

3. Make your account, as in step 3 of the [quick start](#quick-start). Its link is in the server's log:

   ```bash
   docker compose -f docker-compose.image.yml logs server
   ```

Everything else on this page works the same: in its `docker compose` commands, use `docker-compose.image.yml` in place
of `docker-compose.full.yml`. Both files name the same stack and database, so you can move from one to the other and
keep your runs.

`REINCARN8_IMAGE_TAG`, in the shell or an `.env` file next to the compose file, picks the version:

| Tag | What it is |
| --- | --- |
| `edge` | The latest commit on `master` |
| `sha-<commit>` | One commit on `master`, by the first 7 characters of its hash |
| `latest` | The latest release |
| `0.6.0`, `0.6` | One release, or the latest one of its line |

## Without Docker

Run the server from a clone of this repository, with Node.js `^20.19.0 || >=22.12.0`, against a PostgreSQL 16
you already run:

1. Create an empty database (`createdb reincarn8`), or use any empty database.
2. Set `DATABASE_URL` to it, in the environment or in the repository's `.env` (copy `.env.example`).
3. Build, then start with the migrations applied first (or run `npm run db:migrate`, then plain `npm start`):

   ```bash
   npm install
   npm run build
   MIGRATE_ON_START=1 npm start
   ```

   In PowerShell:

   ```powershell
   $env:MIGRATE_ON_START = "1"
   npm start
   ```

The server listens on `127.0.0.1:4000` (set `HOST` and `PORT` to change it), serves the built UI, and prints the
first API key and the account's link as above. Run it under a process manager (systemd, pm2, a service) to restart it.

## Accounts

People sign in to the viewer with an email and a password, or [with GitHub or Google](#signing-in-with-github-or-google) if you set that up. Agents send their runs with an API key, and need no account.

The first account, made with the link in the server's log, is the owner's. There is one owner; everyone else is a member.

| | Owner | Member |
| --- | --- | --- |
| See, search, replay and compare the runs of every project | yes | yes |
| Make projects and API keys | yes | yes |
| [Share a run](#sharing-a-run), and stop sharing it | yes | yes |
| Revoke API keys | every key | the keys they made |
| Invite and remove people, and make a reset link for a member | yes | no |
| Delete runs | yes | sample runs only |
| Add and delete alerts | yes | no |

**Everyone with an account can see every project on the server.** To keep runs from some people, give them a server of their own, or an API key of one project instead of an account.

In the viewer's menu, below the runs:

- **API keys** lists the keys of the project chosen at the top of the menu: who made each, and when it was last used. Give each place that records its own key, so you can revoke one without stopping the rest. You can copy a key once, when it is made; it is on your screen only if you press **Show**.
- **People**, for the owner, makes an invite: a link you send yourself, since the server sends no email. It works once, for 7 days, and can be cancelled until then.
- **Usage** shows what each project recorded this month and what it keeps, and [downloads every run](#moving-runs-to-another-server) in one file. The owner also deletes a project's runs there. See [Limits for a workspace](#limits-for-a-workspace).
- **Alerts** [writes in Slack or Discord](#alerts) when runs fail or cost too much.
- **Shared runs** lists every run that [anyone with a link](#sharing-a-run) can read, and stops a link.
- **Your account**, under your name, changes your name, email and password, and signs you out everywhere.

Links have the address you opened the viewer at. One made at `localhost` works on that computer only, so open the viewer at the address others will use before you invite them (see [Behind a reverse proxy](#behind-a-reverse-proxy)).

### Sharing a run

**Share**, on a run's page, makes a link that shows the run to anyone who has it, without an account: in a bug report, or to a colleague outside your team.

- **It shows** that run as it is recorded, with every prompt, answer, tool call and error in it. Check first that it holds no secrets, or keep them out of what is recorded with [`mask`](../packages/sdk/README.md#mask). It shows no other run, and nobody can change or delete anything with it. For a replay it says that it is one, but not of which run.
- **It works** until someone in the workspace stops it, on the run's page or under **Shared runs**, or until the run is deleted, by hand or by [retention](#retention). Sharing the run again makes a new link.
- **In a chat** such as Slack, what shows below the link says that it is a run in Reincarn8. It is the same for every link, and names neither the run nor who shared it.
- **Its address** ends in 128 random bits, so nobody can guess it, and the server asks search engines to leave it out. Whoever gets the link can pass it on.
- **A workspace** can share 200 runs at a time.

**A forgotten password.** For a member, the owner presses **Reset link** in **People** and sends the link, which works once, for an hour. For the owner, make the link on the server:

```bash
docker compose -f docker-compose.full.yml exec server npm run users:reset -- --email you@example.com
```

Without Docker, run `npm run users:reset -- --email you@example.com` in the clone. A new password signs every other browser of the account out.

**Removing someone** signs them out at once. The keys they made keep working, since agents may be using them, and whoever has one can still read and send runs. If they made any, the question before you remove them has a box that revokes those keys too. You can also revoke them later in **API keys**.

**How it is kept.** Passwords are stored as salted scrypt hashes, and sessions and links as SHA-256 hashes. A browser stays signed in for 30 days. Its session is in a cookie that scripts can't read and other sites can't send.

**Without an account**, an API key still opens the viewer: on the sign-in page choose **Open its runs without an account**, or use the link under the first key. It shows that key's project: its traces, trends and tests.

### Alerts

An alert writes in Slack or Discord when a project's runs fail, are [scored bad](SCORES.md) or cost too much, with a link to one of the runs. The owner of a workspace adds and deletes them under **Alerts**; everyone in it sees them.

- **It waits for** a number of runs that failed, a share of the runs that failed, a number of runs scored bad, or a cost, within an hour or a day: of every agent, or of the one you choose. A share counts once there are 10 runs. A bad run counts when somebody, or a check, first says so, however long ago it ran. Replays are left out.
- **It writes** within about a minute or two after the runs, or their scores, come in, and at most once an hour, or once a day.
- **Its address** is an "incoming webhook". In Slack, make an app at <https://api.slack.com/apps>, turn on **Incoming Webhooks** and choose **Add New Webhook to Workspace**. In Discord, open **Edit Channel**, **Integrations**, **Webhooks**, and copy the URL of a new one. Whoever has the address can write there. The server keeps it in the database, so it is in your backups, and never shows it again.
- **A first message** goes there when you add the alert, which is made only if that works. If a later message does not get there, the list says why.
- **A workspace** can have 20 alerts.

The server sends to the addresses of Slack and Discord and to nowhere else, so nobody with an account can make it send requests inside your network. For another chat that takes `{"text": "…"}`, as Slack does, such as Mattermost, add its origin to `REINCARN8_ALERT_ORIGINS`.

### Signing in with GitHub or Google

For a server that several teams share, people can sign in with GitHub, with Google, or with whichever of the two they like, in place of a password. Everyone who signs up gets a workspace of their own, with its own projects, keys and people, and nobody sees a workspace they are not in.

Choose this before anyone has an account. With one of them set up, accounts with a password can't sign in, and nothing turns one into the other.

**With GitHub**

1. On GitHub, open **Settings**, **Developer settings**, **OAuth Apps**, and make a new app. Its **Homepage URL** is the address people open, such as `https://reincarn8.example.com`. Its **Authorization callback URL** is the same address followed by `/api/github/callback`.
2. Make a client secret for it.
3. Give the server these three, and restart it:

   ```bash
   REINCARN8_PUBLIC_URL=https://reincarn8.example.com
   REINCARN8_GITHUB_CLIENT_ID=<the app's client ID>
   REINCARN8_GITHUB_CLIENT_SECRET=<its client secret>
   ```

**With Google**

1. In the [Google Cloud console](https://console.cloud.google.com/auth/overview), make a project, and under **Google Auth Platform** say what people see when Google asks them: the app's name and an email address for questions, which everyone who signs in can read. The audience is **External**.
2. Under **Clients**, make a client of the type **Web application**. Its **Authorized redirect URI** is the address people open followed by `/api/google/callback`. Copy its ID, which ends with `.apps.googleusercontent.com`, and its secret, which Google shows only now.
3. Under **Audience**, publish the app. Until then it is in testing, for people you list there.
4. Give the server these three, and restart it. `REINCARN8_PUBLIC_URL` is the same one as for GitHub, if you have both:

   ```bash
   REINCARN8_PUBLIC_URL=https://reincarn8.example.com
   REINCARN8_GOOGLE_CLIENT_ID=<the client's ID>
   REINCARN8_GOOGLE_CLIENT_SECRET=<its secret>
   ```

The address has to begin with `https://`, unless it is `localhost`. If a setting is missing or wrong, the server says which and doesn't start. Once it runs, its log has the callback address that GitHub or Google has to know.

**With both**, each person uses the one they made their account with, and can connect the other under **Your account**. The same email address at both is not enough: whoever comes with the other one is told which of the two their account has. So if you take one away later, people who have not connected the one that stays can't sign in.

**Who can sign up.** Anyone with an account at GitHub or Google, whichever you set up, who can reach the server. With `REINCARN8_SIGN_UP=invited`, only someone with an invite can. Make your own account before you set that, since a server without accounts has nobody to send an invite.

**Your terms and privacy policy.** If strangers can sign up, tell them what you keep and for how long. Put both on a page of your own, and set `REINCARN8_TERMS_URL` and `REINCARN8_PRIVACY_URL` to their addresses. The pages where people sign in and join then link to them. You can set either one alone.

**What GitHub and Google tell the server**, each time you sign in: your id there, your name and your verified email address, and GitHub your username. The server asks for no access to code, mail or anything else, and doesn't keep their tokens.

**Workspaces.** **Settings**, in the menu, renames the one you own, makes another and deletes it, with every project, run and key in it. Someone invited joins one workspace as a member. **Your account** deletes your account, with the workspaces you own, for everyone in them. What you made in others' workspaces stays with them.

`npm run users:reset` and reset links are for passwords, so there are none here.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none (required) | PostgreSQL connection string. Percent-encode special characters in the password, such as `@ : / ?`. The server turns JIT off for its own connections (`SET jit = off` on each new one): its queries are short, and compiling them costs more than it saves. A connection where that fails, behind a pooler that refuses it say, still works with the database's default |
| `PORT` | `4000` | The port the server listens on: inside the container with Docker (the compose file publishes it as `REINCARN8_PORT`), or on this machine without it |
| `HOST` | `0.0.0.0` in the image; `127.0.0.1` when run from source | The address the server listens on. Inside a container it has to be `0.0.0.0`; the compose file then publishes the port on `127.0.0.1` only. **Outside a container, `0.0.0.0` exposes the server to your network**, over plain HTTP |
| `MIGRATE_ON_START` | unset | `1` applies pending migrations before listening, and refuses to start if they fail. Migrations hold an advisory lock, so several replicas starting at once are safe |
| `INGEST_MAX_BODY_BYTES` | `5242880` (5 MiB) | The largest `POST /v1/spans` and `POST /otlp/v1/traces` body, measured after decompression |
| `REINCARN8_UI_DIR` | the built UI in the image | Serve the web UI from another folder |
| `REINCARN8_ESTIMATE_COSTS` | `true` | `false` stops estimating the cost of LLM calls that report none. See [COSTS.md](COSTS.md) |
| `REINCARN8_PRICES_FILE` | unset | A JSON file of your own prices, laid over the built-in list prices. Checked at startup. See [COSTS.md](COSTS.md#your-own-prices) |
| `REINCARN8_FIRST_KEY` | `on` | `off` stops the server making and printing a first API key when the database has none. See [Quick start](#quick-start) |
| `REINCARN8_RETENTION_DAYS` | unset (keep forever) | Delete traces, with their spans, that started more than this many days ago, and test runs as old. Checked hourly. `0` or unset keeps everything. See [Retention](#retention) |
| `REINCARN8_WORKSPACE_STEPS_PER_MONTH` | unset (no limit) | The most steps (spans) a workspace records in a calendar month. See [Limits for a workspace](#limits-for-a-workspace) |
| `REINCARN8_WORKSPACE_STORAGE_MB` | unset (no limit) | The most a workspace keeps at a time, in MB of 1,000,000 bytes |
| `REINCARN8_STORAGE_MB` | unset (no limit) | The most all workspaces keep together, counted the same way. See [Limits for a workspace](#limits-for-a-workspace) |
| `REINCARN8_RATE_LIMIT` | `on` | `off` turns every rate limit off. See [Rate limits](#rate-limits) |
| `REINCARN8_INGEST_RATE_LIMIT` | `1200` | Span exports a minute per API key, `POST /v1/spans` and `POST /otlp/v1/traces` together. See [Rate limits](#rate-limits) |
| `REINCARN8_TRUST_PROXY` | `off` | The number of reverse proxies in front of the server, such as `1`. The server then takes a client's address from `X-Forwarded-For`, as the last of them wrote it. Without it, `X-Forwarded-For` counts for nothing. See [Behind a reverse proxy](#behind-a-reverse-proxy) |
| `REINCARN8_GITHUB_CLIENT_ID` | unset | A GitHub OAuth app's client ID. With its secret and `REINCARN8_PUBLIC_URL`, people sign in with GitHub in place of a password. See [Signing in with GitHub or Google](#signing-in-with-github-or-google) |
| `REINCARN8_GITHUB_CLIENT_SECRET` | unset | The same app's client secret |
| `REINCARN8_GOOGLE_CLIENT_ID` | unset | The ID of an OAuth client at Google, for signing in with Google: beside GitHub, or alone. It too needs its secret and `REINCARN8_PUBLIC_URL` |
| `REINCARN8_GOOGLE_CLIENT_SECRET` | unset | The same client's secret |
| `REINCARN8_PUBLIC_URL` | unset | The address people open the server at, such as `https://reincarn8.example.com`, without a path. For signing in with GitHub or Google |
| `REINCARN8_SIGN_UP` | `open` | `invited` lets only someone with an invite make an account with GitHub or Google |
| `REINCARN8_TERMS_URL` | unset | The address of your terms, linked where people sign up with GitHub or Google |
| `REINCARN8_PRIVACY_URL` | unset | The address of your privacy policy, linked in the same places |
| `REINCARN8_WORKSPACES_PER_PERSON` | `10` | The most workspaces one person can own, where people sign in with GitHub or Google |
| `REINCARN8_POLAR_ACCESS_TOKEN` | unset | An organization access token from Polar. With the two settings below it, people can buy a plan with more room. See [Selling a paid plan](#selling-a-paid-plan) |
| `REINCARN8_POLAR_WEBHOOK_SECRET` | unset | The secret of the webhook endpoint you make at Polar |
| `REINCARN8_POLAR_PRODUCT_ID` | unset | The ID of the subscription you sell there |
| `REINCARN8_POLAR_SERVER` | `production` | `sandbox` uses Polar's test server, where nobody pays with real money |
| `REINCARN8_PAID_STEPS_PER_MONTH` | unset (no limit) | The most steps a workspace records in a month when its owner pays |
| `REINCARN8_PAID_STORAGE_MB` | unset (no limit) | The most such a workspace keeps at a time, in MB |
| `REINCARN8_PAID_RETENTION_DAYS` | unset (as for everyone) | After how many days such a workspace's traces are deleted. More than `REINCARN8_RETENTION_DAYS`, which it needs |
| `REINCARN8_CORS_ORIGINS` | unset (no other origin) | The other origins whose pages may call the API from a browser, comma-separated, such as `https://viewer.example.com`, or `*` for any. Checked at startup. The UI the server serves needs none |
| `REINCARN8_ALERT_ORIGINS` | unset (Slack and Discord) | Other servers that [alerts](#alerts) can be sent to, comma-separated, such as `https://chat.example.com`. Checked at startup. Whoever owns a workspace can then make this server send a request to any path there |

With Docker Compose, both compose files pass 26 of these on to the server: `REINCARN8_ALERT_ORIGINS`, `REINCARN8_CORS_ORIGINS`, `REINCARN8_ESTIMATE_COSTS`, `REINCARN8_GITHUB_CLIENT_ID`, `REINCARN8_GITHUB_CLIENT_SECRET`, `REINCARN8_GOOGLE_CLIENT_ID`, `REINCARN8_GOOGLE_CLIENT_SECRET`, `REINCARN8_INGEST_RATE_LIMIT`, `REINCARN8_PAID_RETENTION_DAYS`, `REINCARN8_PAID_STEPS_PER_MONTH`, `REINCARN8_PAID_STORAGE_MB`, `REINCARN8_POLAR_ACCESS_TOKEN`, `REINCARN8_POLAR_PRODUCT_ID`, `REINCARN8_POLAR_SERVER`, `REINCARN8_POLAR_WEBHOOK_SECRET`, `REINCARN8_PRIVACY_URL`, `REINCARN8_PUBLIC_URL`, `REINCARN8_RATE_LIMIT`, `REINCARN8_RETENTION_DAYS`, `REINCARN8_SIGN_UP`, `REINCARN8_STORAGE_MB`, `REINCARN8_TERMS_URL`, `REINCARN8_TRUST_PROXY`, `REINCARN8_WORKSPACES_PER_PERSON`, `REINCARN8_WORKSPACE_STEPS_PER_MONTH` and `REINCARN8_WORKSPACE_STORAGE_MB`. Set them in the shell or in an `.env` file beside the compose file; one you don't set stays unset in the container. Any other setting goes under the server's `environment:` in the compose file.

Both compose files read two more variables of their own:
- `POSTGRES_PASSWORD`, default `reincarn8`. Change it.
- `REINCARN8_PORT`, the host port, default `4000`.

The image itself never reads an `.env` file. Compose reads the one beside the compose file and passes on only the variables the compose file names; `.dockerignore` keeps `.env` out of the build.

Without `MIGRATE_ON_START`, run the migrations yourself before you start a new version:

```bash
docker compose -f docker-compose.full.yml run --rm server npm run db:migrate
```

## Health checks

| Path | Authentication | Answers |
| --- | --- | --- |
| `GET /health` | none | Liveness: `200 {"status":"ok"}` while the process runs. It does not touch the database |
| `GET /healthz` | none | Readiness: `200 {"status":"ok"}` when the database answers within 2 seconds, else `503 {"status":"unavailable"}`. Callers share one check a second, so many of them cost the database one query a second |

Neither returns versions, error messages or configuration. The image's `HEALTHCHECK` uses `/healthz`. Neither is rate-limited.

## Rate limits

The server limits requests in its own memory, per process:

| What | Limit | Counted per |
| --- | --- | --- |
| Requests with a wrong or missing API key | 30 a minute | address |
| Wrong passwords, setup codes and links | 10 a minute | address, and account |
| Everything under `/api`, which the viewer uses for accounts and everything in its menu but the runs | 600 a minute | address |
| `POST /v1/spans` and `POST /otlp/v1/traces` together | 1,200 a minute (`REINCARN8_INGEST_RATE_LIMIT`) | API key |
| `GET /v1/diff`, `/cassette`, and a whole trace with its payloads, together | 120 a minute | API key, or account in the viewer |
| Every other `GET` under `/v1` | 600 a minute | API key, or account in the viewer |

Each limit allows a burst of its whole minute, then refills evenly. A request over it gets `429` with `Retry-After`, in the API's error shape, or for OTLP as a `google.rpc.Status` with code 8. The SDKs' exporters wait that long and send again, so a burst loses no spans.

Wrong-key requests from an address that has used up its limit get `429` before the key is looked up in the database. A key that worked in the last 10 minutes still gets through from that address, and is still looked up, so a revoked key stops at once. Likewise, somebody who guesses at your password from elsewhere can't lock you out: an address that signed in to an account before has a count of its own for it.

Behind a reverse proxy, set `REINCARN8_TRUST_PROXY`, or every client shares the proxy's address and its limits. `REINCARN8_RATE_LIMIT=off` turns all of it off, for a load test say, except the limit on wrong passwords, codes and links. With several server processes, each counts on its own.

## Revoking a key

An API key can read and write every trace in its project, so revoke one that leaks. In the viewer, open **API keys** and press **Revoke** beside it. The list shows how each key starts.

There is a command, too. Give it the key's first 11 characters, which `keys:create` printed as its prefix. Never give it the whole key: npm prints the commands it runs, so the key would end up in your terminal and logs.

```bash
docker compose -f docker-compose.full.yml exec server npm run keys:revoke -- --prefix at_XXXXXXXX
```

Without Docker, run `npm run keys:revoke -- --prefix at_XXXXXXXX` in the clone.

It prints the project the key belonged to, and the key gets a 401 from the next request on. If no active key has that prefix, it exits with code 1. If several do, which is very unlikely, it revokes none of them unless you add `--all`. Then create a new key for the same project name.

## Backups

Everything Reincarn8 stores is in PostgreSQL: projects, API key hashes, accounts, traces and spans.

Back up with `pg_dump` inside the database container, then copy the file out. This works the same in bash and PowerShell. PowerShell's `>` would re-encode the binary dump.

```bash
docker compose -f docker-compose.full.yml exec postgres pg_dump -U postgres -d reincarn8 -Fc -f /tmp/reincarn8.dump
docker compose -f docker-compose.full.yml cp postgres:/tmp/reincarn8.dump ./reincarn8.dump
```

`-Fc` is the custom format, compressed. To restore, copy the file in and use `pg_restore`:

```bash
docker compose -f docker-compose.full.yml cp ./reincarn8.dump postgres:/tmp/reincarn8.dump
docker compose -f docker-compose.full.yml exec postgres pg_restore -U postgres -d reincarn8 --clean --if-exists /tmp/reincarn8.dump
```

Without Docker, run `pg_dump -Fc -f reincarn8.dump "$DATABASE_URL"` and `pg_restore --clean --if-exists -d "$DATABASE_URL" reincarn8.dump` against your database instead. In PowerShell, write `$env:DATABASE_URL` for `$DATABASE_URL`.

If the backup comes from an older version, restart the server afterwards (`docker compose -f docker-compose.full.yml restart server`): it updates the restored tables as it starts.

API keys, passwords, sessions, invites and reset links are stored as hashes, so a backup holds none you could use. The links to [shared runs](#sharing-a-run) are in it as they are. It also holds people's names and emails, and every recorded prompt, input and output: protect it like the database itself.

A restore also brings back the keys, people and passwords of that day. Revoke again what you revoked since, and remove again whom you removed.

## Moving runs to another server

A backup is of the whole server. To take the runs of one workspace somewhere else, open **Usage** in the viewer and choose **Download the runs**. Everyone in the workspace can. The file holds every run of every project in it, with all their prompts and answers and their [scores](SCORES.md): protect it like a backup.

To record them on another Reincarn8 server, make an API key there and give the file to the [CLI](../packages/cli/README.md#import):

```bash
npx -p @reincarn8/cli reincarn8 import "Main runs 2026-12-28.jsonl"
```

It reads the server's address and the key from `REINCARN8_BASE_URL` and `REINCARN8_API_KEY`. All runs go into the key's project. With `--project <name>`, only those that were in the project of that name do, so you can give each its own.

The runs keep their ids and times, so the new server's [retention](#retention) and its limits count for them too. Their scores count as given when they are imported, by nobody in particular, so an [alert](#alerts) on bad runs can go off. Accounts, projects and keys aren't in the file.

Each line of the file is JSON: the name of a project, and `spans` in the form [`POST /v1/spans`](INGESTION_API.md) takes. The last line of a run that has scores has them in `scores`, with who gave each and when.

## Limits for a workspace

A server that several teams share can limit what each records, so that one of them can't fill the disk. A server you run for yourself is one workspace, and has no limits unless you set them.

| Setting | Limits |
| --- | --- |
| `REINCARN8_WORKSPACE_STEPS_PER_MONTH=10000` | The steps (spans) recorded in a calendar month, UTC. Deleting runs gives none back |
| `REINCARN8_WORKSPACE_STORAGE_MB=100` | What is kept at a time: the prompts, answers, errors and attributes of every step, and 400 bytes for the rest of each. Deleting runs, or [retention](#retention), makes room |

- **At a limit** the server stores no more spans for the workspace. It answers `403` with what the limit is and when it ends, and exporters drop those spans instead of sending them again. The agents themselves go on, and the runs already recorded stay.
- **In the viewer** a notice over the list of runs says why none come in, and **Usage** shows both limits, by project.
- **The batch that passes a limit** is stored whole, so a run isn't cut in the middle of a batch. A workspace can end a little over its limit.
- **On disk** PostgreSQL needs more than the number shown, for its indexes and for room between rows.

**All workspaces together.** `REINCARN8_STORAGE_MB=500` limits what the whole server keeps, counted the same way, so that many small workspaces can't fill the disk either. Give it about half of the disk. When the server is full, every workspace gets the `403`, the viewer says that the server has no room, and the log has one line. Deleting runs, or retention, makes room.

**To make room**, the owner deletes one run with **Delete** on its page, or a project's runs older than 7, 30 or 90 days, or all of them, under **Usage**.

### Selling a paid plan

Whoever owns a workspace can pay for more room, on a server where people [sign in with GitHub or Google](#signing-in-with-github-or-google) and workspaces have limits. [Polar](https://polar.sh) takes the payments: it asks for the card, adds the tax, sends the invoices and pays you. This server never sees a card. It knows only that someone pays, and until when.

Try it first in [Polar's sandbox](https://polar.sh/docs/integrate/sandbox), which has accounts of its own, with `REINCARN8_POLAR_SERVER=sandbox`.

1. At Polar, make a product: a subscription with one fixed price. Its name and price are what the **Usage** page shows. Copy its ID.
2. Make an organization access token with the scopes `products:read`, `customers:read`, `customers:write`, `checkouts:write` and `customer_sessions:write`.
3. Make a webhook endpoint. Its URL is your server's address followed by `/webhooks/polar`, its format **Raw**, its API version `2026-10`, and its only event `customer.state_changed`. Copy its secret.
4. Give the server all three, with what a workspace has for free and what it has when its owner pays, and restart it:

   ```bash
   REINCARN8_POLAR_ACCESS_TOKEN=<the token>
   REINCARN8_POLAR_WEBHOOK_SECRET=<the endpoint's secret>
   REINCARN8_POLAR_PRODUCT_ID=<the product's ID>
   REINCARN8_WORKSPACE_STEPS_PER_MONTH=10000
   REINCARN8_WORKSPACE_STORAGE_MB=50
   REINCARN8_PAID_STEPS_PER_MONTH=200000
   REINCARN8_PAID_STORAGE_MB=5000
   REINCARN8_RETENTION_DAYS=14
   REINCARN8_PAID_RETENTION_DAYS=90
   ```

If a setting is missing, or the paid plan would give no more than a workspace has for free, the server says so and doesn't start.

- **A plan is a person's.** It counts for every workspace they own, and `REINCARN8_WORKSPACES_PER_PERSON` limits how many that is. Leave **Allow multiple subscriptions** off at Polar: one is all a person needs.
- **They pay, change their card and cancel** at Polar, from **Usage**. The plan starts when Polar says that the payment went through, and goes on until the end of what they paid for.
- **If a payment fails**, Polar tries it again. Until it works their workspaces are back at the free limits, and at a limit the server only stops recording.
- **When a plan ends**, for that reason or another, the traces that only the paid plan keeps stay for 30 more days, and the **Usage** page says until when. After that `REINCARN8_RETENTION_DAYS` counts for them, too.
- **Someone who pays** can't delete their account, or the last workspace they own, before they cancel. Otherwise Polar would go on charging them.
- **Polar gets** the person's email address, and the ID of their account here, when they first go to pay.
- **If a message from Polar gets lost**, the server asks about everyone who should have renewed: when it starts, and once a day.
- **Upgrade the server** at least twice a year. Polar's API has versions, and each works for about six months after it becomes the current one: `2026-10`, which this server uses, until April 2027. After that this server can't ask Polar anything: people keep the plan they have, and nobody can buy or change one until you upgrade.

## Retention

Traces keep their full prompts and responses, so the database grows for as long as agents send them. Reincarn8 keeps everything by default.

Set `REINCARN8_RETENTION_DAYS=30` to delete traces that started more than 30 days ago, with their spans, and [test runs](TESTING.md#keep-the-results) as old:

- **When:** the server sweeps a minute after it starts, then every hour.
- **In batches:** it deletes at most 500 traces per transaction, oldest first, project by project.
- **With pauses:** after each batch it rests about as long as the batch took, to leave the disk to ingestion. Ingestion is still slower while a large sweep runs. That is mostly the first one, which deletes the whole backlog; after that, each sweep deletes about an hour's worth.
- **Never waits on ingestion:** a trace that a batch of spans is being written to at that moment is left for the next sweep.
- **Logging:** each sweep that deletes something logs one line, for example `Retention: deleted 1,234 traces and 12,340 spans started before 2026-11-15T12:00:00.000Z in 4.1 s.` A sweep that deletes nothing logs nothing.
- **Longer for who pays:** where you [sell a paid plan](#selling-a-paid-plan), `REINCARN8_PAID_RETENTION_DAYS` counts for the workspaces of whoever pays. `npm run traces:prune` makes no such difference: it deletes what you tell it to.
- **Validation:** the value is checked at startup like the other settings. A value that is not a whole number of days from 0 to 36500 stops the server with one line.

With Docker Compose, set it in the shell or in the `.env` file beside the compose file, then run `up -d --wait` again, so the server restarts with it.

To delete once, without the setting, the owner can use **Usage** in the viewer, or you the prune command. It runs in the container too:

```bash
npm run traces:prune -- --older-than 90 --dry-run        # says what it would delete
npm run traces:prune -- --older-than 90                  # deletes it
npm run traces:prune -- --older-than 90 --project <id>   # one project only
```

It deletes in the same batches, with the same pauses.

`--project` takes a project's ID, which `npm run keys:create` prints when it makes a key for that project.

With Docker Compose, run it in the server container: `docker compose -f docker-compose.full.yml exec server npm run traces:prune -- --older-than 90`. On other platforms, run it in a shell on the running service, from the folder `/app/packages/server`.

What deletion means for the rest of Reincarn8:

- **Late spans:** a span that arrives for a trace after it was deleted starts that trace again, with only the spans that arrive from then on.
- **Replays:** a replay whose source trace was deleted keeps working. Its banner says the server no longer has the source and offers no comparison. A diff with a deleted trace is a 404, as for any trace the server does not have.
- **Disk space:** deleted rows free space for PostgreSQL to reuse, but the files do not shrink. Autovacuum reclaims the space for new traces. Only `VACUUM FULL` returns it to the operating system, and it locks the tables while it runs.

## Upgrading

1. **Back up first** (see Backups above).
2. **Pull the new version and rebuild:**

   ```bash
   git pull
   docker compose -f docker-compose.full.yml up -d --build --wait
   ```

3. **Check the server's log.** With `MIGRATE_ON_START=1`, the new server applies its migrations before it listens. They run in transactions, so a failed migration leaves the database as it was, and the server does not start. To read the log:

   ```bash
   docker compose -f docker-compose.full.yml logs server
   ```

With the published image, there is nothing to rebuild. In step 2, download the new image and start it:

```bash
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d --wait
```

Without Docker, in the clone: back up, stop the server, then run `git pull`, `npm install` and
`npm run build`, and start it again with `MIGRATE_ON_START=1 npm start` (in PowerShell,
`$env:MIGRATE_ON_START = "1"; npm start`), or run `npm run db:migrate` first, then `npm start`. The migrations' result is in the server's output.

**From 0.4 or older,** which had no accounts: the first start prints the link that makes the owner's account. Your API keys go on working, and a browser connected with one stays connected. To sign in there, press **Disconnect** first.

To go back to an older version:
- Restore the backup taken before the upgrade.
- Then run the older image.

Migrations are not reversible.

## Behind a reverse proxy

The compose file publishes the server on `127.0.0.1` only. To serve other machines, put a reverse proxy with TLS in front. API keys, passwords and session cookies travel with the requests, so never expose the server over plain HTTP.

Caddy, which gets certificates on its own:

```text
reincarn8.example.com {
    reverse_proxy 127.0.0.1:4000
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name reincarn8.example.com;
    # ssl_certificate and ssl_certificate_key here

    client_max_body_size 6m;   # above INGEST_MAX_BODY_BYTES

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Set `REINCARN8_TRUST_PROXY=1` for one proxy, such as these. Without it, the server sees every request come from the proxy, so every client shares one address and one [wrong-key limit](#rate-limits). Never set it without a proxy in front: a client could then write its own address in `X-Forwarded-For`. A server without it logs one warning the first time a request brings `X-Forwarded-For`.

The server serves the UI and the API from the same origin, so no CORS setup is needed. Another origin's pages can call the API from a browser only if `REINCARN8_CORS_ORIGINS` lists it.

## Platforms

These notes follow each platform's documentation of December 2026. The server is tested with a database that takes encrypted connections only, as theirs do, but not on the platforms themselves.

All of them can run the [published image](#without-a-clone-the-published-image), `ghcr.io/harshdeepsingh888-ps/reincarn8-server:latest`, or build the `Dockerfile`. They set `PORT`, which the server reads. Everywhere, set `DATABASE_URL` and `MIGRATE_ON_START=1`.

**The database.** Connections have to be encrypted:

- With a certificate that Node.js knows, such as Neon's, end `DATABASE_URL` with `?sslmode=verify-full`.
- With one it doesn't, such as Heroku's, set `PGSSLMODE=no-verify`: encrypted, but the server isn't checked.
- If the platform puts a connection pooler in front (Neon's address for it has `-pooler` in it), use the direct address. The server keeps settings and locks on its connections, which a pooler that shares them loses.

**A free server that sleeps.** Some platforms stop a free server that nobody uses, and start it again with the next request:

- **Runs can be lost meanwhile.** Render takes up to a minute to start one, and may answer `502` meanwhile. While they get a `502`, `503` or `504`, the SDKs keep a batch and try it for a minute, then drop it. A program that ends sooner loses its last spans, so end it with `r8.shutdown()`, which waits for them. Have something open `/health` every 10 minutes to keep the server awake, or take a plan that doesn't sleep.
- **A database can sleep too**, and its free hours then count only while it is awake. Use `/health` for the platform's health check, not `/healthz`: `/healthz` asks the database, every few seconds, so it would never sleep. Neon's 100 free hours of a whole CPU are over after 17 days that way.
- **Its disk is small.** Set `REINCARN8_STORAGE_MB` to about half of it, and `REINCARN8_RETENTION_DAYS`.

| Platform | How |
| --- | --- |
| Render | A Web Service from an existing image, with the health check path `/health`. Its own free database is deleted after 30 days, so use another one, such as Neon's |
| Railway | Deploy the image or the repository, add PostgreSQL, and refer to its `DATABASE_URL` in the service's variables |
| Fly.io | `fly launch` finds the `Dockerfile`. In `fly.toml`, set `internal_port = 4000` and a check on `/healthz`. `fly postgres attach` sets `DATABASE_URL` |
| Heroku | An app with the `container` stack and a `heroku.yml` that builds the `Dockerfile`. Heroku Postgres sets `DATABASE_URL`. Set `PGSSLMODE=no-verify` and `REINCARN8_TRUST_PROXY=1` |

**The first start** prints an API key and the link that makes your account in the service's log. The link names `localhost`: put your service's address in place of `http://localhost:<port>`. Make more keys in the viewer, under **API keys**.

**Proxies.** Each platform has some in front of the server. Its first request from a browser logs how many addresses `X-Forwarded-For` had: set [`REINCARN8_TRUST_PROXY`](#behind-a-reverse-proxy) to that number.
