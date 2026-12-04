const shaPattern = /^[a-f0-9]{40,64}$/i

// Map a deployment's logged component build numbers to explicit TeamCity VCS roots
// and GitLab projects. No latest-branch or wall-clock estimates are used.
export function createDeploymentJiraLabeler({ getTeamCityJson, getTeamCityBuildLog, parseDeploymentBuildLogDetails, teamCityComponentBuildTypes, env = process.env, fetcher = fetch }) {
  async function json(url, options, name) {
    let response
    try { response = await fetcher(url, { ...options, signal: AbortSignal.timeout(15000) }) }
    catch { throw new Error(`${name} could not be reached.`) }
    if (!response.ok) throw new Error(`${name} returned HTTP ${response.status}.`)
    try { return await response.json() } catch { throw new Error(`${name} returned an invalid response.`) }
  }
  function configuration() {
    let mappings
    try { mappings = JSON.parse(env.JIRA_DEPLOYMENT_PROJECTS || '{}') } catch { throw new Error('JIRA_DEPLOYMENT_PROJECTS is invalid JSON.') }
    if (!env.JIRA_URL || !env.JIRA_TOKEN || !env.GITLAB_URL || !env.GITLAB_TOKEN || !mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw new Error('Jira labeling is enabled but Jira, GitLab, or project mapping configuration is incomplete.')
    let jiraUrl, gitlabUrl
    try { jiraUrl = new URL(env.JIRA_URL); gitlabUrl = new URL(env.GITLAB_URL) } catch { throw new Error('Jira or GitLab URL is invalid.') }
    if (![jiraUrl, gitlabUrl].every((url) => ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash)) throw new Error('Jira or GitLab URL is invalid.')
    const jiraAuth = env.JIRA_EMAIL ? `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_TOKEN}`).toString('base64')}` : `Bearer ${env.JIRA_TOKEN}`
    return { mappings, jiraUrl: jiraUrl.toString().replace(/\/$/, ''), gitlabUrl: gitlabUrl.toString().replace(/\/$/, ''), jiraAuth }
  }
  async function buildRevision(component, number, mapping) {
    const buildType = teamCityComponentBuildTypes().find((item) => item.name === component)?.buildTypeId
    if (!buildType || !/^\d+$/.test(String(number)) || !mapping?.projectId || !mapping?.vcsRootId || typeof mapping.projectId !== 'string' || typeof mapping.vcsRootId !== 'string') throw new Error(`Missing project or VCS root mapping for ${component}.`)
    const locator = encodeURIComponent(`buildType:(id:${buildType}),number:${number},state:finished,status:SUCCESS,personal:false,defaultFilter:false,count:2`)
    const fields = encodeURIComponent('build(id,number,branchName,revisions(revision(version,vcs-root-instance(vcs-root-id))))')
    const data = await getTeamCityJson(`/app/rest/builds?locator=${locator}&fields=${fields}`, { operation: 'Read deployed component revision', buildTypeId: buildType })
    if (!Array.isArray(data.build) || data.build.length !== 1 || String(data.build[0].number) !== String(number)) throw new Error(`Cannot uniquely identify ${component} build ${number} in TeamCity.`)
    const revisions = data.build[0].revisions?.revision?.filter((item) => item['vcs-root-instance']?.['vcs-root-id'] === mapping.vcsRootId) || []
    if (revisions.length !== 1 || !shaPattern.test(revisions[0].version || '')) throw new Error(`Cannot identify the configured VCS revision for ${component} build ${number}.`)
    return { sha: revisions[0].version, branch: data.build[0].branchName }
  }
  async function gitlabList(url, headers) {
    const items = []
    for (let page = 1; page <= 100; page++) {
      const requestUrl = new URL(url)
      requestUrl.searchParams.set('per_page', '100'); requestUrl.searchParams.set('page', String(page))
      const part = await json(requestUrl, { headers }, 'GitLab')
      if (!Array.isArray(part)) throw new Error('GitLab returned an invalid merge request list.')
      items.push(...part)
      if (part.length < 100) return items
    }
    throw new Error('GitLab merge request list exceeded the supported page limit.')
  }
  async function labelDeployment(server, job) {
    const config = configuration()
    const details = parseDeploymentBuildLogDetails(await getTeamCityBuildLog(job.buildId))
    if (!details?.canTrace || !details.selected?.length || details.blocked?.length) throw new Error('The deployment log does not identify the completed component builds and prior builds reliably.')
    const headers = { 'PRIVATE-TOKEN': env.GITLAB_TOKEN, Accept: 'application/json' }
    const tickets = new Set()
    const merges = new Set()
    for (const component of details.selected) {
      const oldNumber = details.previous?.[component], newNumber = details.builds?.[component]
      if (!oldNumber || !newNumber) throw new Error(`The deployment log has no previous or deployed build for ${component}.`)
      if (oldNumber === newNumber) continue
      const mapping = config.mappings[component]
      const [oldRevision, newRevision] = await Promise.all([buildRevision(component, oldNumber, mapping), buildRevision(component, newNumber, mapping)])
      if (!oldRevision.branch || oldRevision.branch !== newRevision.branch) throw new Error(`The ${component} builds do not have matching TeamCity branches.`)
      if (oldRevision.sha === newRevision.sha) continue
      const project = encodeURIComponent(mapping.projectId)
      const base = `${config.gitlabUrl}/api/v4/projects/${project}/repository`
      const mergeBase = new URL(`${base}/merge_base`)
      mergeBase.searchParams.append('refs[]', oldRevision.sha); mergeBase.searchParams.append('refs[]', newRevision.sha)
      const ancestor = await json(mergeBase, { headers }, 'GitLab')
      if (ancestor.id !== oldRevision.sha) throw new Error(`The prior ${component} revision is not an ancestor of the deployed revision.`)
      const compareUrl = new URL(`${base}/compare`)
      compareUrl.searchParams.set('from', oldRevision.sha); compareUrl.searchParams.set('to', newRevision.sha); compareUrl.searchParams.set('straight', 'true')
      const comparison = await json(compareUrl, { headers }, 'GitLab')
      if (!Array.isArray(comparison.commits) || comparison.commits.some((commit) => !shaPattern.test(commit.id || ''))) throw new Error('GitLab returned an invalid commit comparison.')
      for (const commit of comparison.commits) {
        const requests = await gitlabList(`${base}/commits/${commit.id}/merge_requests`, headers)
        for (const mr of requests) {
          // GitLab can associate a commit with unrelated or later MRs. Only a
          // merge/squash commit actually in the deployed range establishes inclusion.
          if (mr.state !== 'merged' || ![mr.merge_commit_sha, mr.squash_commit_sha].includes(commit.id)) continue
          const mergeKey = `${mapping.projectId}:${mr.iid}`
          if (merges.has(mergeKey)) continue
          merges.add(mergeKey)
          const text = [mr.title, mr.description, mr.source_branch].filter((value) => typeof value === 'string').join(' ')
          for (const match of text.matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/gi)) tickets.add(match[0].toUpperCase())
        }
      }
    }
    const label = `deployed-${server.name.toLowerCase().replace(/[^a-z0-9]+/g, '')}`
    if (label === 'deployed-') throw new Error('Machine name cannot be converted to a Jira label.')
    const failed = [], updated = []
    for (const key of [...tickets].sort()) {
      try {
        const url = `${config.jiraUrl}/rest/api/2/issue/${encodeURIComponent(key)}`
        const jiraHeaders = { Authorization: config.jiraAuth, Accept: 'application/json' }
        const issue = await json(`${url}?fields=labels`, { headers: jiraHeaders }, 'Jira')
        if (!Array.isArray(issue.fields?.labels)) throw new Error('Jira returned invalid labels.')
        if (!issue.fields.labels.includes(label)) {
          let response
          try { response = await fetcher(url, { method: 'PUT', headers: { ...jiraHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ update: { labels: [{ add: label }] } }), signal: AbortSignal.timeout(15000) }) }
          catch { throw new Error('Jira could not be reached.') }
          if (!response.ok) throw new Error(`Jira returned HTTP ${response.status}.`)
        }
        updated.push(key)
      } catch { failed.push(key) }
    }
    return { status: failed.length ? 'failed' : 'success', label, updated, failed, mergeRequests: merges.size,
      reason: failed.length ? `Could not label ${failed.join(', ')}; check Jira permissions and issue keys.` : `Labeled ${updated.length} Jira ticket(s) from ${merges.size} merge request(s).` }
  }
  return labelDeployment
}
