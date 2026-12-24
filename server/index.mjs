import { envFilePath, launchEnvironment } from './load-env.mjs'
import { execFile } from 'node:child_process'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { approveGitLabMergeRequest, getGitLabApprovalSummary, GitLabApprovalError, listAssignedGitLabMergeRequests, listGitLabApprovals, listOpenGitLabMergeRequests, readApprovalRequest } from './gitlab-approvals.mjs'
import { approvalNotificationSettings, createApprovalNotifier } from './approval-notifications.mjs'
import { createStorageMonitor, storageNotificationSettings } from './storage-monitor.mjs'
import { adPasswords, AdPasswordError, readAdResetRequest } from './ad-passwords.mjs'
import { createDeploymentScheduler, DeploymentScheduleError, readScheduleRequest } from './deployment-schedules.mjs'
import { createDeploymentJiraLabeler } from './deployment-jira.mjs'
import { createScheduledJobManager, readScheduledJobRequest, ScheduledJobError } from './scheduled-jobs.mjs'
import { readRecentSqlError, sqlErrorChecksEnabled } from './sql-errors.mjs'
import { createInfrastructureMonitor, pingHost, readInfrastructureInventory } from './infrastructure-status.mjs'
import { controlEc2Instance, ec2ControlEnabled, validateEc2ControlConfig } from './ec2-control.mjs'
import { createEc2Scheduler, Ec2ScheduleError } from './ec2-schedules.mjs'
import { checkEnvironment, createEnvironmentStore, EnvironmentError, readEnvironmentRequest } from './environment.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.join(root, '..')
const inventoryPath = process.env.INVENTORY_PATH
  ? path.resolve(projectRoot, process.env.INVENTORY_PATH)
  : path.join(projectRoot, 'config', 'servers.json')
const infrastructureInventoryPath = process.env.INFRASTRUCTURE_INVENTORY_PATH
  ? path.resolve(projectRoot, process.env.INFRASTRUCTURE_INVENTORY_PATH)
  : path.join(projectRoot, 'config', 'infrastructure-servers.json')
const distPath = path.join(root, '..', 'dist')
const port = Number.parseInt(process.env.API_PORT || '3001', 10)
const host = process.env.API_HOST || '0.0.0.0'
const powershellCommand = process.env.POWERSHELL_BIN || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh')
const serviceActionLocks = new Map()
const deploymentActionLocks = new Map()
const componentBuildActionLocks = new Map()
const teamCityDependencyCache = new Map()
const infrastructureActionLocks = new Map()
let shuttingDown = false
const instanceId = randomUUID()
const environmentStore = createEnvironmentStore(envFilePath, (content) => checkEnvironment(content, launchEnvironment))
const startupEnvironment = await environmentStore.read()
const restartSupported = Boolean(process.send && !process.argv.includes('--check-config'))

const infrastructureMonitor = createInfrastructureMonitor({ inventoryPath: infrastructureInventoryPath })
const storageMonitor = createStorageMonitor({
  inventory: () => readInfrastructureInventory(infrastructureInventoryPath),
  checkVolumes: async (server) => {
    const result = await getTeamCityMachineStatus([{ ...server, storageOnly: true }], { serverName: server.name, force: true })
    return result?.disks.get(serverStatusCacheKey(server.name)) || []
  },
  filePath: path.resolve(projectRoot, 'data/storage-notifications.json'),
  audit: (event, details) => log(event.endsWith('_failed') ? 'warn' : 'info', event, details),
})
const approvalNotifier = createApprovalNotifier({
  filePath: path.resolve(projectRoot, process.env.GITLAB_APPROVAL_NOTIFICATION_PATH || 'data/approval-notifications.json'),
  listApprovals: listGitLabApprovals,
  audit: (message, details) => log(message.endsWith('_failed') ? 'warn' : 'info', message, details),
})

const deploymentScheduler = createDeploymentScheduler({
  filePath: () => path.resolve(projectRoot, process.env.DEPLOYMENT_SCHEDULE_PATH || 'data/deployment-schedules.json'),
  getServer: async (name) => (await readInventory()).find((server) => server.name === name),
  getBuild: getTeamCityBuildProgress,
  getLatestDeployment: async (server) => (await getFinishedDeploymentRuns(server))[0],
  labelDeployment: createDeploymentJiraLabeler({ getTeamCityJson, getTeamCityBuildLog, parseDeploymentBuildLogDetails, teamCityComponentBuildTypes }),
  isDeploymentBusy: isTeamCityDeploymentBusy,
  queueDeployment: async (server, schedule) => {
    const result = await queueTeamCityDeployment(server, schedule.id)
    if (result.status === 'queued') deploymentActionLocks.set(serverStatusCacheKey(server.name), { buildId: result.buildId, startedAt: Date.now() })
    return result
  },
  teamCityUrl: () => integrationConfigured('TEAMCITY') ? process.env.TEAMCITY_URL.replace(/\/$/, '') : undefined,
  audit: (message, details) => log('info', message, details),
})

const scheduledJobManager = createScheduledJobManager({
  filePath: () => path.resolve(projectRoot, process.env.SCHEDULED_JOBS_PATH || 'data/scheduled-jobs.json'),
  timeZone: () => process.env.SCHEDULED_JOB_TIME_ZONE || process.env.TZ || 'Asia/Kathmandu',
  powershellCommand: () => process.env.POWERSHELL_BIN || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh'),
  pythonCommand: () => process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python.exe' : 'python3'),
  timeoutMs: () => Number.parseInt(process.env.SCHEDULED_JOB_TIMEOUT_MS || '900000', 10),
  audit: (message, details) => log(details?.status === 'failed' || message.endsWith('_failed') ? 'warn' : 'info', message, details),
})

const ec2Scheduler = createEc2Scheduler({
  filePath: () => path.resolve(projectRoot, process.env.EC2_SCHEDULE_PATH || 'data/ec2-schedules.json'),
  timeZone: () => process.env.SCHEDULED_JOB_TIME_ZONE || process.env.TZ || 'Asia/Kathmandu',
  getServer: async (name) => (await readInfrastructureInventory(infrastructureInventoryPath)).find((server) => server.name === name),
  execute: async (server, action) => {
    if (!ec2ControlEnabled()) throw new Error('EC2 instance control is disabled')
    const key = server.instanceId.toLowerCase()
    if ((infrastructureActionLocks.get(key) || 0) > Date.now()) throw new Error('Another EC2 action is in progress')
    infrastructureActionLocks.set(key, Infinity)
    try { const result = await controlEc2Instance(server.instanceId, action); infrastructureActionLocks.set(key, Date.now() + 15000); return result }
    catch (error) { infrastructureActionLocks.delete(key); throw error }
  },
  audit: (message, details) => log(message.endsWith('_failed') || details?.status === 'failed' ? 'warn' : 'info', message, details),
})

const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function log(level, message, details = {}) {
  const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...details })
  const target = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
  target(entry)
}

function configuredValue(name) {
  const value = process.env[name]
  return value && value.trim() ? value.trim() : undefined
}

function authenticationMode() {
  return (configuredValue('AUTH_MODE') || (process.env.NODE_ENV === 'production' ? 'basic' : 'none')).toLowerCase()
}

function autoRefreshSeconds() {
  return Number.parseInt(process.env.AUTO_REFRESH_SECONDS || '30', 10)
}

function teamCityServiceStatusTimeoutMs() {
  return Number.parseInt(process.env.TEAMCITY_SERVICE_STATUS_TIMEOUT_MS || '180000', 10)
}

function diskWarningPercentFree() {
  return Number.parseInt(process.env.DISK_WARNING_PERCENT_FREE || '20', 10)
}

function diskCriticalPercentFree() {
  return Number.parseInt(process.env.DISK_CRITICAL_PERCENT_FREE || '10', 10)
}

function validateRuntimeConfig() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('API_PORT must be an integer between 1 and 65535')
  if (!Number.isInteger(autoRefreshSeconds()) || autoRefreshSeconds() < 10 || autoRefreshSeconds() > 3600) {
    throw new Error('AUTO_REFRESH_SECONDS must be an integer between 10 and 3600')
  }
  if (!Number.isInteger(teamCityServiceStatusTimeoutMs()) || teamCityServiceStatusTimeoutMs() < 10000 || teamCityServiceStatusTimeoutMs() > 900000) {
    throw new Error('TEAMCITY_SERVICE_STATUS_TIMEOUT_MS must be an integer between 10000 and 900000')
  }
  const scheduledJobTimeoutMs = Number.parseInt(process.env.SCHEDULED_JOB_TIMEOUT_MS || '900000', 10)
  if (!Number.isInteger(scheduledJobTimeoutMs) || scheduledJobTimeoutMs < 1000 || scheduledJobTimeoutMs > 86400000) {
    throw new Error('SCHEDULED_JOB_TIMEOUT_MS must be an integer between 1000 and 86400000')
  }
  if (!Number.isInteger(diskCriticalPercentFree()) || !Number.isInteger(diskWarningPercentFree())
    || diskCriticalPercentFree() < 1 || diskWarningPercentFree() > 99
    || diskCriticalPercentFree() >= diskWarningPercentFree()) {
    throw new Error('Disk thresholds must be integers with 1 <= DISK_CRITICAL_PERCENT_FREE < DISK_WARNING_PERCENT_FREE <= 99')
  }
  if (!['none', 'basic'].includes(authenticationMode())) throw new Error('AUTH_MODE must be either "basic" or "none"')
  if (authenticationMode() === 'basic' && (!configuredValue('DASHBOARD_USERNAME') || !configuredValue('DASHBOARD_PASSWORD'))) {
    throw new Error('DASHBOARD_USERNAME and DASHBOARD_PASSWORD are required when AUTH_MODE=basic')
  }
  if (authenticationMode() === 'basic' && (configuredValue('DASHBOARD_PASSWORD').length < 16 || /^replace-with/i.test(configuredValue('DASHBOARD_PASSWORD')))) {
    throw new Error('DASHBOARD_PASSWORD must be at least 16 characters and must not be a placeholder')
  }
  if (process.env.NODE_ENV === 'production' && authenticationMode() === 'none') {
    throw new Error('AUTH_MODE=none is not allowed when NODE_ENV=production')
  }
  validateEc2ControlConfig()
}

function secureEqual(actual, expected) {
  const actualBuffer = Buffer.from(String(actual))
  const expectedBuffer = Buffer.from(String(expected))
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer)
}

function isAuthorized(request) {
  if (authenticationMode() === 'none') return true
  const authorization = request.headers.authorization || ''
  if (!authorization.startsWith('Basic ')) return false
  try {
    const credentials = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
    const separator = credentials.indexOf(':')
    if (separator < 0) return false
    return secureEqual(credentials.slice(0, separator), configuredValue('DASHBOARD_USERNAME'))
      && secureEqual(credentials.slice(separator + 1), configuredValue('DASHBOARD_PASSWORD'))
  } catch {
    return false
  }
}

function applySecurityHeaders(request, response) {
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'")
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('X-Frame-Options', 'DENY')
  if (request.socket.encrypted || (process.env.TRUST_PROXY === 'true' && request.headers['x-forwarded-proto'] === 'https')) {
    response.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
}

const runPowerShell = (script, args = [], { logErrors = true } = {}) => new Promise((resolve) => {
  const environment = { ...process.env }
  args.forEach((value, index) => { environment[`PULSEBOARD_ARG_${index}`] = String(value) })
  execFile(powershellCommand, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 15000, env: environment }, (error, stdout, stderr) => {
    const output = stdout.trim()
    const errorOutput = stderr.trim()
    const details = [error?.message, errorOutput].filter(Boolean).join('\n')
    if (details && logErrors) console.error(`[PowerShell] ${details}`)
    resolve({ ok: !error && !errorOutput, output })
  })
})

const serviceChecksEnabled = () => process.env.SERVICE_CHECKS_ENABLED === 'true'
const credentialsConfigured = () => serviceChecksEnabled() && Boolean(process.env.SERVICE_USERNAME && process.env.SERVICE_PASSWORD)
const integrationConfigured = (name) => Boolean(process.env[`${name}_URL`] && process.env[`${name}_TOKEN`])
const teamCityServiceConfigured = () => integrationConfigured('TEAMCITY') && Boolean(process.env.TEAMCITY_SERVICE_BUILD_TYPE_ID)
const teamCityStatusCache = { entries: new Map(), pending: new Map() }

function getCurrentRelease(override) {
  const defaultValue = configuredValue('CURRENT_RELEASE')
  const value = override || defaultValue
  return {
    provider: 'Environment',
    status: value ? 'configured' : 'unknown',
    value,
    defaultValue,
    isOverride: Boolean(override && override !== defaultValue),
    pipeline: configuredValue('CURRENT_RELEASE_PIPELINE'),
    environment: configuredValue('CURRENT_RELEASE_ENVIRONMENT') || 'QA',
    ...(value ? {} : { reason: 'CURRENT_RELEASE is not configured' }),
  }
}

