# Pulseboard

Pulseboard is an operations dashboard for checking test-machine deployment versions, engineering infrastructure availability, and GitLab/TeamCity activity. The Node API serves the compiled React application on one port, with a small supervisor that supports restarts from the dashboard.

## Local development

Requires Node.js 22 or newer.

```powershell
npm ci
npm run setup:browser
Copy-Item .env.example .env
npm run api
```

In a second terminal:

```powershell
npm run dev
```

Open `http://localhost:5173`. Authentication defaults to `none` outside production; set `AUTH_MODE=basic` locally to test the production login flow.

For the compiled single-port application on Windows, double-click `start-pulseboard.bat` or create a shortcut to it. The launcher starts `npm run api` in a separate **Pulseboard API** console, waits for the health check, and opens `http://localhost:3001` through Windows' default browser. Keep the Pulseboard API console open while using the dashboard; closing it stops the API.

Run the complete verification suite with:

```powershell
npm run check
```

## Runtime configuration

Copy `.env.example` to `.env` and replace every placeholder used by your deployment. Restart the API after changing runtime settings; rebuilding the frontend is not required.

Open **Environment** (`/environment`) to view and edit the project-root `.env`. Select **Show values & edit**, update the file, and select **Save changes**. Saves preserve comments and formatting, validate syntax and startup settings, and reject stale edits when another operator has changed the file. Values are hidden initially and responses are not cached; this page has the same operator authentication as the rest of the dashboard.

Select **Restart app** after saving. The app shuts down and the supervisor starts a fresh worker that reloads `.env`; the page reconnects automatically. Running scheduled scripts are stopped during restart. Launch with `npm start`, `npm run api`, the Windows launcher, or the updated Docker image to enable this button. A server started directly with `node server/index.mjs` can edit settings but must be restarted manually. `.env` values take precedence over inherited process variables; removing an entry restores the inherited value or app default.

Host, port, or credential changes may require opening the new address or signing in again. Docker port/image/bind settings take effect only after `docker compose up -d --force-recreate`; a UI restart only restarts the API worker. If a new configuration fails to start, inspect the server logs, correct `.env` on disk, and relaunch.

| Setting | Required | Purpose |
| --- | --- | --- |
| `AUTH_MODE` | Production | `basic` in production; `none` is accepted only outside production |
| `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` | With basic auth | Protect all `/api/*` routes; password must contain at least 16 characters |
| `API_HOST` / `API_PORT` | No | Listen address and port; defaults to `0.0.0.0:3001` |
| `AUTO_REFRESH_SECONDS` | No | Runtime dashboard refresh interval, from 10 to 3600 seconds; defaults to 30 |
| `DISK_WARNING_PERCENT_FREE` | No | Marks a fixed volume as low; defaults to 20% free |
| `DISK_CRITICAL_PERCENT_FREE` | No | Marks a fixed volume as critical; defaults to 10% free and must be lower than the warning threshold |
| `INVENTORY_PATH` | No | Inventory path relative to the project root; defaults to `config/servers.json` |
| `INFRASTRUCTURE_INVENTORY_PATH` | No | Engineering infrastructure inventory path relative to the project root; defaults to `config/infrastructure-servers.json` |
| `EC2_CONTROL_ENABLED` | No | Enables start/stop buttons for infrastructure entries with an `instanceId` and `ec2Control: true`; defaults to `false` |
| `EC2_CONTROL_URL` / `EC2_CONTROL_SIGNING_SECRET` / `EC2_CONTROL_USER_ID` | When EC2 control is enabled | API Gateway URL, shared HMAC secret, and your existing Slack user ID for the Lambda allowlist and `StartedBy` tag |
| `EC2_CONTROL_TIMEOUT_MS` | No | Lambda request timeout from 1,000 to 60,000 milliseconds; defaults to 15,000 |
| `SERVICE_CHECKS_ENABLED` | No | Enables direct PowerShell service checks when TeamCity service control is unavailable |
| `SQL_ERROR_CHECKS_ENABLED` | No | Enables SQL error checks for integrations that request them; test-machine refreshes do not query SQL |
| `SQL_USERNAME` / `SQL_PASSWORD` / `SQL_PCD_DATABASE` | For SQL diagnostics | Shared read-only SQL login and PCD database name; the SQL host defaults to the machine's inventory IP |
| `SQL_SERVER` / `SQL_SERVER_DEV_QC01`…`SQL_SERVER_DEV_QC04` | No | Optional shared or per-machine SQL DNS hostname; per-machine values take precedence over the shared value and inventory IP |
| `SQL_PORT` / `SQL_ENCRYPT` / `SQL_TRUST_SERVER_CERTIFICATE` | No | SQL Server port and TLS settings; defaults are `1433`, `true`, and `false`. Use a DNS hostname when encryption is enabled |
| `SQL_ERROR_LIMIT` | No | Maximum recent PCD exceptions per query, from 1 to 50; defaults to 5 |
| `SQL_ERROR_TIME_COLUMN` | No | Exact exception timestamp column when it cannot be detected from a date/time-like column name |
| `SERVICE_USERNAME` / `SERVICE_PASSWORD` | Direct checks only | Windows remoting account; never returned to the browser |
| `CURRENT_RELEASE` | TeamCity activity | Exact TeamCity branch checked and triggered, for example `v11.8.5.0` |
| `CURRENT_RELEASE_PIPELINE` / `CURRENT_RELEASE_ENVIRONMENT` | No | Optional pipeline and environment values shown in the summary |
| `GITLAB_URL` / `GITLAB_PROJECT_ID` / `GITLAB_TOKEN` | No | Latest GitLab pipeline |
| `GITLAB_APPROVAL_TOKEN` | No | Personal token for listing and approving MRs; falls back to `GITLAB_TOKEN`. Approval actions require `api` scope |
| `GITLAB_APPROVAL_PROJECT_IDS` | GitLab approvals | Comma-separated numeric project IDs, for example `177,178,179`; independent of the pipeline's `GITLAB_PROJECT_ID` |
| `GITLAB_APPROVAL_TARGET_BRANCH` | No | Comma-separated exact GitLab target branches to check; empty checks all target branches in the approval projects |
| `AI_PROVIDER` | No | AI review provider: `openai` or `groq`; inferred when only one provider key is configured |
| `AI_ERROR_SUMMARIES_ENABLED` | No | Sends the newest PCD exception to the configured AI provider and shows an operator-focused summary; defaults to `false` |
| `AI_ERROR_SUMMARY_MODEL` / provider-specific equivalent | No | Optional model override for PCD error summaries; otherwise uses the configured review model |
| `OPENAI_API_KEY` / `OPENAI_REVIEW_MODEL` | No | Enables OpenAI review; the model defaults to `gpt-5.6-sol` |
| `GROQ_API_KEY` / `GROQ_REVIEW_MODEL` | No | Enables Groq review; the model defaults to `openai/gpt-oss-120b` |
| `AI_REVIEW_MODEL` | No | Optional shared model override; the provider-specific model setting takes precedence |
| `TEAMCITY_URL` / `TEAMCITY_TOKEN` | TeamCity activity | Authenticated build, dependency, and pending-change REST access |
| `TEAMCITY_CONSOLE_BUILD_TYPE_ID` / `TEAMCITY_ONDEMAND_BUILD_TYPE_ID` / `TEAMCITY_WEB_BUILD_TYPE_ID` | No | Component configurations; defaults match the Venio Console, API, and Web setup builds |
| `TEAMCITY_SERVICE_BUILD_TYPE_ID` | No | Dedicated build used to query/start/stop Windows services and restart IIS |
| `TEAMCITY_SERVICE_STATUS_TIMEOUT_MS` | No | Maximum wait for a status build; defaults to 180000 ms |
| `SCHEDULED_JOBS_PATH` | No | Persistent scheduled-job state; defaults to `data/scheduled-jobs.json` |
| `SCHEDULED_JOB_TIMEOUT_MS` | No | Maximum runtime for each local script; defaults to 900000 ms (15 minutes) |
| `PYTHON_BIN` / `POWERSHELL_BIN` | No | Optional interpreter paths; platform-appropriate Python and PowerShell defaults are used |
| `TZ` | No | IANA timezone for recurring scheduled jobs; the container defaults to `Asia/Kathmandu` |
| `SCHEDULED_JOB_TIME_ZONE` | No | Explicit IANA timezone used to calculate scheduled jobs; defaults to `TZ`, then `Asia/Kathmandu` |
| `TRUST_PROXY` | No | Trusts `X-Forwarded-Proto` for HSTS only when set to `true` |

