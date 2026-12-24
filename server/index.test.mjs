import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import {
  aggregatePendingChangeSources,
  api,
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
  scheduledJobManager,
  serviceStatusTargets,
  summarizeTeamCityAgentStatus,
  teamCityBuildPayload,
  validateInventory,
  validateRuntimeConfig,
} from './index.mjs'

test('normalizes release versions to TeamCity branches', () => {
  assert.equal(normalizeTeamCityBranch('11.8.5.0'), 'v11.8.5.0')
  assert.equal(normalizeTeamCityBranch('v11.8.4'), 'v11.8.4.0')
  assert.equal(normalizeTeamCityBranch('not-a-version'), undefined)
  assert.equal(normalizeReleaseCheck('11.8.5.0'), 'v11.8.5.0')
  assert.equal(normalizeReleaseCheck('v11.8.6'), 'v11.8.6.0')
  assert.equal(normalizeReleaseCheck('release/11.8.5'), undefined)
})

test('uses CURRENT_RELEASE as the exact TeamCity activity branch', () => {
  const previousRelease = process.env.CURRENT_RELEASE
  try {
    process.env.CURRENT_RELEASE = 'release/11.8.5-hotfix'
    assert.equal(currentTeamCityBranch(), 'release/11.8.5-hotfix')
  } finally {
    if (previousRelease === undefined) delete process.env.CURRENT_RELEASE
    else process.env.CURRENT_RELEASE = previousRelease
  }
})

test('keeps active TeamCity status isolated to the selected branch', () => {
  const builds = [
    { id: 1, branch: 'v11.8.4.0', state: 'running' },
    { id: 2, branch: 'v11.8.5.0', state: 'running' },
    { id: 3, state: 'queued' },
  ]
  assert.deepEqual(filterTeamCityBuildsForBranch(builds, 'v11.8.4.0'), [builds[0], builds[2]])
})

test('offline infrastructure machines skip dependent status data and controls', async () => {
  const server = {
    name: 'Offline-QC',
    ip: '192.0.2.10',
    group: 'Infrastructure',
    environment: 'QA',
    location: 'Test',
    services: [{ name: 'Search' }, { name: 'Export' }],
    deploymentBuildTypeId: 'Deploy_Offline_QC',
  }
  assert.deepEqual(offlineServerStatus(server), {
    ...server,
    status: 'offline',
    services: [{ name: 'Search', status: 'unknown' }, { name: 'Export', status: 'unknown' }],
    diskSpace: { status: 'unknown', volumes: [], reason: 'Machine is offline; disk check was skipped' },
  })
  const teamCitySource = { then: () => assert.fail('TeamCity status must not be awaited for an offline machine') }
  assert.deepEqual(await getServerStatus(server, teamCitySource, new Map(), undefined, false), offlineServerStatus(server))
})

test('uses the same ICMP host reachability signal as infrastructure monitoring', async () => {
  const checks = []
  assert.equal(await isReachable('192.0.2.10', { checkHost: async (ip) => { checks.push(ip); return { online: true, latencyMs: 4.2 } } }), true)
  assert.equal(await isReachable('192.0.2.11', { checkHost: async (ip) => { checks.push(ip); return { online: false, latencyMs: null } } }), false)
  assert.deepEqual(checks, ['192.0.2.10', '192.0.2.11'])
})

test('builds the TeamCity Console payload with the release version properties', () => {
  assert.deepEqual(teamCityBuildPayload(
    'MainRepository_Venio_VenioFRPWixSetup_Default',
    [
      { name: 'reverse.dep.*.system.Version', value: '11.8.5.0' },
      { name: 'system.Version', value: '11.8.5.0' },
    ],
    '',
    { branchName: 'v11.8.5.0' },
  ), {
    buildType: { id: 'MainRepository_Venio_VenioFRPWixSetup_Default' },
    comment: { text: '' },
    branchName: 'v11.8.5.0',
    properties: {
      property: [
        { name: 'reverse.dep.*.system.Version', value: '11.8.5.0' },
        { name: 'system.Version', value: '11.8.5.0' },
      ],
    },
  })
})

test('reads partial deployments from the pre-deployment snapshot and completed summary', () => {
  const log = `[08:17:07] : [Step 1/3] Latest available builds:
[08:17:07] : [Step 1/3]   Web      : 6212
[08:17:07] : [Step 1/3]   OnDemand : 5147
[08:17:07] : [Step 1/3]   Console  : 9999
[08:17:07] : [Step 1/3] Currently deployed builds:
[08:17:07] : [Step 1/3]   Web      : 6206
[08:17:07] : [Step 1/3]   OnDemand : 5143
[08:17:07] : [Step 1/3]   Console  : 4422
[08:17:07] : [Step 1/3] Deployment decision:
[08:19:12] : [Step 3/3] Web build      : 6212
[08:19:12] : [Step 3/3] OnDemand build : 5147
[08:19:12] : [Step 3/3] Console build  : 9999
[08:19:12] : [Step 3/3] Successfully deployed: Web, OnDemand`
  assert.deepEqual(parseDeploymentBuildLog(log), { Web: '6212', OnDemand: '5147', Console: '4422' })
  assert.deepEqual(parseDeploymentBuildLog(log.split('[08:19:12]')[0]), { Web: '6206', OnDemand: '5143', Console: '4422' })
  assert.deepEqual(parseDeploymentBuildLog(log.replace('OnDemand build : 5147', 'OnDemand build : unknown')), { Web: '6212', Console: '4422' })
  assert.equal(parseDeploymentBuildLog('[00:00:00] : [Step 1/3] Latest available builds:\n[00:00:00] : [Step 1/3] Web : 6212'), undefined)
})

