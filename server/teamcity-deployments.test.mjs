import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { api, deploymentScheduler } from './index.mjs'

test('immediate and scheduled deployments queue the configured settings and wait only for the selected target', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pulseboard-deploy-'))
  const settings = { AUTH_MODE: 'none', DASHBOARD_USERNAME: 'test-operator', TEAMCITY_URL: 'https://teamcity.test', TEAMCITY_TOKEN: 'test-token', DEPLOYMENT_SCHEDULE_PATH: path.join(directory, 'schedules.json') }
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]))
  Object.assign(process.env, settings)
  context.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.equal(path.dirname(directory), path.resolve(tmpdir()))
    await rm(directory, { recursive: true, force: true })
  })

  const fetchLocal = globalThis.fetch
  const requests = []
  const activeBuilds = [
    { id: 100, target: 'QC03', state: 'running', action: 'Deploy' },
    { id: 101, target: 'QC01', state: 'running', action: 'Validate' },
  ]
  context.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, settings.TEAMCITY_URL)
    if (url.pathname === '/app/rest/buildQueue' && options.method === 'POST') {
      const payload = JSON.parse(options.body)
      requests.push(payload)
      const id = 200 + requests.length
      const target = payload.properties.property.find((item) => item.name === 'env.VENIO_TARGET').value
      activeBuilds.push({ id, target, state: 'queued', action: 'Deploy' })
      return Response.json({ id })
    }
    if (url.pathname === '/app/rest/builds/id:10') return Response.json({ id: 10, state: 'finished', status: 'SUCCESS' })
    if (url.pathname.startsWith('/app/rest/builds/id:')) {
      const id = Number(url.pathname.split(':').at(-1))
      return Response.json(activeBuilds.find((build) => build.id === id))
    }
    assert.equal(url.pathname, '/app/rest/builds')
    const locator = url.searchParams.get('locator')
    assert.match(locator, /buildType:\(id:VenioUS_DeployVenio_Run\)/)
    assert.match(locator, /property:\(name:env\.VENIO_ACTION,value:Deploy,matchType:equals\)/)
    const target = locator.match(/property:\(name:env\.VENIO_TARGET,value:(QC01|QC03),matchType:equals\)/)[1]
    const state = locator.match(/state:(running|queued)/)[1]
    return Response.json({ build: activeBuilds.filter((build) => build.state === state && build.target === target && build.action === 'Deploy') })
  })

  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  context.after(() => new Promise((resolve) => api.close(resolve)))
  const post = (endpoint, body = {}) => fetchLocal(`http://127.0.0.1:${api.address().port}/api/servers/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pulseboard-Request': '1' }, body: JSON.stringify(body),
  })
  assert.equal((await post('Dev-QC02/deploy')).status, 409)
  assert.equal((await post('Dev-QC03/deploy')).status, 409)
  assert.equal((await post('Dev-QC01/deploy')).status, 202)
  const scheduled = await post('Dev-QC03/deployment-schedule', { mode: 'after_build', afterBuildId: '10' })
  assert.equal(scheduled.status, 202)
  const job = await scheduled.json()
  await deploymentScheduler.tick()
  assert.equal((await deploymentScheduler.list('Dev-QC03'))[0].status, 'waiting_deployment')
  assert.equal(requests.length, 1)
  activeBuilds.shift()
  await deploymentScheduler.tick()
  assert.equal((await deploymentScheduler.list('Dev-QC03'))[0].status, 'queued')

  assert.equal(requests.length, 2)
  for (const [index, target, release] of [[0, 'QC01', '11.8.5.0'], [1, 'QC03', '11.8.4.2']]) {
    const payload = requests[index]
    assert.deepEqual(payload.buildType, { id: 'VenioUS_DeployVenio_Run' })
    assert.deepEqual(Object.fromEntries(payload.properties.property.map(({ name, value }) => [name, value])), {
      'env.VENIO_ACTION': 'Deploy', 'env.VENIO_TARGET': target, 'env.VENIO_COMPONENT': 'All',
      'env.VENIO_RELEASE': release, 'env.VENIO_VERSION': 'Latest', 'env.VENIO_PACKAGE': '', UpgradeDatabase: target === 'QC01' ? 'true' : 'false',
    })
  }
  assert.ok(requests[1].comment.text.includes(job.id))
})