async function getGitLabPipeline(ref) {
  if (!integrationConfigured('GITLAB') || !process.env.GITLAB_PROJECT_ID) return { provider: 'GitLab', status: 'unknown', reason: 'GitLab is not configured' }
  try {
    const url = new URL(`${process.env.GITLAB_URL.replace(/\/$/, '')}/api/v4/projects/${encodeURIComponent(process.env.GITLAB_PROJECT_ID)}/pipelines`)
    url.searchParams.set('per_page', '1')
    if (ref) url.searchParams.set('ref', ref)
    const response = await fetch(url, { headers: { 'PRIVATE-TOKEN': process.env.GITLAB_TOKEN }, signal: AbortSignal.timeout(10000) })
    if (!response.ok) return { provider: 'GitLab', status: 'unknown', reason: `GitLab returned ${response.status}` }
    const pipelines = await response.json()
    const pipeline = pipelines[0]
    if (!pipeline) return { provider: 'GitLab', status: 'unknown', reason: 'No pipelines found' }
    return { provider: 'GitLab', status: pipeline.status, id: pipeline.id, ref: pipeline.ref, webUrl: pipeline.web_url, updatedAt: pipeline.updated_at }
  } catch {
    return { provider: 'GitLab', status: 'unknown', reason: 'Unable to reach GitLab' }
  }
}

function currentTeamCityBranch() {
  return configuredValue('CURRENT_RELEASE')
}

function teamCityRequestHeaders() {
  return { Accept: 'application/json', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` }
}

const teamCityRequestTimeoutMs = 10000

async function getTeamCityJson(relativeUrl, context = {}) {
  try {
    const response = await fetch(`${process.env.TEAMCITY_URL.replace(/\/$/, '')}${relativeUrl}`, {
      headers: teamCityRequestHeaders(),
      signal: AbortSignal.timeout(teamCityRequestTimeoutMs),
    })
    if (!response.ok) {
      const error = new Error(`TeamCity returned ${response.status}`)
      error.teamCityDetails = { ...context, type: 'HTTP error', httpStatus: response.status }
      throw error
    }
    try {
      return await response.json()
    } catch (cause) {
      if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') throw cause
      const error = new Error('TeamCity returned an invalid JSON response')
      error.teamCityDetails = { ...context, type: 'Invalid response' }
      throw error
    }
  } catch (error) {
    if (error?.teamCityDetails) throw error
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    const wrapped = new Error(timeout ? `TeamCity request timed out after ${teamCityRequestTimeoutMs / 1000} seconds` : 'Unable to connect to TeamCity')
    const code = error?.cause?.code
    wrapped.teamCityDetails = {
      ...context,
      type: timeout ? 'Timeout' : 'Connection error',
      ...(timeout ? { timeoutMs: teamCityRequestTimeoutMs } : {}),
      ...(!timeout && typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? { code } : {}),
    }
    throw wrapped
  }
}

function teamCityBuildTypeUrl(buildTypeId, branch) {
  const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
  return `${baseUrl}/buildConfiguration/${encodeURIComponent(buildTypeId)}?branch=${encodeURIComponent(branch)}`
}

function teamCitySourceName(buildType) {
  const pathParts = String(buildType.projectName || '').split(' / ').filter(Boolean)
  return pathParts.at(-1) || buildType.name || buildType.id
}

async function getTeamCityBuildTypeDetails(buildTypeId) {
  const locator = encodeURIComponent(`id:${buildTypeId}`)
  const fields = encodeURIComponent('id,name,projectName,projectId,webUrl,snapshot-dependencies(snapshot-dependency(source-buildType(id,name,projectName,projectId,webUrl)))')
  const data = await getTeamCityJson(`/app/rest/buildTypes/${locator}?fields=${fields}`, { operation: 'Read build configuration dependencies', buildTypeId })
  const dependencies = (data['snapshot-dependencies']?.['snapshot-dependency'] || [])
    .map((dependency) => dependency['source-buildType'])
    .filter((dependency) => dependency?.id)
  return {
    buildTypeId: data.id || buildTypeId,
    name: teamCitySourceName(data),
    projectName: data.projectName,
    webUrl: data.webUrl,
    dependencies,
  }
}

async function getTeamCityDependencyGraph(buildTypeId) {
  const cached = teamCityDependencyCache.get(buildTypeId)
  if (cached?.expiresAt > Date.now()) return cached.sources

  const sources = []
  const visited = new Set()
  let frontier = [buildTypeId]
  while (frontier.length) {
    const batch = [...new Set(frontier.filter((id) => !visited.has(id)))]
    frontier = []
    batch.forEach((id) => visited.add(id))
    const details = await Promise.all(batch.map((id) => getTeamCityBuildTypeDetails(id)))
    sources.push(...details.map(({ dependencies: _dependencies, ...source }) => source))
    for (const detail of details) {
      for (const dependency of detail.dependencies) {
        if (!visited.has(dependency.id)) frontier.push(dependency.id)
      }
    }
    if (visited.size > 50) throw new Error('Console dependency graph is unexpectedly large')
  }

  teamCityDependencyCache.set(buildTypeId, { expiresAt: Date.now() + 5 * 60 * 1000, sources })
  return sources
}

async function getTeamCityPendingChanges(source, branch) {
  const locator = encodeURIComponent(`buildType:(id:${source.buildTypeId}),pending:true,branch:(name:${branch}),count:1000`)
  const fields = encodeURIComponent('count,nextHref,change(id,version,date,username,webUrl)')
  const data = await getTeamCityJson(`/app/rest/changes?locator=${locator}&fields=${fields}`, { operation: 'Read pending changes', buildTypeId: source.buildTypeId })
  return {
    ...source,
    changes: data.change || [],
    pendingChanges: Number(data.count || 0),
    truncated: Boolean(data.nextHref),
  }
}

async function getLatestSuccessfulTeamCityBuild(buildTypeId, branch) {
  const locator = encodeURIComponent(`buildType:(id:${buildTypeId}),branch:(name:${branch}),state:finished,status:SUCCESS,personal:false,count:1`)
  const fields = encodeURIComponent('count,build(id,buildTypeId,branchName,startDate,finishDate,number,webUrl,snapshot-dependencies(count,nextHref,build(id,buildTypeId,branchName,startDate)))')
  const data = await getTeamCityJson(`/app/rest/builds?locator=${locator}&fields=${fields}`, { operation: 'Read latest successful build', buildTypeId })
  if (!Array.isArray(data.build) && data.count !== 0) throw new Error('TeamCity returned an invalid build list')
  const build = data.build?.[0]
  if (build && build.branchName !== branch) throw new Error('TeamCity returned a build from a different branch')
  return build
}

async function getTeamCitySnapshotBuilds(root) {
  const snapshots = new Map()
  const visited = new Set()
  let frontier = [root]
  while (frontier.length) {
    const batch = [...new Map(frontier.filter((build) => !visited.has(String(build.id))).map((build) => [String(build.id), build])).values()]
    frontier = []
    for (const build of batch) {
      if (!build.id || !build.buildTypeId) throw new Error('TeamCity snapshot details are incomplete')
      visited.add(String(build.id))
      if (visited.size > 100) throw new Error('Console build dependency chain is unexpectedly large')
      if (!snapshots.has(build.buildTypeId)) snapshots.set(build.buildTypeId, [])
      snapshots.get(build.buildTypeId).push(build)
    }
    const details = await Promise.all(batch.map(async (build) => {
      if (build['snapshot-dependencies']) return build
      const fields = encodeURIComponent('id,buildTypeId,branchName,startDate,snapshot-dependencies(count,nextHref,build(id,buildTypeId,branchName,startDate))')
      return getTeamCityJson(`/app/rest/builds/id:${encodeURIComponent(build.id)}?fields=${fields}`, { operation: 'Read build snapshot dependencies', buildTypeId: build.buildTypeId, buildId: build.id })
    }))
    for (const build of details) {
      const dependencies = build['snapshot-dependencies']
      if (!dependencies || (dependencies.count > 0 && !Array.isArray(dependencies.build)) || dependencies.nextHref) throw new Error('TeamCity snapshot details are incomplete')
      frontier.push(...(dependencies.build || []).filter((dependency) => !visited.has(String(dependency.id))))
    }
  }
  return snapshots
}

async function getPendingTeamCityDependencyBuilds(configuration, branch, sources) {
  const root = await getLatestSuccessfulTeamCityBuild(configuration.buildTypeId, branch)
  if (!root) throw new Error(`No successful ${configuration.label} build found on ${branch}; dependency builds cannot be compared`)
  const [snapshots, latestBuilds] = await Promise.all([
    getTeamCitySnapshotBuilds(root),
    Promise.all(sources.filter((source) => source.buildTypeId !== configuration.buildTypeId).map(async (source) => ({ source, build: await getLatestSuccessfulTeamCityBuild(source.buildTypeId, branch) }))),
  ])
  const pendingBuilds = []
  for (const { source, build } of latestBuilds) {
    if (!build) continue
    const sourceSnapshots = snapshots.get(source.buildTypeId) || []
    if (sourceSnapshots.some((snapshot) => !snapshot.branchName)) throw new Error(`Build branch unavailable for ${source.name}; dependency builds cannot be compared`)
    const included = sourceSnapshots.filter((snapshot) => snapshot.branchName === branch)
    if (included.some((snapshot) => String(snapshot.id) === String(build.id))) continue
    const latestDate = normalizeTeamCityDate(build.startDate)
    const includedDates = included.map((snapshot) => normalizeTeamCityDate(snapshot.startDate))
    if (!latestDate || includedDates.some((date) => !date)) throw new Error(`Build dates unavailable for ${source.name}; dependency builds cannot be compared`)
    if (includedDates.length && includedDates.some((date) => Date.parse(date) >= Date.parse(latestDate))) continue
    pendingBuilds.push({ buildTypeId: source.buildTypeId, name: source.name, id: build.id, number: build.number, webUrl: build.webUrl, includedBuildIds: included.map((snapshot) => snapshot.id) })
  }
  return pendingBuilds
}

function aggregatePendingChangeSources(sources) {
  const uniqueChanges = new Set()
  const pendingSources = []
  let truncated = false
  for (const source of sources) {
    const sourceChanges = new Set()
    for (const change of source.changes || []) {
      const key = change.id === undefined ? change.version : String(change.id)
      if (!key) continue
      sourceChanges.add(key)
      uniqueChanges.add(key)
    }
    const pendingChanges = Math.max(Number(source.pendingChanges || 0), sourceChanges.size)
    if (pendingChanges > 0) {
      pendingSources.push({
        buildTypeId: source.buildTypeId,
        name: source.name,
        pendingChanges,
        webUrl: source.webUrl,
      })
    }
    truncated ||= Boolean(source.truncated)
  }
  return { pendingChanges: uniqueChanges.size, pendingSources, truncated }
}

async function getTeamCityActiveBuilds(configuration, branch, sources) {
  const fields = encodeURIComponent('build(id,number,state,status,webUrl,startDate,queuedDate,buildTypeId,branchName)')
  const buildTypeIds = sources?.length ? sources.map((source) => source.buildTypeId) : [configuration.buildTypeId]
  const results = await Promise.all(buildTypeIds.flatMap((buildTypeId) => ['running', 'queued'].map(async (state) => {
    const locator = encodeURIComponent(`buildType:(id:${buildTypeId}),branch:(name:${branch}),state:${state},personal:false,count:10`)
    const data = await getTeamCityJson(`/app/rest/builds?locator=${locator}&fields=${fields}`, { operation: `Read ${state} builds`, buildTypeId })
    return (data.build || []).map((build) => ({
      id: build.id,
      number: build.number,
      state: build.state || state,
      status: build.status,
      webUrl: build.webUrl,
      startDate: build.startDate,
      queuedDate: build.queuedDate,
      buildTypeId: build.buildTypeId || buildTypeId,
      branch: build.branchName || branch,
    }))
  })))
  return filterTeamCityBuildsForBranch(results.flat(), branch)
}

function filterTeamCityBuildsForBranch(builds, branch) {
  return builds.filter((build) => !build.branch || build.branch === branch)
}

async function getTeamCityComponentActivity(configuration, branch) {
  const fallbackUrl = teamCityBuildTypeUrl(configuration.buildTypeId, branch)
  try {
    let sources = [{ buildTypeId: configuration.buildTypeId, name: configuration.label, webUrl: fallbackUrl }]
    if (configuration.includeDependencies) sources = await getTeamCityDependencyGraph(configuration.buildTypeId)
    const [sourceResults, builds, pendingBuilds] = await Promise.all([
      Promise.all(sources.map((source) => getTeamCityPendingChanges(source, branch))),
      getTeamCityActiveBuilds(configuration, branch, sources),
      configuration.includeDependencies ? getPendingTeamCityDependencyBuilds(configuration, branch, sources) : Promise.resolve([]),
    ])
    const pending = aggregatePendingChangeSources(sourceResults)
    const activeBuild = builds[0]
    return {
      key: configuration.key,
      label: configuration.label,
      buildTypeId: configuration.buildTypeId,
      webUrl: sources.find((source) => source.buildTypeId === configuration.buildTypeId)?.webUrl || fallbackUrl,
      checkedConfigurations: sources.length,
      ...pending,
      pendingBuilds,
      builds,
      activeBuild,
      status: activeBuild?.state || (pending.pendingChanges > 0 || pendingBuilds.length ? 'pending' : 'current'),
      canTrigger: (pending.pendingChanges > 0 || pendingBuilds.length > 0) && !activeBuild,
    }
  } catch (error) {
    return {
      key: configuration.key,
      label: configuration.label,
      buildTypeId: configuration.buildTypeId,
      webUrl: fallbackUrl,
      checkedConfigurations: 0,
      pendingChanges: 0,
      pendingSources: [],
      pendingBuilds: [],
      builds: [],
      status: 'unknown',
      canTrigger: false,
      reason: error instanceof Error ? error.message : 'Unable to read TeamCity activity',
      errorDetails: { ...(error?.teamCityDetails || { type: 'Activity error' }), branch, checkedAt: new Date().toISOString() },
    }
  }
}

async function getTeamCityBuild(selectedBranch) {
  if (!integrationConfigured('TEAMCITY')) return { provider: 'TeamCity', status: 'unknown', reason: 'TeamCity is not configured' }
  const branch = selectedBranch || currentTeamCityBranch()
  if (!branch) return { provider: 'TeamCity', status: 'unknown', reason: 'CURRENT_RELEASE is not configured' }

  const components = await Promise.all(teamCityComponentBuildTypes().map((configuration) => getTeamCityComponentActivity(configuration, branch)))
  const builds = components.flatMap((component) => component.builds.map((build) => ({ ...build, component: component.label })))
  const pendingChanges = components.reduce((total, component) => total + component.pendingChanges, 0)
  const pendingBuilds = components.reduce((total, component) => total + component.pendingBuilds.length, 0)
  const failedComponents = components.filter((component) => component.status === 'unknown')
  const status = builds.length ? 'running' : pendingChanges > 0 || pendingBuilds > 0 ? 'pending' : failedComponents.length === components.length ? 'unknown' : 'success'
  const reason = failedComponents.length
    ? `Activity unavailable for ${failedComponents.map((component) => component.label).join(', ')}`
    : pendingChanges > 0 || pendingBuilds > 0
      ? [pendingChanges ? `${pendingChanges} pending ${pendingChanges === 1 ? 'change' : 'changes'}` : '', pendingBuilds ? `${pendingBuilds} newer dependency ${pendingBuilds === 1 ? 'build' : 'builds'}` : ''].filter(Boolean).join(' · ')
      : 'No pending changes'
  return { provider: 'TeamCity', status, reason, branch, pendingChanges, pendingBuilds, components, builds }
}

async function getTeamCityAgentInventory() {
  if (!integrationConfigured('TEAMCITY')) return { status: 'unknown', reason: 'TeamCity is not configured', agents: [] }
  try {
    const fields = encodeURIComponent('agent(id,name,connected,enabled,authorized,ip,host,webUrl,build(id,number,state,status,webUrl,buildTypeId))')
    const data = await getTeamCityJson(`/app/rest/agents?fields=${fields}`)
    return { status: 'available', agents: data.agent || [] }
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error ? error.message : 'Unable to read TeamCity agents', agents: [] }
  }
}

function summarizeTeamCityAgentStatus(ip, inventory) {
  if (inventory?.status !== 'available') {
    return { status: 'unknown', instances: 0, connectedInstances: 0, runningBuilds: [], reason: inventory?.reason || 'TeamCity agent status is unavailable' }
  }
  const target = String(ip || '').trim().toLowerCase()
  const agents = inventory.agents.filter((agent) => String(agent.ip || '').trim().toLowerCase() === target)
  const connectedInstances = agents.filter((agent) => agent.connected).length
  const runningBuilds = agents
    .filter((agent) => agent.build && (agent.build.state === 'running' || agent.build.status === 'RUNNING'))
    .map((agent) => ({
      agentId: agent.id,
      agentName: agent.name,
      id: agent.build.id,
      number: agent.build.number,
      state: agent.build.state || 'running',
      status: agent.build.status,
      webUrl: agent.build.webUrl,
      buildTypeId: agent.build.buildTypeId,
    }))
  if (!agents.length) {
    return { status: 'unknown', instances: 0, connectedInstances: 0, runningBuilds, reason: `No TeamCity agent reports IP ${ip}` }
  }
  return {
    status: connectedInstances > 0 || runningBuilds.length > 0 ? 'online' : 'offline',
    instances: agents.length,
    connectedInstances,
    runningBuilds,
  }
}

function teamCityBuildPayload(buildTypeId, properties = [], comment = '', { branchName } = {}) {
  const payload = {
    buildType: { id: buildTypeId },
    comment: { text: comment },
  }
  if (properties.length) payload.properties = { property: properties }
  if (branchName) payload.branchName = branchName
  return payload
}

async function queueTeamCityBuild(buildTypeId, properties = [], comment = '', options = {}) {
  if (!integrationConfigured('TEAMCITY') || !buildTypeId) return { status: 'unknown', reason: 'TeamCity build is not configured' }
  try {
    const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
    const response = await fetch(`${baseUrl}/app/rest/buildQueue`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}`,
      },
      body: JSON.stringify(teamCityBuildPayload(buildTypeId, properties, comment, options)),
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return { status: 'unknown', reason: `TeamCity returned ${response.status}` }
    const build = await response.json()
    return { status: 'queued', buildId: build.id, buildNumber: build.number, webUrl: build.webUrl }
  } catch {
    return { status: 'unknown', reason: 'Unable to queue TeamCity build' }
  }
}

