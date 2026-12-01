import { HuggingFaceAPI } from '../../utils/storage/huggingfaceAPI.js';
import { fetchUploadConfig } from '../../utils/sysConfig.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { resolveFileType } from '../../utils/mimeTypes.js';
import { userAuthCheck, UnauthorizedResponse } from '../../utils/auth/userAuth.js';
import { resolveUploadExpiry } from '../../utils/fileExpiryService.js';
import { batchAddFilesToIndex } from '../../utils/indexManager.js';
import { purgeRandomFileListCache, purgePublicFileListCache } from '../../utils/purgeCache.js';
import { createResponse, sanitizeUploadFolder, checkUploadFormat, getUploadIp, isBlockedUploadIp, moderateContent } from '../uploadTools.js';

const MAX_FILES = 50;
const REGISTER_PAGE_SIZE = 5;
const MAX_BODY = 3 * 1024 * 1024;
const encoder = new TextEncoder();

async function digest(value, algorithm = 'SHA-256') {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    return Array.from(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function reply(body, status = 200) {
    return createResponse(JSON.stringify(body), { status, headers: {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        ...(status === 429 ? { 'Retry-After': String(body.retryAfterSeconds) } : {})
    } });
}

function validPath(path) {
    return typeof path === 'string' && path.length > 0 && encoder.encode(path).length <= 500 &&
        !/[\x00-\x1f\x7f]/.test(path) && !path.startsWith('manage@') && sanitizeUploadFolder(path) === path;
}

async function validateFiles(files, config) {
    if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw new Error('Expected 1–50 files');
    const identifiers = new Set();
    const paths = new Set();
    let regularBytes = 0;
    const normalized = [];
    for (const file of files) {
        if (!file || !validPath(file.fullId) || !validPath(file.filePath) || identifiers.has(file.fullId) || paths.has(file.filePath) ||
            !Number.isSafeInteger(file.fileSize) || file.fileSize <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256) ||
            typeof file.fileName !== 'string' || file.fileName !== file.fullId.split('/').at(-1)) {
            throw new Error('Invalid file descriptor or duplicate path');
        }
        const directory = file.fullId.slice(0, file.fullId.lastIndexOf('/') + 1);
        const remoteName = file.filePath.slice(directory.length);
        if (!file.filePath.startsWith(directory) || !/^[a-f0-9-]{36}_/.test(remoteName) || remoteName.slice(37) !== file.fileName) {
            throw new Error('filePath must be the path returned by getUploadUrl or stageUpload');
        }
        if (checkUploadFormat(file.fileName, config)) throw new Error('File format is not allowed');
        identifiers.add(file.fullId);
        paths.add(file.filePath);
        const descriptor = { fullId: file.fullId, filePath: file.filePath, fileName: file.fileName,
            fileType: resolveFileType(file.fileName, file.fileType), fileSize: file.fileSize, sha256: file.sha256 };
        if (file.contentBase64 !== undefined) {
            if (typeof file.contentBase64 !== 'string' || file.contentBase64.length > 1400000 ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.contentBase64)) {
                throw new Error('Invalid regular file content');
            }
            const bytes = Uint8Array.from(atob(file.contentBase64), char => char.charCodeAt(0));
            regularBytes += bytes.length;
            if (bytes.length !== file.fileSize || bytes.length > 1024 * 1024 || regularBytes > 2 * 1024 * 1024 ||
                await digest(bytes) !== file.sha256) throw new Error('Regular file size or hash mismatch');
            descriptor.contentBase64 = file.contentBase64;
        }
        normalized.push(descriptor);
    }
    return normalized;
}

