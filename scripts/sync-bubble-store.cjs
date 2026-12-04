const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const {modules} = require('./build-modules.cjs');
const {root} = require('./source-files.cjs');

const author = 'zoic21';
const repository = 'Clooos/Bubble-Card';
const category = 'share-your-modules';
const discussionFields = 'id number url body closed viewerCanUpdate category { slug } author { login }';

function readVersion(text, id) {
  let parsed;
  try {
    parsed = YAML.parse(text);
  } catch {
    throw new Error('Invalid module YAML for ' + id);
  }
  const module = parsed?.[id];
  if (!module?.name || typeof module.code !== 'string' || !module.code || Object.keys(parsed).length !== 1)
    throw new Error('Expected the complete YAML for ' + id);
  const version = String(module.version ?? '').trim();
  if (!/^v?\d+(?:\.\d+)*$/i.test(version))
    throw new Error('Expected a numeric version for ' + id);
  return version;
}

function compareVersions(left, right) {
  const parts = version => version.replace(/^v/i, '').split('.').map(BigInt);
  const a = parts(left), b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0n, y = b[i] ?? 0n;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function managedBlock(body) {
  const markers = [...body.matchAll(/^<!-- bubble-store:([a-z0-9_]+):(begin|end) -->[ \t]*(?=\r?$)/gm)];
  if (markers.length === 0) return null;
  const [start, end] = markers;
  if (markers.length !== 2 || start[2] !== 'begin' || end[2] !== 'end' || start[1] !== end[1])
    throw new Error('Expected exactly one matching pair of Module Store markers');

  const id = start[1];
  const contentsStart = start.index + start[0].length;
  const contents = body.slice(contentsStart, end.index);
  const fence = contents.match(/^(\r?\n```ya?ml[ \t]*\r?\n)([\s\S]+?)(\r?\n```[ \t]*\r?\n)$/i);
  if (!fence || fence[0].length !== contents.length || fence[2].includes('```'))
    throw new Error('Expected one fenced YAML module between markers for ' + id);
  const yamlStart = contentsStart + fence[1].length;
  const newline = fence[1].endsWith('\r\n') ? '\r\n' : '\n';
  return {id, version: readVersion(fence[2], id), yamlStart, yamlEnd: yamlStart + fence[2].length, newline};
}

function isStoreDiscussion(discussion) {
  return discussion?.author?.login === author && discussion.category?.slug === category && !discussion.closed;
}

async function sync(request, distributions, {dryRun = false, log = console.log} = {}) {
  const account = await request('query { viewer { login } repository(owner: "Clooos", name: "Bubble-Card") { id } }');
  if (account.viewer.login !== author) throw new Error('BUBBLE_STORE_TOKEN must belong to ' + author);
  const repositoryId = account.repository.id;
  const discussions = new Map();
  let after = null;
  do {
    const result = await request(`query($repositoryId: ID!, $after: String) {
      viewer {
        repositoryDiscussions(repositoryId: $repositoryId, first: 20, after: $after) {
          nodes { ${discussionFields} }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`, {repositoryId, after});
    const page = result.viewer.repositoryDiscussions;
    for (const discussion of page.nodes.filter(isStoreDiscussion)) {
      const block = managedBlock(discussion.body);
      if (!block || !distributions.has(block.id)) continue;
      if (discussions.has(block.id)) throw new Error('Multiple Module Store discussions for ' + block.id);
      discussions.set(block.id, {discussion, block});
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);

  for (const [id, {discussion, block}] of discussions) {
    const distribution = distributions.get(id);
    if (!discussion.viewerCanUpdate) throw new Error('Cannot update discussion #' + discussion.number);
    if (compareVersions(distribution.version, block.version) <= 0) {
      log(id + ' #' + discussion.number + ' already at ' + block.version);
      continue;
    }
    if (dryRun) {
      log('Would update ' + id + ' #' + discussion.number + ' from ' + block.version + ' to ' + distribution.version);
      continue;
    }

    // Re-read the post just before replacing the YAML, preserving recent edits
    // to the description, screenshots and other text around the managed block.
    const result = await request(`query($id: ID!) {
      node(id: $id) { ... on Discussion { ${discussionFields} repository { nameWithOwner } } }
    }`, {id: discussion.id});
    const current = result.node;
    if (!isStoreDiscussion(current) || current.id !== discussion.id ||
        !current.viewerCanUpdate || current.repository.nameWithOwner !== repository)
      throw new Error('Discussion #' + discussion.number + ' no longer matches the original target');
    const live = managedBlock(current.body);
    if (live?.id !== id) throw new Error('Managed YAML changed for discussion #' + discussion.number);
    if (compareVersions(distribution.version, live.version) <= 0) {
      log(id + ' #' + discussion.number + ' already at ' + live.version);
      continue;
    }

    const body = current.body.slice(0, live.yamlStart) + distribution.text.replace(/\r?\n/g, live.newline) +
      current.body.slice(live.yamlEnd);
    const update = await request(`mutation($input: UpdateDiscussionInput!) {
      updateDiscussion(input: $input) { discussion { id url body } }
    }`, {input: {discussionId: current.id, body}});
    if (update.updateDiscussion?.discussion?.id !== current.id || update.updateDiscussion.discussion.body !== body)
      throw new Error('GitHub did not return the expected updated discussion #' + discussion.number);
    log('Updated ' + id + ' to ' + distribution.version + ' ' + current.url);
  }
  if (discussions.size === 0) log('No discussions with managed module YAML found.');
}

async function main() {
  const token = process.env.BUBBLE_STORE_TOKEN;
  if (!token) {
    console.log('Module Store synchronization skipped because BUBBLE_STORE_TOKEN is unset.');
    return;
  }

  const distributions = new Map(modules().map(folder => {
    const id = folder.replaceAll('-', '_');
    const text = fs.readFileSync(path.join(root, folder, 'dist', folder + '.yaml'), 'utf8').trimEnd();
    if (text.includes('```')) throw new Error('Cannot embed a code fence from ' + id + ' in the Module Store');
    return [id, {text, version: readVersion(text, id)}];
  }));
  const request = async (query, variables) => {
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': 'ha-bubble-module'},
      body: JSON.stringify({query, variables}),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error('GitHub GraphQL request failed with HTTP ' + response.status);
    const result = await response.json();
    if (result.errors?.length)
      throw new Error('GitHub GraphQL request failed: ' + result.errors.map(error => error.message).join('; '));
    return result.data;
  };
  await sync(request, distributions, {dryRun: process.env.BUBBLE_STORE_DRY_RUN === 'true'});
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = {sync};
