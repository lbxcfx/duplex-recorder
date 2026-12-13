/**
 * M7 静态文件服务单测：挂载匹配 / 越界防护 / MIME / HEAD / 与 API 共存。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { StaticFileService } from '../../src/server/api/static.js';
import { createApiServer } from '../../src/server/api/server.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';

const silentLogger = { error: () => {} };
const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '../../..');

/** 建临时目录树。 */
async function withTree(fn) {
  const root = await mkdtemp(join(tmpdir(), 'static-test-'));
  try {
    await mkdir(join(root, 'site'), { recursive: true });
    await writeFile(join(root, 'site', 'index.html'), '<h1>hi</h1>');
    await writeFile(join(root, 'site', 'app.js'), 'export const x = 1;');
    await writeFile(join(root, 'secret.txt'), 'SECRET');
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withStaticServer(mounts, fn) {
  const api = createApiServer({
    orchestrator: new SessionOrchestrator({ clock: new FakeClock(0) }),
    uploads: new ChunkUploadService({ store: new InMemoryObjectStore() }),
    logger: silentLogger,
    staticFiles: new StaticFileService(mounts),
  });
  const { url } = await api.listen(0, '127.0.0.1');
  try {
    await fn(url);
  } finally {
    await api.close();
  }
}

test('静态：根路径返回 index.html，MIME 正确', async () => {
  await withTree(async (root) => {
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      const r = await fetch(url + '/');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /text\/html/);
      assert.equal(await r.text(), '<h1>hi</h1>');

      const js = await fetch(url + '/app.js');
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /text\/javascript/);
    });
  });
});

test('静态：.. 越界与编码越界一律拒绝，不泄露挂载外文件', async () => {
  await withTree(async (root) => {
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      // fetch 会规范化 /../，用原始 socket 请求测试编码路径
      for (const p of ['/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt', '/..%2fsecret.txt']) {
        const r = await fetch(url + p, { redirect: 'manual' });
        assert.ok([400, 403, 404].includes(r.status), `${p} → ${r.status}`);
        const text = await r.text();
        assert.ok(!text.includes('SECRET'), `${p} 泄露了挂载外文件`);
      }
      // 空字节
      const nul = await fetch(url + '/%00');
      assert.equal(nul.status, 400);
    });
  });
});

test('静态：HEAD 返回头不返回体；POST 静态路径 → 405/404', async () => {
  await withTree(async (root) => {
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      const h = await fetch(url + '/app.js', { method: 'HEAD' });
      assert.equal(h.status, 200);
      assert.equal(h.headers.get('content-length'), String('export const x = 1;'.length));
      assert.equal((await h.text()).length, 0);

      const p = await fetch(url + '/app.js', { method: 'POST' });
      assert.ok([404, 405].includes(p.status));
    });
  });
});

test('静态：符号链接逃逸 → 403', async (t) => {
  await withTree(async (root) => {
    try {
      await symlink(join(root, 'secret.txt'), join(root, 'site', 'leak.txt'));
    } catch {
      t.skip('平台不支持创建符号链接');
      return;
    }
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      const r = await fetch(url + '/leak.txt');
      assert.equal(r.status, 403);
      assert.ok(!(await r.text()).includes('SECRET'));
    });
  });
});

test('静态与 API 共存：API 优先，未知 API 路径仍 404', async () => {
  await withTree(async (root) => {
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      const health = await fetch(url + '/health');
      assert.equal(health.status, 200);
      assert.equal((await health.json()).status, 'ok');

      const missing = await fetch(url + '/api/nope');
      assert.equal(missing.status, 404);
    });
  });
});

test('真实工程挂载：页面 / 客户端模块 / 契约常量均可加载', async () => {
  await withStaticServer([
    { prefix: '/src/client', root: join(PROJECT_ROOT, 'src/client') },
    { prefix: '/contracts', root: join(PROJECT_ROOT, 'contracts') },
    { prefix: '', root: join(PROJECT_ROOT, 'public') },
  ], async (url) => {
    const page = await fetch(url + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /全双工/);

    for (const p of [
      '/app.js',
      '/src/client/ui/flow.js',
      '/src/client/capture/capture.js',
      '/src/client/capture/worklet.js',
      '/src/client/chunker/uploader.js',
      '/contracts/index.js',
      '/contracts/constants.json',
    ]) {
      const r = await fetch(url + p);
      assert.equal(r.status, 200, `${p} 应可加载`);
    }
    // 服务端源码不得暴露
    const srv = await fetch(url + '/src/server/api/server.js');
    assert.equal(srv.status, 404);
    const data = await fetch(url + '/data/x');
    assert.equal(data.status, 404);
  });
});
test('静态缓存：private,no-cache + ETag，未变时 304；带版本号的 vendor 库长期缓存', async () => {
  await withTree(async (root) => {
    await mkdir(join(root, 'site', 'vendor'), { recursive: true });
    await writeFile(join(root, 'site', 'vendor', 'lib-1.2.3.umd.js'), 'x');
    await withStaticServer([{ prefix: '', root: join(root, 'site') }], async (url) => {
      const r = await fetch(url + '/app.js');
      assert.equal(r.headers.get('cache-control'), 'private, no-cache', 'private：防止 CDN 改写为长缓存');
      const etag = r.headers.get('etag');
      assert.ok(etag);
      await r.text();
      const again = await fetch(url + '/app.js', { headers: { 'If-None-Match': etag } });
      assert.equal(again.status, 304);
      await writeFile(join(root, 'site', 'app.js'), 'export const x = 22;');   // 内容变化 → ETag 变化
      const changed = await fetch(url + '/app.js', { headers: { 'If-None-Match': etag } });
      assert.equal(changed.status, 200);
      assert.equal(await changed.text(), 'export const x = 22;');
      const v = await fetch(url + '/vendor/lib-1.2.3.umd.js');
      assert.equal(v.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    });
  });
});