test('reads QC02 component artifact paths without confusing unrelated paths', () => {
  const log = String.raw`[08:17:24] : [Step 1/1] +\\fs02.ad.veniosystems.com\teamcity\v11.8.4.2\OnDemand\20261201\5146\CloudBinary
[08:17:24] : [Step 1/1] +\\fs02.ad.veniosystems.com\teamcity\v11.8.4.2\Web\20261201\6211\CloudBinary
[08:17:24] : [Step 1/1] +\\fs02.ad.veniosystems.com\teamcity\v11.8.4.2\Console\20261127\4419\CloudBinary`
  assert.deepEqual(parseDeploymentBuildLog(log), { OnDemand: '5146', Web: '6211', Console: '4419' })
  assert.equal(parseDeploymentBuildLog('No build numbers'), undefined)
})

test('reads matched deployment artifacts and maps API to OnDemand', () => {
  const line = '[12:34:56] : [Step 1/3] &#x20;Matched Web=11.8.5.0/20261218/6243, API=11.8.5.0/20261218/5172, Console=11.8.5.0/20261215/4457'
  assert.deepEqual(parseDeploymentBuildLog(line), { Web: '6243', OnDemand: '5172', Console: '4457' })
  assert.deepEqual(parseDeploymentBuildLog('Matched Console=v11.8.5.0/20261215/4457, Web=11.8.5.0/20261218/6243, API=invalid'), { Console: '4457', Web: '6243' })
  assert.deepEqual(parseDeploymentBuildLog('Currently deployed builds:\nWeb : 6000\nMatched Web=bad, API=11.8.5.0/20261218/5172'), { OnDemand: '5172' })
  assert.deepEqual(parseDeploymentBuildLog('Matched Web=11.8.5.0/20261218/6243, Web=11.8.5.0/20261218/6244, API=11.8.5.0/20261218/5172'), { OnDemand: '5172' })
  assert.deepEqual(parseDeploymentBuildLog('Matched Web=11.8.5.0/20261218/6243, Web=bad, API=11.8.5.0/20261218/5172'), { OnDemand: '5172' })
  assert.deepEqual(parseDeploymentBuildLog('Matched Next=11.8.4.2/36420, API=11.8.4.2/20261218/5173'), { 'Venio-Next': '36420', OnDemand: '5173' })
  assert.deepEqual(parseDeploymentBuildLog('Matched Next=11.8.4.2/36420'), { 'Venio-Next': '36420' })
  assert.equal(parseDeploymentBuildLog('Matched API=11.8.4.2/20261218/5173, Next=11.8.4.2/36420\nValidate QC03 2 verified 0 applied. Changed files in full comparison: 0'), undefined)
  assert.equal(parseDeploymentBuildLog('Matched Web=11.8.5.0/20261218/6243-extra'), undefined)
})

test('reads mapped deployment logs and does not use failed deployment output', async (context) => {
  const savedUrl = process.env.TEAMCITY_URL
  const savedToken = process.env.TEAMCITY_TOKEN
  const savedFetch = globalThis.fetch
  process.env.TEAMCITY_URL = 'https://teamcity.example'
  process.env.TEAMCITY_TOKEN = 'test-token'
  context.after(() => {
    globalThis.fetch = savedFetch
    if (savedUrl === undefined) delete process.env.TEAMCITY_URL
    else process.env.TEAMCITY_URL = savedUrl
    if (savedToken === undefined) delete process.env.TEAMCITY_TOKEN
    else process.env.TEAMCITY_TOKEN = savedToken
  })
  const server = { name: 'QC-Test', ip: '192.0.2.10', group: 'Test machines', services: [], deploymentBuildTypeId: 'Mapped_Deployment', releaseBranch: 'v11.8.4.2' }
  let status = 'SUCCESS'
  const requests = []
  globalThis.fetch = async (url) => {
    requests.push(String(url))
    if (String(url).includes('/app/rest/builds?')) {
      const locator = new URL(url).searchParams.get('locator')
      if (locator.includes('Mapped_Deployment')) return Response.json({ build: [{ id: 123, number: '5', status }] })
      return Response.json({ build: [] })
    }
    if (String(url).includes('/app/rest/builds/id:123/log')) return new Response('[00:00:00] : [Step 1/3] Currently deployed builds:\n[00:00:00] : [Step 1/3] Web : 12\n[00:00:00] : [Step 1/3] Deployment decision:')
    throw new Error(`Unexpected request: ${url}`)
  }
  const machineStatus = { disks: new Map(), services: new Map() }
  const success = await getServerStatus(server, machineStatus, new Map(), undefined, true)
  assert.deepEqual(success.deployedBuilds, { Web: '12' })
  assert.ok(requests.some((url) => url.includes('/id:123/log')))
  assert.ok(requests.every((url) => !url.includes('build.html')))
  requests.length = 0
  status = 'FAILURE'
  const failure = await getServerStatus(server, machineStatus, new Map(), undefined, true)
  assert.equal(failure.deployedBuilds, undefined)
  assert.match(failure.deployment.reason, /did not succeed/)
  assert.ok(requests.every((url) => !url.includes('/log')))
})

