# HuggingFace 批量上传

新增三个接口，不改变 `/upload` 和 `commitUpload`。使用现有带 `upload` 权限的 Bearer token。

1. `GET /upload/huggingface/commitBatch` 返回协议 `huggingface-batch-v2`、`maxFiles=50`、`registerPageSize=5` 和 `stageMaxBytes`。客户端先探测能力。
2. 小文件用 `POST /upload/huggingface/stageUpload?channelName=...&uploadFolder=...`，multipart 字段为 `file`；最多 32 MiB，以保留请求解析及哈希计算的内存余量。该接口上传对象但不创建 commit，返回文件描述符。大文件使用现有 `getUploadUrl` 和分片上传，保留返回的 `fullId`、`filePath` 和文件信息，同样不调用 `commitUpload`。描述符的 `fileName` 使用返回 `fullId` 的最后一段，兼容文件名规范化及重名编号。
3. `POST /upload/huggingface/commitBatch`，JSON 为 `{ "requestId": "客户端生成的唯一ID至少16字符", "channelName": "渠道名称", "files": [文件描述符] }`。描述符需要 `fullId`、`filePath`、`fileName`、`fileType`、`fileSize`、`sha256`，非 LFS 小文件另有 `contentBase64`。成功时返回每个文件的 `src`。

每批最多 50 个文件，共用一次 HuggingFace commit。超过 5 个文件时，预检查与 metadata/索引登记分别以每页 5 个文件推进，每次 HTTP 请求只执行一页或一次 commit，避免单个请求积累过多数据库、内容审查及缓存操作。每页状态持久保存，重新提交原批次会接着执行。二进制内容不放进最终请求，单个大文件不受提交接口 3 MiB 请求体限制。普通非 LFS 文件单个最多 1 MiB，每批合计最多 2 MiB，因此这类文件可能不足 50 个即满。空文件不支持。文件 ID 已存在时返回 409，不覆盖已有资源。

最终使用一次 HuggingFace NDJSON commit 请求，含多个 `file` / `lfsFile` 操作；逐文件写入图床 metadata，使用批量索引操作登记，链接保持 `/file/...` 格式。保留上传鉴权、文件类型限制、IP 封禁、内容审查和有效期配置。此接口不执行自动 AI 标签；需要时可以在图床后台手动触发。

## 重试约定

客户端必须把已暂存描述符和待提交批次持久保存；同一批失败时复用原 `requestId` 和完全相同的描述符，不退回逐文件 commit。429 按 `retryAfterSeconds` 等待。409 的 `RETRY_BATCH` 表示仓库头发生改变，可重试原批次；其他 409 需要处理文件冲突。

HTTP 202、`pending=true` 表示尚在预检查或登记，客户端按 `retryAfterSeconds` 等待并再次 POST 完全相同的批次。不得将 202 当作全部上传成功；只有最终 200 返回完整 `files` 后才能发布数据库别名。已存在的单页小批次请求仍返回最终结果。迁移脚本优先将小于 32 MiB 的文件组成 50 个一批；32 MiB 及以上文件直传后单独提交，也使用相同的断点恢复机制。

图床将批次状态保存在 `manage@hfBatch@...`，不会出现在普通文件列表。记录已提交状态后，数据库或索引失败仅补写剩余步骤；提交响应丢失时通过 HuggingFace 文件路径、大小和对象哈希核对远端状态。提交附带父提交约束，减少重试期间的重复提交。

只运行一个提交队列。KV 存储是最终一致性的，本实现不承诺跨区域同时提交同一个 requestId 时的严格 exactly-once；不要把同一批同时发给多个请求。元数据状态暂不自动清理，以保留迁移后的重试依据。

## 部署与测试

提交到 Pages 关联的生产分支后由 Pages 自动构建部署。部署前客户端继续使用原接口。部署后先探测能力，再用一小批文件验证下载内容后切换迁移。

```sh
npm run test:huggingface-batch
node --import ./deploy/server/register.mjs test/smoke/serverImports.mjs
```

测试覆盖 50 文件单 commit、分页数据库操作数量上限、最后一页冲突阻止提交、响应丢失恢复、数据库和索引中断恢复、同一 requestId 不同内容冲突、鉴权与参数验证、限流、普通文件 SHA256/Git blob 核对。