The dashboard reads `AUTO_REFRESH_SECONDS` through the authenticated `/api/config` endpoint. This keeps the setting runtime-configurable in Docker instead of baking it into the Vite bundle.

## Inventory

Machine inventory belongs in `config/servers.json`. It is deliberately outside `public/`, so internal names and IP addresses are not copied into the static production bundle.

```json
{
  "name": "Dev-QC01",
  "ip": "172.31.38.222",
  "remoteHost": "Dev-QC01",
  "group": "Test machines",
  "environment": "QA",
  "location": "East US",
  "deploymentBuildTypeId": "VenioUS_DeployVenio_Run",
  "deploymentParameters": {
    "target": "QC01",
    "release": "11.8.5.0",
    "upgradeDatabase": true
  },
  "services": [
    { "name": "Search service", "serviceKey": "VenioSearchService" }
  ]
}
```

`serviceKey` is optional when the visible service name is also the Windows service name. `deploymentBuildTypeId` enables immediate and scheduled deployments. The shared Venio configuration also requires `deploymentParameters` for the machine. QC02 supports host checks only in TeamCity, and QC04 has no Pulseboard deployment mapping. Both machines show component versions as unavailable. The Test machines page gets its version readings from TeamCity deployment logs and component builds. Inventory is validated on each read. Duplicate names and invalid ports cause readiness to fail.

### Engineering infrastructure inventory

FS02 includes **TeamCity storage** for `\\fs02\teamcity`, backed by **G:** on `fs02.ad.veniosystems.com`. Its Infrastructure card shows capacity, percentage free, health, and the last check time. The Overview disk alert count includes this drive. Background checks run on API startup and every 24 hours after completion, independently of an open browser and of ICMP reachability. Clicking **Refresh** on Infrastructure also runs a storage check and waits for its result; concurrent requests share the same in-progress check. Normal page loads and automatic page refreshes return the latest snapshot without triggering storage builds. Unavailable or stale capacity is shown as unknown.

Storage checks use the existing `TEAMCITY_SERVICE_BUILD_TYPE_ID` Windows runner. Update that build's PowerShell step to the current `server/teamcity-service-control.ps1`, including its SMB storage support. The runner connects directly to `\\fs02\teamcity` over SMB (TCP 445) using secure `env.SERVICE_USERNAME` / `env.SERVICE_PASSWORD` parameters and reads capacity with Windows `GetDiskFreeSpaceExW`. The account needs access to the share; WinRM on FS02 and an SMB mount on the API host are unnecessary. The script creates and removes its own temporary PowerShell drive without touching existing mappings. Inventory `storage: { "drive": "G:", "label": "TeamCity storage", "share": "\\\\fs02\\teamcity" }` specifies the actual share to query; `drive` labels its backing volume and must match the share's real location. Capacity reflects the space available to this account, including any quota imposed by the server. Service controls continue to use WinRM.

From the TeamCity agent, check `Test-NetConnection fs02 -Port 445` and access to `\\fs02\teamcity` under the configured monitoring account. Use the same share hostname when testing; do not substitute an IP address to work around DNS or authentication. If FS02 has multiple DNS A records, confirm each address is intentional and reachable from the build network. A failed SMB check leaves storage unknown and logs a warning without inventing a capacity reading.

