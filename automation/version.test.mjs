import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assignVersion, assertVersion, bumpVersion, compareVersions, EPOCH, VERSION_POLICY,
  githubVersionClient, parseTag, readVersionRecord, requireMainPromotion, resolveVersionForSha, tagName,
  validateRecord, versionContext } from './version.mjs';

const repository = 'sinikebe/siniverse';
const sha = digit => digit.repeat(40);
const base = sha('a'), head = sha('b'), automationRef = sha('f');
const publicRepository = { full_name: repository, private: false, visibility: 'public', owner: { login: 'sinikebe' }, fork: false };
const context = (overrides = {}) => ({ repository, channel: 'dev', sha: head, automationRef, runId: '42', ...overrides });
const record = (channel, version, target, overrides = {}) => {
  const initialMain = channel === 'main' && version === '0.0.1';
  return { schemaVersion: 1, epoch: EPOCH, repository, channel, version, sha: target,
    bump: initialMain ? 'promotion' : version === '0.0.1' ? 'reset' : 'patch', pullRequest: null,
    priorTag: version === '0.0.1' ? null : tagName(channel, '0.0.1'),
    source: initialMain ? { tag: tagName('dev', version), sha: target, version } : null,
    automationRef, runId: '41', ...overrides };
};
const pr = (number, target, overrides = {}) => ({ number, merge_commit_sha: target, merged_at: '2026-11-13T00:00:00Z',
  base: { ref: 'dev', repo: { full_name: repository } }, head: { ref: 'feature', sha: target, repo: { full_name: repository } },
  title: 'fix: a correction', body: '', labels: [], ...overrides });
const promotion = (number, target, dev) => pr(number, target, { base: { ref: 'main', repo: { full_name: repository } },
  head: { ref: 'dev', sha: dev, repo: { full_name: repository } } });
const alignedTag = version => 'siniverse-aligned-version/dev/v' + version;

function fixture({ current = head, heads = {}, seed = [], commits = { [head]: base }, prs = [], files = {} } = {}) {
  const refs = new Map(), objects = new Map(), calls = [];
  let nextObject = 1;
  const objectId = () => (nextObject++).toString(16).padStart(40, '0');
  const add = (value, name = tagName(value.channel, value.version)) => {
    const id = objectId();
    objects.set(id, { sha: id, tag: name, object: { type: 'commit', sha: value.sha }, message: JSON.stringify(value) });
    refs.set(name, id);
  };
  seed.forEach(value => add(value));
  for (const value of seed) {
    if (value.channel === 'main' && value.priorTag === null && value.source && !refs.has(value.source.tag)) {
      add(record('dev', value.source.version, value.source.sha));
    }
  }
  const state = { current, heads: { ...heads }, refs, objects, calls, failCreateRef: false };
  state.request = async (path, options = {}) => {
    calls.push({ path, ...options });
    const prefix = '/repos/' + repository;
    if (options.method === 'POST') {
      if (path === prefix + '/git/tags') {
        const id = objectId(), body = options.body;
        objects.set(id, { sha: id, tag: body.tag, object: { type: body.type, sha: body.object }, message: body.message });
        return { sha: id };
      }
      if (path === prefix + '/git/refs') {
        const name = options.body.ref.slice('refs/tags/'.length);
        if (state.failCreateRef || refs.has(name)) throw new Error('HTTP 422 tag collision');
        refs.set(name, options.body.sha);
        return {};
      }
      throw new Error('Unexpected write ' + path);
    }
    if (path === prefix) return structuredClone(publicRepository);
    if (path.startsWith(prefix + '/git/ref/heads/')) {
      const branch = path.split('/').at(-1);
      return { object: { sha: state.heads[branch] ?? state.current } };
    }
    if (path.startsWith(prefix + '/tags?')) {
      const page = Number(new URL('https://api.github.com' + path).searchParams.get('page'));
      return [...refs].map(([name, id]) => ({ name, commit: { sha: objects.get(id).object.sha } })).slice((page - 1) * 100, page * 100);
    }
    if (path.startsWith(prefix + '/pulls?')) {
      const page = Number(new URL('https://api.github.com' + path).searchParams.get('page'));
      return structuredClone(prs.slice((page - 1) * 100, page * 100));
    }
    if (path.startsWith(prefix + '/git/ref/tags/')) {
      const name = path.slice((prefix + '/git/ref/tags/').length);
      return { ref: 'refs/tags/' + name, object: { type: 'tag', sha: refs.get(name) } };
    }
    if (path.startsWith(prefix + '/git/tags/')) return structuredClone(objects.get(path.split('/').at(-1)));
    if (path.startsWith(prefix + '/compare/')) {
      const url = new URL('https://api.github.com' + path), page = Number(url.searchParams.get('page')) || 1;
      const [previous, target] = url.pathname.split('/').at(-1).split('...');
      const reachable = start => {
        const result = new Set(), visit = value => {
          if (!value || result.has(value)) return;
          result.add(value);
          const parents = commits[value];
          (Array.isArray(parents) ? parents : parents ? [parents] : []).forEach(visit);
        };
        visit(start); return result;
      };
      const before = reachable(previous), after = reachable(target);
      const range = [...after].filter(value => !before.has(value)).reverse();
      const status = previous === target ? 'identical' : after.has(previous) ? 'ahead' : before.has(target) ? 'behind' : 'diverged';
      return { status, behind_by: after.has(previous) ? 0 : 1,
        base_commit: { sha: previous }, merge_base_commit: { sha: after.has(previous) ? previous : null },
        total_commits: range.length, ahead_by: range.length,
        files: files[target]?.map(filename => ({ filename, status: 'modified' })),
        commits: range.slice((page - 1) * 100, page * 100).map(sha => ({ sha,
          parents: (Array.isArray(commits[sha]) ? commits[sha] : commits[sha] ? [commits[sha]] : []).map(sha => ({ sha })) })) };
    }
    throw new Error('Unexpected request ' + path);
  };
  state.assigned = () => [...refs].map(([name, id]) => ({ name, ...JSON.parse(objects.get(id).message) }));
  return state;
}

