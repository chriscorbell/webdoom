// Run with node --test web/loader.test.cjs. Exercise the real loader without
// a compiler, a browser profile, or any game files.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const source = readFileSync(__dirname + '/uzdoom-loader.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function loader(search, { files = {}, server, isolated = true } = {}) {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), {
      style: {}, dataset: {}, classList: { add() {}, remove() {} },
      querySelector() { return this; }, appendChild() {}, focus() {},
    }));
    return nodes.get(id);
  }
  const requests = [], writes = [], mounts = [], calls = [];
  const window = Object.assign(new EventTarget(), { location: { search }, crossOriginIsolated: isolated });
  const document = Object.assign(new EventTarget(), {
    getElementById: element, createElement: () => element(Symbol()),
  });
  const Module = {
    calledRun: true,
    locateFile: path => path + '?v=test',
    setStatus: text => { element('status').textContent = text; },
    callMain: args => calls.push([...args]),
    _uzdoom_save_config: () => calls.push('config'),
  };
  const FS = {
    mkdirTree() {},
    mount: (_, opts, path) => mounts.push(path),
    stat(path) {
      if (!(path in files)) throw Error('missing');
      return { size: files[path].length };
    },
    open: path => files[path], close() {},
    read(file, chunk, start, length) { chunk.set(file.subarray(0, length), start); return length; },
    rename(a, b) { files[b] = files[a]; delete files[a]; },
    readFile: path => files[path],
    writeFile: (path, bytes) => { files[path] = bytes; },
    syncfs(pull, done) {
      if (pull) this.restore = async err => { done(err); await tick(); };
      else writes.push(done);
    },
  };
  async function fetch(path, init = {}) {
    const method = init.method || 'GET';
    requests.push(method + ' ' + path);
    if (path.startsWith('private/')) return server(path, method);
    return new Response('asset');
  }
  runInNewContext(source, {
    window, document, Module, FS, IDBFS: {}, fetch, URLSearchParams,
    CSS: { escape: String }, navigator: {}, performance, setTimeout() {}, setInterval() {},
  });
  return { window, Module, FS, element, files, calls, writes, mounts, requests };
}

test('a missing IWAD can be retried with on-demand Freedoom on the same mounts', async () => {
  const page = loader('?iwad=missing.wad', { server: () => new Response(null, { status: 404 }) });
  await page.FS.restore();
  assert.match(page.element('status').textContent, /not in storage/);
  assert.equal(page.requests.some(url => url.includes('freedoom/')), false);
  for (const id of ['useFreedoomBtn', 'launchBtn']) page.element(id).dispatchEvent(new Event('click'));
  await tick();
  assert.equal(page.mounts.length, 2);
  assert.ok(page.requests.includes('GET freedoom/freedoom1.wad?v=test'));
  assert.equal(page.calls[0][1], '/freedoom1.wad');
});

test('an initial restore and overlapping save requests never race', async () => {
  const page = loader('?iwad=freedoom2.wad');
  page.window.dispatchEvent(new Event('pagehide'));
  assert.equal(page.writes.length, 0);
  await page.FS.restore();
  page.window.dispatchEvent(new Event('pagehide'));
  assert.equal(page.calls.at(-1), 'config');
  const pending = page.Module.syncSavesToIDB();
  assert.equal(pending, page.Module.syncSavesToIDB());
  assert.equal(page.writes.length, 1);
  page.writes.shift()();
  await tick();
  assert.equal(page.writes.length, 1);
  page.writes.shift()();
  await pending;
});

test('a failed restore cannot overwrite existing browser data', async () => {
  const page = loader('?iwad=freedoom1.wad');
  await page.FS.restore(Error('unavailable'));
  await page.Module.syncSavesToIDB();
  assert.equal(page.writes.length, 0);
});

test('refresh same-size legacy and changed files, reuse validated or offline copies', async () => {
  const files = { '/wads/game.wad': Buffer.from('old') };
  async function launch(value, tag) {
    const page = loader('?iwad=game.wad', {
      files,
      server(path, method) {
        if (!value) throw Error('offline');
        return new Response(method === 'HEAD' ? null : value, { headers: { ETag: tag, 'Content-Length': '3' } });
      },
    });
    await page.FS.restore();
    assert.equal(page.calls[0][1], '/wads/game.wad');
    return page.requests.filter(req => req.includes('private/'));
  }
  const head = 'HEAD private/game.wad', get = 'GET private/game.wad';
  assert.deepEqual(await launch('one', '"a"'), [head, get]);
  assert.equal(files['/wads/.legacy/game.wad'].toString(), 'old');
  assert.equal(Buffer.from(files['/wads/game.wad']).toString(), 'one');
  assert.deepEqual(await launch('one', '"a"'), [head]);
  assert.deepEqual(await launch('two', '"b"'), [head, get]);
  assert.deepEqual(await launch(null), [head]);
  assert.equal(Buffer.from(files['/wads/game.wad']).toString(), 'two');
});

test('picker uploads keep priority over same-named downloads', async () => {
  const page = loader('?iwad=game.wad', { files: {
    '/wads/game.wad': Buffer.from('local'),
    '/wads/.sideload.json': '{"game.wad":{"local":true}}',
  } });
  await page.FS.restore();
  assert.equal(page.requests.some(url => url.includes('private/')), false);
  assert.equal(page.calls[0][1], '/wads/game.wad');
});

test('startup and runtime failures reach the user', async () => {
  const blocked = loader('?iwad=game.wad', { isolated: false });
  assert.match(blocked.element('status').textContent, /COOP and COEP/);
  assert.equal(blocked.mounts.length, 0);
  const fatal = loader('?iwad=freedoom1.wad');
  fatal.Module.onFatalError('bad mod');
  fatal.Module.onExit(-1);
  assert.match(fatal.element('exitReason').textContent, /bad mod/);
  const running = loader('?iwad=freedoom2.wad');
  await running.FS.restore();
  running.element('canvas').dispatchEvent(new Event('webglcontextlost'));
  assert.match(running.element('exitReason').textContent, /graphics context/);
  assert.equal(running.writes.length, 1);
});
