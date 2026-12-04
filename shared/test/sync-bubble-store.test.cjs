const assert = require('node:assert/strict');
const {test} = require('node:test');
const {sync} = require('../../scripts/sync-bubble-store.cjs');

const yaml = (id, version, code) => id + ':\n  name: Demo\n  version: ' + version + '\n  code: ' + code;
const distributions = new Map([
  ['signature_panel', {text: yaml('signature_panel', '1.8.10', 'updated'), version: '1.8.10'}],
  ['signature_flow', {text: yaml('signature_flow', '3.7.1', 'current'), version: '3.7.1'}]
]);

function discussion(number, id, version, overrides = {}) {
  const body = [
    'Description', '', '![Screenshot](https://example.com/image.png)', '',
    '```yaml', 'preview: example', '```', '',
    '<!-- bubble-store:' + id + ':begin -->', '```yaml', yaml(id, version, 'previous'),
    '```', '<!-- bubble-store:' + id + ':end -->', '', 'Additional notes', ''
  ].join('\n');
  return {
    id: 'node-' + number, number, url: 'https://github.com/Clooos/Bubble-Card/discussions/' + number,
    closed: false, viewerCanUpdate: true, category: {slug: 'share-your-modules'},
    author: {login: 'zoic21'}, repository: {nameWithOwner: 'Clooos/Bubble-Card'}, body, ...overrides
  };
}

function fixture(pages, {current = pages.flat(), login = 'zoic21'} = {}) {
  const updates = [], reads = [], logs = [];
  const request = async (query, variables) => {
    if (!variables) return {viewer: {login}, repository: {id: 'target-repo'}};
    if (query.includes('repositoryDiscussions')) {
      assert.equal(variables.repositoryId, 'target-repo');
      const index = Number(variables.after ?? 0);
      return {viewer: {repositoryDiscussions: {
        nodes: pages[index],
        pageInfo: {hasNextPage: index + 1 < pages.length, endCursor: String(index + 1)}
      }}};
    }
    if (query.includes('node(id:')) {
      reads.push(variables.id);
      return {node: current.find(post => post.id === variables.id)};
    }
    assert.match(query, /updateDiscussion/);
    updates.push(variables.input);
    return {updateDiscussion: {discussion: {id: variables.input.discussionId, body: variables.input.body}}};
  };
  const run = options => sync(request, distributions, {log: line => logs.push(line), ...options});
  return {updates, reads, logs, run};
}

test('discovers managed modules across pages and replaces only the YAML in the latest post', async () => {
  const panel = discussion(2735, 'signature_panel', '1.8.9');
  const flow = discussion(2736, 'signature_flow', '3.7.1');
  const legacy = discussion(2648, 'signature_panel', '1.0.0', {body: 'Earlier discussion'});
  const otherCategory = discussion(2650, 'signature_panel', '1.0.0', {category: {slug: 'feature-requests'}});
  const closed = discussion(2651, 'signature_panel', '1.0.0', {closed: true});
  const unrelatedAuthor = discussion(2652, 'signature_panel', '1.0.0', {author: {login: 'other'}});
  const updatedText = panel.body.replace('Additional notes', 'New notes').replaceAll('\n', '\r\n');
  const f = fixture([[legacy, otherCategory, closed, unrelatedAuthor], [panel, flow]], {
    current: [{...panel, body: updatedText}, flow]
  });
  await f.run();
  assert.deepEqual(f.reads, [panel.id]);
  assert.deepEqual(f.updates, [{
    discussionId: panel.id,
    body: updatedText.replace(yaml('signature_panel', '1.8.9', 'previous').replaceAll('\n', '\r\n'),
      distributions.get('signature_panel').text.replaceAll('\n', '\r\n'))
  }]);
  assert.match(f.logs.join('\n'), /signature_flow #2736 already at 3\.7\.1/);
});

test('dry run lists updates without editing posts', async () => {
  const f = fixture([[discussion(2735, 'signature_panel', 'v1.8.9')]]);
  await f.run({dryRun: true});
  assert.deepEqual(f.updates, []);
  assert.deepEqual(f.reads, []);
  assert.match(f.logs[0], /Would update signature_panel #2735 from v1\.8\.9 to 1\.8\.10/);
});

test('a concurrent newer version is never overwritten', async () => {
  const panel = discussion(2735, 'signature_panel', '1.8.9');
  const f = fixture([[panel]], {current: [discussion(2735, 'signature_panel', '1.8.11')]});
  await f.run();
  assert.deepEqual(f.updates, []);
  assert.match(f.logs[0], /already at 1\.8\.11/);
});

test('wrong accounts and ambiguous targets fail before any mutation', async () => {
  const panel = discussion(2735, 'signature_panel', '1.8.9');
  const f = fixture([[panel]], {login: 'other'});
  await assert.rejects(() => f.run(), /must belong to zoic21/);
  assert.deepEqual(f.updates, []);

  const duplicate = fixture([[panel], [discussion(2777, 'signature_panel', '1.8.8')]]);
  await assert.rejects(() => duplicate.run(), /Multiple Module Store discussions for signature_panel/);
  assert.deepEqual(duplicate.updates, []);

  const malformed = fixture([[{...panel, body: panel.body.replace(':end -->', ':begin -->')}]]);
  await assert.rejects(() => malformed.run(), /matching pair of Module Store markers/);
  assert.deepEqual(malformed.updates, []);
});