const historicDev = sha('1'), promotedDev = sha('2'), previousMain = sha('3'), production = sha('4');
const adoption = sha('5'), firstWork = sha('6'), secondWork = sha('7'), nextMain = sha('8');
const callerFile = '.github/workflows/ci.yml';

function releasedWithLegacyDev({ dev = promotedDev, adoptionFiles = [callerFile, 'AGENTS.md'] } = {}) {
  const state = fixture({ heads: { main: production, dev }, seed: [
    record('dev', '0.2.0', historicDev),
    record('dev', '0.5.7', promotedDev),
    record('main', '0.1.0', previousMain, {
      source: { tag: tagName('dev', '0.2.0'), sha: historicDev, version: '0.2.0' },
    }),
    record('main', '0.2.0', production, {
      bump: 'minor', priorTag: tagName('main', '0.1.0'),
      source: { tag: tagName('dev', '0.5.7'), sha: promotedDev, version: '0.5.7' },
    }),
  ], commits: {
    [historicDev]: base, [promotedDev]: historicDev, [previousMain]: [base, historicDev],
    [production]: [previousMain, promotedDev], [adoption]: promotedDev, [firstWork]: adoption,
    [secondWork]: firstWork, [nextMain]: [production, firstWork],
  }, prs: [promotion(47, previousMain, historicDev), promotion(48, production, promotedDev), promotion(49, nextMain, firstWork)],
  files: { [adoption]: adoptionFiles, [firstWork]: ['public/index.html'], [secondWork]: [callerFile] } });
  return state;
}

test('strict SemVer increments and precedence have no lexical or numeric overflow ambiguity', () => {
  assert.equal(bumpVersion('0.0.1', 'patch'), '0.0.2');
  assert.equal(bumpVersion('0.9.8', 'minor'), '0.10.0');
  assert.equal(bumpVersion('0.9.8', 'major'), '1.0.0');
  assert.equal(compareVersions('0.10.0', '0.9.99'), 1);
  assert.equal(bumpVersion('0.0.9007199254740992', 'patch'), '0.0.9007199254740993');
  for (const value of ['v0.0.1', '01.0.0', '0.1', '1.0.0\n', '1.2.3-dev', '1.2.3+sha', '1.2.3<script>']) assert.throws(() => assertVersion(value));
});

