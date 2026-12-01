import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { D1Database } from '../functions/utils/d1Database.js';

test('D1 pending operations use one ordered query and preserve continuation boundaries', async () => {
    const calls = [];
    const rows = Array.from({ length: 31 }, (_, index) => ({
        id: `operation_${String(index).padStart(4, '0')}`, type: 'add', timestamp: index, data: '{"fileId":"test"}'
    }));
    const db = new D1Database({ prepare(sql) {
        return { bind(...params) { calls.push({ sql, params }); return this; }, async all() { return { results: rows }; } };
    } });
    const result = await db.getPendingIndexOperations('operation_0000', 30);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /WHERE id > \? ORDER BY id LIMIT \?/);
    assert.deepEqual(calls[0].params, ['operation_0000', 31]);
    assert.equal(result.operations.length, 30);
    assert.equal(result.isAll, false);
    assert.deepEqual(result.operations[0].data, { fileId: 'test' });
    rows.pop();
    assert.equal((await db.getPendingIndexOperations(null, 30)).isAll, true);
});

test('D1 cleanup deletes only selected operations and stays below the parameter limit', async () => {
    const calls = [];
    const db = new D1Database({ prepare(sql) {
        return { bind(...params) { calls.push({ sql, params }); return this; }, async run() { return { success: true }; } };
    } });
    const identifiers = Array.from({ length: 181 }, (_, index) => `operation_${index}`);
    await db.deleteIndexOperations(identifiers);
    assert.deepEqual(calls.map(call => call.params.length), [90, 90, 1]);
    assert.deepEqual(calls.flatMap(call => call.params), identifiers);
    assert.ok(calls.every(call => call.sql.startsWith('DELETE FROM index_operations WHERE id IN (')));
    await db.deleteIndexOperations([]);
    assert.equal(calls.length, 3);
});

test('listing 9252 files with 30 pending operations stays within the free D1 query budget', async () => {
    const db = memoryDatabase();
    const files = Array.from({ length: 9252 }, (_, index) => ({
        id: `files/${index}.png`, metadata: { TimeStamp: index + 1, FileName: `${index}.png`, Directory: 'files/',
            ChannelName: 'test', FileSize: '0.01', ListType: 'None', Label: 'None' }
    }));
    const chunkCount = Math.ceil(files.length / 500);
    await db.put('manage@index@meta', JSON.stringify({ chunkCount, totalCount: files.length }));
    for (let index = 0; index < chunkCount; index++) {
        await db.put(`manage@index_${index}`, JSON.stringify(files.slice(index * 500, (index + 1) * 500)));
    }
    let queries = 0;
    for (const method of ['get', 'put', 'getWithMetadata', 'list', 'delete']) {
        const original = db[method].bind(db);
        db[method] = async (...args) => { queries++; return original(...args); };
    }
    const operations = files.slice(0, 30).map((file, index) => ({ id: `operation_${index}`, type: 'add',
        timestamp: 10000 + index, data: { fileId: file.id, metadata: { ...file.metadata, Tags: ['updated'] } } }));
    db.getPendingIndexOperations = async () => { queries++; return { operations, isAll: true }; };
    let deleted;
    db.deleteIndexOperations = async identifiers => { queries++; deleted = identifiers; };
    const route = await loadFunction('functions/utils/indexManager.js', {
        getDatabase: () => db, checkDatabaseConfig: () => ({ usingD1: true })
    });
    const context = { env: {}, request: new Request('https://img.example/api/manage/list'),
        waitUntil() { assert.fail('Valid index must not need rebuilding'); } };
    const result = await route.readIndex(context, { count: 50, includeSubdirFiles: true });
    assert.equal(result.success, true);
    assert.equal(deleted.length, 30);
    assert.equal(queries, 42);
    const updated = JSON.parse(await db.get('manage@index_0'));
    assert.ok(updated.some(file => file.metadata.Tags?.includes('updated')));
});