test('compares deployed builds using their uniquely identified TeamCity branch without querying the QC endpoint', async (context) => {
  const savedUrl = process.env.TEAMCITY_URL
  const savedToken = process.env.TEAMCITY_TOKEN
  const savedFetch = globalThis.fetch
  process.env.TEAMCITY_URL = 'https://teamcity.example'
  process.env.TEAMCITY_TOKEN = 'test-token'
  context.after(() => {
    globalThis.fetch = savedFetch
    if (savedUrl === undefined) delete process.env.TEAMCITY_URL
    else process.env.TEAMCITY_URL = savedUrl
    if (savedToken === undefined) delete process.env.TEAMCITY_TOKEN
    else process.env.TEAMCITY_TOKEN = savedToken
  })
  const server = { name: 'QC-Test', ip: '192.0.2.10', group: 'Test machines', services: [], deploymentBuildTypeId: 'Mapped_Deployment' }
  const state = { disks: new Map(), services: new Map() }
  let branchByNumber = { 6243: 'v11.8.4.2', 5172: 'v11.8.4.2', 4457: 'v11.8.4.2' }
  let ambiguous = false
  const requests = []
  globalThis.fetch = async (input) => {
    const url = String(input)
    requests.push(url)
    if (url.includes('/id:123/log')) return new Response(String.raw`+\\fs02\teamcity\v11.8.4.2\Web\20261218\6243\CloudBinary
+\\fs02\teamcity\v11.8.4.2\OnDemand\20261218\5172\CloudBinary
+\\fs02\teamcity\v11.8.4.2\Console\20261215\4457\CloudBinary`)
    if (url.includes('/app/rest/builds?')) {
      const locator = new URL(url).searchParams.get('locator')
      if (locator.includes('Mapped_Deployment')) return Response.json({ build: [{ id: 123, status: 'SUCCESS' }] })
      const number = locator.match(/number:(\d+)/)?.[1]
      if (number) {
        const build = { number, branchName: branchByNumber[number] }
        return Response.json({ build: ambiguous && number === '6243' ? [build, build] : [build] })
      }
      assert.match(locator, /branch:v11\.8\.4\.2/)
      const latest = locator.includes('VenioFRPWixSetup') ? '4457' : locator.includes('OnDemandAPI') ? '5172' : '6244'
      return Response.json({ build: [{ number: latest }] })
    }
    throw new Error(`Unexpected request: ${url}`)
  }
  const success = await getServerStatus(server, { then: () => assert.fail('QC deployment checks must not request service status') }, new Map(), undefined, false)
  assert.deepEqual(success.deployedBuilds, { Web: '6243', OnDemand: '5172', Console: '4457' })
  assert.equal(success.status, 'unknown')
  assert.equal(success.releaseVersion, '11.8.4.2')
  assert.equal(success.releaseSource, 'teamcity')
  assert.equal(success.deployment.branch, 'v11.8.4.2')
  assert.equal(success.deployment.status, 'available')
  assert.deepEqual(success.deployment.changedComponents, ['Web'])

  branchByNumber = { ...branchByNumber, 5172: 'v11.8.5.0' }
  const conflicting = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(conflicting.releaseVersion, undefined)
  assert.equal(conflicting.deployment.status, 'unknown')
  assert.equal(conflicting.deployment.canDeploy, false)

  branchByNumber[5172] = 'v11.8.4.2'
  ambiguous = true
  const duplicate = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(duplicate.releaseVersion, undefined)
  assert.equal(duplicate.deployment.status, 'unknown')
  assert.ok(requests.length > 0 && requests.every((url) => url.startsWith('https://teamcity.example/')))
})

