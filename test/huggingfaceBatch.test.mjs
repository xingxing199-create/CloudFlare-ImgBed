import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { HuggingFaceAPI } from '../functions/utils/storage/huggingfaceAPI.js';

function descriptor(name) {
    return { fullId: `assets/${name}`, filePath: `assets/12345678-1234-1234-1234-123456789abc_${name}`,
        fileName: name, fileType: 'image/png', fileSize: 10, sha256: 'a'.repeat(64) };
}

async function fixture(options = {}) {
    const db = memoryDatabase();
    const remote = new Map();
    const stats = { commits: 0, indexes: 0 };
    const calls = [];
    const config = { huggingface: { channels: [{ name: 'test', token: 'test-token', repo: 'owner/assets', isPrivate: true }] } };
    class Api {
        async commitFiles(files, message, parent) {
            stats.commits++;
            assert.equal(parent, 'b'.repeat(40));
            if (options.rateLimit) throw Object.assign(new Error('limited'), { status: 429, retryAfterSeconds: 127 });
            for (const file of files) {
                const record = { path: file.filePath, size: file.fileSize, lfs: { oid: file.sha256 } };
                if (file.contentBase64 !== undefined) {
                    const bytes = Buffer.from(file.contentBase64, 'base64');
                    record.oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
                    delete record.lfs;
                }
                remote.set(file.filePath, record);
            }
            if (options.loseResponse && stats.commits === 1) throw new Error('response lost');
            return { commitOid: 'c'.repeat(40) };
        }
    }
    const route = await loadFunction('functions/upload/huggingface/commitBatch.js', {
        HuggingFaceAPI: Api, fetchUploadConfig: async () => config, getDatabase: () => db,
        userAuthCheck: async () => !options.unauthorized,
        UnauthorizedResponse: () => new Response('Unauthorized', { status: 401 }),
        resolveUploadExpiry: async () => ({ expiresAt: null }),
        batchAddFilesToIndex: async () => { stats.indexes++; return { success: !options.failIndex || stats.indexes > 1 }; },
        purgeRandomFileListCache: async () => {}, purgePublicFileListCache: async () => {},
        createResponse: (body, settings) => new Response(body, settings),
        sanitizeUploadFolder: path => path.replace(/\.\.|[?#\\]/g, '_'),
        checkUploadFormat: () => options.blockFormat ? new Response('blocked') : null,
        getUploadIp: () => '', isBlockedUploadIp: async () => false, moderateContent: async () => 'None'
    }, {
        fetch: async (url, settings) => {
            calls.push(url);
            if (url.endsWith('/revision/main')) return Response.json({ sha: 'b'.repeat(40) });
            if (url.endsWith('/paths-info/main')) {
                const paths = settings.body.getAll('paths');
                return Response.json(paths.flatMap(path => remote.has(path) ? [remote.get(path)] : []));
            }
            throw new Error('Unexpected network request');
        }
    });
    const body = { requestId: 'batch-test-12345678', channelName: 'test', files: [descriptor('one.png'), descriptor('two.png')] };
    const call = (value = body) => route.onRequestPost({ env: {}, request: new Request('https://img.example/upload/huggingface/commitBatch', {
        method: 'POST', body: JSON.stringify(value)
    }) });
    return { db, stats, body, call, calls };
}

test('one batch creates one commit and registers every file; replay does not commit again', async () => {
    const setup = await fixture();
    const first = await setup.call();
    assert.equal(first.status, 200);
    assert.equal((await first.json()).files.length, 2);
    assert.equal(setup.stats.commits, 1);
    for (const file of setup.body.files) assert.equal((await setup.db.getWithMetadata(file.fullId)).metadata.HfFilePath, file.filePath);
    assert.equal((await setup.call()).status, 200);
    assert.equal(setup.stats.commits, 1);
    assert.equal((await setup.call({ ...setup.body, files: [descriptor('three.png')] })).status, 409);
});

test('lost commit response is recovered by checking remote paths without another commit', async () => {
    const setup = await fixture({ loseResponse: true });
    assert.equal((await setup.call()).status, 503);
    assert.equal((await setup.call()).status, 200);
    assert.equal(setup.stats.commits, 1);
});

test('partial metadata write and index failure resume without another commit', async () => {
    const setup = await fixture({ failIndex: true });
    const put = setup.db.put.bind(setup.db);
    let failed = false;
    setup.db.put = async (...args) => {
        if (args[0] === 'assets/two.png' && !failed) { failed = true; throw new Error('database failed'); }
        return put(...args);
    };
    assert.equal((await setup.call()).status, 503);
    const first = await setup.db.getWithMetadata('assets/one.png');
    first.metadata.Tags = ['retained'];
    await put('assets/one.png', '', { metadata: first.metadata });
    assert.equal((await setup.call()).status, 503);
    assert.equal((await setup.call()).status, 200);
    assert.equal(setup.stats.commits, 1);
    assert.deepEqual((await setup.db.getWithMetadata('assets/one.png')).metadata.Tags, ['retained']);
});

test('auth, path, size, duplicate and format checks prevent remote commits', async () => {
    assert.equal((await (await fixture({ unauthorized: true })).call()).status, 401);
    assert.equal((await (await fixture({ blockFormat: true })).call()).status, 400);
    const setup = await fixture();
    for (const files of [[], Array.from({ length: 51 }, (_, index) => descriptor(`${index}.png`)),
        [descriptor('one.png'), descriptor('one.png')], [{ ...descriptor('one.png'), fullId: '../one.png' }],
        [{ ...descriptor('one.png'), fileSize: -1 }], [{ ...descriptor('one.png'), filePath: 'config.json' }]]) {
        assert.equal((await setup.call({ ...setup.body, files })).status, 400);
    }
    assert.equal((await setup.call({ ...setup.body, channelName: 'missing' })).status, 400);
    assert.equal(setup.stats.commits, 0);
});

test('50 files use one commit and bounded registration pages, including lost responses', async () => {
    const setup = await fixture({ loseResponse: true, failIndex: true });
    const body = { ...setup.body, files: Array.from({ length: 50 }, (_, index) => descriptor(`batch-${index}.png`)) };
    let operations = 0;
    for (const name of ['get', 'getWithMetadata', 'put']) {
        const original = setup.db[name].bind(setup.db);
        setup.db[name] = async (...args) => { operations++; return original(...args); };
    }
    let completed;
    let failed = 0;
    for (let attempt = 0; attempt < 40; attempt++) {
        operations = 0;
        const response = await setup.call(body);
        assert.ok(operations < 35, `too many database operations: ${operations}`);
        if (response.status === 503) { failed++; continue; }
        const result = await response.json();
        assert.equal(result.requestId, body.requestId);
        if (!result.pending) { completed = result; break; }
        assert.equal(response.status, 202);
        assert.equal(result.files, undefined);
    }
    assert.equal(failed, 2);
    assert.equal(completed.files.length, 50);
    assert.equal(setup.stats.commits, 1);
    for (const file of body.files) assert.equal((await setup.db.getWithMetadata(file.fullId)).metadata.HfFilePath, file.filePath);
    assert.equal((await setup.call(body)).status, 200);
    assert.equal(setup.stats.commits, 1);
    assert.equal((await setup.call({ ...body, files: body.files.slice(1) })).status, 409);
});

test('a conflict in the last preflight page prevents the entire large commit', async () => {
    const setup = await fixture();
    const body = { ...setup.body, files: Array.from({ length: 50 }, (_, index) => descriptor(`batch-${index}.png`)) };
    await setup.db.put(body.files[49].fullId, '', { metadata: { TimeStamp: 1, HfBatchId: 'another-batch' } });
    for (let page = 0; page < 9; page++) assert.equal((await setup.call(body)).status, 202);
    assert.equal((await setup.call(body)).status, 409);
    assert.equal(setup.stats.commits, 0);
});

test('rate limits preserve batch state and return an explicit cooldown', async () => {
    const setup = await fixture({ rateLimit: true });
    const response = await setup.call();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '127');
    assert.equal(setup.stats.indexes, 0);
});

test('regular files verify content hash and recover using Git blob identity', async () => {
    const setup = await fixture({ loseResponse: true });
    const bytes = Buffer.from('hello');
    const file = { ...descriptor('info.txt'), fileSize: bytes.length, contentBase64: bytes.toString('base64'),
        sha256: createHash('sha256').update(bytes).digest('hex') };
    const body = { ...setup.body, files: [file] };
    assert.equal((await setup.call({ ...body, files: [{ ...file, sha256: 'd'.repeat(64) }] })).status, 400);
    assert.equal((await setup.call(body)).status, 503);
    assert.equal((await setup.call(body)).status, 200);
    assert.equal(setup.stats.commits, 1);
});

test('commitFiles sends all operations in one NDJSON request', async context => {
    const calls = [];
    context.mock.method(globalThis, 'fetch', async (url, settings) => {
        calls.push({ url, settings });
        return Response.json({ commitOid: 'result' });
    });
    const api = new HuggingFaceAPI('secret', 'owner/repo');
    await api.commitFiles([descriptor('one.png'), { ...descriptor('two.txt'), contentBase64: 'aGk=' }], 'batch', 'parent');
    assert.equal(calls.length, 1);
    const operations = calls[0].settings.body.split('\n').map(line => JSON.parse(line));
    assert.equal(operations[0].value.parentCommit, 'parent');
    assert.deepEqual(operations.map(operation => operation.key), ['header', 'lfsFile', 'file']);
});

test('storage quota errors identify the phase without exposing provider details', async () => {
    const setup = await fixture();
    setup.db.put = async () => { throw new Error('KV PUT failed: 429 Too many writes for today. secret-token'); };
    const response = await setup.call();
    assert.equal(response.status, 503);
    const result = await response.json();
    assert.equal(result.code, 'STORAGE_QUOTA');
    assert.equal(result.phase, 'initializing');
    assert.equal(result.diagnostic, 'KV PUT failed: 429');
    assert.ok(!JSON.stringify(result).includes('secret-token'));
    assert.equal(setup.stats.commits, 0);
});

test('stageUpload uploads object data without issuing any commit', async () => {
    const calls = [];
    const bytes = Buffer.from('test image');
    class Api {
        async sha256(file) { return createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex'); }
        async uploadToLFS(action, file) { calls.push({ action, bytes: Buffer.from(await file.arrayBuffer()) }); }
    }
    const route = await loadFunction('functions/upload/huggingface/stageUpload.js', {
        onRequestPost: async context => {
            const metadata = await context.request.json();
            assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex'));
            return Response.json({ needsLfs: true, fullId: 'assets/test.png', filePath: 'assets/id_test.png',
                uploadAction: { href: 'https://s3.example/put' } });
        },
        HuggingFaceAPI: Api, fetchUploadConfig: async () => ({ huggingface: { channels: [{ name: 'test', token: 'token', repo: 'owner/repo' }] } }),
        userAuthCheck: async () => true, createResponse: (body, options) => new Response(body, options)
    });
    const form = new FormData();
    form.append('file', new File([bytes], 'original name.png', { type: 'image/png' }));
    const response = await route.onRequestPost({ env: {}, request: new Request('https://img.example/upload/huggingface/stageUpload?channelName=test', {
        method: 'POST', body: form
    }) });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].bytes, bytes);
    const result = await response.json();
    assert.equal(result.fullId, 'assets/test.png');
    assert.equal(result.fileName, 'test.png');
});
