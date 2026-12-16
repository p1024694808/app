package com.buick.lacrosse3d;

import android.os.RemoteException;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.LinkedHashSet;
import java.util.Set;

/**
 * 跑在 Shizuku 服务进程里（uid = adb shell 或 root），把 iBuick 日志全部过一遍，
 * 只返回钥匙相关的行（deStr / cardAuthParam / duidHex），交给 App 侧解析。
 *
 * binder 单次事务只有 ~1MB，整段文本一次返回会 TransactionTooLarge，所以：
 * 全文缓存在本进程，客户端通过 readKeyLinesChunk(offset) 分片拉取。
 */
public class LogService extends ILogService.Stub {

    static final int CHUNK = 96 * 1024; // 96KB / 次，远小于 binder 限制
    private static String cached;
    private static long cachedAt;

    @Override
    public String readKeyLines() throws RemoteException {
        return readKeyLinesChunk(0);
    }

    /** 从 offset 开始最多返回 CHUNK 个字符；返回空串表示结束 */
    @Override
    public String readKeyLinesChunk(int offset) throws RemoteException {
        String text = obtain();
        if (offset >= text.length()) return "";
        int end = Math.min(text.length(), offset + CHUNK);
        return text.substring(offset, end);
    }

    private static synchronized String obtain() throws RemoteException {
        long now = System.currentTimeMillis();
        if (cached != null && now - cachedAt < 30_000) return cached;
        String cmd = "D=/sdcard/Android/data/com.buick/cache/log; cd \"$D\" 2>/dev/null || exit 3; "
                + "for f in *.zip; do [ -f \"$f\" ] && unzip -p \"$f\" 2>/dev/null; done; "
                + "for f in $(ls 2>/dev/null | grep -v '\\.zip$'); do [ -f \"$f\" ] && cat \"$f\" 2>/dev/null; done; "
                + "exit 0";
        Set<String> lines = new LinkedHashSet<>();
        boolean dirMissing = false;
        try {
            Process p = Runtime.getRuntime().exec(new String[]{"sh", "-c", cmd});
            BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), "UTF-8"));
            String line;
            while ((line = r.readLine()) != null) {
                if (line.length() > 4096) line = line.substring(0, 4096);
                String low = line.toLowerCase();
                if (low.contains("destr") || low.contains("cardauthparam") || low.contains("duidhex")) {
                    // 同一条钥匙 JSON 会在日志里重复几百次，按整行去重后再传（保留 "deStr = {...}" 前缀供解析）
                    lines.add(line);
                }
            }
            int code = p.waitFor();
            dirMissing = code == 3;
        } catch (Exception e) {
            throw new RemoteException(e.getMessage() == null ? "READ_FAIL" : e.getMessage());
        }
        StringBuilder out = new StringBuilder();
        for (String l : lines) out.append(l).append('\n');
        if (dirMissing && out.length() == 0) throw new RemoteException("NO_DIR");
        cached = out.toString();
        cachedAt = now;
        return cached;
    }
}