test('uses the matched release from the latest deployment, skipping validation and staging runs', async (context) => {
  const savedUrl = process.env.TEAMCITY_URL
  const savedToken = process.env.TEAMCITY_TOKEN
  const savedFetch = globalThis.fetch
  process.env.TEAMCITY_URL = 'https://teamcity.example'
  process.env.TEAMCITY_TOKEN = 'test-token'
  context.after(() => {
    globalThis.fetch = savedFetch
    if (savedUrl === undefined) delete process.env.TEAMCITY_URL
    else process.env.TEAMCITY_URL = savedUrl
    if (savedToken === undefined) delete process.env.TEAMCITY_TOKEN
    else process.env.TEAMCITY_TOKEN = savedToken
  })
  const server = { name: 'Dev-QC03', ip: '192.0.2.10', group: 'Test machines', services: [], deploymentBuildTypeId: 'Mapped_Deployment' }
  const state = { disks: new Map(), services: new Map() }
  const validation = { id: 172805, status: 'SUCCESS', statusText: 'Validate QC03 2 verified 0 applied' }
  const validation2 = { id: 172800, status: 'SUCCESS', statusText: 'Validate QC03 8 verified 0 applied' }
  const stage = { id: 172799, status: 'SUCCESS', statusText: 'Stage QC03 1 verified 0 applied' }
  const deployment = { id: 172741, number: '221', status: 'SUCCESS', statusText: 'Deploy QC03 6 verified 8 applied' }
  let runs = [validation, validation2, stage, deployment]
  const logs = {
    172741: '[18:25:11] : [Step 1/1] Matched Web=11.8.4.2/20261218/6244, API=11.8.4.2/20261218/5173, Console=11.8.4.2/20261215/4455\n[18:41:30] : [Step 1/1] Deploy QC03 6 verified 8 applied. Changed files in full comparison: 8',
    172707: '[15:52:18] : [Step 1/1] &#x20;Matched Web=11.8.5.0/20261218/6243, API=11.8.5.0/20261218/5172, Console=11.8.5.0/20261215/4457\n[16:18:18] : [Step 1/1] Deploy QC01 6 verified 43 applied. Changed files in full comparison: 43',
    172805: 'Matched API=11.8.4.2/20261218/5173, Next=11.8.4.2/36420\nValidate QC03 2 verified 0 applied. Changed files in full comparison: 0',
  }
  let requests = []
  globalThis.fetch = async (input) => {
    const url = String(input)
    requests.push(url)
    const logId = url.match(/\/id:(\d+)\/log/)?.[1]
    if (logId) return new Response(logs[logId] || '')
    if (url.includes('/app/rest/builds?')) {
      const locator = new URL(url).searchParams.get('locator')
      if (locator.includes('Mapped_Deployment')) return Response.json({ build: runs })
      assert.doesNotMatch(locator, /number:/)
      const number = locator.includes('VenioFRPWixSetup') ? '4455' : locator.includes('OnDemandAPI') ? '5173' : '6245'
      return Response.json({ build: [{ number }] })
    }
    throw new Error('Unexpected TeamCity request')
  }

  let result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.deployment.id, 172741)
  assert.deepEqual(result.deployedBuilds, { Web: '6244', OnDemand: '5173', Console: '4455' })
  assert.equal(result.releaseVersion, '11.8.4.2')
  assert.equal(result.releaseSource, 'deployment-log')
  assert.equal(result.deployment.branch, 'v11.8.4.2')
  assert.equal(result.deployment.status, 'available')
  assert.deepEqual(result.deployment.changedComponents, ['Web'])
  assert.ok(requests.every((url) => !url.includes('/id:172805/log') && !url.includes('/id:172800/log') && !url.includes('/id:172799/log')))
  assert.ok(requests.every((url) => !new URL(url).searchParams.get('locator')?.includes('number:')))

  runs = [{ id: 172707, status: 'SUCCESS', statusText: 'Deploy QC01 6 verified 43 applied' }]
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '6243', OnDemand: '5172', Console: '4457' })
  assert.equal(result.releaseVersion, '11.8.5.0')
  assert.equal(result.releaseSource, 'deployment-log')

  logs[172707] = logs[172707].replace('API=11.8.5.0', 'API=11.8.4.2')
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.releaseVersion, undefined)
  assert.equal(result.deployment.canDeploy, false)

  logs[172707] = logs[172707].replace('API=11.8.4.2', 'API=11.8')
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.releaseVersion, undefined)
  assert.equal(result.deployment.canDeploy, false)

  requests = []
  runs = [validation, { id: 172806, status: 'FAILURE', statusText: 'Deployment failed' }, deployment]
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.deployment.id, 172806)
  assert.equal(result.deployedBuilds, undefined)
  assert.equal(result.releaseVersion, undefined)
  assert.equal(result.deployment.canDeploy, false)
  assert.equal(result.lastSuccessfulDeployment.id, deployment.id)
  assert.equal(result.lastSuccessfulDeployment.releaseVersion, '11.8.4.2')
  assert.deepEqual(result.lastSuccessfulDeployment.builds, { Web: '6244', OnDemand: '5173', Console: '4455' })
  assert.match(result.deployment.reason, /did not succeed/)
  assert.ok(requests.every((url) => !url.includes('/id:172806/log') && !url.includes('/id:172805/log')))

  runs = [validation, validation2, stage]
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.deployedBuilds, undefined)

  // A missing statusText must not turn a validation log into a deployment.
  runs = [{ id: 172805, status: 'SUCCESS' }]
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.deployedBuilds, undefined)
})

