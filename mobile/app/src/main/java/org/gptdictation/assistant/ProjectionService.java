package org.gptdictation.assistant;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Display;
import android.view.WindowManager;

import java.nio.ByteBuffer;

/**
 * Foreground service that mirrors the screen into a half-resolution VirtualDisplay and
 * publishes the newest raw frame to {@link ProjectionCapture}.
 *
 * <p>Why a service: the MediaProjection token obtained by the activity is only usable from a
 * foreground service, and the mirror must keep running while the user records a lecture with
 * ChatGPT in front. The notification channel is low importance so the mirror does not
 * distract from that.
 *
 * <p>Android 14+ behaviour that is easy to get wrong, and is encoded below:
 * <ul>
 *   <li>{@code startForeground} runs before any heavy work, so the process is never
 *       background-limited while the display is being created.</li>
 *   <li>{@code registerCallback} MUST run before {@code createVirtualDisplay}, otherwise the
 *       system throws {@link IllegalStateException}.</li>
 *   <li>One MediaProjection token allows exactly ONE VirtualDisplay, so the display is
 *       created once at startup and never rebuilt per capture.</li>
 *   <li>The projection lifecycle callback runs on the main thread alongside service start
 *       and teardown. Frames arriving from a stopped projection are discarded.</li>
 * </ul>
 *
 * <p>Memory: the ImageReader frame is copied into one reusable {@code byte[]} (the previous
 * one is recycled through {@link ProjectionCapture#publishRaw}), so a whole run costs two
 * half-resolution buffers (about 2.7 MB each at 561x1221) and never an {@code int[]} of the
 * full frame. Pixel conversion to ARGB happens lazily in {@link ProjectionCapture}, only for
 * the small crop a request actually asks for.
 */
public final class ProjectionService extends Service {
    private static final String TAG = "ProjectionService";
    private static final String CHANNEL = "projection_capture";
    private static final int NOTIFICATION_ID = 42;
    private static final String ACTION_STOP = "org.gptdictation.assistant.STOP_PROJECTION";

    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_RESULT_DATA = "resultData";

    /** The virtual display renders at half the screen size to keep frames cheap. */
    private static final float SCALE = ProjectionCapture.SCALE;

    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private HandlerThread imageThread;
    private MediaProjection.Callback projectionCallback;
    private long captureSession;

    /** True between a successful start and onDestroy; read by {@link #isRunning()}. */
    private static volatile boolean running;

    /** Reused raw frame buffer; the previous one comes back from publishRaw. */
    private byte[] frameBuffer;

    /** Static view of {@link #running}, used by the frame source to choose a backend. */
    public static boolean isRunning() {
        return running;
    }

    /** Stops an existing sharing service without creating one when already idle. */
    public static void stop(Context context) {
        context.stopService(new Intent(context, ProjectionService.class));
    }

    @Override public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { stopSelf(); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(intent.getAction())) {
            endCapture();
            return START_NOT_STICKY;
        }
        // One MediaProjection token allows exactly ONE VirtualDisplay; a second start
        // (button pressed again) must not try to build another one.
        if (projection != null) return START_NOT_STICKY;
        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        Intent resultData = resultData(intent);
        if (resultData == null) { stopSelf(); return START_NOT_STICKY; }

        // Foreground FIRST: everything after this runs with the process already promoted,
        // so a slow VirtualDisplay creation cannot get the service killed.
        if (!startCaptureForeground()) { stopSelf(); return START_NOT_STICKY; }