async function hubJson(channel, suffix, options = {}) {
    const response = await fetch(`https://huggingface.co/api/datasets/${channel.repo}${suffix}`, {
        ...options, headers: { Authorization: `Bearer ${channel.token}`,
            'Content-Type': options.body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json' }
    });
    if (!response.ok) {
        const error = new Error('HuggingFace request failed');
        error.status = response.status;
        error.retryAfterSeconds = Number(response.headers.get('Retry-After')) || 3600;
        throw error;
    }
    return response.json();
}

async function filesCommitted(channel, files) {
    const records = await hubJson(channel, '/paths-info/main', {
        method: 'POST', body: new URLSearchParams(files.map(file => ['paths', file.filePath]))
    });
    for (const file of files) {
        const record = records.find(item => item.path === file.filePath && item.size === file.fileSize);
        if (!record) return false;
        if (file.contentBase64 === undefined) {
            if (record.lfs?.oid !== file.sha256) return false;
        } else {
            const bytes = Uint8Array.from(atob(file.contentBase64), char => char.charCodeAt(0));
            const header = encoder.encode(`blob ${bytes.length}\0`);
            const blob = new Uint8Array(header.length + bytes.length);
            blob.set(header);
            blob.set(bytes, header.length);
            if (record.oid !== await digest(blob, 'SHA-1')) return false;
        }
    }
    return true;
}

export async function onRequestGet(context) {
    if (!await userAuthCheck(context.env, new URL(context.request.url), context.request, 'upload')) return UnauthorizedResponse('Unauthorized');
    return reply({ success: true, protocol: 'huggingface-batch-v2', maxFiles: MAX_FILES,
        registerPageSize: REGISTER_PAGE_SIZE, stageMaxBytes: 32 * 1024 * 1024,
        storageBackend: context.env.img_url && typeof context.env.img_url.get === 'function' ? 'kv' : context.env.img_d1 ? 'd1' : 'unknown' });
}

export async function onRequestPost(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    context.url = url;
    if (!await userAuthCheck(env, url, request, 'upload')) return UnauthorizedResponse('Unauthorized');
    if (await isBlockedUploadIp(env, getUploadIp(request))) return reply({ error: 'IP blocked' }, 403);
    let body;
    let files;
    let config;
    try {
        if (Number(request.headers.get('Content-Length')) > MAX_BODY) return reply({ error: 'Request too large' }, 413);
        const raw = await request.text();
        if (encoder.encode(raw).length > MAX_BODY) return reply({ error: 'Request too large' }, 413);
        body = JSON.parse(raw);
        if (!body || typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(body.requestId)) throw new Error('Invalid requestId');
        config = await fetchUploadConfig(env);
        files = await validateFiles(body.files, config);
    } catch (error) {
        return reply({ error: 'Invalid batch request', code: 'INVALID_REQUEST' }, 400);
    }
    const channel = config.huggingface?.channels?.find(item => item.name === body.channelName);
    if (!channel?.token || !channel.repo) return reply({ error: 'Unknown HuggingFace channel' }, 400);
    const expiry = await resolveUploadExpiry(context);
    if (expiry.error) return reply({ error: expiry.error }, 400);
    const db = getDatabase(env);
    const key = 'manage@hfBatch@' + await digest(`${channel.repo}:${channel.name}:${body.requestId}`);
    const fingerprint = await digest(JSON.stringify({ files, expire: url.searchParams.get('expire') }));
    let phase = 'loading';
    try {
        const saved = await db.get(key);
        let state = saved ? JSON.parse(saved) : null;
        if (state && state.fingerprint !== fingerprint) return reply({ error: 'requestId already used for a different batch' }, 409);
        const resultSaved = state && await db.get(key + '@result');
        if (resultSaved) return reply(JSON.parse(resultSaved));
        const commitSaved = state && await db.get(key + '@commit');
        if (commitSaved) state = { ...state, ...JSON.parse(commitSaved) };
        const paged = files.length > REGISTER_PAGE_SIZE;
        const pendingReply = phase => reply({ success: true, pending: true, requestId: body.requestId,
            phase, retryAfterSeconds: 1, commitId: state?.commitId }, 202);
        let checkFiles = files;
        let checkKey;
        if (paged) {
            checkFiles = [];
            if (!state?.committed) {
                for (let offset = 0; offset < files.length; offset += REGISTER_PAGE_SIZE) {
                    const marker = key + '@checked@' + offset;
                    if (!await db.get(marker)) {
                        checkFiles = files.slice(offset, offset + REGISTER_PAGE_SIZE);
                        checkKey = marker;
                        break;
                    }
                }
            }
        }
        const registered = new Map();
        phase = 'checking';
        for (const file of checkFiles) {
            const existing = await db.getWithMetadata(file.fullId);
            if (existing?.metadata?.TimeStamp && (existing.metadata.HfBatchId !== body.requestId ||
                existing.metadata.ChannelName !== channel.name || existing.metadata.HfFilePath !== file.filePath)) {
                return reply({ error: 'A file ID already exists; choose another upload folder or name' }, 409);
            }
            if (existing?.metadata?.HfBatchId === body.requestId) registered.set(file.fullId, existing.metadata);
        }
        if (!state) {
            phase = 'initializing';
            const head = await hubJson(channel, '/revision/main');
            if (!/^[a-f0-9]{40}$/.test(head.sha)) throw new Error('Missing repository revision');
            state = { fingerprint, parentCommit: head.sha, timestamp: Date.now(), expiresAt: expiry.expiresAt };
            await db.put(key, JSON.stringify(state));
        }
        if (checkKey) {
            await db.put(checkKey, 'true');
            return pendingReply('checking');
        }
        if (!state.committed) {
            phase = 'committing';
            if (!await filesCommitted(channel, files)) {
                const api = new HuggingFaceAPI(channel.token, channel.repo, channel.isPrivate || false);
                try {
                    const committed = await api.commitFiles(files, `Upload batch ${body.requestId}`, state.parentCommit);
                    state.commitId = committed.commitOid;
                } catch (error) {
                    if (error.status !== 409 && error.status !== 412) throw error;
                    if (!await filesCommitted(channel, files)) {
                        const head = await hubJson(channel, '/revision/main');
                        state.parentCommit = head.sha;
                        await db.put(key, JSON.stringify(state));
                        return reply({ error: 'Repository changed; retry the same batch', code: 'RETRY_BATCH' }, 409);
                    }
                }
            }
            state.committed = true;
            await db.put(key + '@commit', JSON.stringify({ committed: true, commitId: state.commitId }));
            if (paged) return pendingReply('registering');
        }
        let registerFiles = files;
        phase = 'registering';
        let registerKey;
        if (paged) {
            registerFiles = [];
            for (let offset = 0; offset < files.length; offset += REGISTER_PAGE_SIZE) {
                const marker = key + '@registered@' + offset;
                if (!await db.get(marker)) {
                    registerFiles = files.slice(offset, offset + REGISTER_PAGE_SIZE);
                    registerKey = marker;
                    break;
                }
            }
            for (const file of registerFiles) {
                const existing = await db.getWithMetadata(file.fullId);
                if (existing?.metadata?.TimeStamp && (existing.metadata.HfBatchId !== body.requestId ||
                    existing.metadata.ChannelName !== channel.name || existing.metadata.HfFilePath !== file.filePath)) {
                    return reply({ error: 'A file ID already exists; choose another upload folder or name' }, 409);
                }
                if (existing?.metadata?.HfBatchId === body.requestId) registered.set(file.fullId, existing.metadata);
            }
        }
        const indexed = [];
        for (const file of registerFiles) {
            if (registered.has(file.fullId)) {
                indexed.push({ fileId: file.fullId, metadata: registered.get(file.fullId) });
                continue;
            }
            const directory = file.fullId.slice(0, file.fullId.lastIndexOf('/') + 1);
            const metadata = {
                FileName: file.fileName, FileType: file.fileType, FileSize: (file.fileSize / 1024 / 1024).toFixed(2),
                FileSizeBytes: file.fileSize, Channel: 'HuggingFace', ChannelName: channel.name,
                HfFilePath: file.filePath, HfBatchId: body.requestId, TimeStamp: state.timestamp,
                Directory: directory, UploadIP: getUploadIp(request) || '', UploadAddress: '',
                Label: 'None', ListType: 'None', Tags: []
            };
            if (state.expiresAt) metadata.ExpiresAt = state.expiresAt;
            if (!channel.isPrivate) {
                const path = file.filePath.split('/').map(segment => encodeURIComponent(segment)).join('/');
                metadata.Label = await moderateContent(env, `https://huggingface.co/datasets/${channel.repo}/resolve/main/${path}`);
            }
            await db.put(file.fullId, '', { metadata });
            indexed.push({ fileId: file.fullId, metadata });
        }
        if (indexed.length) {
            phase = 'indexing';
            const indexResult = await batchAddFilesToIndex(context, indexed);
            if (!indexResult.success) throw new Error('Index update failed');
            const directories = [...new Set(['', ...registerFiles.map(file => file.fullId.slice(0, Math.max(0, file.fullId.lastIndexOf('/'))))])];
            await purgeRandomFileListCache(url.origin, ...directories);
            await purgePublicFileListCache(url.origin, ...directories);
        }
        if (registerKey) {
            await db.put(registerKey, 'true');
            return pendingReply('registering');
        }
        state.result = { success: true, requestId: body.requestId, commitId: state.commitId, expiresAt: state.expiresAt || undefined,
            files: files.map(file => ({ fullId: file.fullId, src: '/file/' + file.fullId.split('/').map(segment => encodeURIComponent(segment)).join('/') })) };
        await db.put(key + '@result', JSON.stringify(state.result));
        return reply(state.result);
    } catch (error) {
        if (error.status === 429) return reply({ error: 'HuggingFace rate limit', code: 'RATE_LIMIT', retryAfterSeconds: error.retryAfterSeconds || 3600 }, 429);
        const message = String(error.message || '');
        const code = /(?:daily|quota|limit exceeded|too many writes)/i.test(message) ? 'STORAGE_QUOTA' :
            /too many (?:subrequests|api requests)/i.test(message) ? 'REQUEST_LIMIT' : 'RETRY_BATCH';
        const diagnostic = /KV (?:GET|PUT|GETWITHMETADATA|LIST|DELETE) failed: \d+/i.exec(message)?.[0];
        const storageBackend = env.img_url && typeof env.img_url.get === 'function' ? 'kv' : env.img_d1 ? 'd1' : 'unknown';
        const quotaOperation = /(?:\bput\b|write)/i.test(message) ? 'write' : /(?:\bget\b|read)/i.test(message) ? 'read' : 'unknown';
        return reply({ error: 'Batch incomplete; retry with the same requestId and files', code, phase,
            diagnostic, storageBackend, quotaOperation, dailyLimit: /(?:daily|today|per day|for the day)/i.test(message),
            upstreamStatus: Number.isInteger(error.status) ? error.status : undefined }, 503);
    }
}