test('reconstructs partial matched deployments across validation runs without crossing failures', async (context) => {
  const savedUrl = process.env.TEAMCITY_URL
  const savedToken = process.env.TEAMCITY_TOKEN
  const savedFetch = globalThis.fetch
  process.env.TEAMCITY_URL = 'https://teamcity.example'
  process.env.TEAMCITY_TOKEN = 'test-token'
  context.after(() => {
    globalThis.fetch = savedFetch
    if (savedUrl === undefined) delete process.env.TEAMCITY_URL
    else process.env.TEAMCITY_URL = savedUrl
    if (savedToken === undefined) delete process.env.TEAMCITY_TOKEN
    else process.env.TEAMCITY_TOKEN = savedToken
  })
  const server = { name: 'QC-Test', ip: '192.0.2.10', group: 'Test machines', services: [], deploymentBuildTypeId: 'Mapped_Deployment' }
  const state = { disks: new Map(), services: new Map() }
  const latest = { id: 3, status: 'SUCCESS', statusText: 'Deploy QC03 2 verified 8 applied' }
  let middle = { id: 2, status: 'SUCCESS', statusText: 'Validate QC03 6 verified 0 applied' }
  const previous = { id: 1, status: 'SUCCESS', statusText: 'Deploy QC03 6 verified 37 applied' }
  const logs = {
    3: 'Matched API=11.8.4.2/20261218/5173, Next=11.8.4.2/36420\nDeploy QC03 2 verified 8 applied. Changed files in full comparison: 8',
    1: 'Matched Web=11.8.4.2/20261217/6200, API=11.8.4.2/20261217/5100, Console=11.8.4.2/20261215/4455\nDeploy QC03 6 verified 37 applied. Changed files in full comparison: 37',
  }
  let requests = []
  globalThis.fetch = async (input) => {
    const url = String(input)
    requests.push(url)
    const logId = url.match(/\/id:(\d+)\/log/)?.[1]
    if (logId) return new Response(logs[logId] || '')
    if (url.includes('/app/rest/builds?')) {
      const locator = new URL(url).searchParams.get('locator')
      if (locator.includes('Mapped_Deployment')) return Response.json({ build: [latest, middle, previous] })
      assert.doesNotMatch(locator, /number:/)
      return Response.json({ build: [{ number: '1' }] })
    }
    throw new Error('Unexpected TeamCity request')
  }
  let result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { OnDemand: '5173', 'Venio-Next': '36420', Web: '6200', Console: '4455' })
  assert.equal(result.releaseVersion, '11.8.4.2')
  assert.ok(requests.some((url) => url.includes('/id:1/log')))
  assert.ok(requests.every((url) => !url.includes('/id:2/log')))

  logs[1] = logs[1].replaceAll('11.8.4.2', '11.8.5.0')
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.equal(result.releaseVersion, undefined)
  assert.equal(result.deployment.canDeploy, false)
  logs[1] = logs[1].replaceAll('11.8.5.0', '11.8.4.2')

  requests = []
  middle = { id: 2, status: 'FAILURE', statusText: 'Deployment failed' }
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { OnDemand: '5173', 'Venio-Next': '36420' })
  assert.ok(requests.every((url) => !url.includes('/id:1/log')))

  middle = { id: 2, status: 'SUCCESS', statusText: 'Validate QC03 6 verified 0 applied' }
  logs[3] = 'Matched Web=11.8.4.2/20261218/6244, API=invalid, Console=11.8.4.2/20261215/4455\nDeploy QC03 6 verified 8 applied'
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '6244', Console: '4455' })
})

test('reconstructs missing components from earlier runs and stops at uncertain history', async (context) => {
  const savedUrl = process.env.TEAMCITY_URL
  const savedToken = process.env.TEAMCITY_TOKEN
  const savedFetch = globalThis.fetch
  process.env.TEAMCITY_URL = 'https://teamcity.example'
  process.env.TEAMCITY_TOKEN = 'test-token'
  context.after(() => {
    globalThis.fetch = savedFetch
    if (savedUrl === undefined) delete process.env.TEAMCITY_URL
    else process.env.TEAMCITY_URL = savedUrl
    if (savedToken === undefined) delete process.env.TEAMCITY_TOKEN
    else process.env.TEAMCITY_TOKEN = savedToken
  })
  const server = {
    name: 'QC-Test', ip: '192.0.2.10', group: 'Test machines', services: [], deploymentBuildTypeId: 'Mapped_Deployment',
    deploymentParameters: { target: 'QC03', release: '11.8.4.2', upgradeDatabase: true },
  }
  const state = { disks: new Map(), services: new Map() }
  const log = (summary, selected) => `Latest available builds:\n${summary}\nSuccessfully deployed: ${selected}`
  const logs = {
    3: log('Web build : 20\nOnDemand build : 30', 'Web, OnDemand'),
    2: log('Console build : 10', 'Console'),
  }
  let previousStatus = 'SUCCESS'
  let calls = []
  globalThis.fetch = async (url) => {
    url = String(url)
    calls.push(url)
    if (url.includes('/app/rest/builds?')) {
      const locator = new URL(url).searchParams.get('locator')
      if (!locator.includes('Mapped_Deployment')) return Response.json({ build: [] })
      if (!locator.includes('property:(name:env.VENIO_TARGET,value:QC03,matchType:equals)') ||
          !locator.includes('property:(name:env.VENIO_ACTION,value:Deploy,matchType:equals)')) {
        return Response.json({ build: [{ id: 4, status: 'FAILURE', statusText: 'Deploy QC01 failed' }] })
      }
      return Response.json({ build: locator.includes('count:20')
        ? [{ id: 3, status: 'SUCCESS' }, { id: 2, status: previousStatus }]
        : [{ id: 3, number: '3', status: 'SUCCESS' }] })
    }
    const match = url.match(/id:(\d+)\/log/)
    if (match) return new Response(logs[match[1]] || '')
    throw new Error(`Unexpected request: ${url}`)
  }
  let result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '20', OnDemand: '30', Console: '10' })
  previousStatus = 'FAILURE'
  calls = []
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '20', OnDemand: '30' })
  assert.ok(calls.every((url) => !url.includes('id:2/log')))
  previousStatus = 'SUCCESS'
  logs[3] = log('Web build : 20\nOnDemand build : 30', 'Web, OnDemand, Console')
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '20', OnDemand: '30' })
  calls = []
  logs[3] = 'Matched Web=11.8.5.0/20261218/6243, API=invalid, Console=11.8.5.0/20261215/4457'
  result = await getServerStatus(server, state, new Map(), undefined, true)
  assert.deepEqual(result.deployedBuilds, { Web: '6243', Console: '4457' })
  assert.equal(result.releaseVersion, '11.8.5.0')
  assert.equal(result.deployment.branch, 'v11.8.4.2')
  assert.ok(calls.some((url) => new URL(url).searchParams.get('locator')?.includes('branch:v11.8.4.2')))
  assert.ok(calls.every((url) => !url.includes('id:2/log')))
})