        MediaProjectionManager manager =
                (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        MediaProjection token;
        try {
            token = manager.getMediaProjection(resultCode, resultData);
        } catch (RuntimeException ex) {
            Log.e(TAG, "getMediaProjection failed", ex);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (token == null) { stopSelf(); return START_NOT_STICKY; }
        projection = token;

        Handler captureHandler = new Handler(Looper.getMainLooper());

        // Android 14+ rejects createVirtualDisplay unless a callback was registered first.
        try {
            projectionCallback = new MediaProjection.Callback() {
                @Override public void onStop() {
                    if (projectionCallback != this) return;
                    Log.i(TAG, "projection stopped by the system");
                    endCapture();
                }
            };
            projection.registerCallback(projectionCallback, captureHandler);
        } catch (RuntimeException ex) {
            Log.e(TAG, "registerCallback failed", ex);
            endCapture();
            return START_NOT_STICKY;
        }

        try {
            WindowManager window = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
            Display current = window.getDefaultDisplay();
            android.util.DisplayMetrics metrics = new android.util.DisplayMetrics();
            current.getRealMetrics(metrics);
            int width = Math.max(1, Math.round(metrics.widthPixels * SCALE));
            int height = Math.max(1, Math.round(metrics.heightPixels * SCALE));
            reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
            imageThread = new HandlerThread("projection-image");
            imageThread.start();
            Handler imageHandler = new Handler(imageThread.getLooper());
            // Start the health clock before requesting the display's first frame.
            long session = ProjectionCapture.startSession();
            captureSession = session;
            reader.setOnImageAvailableListener(source -> onImageAvailable(source, session), imageHandler);

            display = projection.createVirtualDisplay("dictation-projection",
                    width, height, metrics.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.getSurface(), null, captureHandler);
            if (display == null) {
                Log.e(TAG, "createVirtualDisplay returned null");
                endCapture();
                return START_NOT_STICKY;
            }
        } catch (RuntimeException ex) {
            Log.e(TAG, "createVirtualDisplay failed", ex);
            endCapture();
            return START_NOT_STICKY;
        }
        running = true;
        return START_NOT_STICKY;
    }

    /** Read the projection token; the extra key is new in API 33. */
    @SuppressWarnings("deprecation")
    private static Intent resultData(Intent intent) {
        Intent data;
        if (Build.VERSION.SDK_INT >= 33) {
            data = intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
        } else {
            data = intent.getParcelableExtra(EXTRA_RESULT_DATA);
        }
        return data;
    }

    /**
     * Called on the proprietary image looper for every new frame.
     *
     * <p>Only one bulk copy happens here: the RGBA bytes of the newest frame are copied into
     * a reusable {@code byte[]}. No per-pixel conversion, no full-frame {@code int[]}; the
     * ARGB swizzle is deferred to {@link ProjectionCapture#request} and limited to the crop
     * that request needs.
     *
     * <p>Every step is wrapped: an exception must never escape into the image looper, which
     * would silently stop all future frames (and look exactly like "the bubble froze").
     */
    private void onImageAvailable(ImageReader source, long session) {
        Image image = null;
        try {
            if (ProjectionCapture.activeSession() != session) return;
            image = source.acquireLatestImage();
            if (image == null) return;
            int width = image.getWidth();
            int height = image.getHeight();
            if (width <= 0 || height <= 0) return;
            Image.Plane[] planes = image.getPlanes();
            if (planes.length == 0 || planes[0].getBuffer() == null) return;
            ByteBuffer buffer = planes[0].getBuffer();
            int pixelStride = Math.max(1, planes[0].getPixelStride());
            int rowStride = planes[0].getRowStride();
            long needed = (long) (height - 1) * rowStride + (long) width * pixelStride;
            if (needed <= 0 || needed > Integer.MAX_VALUE) return;

            int size = (int) needed;
            // Strict ping-pong: `frameBuffer` is always a SPARE buffer that is NOT currently
            // published. Steady state is exactly two buffers. After the first publish there
            // is no released buffer yet, so a second one is allocated then and never again.
            if (frameBuffer == null || frameBuffer.length < size) frameBuffer = new byte[size];
            byte[] next = frameBuffer;
            buffer.position(0);
            buffer.limit(size);
            buffer.get(next, 0, size);

            long stamp = SystemClock.elapsedRealtime();
            byte[] released = ProjectionCapture.publishRaw(session, next, width, height,
                    rowStride, pixelStride, stamp);
            if (released != null && released.length >= size && released != next) {
                frameBuffer = released;
            } else {
                // First frame, or a returned buffer too small: get a fresh spare so the next
                // copy can never write into memory that is still published and being read.
                frameBuffer = new byte[size];
            }
        } catch (RuntimeException | OutOfMemoryError error) {
            Log.e(TAG, "frame publish failed", error);
        } finally {
            if (image != null) {
                try { image.close(); } catch (RuntimeException ignored) { }
            }
        }
    }

    private void endCapture() {
        running = false;
        ProjectionCapture.clear(captureSession);
        stopSelf();
    }

    private boolean startCaptureForeground() {
        try {
            PendingIntent stop = PendingIntent.getService(this, 0,
                    new Intent(this, ProjectionService.class).setAction(ACTION_STOP),
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            PendingIntent open = PendingIntent.getActivity(this, 0,
                    new Intent(this, MainActivity.class),
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification notification = new Notification.Builder(this, CHANNEL)
                    .setSmallIcon(android.R.drawable.ic_menu_camera)
                    .setContentTitle("高速取帧已开启")
                    .setContentText("正在为听写助手提供屏幕帧")
                    .setContentIntent(open)
                    .addAction(new Notification.Action.Builder(null,
                            getString(R.string.btn_projection_stop), stop).build())
                    .setOngoing(true)
                    .build();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            return true;
        } catch (RuntimeException ex) {
            // Some ROMs refuse a mediaProjection foreground service. Report it instead of
            // crashing the process; the accessibility path keeps working.
            Log.e(TAG, "startForeground failed", ex);
            return false;
        }
    }

    private void createChannel() {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            NotificationChannel channel = new NotificationChannel(CHANNEL, "高速取帧",
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("MediaProjection 屏幕镜像是前台服务，必须常驻通知");
            manager.createNotificationChannel(channel);
        } catch (RuntimeException ex) {
            Log.e(TAG, "createChannel failed", ex);
        }
    }

    @Override public void onDestroy() {
        running = false;
        ProjectionCapture.clear(captureSession);
        if (display != null) {
            try { display.release(); } catch (RuntimeException ignored) { }
            display = null;
        }
        if (reader != null) {
            try { reader.setOnImageAvailableListener(null, null); } catch (RuntimeException ignored) { }
            try { reader.close(); } catch (RuntimeException ignored) { }
            reader = null;
        }
        if (projection != null) {
            if (projectionCallback != null) {
                try { projection.unregisterCallback(projectionCallback); } catch (RuntimeException ignored) { }
                projectionCallback = null;
            }
            try { projection.stop(); } catch (RuntimeException ignored) { }
            projection = null;
        }
        if (imageThread != null) { imageThread.quitSafely(); imageThread = null; }
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