async function queueTeamCityServiceAction(server, service, action) {
  const serviceName = service.serviceKey || service.name
  const build = await queueTeamCityBuild(process.env.TEAMCITY_SERVICE_BUILD_TYPE_ID, [
    { name: 'env.PULSEBOARD_TARGET_SERVER', value: server.remoteHost || server.name },
    { name: 'env.PULSEBOARD_SERVER_NAME', value: server.name },
    { name: 'env.PULSEBOARD_SERVICE_NAME', value: serviceName },
    { name: 'env.PULSEBOARD_SERVICE_ACTION', value: action },
  ], `Pulseboard: ${action} ${serviceName} on ${server.name}`)
  return { ...build, action }
}

async function queueTeamCityIisRestart(server) {
  const build = await queueTeamCityBuild(process.env.TEAMCITY_SERVICE_BUILD_TYPE_ID, [
    { name: 'env.PULSEBOARD_TARGET_SERVER', value: server.remoteHost || server.name },
    { name: 'env.PULSEBOARD_SERVER_NAME', value: server.name },
    { name: 'env.PULSEBOARD_SERVICE_NAME', value: 'IIS' },
    { name: 'env.PULSEBOARD_SERVICE_ACTION', value: 'restart_iis' },
  ], `Pulseboard: restart IIS on ${server.name}`)
  return { ...build, action: 'restart_iis' }
}

async function queueTeamCityDeployment(server, scheduleId) {
  const parameters = server.deploymentParameters
  const properties = parameters ? [
    { name: 'env.VENIO_ACTION', value: 'Deploy' },
    { name: 'env.VENIO_TARGET', value: parameters.target },
    { name: 'env.VENIO_COMPONENT', value: 'All' },
    { name: 'env.VENIO_RELEASE', value: parameters.release },
    { name: 'env.VENIO_VERSION', value: 'Latest' },
    { name: 'env.VENIO_PACKAGE', value: '' },
    { name: 'UpgradeDatabase', value: String(parameters.upgradeDatabase) },
  ] : []
  const build = await queueTeamCityBuild(
    server.deploymentBuildTypeId,
    properties,
    `Pulseboard: deploy latest component builds to ${server.name}${scheduleId ? ` (schedule ${scheduleId})` : ''}`,
  )
  return { ...build, action: 'deploy', server: server.name }
}

async function getTeamCityDeploymentRuns(server, state, successfulOnly = false) {
  const buildTypeId = server.deploymentBuildTypeId
  const filters = [`buildType:(id:${buildTypeId})`, `state:${state}`, 'defaultFilter:false']
  if (server.deploymentParameters) {
    filters.push(
      `property:(name:env.VENIO_TARGET,value:${server.deploymentParameters.target},matchType:equals)`,
      'property:(name:env.VENIO_ACTION,value:Deploy,matchType:equals)',
    )
  }
  const finished = state === 'finished'
  if (finished) filters.push('personal:false', 'history:false')
  if (successfulOnly) filters.push('status:SUCCESS', 'canceled:false')
  filters.push(finished ? 'count:20' : 'count:1')
  const locator = encodeURIComponent(filters.join(','))
  const fields = encodeURIComponent(finished ? 'count,build(id,number,status,statusText,finishDate,webUrl,canceledInfo(text))' : 'count,build(id)')
  const data = await getTeamCityJson(`/app/rest/builds?locator=${locator}&fields=${fields}`, { operation: `Check ${state} deployments`, buildTypeId })
  if (Array.isArray(data.build)) return data.build
  if (data.count === 0 && data.build === undefined) return []
  throw new Error(`TeamCity returned an invalid ${state} deployment list`)
}

async function isTeamCityDeploymentBusy(server) {
  const key = serverStatusCacheKey(server.name)
  const tracked = deploymentActionLocks.get(key)
  if (tracked) {
    const progress = tracked.buildId ? await getTeamCityBuildProgress(tracked.buildId) : { status: 'queued' }
    const recentlySubmitted = Date.now() - tracked.startedAt < 15 * 60 * 1000
    if (['queued', 'running'].includes(progress.status) || (progress.status === 'unknown' && recentlySubmitted)) return true
  }
  const results = await Promise.all(['queued', 'running'].map((state) => getTeamCityDeploymentRuns(server, state)))
  if (tracked) deploymentActionLocks.delete(key)
  return results.some((runs) => runs.length > 0)
}

function serviceStatusKey(serverName, serviceName) {
  return `${String(serverName).trim().toLowerCase()}:${String(serviceName).trim().toLowerCase()}`
}

function serverStatusCacheKey(serverName) {
  return serverName ? String(serverName).trim().toLowerCase() : '*'
}

function serviceStatusTargets(inventory) {
  return inventory.flatMap((server) => server.storageOnly ? [{
    serverName: server.name, target: server.remoteHost || server.name, storageOnly: true,
    storageShare: server.storage.share, storageDrive: server.storage.drive,
  }] : (server.services || []).map((service) => ({
    serverName: server.name,
    target: server.remoteHost || server.name,
    serviceName: service.name,
    serviceKey: service.serviceKey || service.name,
  })))
}

async function waitForTeamCityBuild(queueId) {
  const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
  const headers = { Accept: 'application/json', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` }
  const timeoutMs = teamCityServiceStatusTimeoutMs()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const fields = encodeURIComponent('id,state,status,statusText,webUrl,number')
      const directResponse = await fetch(`${baseUrl}/app/rest/builds/id:${encodeURIComponent(queueId)}?fields=${fields}`, { headers, signal: AbortSignal.timeout(5000) })
      if (directResponse.ok) {
        const currentBuild = await directResponse.json()
        if (String(currentBuild.state).toLowerCase() === 'finished') return currentBuild
      }
      const locator = encodeURIComponent(`id:${queueId}`)
      const queueFields = encodeURIComponent('build(id,state),state')
      const queueResponse = await fetch(`${baseUrl}/app/rest/buildQueue?locator=${locator}&fields=${queueFields}`, { headers, signal: AbortSignal.timeout(5000) })
      if (queueResponse.ok) {
        const data = await queueResponse.json()
        const queueItem = data.build?.[0] || data.build || data
        const build = queueItem?.build || queueItem
        const buildId = build?.id
        if (buildId && String(build?.state).toLowerCase() !== 'queued') {
          const fields = encodeURIComponent('id,state,status,statusText,webUrl,number')
          const buildResponse = await fetch(`${baseUrl}/app/rest/builds/id:${encodeURIComponent(buildId)}?fields=${fields}`, { headers, signal: AbortSignal.timeout(5000) })
          if (buildResponse.ok) {
            const currentBuild = await buildResponse.json()
            if (String(currentBuild.state).toLowerCase() === 'finished') return currentBuild
          }
        }
      }
    } catch {
      // Keep polling until the bounded wait expires.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return undefined
}

async function getTeamCityBuildLog(buildId) {
  try {
    const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
    const headers = { Accept: 'text/plain', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` }
    const response = await fetch(`${baseUrl}/app/rest/builds/id:${encodeURIComponent(buildId)}/log`, {
      headers,
      signal: AbortSignal.timeout(10000),
    })
    if (response.ok) return response.text()

    // This TeamCity installation exposes the plain build log through the
    // download endpoint; its REST /log resource returns 404.
    const downloadResponse = await fetch(`${baseUrl}/downloadBuildLog.html?buildId=${encodeURIComponent(buildId)}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    })
    return downloadResponse.ok ? downloadResponse.text() : ''
  } catch {
    return ''
  }
}

function teamCityBuildStatus(state, status) {
  const normalizedState = String(state || '').toLowerCase()
  const normalizedStatus = String(status || '').toUpperCase()
  if (normalizedState === 'queued') return 'queued'
  if (normalizedState === 'running') return 'running'
  if (normalizedState === 'finished' && normalizedStatus === 'SUCCESS') return 'success'
  if (normalizedState === 'finished' && normalizedStatus === 'FAILURE') return 'failure'
  return 'unknown'
}

async function getTeamCityBuildProgress(buildId) {
  if (!integrationConfigured('TEAMCITY')) return { status: 'unknown', reason: 'TeamCity is not configured' }
  try {
    const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
    const headers = { Accept: 'application/json', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` }
    const fields = encodeURIComponent('id,state,status,statusText,webUrl,number,canceledInfo(text),failedToStart,branchName,buildType(name)')
    const buildResponse = await fetch(`${baseUrl}/app/rest/builds/id:${encodeURIComponent(buildId)}?fields=${fields}`, { headers, signal: AbortSignal.timeout(5000) })
    if (buildResponse.ok) {
      const build = await buildResponse.json()
      return { status: build.canceledInfo ? 'cancelled' : build.failedToStart ? 'failure' : teamCityBuildStatus(build.state, build.status), buildId: build.id, buildNumber: build.number, webUrl: build.webUrl, reason: build.canceledInfo ? 'Build was cancelled.' : build.statusText, buildName: build.buildType?.name, branch: build.branchName }
    }

    const locator = encodeURIComponent(`id:${buildId}`)
    const queueFields = encodeURIComponent('build(id,state,status,number,webUrl,waitReason,buildType(name),branchName),state')
    const queueResponse = await fetch(`${baseUrl}/app/rest/buildQueue?locator=${locator}&fields=${queueFields}`, { headers, signal: AbortSignal.timeout(5000) })
    if (!queueResponse.ok) return { status: 'unknown', reason: `TeamCity build ${buildId} was not found` }
    const data = await queueResponse.json()
    const queueItem = data.build?.[0] || data.build || data
    const queuedBuild = queueItem?.build || queueItem
    const state = queuedBuild?.state || queueItem?.state
    return { status: teamCityBuildStatus(state, queuedBuild?.status), buildId: queuedBuild?.id || buildId, buildNumber: queuedBuild?.number, webUrl: queuedBuild?.webUrl, reason: queuedBuild?.waitReason, buildName: queuedBuild?.buildType?.name, branch: queuedBuild?.branchName }
  } catch {
    return { status: 'unknown', reason: 'Unable to read TeamCity build status' }
  }
}