test('compares deployed builds with latest successful TeamCity builds', () => {
  const deployed = { Console: '4348', OnDemand: '5034', Web: '6026' }
  const latest = {
    Console: { number: '4348', webUrl: 'https://teamcity.example/console/4348' },
    OnDemand: { number: '5035', webUrl: 'https://teamcity.example/ondemand/5035' },
    Web: { number: '6026', webUrl: 'https://teamcity.example/web/6026' },
  }
  assert.deepEqual(compareDeploymentBuilds(deployed, latest), {
    status: 'available',
    changedComponents: ['OnDemand'],
    comparisons: [
      { name: 'Console', deployed: '4348', available: '4348', status: 'current', webUrl: 'https://teamcity.example/console/4348' },
      { name: 'OnDemand', deployed: '5034', available: '5035', status: 'available', webUrl: 'https://teamcity.example/ondemand/5035' },
      { name: 'Web', deployed: '6026', available: '6026', status: 'current', webUrl: 'https://teamcity.example/web/6026' },
    ],
  })
  const qc03Comparison = compareDeploymentBuilds(
    { Console: '4337', OnDemand: '5027', Web: '6007', 'Venio-Next': '34768' },
    { Console: { number: '4337' }, OnDemand: { number: '5027' }, Web: { number: '6013' } },
  )
  assert.equal(qc03Comparison.status, 'available')
  assert.deepEqual(qc03Comparison.changedComponents, ['Web'])
  assert.equal(compareDeploymentBuilds(deployed, {}).status, 'unknown')
})

test('normalizes TeamCity timestamps', () => {
  assert.equal(normalizeTeamCityDate('20260903T101530+0545'), '2026-09-03T04:30:30.000Z')
  assert.equal(normalizeTeamCityDate('not-a-date'), undefined)
})

test('deduplicates Console pending changes across dependency configurations', () => {
  assert.deepEqual(aggregatePendingChangeSources([
    {
      buildTypeId: 'Console_Desktop',
      name: 'VenioDesktop',
      changes: [{ id: 101 }, { id: 102 }],
      pendingChanges: 2,
    },
    {
      buildTypeId: 'Console_Search',
      name: 'SearchServer',
      changes: [{ id: 102 }, { id: 103 }],
      pendingChanges: 2,
    },
    {
      buildTypeId: 'Console_Setup',
      name: 'VenioFPRWixSetup',
      changes: [],
      pendingChanges: 0,
    },
  ]), {
    pendingChanges: 3,
    pendingSources: [
      { buildTypeId: 'Console_Desktop', name: 'VenioDesktop', pendingChanges: 2, webUrl: undefined },
      { buildTypeId: 'Console_Search', name: 'SearchServer', pendingChanges: 2, webUrl: undefined },
    ],
    truncated: false,
  })
})

test('derives TeamCity agent availability from connected instances and running builds', () => {
  const inventory = {
    status: 'available',
    agents: [
      { id: 7, ip: '172.31.76.142', connected: true, build: { id: 163561, state: 'running', buildTypeId: 'Api_Setup' } },
      { id: 8, ip: '172.31.76.142', connected: true },
      { id: 9, ip: '172.31.1.10', connected: false },
    ],
  }
  assert.deepEqual(summarizeTeamCityAgentStatus('172.31.76.142', inventory), {
    status: 'online',
    instances: 2,
    connectedInstances: 2,
    runningBuilds: [{
      agentId: 7,
      agentName: undefined,
      id: 163561,
      number: undefined,
      state: 'running',
      status: undefined,
      webUrl: undefined,
      buildTypeId: 'Api_Setup',
    }],
  })
  assert.equal(summarizeTeamCityAgentStatus('172.31.1.10', inventory).status, 'offline')
  assert.equal(summarizeTeamCityAgentStatus('172.31.99.99', inventory).status, 'unknown')
})

test('parses only supported service status markers', () => {
  const statuses = parseTeamCityServiceStatuses([
    'PULSEBOARD_SERVICE_STATUS|Dev-QC01|Search|Running',
    'PULSEBOARD_SERVICE_STATUS&#124;Dev-QC01&#124;Export&#124;Stopped',
    'PULSEBOARD_SERVICE_STATUS|Dev-QC01|Other|Invalid',
  ].join('\n'))

  assert.equal(statuses.get('dev-qc01:search'), 'running')
  assert.equal(statuses.get('dev-qc01:export'), 'stopped')
  assert.equal(statuses.has('dev-qc01:other'), false)
})

test('parses disk markers and classifies free-space thresholds', () => {
  const disks = parseTeamCityDiskStatuses([
    'PULSEBOARD_DISK_STATUS|Dev-QC01|C:|1000|500',
    'PULSEBOARD_DISK_STATUS&#124;Dev-QC01&#124;D:&#124;1000&#124;150',
    'PULSEBOARD_DISK_STATUS|Dev-QC01|E:|1000|50',
  ].join('\n')).get('dev-qc01')

  assert.deepEqual(disks, [
    { name: 'C:', totalBytes: 1000, freeBytes: 500, freePercent: 50, status: 'healthy' },
    { name: 'D:', totalBytes: 1000, freeBytes: 150, freePercent: 15, status: 'warning' },
    { name: 'E:', totalBytes: 1000, freeBytes: 50, freePercent: 5, status: 'critical' },
  ])
})

