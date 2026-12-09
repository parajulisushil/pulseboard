import assert from 'node:assert/strict'
import test from 'node:test'
import { apiRequest } from '../src/api.ts'
import { clearErrors, getErrors, recordError, recordResponseErrors } from '../src/errorCenter.ts'

test('collects TeamCity and other feature failures and groups repeated reports', () => {
  clearErrors()
  const result = { teamcity: { components: [{ label: 'Console', status: 'unknown', reason: 'TeamCity request timed out after 10 seconds', errorDetails: { type: 'Timeout', operation: 'Read pending changes', buildTypeId: 'Setup', branch: 'v1', timeoutMs: 10000, checkedAt: 'ignored' } }] } }
  recordResponseErrors('/api/integrations?release=v1', result)
  recordResponseErrors('/api/integrations?release=v1', result)
  recordResponseErrors('/api/infrastructure-status', { panels: [{ name: 'Host', status: 'unknown', reason: 'Unable to read status' }] })
  assert.equal(getErrors().length, 2)
  assert.equal(getErrors()[0].feature, 'Infrastructure')
  assert.equal(getErrors()[1].count, 2)
  assert.equal(getErrors()[1].details.Operation, 'Read pending changes')
  assert.equal(getErrors()[1].details.Configuration, 'Setup')
  assert.equal(getErrors()[1].details['Timeout (ms)'], 10000)
  assert.equal(getErrors()[1].details.Component, 'Console')
  assert.equal(getErrors()[1].details.checkedAt, undefined)
})

test('bounds history and clears it', () => {
  clearErrors()
  for (let i = 0; i < 105; i++) recordError({ feature: 'Dashboard', message: `Failure ${i}`, category: 'Error' })
  assert.equal(getErrors().length, 100)
  assert.equal(getErrors()[0].message, 'Failure 104')
  clearErrors()
  assert.deepEqual(getErrors(), [])
})

test('deployment polling ignores older and superseded failures, and records a current failure only once', () => {
  clearErrors()
  const old = { id: 'old-error-test', serverName: 'QC01', status: 'failed', reason: 'Earlier deployment failed', buildId: 10, active: false }
  const running = { id: 'running-error-test', serverName: 'QC01', status: 'running', reason: 'Deployment running', active: true }
  recordResponseErrors('/api/deployment-schedules?server=QC01', { schedules: [running, old] })
  assert.deepEqual(getErrors(), [])
  recordResponseErrors('/api/deployment-schedules?server=QC01', { schedules: [{ ...old, supersededBy: { id: 11 } }] })
  assert.deepEqual(getErrors(), [])
  const failed = { ...old, id: 'new-error-test', reason: 'Current deployment failed', buildId: 12 }
  const response = { schedules: [failed, old] }
  recordResponseErrors('/api/deployment-schedules?server=QC01', response)
  recordResponseErrors('/api/deployment-schedules?server=QC01', response)
  assert.equal(getErrors().length, 1)
  assert.equal(getErrors()[0].message, 'Current deployment failed')
  assert.equal(getErrors()[0].count, 1)
  assert.equal(getErrors()[0].details.Machine, 'QC01')
  assert.equal(getErrors()[0].details['Build ID'], 12)
  clearErrors()
  recordResponseErrors('/api/deployment-schedules?server=QC01', response)
  assert.deepEqual(getErrors(), [])
})

test('deployment history without a machine filter selects the current record per machine', () => {
  clearErrors()
  recordResponseErrors('/api/deployment-schedules', { schedules: [
    { id: 'new-qc1', serverName: 'QC01', status: 'running', active: true },
    { id: 'failed-qc2', serverName: 'QC02', status: 'failed', reason: 'QC02 failed', active: false },
    { id: 'old-qc1', serverName: 'QC01', status: 'failed', reason: 'Old QC01 failure', active: false },
  ] })
  assert.equal(getErrors().length, 1)
  assert.equal(getErrors()[0].message, 'QC02 failed')
})


test('records HTTP failures across features with request IDs and without query parameters', async (context) => {
  clearErrors()
  context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: 'Unable to load jobs' }), { status: 503, headers: { 'X-Request-Id': 'request-123' } }))
  await assert.rejects(apiRequest('/api/scheduled-jobs?secret=hidden'), /Unable to load jobs/)
  assert.equal(getErrors()[0].feature, 'Scheduled jobs')
  assert.equal(getErrors()[0].details['Request ID'], 'request-123')
  assert.equal(getErrors()[0].details['HTTP status'], 503)
  assert.equal(getErrors()[0].details.Endpoint, '/api/scheduled-jobs')
  assert.doesNotMatch(JSON.stringify(getErrors()), /hidden/)
})

test('ignores intentional caller cancellation', async (context) => {
  clearErrors()
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.signal.aborted) throw options.signal.reason
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)))
  })
  const controller = new AbortController()
  const request = apiRequest('/api/ad/users', { signal: controller.signal })
  controller.abort()
  await assert.rejects(request)
  assert.equal(getErrors().length, 0)
})

test('records nested machine failures separately with their machine details', () => {
  clearErrors()
  const server = (name, ip) => ({ name, ip, deployment: { status: 'unknown', reason: 'Machine release version is unavailable', buildTypeId: `deploy-${name}` } })
  const response = [server('QC01', '10.0.0.1'), server('QC02', '10.0.0.2')]
  recordResponseErrors('/api/servers?refresh=1', response)
  recordResponseErrors('/api/servers/QC01?refresh=1', response[0])

  const errors = getErrors()
  assert.equal(errors.length, 2)
  const first = errors.find((entry) => entry.details.Machine === 'QC01')
  const second = errors.find((entry) => entry.details.Machine === 'QC02')
  assert.equal(first.count, 2)
  assert.deepEqual(first.details, { Machine: 'QC01', 'Machine IP': '10.0.0.1', Configuration: 'deploy-QC01' })
  assert.equal(second.details['Machine IP'], '10.0.0.2')
  assert.equal(second.count, 1)
})

test('retains nested component diagnostics alongside machine context', () => {
  clearErrors()
  recordResponseErrors('/api/servers', [{ name: 'QC01', ip: '10.0.0.1', services: [{ name: 'Search', status: 'unknown', reason: 'Service check failed', errorDetails: { code: 'TIMEOUT' } }] }])
  assert.deepEqual(getErrors()[0].details, { 'Connection code': 'TIMEOUT', Machine: 'QC01', 'Machine IP': '10.0.0.1', Item: 'Search' })
})
