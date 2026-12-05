/** Immutable CI versions. This module never checks out or executes application code. */
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EPOCH = 'siniverse-reset-0.0.1-v1';
export const PREFIX = 'siniverse-version/';
export const ALIGNED_PREFIX = 'siniverse-aligned-version/';
export const VERSION_POLICY = 'channel-patch-minor-v1';
export const ALIGNED_POLICY = 'production-aligned-dev-v1';
const SHA = /^[a-f0-9]{40}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const channels = new Set(['main', 'dev']);
const here = dirname(fileURLToPath(import.meta.url));
const invariant = (condition, message) => assert.ok(condition, message);
const policy = () => JSON.parse(readFileSync(resolve(here, 'apps.json'), 'utf8'));

export function assertVersion(version) {
  invariant(typeof version === 'string' && SEMVER.test(version), 'A plain major.minor.patch version is required.');
  return version;
}

export function compareVersions(a, b) {
  const left = assertVersion(a).split('.').map(BigInt), right = assertVersion(b).split('.').map(BigInt);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  return 0;
}

export function bumpVersion(version, level) {
  const parts = assertVersion(version).split('.').map(BigInt);
  const index = ['major', 'minor', 'patch'].indexOf(level);
  invariant(index >= 0, 'Unknown version increment.');
  parts[index]++;
  for (let next = index + 1; next < 3; next++) parts[next] = 0n;
  return parts.join('.');
}

export function tagName(channel, version, { aligned = false } = {}) {
  invariant(channels.has(channel), 'Only main/dev version channels are allowed.');
  invariant(!aligned || channel === 'dev', 'Only dev has production-aligned tags.');
  return (aligned ? ALIGNED_PREFIX : PREFIX) + channel + '/v' + assertVersion(version);
}

export function parseTag(name) {
  const aligned = /^siniverse-aligned-version\/dev\/v(.+)$/.exec(name || '');
  if (aligned) return { channel: 'dev', version: assertVersion(aligned[1]), aligned: true };
  const match = /^siniverse-version\/(main|dev)\/v(.+)$/.exec(name || '');
  invariant(match, 'Invalid Siniverse version tag.');
  return { channel: match[1], version: assertVersion(match[2]) };
}

export function assertPublicRepository(repository, value) {
  invariant(Object.hasOwn(policy().apps, repository), 'Repository is not authorized for version automation.');
  invariant(value?.full_name === repository && value?.private === false && value?.visibility === 'public'
    && value?.owner?.login === 'sinikebe' && value?.fork === false, 'Version automation requires the exact public upstream repository.');
}

export function versionContext(env, event) {
  assertPublicRepository(env.GITHUB_REPOSITORY, event.repository);
  invariant(SHA.test(env.GITHUB_SHA || '') && SHA.test(env.AUTOMATION_REF || ''), 'Exact application/automation SHAs are required.');
  invariant(['refs/heads/main', 'refs/heads/dev'].includes(env.GITHUB_REF), 'Version assignment requires an exact main/dev ref.');
  invariant(env.GITHUB_EVENT_NAME === 'push' || (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.REQUESTED_DEPLOY === 'true'),
    'PRs and validation-only requests must not assign versions.');
  invariant(/^[1-9]\d*$/.test(env.GITHUB_RUN_ID || ''), 'A GitHub run ID is required.');
  invariant(!env.CLOUDFLARE_API_TOKEN && !env.CLOUDFLARE_ACCOUNT_ID, 'Cloudflare credentials must never enter the version job.');
  return { repository: env.GITHUB_REPOSITORY, channel: env.GITHUB_REF.slice('refs/heads/'.length),
    sha: env.GITHUB_SHA, automationRef: env.AUTOMATION_REF, runId: env.GITHUB_RUN_ID };
}