test('storage status targets carry the actual SMB share and backing volume label', () => {
  assert.deepEqual(serviceStatusTargets([{ name: 'FS02', remoteHost: 'fs02.ad.veniosystems.com', storageOnly: true, storage: { share: '\\\\fs02\\teamcity', drive: 'G:' } }]), [{
    serverName: 'FS02', target: 'fs02.ad.veniosystems.com', storageOnly: true, storageShare: '\\\\fs02\\teamcity', storageDrive: 'G:',
  }])
})

test('validates the configured inventory and rejects duplicate names', async () => {
  const inventory = await readInventory()
  assert.equal(inventory.length, 6)
  const byName = Object.fromEntries(inventory.map((server) => [server.name, server]))
  assert.equal(byName['Dev-QC01'].deploymentBuildTypeId, 'VenioUS_DeployVenio_Run')
  assert.equal(byName['Dev-QC02'].deploymentBuildTypeId, undefined)
  assert.equal(byName['Dev-QC03'].deploymentBuildTypeId, 'VenioUS_DeployVenio_Run')
  assert.equal(byName['Dev-QC04'].deploymentBuildTypeId, undefined)
  assert.equal(byName['TeamCity Agent'].teamCityAgent, true)
  assert.throws(() => validateInventory([
    { name: 'duplicate', ip: '127.0.0.1', group: 'Infrastructure', environment: 'test', location: 'local' },
    { name: 'Duplicate', ip: '127.0.0.2', group: 'Infrastructure', environment: 'test', location: 'local' },
  ]), /Duplicate server name/)
  assert.throws(() => validateInventory([
    { name: 'machine', ip: '127.0.0.1', group: 'Test machines', environment: 'test', location: 'local', releaseBranch: '11.8.5' },
  ]), /releaseBranch must use the form/)
  const qc01 = byName['Dev-QC01']
  assert.throws(() => validateInventory([{ ...qc01, deploymentParameters: undefined }]), /deploymentParameters/)
  for (const invalid of [{ target: '' }, { target: 'QC01,QC03' }, { release: 'Latest' }, { upgradeDatabase: 'false' }]) {
    assert.throws(() => validateInventory([{ ...qc01, deploymentParameters: { ...qc01.deploymentParameters, ...invalid } }]))
  }
})

test('fails closed when production authentication is disabled', () => {
  const previousNodeEnv = process.env.NODE_ENV
  const previousAuthMode = process.env.AUTH_MODE
  try {
    process.env.NODE_ENV = 'production'
    process.env.AUTH_MODE = 'none'
    assert.throws(() => validateRuntimeConfig(), /not allowed/)
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
    if (previousAuthMode === undefined) delete process.env.AUTH_MODE
    else process.env.AUTH_MODE = previousAuthMode
  }
})