For Discord warning, critical, and recovery notifications, set `STORAGE_DISCORD_ALERTS_ENABLED=true`, configure the existing `DISCORD_WEBHOOK_URL` and `PULSEBOARD_PUBLIC_URL`, and restart the app. Optional `DISCORD_APPROVAL_USER_ID` mentions the same configured account. These alerts work independently of Code Freeze. Storage is warning below `DISK_WARNING_PERCENT_FREE` (default 20) and critical below `DISK_CRITICAL_PERCENT_FREE` (default 10). The first low reading alerts; unchanged states do not repeat. Failed deliveries retry on the next check, unknown readings preserve notification history, and recovery sends once. History persists in `data/storage-notifications.json` on the existing data volume.

**Copy Slack reply** on the AD passwords page copies the password as code, with rich HTML clipboard content and a backtick-formatted text fallback. **Copy password** continues to copy the raw password.

The separate **Infrastructure status** page reads `config/infrastructure-servers.json`. Each entry has a display name, an IP address or hostname, and an explicit panel:

```json
{
  "name": "FS02",
  "ip": "172.31.43.227",
  "panel": "Other Servers"
}
```

Pulseboard sends one ICMP echo request to every entry, with a one-second response timeout, and caches the completed snapshot for 60 seconds. A manual refresh bypasses that cache. Checks run on the Pulseboard API host; it must have network routes to these addresses and permission to execute `ping`. The Docker image includes `iputils-ping` with its raw-socket file capability removed, and Compose grants its unprivileged `node` user access to ICMP datagram sockets through the container-scoped `net.ipv4.ping_group_range` sysctl. This retains the dropped-capability and no-new-privileges restrictions. This inventory is independent of the daily test-machine inventory, so infrastructure entries never receive service, deployment, SQL-error, or TeamCity controls. The authenticated endpoint is `GET /api/infrastructure-status`; add `?refresh=1` to force a new check.

When `EC2_CONTROL_ENABLED=true`, infrastructure entries containing both an `instanceId` and `"ec2Control": true` expose a start or stop button. The API signs the existing Lambda form contract (`user_id` plus `text`) with a timestamped HMAC and never returns the endpoint or signing secret to the browser. Set the Lambda's `APPLICATION_SIGNING_SECRET` to the same random value as `EC2_CONTROL_SIGNING_SECRET`, and apply the generic verifier in `docs/ec2-control-lambda-changes.md`. The configured Slack user ID continues to drive the Lambda's existing allowlists, `StartedBy` tag, and notification mention. Start/stop progress uses ICMP reachability, so a running instance that blocks ping can still appear offline.

For an eligible EC2 machine, **Instance schedule** on its Infrastructure card sets a daily or weekdays start time, stop time, or both. Times use `SCHEDULED_JOB_TIME_ZONE` (falling back to `TZ`, then `Asia/Kathmandu`), shown on the card. Saving, editing, and removing a schedule require the same dashboard authentication and request verification as manual controls. Stopping interrupts active work. The schedule uses the existing Lambda authorization and stop protection; the displayed result is request acceptance, not proof of the instance state.

Schedules are persisted in `data/ec2-schedules.json` (override with `EC2_SCHEDULE_PATH`) and checked every 10 seconds by the API. Keep the data directory private, writable and backed up, and run only one API process against it. The API must be running at the scheduled time; actions over one minute late are skipped, not replayed. Each occurrence is saved before the request and is never automatically retried. A restart during submission leaves the result **unconfirmed**: check the instance before taking further action. Failed requests are shown on the card and logged. If the inventory instance ID or its EC2 authorization changes, scheduled actions are skipped until the schedule is reviewed and saved again. Changing the configured timezone recalculates upcoming times. A nonexistent local time during a daylight-saving transition is skipped; a repeated local time can run twice. The authenticated API is `GET /api/ec2-schedules`, `PUT /api/ec2-schedules/<machine>` with `frequency` (`daily` or `weekdays`), `startTime`, and `stopTime` (24-hour `HH:MM` or `null`), and `DELETE /api/ec2-schedules/<machine>`.

Set `teamCityAgent: true` on an infrastructure inventory entry that represents a TeamCity build-agent host. Pulseboard then matches all TeamCity agent instances by the entry's `ip` and uses TeamCity's `connected` state instead of probing TCP port 443. The card also shows the number of connected instances and any current builds.

For machines with `deploymentBuildTypeId`, the API reads component build numbers from the latest finished, non-personal TeamCity deployment log. On the shared configuration, TeamCity filters by `env.VENIO_TARGET` and the `Deploy` action before returning up to 20 recent runs. On dedicated pipelines, Pulseboard skips successful validation and staging runs with a recognized zero-applied summary. It recognizes `Matched Web=version/date/build, API=version/date/build, Console=version/date/build`, mapping API to OnDemand on the dashboard, and supports older deployment summaries and artifact paths. For partial deployments, it uses the pre-deployment snapshot when available and otherwise searches the same target's history for missing components. Failed, cancelled, unreadable, or unrecognized runs stop that search. Missing or malformed entries remain unknown. Deployments outside the mapped pipeline can make the reported numbers stale.

For the matched format, Pulseboard derives the installed release from the version in each known component's logged artifact. For older logs without versions, it looks up the exact component build number and configuration in TeamCity and requires a unique successful match. All known releases must agree for the card to show an inferred installed release. An inventory `releaseBranch` override takes precedence. The dashboard compares installed Console, OnDemand, and Web build numbers with the latest successful builds on the configured deployment release, or on the installed branch for a dedicated pipeline.

The component card links to the TeamCity run that supplied its build numbers and includes Venio-Next when the deployment reports it. After a failed or cancelled attempt, the card shows the last successful deployment for that machine. The comparison stays unknown until a successful deployment confirms the installed versions.

The Test machines page does not query QC services, disk capacity, or SQL errors during refresh. Deployment verification submitted through Pulseboard still checks the login page and configured application services after a successful deployment.