test('dev always patches regardless of titles, breaking markers or semver labels', async () => {
  for (const metadata of [
    { title: 'feat: screen' }, { title: 'fix!: incompatible', body: 'BREAKING CHANGE: schema' },
    { labels: [{ name: 'semver:major' }, { name: 'semver:minor' }] }, { labels: [{ name: 'semver:unknown' }] },
  ]) {
    const state = fixture({ seed: [record('dev', '0.0.1', base)], prs: [pr(1, head, metadata)] });
    const result = await assignVersion(context(), state.request);
    assert.equal(result.version, '0.0.2'); assert.equal(result.bump, 'patch');
    assert.equal(result.versionPolicy, VERSION_POLICY);
  }
});

test('the trusted context rejects private/fork/foreign repositories, PRs, invalid refs and Cloudflare credentials', () => {
  const env = { GITHUB_REPOSITORY: repository, GITHUB_SHA: head, AUTOMATION_REF: automationRef,
    GITHUB_RUN_ID: '42', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/dev' };
  assert.equal(versionContext(env, { repository: publicRepository }).channel, 'dev');
  for (const change of [
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/feature/dev' }, { AUTOMATION_REF: 'main' },
    { CLOUDFLARE_API_TOKEN: 'must-not-enter' }, { CLOUDFLARE_ACCOUNT_ID: 'must-not-enter' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch', REQUESTED_DEPLOY: 'false' },
  ]) assert.throws(() => versionContext({ ...env, ...change }, { repository: publicRepository }));
  for (const change of [{ private: true }, { visibility: 'private' }, { fork: true }, { full_name: 'another/repo' }])
    assert.throws(() => versionContext(env, { repository: { ...publicRepository, ...change } }));
});

test('bootstrap assigns exactly 0.0.1 even for a feature reset, and a rerun reuses its exact SHA without writing', async () => {
  const state = fixture({ prs: [pr(1, head, { title: 'feat: reset versioning' })] });
  const first = await assignVersion(context(), state.request);
  assert.equal(first.version, '0.0.1'); assert.equal(first.bump, 'reset'); assert.equal(first.pullRequest, 1);
  const writes = state.calls.filter(call => call.method === 'POST').length;
  const second = await assignVersion(context({ runId: '43' }), state.request);
  assert.equal(second.version, first.version); assert.equal(second.runId, '42');
  assert.equal(state.calls.filter(call => call.method === 'POST').length, writes);
});

test('a coalesced run replays each dev integration through paginated lists, including direct commits', async () => {
  const c = sha('c'), d = sha('d'), e = sha('e');
  const filler = Array.from({ length: 100 }, (_, index) => ({ number: index + 100, merged_at: null }));
  const state = fixture({ current: e, seed: [record('dev', '0.0.1', base)],
    commits: { [e]: d, [d]: c, [c]: head, [head]: base },
    prs: [...filler, pr(2, head), pr(3, d, { title: 'feat: another screen' }),
      pr(4, c, { base: { ref: 'main', repo: { full_name: repository } } }), pr(80, base), pr(81, base)] });
  const result = await assignVersion(context({ sha: e }), state.request);
  assert.equal(result.version, '0.0.5');
  assert.deepEqual(state.assigned().map(value => [value.sha, value.version]),
    [[base, '0.0.1'], [head, '0.0.2'], [c, '0.0.3'], [d, '0.0.4'], [e, '0.0.5']]);
  assert(state.calls.some(call => call.path.includes('state=closed&base=dev&per_page=100&page=2')));
  assert(!state.calls.some(call => call.path.includes('/commits/') && call.path.includes('/pulls')));
  assert.equal((await assignVersion(context({ sha: e }), state.request)).version, '0.0.5');
  assert.equal(state.assigned().length, 5);
});

test('stale queued events never assign old SHAs, and rewritten history fails closed', async () => {
  const state = fixture({ current: sha('c') });
  assert.deepEqual(await assignVersion(context(), state.request), { current: false });
  assert.equal(state.calls.filter(call => call.method === 'POST').length, 0);
  const rewritten = fixture({ seed: [record('dev', '0.0.1', sha('d'))] });
  await assert.rejects(() => assignVersion(context(), rewritten.request), /rewritten history/);
  assert.equal(rewritten.calls.filter(call => call.method === 'POST').length, 0);
});

test('fast-forwarding dev to its main promotion aligns at patch zero despite the merge on main', async () => {
  const state = releasedWithLegacyDev({ dev: production });
  const result = await assignVersion(context({ sha: production }), state.request);
  assert.equal(result.name, alignedTag('0.2.0'));
  assert.equal(result.version, '0.2.0'); assert.equal(result.bump, 'alignment');
  assert.equal(result.priorTag, null);
});

test('a comparison longer than one API page assigns one patch per direct dev commit', async () => {
  const commits = {}, targets = Array.from({ length: 102 }, (_, index) => (index + 100).toString(16).padStart(40, '0'));
  targets.forEach((target, index) => { commits[target] = index ? targets[index - 1] : base; });
  const target = targets.at(-1), state = fixture({ current: target, seed: [record('dev', '0.0.1', base)], commits });
  assert.equal((await assignVersion(context({ sha: target }), state.request)).version, '0.0.103');
  assert.equal(state.assigned().length, 103);
  assert(state.calls.some(call => call.path.includes('/compare/') && call.path.endsWith('page=2')));
});

test('a merged feature increments dev once without counting its imported commits', async () => {
  const featureA = sha('c'), featureB = sha('d');
  const state = fixture({ seed: [record('dev', '0.5.0', base)],
    commits: { [head]: [base, featureB], [featureB]: featureA, [featureA]: base },
    prs: [pr(12, head, { title: 'feat!: several changes', labels: [{ name: 'semver:major' }] })] });
  assert.equal((await assignVersion(context(), state.request)).version, '0.5.1');
  assert.deepEqual(state.assigned().map(value => value.sha), [base, head]);
});

test('a historical dev 0.5.7 mirrors production 0.2.0 while both old version tags stay immutable', async () => {
  const state = releasedWithLegacyDev();
  const oldRefs = new Map(state.refs);
  const expected = { tag: tagName('main', '0.2.0'), sha: production, version: '0.2.0' };
  const aligned = await assignVersion(context({ sha: promotedDev }), state.request);
  assert.equal(aligned.version, '0.2.0');
  assert.equal(aligned.name, alignedTag('0.2.0'));
  assert.equal(aligned.versionPolicy, 'production-aligned-dev-v1');
  assert.equal(aligned.bump, 'alignment');
  assert.equal(aligned.priorTag, null);
  assert.deepEqual(aligned.productionBase, expected);
  assert.deepEqual(parseTag(aligned.name), { channel: 'dev', version: '0.2.0', aligned: true });
  for (const [name, id] of oldRefs) assert.equal(state.refs.get(name), id);
  assert.equal((await resolveVersionForSha(repository, 'dev', promotedDev, state.request)).name, aligned.name);
  assert.equal((await readVersionRecord(repository, { name: tagName('dev', '0.2.0'), commit: { sha: historicDev } }, state.request)).sha, historicDev);
  assert.equal((await readVersionRecord(repository, { name: tagName('dev', '0.5.7'), commit: { sha: promotedDev } }, state.request)).version, '0.5.7');
  const writes = state.calls.filter(call => call.method === 'POST').length;
  assert.equal((await assignVersion(context({ sha: promotedDev, runId: '43' }), state.request)).runId, '42');
  assert.equal(state.calls.filter(call => call.method === 'POST').length, writes);
});

test('a queued dev build aligns a first caller-only adoption and replays each subsequent patch', async () => {
  const state = releasedWithLegacyDev({ dev: secondWork });
  const result = await assignVersion(context({ sha: secondWork }), state.request);
  assert.equal(result.version, '0.2.2');
  assert.deepEqual(state.assigned().filter(value => value.name.startsWith('siniverse-aligned-version/'))
    .map(value => [value.sha, value.name, value.bump, value.priorTag]), [
    [adoption, alignedTag('0.2.0'), 'alignment', null],
    [firstWork, alignedTag('0.2.1'), 'patch', alignedTag('0.2.0')],
    [secondWork, alignedTag('0.2.2'), 'patch', alignedTag('0.2.1')],
  ]);
});

test('a caller change that also contains app changes counts as a regular dev patch', async () => {
  const state = releasedWithLegacyDev({ dev: adoption, adoptionFiles: [callerFile, 'public/index.html'] });
  const result = await assignVersion(context({ sha: adoption }), state.request);
  assert.equal(result.version, '0.2.1');
  assert.equal(result.priorTag, alignedTag('0.2.0'));
  assert.equal((await resolveVersionForSha(repository, 'dev', promotedDev, state.request)).sha, promotedDev);
});

test('aligned tags reject an invalid production baseline and any skipped dev patch', async () => {
  const state = releasedWithLegacyDev({ dev: firstWork });
  const work = await assignVersion(context({ sha: firstWork }), state.request);
  assert.throws(() => validateRecord({ ...work, productionBase: null }, work.name, repository, firstWork), /production provenance/);
  assert.throws(() => validateRecord({ ...work, priorTag: tagName('dev', '0.2.0') }, work.name, repository, firstWork),
    /production series/);
  assert.throws(() => validateRecord({ ...work, version: '0.2.2' }, alignedTag('0.2.2'), repository, firstWork),
    /advance the patch/);
});

test('the next promotion resets dev to the new minor and counts work added meanwhile only once', async () => {
  const state = releasedWithLegacyDev({ dev: firstWork });
  const work = await assignVersion(context({ sha: firstWork }), state.request);
  assert.equal(work.version, '0.2.1');
  state.heads.main = nextMain;
  const published = await assignVersion(context({ channel: 'main', sha: nextMain }), state.request);
  assert.equal(published.name, tagName('main', '0.3.0'));
  assert.deepEqual(published.source, { tag: work.name, sha: firstWork, version: '0.2.1' });
  state.heads.dev = secondWork;
  const next = await assignVersion(context({ sha: secondWork }), state.request);
  assert.equal(next.name, alignedTag('0.3.1'));
  assert.equal(next.priorTag, alignedTag('0.3.0'));
  assert.deepEqual(next.productionBase, { tag: published.name, sha: nextMain, version: '0.3.0' });
  const reset = await resolveVersionForSha(repository, 'dev', firstWork, state.request);
  assert.equal(reset.name, alignedTag('0.3.0')); assert.equal(reset.bump, 'alignment');
  assert.equal((await readVersionRecord(repository, { name: work.name, commit: { sha: firstWork } }, state.request)).version, '0.2.1');
  const writes = state.calls.filter(call => call.method === 'POST').length;
  assert.deepEqual((await assignVersion(context({ channel: 'main', sha: nextMain, runId: '43' }), state.request)).source, published.source);
  assert.equal((await assignVersion(context({ sha: secondWork, runId: '43' }), state.request)).runId, '42');
  assert.equal(state.calls.filter(call => call.method === 'POST').length, writes);
});

test('channel-policy annotations reject extra bumps and incorrect branch increments', () => {
  assert.throws(() => validateRecord(record('dev', '0.1.0', head, { versionPolicy: VERSION_POLICY, bump: 'minor' }), tagName('dev', '0.1.0'), repository, head), /patch exactly once/);
  assert.throws(() => validateRecord(record('dev', '0.0.3', head, { versionPolicy: VERSION_POLICY }), tagName('dev', '0.0.3'), repository, head), /patch exactly once/);
  const source = { tag: tagName('dev', '0.5.1'), sha: sha('d'), version: '0.5.1' };
  assert.throws(() => validateRecord(record('main', '0.6.0', head, { versionPolicy: VERSION_POLICY, bump: 'minor', source }), tagName('main', '0.6.0'), repository, head), /production minor exactly once/);
});

test('each main promotion advances the production minor once and resets the patch', async () => {
  for (const [mainVersion, devVersion, expected, bump] of [['0.0.2', '0.1.0', '0.1.0', 'minor'], ['0.2.0', '0.1.0', '0.3.0', 'minor'], ['0.0.1', '0.5.7', '0.1.0', 'minor']]) {
    const dev = sha('d');
    const state = fixture({ seed: [record('main', mainVersion, base), record('dev', devVersion, dev)],
      prs: [pr(7, head, { base: { ref: 'main', repo: { full_name: repository } }, head: { ref: 'dev', sha: dev, repo: { full_name: repository } }, title: 'chore: promote dev' })] });
    const result = await assignVersion(context({ channel: 'main' }), state.request);
    assert.equal(result.version, expected); assert.equal(result.bump, bump); assert.equal(result.source.sha, dev);
  }
});

test('main ignores semver overrides and breaking markers when incrementing its minor', async () => {
  for (const [labels, title, devVersion, expected] of [
    [[{ name: 'semver:major' }], 'chore: promote', '0.2.0', '0.2.0'],
    [[{ name: 'semver:patch' }], 'feat!: promote', '0.3.0', '0.2.0'],
    [[], 'feat!: promote', '0.3.0', '0.2.0'],
  ]) {
    const dev = sha('d');
    const state = fixture({ seed: [record('main', '0.1.0', base), record('dev', devVersion, dev)],
      prs: [pr(7, head, { base: { ref: 'main', repo: { full_name: repository } }, head: { ref: 'dev', sha: dev, repo: { full_name: repository } }, title, labels })] });
    assert.equal((await assignVersion(context({ channel: 'main' }), state.request)).version, expected);
  }
});

test('untagged dev promotion fails immediately without writes or waiting, and is retryable once dev assigns its exact SHA', async () => {
  const dev = sha('d'), promotion = pr(7, head, { base: { ref: 'main', repo: { full_name: repository } },
    head: { ref: 'dev', sha: dev, repo: { full_name: repository } } });
  const state = fixture({ seed: [record('main', '0.0.1', base)], prs: [promotion] });
  await assert.rejects(() => assignVersion(context({ channel: 'main' }), state.request), /No exact dev version tag/);
  assert.equal(state.calls.filter(call => call.method === 'POST').length, 0);
  const ready = fixture({ seed: [record('main', '0.0.1', base), record('dev', '0.0.2', dev)], prs: [promotion] });
  assert.equal((await assignVersion(context({ channel: 'main' }), ready.request)).version, '0.1.0');
});

test('tag ref collisions fail without force, deletion, branch writes or silently adopting a conflicting tag', async () => {
  const state = fixture(); state.failCreateRef = true;
  await assert.rejects(() => assignVersion(context(), state.request), /collision/);
  assert.equal(state.refs.size, 0);
  assert(state.calls.filter(call => call.method).every(call => call.method === 'POST'
    && (call.path.endsWith('/git/tags') || call.body.ref.startsWith('refs/tags/siniverse-version/'))));
});

test('exact SHA resolution refuses missing/ambiguous, lightweight, moved or malformed provenance', async () => {
  const state = fixture({ seed: [record('dev', '0.0.1', head)] });
  assert.equal((await resolveVersionForSha(repository, 'dev', head, state.request)).version, '0.0.1');
  await assert.rejects(() => resolveVersionForSha(repository, 'main', head, state.request), /No exact/);
  const duplicate = fixture({ seed: [record('dev', '0.0.1', head), record('dev', '0.0.2', head)] });
  await assert.rejects(() => resolveVersionForSha(repository, 'dev', head, duplicate.request), /More than one/);
  const id = [...state.refs.values()][0]; state.objects.get(id).message = JSON.stringify({ ...record('dev', '0.0.1', head), sha: base });
  await assert.rejects(() => resolveVersionForSha(repository, 'dev', head, state.request), /metadata/);
  const lightweight = async path => path.includes('/git/ref/tags/') ? { object: { type: 'commit', sha: head } } : state.request(path);
  await assert.rejects(() => resolveVersionForSha(repository, 'dev', head, lightweight), /annotated/);
  assert.throws(() => validateRecord({ ...record('dev', '0.0.2', head), priorTag: tagName('dev', '0.1.0') }, tagName('dev', '0.0.2'), repository, head), /advance/);
});

test('GitHub version API authentication cannot escape the repository, mutate branches, follow redirects or leak its token', async () => {
  const calls = [];
  const client = githubVersionClient(repository, 'fake-secret', async (url, options) => {
    calls.push({ url, options }); return { ok: true, json: async () => ({}) };
  });
  await client('/repos/' + repository);
  assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.headers.authorization, 'Bearer fake-secret');
  await assert.rejects(() => client('/repos/attacker/repo'), /exact repository/);
  await assert.rejects(() => client('/repos/' + repository + '/git/refs', { method: 'POST', body: { ref: 'refs/heads/main' } }), /Only version/);
  await assert.rejects(() => client('/repos/' + repository + '/git/refs', {
    method: 'POST', body: { ref: 'refs/tags/siniverse-aligned-version/main/v0.2.0', sha: head },
  }), /Invalid Siniverse version tag/);
  await client('/repos/' + repository + '/git/refs', {
    method: 'POST', body: { ref: 'refs/tags/' + alignedTag('0.2.0'), sha: head },
  });
  assert.equal(calls.length, 2);
  await assert.rejects(() => client('/repos/' + repository, { method: 'DELETE' }), /only read/);
  await assert.rejects(() => githubVersionClient(repository, 'never-print', async () => { throw new Error('never-print'); })('/repos/' + repository),
    error => !error.message.includes('never-print'));
});

test('the write job runs pinned central code only, queues by repository, and never receives application or Cloudflare secrets', () => {
  const workflow = readFileSync(new URL('../.github/workflows/reusable-version.yml', import.meta.url), 'utf8');
  assert.match(workflow, /github\.event\.repository\.private == false/);
  assert.match(workflow, /contents: write/); assert.match(workflow, /pull-requests: read/);
  assert.match(workflow, /group: siniverse-version-\$\{\{ github.repository \}\}/);
  assert.match(workflow, /queue: max/); assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /repository: sinikebe\/siniverse/);
  assert.doesNotMatch(workflow, /CLOUDFLARE|npm (?:ci|run)|path: app|secrets:/);
});

