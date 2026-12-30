const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const section = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
const code = [
  section('const linkHost =', '\n};') + '\n};',
  section('const isVikingFile =', 'function flattenFiles'),
  section('async function downloadTo(', "// File d'attente"),
  section('async function runDownload(', '// Déplacements entre disques')
].join('\n');
const signed = 'https://dl.vikingfile.com/file?token=secret';
const file = (length = 3) => new Response('abc', { headers: {
  'content-length': String(length), 'content-type': 'application/octet-stream',
  'content-disposition': "attachment; filename*=UTF-8''..%2Ftest%20ok.zip"
}});
function setup(t, respond) {
  const full = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lumio-'));
  t.after(() => fs.rmSync(full, { recursive: true, force: true }));
  const calls = [];
  const ctx = { URL, require, fs, path, setTimeout, clearTimeout, AbortController,
    safePath: () => ({ full }), downloads: [], config: { alldebridKey: 'mock' }, process: { env: {} },
    torboxKey: () => 'mock', tbUnlock: async () => { calls.push('tb'); return { name: 'tb.zip', url: 'mock' }; },
    adUnlock: async () => { calls.push('ad'); return { name: 'ad.zip', url: 'mock' }; },
    fetch: async (url, opts) => { calls.push(String(url)); return respond(url, opts); }
  };
  require('node:vm').runInNewContext(code + '\nthis.label = downloadLabel;', ctx);
  const run = async (link = signed) => {
    const job = { link, manual: true, quiet: true };
    await ctx.runDownload(job);
    return job;
  };
  return { ctx, calls, run, full };
}
test('lien signé à usage unique et nom sûr', async t => {
  const { ctx, calls, run, full } = setup(t, () => file());
  const j = await run();
  assert.equal(j.status, 'done', j.error);
  assert.equal(j.done, 3);
  assert.equal(fs.readFileSync(path.join(full, 'test ok.zip'), 'utf8'), 'abc');
  assert.equal(ctx.label(signed), 'VikingFile');
  assert.deepEqual(calls, [signed]);
});
test('taille annoncée supérieure à 100 Go', async t => {
  const { ctx } = setup(t, () => file(200000000000));
  const f = await ctx.openVikingFile(signed, {});
  assert.equal(f.size, 200000000000);
  await f.response.body.cancel();
});
test('réponse tronquée', async t => {
  const { run, full } = setup(t, () => file(42));
  assert.equal((await run()).status, 'error');
  assert.equal(fs.existsSync(path.join(full, 'test ok.zip')), false);
});
test('page de connexion privée jamais envoyée aux débrideurs', async t => {
  const { run, calls } = setup(t, () => new Response('login', { headers: { 'content-type': 'text/html' } }));
  assert.equal((await run()).status, 'error');
  assert.deepEqual(calls, [signed]);
});
test('page publique vers TorBox', async t => {
  const { run, calls } = setup(t, url => url === 'mock' ? file() : new Response('page'));
  const link = 'https://vikingfile.com/f/abc';
  assert.equal((await run(link)).status, 'done');
  assert.deepEqual(calls, [link, 'tb', 'mock']);
});
test('redirection externe bloquée', async t => {
  const { run, calls } = setup(t, () => Response.redirect('https://vikingfile.com.example.org/'));
  assert.equal((await run()).status, 'error');
  assert.deepEqual(calls, [signed]);
});
test('autre hébergeur inchangé', async t => {
  const { run, calls } = setup(t, () => file());
  assert.equal((await run('https://example.org/')).status, 'done');
  assert.deepEqual(calls, ['ad', 'mock']);
});
test('annulation', async t => {
  const { ctx } = setup(t, (_, { signal }) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(new Error('abort')))));
  const j = { link: signed, manual: true, quiet: true };
  const task = ctx.runDownload(j);
  j.cancelled = true;
  j.abort();
  await task;
  assert.equal(j.status, 'cancelled');
});

test('page /telecharger : détection, remise à zéro et mode réel', () => {
  const elements = { links: { value: '', addEventListener(event, fn) { this.input = fn; } }, vikingHint: {}, vikingText: {} };
  const ctx = { URL, $: id => elements[id] };
  const vm = require('node:vm');
  new vm.Script(section('var $=function(i)', '})();'));
  vm.runInNewContext(section('function showViking()', 'function drawMode()') + '\n' + src.match(/^function via\(j\).*$/m)[0], ctx);
  elements.links.value = signed;
  elements.links.input();
  assert.equal(elements.vikingHint.hidden, false);
  assert.equal(ctx.via({vikingFile:true, source:'lien'}), 'VikingFile · Direct');
  assert.equal(ctx.via({vikingFile:true, source:'torbox'}), 'TorBox');
  for (const link of ['', 'https://vikingfile.com.example.org/f/a', 'magnet:?xt=test']) {
    elements.links.value = link;
    elements.links.input();
    assert.equal(elements.vikingHint.hidden, true);
  }
});

function account(fetch, hash='private-value') {
  const ctx = { URLSearchParams, AbortSignal, path, process: { env: { VIKINGFILE_USER_HASH: hash } },
    fs: { promises: { readFile: async () => '' } }, DATA_DIR: '/data', fetch,
    HttpError: class extends Error { constructor(status, msg) { super(msg); this.status=status; } } };
  require('node:vm').runInNewContext(section('async function vikingFiles(', 'const isVikingFile ='), ctx);
  return ctx.vikingFiles;
}
test('compte VikingFile et pagination sans divulgation du hash', async () => {
  const list = account(async (url, opts) => {
    assert.equal(url, 'https://vikingfile.com/api/list-files');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.body.get('user'),'private-value');
    assert.equal(opts.body.get('page'),'2');
    assert.equal(opts.body.get('path'),'Mes documents');
    return Response.json({ maxPages: 3, files: [{ hash: 'abc', name: 'doc.pdf', user: 'private-value' }, { hash: '../test' }] });
  });
  const result = await list({ page: 2, path: 'Mes documents' });
  assert.equal(result.more,true);
  assert.equal(result.files.length,1);
  assert.equal(result.files[0].url,'https://vikingfile.com/f/abc');
  assert.ok(!JSON.stringify(result).includes('private-value'));
});
test('configuration absente et erreur distante', async () => {
  await assert.rejects(account(null,'')({}), {status:400});
  await assert.rejects(account(null)({page:-1}), {status:400});
  await assert.rejects(account(async () => Response.json({error:'private-value'}))({}), e => e.status===502 && !e.message.includes('private-value'));
});