To diagnose a database failure directly from the API host, run `npm run check:sql -- Dev-QC03` (or another inventory test-server name). The command reads `.env`, tests the configured TCP port, connects to PCD, runs the same fixed query, and prints the SQL error code, number, state, and a targeted hint. It never prints `SQL_PASSWORD`.

## Deployment readiness and control

The comparison is read-only during dashboard refresh. When an update is available, **Deploy latest** shows the release branch and exact installed-to-available changes, then requires browser confirmation before it queues that machine's `deploymentBuildTypeId`. Pulseboard tracks that TeamCity build until it completes. Duplicate deployment submissions for the same machine are rejected while its deployment is active. Machines without a deployment build type never expose this action.

Immediate and scheduled deployments queue `VenioUS_DeployVenio_Run` with action `Deploy`, components `All`, build selection `Latest`, and an empty package override. TeamCity passes `UpgradeDatabase` to the runner as `env.VENIO_DATABASE`. QC01 requests backup, verification and upgrade. The runner can skip baseline SQL when the release and SQL payload already match. QC03 skips SQL.

| Target | Release | UpgradeDatabase | Release reference |
| --- | --- | --- | --- |
| QC01 | 11.8.5.0 | `true` | [Build 172896](https://teamcity.veniosystems.com/buildConfiguration/VenioUS_DeployVenio_Run/172896) |
| QC03 | 11.8.4.2 | `false` | [Build 172894](https://teamcity.veniosystems.com/buildConfiguration/VenioUS_DeployVenio_Run/172894) |

### Checks after deployment

Every immediate or scheduled deployment submitted through Pulseboard is tracked on the API host. After TeamCity confirms that the exact deployment build succeeded, Pulseboard opens the machine's login URL in a fresh headless Chromium session and waits for a visible password field. This checks the rendered JavaScript login page; no credentials are entered and no login is submitted. The configured URL for QC03 is `https://dev-qc03.veniosystems.com/VenioWeb/OnDemand/AppPlus/#/login`; the other QC machines use the same path on their own hostname. Set `loginUrl` in the machine's inventory entry to override it.

At the same time, Pulseboard requests fresh status for every application service listed in the machine's `services` inventory. It uses the existing TeamCity status pipeline or direct PowerShell fallback, without starting or stopping services. These are the configured application services, not every Windows service on the host. Missing service readings remain **unknown**. A deployment is **verified** only when the login form appears and every configured service is running.

On Windows, run `npm run setup:browser` once as the account that runs the API, and again after updating Playwright. Linux hosts need `npx playwright install --with-deps --only-shell chromium`; the Docker image installs Chromium and its dependencies automatically. See [Playwright browser installation](https://playwright.dev/docs/browsers). The API host must be able to reach the test application and trust its HTTPS certificate. If Chromium cannot start, the login check reports **unknown**, not success.

### Delayed deployments and waiting for a specific build

Each configured machine now has **Schedule deployment**, including when its installed builds are currently up to date. Choose **After a delay** (1–1440 minutes) or **After a specific TeamCity build succeeds**. For the latter, enter the numeric build ID from the TeamCity URL, then click **Check build** to review its name, branch, and status. The build number displayed with `#` may differ from its ID. The schedule waits for that exact build to succeed; failure or cancellation stops the schedule without deploying.

The API checks schedules every 10 seconds and submits the machine's existing deployment pipeline after the selected condition is met. It also waits for another active deployment of the same machine to finish. This controls when the deployment pipeline starts; its existing artifact selection stays in effect, and the selected prerequisite's artifacts are not pinned or substituted. TeamCity's [build state and result](https://www.jetbrains.com/help/teamcity/rest/get-build-details.html) determine when a prerequisite succeeds.

Pending schedules show their time or prerequisite build and can be cancelled before submission. Once queued, the panel links to TeamCity for managing the actual build. A schedule survives closing the browser and restarting the API; the API must be running to submit it. A delay missed while the API is stopped is processed when it restarts. Requests for a second schedule or immediate deployment of the same machine are rejected while its schedule is active.

When a newer successful deployment of the same machine's mapped pipeline finishes in TeamCity, the deployment control shows that success in place of an older failed Pulseboard attempt. Recognized successful validation and staging runs do not supersede a failed deployment. The earlier attempt remains in the schedule history. If TeamCity cannot be checked, the recorded failure stays visible. A schedule that cannot check for an active deployment stays waiting and shows the reason; the API retries on its next check.

Schedule state is saved atomically in `data/deployment-schedules.json` (override with `DEPLOYMENT_SCHEDULE_PATH`). Docker Compose mounts the persistent `pulseboard_data` volume at `/app/data`; retain it across deployments. Run one Pulseboard API process against this schedule file. Keep the directory private, writable by the API, and included in operational backups. The file retains active schedules and the last 100 completed schedules.

If TeamCity cannot confirm submission, or the API restarts during submission, the schedule is marked **Submission needs review** and is not automatically retried. Check TeamCity for the matching deployment before choosing **Clear after checking TeamCity**. Clearing that record does not cancel a build already submitted. Recreate pending schedules when the TeamCity URL, deployment configuration, target, release, or database upgrade setting changes. This includes schedules created against the previous per-machine configurations. Temporary failures to read prerequisites leave the schedule waiting.

Scheduling and cancellation use dashboard authentication and the existing request verification header. Endpoints are `GET /api/deployment-schedules?server=<name>`, `POST /api/servers/<name>/deployment-schedule` with `{ "mode": "delay", "delayMinutes": 15 }` or `{ "mode": "after_build", "afterBuildId": "123456" }`, and `POST /api/deployment-schedules/<id>/cancel`. Include `"updateJira": true` in an immediate or scheduled deployment request to opt in to Jira labels; omitted or `false` leaves Jira unchanged. No actual TeamCity build is queued while creating a schedule; submission happens in the API worker after checking the condition.

## Scheduled Python and PowerShell jobs

The **Scheduled jobs** page runs scripts on the same host and under the same operating-system account as the Pulseboard API. A job can reference an existing `.py` or `.ps1` file, or store script text entered in the UI. Supported schedules include manual only, every 1–10,080 minutes, a single date/time, hourly at a selected minute, daily, and weekdays only. Recurring times are calculated explicitly in `SCHEDULED_JOB_TIME_ZONE` (falling back to `TZ`, then `Asia/Kathmandu`), and the page shows the effective timezone beside the controls. Existing recurring jobs are recalculated automatically when this setting changes. Jobs can be edited, are checked every 10 seconds, do not overlap with another run of the same job, and can also be started manually.

Job definitions and the latest 16 KB of output are persisted atomically in `data/scheduled-jobs.json`. Inline script text is stored in that file, so keep the data volume private and backed up. Script runs are terminated after `SCHEDULED_JOB_TIMEOUT_MS` (15 minutes by default). API restarts mark an interrupted run as failed and calculate the next recurring run rather than silently retrying it.

With Docker Compose, put path-based scripts in the repository's `scripts` directory and use `/app/scripts/<name>.py` or `/app/scripts/<name>.ps1` in the UI. Compose mounts that directory read-only; Python 3, `python-gitlab`, `slack-webhook`, `humanize`, and PowerShell are included in the image. `/app/scripts` is also on `PYTHONPATH`, so pasted scripts can import companion modules such as `/app/scripts/vpn.py`. To use another host directory, replace that bind mount while retaining a read-only container path. Without Docker, enter a path readable by the account running `npm run api`.

To run a SQL Server query, choose **New job → SQL Server query** on **Scheduled jobs**, enter the server name, port, database, SQL username and password, and query. Choose **Manual only** or a recurring schedule, save, and use **Run now** for an immediate execution. Interval jobs run again after the selected interval following completion; the API must be running. The login determines what the query can do, so use a read-only account for reporting. Encryption is enabled by default; trust the server certificate only when appropriate for your SQL Server setup.

Optionally select Slack or Discord and provide an official incoming webhook URL. Successful queries send a shortened result to that webhook; delivery failures appear in the job's last result while retaining the query output. Results display up to 100 rows and 14,000 characters, and webhook messages include up to 1,600 characters. SQL connections time out after 10 seconds and queries after 30 seconds. The latest output, SQL query, SQL password, and webhook URL are stored in plaintext in the scheduled-job data file. The API does not return saved passwords or webhook URLs, but the API service account and anyone with access to that file can read them; protect the data directory and backups accordingly.

Creating, editing, manually running, and deleting jobs are authenticated and audit-logged. The endpoints are `GET/POST /api/scheduled-jobs`, `GET/PUT/DELETE /api/scheduled-jobs/<id>`, and `POST /api/scheduled-jobs/<id>/run`; mutation requests require the dashboard verification header. This feature intentionally grants dashboard operators code execution as the constrained API service account, so access to Pulseboard must remain tightly controlled.

## Jira deployment labels

On a machine's deployment controls, select **Update Jira tickets after deployment** before deploying immediately or scheduling a deployment. The option is off by default and applies only to that deployment; the choice is saved with scheduled deployments. Set `JIRA_URL`, `JIRA_TOKEN`, and, for Jira Cloud basic authentication, `JIRA_EMAIL`; leave the email empty for a Jira Server/Data Center bearer token. Set `JIRA_DEPLOYMENT_PROJECTS` to a JSON object mapping each component (`Console`, `OnDemand`, and `Web`) to its GitLab `projectId` and exact TeamCity `vcsRootId`; see `.env.example`. The existing `GITLAB_URL` and `GITLAB_TOKEN` must have repository and merge-request read access, and the TeamCity token must read component builds and their VCS revisions. The Jira account needs permission to view and edit issue labels. Restart the API after changing configuration.

After TeamCity confirms success, the worker reads the actual completed component numbers and previous numbers from the deployment log, resolves their exact TeamCity revisions, and compares each mapped GitLab repository. It finds merged MRs by merge or squash commits in that range and extracts Jira keys from their titles, descriptions, and source branches. Each ticket receives a label such as `deployed-devqc01`; existing labels are preserved. Results and failures appear in the machine's deployment panel. This operates in the background and survives an API restart; it never runs for failed deployments. Repeated processing checks existing labels first.

A `Matched` line alone does not identify the prior builds or which components were deployed, so Jira labeling also requires the prior-build snapshot and a completed deployment summary that agrees with the matched numbers.

A reliable previous snapshot, unique component builds, matching branches, a forward revision range, and the configured VCS roots are required. If the log or build metadata cannot prove these, no Jira tickets are changed and the panel reports the failure. Legacy deployment logs without a previous snapshot therefore cannot be labeled. GitLab associations without a merge or squash commit in the range (for example some rebase-only workflows) are omitted; Jira keys in MR text must use the `PROJECT-123` format. A Jira failure can leave some tickets updated; the panel lists failed keys for manual follow-up. Labels record that a ticket was deployed to a machine and are not automatically removed by later deployments.

## TeamCity pending builds

The **Delivery systems** page combines GitLab pipeline activity, TeamCity component activity, GitLab Runner availability, and TeamCity Agent status. It defaults to the version in `CURRENT_RELEASE`. Operators can enter another version such as `11.8.6.0` or `v11.8.6.0` to check GitLab and TeamCity without changing `.env`.

For TeamCity, the page checks Console, API, and Web for pending changes on the selected release branch. API and Web are checked directly. For Console, Pulseboard reads the setup configuration's snapshot-dependency graph and checks the setup plus every dependency configuration that the Console trigger actually builds. Unrelated sibling configurations are excluded because triggering the setup cannot consume their pending changes. Duplicate commits present in more than one dependency are counted once, and active Console builds are collected across the same graph. Pulseboard also compares the latest successful dependency builds for the selected branch with the builds included in the latest successful Console snapshot chain. Newer dependency builds are shown separately from pending source changes, including when they finish before the Console build itself finishes. Console trigger requests also pass the numeric release version as both `reverse.dep.*.system.Version` and `system.Version` TeamCity properties.

**Trigger build** appears when that component has pending changes or newer dependency builds and no queued or running build on the selected release branch. For a custom version, the confirmation identifies both the exact custom branch and the configured release. The API independently validates custom versions, rechecks pending activity on that branch, and supplies the validated branch to TeamCity. Console triggers the setup build, allowing TeamCity to run its required dependency chain. Duplicate submissions are rejected and the dashboard polls the queued build through completion.

The TeamCity token therefore needs read access to build configurations, snapshot dependencies, changes, and builds, plus permission to queue the three component configurations and configured deployment pipelines. Pulseboard never sends TeamCity credentials or tokens to the browser.

## GitLab merge request approvals

The **Approvals** navigation item opens the list below the overview summary. Set `GITLAB_APPROVAL_PROJECT_IDS` in `.env` to the comma-separated numeric IDs of all projects to check, then restart the API. Pipeline monitoring continues to use its separate `GITLAB_PROJECT_ID`. Every page of open requests is checked for each approval project, and each row identifies its project. Requests with the same MR number in different projects remain separate.

The **Assigned to me** section lists open merge requests assigned to the account behind `GITLAB_APPROVAL_TOKEN` (or `GITLAB_TOKEN` when no approval token is set). It covers all projects accessible to that account and all target branches, regardless of Code Freeze rules or the configured approval project and branch filters. Drafts are included. Each request receives the same AI diff review described below, including drafts; unavailable or incomplete reviews are shown in the row. The section links to GitLab for any further action.

The list shows only requests where another user has already completed the normal required approval (`any_approver`), and the token owner is eligible for a still-pending additional regular rule named **Code Freeze Approval Rule**, optionally followed by a version suffix such as `11.8.4.0`. Matching is case-insensitive. Requests with only the normal approval rule, unrelated rules, incomplete normal approvals, satisfied Code Freeze rules, or the operator's existing approval are excluded. Group eligibility is supported. The same conditions are rechecked before an approval is submitted.

GitLab's current MR rules determine whether the Code Freeze rule applies; Pulseboard does not infer a freeze date or assume the TeamCity branch is the GitLab target branch. Set `GITLAB_APPROVAL_TARGET_BRANCH` to one branch or a comma-separated list, such as `release/11.8.5,release/11.8.6`, if the list should cover only particular release branches.

Use a personal access token belonging to the approver, with `api` scope for the **Approve** action. Set it in `GITLAB_APPROVAL_TOKEN` to keep pipeline monitoring on a separate read-only `GITLAB_TOKEN`, or use the existing token if it already belongs to the approver and has that scope. The page displays the actual account used. This is a single-operator dashboard: anyone with dashboard access can approve as that configured account. Tokens remain on the server.

Each row links to the merge request for review and shows the author, source and target branches, commit, and outstanding rules. Clicking **Approve** asks for confirmation of that request, commit, and account. The API rechecks identity, eligibility, branch, and current commit before submitting approval with the reviewed SHA. It records approval only; it never merges a request. Drafts and requests still being processed cannot be approved from the list. GitLab re-authentication requirements must be completed in GitLab.

Set `AI_PROVIDER=openai` with `OPENAI_API_KEY`, or `AI_PROVIDER=groq` with `GROQ_API_KEY`, to add an AI review to each approval candidate. If `AI_PROVIDER` is omitted and only one provider key is configured, Pulseboard selects that provider automatically. It fetches the merge-request diff, sends it to the selected provider's Responses API with `store: false`, and displays only high-confidence critical suggestions: issues likely to cause a security vulnerability, data loss or corruption, a production outage, or materially incorrect production behavior. Style, maintainability, optimization, test coverage, documentation, speculative concerns, and lower-severity findings are excluded. Reviews are cached by project, merge request, commit SHA, provider, and model, so normal dashboard refreshes do not repeat a review unless the commit changes. Temporary rate limits are retried up to twice using `Retry-After` or bounded exponential backoff; quota, credit, and spend-limit errors are reported without futile retries. Failed reviews have a one-minute cooldown to prevent auto-refresh from amplifying a limit. Diff truncation and unavailable reviews are shown explicitly. AI review is advisory; the operator remains responsible for reviewing the merge request and deciding whether to approve it.

The list refreshes automatically and after approval. Failed or incomplete checks are shown explicitly, rather than being presented as an empty queue. Approval actions use the existing dashboard authentication and request verification header, reject concurrent duplicate actions, and produce structured audit logs. Approval-rule inspection requires GitLab Premium or Ultimate; see the [GitLab approval API](https://docs.gitlab.com/api/merge_request_approvals/).

The approvals page also refreshes when you return to the tab or app on your phone. To receive Discord alerts even while Pulseboard is closed, configure the following in the API's `.env` and restart it:

```dotenv
CODE_FREEZE_APPLIED=true
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/your-id/your-token
PULSEBOARD_PUBLIC_URL=https://pulseboard.example.com
GITLAB_APPROVAL_POLL_SECONDS=60
# Optional: mention your Discord account to request a personal notification.
DISCORD_APPROVAL_USER_ID=
```

`CODE_FREEZE_APPLIED` enables background alerts; it does not create or change GitLab approval rules. Set it to `false` and restart when the freeze ends. Manual approvals and page refreshes remain available. Use a Pulseboard origin reachable from your phone, including VPN access if required. Discord alerts link to `/approvals#mr-projectId-iid`, where the matching row is highlighted. The existing sign-in and approval confirmation still apply; opening a link never approves anything.

The API checks immediately on startup and then waits the configured interval (10–3600 seconds, default 60) after each check. The first check alerts for existing ready requests too. Drafts and requests still being processed wait until ready. Each account/project/MR/commit is notified once while pending; new commits or requests that leave and later return to the queue can alert again. Incomplete GitLab checks preserve notification history, and failed Discord deliveries retry on the next check. Checks skip AI reviews. Delivery uses Discord's [webhook API](https://docs.discord.com/developers/resources/webhook#execute-webhook) with confirmation enabled and mentions restricted to the optional configured account. Phone push delivery also depends on your Discord notification settings.

Notification history is stored at `GITLAB_APPROVAL_NOTIFICATION_PATH` (default `data/approval-notifications.json`), inside the existing persistent Docker data volume. Run one API instance against this file. A crash after Discord accepts a message but before history is saved can cause a duplicate. Delivery failures are recorded as `approval_notification_failed` in API logs. The runtime webhook must be configured separately from the GitHub Actions secret used for image publish notifications.

## Active Directory passwords

Open **AD passwords** in the navigation for these actions:

1. **Expired / expiring within 7 days** lists enabled users with expired passwords first, then users required to change their password at next sign-in, then passwords expiring within the following seven days. Dated expiries are sorted earliest first. Filter by name, username, or email. Disabled accounts and passwords that never expire are excluded from this view.
2. **Find a user / reset password** searches by partial first name, surname, display name, username, UPN, or email. It shows expiry date, days remaining (rounded up for future expiry), and last password change. Expired, never-expiring, unavailable, and change-at-next-sign-in states are shown explicitly. Disabled users are included and labeled. Both list views have a **Show expired users** toggle, enabled by default. Turning it off immediately hides expired rows and updates the displayed count; users required to change their password at next sign-in remain visible.
3. Select **Reset password** on one user. Leave the new password blank to generate 12 random characters including uppercase, lowercase, numbers, and symbols. To override, enter and confirm a custom password of exactly 12 characters. Confirm the selected account, then show or copy the successful password before dismissing or leaving the page. AD still enforces its own complexity, history, and minimum-length policy; a policy requiring more than 12 characters will reject the reset.

Configure these server-side settings in `.env`, then restart the API:

| Setting | Purpose |
| --- | --- |
| `AD_SERVER` / `AD_BASE_DN` | Domain controller hostname (without a URL scheme) and user search base; the example uses the domain from the standalone script |
| `AD_BIND_USER` / `AD_BIND_PASSWORD` | Account used for directory reads and delegated password resets; use a UPN such as `operator@ad.veniosystems.com` |
| `AD_AUTH` / `AD_USE_SSL` / `AD_PORT` | `SIMPLE`, `true`, and `636` by default; this feature requires LDAPS and does not use NTLM |
| `LDAP_VERIFY_CERT` | Defaults to `true`; `false` supports the standalone script's self-signed test setup |
| `LDAP_CA_CERT_FILE` | Optional PEM CA certificate file trusted for LDAPS; use a path readable by the API, or a read-only mount in Docker |
| `FORCE_CHANGE_AT_NEXT_LOGON` | Defaults to `false`, matching the standalone script |
| `UNLOCK_ACCOUNT_AFTER_RESET` | Defaults to `true`, matching the standalone script |

The API host needs network access to the domain controller. No Python or AD PowerShell module is required. Credentials stay on the server. As with the other controls, anyone with dashboard access acts through the configured account, which needs directory read access and delegated **Reset Password** permissions (plus write permissions for `pwdLastSet` / `lockoutTime` when those options are enabled). Keep the dashboard behind its configured authentication and HTTPS.

Queries read all LDAP result pages within a bounded timeout. Successful user-list results are cached by view and search for 24 hours; **Refresh users** bypasses the cache, and a confirmed password reset clears it. The seven-day window is evaluated locally using AD's [computed per-user password expiry](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-adts/f9e9b7e2-c7ac-4db6-ba38-71d9696981e9), which incorporates the effective password policy. Dates are returned in UTC and displayed in the browser's time zone. Missing expiry values and referrals are reported as incomplete results. Password values are never cached.

Resets resolve the selected user's `objectGUID` again within the configured search base using a binary equality filter that preserves all 16 ID bytes, then verify the account name before writing. Multiple name-search matches do not prevent resetting the selected account. Resets use AD's [password reset encoding over LDAPS](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-adts/6e803168-f140-4d23-b2d3-c3a8ab5917d2). Concurrent resets for the same user are rejected. A confirmed reset remains successful if a subsequent unlock or change-at-next-sign-in operation fails; the result includes the password and an explicit warning. Connection failures during the password write report an unconfirmed outcome and are never automatically retried. Passwords are returned only in the reset response with `Cache-Control: no-store`, held only in page memory, and excluded from audit logs.

API endpoints: `GET /api/ad/users?view=expiring&q=...`, `GET /api/ad/users?view=search&q=...`, and `POST /api/ad/reset-password` with JSON `{ "userId": "<selected objectGUID hex>", "accountName": "<selected username>", "password": "" }`. The reset endpoint requires the existing `X-Pulseboard-Request: 1` verification header and dashboard authentication.

In `.env`, a domain-qualified AD username uses one literal backslash (`DOMAIN\username`), not the doubled backslash used in Python string literals. Certificate trust, expired certificates, hostname mismatches, DNS failures, and refused or blocked connections now have distinct error messages.

## Service control

When `TEAMCITY_SERVICE_BUILD_TYPE_ID` is configured, status queries and actions are queued through that dedicated TeamCity build. Add [server/teamcity-service-control.ps1](server/teamcity-service-control.ps1) as a Windows PowerShell build step and store `env.SERVICE_USERNAME` and `env.SERVICE_PASSWORD` as secure TeamCity parameters.

The API sends these build parameters:

- `env.PULSEBOARD_SERVICE_ACTION`: `status`, `start`, `stop`, or `restart_iis`
- `env.PULSEBOARD_TARGET_SERVER`, `env.PULSEBOARD_SERVER_NAME`, and `env.PULSEBOARD_SERVICE_NAME` for an action
- `env.PULSEBOARD_SERVICE_INVENTORY` for a batched status query

The script emits `PULSEBOARD_SERVICE_STATUS|server|service|status` markers and `PULSEBOARD_DISK_STATUS|server|volume|totalBytes|freeBytes` markers for fixed disks. The `restart_iis` action runs `iisreset.exe /restart /timeout:60` on the selected test server. Successful status results are cached for 30 seconds. Service and IIS API actions are audit-logged and duplicate requests are temporarily rejected. The Test machines page no longer displays service controls; deployment verification still requests service status.

The TeamCity step should execute the canonical script file from this repository. Service lists are serialized to JSON before `Invoke-Command` and explicitly flattened after deserialization. This extra flattening is required because Windows PowerShell 5.1 returns a top-level JSON array as one nested `Object[]`, while PowerShell 7 enumerates it. Without it, multiple services and server names collapse into space-separated values.

Without TeamCity service control, the API can use direct PowerShell remoting when `SERVICE_CHECKS_ENABLED=true` and the service account credentials are configured.

## Production with Docker

Pushes to `main` build and publish `pulseboard:latest` and a commit-tagged image to Docker Hub. To receive a Discord notification after a successful publish, create an incoming webhook for the destination channel and save its URL as the `DISCORD_WEBHOOK_URL` GitHub Actions repository secret. The existing `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets are still required for publishing.

For repeat deployments on the Linux server, copy [scripts/deploy-pulseboard.sh](scripts/deploy-pulseboard.sh) into `/home/sus/apps/pulseboard` alongside `docker-compose.yml` and `.env`, then make it executable:

```bash
cd /home/sus/apps/pulseboard
chmod 750 deploy-pulseboard.sh
./deploy-pulseboard.sh
```

Run it after the Docker workflow finishes whenever `main` changes. With no argument it pulls and deploys `latest`; pass the commit SHA shown in the Docker/Discord notification to pin a specific published image:

```bash
./deploy-pulseboard.sh fd78d51abddc2c83d4378278829eb20ebaa2568c
```

The script validates the Compose configuration, pulls the selected image, recreates the service without removing its persistent volume, and waits up to three minutes for the container health check. Set `PULSEBOARD_DIR` if the Compose project is stored somewhere other than `/home/sus/apps/pulseboard`, or `DEPLOY_TIMEOUT_SECONDS` to change the health-check wait from 10 to 600 seconds. `PULSEBOARD_IMAGE` can override the default `gpsushil/pulseboard` repository.

If the pull fails, the script stops before changing the running service and prints DNS troubleshooting steps. To explicitly repair DNS, find your active Ethernet/Wi-Fi profile with `nmcli -f NAME,DEVICE,TYPE connection show --active`, then run:

```bash
./deploy-pulseboard.sh --repair-dns "Wired connection 1"
```

Replace the example name with your connection's NAME. The flag tests public DNS, persistently sets that profile's DNS to `1.1.1.1` and `8.8.8.8`, ignores DHCP DNS, and reapplies the device settings. If Tailscale resolvers are configured in `/etc/resolv.conf`, it also disables Tailscale-managed DNS on this host; Tailscale stays connected, but the host stops using MagicDNS/private DNS. The flag requires sudo/root, `nmcli`, `nslookup`, and `timeout`. Omit it for normal deployments, which do not change network settings. Use `./deploy-pulseboard.sh --help` to see usage.

```powershell
docker compose up --build -d
docker compose ps
```

Compose binds to `127.0.0.1` by default. Put an HTTPS reverse proxy or load balancer in front of it. If direct network exposure is intentional, set `PULSEBOARD_BIND_ADDRESS` explicitly and enforce firewall rules. Basic credentials must never travel over plain HTTP.

Compose mounts the host `.env` at `/app/.env` so edits persist and are reloaded by UI restarts. The file must already exist and be readable and writable by the container's `node` user (UID 1000). On Linux, grant that user access without making secrets world-readable, for example `sudo setfacl -m u:1000:rw .env` on an ACL-enabled filesystem. Keep the file readable by the host deployment user as well. Existing deployments must install the updated Compose file and recreate the container once; the former `env_file` injection cannot reload settings from disk. Use dotenv quoting for values containing `#` or newlines. Host-side editors that replace the file's inode require recreating the container to refresh its bind mount.

The runtime container:

- runs as the unprivileged `node` user;
- uses a read-only filesystem with a bounded temporary filesystem;
- drops Linux capabilities and prevents privilege escalation;
- includes a `/healthz` image health check;
- handles `SIGTERM` with a bounded graceful shutdown;
- rotates local JSON logs through Compose.

Long-running status checks may wait for a TeamCity agent. Pulseboard allows the configured TeamCity status timeout plus a 60-second response margin. If a reverse proxy is used, set its upstream response/read timeout to at least the same value (240 seconds with the default TeamCity setting). The API keeps upstream HTTP connections alive for 65 seconds and allows 70 seconds for complete request headers to avoid proxy connection-reuse races.

Useful probes:

```powershell
Invoke-RestMethod http://localhost:3001/healthz
Invoke-RestMethod http://localhost:3001/readyz
```

`/healthz` reports process liveness. `/readyz` validates that both private inventory files can be read. Both are intentionally unauthenticated for orchestrator probes; all `/api/*` endpoints require the configured dashboard authentication.

For a service query from PowerShell:

```powershell
$credential = Get-Credential
Invoke-RestMethod `
  -Uri 'https://pulseboard.example.com/api/servers/Dev-QC01/services/VenioSearchService?refresh=1' `
  -Authentication Basic `
  -Credential $credential
```

## Deployment checklist

- Replace all example passwords and access tokens; use your platform secret store where possible.
- Terminate TLS before Pulseboard and keep the container port private.
- Grant the Windows service account only the remoting and service permissions it needs.
- Use read-only GitLab access for pipeline monitoring; use the approver's personal token with `api` scope for approval actions and restrict dashboard access to that operator. Grant the TeamCity token only the queue permissions required by component builds, service control, and the configured deployment pipelines.
- Confirm `/healthz` and `/readyz`, then run a non-destructive service status query.
- Forward the structured JSON stdout/stderr logs to the production log platform.
- Back up and review `config/servers.json` and `config/infrastructure-servers.json` as controlled operational configuration.
