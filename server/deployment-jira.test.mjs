import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeploymentJiraLabeler } from './deployment-jira.mjs'

const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40), otherSha = 'c'.repeat(40)
function fixture(options = {}) {
  const requests = []
  const env = { JIRA_URL: 'https://jira.test', JIRA_TOKEN: 'secret', JIRA_EMAIL: 'test@example.com', GITLAB_URL: 'https://git.test', GITLAB_TOKEN: 'secret', JIRA_DEPLOYMENT_PROJECTS: JSON.stringify({ Console: { projectId: '11', vcsRootId: 'root' } }) }
  const config = {
    env, teamCityComponentBuildTypes: () => [{ name: 'Console', buildTypeId: 'ConsoleBuild' }],
    getTeamCityBuildLog: async () => 'log',
    parseDeploymentBuildLogDetails: () => ({ canTrace: true, selected: ['Console'], previous: { Console: '1' }, builds: { Console: '2' }, blocked: [] }),
    getTeamCityJson: async (url) => {
      const locator = new URL(`https://teamcity.test${url}`).searchParams.get('locator')
      const number = locator.includes('number:1') ? '1' : '2'
      return { build: [{ number, branchName: 'v1', revisions: { revision: [{ version: number === '1' ? oldSha : newSha, 'vcs-root-instance': { 'vcs-root-id': 'root' } }] } }] }
    },
    fetcher: async (input, init) => {
      const url = new URL(input); requests.push({ url, init })
      if (url.pathname.endsWith('/merge_base')) return Response.json({ id: oldSha })
      if (url.pathname.endsWith('/compare')) return Response.json({ commits: [{ id: newSha }, { id: otherSha }] })
      if (url.pathname.endsWith('/merge_requests')) return Response.json([
        { iid: 1, state: 'merged', merge_commit_sha: newSha, title: 'ABC-123 and DEF-4', description: 'ABC-123' },
        { iid: 2, state: 'merged', merge_commit_sha: 'd'.repeat(40), title: 'NO-999 unrelated' },
      ])
      if (init.method === 'PUT') return new Response(null, { status: options.failPut ? 403 : 204 })
      if (url.hostname === 'jira.test') return Response.json({ fields: { labels: url.pathname.endsWith('DEF-4') ? ['deployed-devqc01', 'existing'] : ['existing'] } })
      throw new Error('Unexpected request')
    }, ...options.config,
  }
  return { label: createDeploymentJiraLabeler(config), requests, env }
}

test('labels deduplicated tickets from included merge commits and preserves existing labels', async () => {
  const f = fixture()
  const result = await f.label({ name: 'Dev-QC01' }, { buildId: 55 })
  assert.deepEqual(result.updated, ['ABC-123', 'DEF-4'])
  assert.equal(result.label, 'deployed-devqc01')
  assert.equal(result.mergeRequests, 1)
  const writes = f.requests.filter((r) => r.init.method === 'PUT')
  assert.equal(writes.length, 1)
  assert.match(writes[0].url.pathname, /ABC-123$/)
  assert.deepEqual(JSON.parse(writes[0].init.body), { update: { labels: [{ add: 'deployed-devqc01' }] } })
})

test('refuses to write Jira without a reliable prior snapshot', async () => {
  const f = fixture({ config: { parseDeploymentBuildLogDetails: () => ({ canTrace: false }) } })
  await assert.rejects(f.label({ name: 'Dev-QC01' }, { buildId: 55 }), /deployment log/)
  assert.equal(f.requests.length, 0)
})

test('reports individual Jira failures and continues with other tickets', async () => {
  const f = fixture({ failPut: true })
  const result = await f.label({ name: 'Dev-QC01' }, { buildId: 55 })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.failed, ['ABC-123'])
  assert.deepEqual(result.updated, ['DEF-4'])
})