function decodeTeamCityLog(log) {
  return String(log || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#124;/gi, '|')
    .replace(/&#x([0-9a-f]+);/gi, (entity, value) => {
      const codePoint = Number.parseInt(value, 16)
      return codePoint >= 0 && codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : entity
    })
    .replace(/&#(\d+);/g, (entity, value) => {
      const codePoint = Number.parseInt(value, 10)
      return codePoint >= 0 && codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : entity
    })
}

function parseTeamCityServiceStatuses(log) {
  const statuses = new Map()
  const normalizedLog = decodeTeamCityLog(log)
  const marker = /PULSEBOARD_SERVICE_STATUS\s*\|\s*([^|\r\n]+?)\s*\|\s*([^|\r\n]+?)\s*\|\s*(Running|Stopped|Unknown)\b/gi
  for (const match of normalizedLog.matchAll(marker)) {
    const status = match[3].toLowerCase()
    statuses.set(serviceStatusKey(match[1], match[2]), status === 'running' ? 'running' : status === 'stopped' ? 'stopped' : 'unknown')
  }
  return statuses
}

function diskHealthStatus(freePercent) {
  if (freePercent <= diskCriticalPercentFree()) return 'critical'
  if (freePercent <= diskWarningPercentFree()) return 'warning'
  return 'healthy'
}

function parseTeamCityDiskStatuses(log) {
  const volumesByServer = new Map()
  const normalizedLog = decodeTeamCityLog(log)
  const marker = /PULSEBOARD_DISK_STATUS\s*\|\s*([^|\r\n]+?)\s*\|\s*([^|\r\n]+?)\s*\|\s*(\d+)\s*\|\s*(\d+)/gi
  for (const match of normalizedLog.matchAll(marker)) {
    const totalBytes = Number.parseInt(match[3], 10)
    const freeBytes = Number.parseInt(match[4], 10)
    if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(freeBytes) || totalBytes <= 0 || freeBytes < 0 || freeBytes > totalBytes) continue
    const freePercent = Number(((freeBytes / totalBytes) * 100).toFixed(1))
    const serverKey = serverStatusCacheKey(match[1])
    const volumes = volumesByServer.get(serverKey) || []
    const volume = {
      name: match[2].trim(),
      totalBytes,
      freeBytes,
      freePercent,
      status: diskHealthStatus(freePercent),
    }
    const existingIndex = volumes.findIndex((item) => item.name.toLowerCase() === volume.name.toLowerCase())
    if (existingIndex >= 0) volumes[existingIndex] = volume
    else volumes.push(volume)
    volumesByServer.set(serverKey, volumes)
  }
  return volumesByServer
}

function emptyTeamCityMachineStatus() {
  return { services: new Map(), disks: new Map() }
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function getTeamCityMachineStatus(inventory, { force = false, serverName } = {}) {
  if (!teamCityServiceConfigured()) return undefined
  const cacheKey = serverStatusCacheKey(serverName)
  if (force) teamCityStatusCache.entries.delete(cacheKey)
  const cached = teamCityStatusCache.entries.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.data
  const pending = teamCityStatusCache.pending.get(cacheKey)
  if (pending) return pending

  const statusRequest = (async () => {
    const targetInventory = serverName
      ? inventory.filter((server) => server.name.trim().toLowerCase() === serverName.trim().toLowerCase())
      : inventory
    const targets = serviceStatusTargets(targetInventory)
    if (!targets.length) return emptyTeamCityMachineStatus()
    const build = await queueTeamCityBuild(process.env.TEAMCITY_SERVICE_BUILD_TYPE_ID, [
      { name: 'env.PULSEBOARD_SERVICE_ACTION', value: 'status' },
      { name: 'env.PULSEBOARD_SERVICE_INVENTORY', value: JSON.stringify(targets) },
    ], serverName ? `Pulseboard: query ${serverName} service status` : 'Pulseboard: query Dev server service status')
    if (build.status !== 'queued' || !build.buildId) return emptyTeamCityMachineStatus()
    const finishedBuild = await waitForTeamCityBuild(build.buildId)
    if (!finishedBuild) {
      console.error('[TeamCity] Service status build timed out', {
        buildId: build.buildId,
        timeoutMs: teamCityServiceStatusTimeoutMs(),
      })
      return emptyTeamCityMachineStatus()
    }
    if (String(finishedBuild.status).toUpperCase() !== 'SUCCESS') {
      console.error('[TeamCity] Service status build did not finish successfully', { buildId: build.buildId, state: finishedBuild.state, status: finishedBuild.status })
      return emptyTeamCityMachineStatus()
    }
    let buildLog = await getTeamCityBuildLog(finishedBuild.id)
    let statuses = parseTeamCityServiceStatuses(buildLog)
    let disks = parseTeamCityDiskStatuses(buildLog)
    // TeamCity can report a build as finished a moment before its console log is
    // available through REST. Give the log endpoint a short bounded retry.
    for (let attempt = 0; attempt < 2 && statuses.size === 0 && disks.size === 0; attempt += 1) {
      await delay(250)
      buildLog = await getTeamCityBuildLog(finishedBuild.id)
      statuses = parseTeamCityServiceStatuses(buildLog)
      disks = parseTeamCityDiskStatuses(buildLog)
    }
    if (statuses.size === 0 && disks.size === 0) {
      console.error('[TeamCity] Service status build contained no Pulseboard status markers', { buildId: finishedBuild.id })
      return emptyTeamCityMachineStatus()
    }
    const targetKeys = new Set(targets.filter((target) => !target.storageOnly).map((target) => serviceStatusKey(target.serverName, target.serviceName)))
    const parsedKeys = new Set(statuses.keys())
    const rejectedKeys = [...parsedKeys].filter((key) => !targetKeys.has(key))
    statuses = new Map([...statuses].filter(([key]) => targetKeys.has(key)))
    const targetServerKeys = new Set(targetInventory.map((server) => serverStatusCacheKey(server.name)))
    disks = new Map([...disks].filter(([key]) => targetServerKeys.has(key)))
    const missingKeys = [...targetKeys].filter((key) => !statuses.has(key))
    if (rejectedKeys.length || missingKeys.length) {
      log('warn', 'teamcity_service_markers_incomplete', {
        buildId: finishedBuild.id,
        expectedCount: targetKeys.size,
        matchedCount: statuses.size,
        rejectedKeys,
        missingKeys,
      })
    }
    const data = { services: statuses, disks }
    teamCityStatusCache.entries.set(cacheKey, { expiresAt: Date.now() + 30000, data })
    return data
  })().catch((error) => {
    console.error('[TeamCity] Service status query failed', error.message)
    return emptyTeamCityMachineStatus()
  })
  teamCityStatusCache.pending.set(cacheKey, statusRequest)

  try {
    return await statusRequest
  } finally {
    if (teamCityStatusCache.pending.get(cacheKey) === statusRequest) teamCityStatusCache.pending.delete(cacheKey)
  }
}

function normalizeTeamCityDate(value) {
  if (!value) return undefined
  const compact = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.\d+)?([+-]\d{4}|Z)?$/)
  const normalized = compact
    ? `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}${compact[7] && compact[7] !== 'Z' ? `${compact[7].slice(0, 3)}:${compact[7].slice(3)}` : 'Z'}`
    : value
  const timestamp = Date.parse(normalized)
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString()
}

function teamCityComponentBuildTypes() {
  return [
    {
      key: 'console',
      name: 'Console',
      label: 'Console',
      buildTypeId: configuredValue('TEAMCITY_CONSOLE_BUILD_TYPE_ID') || 'MainRepository_Venio_VenioFRPWixSetup_Default',
      includeDependencies: true,
    },
    {
      key: 'api',
      name: 'OnDemand',
      label: 'API',
      buildTypeId: configuredValue('TEAMCITY_ONDEMAND_BUILD_TYPE_ID') || 'MainRepository_VenioWeb_VenioOnDemandAPI_Setup',
    },
    {
      key: 'web',
      name: 'Web',
      label: 'Web',
      buildTypeId: configuredValue('TEAMCITY_WEB_BUILD_TYPE_ID') || 'MainRepository_VenioWeb_VenioWebWixSetup_Default',
    },
  ]
}

async function getLatestTeamCityComponentBuilds(branch) {
  const configurations = teamCityComponentBuildTypes()
  if (!branch) {
    return { builds: {}, missingComponents: configurations.map((configuration) => configuration.name), reason: 'Release branch could not be determined from TeamCity deployment builds' }
  }
  if (!integrationConfigured('TEAMCITY')) {
    return { branch, builds: {}, missingComponents: configurations.map((configuration) => configuration.name), reason: 'TeamCity is not configured' }
  }

  const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
  const headers = { Accept: 'application/json', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` }
  const results = await Promise.all(configurations.map(async (configuration) => {
    try {
      const locator = encodeURIComponent(`buildType:(id:${configuration.buildTypeId}),branch:${branch},state:finished,status:SUCCESS,personal:false,history:false,defaultFilter:false,count:1`)
      const fields = encodeURIComponent('build(id,number,status,finishDate,webUrl,buildTypeId,branchName)')
      const response = await fetch(`${baseUrl}/app/rest/builds?locator=${locator}&fields=${fields}`, {
        headers,
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) return { ...configuration, reason: `TeamCity returned ${response.status}` }
      const data = await response.json()
      const build = data.build?.[0]
      if (!build?.number) return { ...configuration, reason: 'No successful builds found' }
      return {
        ...configuration,
        build: {
          id: build.id,
          number: String(build.number),
          finishedAt: normalizeTeamCityDate(build.finishDate),
          webUrl: build.webUrl,
          buildTypeId: build.buildTypeId || configuration.buildTypeId,
          branch: build.branchName || branch,
        },
      }
    } catch {
      return { ...configuration, reason: 'Unable to reach TeamCity' }
    }
  }))

  const builds = Object.fromEntries(results.filter((result) => result.build).map((result) => [result.name, result.build]))
  const missingComponents = results.filter((result) => !result.build).map((result) => result.name)
  return {
    branch,
    builds,
    missingComponents,
    ...(missingComponents.length ? { reason: `Latest TeamCity build unavailable for ${missingComponents.join(', ')}` } : {}),
  }
}

// Matched artifacts include their release; older logs require a lookup by
// component build number. Never use the deployment pipeline's own branch.
async function branchFromDeployedBuilds(deployedBuilds, loggedBranches = {}) {
  if (!integrationConfigured('TEAMCITY') || !deployedBuilds) return undefined
  const components = teamCityComponentBuildTypes().filter(({ name }) => deployedBuilds[name])
  if (!components.length) return undefined
  const baseUrl = process.env.TEAMCITY_URL.replace(/\/$/, '')
  const branches = await Promise.all(components.map(async ({ name, buildTypeId }) => {
    if (Object.hasOwn(loggedBranches, name)) return loggedBranches[name] || undefined
    const number = String(deployedBuilds[name])
    if (!/^\d+$/.test(number)) return undefined
    try {
      const locator = encodeURIComponent(`buildType:(id:${buildTypeId}),number:${number},state:finished,status:SUCCESS,personal:false,defaultFilter:false,count:2`)
      const fields = encodeURIComponent('build(number,branchName)')
      const response = await fetch(`${baseUrl}/app/rest/builds?locator=${locator}&fields=${fields}`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${process.env.TEAMCITY_TOKEN}` },
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) return undefined
      const matches = (await response.json()).build
      if (!Array.isArray(matches) || matches.length !== 1 || String(matches[0].number) !== number) return undefined
      return normalizeTeamCityBranch(matches[0].branchName)
    } catch {
      return undefined
    }
  }))
  if (!branches.every((branch) => branch && branch === branches[0])) return undefined
  return { branch: branches[0], source: components.every(({ name }) => Object.hasOwn(loggedBranches, name)) ? 'deployment-log' : 'teamcity' }
}

