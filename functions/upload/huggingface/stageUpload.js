import { onRequestPost as getUploadUrl } from './getUploadUrl.js';
import { HuggingFaceAPI } from '../../utils/storage/huggingfaceAPI.js';
import { fetchUploadConfig } from '../../utils/sysConfig.js';
import { userAuthCheck, UnauthorizedResponse } from '../../utils/auth/userAuth.js';
import { createResponse } from '../uploadTools.js';

export async function onRequestPost(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const respond = (body, status = 200) => createResponse(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
    if (!await userAuthCheck(env, url, request, 'upload')) return UnauthorizedResponse('Unauthorized');
    try {
        if (Number(request.headers.get('Content-Length')) > 33 * 1024 * 1024) {
            return respond({ error: 'Use getUploadUrl for files larger than 32 MiB' }, 413);
        }
        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || !file.size || file.size > 32 * 1024 * 1024) {
            return respond({ error: 'Expected a nonempty file of at most 32 MiB' }, 400);
        }
        const channelName = url.searchParams.get('channelName');
        const config = await fetchUploadConfig(env);
        const channel = config.huggingface?.channels?.find(item => item.name === channelName);
        if (!channel?.token || !channel.repo) return respond({ error: 'Unknown HuggingFace channel' }, 400);
        const api = new HuggingFaceAPI(channel.token, channel.repo, channel.isPrivate || false);
        const sha256 = await api.sha256(file);
        const sample = new Uint8Array(await file.slice(0, 512).arrayBuffer());
        const metadata = {
            fileName: file.name, fileType: file.type, fileSize: file.size, sha256,
            fileSample: btoa(String.fromCharCode(...sample)), channelName,
            uploadFolder: url.searchParams.get('uploadFolder') || '', uploadNameType: 'origin'
        };
        const headers = new Headers(request.headers);
        headers.set('Content-Type', 'application/json');
        headers.delete('Content-Length');
        const response = await getUploadUrl({ ...context, request: new Request(url, {
            method: 'POST', headers, body: JSON.stringify(metadata)
        }) });
        if (!response.ok) return response;
        const info = await response.json();
        let contentBase64;
        if (info.needsLfs) {
            if (!info.alreadyExists) {
                const action = structuredClone(info.uploadAction);
                if (action.header?.chunk_size) action.href = new URL(action.href).searchParams.get('target');
                await api.uploadToLFS(action, file, sha256);
            }
        } else {
            if (file.size > 1024 * 1024) return respond({ error: 'Regular files must not exceed 1 MiB' }, 413);
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 8192) {
                binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
            }
            contentBase64 = btoa(binary);
        }
        return respond({ success: true, ...metadata, fileName: info.fullId.split('/').at(-1), fileSample: undefined, fullId: info.fullId,
            filePath: info.filePath, contentBase64 });
    } catch (error) {
        if (error.status === 429 || /(?:429|rate limit)/i.test(error.message)) {
            return respond({ error: 'HuggingFace rate limit', retryAfterSeconds: 3600 }, 429);
        }
        return respond({ error: 'Unable to stage file; no commit was requested' }, 502);
    }
}
