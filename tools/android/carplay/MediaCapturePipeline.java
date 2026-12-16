package com.buick.lacrosse3d.carplay;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.os.SystemClock;
import android.view.Surface;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Stage 5: Video & Audio Capture Pipeline feeding CarPlaySessionServer.
 * - STATIC_TEST_PATTERN: renders a diagnostic test card via hardware H.264 encoder to verify CarPlay bidirectional bring-up
 * - MEDIA_PROJECTION (Primary): captures CarLife screen & internal audio via MediaProjection + VirtualDisplay + MediaCodec H.264 + AudioPlaybackCapture
 * - CARLIFE_HOOK (Fallback): receives raw CarLife H.264/PCM frames over local loopback TCP 127.0.0.1:19527
 */
public final class MediaCapturePipeline {
    public interface Listener {
        void onCaptureStarted(CarPlayConfig.CaptureSource source, String detail);
        void onCaptureError(String reason);
        void onCaptureStopped();
    }

    private final Context context;
    private final CarPlaySessionServer sessionServer;
    private volatile CarPlayClientSession clientSession;
    private final Listener listener;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private MediaCodec videoEncoder;
    private Surface inputSurface;
    private VirtualDisplay virtualDisplay;
    private AudioRecord audioRecord;
    private ServerSocket hookServer;

    public MediaCapturePipeline(Context context, CarPlaySessionServer sessionServer, Listener listener) {
        this.context = context.getApplicationContext();
        this.sessionServer = sessionServer;
        this.listener = listener;
    }

    public void setClientSession(CarPlayClientSession client) {
        this.clientSession = client;
    }

    public synchronized void start(CarPlayConfig config, MediaProjection projection) {
        stop();
        if (config.captureSource == CarPlayConfig.CaptureSource.AUTO_CAR_SOURCE) return;
        running.set(true);
        if (config.captureSource == CarPlayConfig.CaptureSource.CARLIFE_HOOK) {
            startCarLifeHookReceiver(config);
            return;
        }
        if (config.captureSource == CarPlayConfig.CaptureSource.MEDIA_PROJECTION && projection == null) {
            running.set(false);
            listener.onCaptureError("手机镜像未授权，请先点击「授权手机镜像」或切换静态测试图模式");
            return;
        }
        try {
            setupH264Encoder(config);
            if (clientSession != null) clientSession.resetVideoConfig();
            if (config.captureSource == CarPlayConfig.CaptureSource.MEDIA_PROJECTION) {
                virtualDisplay = projection.createVirtualDisplay(
                        "BuickCarPlayMirror",
                        config.headUnitWidth,
                        config.headUnitHeight,
                        context.getResources().getDisplayMetrics().densityDpi,
                        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                        inputSurface,
                        null,
                        null
                );
                startAudioPlaybackCapture(config, projection);
                listener.onCaptureStarted(config.captureSource,
                        "MediaProjection 已启动 (" + config.headUnitWidth + "x" + config.headUnitHeight + "@" + config.videoFps + "fps)");
            } else {
                executor.execute(() -> renderStaticTestCardLoop(config));
                listener.onCaptureStarted(config.captureSource,
                        "静态测试图 H.264 通路已启动 (" + config.headUnitWidth + "x" + config.headUnitHeight + ")");
            }
            executor.execute(this::drainH264EncoderLoop);
        } catch (Exception e) {
            stop();
            listener.onCaptureError("音视频采集管线启动失败: " + e.getMessage());
        }
    }

    public synchronized void stop() {
        running.set(false);
        if (virtualDisplay != null) {
            try { virtualDisplay.release(); } catch (Exception ignored) {}
            virtualDisplay = null;
        }
        if (audioRecord != null) {
            try { audioRecord.stop(); } catch (Exception ignored) {}
            try { audioRecord.release(); } catch (Exception ignored) {}
            audioRecord = null;
        }
        if (videoEncoder != null) {
            try { videoEncoder.stop(); } catch (Exception ignored) {}
            try { videoEncoder.release(); } catch (Exception ignored) {}
            videoEncoder = null;
        }
        if (inputSurface != null) {
            try { inputSurface.release(); } catch (Exception ignored) {}
            inputSurface = null;
        }
        if (hookServer != null) {
            try { hookServer.close(); } catch (Exception ignored) {}
            hookServer = null;
        }
        listener.onCaptureStopped();
    }

