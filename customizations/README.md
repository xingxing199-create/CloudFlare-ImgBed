# 首页定制

`frontend-dist` 已从前端源代码重新构建，默认名称为“星愿图床”。首页标题不再跳转到上游，Logo 返回本站首页，桌面/手机菜单移除文档链接，页脚移除作者品牌和外部链接。上传结果的复制、预览和下载功能保留。MIT 许可文件保持原样。

源码仓库：`https://github.com/MarSeventh/Sanyue-ImgHub`

基准提交：`57328ee33897f31b43d7b79f057bb8d6daf7fb86`

复现构建（在独立前端源码目录执行）：

```sh
git checkout 57328ee33897f31b43d7b79f057bb8d6daf7fb86
git apply /path/to/CloudFlare-ImgBed/customizations/frontend.patch
npm ci --ignore-scripts --no-audit --no-fund
npm run build
```

将新的 `dist` 内容完整替换本仓库 `frontend-dist`。不要保留旧哈希文件或旧 `.gz`；不要只修改压缩 JS。前端升级时需重新应用并检查补丁，直接覆盖上游构建产物会丢失这些定制。此次使用 Node 24.16.0 构建，构建通过；部分上游依赖的 engines 声明仍止于 Node 22。

## D1 批量迁移支持

批量上传能力接口现在返回 `storageBackend`，方便确认运行中的部署使用 KV 还是 D1。切换数据库前应完整备份文件元数据、系统配置、索引操作和批次状态，逐条校验导入结果后再修改生产绑定；旧 KV 命名空间保留用于回退。

D1 合并索引操作使用一次批量查询和按 ID 批量删除，文件列表复用本次合并的索引，避免再次加载所有分块。`node --test test/d1IndexBatch.test.mjs` 覆盖 9,252 个文件和 30 个待处理操作，索引处理使用 42 次数据库调用，为认证和配置查询预留余量；这不代表整个站点已经完成并发压测。