function isNonDeploymentRun(build) {
  return build.status === 'SUCCESS' && !build.canceledInfo &&
    /^(?:Validate|Stage)\s+\S+\s+\d+\s+verified\s+0\s+applied\b/i.test(String(build.statusText || '').trim())
}

async function getFinishedDeploymentRuns(server, successfulOnly = false) {
  if (!server.deploymentBuildTypeId || !integrationConfigured('TEAMCITY')) return []
  try {
    const runs = await getTeamCityDeploymentRuns(server, 'finished', successfulOnly)
    return runs.filter((run) => !isNonDeploymentRun(run)).map((build) => ({
      id: build.id, number: build.number, finishedAt: normalizeTeamCityDate(build.finishDate),
      webUrl: build.webUrl, successful: build.status === 'SUCCESS' && !build.canceledInfo,
    }))
  } catch {
    return []
  }
}

function compareDeploymentBuilds(deployedBuilds, latestBuilds, expectedComponents = ['Console', 'OnDemand', 'Web']) {
  const comparisons = expectedComponents.map((name) => {
    const deployed = deployedBuilds?.[name]
    const available = latestBuilds?.[name]?.number
    return {
      name,
      deployed,
      available,
      status: !deployed || !available ? 'unknown' : String(deployed).trim() === String(available).trim() ? 'current' : 'available',
      ...(latestBuilds?.[name]?.webUrl ? { webUrl: latestBuilds[name].webUrl } : {}),
    }
  })
  const changedComponents = comparisons.filter((comparison) => comparison.status === 'available').map((comparison) => comparison.name)
  const status = changedComponents.length
    ? 'available'
    : comparisons.length && comparisons.every((comparison) => comparison.status === 'current')
      ? 'current'
      : 'unknown'
  return { status, changedComponents, comparisons }
}

