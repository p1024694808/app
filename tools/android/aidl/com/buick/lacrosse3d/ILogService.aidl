package com.buick.lacrosse3d;

// 在 Shizuku 服务进程（adb 权限）里执行，读取 iBuick 私有日志中的钥匙相关行。
// binder 单次事务有大小限制，大文本用 readKeyLinesChunk 分片拉取。
interface ILogService {
    String readKeyLines();
    String readKeyLinesChunk(int offset);
}