    private void setupH264Encoder(CarPlayConfig config) throws IOException {
        MediaFormat fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, config.headUnitWidth, config.headUnitHeight);
        fmt.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        fmt.setInteger(MediaFormat.KEY_BIT_RATE, config.videoBitrateBps);
        fmt.setInteger(MediaFormat.KEY_FRAME_RATE, config.videoFps);
        fmt.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
        videoEncoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        videoEncoder.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        inputSurface = videoEncoder.createInputSurface();
        videoEncoder.start();
    }

    private void renderStaticTestCardLoop(CarPlayConfig config) {
        Paint bg = new Paint();
        Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
        text.setColor(Color.WHITE);
        text.setTextSize(42f);
        Paint sub = new Paint(Paint.ANTI_ALIAS_FLAG);
        sub.setColor(Color.rgb(96, 165, 250));
        sub.setTextSize(26f);
        Paint grid = new Paint();
        grid.setColor(Color.argb(60, 255, 255, 255));
        grid.setStrokeWidth(2f);

        long frameIntervalMs = Math.max(16L, 1000L / Math.max(1, config.videoFps));
        int frame = 0;
        while (running.get() && inputSurface != null && inputSurface.isValid()) {
            try {
                Canvas canvas = inputSurface.lockCanvas(null);
                bg.setColor(Color.rgb(10, 16, 30));
                canvas.drawRect(0, 0, canvas.getWidth(), canvas.getHeight(), bg);
                for (int x = 0; x < canvas.getWidth(); x += 120) {
                    canvas.drawLine(x, 0, x, canvas.getHeight(), grid);
                }
                for (int y = 0; y < canvas.getHeight(); y += 120) {
                    canvas.drawLine(0, y, canvas.getWidth(), y, grid);
                }
                canvas.drawText("Buick Control · Wireless CarPlay Bring-Up", 64f, 120f, text);
                canvas.drawText("H.264 Static Pattern | " + config.headUnitWidth + "x" + config.headUnitHeight + " | Frame #" + (++frame), 64f, 180f, sub);
                inputSurface.unlockCanvasAndPost(canvas);
                SystemClock.sleep(frameIntervalMs);
            } catch (Exception e) {
                break;
            }
        }
    }

    public synchronized void requestKeyFrame() {
        if (videoEncoder == null || !running.get()) return;
        android.os.Bundle params = new android.os.Bundle();
        params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        try {
            videoEncoder.setParameters(params);
        } catch (IllegalStateException ignored) {
            // The encoder may have just stopped.
        }
    }

    private void drainH264EncoderLoop() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (running.get() && videoEncoder != null) {
            try {
                int outIndex = videoEncoder.dequeueOutputBuffer(info, 20_000);
                if (outIndex >= 0) {
                    ByteBuffer buf = videoEncoder.getOutputBuffer(outIndex);
                    if (buf != null && info.size > 0) {
                        byte[] data = new byte[info.size];
                        buf.position(info.offset);
                        buf.limit(info.offset + info.size);
                        buf.get(data);
                        boolean isConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        boolean isKey = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0 || isConfig;
                        long ptsUs = info.presentationTimeUs > 0 ? info.presentationTimeUs : (System.nanoTime() / 1000L);
                        sessionServer.sendVideoH264Frame(data, ptsUs, isKey);
                        CarPlayClientSession cs = clientSession;
                        if (cs != null) cs.sendH264AnnexB(data, isConfig);
                    }
                    videoEncoder.releaseOutputBuffer(outIndex, false);
                }
            } catch (Exception e) {
                if (running.get()) listener.onCaptureError("H.264 编码读取异常: " + e.getMessage());
                break;
            }
        }
    }

    private void startAudioPlaybackCapture(CarPlayConfig config, MediaProjection projection) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return;
        try {
            AudioPlaybackCaptureConfiguration captureCfg = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .build();
            AudioFormat format = new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(config.audioSampleRate)
                    .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                    .build();
            int minBuf = AudioRecord.getMinBufferSize(config.audioSampleRate, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
            audioRecord = new AudioRecord.Builder()
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(Math.max(minBuf * 2, 7680))
                    .setAudioPlaybackCaptureConfig(captureCfg)
                    .build();
            audioRecord.startRecording();
            executor.execute(() -> {
                byte[] pcm = new byte[3840]; // 20ms @ 48kHz stereo 16-bit
                while (running.get() && audioRecord != null) {
                    int n = audioRecord.read(pcm, 0, pcm.length);
                    if (n > 0) {
                        byte[] chunk = n == pcm.length ? pcm.clone() : java.util.Arrays.copyOf(pcm, n);
                        sessionServer.sendAudioFrame(chunk, System.nanoTime() / 1000L);
                    }
                }
            });
        } catch (SecurityException se) {
            android.util.Log.w("CarPlayCapture", "缺少 RECORD_AUDIO 权限，将仅推送视频画面");
        } catch (Exception ignored) {}
    }

    /**
     * Fallback: Listens on 127.0.0.1:19527 for raw CarLife Hook frames:
     * [4B magic 'CLVF'][1B type 1=H264 2=PCM][8B ptsUs][4B length][payload]
     */
    private void startCarLifeHookReceiver(CarPlayConfig config) {
        executor.execute(() -> {
            try {
                hookServer = new ServerSocket(config.carLifeHookPort, 4, InetAddress.getByName("127.0.0.1"));
                android.util.Log.i("CarPlayCapture", "等待本地 CarLife 视频源");
                while (running.get()) {
                    try (Socket s = hookServer.accept(); DataInputStream in = new DataInputStream(s.getInputStream())) {
                        CarPlayClientSession receiver = clientSession;
                        if (receiver != null) receiver.resetVideoConfig();
                        boolean receivedVideo = false;
                        while (running.get()) {
                            int magic = in.readInt();
                            if (magic != CarPlayProtocol.CARLIFE_HOOK_MAGIC) break;
                            byte type = in.readByte();
                            long ptsUs = in.readLong();
                            int len = in.readInt();
                            if (len <= 0 || len > 4 * 1024 * 1024) break;
                            byte[] payload = new byte[len];
                            in.readFully(payload);
                            if (type == CarPlayProtocol.FRAME_TYPE_H264) {
                                if (receiver != null) receiver.sendH264AnnexB(payload, false);
                                sessionServer.sendVideoH264Frame(payload, ptsUs, false);
                                if (!receivedVideo) {
                                    receivedVideo = true;
                                    listener.onCaptureStarted(CarPlayConfig.CaptureSource.CARLIFE_HOOK,
                                            "收到本地 CarLife 视频帧");
                                }
                            } else if (type == CarPlayProtocol.FRAME_TYPE_PCM) {
                                sessionServer.sendAudioFrame(payload, ptsUs);
                            }
                        }
                    } catch (IOException ignored) {
                        // The local source may disconnect and reconnect.
                    } finally {
                        if (running.get()) listener.onCaptureStopped();
                    }
                }
            } catch (IOException e) {
                if (running.get()) listener.onCaptureError("CarLife Hook 监听失败: " + e.getMessage());
            }
        });
    }
}