test('serves health checks and protects API routes', async (context) => {
  const previous = {
    authMode: process.env.AUTH_MODE,
    username: process.env.DASHBOARD_USERNAME,
    password: process.env.DASHBOARD_PASSWORD,
    refresh: process.env.AUTO_REFRESH_SECONDS,
    statusTimeout: process.env.TEAMCITY_SERVICE_STATUS_TIMEOUT_MS,
  }
  process.env.AUTH_MODE = 'basic'
  process.env.DASHBOARD_USERNAME = 'operator'
  process.env.DASHBOARD_PASSWORD = 'a-long-test-password'
  process.env.AUTO_REFRESH_SECONDS = '45'
  process.env.TEAMCITY_SERVICE_STATUS_TIMEOUT_MS = '180000'
  validateRuntimeConfig()
  const listJobs = context.mock.method(scheduledJobManager, 'list', async () => [])
  const getJob = context.mock.method(scheduledJobManager, 'get', async () => ({ id: 'job-1', scriptContent: 'print(1)' }))
  const createJob = context.mock.method(scheduledJobManager, 'create', async (input) => ({ id: 'job-1', ...input, status: 'scheduled' }))
  const updateJob = context.mock.method(scheduledJobManager, 'update', async (id, input) => ({ id, ...input, status: 'scheduled' }))
  const runJob = context.mock.method(scheduledJobManager, 'runNow', async () => ({ id: 'job-1', status: 'running' }))
  const removeJob = context.mock.method(scheduledJobManager, 'remove', async () => ({ id: 'job-1' }))
  assert.equal(api.headersTimeout, 70000)
  assert.equal(api.keepAliveTimeout, 65000)

  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const address = api.address()
  assert(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const authorization = `Basic ${Buffer.from('operator:a-long-test-password').toString('base64')}`

  context.after(async () => {
    await new Promise((resolve, reject) => api.close((error) => error ? reject(error) : resolve()))
    for (const [name, value] of [
      ['AUTH_MODE', previous.authMode],
      ['DASHBOARD_USERNAME', previous.username],
      ['DASHBOARD_PASSWORD', previous.password],
      ['AUTO_REFRESH_SECONDS', previous.refresh],
      ['TEAMCITY_SERVICE_STATUS_TIMEOUT_MS', previous.statusTimeout],
    ]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const health = await fetch(`${baseUrl}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok' })
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff')

  const ready = await fetch(`${baseUrl}/readyz`)
  assert.equal(ready.status, 200)
  assert.deepEqual(await ready.json(), { status: 'ready' })

  const unauthorized = await fetch(`${baseUrl}/api/config`)
  assert.equal(unauthorized.status, 401)
  assert.match(unauthorized.headers.get('www-authenticate') || '', /^Basic /)
  assert.equal(unauthorized.headers.has('access-control-allow-origin'), false)

  assert.equal((await fetch(`${baseUrl}/api/ec2-schedules`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/ec2-schedules/Dev`, { method: 'PUT', headers: { Authorization: authorization } })).status, 403)
  assert.equal((await fetch(`${baseUrl}/api/ec2-schedules/Dev`, { method: 'DELETE', headers: { Authorization: authorization } })).status, 403)
  assert.equal((await fetch(`${baseUrl}/api/scheduled-jobs`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/scheduled-jobs`, { method: 'POST', headers: { Authorization: authorization } })).status, 403)
  const jobList = await fetch(`${baseUrl}/api/scheduled-jobs`, { headers: { Authorization: authorization } })
  assert.equal(jobList.status, 200)
  const jobListBody = await jobList.json()
  assert.deepEqual(jobListBody.jobs, [])
  assert.equal(typeof jobListBody.timeZone, 'string')
  assert.equal((await fetch(`${baseUrl}/api/scheduled-jobs/job-1`, { headers: { Authorization: authorization } })).status, 200)
  const createdJob = await fetch(`${baseUrl}/api/scheduled-jobs`, {
    method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json', 'X-Pulseboard-Request': '1' },
    body: JSON.stringify({ name: 'Test', language: 'python', sourceMode: 'inline', scriptContent: 'print(1)', schedule: { type: 'daily', time: '09:00' } }),
  })
  assert.equal(createdJob.status, 201)
  const updatedJob = await fetch(`${baseUrl}/api/scheduled-jobs/job-1`, {
    method: 'PUT', headers: { Authorization: authorization, 'Content-Type': 'application/json', 'X-Pulseboard-Request': '1' },
    body: JSON.stringify({ name: 'Edited', language: 'python', sourceMode: 'inline', scriptContent: 'print(2)', schedule: { type: 'weekdays', time: '17:30' } }),
  })
  assert.equal(updatedJob.status, 200)
  assert.equal((await fetch(`${baseUrl}/api/scheduled-jobs/job-1/run`, { method: 'POST', headers: { Authorization: authorization, 'X-Pulseboard-Request': '1' } })).status, 202)
  assert.equal((await fetch(`${baseUrl}/api/scheduled-jobs/job-1`, { method: 'DELETE', headers: { Authorization: authorization, 'X-Pulseboard-Request': '1' } })).status, 200)
  assert.equal(listJobs.mock.callCount(), 1)
  assert.equal(getJob.mock.callCount(), 1)
  assert.equal(createJob.mock.callCount(), 1)
  assert.equal(updateJob.mock.callCount(), 1)
  assert.equal(runJob.mock.callCount(), 1)
  assert.equal(removeJob.mock.callCount(), 1)

  const configuration = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: authorization } })
  assert.equal(configuration.status, 200)
  assert.deepEqual(await configuration.json(), { autoRefreshSeconds: 45, statusRequestTimeoutMs: 240000 })

  const invalidReleaseCheck = await fetch(`${baseUrl}/api/integrations?release=release%2F11.8.5`, { headers: { Authorization: authorization } })
  assert.equal(invalidReleaseCheck.status, 400)

  const invalidBuild = await fetch(`${baseUrl}/api/teamcity/builds/not-a-number`, { headers: { Authorization: authorization } })
  assert.equal(invalidBuild.status, 400)

  const unverifiedAction = await fetch(`${baseUrl}/api/servers/Dev-QC01/services/VenioSearchService/stop`, {
    method: 'POST',
    headers: { Authorization: authorization },
  })
  assert.equal(unverifiedAction.status, 403)

  const unverifiedEc2Action = await fetch(`${baseUrl}/api/infrastructure-status/Dev-QC01/stop`, {
    method: 'POST',
    headers: { Authorization: authorization },
  })
  assert.equal(unverifiedEc2Action.status, 403)

  const unverifiedIisRestart = await fetch(`${baseUrl}/api/servers/Dev-QC01/iis/restart`, {
    method: 'POST',
    headers: { Authorization: authorization },
  })
  assert.equal(unverifiedIisRestart.status, 403)

  const unverifiedDeployment = await fetch(`${baseUrl}/api/servers/Dev-QC01/deploy`, {
    method: 'POST',
    headers: { Authorization: authorization },
  })
  assert.equal(unverifiedDeployment.status, 403)

  const unverifiedComponentBuild = await fetch(`${baseUrl}/api/teamcity/components/api/trigger`, {
    method: 'POST',
    headers: { Authorization: authorization },
  })
  assert.equal(unverifiedComponentBuild.status, 403)

  const invalidCustomComponentBuild = await fetch(`${baseUrl}/api/teamcity/components/api/trigger`, {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/json', 'X-Pulseboard-Request': '1' },
    body: JSON.stringify({ release: 'release/11.8.5' }),
  })
  assert.equal(invalidCustomComponentBuild.status, 400)

  const unknownComponentBuild = await fetch(`${baseUrl}/api/teamcity/components/database/trigger`, {
    method: 'POST',
    headers: { Authorization: authorization, 'X-Pulseboard-Request': '1' },
  })
  assert.equal(unknownComponentBuild.status, 404)

  const privateInventory = await fetch(`${baseUrl}/servers.json`)
  assert.equal(privateInventory.status, 404)
})
