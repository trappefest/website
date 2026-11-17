import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('media input serves scoped file ranges and rejects paths outside the upload directory', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'booth-media-test-'));
  const filename = '11111111-1111-1111-1111-111111111111.mp3';
  await writeFile(path.join(dir, filename), '0123456789');
  const program = `import importlib.util,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('media','media-input.py')\nm=importlib.util.module_from_spec(s);s.loader.exec_module(m)\nm.AUDIO=Path(sys.argv[1])\nserver=m.ThreadingHTTPServer(('127.0.0.1',0),m.Handler)\nprint(server.server_port,flush=True)\nserver.serve_forever()`;
  const child = spawn('python3', ['-u', '-c', program, dir], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill('SIGTERM'); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); });
  const [data] = await once(child.stdout, 'data'); const base = `http://127.0.0.1:${Number(data.toString().trim())}`;
  const request = (url, options) => fetch(base + url, options);
  assert.equal((await request('/health')).status, 200);
  const partial = await request('/files/' + filename, { headers: { Range: 'bytes=3-6' } });
  assert.equal(partial.status, 206); assert.equal(partial.headers.get('Content-Range'), 'bytes 3-6/10');
  assert.equal(await partial.text(), '3456');
  assert.equal((await request('/files/' + filename, { method: 'HEAD' })).headers.get('Content-Length'), '10');
  assert.equal((await request('/files/' + filename, { headers: { Range: 'bytes=99-' } })).status, 416);
  assert.equal((await request('/files/not-a-file.mp3')).status, 404);
  assert.equal((await request('/files/%2e%2e%2flineup.json')).status, 404);
  assert.equal((await request('/youtube/not-an-id.m4a')).status, 404);
});