export function githubVersionClient(repository, token, fetcher = fetch) {
  invariant(Object.hasOwn(policy().apps, repository) && token, 'An authorized repository and GitHub token are required.');
  const prefix = '/repos/' + repository;
  return async (path, { method = 'GET', body } = {}) => {
    invariant(path === prefix || path.startsWith(prefix + '/'), 'Version API requests must stay in the exact repository.');
    invariant(method === 'GET' || (method === 'POST' && [prefix + '/git/tags', prefix + '/git/refs'].includes(path)),
      'Version automation may only read repository metadata or create immutable tags.');
    if (method === 'POST' && path.endsWith('/git/refs')) {
      invariant(typeof body?.ref === 'string' && body.ref.startsWith('refs/tags/'), 'Only version tag refs may be created.');
      parseTag(body.ref.slice('refs/tags/'.length));
    }
    let response;
    try {
      response = await fetcher('https://api.github.com' + path, { method, redirect: 'error', cache: 'no-store',
        headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) });
    } catch { throw new Error('Version GitHub API request failed.'); }
    invariant(response.ok, 'Version GitHub API request failed with HTTP ' + response.status + '; no existing tag is changed.');
    return response.json();
  };
}

async function paginate(path, request) {
  const values = [];
  for (let page = 1; page <= 1000; page++) {
    const items = await request(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    invariant(Array.isArray(items) && items.length <= 100, 'An exact paginated GitHub list is required.');
    values.push(...items);
    if (items.length < 100) return values;
  }
  throw new Error('Version metadata pagination exceeded its safety bound.');
}

export async function versionTags(repository, request) {
  const values = await paginate('/repos/' + repository + '/tags', request);
  const tags = values.filter(value => value.name?.startsWith(PREFIX) || value.name?.startsWith(ALIGNED_PREFIX));
  for (const tag of tags) { parseTag(tag.name); invariant(SHA.test(tag.commit?.sha || ''), 'Version tag must target an exact commit.'); }
  invariant(new Set(tags.map(tag => tag.name)).size === tags.length, 'Duplicate version tag names.');
  return tags;
}

export function validateRecord(record, name, repository, sha) {
  const parsed = parseTag(name);
  invariant(record?.schemaVersion === 1 && record.epoch === EPOCH && record.repository === repository
    && record.channel === parsed.channel && record.version === parsed.version && record.sha === sha && SHA.test(sha || ''),
  'Version tag metadata does not match its immutable name, repository, channel and commit.');
  invariant(SHA.test(record.automationRef || '') && /^[1-9]\d*$/.test(record.runId || ''), 'Version tag provenance is incomplete.');
  invariant(record.pullRequest === null || (Number.isSafeInteger(record.pullRequest) && record.pullRequest > 0), 'Invalid recorded pull request.');
  if (record.productionBase != null) {
    const production = parseTag(record.productionBase.tag);
    invariant(record.channel === 'dev' && production.channel === 'main' && production.version === record.productionBase.version
      && SHA.test(record.productionBase.sha || ''), 'Invalid production baseline for dev.');
  }
  if (parsed.aligned) {
    const baseline = record.productionBase?.version;
    invariant(record.versionPolicy === ALIGNED_POLICY && baseline && record.source === null,
      'An aligned dev tag requires exact production provenance.');
    if (record.priorTag === null) {
      invariant(record.bump === 'alignment' && record.version === baseline,
        'An aligned dev series must start at the production version.');
    } else {
      const previous = parseTag(record.priorTag);
      invariant(previous.aligned && versionSeries(previous.version) === versionSeries(baseline)
        && compareVersions(previous.version, baseline) >= 0
        && record.bump === 'patch' && record.version === bumpVersion(previous.version, 'patch'),
      'An aligned dev integration must advance the patch of its production series once.');
    }
    return record;
  }
  invariant(['reset', 'major', 'minor', 'patch', 'promotion'].includes(record.bump), 'Invalid recorded version increment.');
  invariant(record.versionPolicy === undefined || record.versionPolicy === VERSION_POLICY, 'Unknown version assignment policy.');
  if (record.priorTag === null) {
    if (record.channel === 'dev') invariant(record.version === '0.0.1' && record.bump === 'reset', 'Only the reset may start the dev channel.');
    else invariant(record.versionPolicy === VERSION_POLICY
      ? record.bump === 'minor' && record.version === '0.1.0' && record.source !== null
      : record.bump === 'promotion' && record.source?.version === record.version,
      'The first production version must copy its exact dev provenance.');
  }
  else {
    const previous = parseTag(record.priorTag);
    invariant(previous.channel === record.channel && compareVersions(previous.version, record.version) < 0 && record.bump !== 'reset',
      'Version history must advance within the same channel.');
  }
  if (record.source !== null) {
    const source = parseTag(record.source?.tag);
    invariant(record.channel === 'main' && source.channel === 'dev' && source.version === record.source.version
      && SHA.test(record.source.sha || ''), 'Invalid exact dev promotion provenance.');
  }
  if (record.versionPolicy === VERSION_POLICY && record.priorTag !== null) {
    const previous = parseTag(record.priorTag).version;
    if (record.channel === 'main') invariant(record.bump === 'minor' && record.source !== null
      && record.version === bumpVersion(previous, 'minor'), 'A production promotion must increment its prior production minor exactly once.');
    else {
      const baseline = record.productionBase?.version && compareVersions(record.productionBase.version, previous) > 0
        ? record.productionBase.version : previous;
      invariant(record.bump === 'patch' && record.version === bumpVersion(baseline, 'patch'), 'A dev integration must increment the patch exactly once.');
    }
  }
  return record;
}

export async function readVersionRecord(repository, tag, request) {
  const ref = await request('/repos/' + repository + '/git/ref/tags/' + tag.name);
  invariant(ref.ref === 'refs/tags/' + tag.name && ref.object?.type === 'tag' && SHA.test(ref.object.sha || ''),
    'Version refs must be annotated tags, never branches or lightweight tags.');
  const object = await request('/repos/' + repository + '/git/tags/' + ref.object.sha);
  invariant(object.sha === ref.object.sha && object.tag === tag.name && object.object?.type === 'commit'
    && object.object.sha === tag.commit.sha, 'An existing version tag moved or targets an unexpected object.');
  let record;
  try { record = JSON.parse(object.message); } catch { throw new Error('Version tag annotation must contain its JSON provenance.'); }
  const validated = validateRecord(record, tag.name, repository, tag.commit.sha);
  if (validated.channel === 'main' && validated.priorTag === null) {
    const source = await readVersionRecord(repository, {
      name: validated.source.tag, commit: { sha: validated.source.sha }
    }, request);
    invariant(source.channel === 'dev' && (validated.versionPolicy === VERSION_POLICY || source.version === validated.version),
      'The first production version requires a valid exact dev source tag.');
  }
  return validated;
}

function versionSeries(version) {
  return version.split('.').slice(0, 2).join('.');
}

function descendingVersions(a, b) {
  return compareVersions(parseTag(b.name).version, parseTag(a.name).version);
}

export async function resolveVersionForSha(repository, channel, sha, request, catalog) {
  invariant(channels.has(channel) && SHA.test(sha || ''), 'An exact channel and source SHA are required to resolve a version.');
  const tags = catalog ?? await versionTags(repository, request);
  const matches = tags.filter(tag => parseTag(tag.name).channel === channel && tag.commit.sha === sha);
  const historical = matches.filter(tag => !parseTag(tag.name).aligned);
  invariant(historical.length <= 1, 'More than one historical version is assigned to the same channel/SHA.');
  const aligned = matches.filter(tag => parseTag(tag.name).aligned).sort(descendingVersions);
  invariant(new Set(aligned.map(tag => versionSeries(parseTag(tag.name).version))).size === aligned.length,
    'More than one version in a production series is assigned to the same dev SHA.');
  const tag = aligned[0] ?? historical[0];
  invariant(tag, 'No exact ' + channel + ' version tag exists for ' + sha + '; rerun after that channel assigns its version.');
  return { name: tag.name, ...await readVersionRecord(repository, tag, request) };
}

async function assertCurrent(context, request) {
  assertPublicRepository(context.repository, await request('/repos/' + context.repository));
  const ref = await request('/repos/' + context.repository + '/git/ref/heads/' + context.channel);
  invariant(SHA.test(ref.object?.sha || ''), 'The current channel head is unavailable.');
  return ref.object.sha === context.sha;
}

async function ancestorRange(repository, head, previous, request) {
  if (head === previous) return [];
  const pending = [], visited = new Set(), parents = new Map();
  let total;
  for (let page = 1; page <= 1000; page++) {
    const comparison = await request('/repos/' + repository + '/compare/' + previous + '...' + head + '?per_page=100&page=' + page);
    invariant(comparison.status === 'ahead' && comparison.behind_by === 0 && comparison.merge_base_commit?.sha === previous
      && comparison.base_commit?.sha === previous, 'Version history must descend from its previous anchor; rewritten history is refused.');
    invariant(Number.isSafeInteger(comparison.total_commits) && comparison.total_commits > 0
      && comparison.total_commits === comparison.ahead_by && (total === undefined || comparison.total_commits === total),
    'The complete version comparison must remain stable across pages.');
    total = comparison.total_commits;
    invariant(Array.isArray(comparison.commits) && comparison.commits.length > 0 && comparison.commits.length <= 100,
      'An exact paginated commit range is required.');
    for (const commit of comparison.commits) {
      invariant(SHA.test(commit.sha || '') && !visited.has(commit.sha) && commit.sha !== previous, 'Invalid or duplicate commit in the version range.');
      invariant(Array.isArray(commit.parents) && commit.parents.length > 0
        && commit.parents.every(parent => SHA.test(parent.sha || '')), 'Exact commit parents are required for channel versioning.');
      parents.set(commit.sha, commit.parents.map(parent => parent.sha));
      visited.add(commit.sha); pending.push(commit.sha);
    }
    if (pending.length === total) {
      invariant(visited.has(head), 'The version range does not contain its source tip.');
      // Follow integrations on the channel, excluding commits imported by a merge.
      // A main-to-dev fast-forward can reach the prior dev anchor as second parent.
      const integrations = [], walked = new Set();
      let cursor = head;
      while (cursor !== previous) {
        invariant(parents.has(cursor) && !walked.has(cursor), 'The channel integration path must reach its prior version anchor.');
        integrations.push(cursor); walked.add(cursor);
        const links = parents.get(cursor);
        cursor = links.includes(previous) ? previous : links[0];
      }
      return integrations.reverse();
    }
    invariant(pending.length < total && comparison.commits.length === 100, 'The version comparison omitted commits.');
  }
  throw new Error('Version comparison pagination exceeded its safety bound.');
}

export function selectVersion(previous, channel, dev = null) {
  invariant(channels.has(channel), 'An exact version channel is required.');
  if (channel === 'dev') {
    return { version: bumpVersion(previous, 'patch'), bump: 'patch', source: null };
  }
  invariant(dev, 'An exact tested dev version is required for production.');
  return { version: bumpVersion(previous, 'minor'), bump: 'minor',
    source: { tag: dev.name, sha: dev.sha, version: dev.version } };
}

async function createVersionTag(context, record, request) {
  invariant(await assertCurrent(context, request), 'The branch advanced during version assignment; use its next natural CI run.');
  const name = tagName(record.channel, record.version, { aligned: record.versionPolicy === ALIGNED_POLICY });
  validateRecord(record, name, context.repository, record.sha);
  const tag = await request('/repos/' + context.repository + '/git/tags', { method: 'POST', body: {
    tag: name, message: JSON.stringify(record), object: record.sha, type: 'commit',
    tagger: { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }
  } });
  invariant(SHA.test(tag.sha || ''), 'GitHub did not create an annotated tag object.');
  // Ref creation is atomic. Collisions fail; there is no PATCH, force, DELETE or fallback.
  await request('/repos/' + context.repository + '/git/refs', { method: 'POST', body: { ref: 'refs/tags/' + name, sha: tag.sha } });
  return { name, ...record };
}

export function assertMainPromotion(repository, sha, pr) {
  invariant(SHA.test(sha || '') && pr?.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main'
    && pr.base.repo?.full_name === repository && pr.head?.ref === 'dev' && pr.head.repo?.full_name === repository
    && SHA.test(pr.head.sha || ''), 'Production requires a merged dev-to-main PR from the same repository; direct pushes and other sources are refused.');
  return pr;
}

export async function requireMainPromotion(repository, sha, request, pullRequests) {
  const prs = pullRequests ?? await paginate('/repos/' + repository + '/pulls?state=closed&base=main', request);
  const matches = prs.filter(pr => pr.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main'
    && pr.base.repo?.full_name === repository);
  invariant(matches.length === 1, 'Production requires exactly one merged dev-to-main PR for this exact source SHA.');
  return assertMainPromotion(repository, sha, matches[0]);
}

async function integratedPullRequests(context, pending, request, pullRequests) {
  const pendingSet = new Set(pending);
  const prs = pullRequests ?? await paginate('/repos/' + context.repository + '/pulls?state=closed&base=' + context.channel, request);
  const byCommit = new Map();
  for (const pr of prs) {
    if (!pr.merged_at || pr.base?.ref !== context.channel || pr.base?.repo?.full_name !== context.repository
      || !pendingSet.has(pr.merge_commit_sha)) continue;
    invariant(!byCommit.has(pr.merge_commit_sha), 'Ambiguous merged pull requests for a source SHA.');
    byCommit.set(pr.merge_commit_sha, pr);
  }
  return byCommit;
}

export function latestProductionTag(catalog) {
  return catalog.filter(tag => parseTag(tag.name).channel === 'main').sort(descendingVersions)[0];
}

// Keep the initial workflow-only migration on the production version. Any
// application changes in that integration must earn their own dev patch.
async function isAlignmentAdoption(context, source, candidate, request) {
  const comparison = await request('/repos/' + context.repository + '/compare/' + source + '...' + candidate);
  const workflow = '.github/workflows/ci.yml';
  const allowed = new Set([workflow, '.github/workflows/pages.yml', 'AGENTS.md']);
  return comparison.merge_base_commit?.sha === source && comparison.status === 'ahead'
    && comparison.files?.some(file => file.filename === workflow && file.status === 'modified')
    && comparison.files.every(file => allowed.has(file.filename) && !file.previous_filename);
}

async function assignAlignedDev(context, catalog, productionTag, request) {
  const production = await readVersionRecord(context.repository, productionTag, request);
  invariant(production.source, 'Dev alignment needs the verified source of the production promotion.');
  const productionBase = { tag: productionTag.name, sha: production.sha, version: production.version };
  const aligned = catalog.filter(tag => parseTag(tag.name).aligned);
  const anchor = aligned.filter(tag => versionSeries(parseTag(tag.name).version) === versionSeries(production.version))
    .sort(descendingVersions)[0];
  let previous = anchor ? { name: anchor.name, ...await readVersionRecord(context.repository, anchor, request) } : null;
  if (previous) invariant(previous.productionBase.tag === productionBase.tag && previous.productionBase.sha === productionBase.sha,
    'The current dev series belongs to a different production promotion.');
  const start = previous?.sha ?? production.source.sha;
  const pending = await ancestorRange(context.repository, context.sha, start, request);
  if (!previous) {
    let baselineSha = start;
    if (pending[0] === production.sha || (!aligned.length && pending.length
      && await isAlignmentAdoption(context, start, pending[0], request))) baselineSha = pending.shift();
    pending.unshift(baselineSha);
  }
  const byCommit = pending.length ? await integratedPullRequests(context, pending, request) : new Map();
  for (const sha of pending) {
    const record = {
      schemaVersion: 1, epoch: EPOCH, repository: context.repository, channel: 'dev', sha,
      version: previous ? bumpVersion(previous.version, 'patch') : production.version,
      bump: previous ? 'patch' : 'alignment', pullRequest: byCommit.get(sha)?.number ?? null,
      priorTag: previous?.name ?? null, source: null, versionPolicy: ALIGNED_POLICY, productionBase,
      automationRef: context.automationRef, runId: context.runId,
    };
    previous = await createVersionTag(context, record, request);
  }
  invariant(previous?.sha === context.sha, 'No aligned version was assigned to the current source SHA.');
  return { current: await assertCurrent(context, request), ...previous };
}

export async function assignVersion(context, request) {
  invariant(channels.has(context.channel) && SHA.test(context.sha || ''), 'Invalid version assignment ref.');
  if (!await assertCurrent(context, request)) return { current: false };
  const mainPullRequests = context.channel === 'main'
    ? await paginate('/repos/' + context.repository + '/pulls?state=closed&base=main', request) : null;
  if (mainPullRequests) await requireMainPromotion(context.repository, context.sha, request, mainPullRequests);
  const catalog = await versionTags(context.repository, request);
  const productionTag = context.channel === 'dev' ? latestProductionTag(catalog) : null;
  if (productionTag) return assignAlignedDev(context, catalog, productionTag, request);
  const exact = catalog.filter(tag => parseTag(tag.name).channel === context.channel && tag.commit.sha === context.sha);
  if (exact.length) return { current: true, ...await resolveVersionForSha(context.repository, context.channel, context.sha, request, catalog) };
  const channelTags = catalog.filter(tag => parseTag(tag.name).channel === context.channel)
    .sort(descendingVersions);
  let previous = channelTags.length ? { name: channelTags[0].name, ...await readVersionRecord(context.repository, channelTags[0], request) } : null;
  const pending = previous ? await ancestorRange(context.repository, context.sha, previous.sha, request) : [context.sha];
  const byCommit = await integratedPullRequests(context, pending, request, mainPullRequests);
  // Each integration on dev's first-parent history counts once. Feature branch
  // ancestors imported by a merge are not separate dev integrations.
  const points = pending;
  if (context.channel === 'main') for (const sha of points) assertMainPromotion(context.repository, sha, byCommit.get(sha));
  for (const sha of points) {
    const pr = byCommit.get(sha) || null;
    let dev = null;
    if (context.channel === 'main' && pr?.head?.ref === 'dev' && pr.head.repo?.full_name === context.repository) {
      dev = await resolveVersionForSha(context.repository, 'dev', pr.head.sha, request, catalog);
    }
    let selection = { version: '0.0.1', bump: 'reset', source: null };
    if (previous) selection = selectVersion(previous.version, context.channel, dev);
    else if (dev) selection = selectVersion('0.0.1', 'main', dev);
    const record = { schemaVersion: 1, epoch: EPOCH, repository: context.repository, channel: context.channel,
      sha, version: selection.version, bump: selection.bump, pullRequest: pr?.number ?? null,
      priorTag: previous?.name ?? null, source: selection.source, versionPolicy: VERSION_POLICY,
      ...(context.channel === 'dev' ? { productionBase: selection.productionBase ?? null } : {}),
      automationRef: context.automationRef, runId: context.runId };
    previous = await createVersionTag(context, record, request);
    catalog.push({ name: previous.name, commit: { sha } });
  }
  invariant(previous?.sha === context.sha, 'No version was assigned to the current source SHA.');
  return { current: await assertCurrent(context, request), ...previous };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const context = versionContext(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')));
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(here, '..'), encoding: 'utf8' }).trim();
  invariant(actual === context.automationRef, 'The central version implementation must match automation_ref.');
  const result = await assignVersion(context, githubVersionClient(context.repository, process.env.GITHUB_TOKEN));
  for (const [key, value] of Object.entries({ current: String(result.current), version: result.version || '', tag: result.name || '', sha: context.sha })) {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    result.current ? 'Version v' + result.version + ': ' + result.name + ' → ' + context.sha + '.\n'
      : 'Version assignment skipped: this event is no longer the branch head.\n');
}