test('production assignment requires the exact same-repository dev promotion, even for bootstrap and an already tagged SHA', async () => {
  const mainBase = { ref: 'main', repo: { full_name: repository } };
  for (const source of ['feature/new', 'fork-dev', 'direct']) {
    const promotion = source === 'direct' ? [] : [pr(20, head, { base: mainBase,
      head: { ref: source === 'fork-dev' ? 'dev' : source, sha: head,
        repo: { full_name: source === 'fork-dev' ? 'attacker/siniverse' : repository } } })];
    for (const seed of [[], [record('main', '0.0.1', head)]]) {
      const state = fixture({ seed, prs: promotion });
      await assert.rejects(() => assignVersion(context({ channel: 'main' }), state.request), /dev-to-main/);
      assert.equal(state.calls.filter(call => call.method === 'POST').length, 0);
    }
  }
  const ready = fixture({ seed: [record('dev', '0.0.1', head)], prs: [pr(21, head, { base: mainBase,
    head: { ref: 'dev', sha: head, repo: { full_name: repository } } })] });
  assert.equal((await assignVersion(context({ channel: 'main' }), ready.request)).version, '0.1.0');
  await assert.rejects(() => requireMainPromotion(repository, base, ready.request), /exact source SHA/);
});

test('first production starts at 0.1.0 with exact tested dev provenance and retries without another bump', async () => {
  const dev = sha('d');
  for (const version of ['0.0.1', '0.0.2']) {
    const seed = version === '0.0.1' ? [record('dev', version, dev)]
      : [record('dev', '0.0.1', base), record('dev', version, dev)];
    const promotion = pr(22, head, { base: { ref: 'main', repo: { full_name: repository } },
      head: { ref: 'dev', sha: dev, repo: { full_name: repository } } });
    const state = fixture({ seed, prs: [promotion] });
    const first = await assignVersion(context({ channel: 'main' }), state.request);
    assert.equal(first.version, '0.1.0'); assert.equal(first.priorTag, null); assert.equal(first.bump, 'minor');
    assert.deepEqual(first.source, { tag: tagName('dev', version), sha: dev, version });
    const writes = state.calls.filter(call => call.method === 'POST').length;
    assert.equal((await assignVersion(context({ channel: 'main' }), state.request)).version, '0.1.0');
    assert.equal(state.calls.filter(call => call.method === 'POST').length, writes);
  }
});

test('first production without an exact dev tag is refused and initial main annotations require validated dev provenance', async () => {
  const promotion = pr(23, head, { base: { ref: 'main', repo: { full_name: repository } },
    head: { ref: 'dev', sha: head, repo: { full_name: repository } } });
  const missing = fixture({ prs: [promotion] });
  await assert.rejects(() => assignVersion(context({ channel: 'main' }), missing.request), /No exact dev version tag/);
  assert.equal(missing.calls.filter(call => call.method === 'POST').length, 0);
  assert.throws(() => validateRecord({ ...record('main', '0.0.1', head), source: null },
    tagName('main', '0.0.1'), repository, head), /exact dev provenance/);
  const invalid = fixture({ seed: [record('main', '0.0.1', head)] });
  invalid.objects.get(invalid.refs.get(tagName('dev', '0.0.1'))).object.sha = base;
  await assert.rejects(() => resolveVersionForSha(repository, 'main', head, invalid.request), /unexpected object/);
});