function requireString(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty string`)
}

function validateInventory(inventory) {
  if (!Array.isArray(inventory) || inventory.length === 0) throw new Error('Inventory must be a non-empty array')
  const serverNames = new Set()
  inventory.forEach((server, serverIndex) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) throw new Error(`Server ${serverIndex} must be an object`)
    requireString(server.name, `Server ${serverIndex} name`)
    requireString(server.ip, `${server.name} ip`)
    requireString(server.group, `${server.name} group`)
    requireString(server.environment, `${server.name} environment`)
    requireString(server.location, `${server.name} location`)
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/.test(server.name)) throw new Error(`${server.name} contains unsupported characters`)
    if (!/^[A-Za-z0-9][A-Za-z0-9.:-]{0,254}$/.test(server.ip)) throw new Error(`${server.name} ip contains unsupported characters`)
    if (!['Test machines', 'Infrastructure'].includes(server.group)) throw new Error(`${server.name} has an unsupported group`)
    const normalizedName = server.name.trim().toLowerCase()
    if (serverNames.has(normalizedName)) throw new Error(`Duplicate server name: ${server.name}`)
    serverNames.add(normalizedName)
    if (server.checkPort !== undefined && (!Number.isInteger(server.checkPort) || server.checkPort < 1 || server.checkPort > 65535)) {
      throw new Error(`${server.name} checkPort must be an integer between 1 and 65535`)
    }
    if (server.teamCityAgent !== undefined && typeof server.teamCityAgent !== 'boolean') throw new Error(`${server.name} teamCityAgent must be a boolean`)
    for (const field of ['remoteHost', 'deploymentBuildTypeId', 'releaseBranch']) {
      if (server[field] !== undefined) requireString(server[field], `${server.name} ${field}`)
    }
    if (server.remoteHost && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(server.remoteHost)) throw new Error(`${server.name} remoteHost contains unsupported characters`)
    if (server.deploymentBuildTypeId && !/^[A-Za-z0-9_.-]{1,256}$/.test(server.deploymentBuildTypeId)) throw new Error(`${server.name} deploymentBuildTypeId contains unsupported characters`)
    if (server.deploymentParameters !== undefined || server.deploymentBuildTypeId === 'VenioUS_DeployVenio_Run') {
      const parameters = server.deploymentParameters
      if (!server.deploymentBuildTypeId || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error(`${server.name} requires a deploymentBuildTypeId and deploymentParameters object`)
      if (typeof parameters.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(parameters.target)) throw new Error(`${server.name} has an invalid deployment target`)
      if (typeof parameters.release !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(parameters.release)) throw new Error(`${server.name} deployment release must use the form 11.8.5.0`)
      if (typeof parameters.upgradeDatabase !== 'boolean') throw new Error(`${server.name} upgradeDatabase must be a boolean`)
    }
    if (server.releaseBranch && !/^v\d+\.\d+\.\d+\.\d+$/.test(server.releaseBranch)) throw new Error(`${server.name} releaseBranch must use the form v11.8.5.0`)
    if (server.loginUrl !== undefined) {
      requireString(server.loginUrl, `${server.name} loginUrl`)
      const loginUrl = new URL(server.loginUrl)
      if (!['http:', 'https:'].includes(loginUrl.protocol) || loginUrl.username || loginUrl.password) throw new Error(`${server.name} loginUrl must be an HTTP(S) URL without credentials`)
    }
    if (server.services !== undefined) {
      if (!Array.isArray(server.services)) throw new Error(`${server.name} services must be an array`)
      const serviceNames = new Set()
      server.services.forEach((service, serviceIndex) => {
        if (!service || typeof service !== 'object' || Array.isArray(service)) throw new Error(`${server.name} service ${serviceIndex} must be an object`)
        requireString(service.name, `${server.name} service ${serviceIndex} name`)
        if (service.serviceKey !== undefined) requireString(service.serviceKey, `${server.name} ${service.name} serviceKey`)
        if (/[|\r\n]/.test(service.name) || service.name.length > 256) throw new Error(`${server.name} service ${service.name} contains unsupported characters`)
        if (service.serviceKey && (/[|\r\n]/.test(service.serviceKey) || service.serviceKey.length > 256)) throw new Error(`${server.name} ${service.name} serviceKey contains unsupported characters`)
        const normalizedServiceName = service.name.trim().toLowerCase()
        if (serviceNames.has(normalizedServiceName)) throw new Error(`Duplicate service name on ${server.name}: ${service.name}`)
        serviceNames.add(normalizedServiceName)
      })
    }
  })
  return inventory
}

async function readInventory() {
  return validateInventory(JSON.parse(await readFile(inventoryPath, 'utf8')))
}

function normalizeTeamCityBranch(version) {
  const match = String(version || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/i)
  if (!match) return undefined
  return `v${match[1]}.${match[2]}.${match[3]}.${match[4] || '0'}`
}

function normalizeReleaseCheck(value) {
  if (typeof value !== 'string' || value.length > 50) return undefined
  return normalizeTeamCityBranch(value)
}

async function readComponentBuildRelease(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 4096) throw new Error('Request body is too large')
    chunks.push(chunk)
  }
  if (!size) return undefined
  if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw new Error('Content-Type must be application/json')
  let input
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('Request body must contain valid JSON') }
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('Request body must be a JSON object')
  const release = normalizeReleaseCheck(input.release)
  if (!release) throw new Error('Version must use the form 11.8.5.0 or v11.8.5.0')
  return release
}

// Deployment logs contain both matched artifacts and previously installed numbers. Only
// combine the pre-deployment snapshot with components explicitly deployed by a
// successful run; older QC02 logs instead identify the copied artifact paths.
function parseDeploymentBuildLogDetails(log) {
  const lines = decodeTeamCityLog(log).split(/\r?\n/).map((line) => line.replace(/^\[\d{2}:\d{2}:\d{2}\]\S?\s*:\s*(?:\[Step \d+\/\d+\]\s*)?/, '').trim())
  const previous = {}
  const summary = {}
  const legacy = {}
  let matched
  let matchedBranches
  let matchedInvalid
  let runMode
  let readingPrevious = false
  let selected
  let structured = false
  for (const line of lines) {
    const matchedLine = line.match(/^Matched\s+(.+)$/i)
    if (matchedLine && /(?:^|,)\s*(?:Web|API|Console|Next)\s*=/i.test(matchedLine[1])) {
      matched = {}
      matchedBranches = {}
      matchedInvalid = new Set()
      const seen = new Set()
      for (const item of matchedLine[1].split(',')) {
        const named = item.trim().match(/^(Web|API|Console|Next)\s*=\s*(.*?)\s*$/i)
        if (!named) continue
        const component = named[1].toLowerCase() === 'next' ? 'Venio-Next' : canonicalDeploymentComponent(named[1])
        if (seen.has(component)) {
          matchedInvalid.add(component)
          delete matched[component]
          delete matchedBranches[component]
          continue
        }
        seen.add(component)
        const entry = component === 'Venio-Next'
          ? named[2].match(/^(v?\d+(?:\.\d+)+)\/(\d+)$/i)
          : named[2].match(/^(v?\d+(?:\.\d+)+)\/\d{8}\/(\d+)$/i)
        if (!entry) { matchedInvalid.add(component); continue }
        matched[component] = entry[2]
        matchedBranches[component] = normalizeTeamCityBranch(entry[1]) || null
      }
    }
    const runSummary = line.match(/^(Deploy|Validate|Stage)\s+\S+\s+\d+\s+verified\s+\d+\s+applied\b/i)
    if (runSummary) runMode = runSummary[1].toLowerCase()
    if (/^Currently deployed builds:/i.test(line)) { readingPrevious = true; structured = true; continue }
    if (/^(?:Latest available builds|Deployment decision):/i.test(line)) { readingPrevious = false; structured = true; continue }
    const old = line.match(/^(Console|OnDemand|Web)\s*:\s*(\d+)\s*$/i)
    if (readingPrevious && old) previous[canonicalDeploymentComponent(old[1])] = old[2]
    const deployed = line.match(/^(Console|OnDemand|Web)\s+build\s*:\s*(\d+)\s*$/i)
    if (deployed) { summary[canonicalDeploymentComponent(deployed[1])] = deployed[2]; structured = true }
    const completed = line.match(/^Successfully deployed:\s*(.*)$/i)
    if (completed) selected = new Set(completed[1].split(',').map((name) => canonicalDeploymentComponent(name.trim())).filter(Boolean))
    const artifact = line.match(/^\+\\\\[^\\]+\\[^\\]+\\v?\d+(?:\.\d+)+\\(Console|OnDemand|Web)\\\d{8}\\(\d+)\\CloudBinary\s*$/i)
    if (artifact) legacy[canonicalDeploymentComponent(artifact[1])] = artifact[2]
  }
  if (runMode === 'validate' || runMode === 'stage') {
    return { builds: {}, previous, selected: [], canTrace: false, blocked: [], nonDeployment: true }
  }
  // Matched artifacts alone do not establish which components changed or their
  // previous numbers. Keep tracing only when a completed summary agrees.
  if (matched) {
    const components = [...(selected || [])]
    const blocked = [...new Set([...matchedInvalid, ...components.filter((component) => !summary[component] || summary[component] !== matched[component])])]
    return {
      builds: matched,
      branches: matchedBranches,
      previous,
      selected: components,
      canTrace: Boolean(selected) && !blocked.length,
      blocked,
      completeSnapshot: ['Console', 'OnDemand', 'Web'].every((name) => matched[name]),
      canReconstruct: runMode === 'deploy',
    }
  }
  if (!structured) return Object.keys(legacy).length ? { builds: legacy, canTrace: false, blocked: [] } : undefined
  if (Object.keys(summary).length && !selected) return undefined
  const builds = { ...previous }
  for (const component of selected || []) {
    // A selected component without a completed summary cannot be inferred from
    // its old value or from candidate artifact paths.
    if (summary[component]) builds[component] = summary[component]
    else delete builds[component]
  }
  return { builds, previous, selected: [...(selected || [])], canTrace: Boolean(selected), blocked: [...(selected || [])].filter((component) => !summary[component]) }
}

function parseDeploymentBuildLog(log) {
  const result = parseDeploymentBuildLogDetails(log)
  return result && !result.nonDeployment && Object.keys(result.builds).length ? result.builds : undefined
}

function canonicalDeploymentComponent(value) {
  return { console: 'Console', ondemand: 'OnDemand', api: 'OnDemand', web: 'Web' }[String(value).toLowerCase()]
}

async function getDeployedBuilds(runs) {
  const latestRun = runs[0]
  if (!latestRun?.id || !latestRun.successful) return undefined
  const latest = parseDeploymentBuildLogDetails(await getTeamCityBuildLog(latestRun.id))
  if (!latest || latest.nonDeployment) return undefined
  const builds = { ...latest.builds }
  const branches = { ...latest.branches }
  const blocked = new Set(latest.blocked)
  const missing = () => ['Console', 'OnDemand', 'Web'].filter((name) => !builds[name] && !blocked.has(name))
  const result = () => Object.keys(builds).length ? { builds, branches } : undefined
  if (latest.completeSnapshot || !(latest.canTrace || latest.canReconstruct) || !missing().length) return result()

  // Walk only a bounded history for this deployment target. A failed,
  // unreadable, or unrecognized run is a barrier: it could have changed a
  // component, so older output cannot reliably describe the current state.
  try {
    const deadline = Date.now() + 20000
    for (const run of runs.slice(1)) {
      if (Date.now() >= deadline || !missing().length || !run.successful || !run.id) break
      const result = parseDeploymentBuildLogDetails(await getTeamCityBuildLog(run.id))
      if (!result) break
      if (result.nonDeployment) continue
      for (const name of missing()) {
        if (result.builds[name]) {
          builds[name] = result.builds[name]
          if (Object.hasOwn(result.branches || {}, name)) branches[name] = result.branches[name]
        }
        else if (result.blocked.includes(name)) blocked.add(name)
      }
      if (result.completeSnapshot || !(result.canTrace || result.canReconstruct)) break
    }
  } catch {
    // Preserve the components already established, and leave the rest unknown.
  }
  return result()
}

async function isReachable(ip, { checkHost = pingHost } = {}) {
  return (await checkHost(ip)).online
}

async function remoteService(ip, serviceKey, action = 'status') {
  if (!credentialsConfigured()) return { status: 'unknown', reason: 'Service account is not configured' }
  if (!['status', 'start', 'stop'].includes(action)) return { status: 'unknown', reason: 'Unsupported service action' }
  const script = `$secure = ConvertTo-SecureString $env:SERVICE_PASSWORD -AsPlainText -Force; $credential = [PSCredential]::new($env:SERVICE_USERNAME, $secure); Invoke-Command -ComputerName $env:PULSEBOARD_ARG_0 -Credential $credential -ErrorAction Stop -ScriptBlock { param($name, $action) $service = Get-Service -Name $name -ErrorAction Stop; switch ($action) { 'start' { Start-Service -Name $name -ErrorAction Stop }; 'stop' { Stop-Service -Name $name -ErrorAction Stop }; 'status' {} }; (Get-Service -Name $name -ErrorAction Stop).Status.ToString() } -ArgumentList $env:PULSEBOARD_ARG_1, $env:PULSEBOARD_ARG_2`
  const result = await runPowerShell(script, [ip, serviceKey, action])
  if (!result.ok) return { status: 'unknown', reason: 'Remote service check failed' }
  return { status: result.output.toLowerCase() === 'running' ? 'running' : 'stopped' }
}

async function remoteIisRestart(ip) {
  if (!credentialsConfigured()) return { status: 'unknown', reason: 'Service account is not configured' }
  const script = `$secure = ConvertTo-SecureString $env:SERVICE_PASSWORD -AsPlainText -Force; $credential = [PSCredential]::new($env:SERVICE_USERNAME, $secure); Invoke-Command -ComputerName $env:PULSEBOARD_ARG_0 -Credential $credential -ErrorAction Stop -ScriptBlock { & "$env:SystemRoot\\System32\\iisreset.exe" /restart /timeout:60 | Out-String | Write-Host; if ($LASTEXITCODE -ne 0) { throw "IIS restart failed with exit code $LASTEXITCODE" } }`
  const result = await runPowerShell(script, [ip])
  return result.ok ? { status: 'restarted' } : { status: 'unknown', reason: 'Remote IIS restart failed' }
}

function latestComponentsForBranch(cache, branch) {
  if (!cache || !branch) return getLatestTeamCityComponentBuilds(branch)
  if (!cache.has(branch)) cache.set(branch, getLatestTeamCityComponentBuilds(branch))
  return cache.get(branch)
}

function deploymentStatusForServer(server, deployedBuilds, releaseBranch, latestComponents, latestRun) {
  if (!server.deploymentBuildTypeId) return undefined
  const comparison = compareDeploymentBuilds(deployedBuilds, latestComponents?.builds)
  const baseUrl = configuredValue('TEAMCITY_URL')?.replace(/\/$/, '')
  const reason = !deployedBuilds
    ? latestRun && !latestRun.successful ? 'The latest deployment did not succeed; deployed builds are unknown' : 'Deployed build numbers are unavailable from the TeamCity deployment log'
    : !releaseBranch
      ? 'Release branch could not be determined from TeamCity deployment builds'
      : latestComponents?.reason || (comparison.status === 'unknown' ? `Deployed build numbers unavailable for ${comparison.comparisons.filter((item) => !item.deployed).map((item) => item.name).join(', ')}` : undefined)
  return {
    ...latestRun,
    buildTypeId: server.deploymentBuildTypeId,
    ...(baseUrl ? { buildTypeUrl: `${baseUrl}/buildConfiguration/${encodeURIComponent(server.deploymentBuildTypeId)}?branch=&buildTypeTab=overview` } : {}),
    ...(releaseBranch ? { branch: releaseBranch, releaseVersion: releaseBranch.slice(1) } : {}),
    availableBuilds: latestComponents?.builds || {},
    ...comparison,
    canDeploy: comparison.status === 'available' && integrationConfigured('TEAMCITY'),
    canSchedule: integrationConfigured('TEAMCITY'),
    ...(reason ? { reason } : {}),
  }
}

async function readServerDeployment(server, latestComponentsByBranch) {
  const runs = await getFinishedDeploymentRuns(server)
  const latestRun = runs[0]
  const successIndex = runs.findIndex((run) => run.successful)
  let history = successIndex < 0 ? [] : runs.slice(successIndex)
  if (!history.length && runs.length === 20 && server.deploymentParameters) {
    // A success-only query omits intervening failures. Only its first run can supply evidence.
    history = (await getFinishedDeploymentRuns(server, true)).slice(0, 1)
  }
  const snapshot = await getDeployedBuilds(history)
  const deployed = latestRun?.successful ? snapshot : undefined
  const inferred = server.releaseBranch && deployed ? undefined : await branchFromDeployedBuilds(snapshot?.builds, snapshot?.branches)
  const installedBranch = server.releaseBranch || (deployed && inferred?.branch)
  const targetBranch = server.deploymentParameters ? `v${server.deploymentParameters.release}` : installedBranch
  const latestComponents = server.deploymentBuildTypeId ? await latestComponentsForBranch(latestComponentsByBranch, targetBranch) : undefined
  const deployment = deploymentStatusForServer(server, deployed?.builds, targetBranch, latestComponents, latestRun)
  return {
    ...(installedBranch ? { releaseVersion: installedBranch.slice(1), releaseSource: server.releaseBranch ? 'configured' : inferred.source } : {}),
    ...(deployed?.builds ? { deployedBuilds: deployed.builds } : {}),
    ...(snapshot && !latestRun?.successful ? {
      lastSuccessfulDeployment: { ...history[0], builds: snapshot.builds, releaseVersion: inferred?.branch.slice(1) },
    } : {}),
    ...(deployment ? { deployment } : {}),
  }
}

function offlineServerStatus(server) {
  return {
    ...server,
    status: 'offline',
    ...(server.services ? {
      services: server.services.map((service) => ({ ...service, status: 'unknown' })),
      diskSpace: { status: 'unknown', volumes: [], reason: 'Machine is offline; disk check was skipped' },
    } : {}),
  }
}

async function getServerStatus(server, teamCityStatusSource, latestComponentsByBranch, teamCityAgentSource, reachableOverride) {
  if (server.group === 'Test machines') {
    return {
      ...server,
      status: 'unknown',
      ...(server.services ? { services: server.services.map((service) => ({ ...service, status: 'unknown' })) } : {}),
      ...await readServerDeployment(server, latestComponentsByBranch),
    }
  }
  if (server.teamCityAgent) {
    const teamCityAgentInventory = await teamCityAgentSource
    const agentStatus = summarizeTeamCityAgentStatus(server.ip, teamCityAgentInventory)
    return { ...server, status: agentStatus.status, agentStatus }
  }

  const reachable = reachableOverride ?? await isReachable(server.ip)
  if (!reachable) return offlineServerStatus(server)

  if (!server.services) return { ...server, status: 'online' }

  const [deployment, teamCityStatus, recentDatabaseError] = await Promise.all([
    readServerDeployment(server, latestComponentsByBranch),
    teamCityStatusSource,
    server.group === 'Test machines' && sqlErrorChecksEnabled() ? readRecentSqlError(server) : undefined,
  ])
  const serverWithData = {
    ...server,
    ...deployment,
    ...(recentDatabaseError ? { recentDatabaseError } : {}),
  }
  const diskVolumes = teamCityStatus?.disks.get(serverStatusCacheKey(server.name)) || []
  const diskSpace = diskVolumes.length
    ? { status: 'available', volumes: diskVolumes }
    : { status: 'unknown', volumes: [], reason: 'Disk status was not reported by TeamCity' }
  if (teamCityStatus) {
    const services = server.services.map((service) => ({ ...service, status: teamCityStatus.services.get(serviceStatusKey(server.name, service.name)) || 'unknown' }))
    return { ...serverWithData, status: 'online', services, diskSpace }
  }
  const services = await Promise.all(server.services.map(async (service) => ({
      ...service,
      status: (await remoteService(server.ip, service.serviceKey || service.name)).status,
  })))
  return { ...serverWithData, status: 'online', services, diskSpace }
}

function send(response, status, body, headers = {}) {
  const payload = status === 204 ? '' : JSON.stringify(body)
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  })
  response.end(payload)
}

function decodePathPart(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

function isPathInside(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function serveFrontend(request, response, requestUrl) {
  const decodedPath = decodePathPart(requestUrl.pathname)
  if (decodedPath === undefined || decodedPath.includes('\0')) return send(response, 400, { error: 'Invalid path' })
  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  const filePath = path.resolve(distPath, relativePath)
  if (!isPathInside(distPath, filePath)) return send(response, 403, { error: 'Forbidden' })
  let content
  let servedPath = filePath
  try {
    content = await readFile(filePath)
  } catch {
    if (path.extname(relativePath)) return send(response, 404, { error: 'Not found' })
    servedPath = path.join(distPath, 'index.html')
    content = await readFile(servedPath)
  }
  const extension = path.extname(servedPath).toLowerCase()
  const immutableAsset = decodedPath.startsWith('/assets/') && /-[A-Za-z0-9_-]+\.[^.]+$/.test(decodedPath)
  response.writeHead(200, {
    'Cache-Control': immutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Length': content.length,
    'Content-Type': contentTypes[extension] || 'application/octet-stream',
  })
  if (request.method === 'HEAD') return response.end()
  response.end(content)
}

const api = createServer(async (request, response) => {
  const requestId = request.headers['x-request-id']?.toString().slice(0, 128) || randomUUID()
  const startedAt = Date.now()
  response.setHeader('X-Request-Id', requestId)
  applySecurityHeaders(request, response)
  response.once('finish', () => {
    const pathname = (() => { try { return new URL(request.url || '/', 'http://localhost').pathname } catch { return 'invalid' } })()
    if (!['/healthz', '/readyz'].includes(pathname)) {
      log('info', 'request_completed', { requestId, method: request.method, path: pathname, status: response.statusCode, durationMs: Date.now() - startedAt })
    }
  })
  request.once('aborted', () => {
    log('warn', 'request_aborted', { requestId, method: request.method, path: request.url, durationMs: Date.now() - startedAt })
  })
  response.once('close', () => {
    if (!response.writableEnded) {
      log('warn', 'response_closed_early', { requestId, method: request.method, path: request.url, durationMs: Date.now() - startedAt })
    }
  })

  try {
    if (!request.url || request.url.length > 2048) return send(response, 414, { error: 'Request URL is too long' })
    const requestUrl = new URL(request.url, 'http://localhost')
    const parts = requestUrl.pathname.split('/').filter(Boolean)

    if (request.method === 'GET' && requestUrl.pathname === '/healthz') {
      return send(response, 200, { status: 'ok' })
    }
    if (request.method === 'GET' && requestUrl.pathname === '/readyz') {
      if (shuttingDown) return send(response, 503, { status: 'shutting_down' })
      try {
        await Promise.all([readInventory(), readInfrastructureInventory(infrastructureInventoryPath)])
        return send(response, 200, { status: 'ready' })
      } catch {
        return send(response, 503, { status: 'not_ready' })
      }
    }
    if (parts[0] === 'api' && !isAuthorized(request)) {
      return send(response, 401, { error: 'Authentication required' }, { 'WWW-Authenticate': 'Basic realm="Pulseboard", charset="UTF-8"' })
    }

    if (parts[0] === 'api' && parts[1] === 'environment') {
      if (request.headers['x-pulseboard-request'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
        return send(response, 403, { error: 'Missing request verification header or cross-site request' })
      }
      if (shuttingDown) return send(response, 503, { error: 'The app is restarting' })
      if (request.method === 'GET' && parts.length === 3 && parts[2] === 'status') {
        return send(response, 200, { instanceId })
      }
      if (request.method === 'GET' && parts.length === 2) {
        const current = await environmentStore.read()
        return send(response, 200, { ...current, restartSupported, restartRequired: current.revision !== startupEnvironment.revision })
      }
      if (request.method === 'PUT' && parts.length === 2) {
        const saved = await environmentStore.save(await readEnvironmentRequest(request))
        log('info', 'environment_saved', { requestId })
        return send(response, 200, { ...saved, restartSupported, restartRequired: saved.revision !== startupEnvironment.revision })
      }
      if (request.method === 'POST' && parts.length === 3 && parts[2] === 'restart') {
        if (!restartSupported) return send(response, 409, { error: 'Start Pulseboard with npm start or npm run api to enable UI restarts' })
        const body = await readEnvironmentRequest(request)
        await environmentStore.prepareRestart(body?.revision)
        response.once('finish', () => {
          process.send({ type: 'restart' }, (error) => {
            if (error) return log('error', 'restart_failed', { requestId })
            shutdown('UI restart', true)
          })
        })
        return send(response, 202, { instanceId })
      }
      return send(response, 404, { error: 'Not found' })
    }

    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'api' && parts[1] === 'servers') {
      const inventory = await readInventory()
      const reachability = new Map(await Promise.all(inventory
        .filter((server) => server.group !== 'Test machines' && !server.teamCityAgent)
        .map(async (server) => [serverStatusCacheKey(server.name), await isReachable(server.ip)])))
      const reachableInventory = inventory.filter((server) => server.teamCityAgent || reachability.get(serverStatusCacheKey(server.name)))
      const teamCityStatus = getTeamCityMachineStatus(reachableInventory, { force: requestUrl.searchParams.has('refresh') })
      const teamCityAgentStatus = inventory.some((server) => server.teamCityAgent) ? getTeamCityAgentInventory() : undefined
      const latestComponentsByBranch = new Map()
      return send(response, 200, await Promise.all(inventory.map((server) => getServerStatus(
        server,
        teamCityStatus,
        latestComponentsByBranch,
        teamCityAgentStatus,
        server.teamCityAgent ? undefined : reachability.get(serverStatusCacheKey(server.name)),
      ))))
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/infrastructure-status') {
      const status = await infrastructureMonitor.getStatus({ force: requestUrl.searchParams.has('refresh') })
      const storage = await storageMonitor.getStatus({ force: requestUrl.searchParams.has('refresh') })
      return send(response, 200, {
        ...status,
        panels: status.panels.map((panel) => ({
          ...panel,
          servers: panel.servers.map((server) => ({ ...server, storage: storage[server.name], ec2ControlEnabled: ec2ControlEnabled() && server.ec2Control === true && Boolean(server.instanceId) })),
        })),
      })
    }
    if (request.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'infrastructure-status' && ['start', 'stop'].includes(parts[3])) {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      if (!ec2ControlEnabled()) return send(response, 503, { error: 'EC2 instance control is disabled' })
      const serverName = decodePathPart(parts[2])
      if (serverName === undefined) return send(response, 400, { error: 'Invalid server name' })
      const server = (await readInfrastructureInventory(infrastructureInventoryPath)).find((item) => item.name === serverName)
      if (!server) return send(response, 404, { error: 'Infrastructure server not found' })
      if (server.ec2Control !== true) return send(response, 403, { error: 'EC2 control is not enabled for this server' })
      if (!server.instanceId) return send(response, 409, { error: 'EC2 control is not configured for this server' })
      const actionKey = server.instanceId.toLowerCase()
      const lockedUntil = infrastructureActionLocks.get(actionKey) || 0
      if (lockedUntil > Date.now()) {
        return send(response, 409, { error: 'An EC2 action is already in progress; retry shortly' }, { 'Retry-After': String(Number.isFinite(lockedUntil) ? Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) : 15) })
      }
      infrastructureActionLocks.set(actionKey, Infinity)
      try {
        const result = await controlEc2Instance(server.instanceId, parts[3])
        infrastructureActionLocks.set(actionKey, Date.now() + 15000)
        log('info', 'ec2_action_requested', { requestId, server: server.name, instanceId: server.instanceId, action: parts[3], result: result.status })
        return send(response, 202, { ...result, machine: server.name })
      } catch (error) {
        infrastructureActionLocks.delete(actionKey)
        const message = error instanceof Error ? error.message : 'EC2 control request failed'
        log('warn', 'ec2_action_failed', { requestId, server: server.name, instanceId: server.instanceId, action: parts[3], error: message })
        return send(response, 502, { error: message })
      }
    }
    if (request.method === 'GET' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'servers') {
      const inventory = await readInventory()
      const serverName = decodePathPart(parts[2])
      if (serverName === undefined) return send(response, 400, { error: 'Invalid server name' })
      const server = inventory.find((item) => item.name === serverName)
      if (!server) return send(response, 404, { error: 'Server not found' })
      const reachable = server.teamCityAgent || server.group === 'Test machines' ? false : await isReachable(server.ip)
      const teamCityStatus = reachable && server.group !== 'Test machines' ? getTeamCityMachineStatus(inventory, {
          force: requestUrl.searchParams.has('refresh'),
          serverName: server.name,
        }) : undefined
      const teamCityAgentStatus = server.teamCityAgent ? getTeamCityAgentInventory() : undefined
      return send(response, 200, await getServerStatus(server, teamCityStatus, new Map(), teamCityAgentStatus, reachable))
    }
    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'api' && parts[1] === 'integrations') {
      const releaseParameter = requestUrl.searchParams.get('release')
      const releaseOverride = releaseParameter === null ? undefined : normalizeReleaseCheck(releaseParameter)
      if (releaseParameter !== null && !releaseOverride) return send(response, 400, { error: 'Version must use the form 11.8.5.0 or v11.8.5.0' })
      const selectedRelease = releaseOverride || currentTeamCityBranch()
      const [currentRelease, gitlab, teamcity] = await Promise.all([getCurrentRelease(releaseOverride), getGitLabPipeline(selectedRelease), getTeamCityBuild(selectedRelease)])
      return send(response, 200, { currentRelease, gitlab, teamcity })
    }
    if (parts[0] === 'api' && parts[1] === 'ad') {
      try {
        if (request.method === 'GET' && requestUrl.pathname === '/api/ad/summary') {
          const result = await adPasswords.listUsers({
            view: 'expiring', query: '',
            ...(requestUrl.searchParams.has('refresh') ? { force: true } : {}),
          })
          return send(response, 200, {
            status: result.status,
            expiredCount: result.users.filter((user) => user.expiryStatus === 'expired').length,
            expiringCount: result.users.filter((user) => user.expiryStatus === 'scheduled').length,
            mustChangeCount: result.users.filter((user) => user.expiryStatus === 'must_change').length,
            warnings: result.warnings,
            checkedAt: result.checkedAt,
          })
        }
        if (request.method === 'GET' && requestUrl.pathname === '/api/ad/users') {
          return send(response, 200, await adPasswords.listUsers({
            view: requestUrl.searchParams.get('view') || 'expiring',
            query: requestUrl.searchParams.get('q') || '',
            ...(requestUrl.searchParams.has('refresh') ? { force: true } : {}),
          }))
        }
        if (request.method === 'POST' && requestUrl.pathname === '/api/ad/reset-password') {
          if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
          const result = await adPasswords.resetPassword(await readAdResetRequest(request))
          log(result.warnings.length ? 'warn' : 'info', 'ad_password_reset', {
            requestId, actor: configuredValue('DASHBOARD_USERNAME') || 'development',
            userId: result.user.id, accountName: result.user.accountName,
            forceChangeAtNextLogon: result.forceChangeAtNextLogon, accountUnlocked: result.accountUnlocked, warnings: result.warnings,
          })
          return send(response, 200, result)
        }
        return send(response, 404, { error: 'AD endpoint not found' })
      } catch (error) {
        const status = error instanceof AdPasswordError ? error.status : 502
        if (request.method === 'POST') log('warn', 'ad_password_reset_failed', { requestId, status })
        return send(response, status, { error: error instanceof AdPasswordError ? error.message : 'The AD operation could not be completed.' })
      }
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/ec2-schedules') {
      return send(response, 200, await ec2Scheduler.list())
    }
    if (parts.length === 3 && parts[0] === 'api' && parts[1] === 'ec2-schedules' && ['PUT', 'DELETE'].includes(request.method)) {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const name = decodePathPart(parts[2])
      if (name === undefined) return send(response, 400, { error: 'Invalid server name' })
      const actor = configuredValue('DASHBOARD_USERNAME') || 'development'
      if (request.method === 'DELETE') return send(response, 200, await ec2Scheduler.remove(name, actor))
      if (!ec2ControlEnabled()) return send(response, 503, { error: 'EC2 instance control is disabled' })
      return send(response, 200, await ec2Scheduler.put(name, await readScheduledJobRequest(request), actor))
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/deployment-schedules') {
      return send(response, 200, { schedules: await deploymentScheduler.list(requestUrl.searchParams.get('server') || undefined) })
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/scheduled-jobs') {
      return send(response, 200, { jobs: await scheduledJobManager.list(), timeZone: scheduledJobManager.timeZone() })
    }
    if (request.method === 'GET' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'scheduled-jobs') {
      return send(response, 200, await scheduledJobManager.get(parts[2]))
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/scheduled-jobs') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const job = await scheduledJobManager.create(await readScheduledJobRequest(request), configuredValue('DASHBOARD_USERNAME') || 'development')
      return send(response, 201, job)
    }
    if (request.method === 'PUT' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'scheduled-jobs') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      return send(response, 200, await scheduledJobManager.update(parts[2], await readScheduledJobRequest(request), configuredValue('DASHBOARD_USERNAME') || 'development'))
    }
    if (request.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'scheduled-jobs' && parts[3] === 'run') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      return send(response, 202, await scheduledJobManager.runNow(parts[2], configuredValue('DASHBOARD_USERNAME') || 'development'))
    }
    if (request.method === 'DELETE' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'scheduled-jobs') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      return send(response, 200, await scheduledJobManager.remove(parts[2], configuredValue('DASHBOARD_USERNAME') || 'development'))
    }
    if (request.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'servers' && parts[3] === 'deployment-schedule') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const serverName = decodePathPart(parts[2])
      if (!serverName) return send(response, 400, { error: 'Invalid server name' })
      const schedule = await deploymentScheduler.create(serverName, await readScheduleRequest(request), configuredValue('DASHBOARD_USERNAME') || 'development')
      return send(response, 202, schedule)
    }
    if (request.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'deployment-schedules' && parts[3] === 'cancel') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      return send(response, 200, await deploymentScheduler.cancel(parts[2], configuredValue('DASHBOARD_USERNAME') || 'development'))
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/gitlab/assigned-merge-requests') {
      return send(response, 200, await listAssignedGitLabMergeRequests())
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/gitlab/approvals') {
      return send(response, 200, await listGitLabApprovals())
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/gitlab/merge-requests') {
      return send(response, 200, await listOpenGitLabMergeRequests())
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/gitlab/approval-summary') {
      return send(response, 200, await getGitLabApprovalSummary())
    }
    if (request.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'gitlab' && parts[2] === 'merge-requests' && parts[4] === 'approve') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      try {
        const result = await approveGitLabMergeRequest(parts[3], await readApprovalRequest(request))
        log('info', 'gitlab_merge_request_approved', { requestId, project: result.projectId, iid: result.iid, sha: result.sha, userId: result.user.id, username: result.user.username })
        return send(response, 200, result)
      } catch (error) {
        if (!(error instanceof GitLabApprovalError)) throw error
        return send(response, error.status, { error: error.message })
      }
    }
    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'api' && parts[1] === 'config') {
      return send(response, 200, {
        autoRefreshSeconds: autoRefreshSeconds(),
        statusRequestTimeoutMs: teamCityServiceStatusTimeoutMs() + 60000,
      })
    }
    if (request.method === 'GET' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'teamcity' && parts[2] === 'builds') {
      const buildId = decodePathPart(parts[3])
      if (!buildId || !/^\d+$/.test(buildId)) return send(response, 400, { error: 'Invalid TeamCity build ID' })
      return send(response, 200, await getTeamCityBuildProgress(buildId))
    }
    if (request.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'teamcity' && parts[2] === 'components' && parts[4] === 'trigger') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const componentKey = decodePathPart(parts[3])?.toLowerCase()
      const configuration = teamCityComponentBuildTypes().find((component) => component.key === componentKey)
      if (!configuration) return send(response, 404, { error: 'TeamCity component was not found' })
      let requestedRelease
      try { requestedRelease = await readComponentBuildRelease(request) } catch (error) {
        return send(response, error.message === 'Request body is too large' ? 413 : 400, { error: error.message })
      }
      if (!integrationConfigured('TEAMCITY')) return send(response, 503, { error: 'TeamCity is not configured' })
      const branch = requestedRelease || currentTeamCityBranch()
      if (!branch) return send(response, 409, { error: 'CURRENT_RELEASE is not configured' })

      const actionKey = `${configuration.key}:${branch}`.toLowerCase()
      const activeRequest = componentBuildActionLocks.get(actionKey)
      if (activeRequest) {
        const progress = activeRequest.buildId
          ? await getTeamCityBuildProgress(activeRequest.buildId)
          : { status: 'queued' }
        const recentlySubmitted = Date.now() - activeRequest.startedAt < 15 * 60 * 1000
        if (['queued', 'running'].includes(progress.status) || (progress.status === 'unknown' && recentlySubmitted)) {
          return send(response, 409, { error: `${configuration.label} already has a build in progress on ${branch}` }, { 'Retry-After': '15' })
        }
        componentBuildActionLocks.delete(actionKey)
      }

      const activity = await getTeamCityComponentActivity(configuration, branch)
      if (activity.status === 'unknown') return send(response, 503, { error: activity.reason || `Unable to check pending ${configuration.label} changes` })
      if (activity.activeBuild) return send(response, 409, { error: `${configuration.label} already has a ${activity.activeBuild.state} build on ${branch}` })
      if (!activity.pendingChanges && !activity.pendingBuilds.length) return send(response, 409, { error: `${configuration.label} has no pending changes or newer dependency builds on ${branch}` })

      componentBuildActionLocks.set(actionKey, { startedAt: Date.now() })
      let result
      try {
        const properties = configuration.key === 'console'
          ? [
              { name: 'reverse.dep.*.system.Version', value: normalizeTeamCityBranch(branch)?.slice(1) },
              { name: 'system.Version', value: normalizeTeamCityBranch(branch)?.slice(1) },
            ]
          : []
        result = await queueTeamCityBuild(
          configuration.buildTypeId,
          properties,
          '',
          { branchName: branch },
        )
      } finally {
        if (!result || result.status !== 'queued') componentBuildActionLocks.delete(actionKey)
      }
      if (result.status === 'queued') componentBuildActionLocks.set(actionKey, { buildId: result.buildId, startedAt: Date.now() })
      const responseBody = { ...result, component: configuration.label, componentKey: configuration.key, branch, pendingChanges: activity.pendingChanges, pendingBuilds: activity.pendingBuilds }
      log('info', 'component_build_requested', { requestId, component: configuration.label, branch, buildTypeId: configuration.buildTypeId, result: result.status, buildId: result.buildId })
      return send(response, result.status === 'queued' ? 202 : 503, responseBody)
    }
    if (request.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'servers' && parts[3] === 'deploy') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const inventory = await readInventory()
      const serverName = decodePathPart(parts[2])
      if (serverName === undefined) return send(response, 400, { error: 'Invalid server name' })
      const server = inventory.find((item) => item.name === serverName)
      if (!server) return send(response, 404, { error: 'Server not found' })
      if (!server.deploymentBuildTypeId) return send(response, 409, { error: 'Deployment pipeline is not configured for this server' })
      const deploymentOptions = request.headers['content-type'] ? await readScheduleRequest(request) : {}

      return await deploymentScheduler.guardImmediate(server.name, async () => {
      const actionKey = serverStatusCacheKey(server.name)
      if (!integrationConfigured('TEAMCITY')) return send(response, 503, { error: 'TeamCity is not configured' })
      try {
        if (await isTeamCityDeploymentBusy(server)) {
          return send(response, 409, { error: `A deployment for ${server.name} is already in progress` }, { 'Retry-After': '15' })
        }
      } catch {
        return send(response, 503, { error: `Unable to check TeamCity for active deployments to ${server.name}` })
      }

      const trackedJob = await deploymentScheduler.beginImmediate(server, configuredValue('DASHBOARD_USERNAME') || 'development', deploymentOptions)
      deploymentActionLocks.set(actionKey, { startedAt: Date.now() })
      let result
      try {
        result = await queueTeamCityDeployment(server)
      } finally {
        if (!result || result.status !== 'queued') deploymentActionLocks.delete(actionKey)
        try { await deploymentScheduler.finishImmediate(trackedJob.id, result) }
        catch {
          log('warn', 'deployment_tracking_unconfirmed', { requestId, server: server.name, scheduleId: trackedJob.id })
          if (result) result.reason = 'Deployment submission was processed, but tracking could not be saved. Check TeamCity before taking another action.'
        }
      }
      if (result.status === 'queued') deploymentActionLocks.set(actionKey, { buildId: result.buildId, startedAt: Date.now() })
      log('info', 'deployment_requested', { requestId, server: server.name, buildTypeId: server.deploymentBuildTypeId, result: result.status, buildId: result.buildId })
      return send(response, result.status === 'queued' ? 202 : 503, result)
      })
    }
    if (request.method === 'GET' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'servers' && parts[3] === 'services') {
      const inventory = await readInventory()
      const serverName = decodePathPart(parts[2])
      const serviceName = decodePathPart(parts[4])
      if (serverName === undefined || serviceName === undefined) return send(response, 400, { error: 'Invalid server or service name' })
      const server = inventory.find((item) => item.name === serverName)
      const service = server?.services?.find((item) => item.name === serviceName)
      if (!server || !service) return send(response, 404, { error: 'Server or service not found' })
      if (teamCityServiceConfigured()) {
        const status = await getTeamCityMachineStatus(inventory, {
          force: requestUrl.searchParams.has('refresh'),
          serverName: server.name,
        })
        return send(response, 200, { status: status?.services.get(serviceStatusKey(server.name, service.name)) || 'unknown' })
      }
      if (!(await isReachable(server.ip))) return send(response, 200, { status: 'unknown', reason: 'Server is unreachable' })
      return send(response, 200, await remoteService(server.ip, service.serviceKey || service.name))
    }
    if (request.method === 'POST' && parts.length === 6 && parts[0] === 'api' && parts[1] === 'servers' && parts[3] === 'services' && ['start', 'stop'].includes(parts[5])) {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const inventory = await readInventory()
      const serverName = decodePathPart(parts[2])
      const serviceName = decodePathPart(parts[4])
      if (serverName === undefined || serviceName === undefined) return send(response, 400, { error: 'Invalid server or service name' })
      const server = inventory.find((item) => item.name === serverName)
      const service = server?.services?.find((item) => item.name === serviceName)
      if (!server || !service) return send(response, 404, { error: 'Server or service not found' })

      const actionKey = serviceStatusKey(server.name, service.name)
      const lockedUntil = serviceActionLocks.get(actionKey) || 0
      if (lockedUntil > Date.now()) {
        return send(response, 409, { error: 'A service action is already in progress; retry shortly' }, { 'Retry-After': String(Number.isFinite(lockedUntil) ? Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) : 15) })
      }
      serviceActionLocks.set(actionKey, Date.now() + 15000)
      let result
      try {
        if (teamCityServiceConfigured()) result = await queueTeamCityServiceAction(server, service, parts[5])
        else if (!(await isReachable(server.ip))) result = { status: 'unknown', reason: 'Server is unreachable' }
        else result = await remoteService(server.ip, service.serviceKey || service.name, parts[5])
      } finally {
        if (!result || result.status !== 'queued') serviceActionLocks.delete(actionKey)
      }
      if (result.status === 'queued') serviceActionLocks.set(actionKey, Date.now() + 30000)
      log('info', 'service_action_requested', { requestId, server: server.name, service: service.name, action: parts[5], result: result.status, buildId: result.buildId })
      return send(response, result.status === 'unknown' ? 503 : result.status === 'queued' ? 202 : 200, result)
    }
    if (request.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'servers' && parts[3] === 'iis' && parts[4] === 'restart') {
      if (request.headers['x-pulseboard-request'] !== '1') return send(response, 403, { error: 'Missing request verification header' })
      const inventory = await readInventory()
      const serverName = decodePathPart(parts[2])
      if (serverName === undefined) return send(response, 400, { error: 'Invalid server name' })
      const server = inventory.find((item) => item.name === serverName && item.services)
      if (!server) return send(response, 404, { error: 'Test server not found' })

      const actionKey = serviceStatusKey(server.name, 'IIS')
      const lockedUntil = serviceActionLocks.get(actionKey) || 0
      if (lockedUntil > Date.now()) {
        return send(response, 409, { error: 'An IIS restart is already in progress; retry shortly' }, { 'Retry-After': String(Number.isFinite(lockedUntil) ? Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) : 15) })
      }
      serviceActionLocks.set(actionKey, Date.now() + 15000)
      let result
      try {
        if (teamCityServiceConfigured()) result = await queueTeamCityIisRestart(server)
        else if (!(await isReachable(server.ip))) result = { status: 'unknown', reason: 'Server is unreachable' }
        else result = await remoteIisRestart(server.ip)
      } finally {
        if (!result || result.status !== 'queued') serviceActionLocks.delete(actionKey)
      }
      if (result.status === 'queued') serviceActionLocks.set(actionKey, Date.now() + 30000)
      log('info', 'iis_restart_requested', { requestId, server: server.name, result: result.status, buildId: result.buildId })
      return send(response, result.status === 'unknown' ? 503 : result.status === 'queued' ? 202 : 200, result)
    }
    if (['GET', 'HEAD'].includes(request.method) && parts[0] !== 'api') return serveFrontend(request, response, requestUrl)
    return send(response, 404, { error: 'Not found' })
  } catch (error) {
    if (error instanceof EnvironmentError) return send(response, error.status, { error: error.message })
    if (error instanceof DeploymentScheduleError) return send(response, error.status, { error: error.message })
    if (error instanceof ScheduledJobError || error instanceof Ec2ScheduleError) return send(response, error.status, { error: error.message })
    log('error', 'request_failed', { requestId, error: error instanceof Error ? error.message : String(error) })
    return send(response, 500, { error: 'Internal server error', requestId })
  }
})

api.requestTimeout = teamCityServiceStatusTimeoutMs() + 60000
// Keep the upstream connection alive slightly longer than the common
// 60-second reverse-proxy idle timeout, while retaining bounded protection
// against incomplete request headers.
api.headersTimeout = 70000
api.keepAliveTimeout = 65000
api.keepAliveTimeoutBuffer = 1000
api.maxHeadersCount = 100
api.on('clientError', (error, socket) => {
  log('warn', 'client_error', {
    code: error.code,
    error: error.message,
    remoteAddress: socket.remoteAddress,
    remotePort: socket.remotePort,
  })
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
})

function startServer() {
  validateRuntimeConfig()
  approvalNotificationSettings()
  storageNotificationSettings()
  return api.listen(port, host, () => {
    deploymentScheduler.start()
    scheduledJobManager.start()
    ec2Scheduler.start()
    approvalNotifier.start()
    storageMonitor.start()
    log('info', 'server_started', { host, port, nodeEnv: process.env.NODE_ENV || 'development', authMode: authenticationMode() })
  })
}

function shutdown(signal, exitWhenClosed = false) {
  if (shuttingDown) return
  shuttingDown = true
  deploymentScheduler.stop()
  scheduledJobManager.stop()
  ec2Scheduler.stop()
  approvalNotifier.stop()
  storageMonitor.stop()
  log('info', 'server_stopping', { signal })
  api.close((error) => {
    if (error) log('error', 'server_shutdown_failed', { error: error.message })
    process.exitCode = error ? 1 : 0
    if (exitWhenClosed) process.exit(process.exitCode)
  })
  setTimeout(() => {
    log('warn', 'server_shutdown_forced')
    api.closeAllConnections()
    if (exitWhenClosed) process.exit(0)
  }, 10000).unref()
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMainModule) {
  if (process.argv.includes('--check-config')) {
    try {
      validateRuntimeConfig()
      approvalNotificationSettings()
      storageNotificationSettings()
      process.send?.({ valid: true })
    } catch (error) {
      process.send?.({ valid: false, error: error.message })
      process.exitCode = 1
    }
    process.disconnect?.()
  } else {
    startServer()
    process.on('SIGINT', () => shutdown('SIGINT', true))
    process.on('SIGTERM', () => shutdown('SIGTERM', true))
    process.on('message', (message) => { if (message?.type === 'shutdown') shutdown('supervisor', true) })
    process.on('disconnect', () => shutdown('supervisor disconnected', true))
  }
}

export {
  aggregatePendingChangeSources,
  api,
  deploymentScheduler,
  scheduledJobManager,
  serviceStatusTargets,
  getTeamCityBuildProgress,
  getTeamCityComponentActivity,
  compareDeploymentBuilds,
  currentTeamCityBranch,
  filterTeamCityBuildsForBranch,
  getServerStatus,
  isReachable,
  normalizeTeamCityDate,
  normalizeTeamCityBranch,
  normalizeReleaseCheck,
  offlineServerStatus,
  parseDeploymentBuildLog,
  parseTeamCityDiskStatuses,
  parseTeamCityServiceStatuses,
  readInventory,
  startServer,
  summarizeTeamCityAgentStatus,
  teamCityBuildPayload,
  validateInventory,
  validateRuntimeConfig,
}
