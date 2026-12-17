package app.shader.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.SecureRandom;

/**
 * SHADER для Android: окно с сайтом SHADER, как приложение для Windows.
 * Сайт по метке ShaderAndroid в User-Agent открывается в виде приложения; права проверяет сервер.
 */
public class MainActivity extends Activity {

    static final String HOME = "https://shaderapp.vercel.app/m";
    /** Свои адреса — открываются внутри приложения. Остальные ссылки — в браузере. */
    static final String[] HOSTS = {"shaderapp.vercel.app", "arrestov.vercel.app"};
    static final String RELEASE = "https://github.com/shadowsvrp-commits/arrestov/releases/download/android/";
    static final long UPDATE_EVERY_MS = 6L * 60 * 60 * 1000;
    static final int MAX_FILE = 50 * 1024 * 1024;
    static final int REQ_FILES = 1, REQ_MIC = 2;
    static final int BG = 0xFF060607, FG = 0xFFE6E7EA, MUTED = 0xFF8D9099, ACCENT = 0xFFD5D8DE;

    FrameLayout root;
    WebView web;
    View offline;
    ProgressBar bar;
    View fullscreen;
    WebChromeClient.CustomViewCallback fullscreenDone;
    ValueCallback<Uri[]> pendingFiles;
    PermissionRequest pendingMic;
    ConnectivityManager.NetworkCallback netCallback;
    boolean failed;
    /** Пароль моста для скачиваний: его знает только наш код в главной странице, не встроенные видео. */
    final String bridgeKey = randomKey();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);

        web = new WebView(this);
        web.setBackgroundColor(BG);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));

        offline = offlineView();
        offline.setVisibility(View.GONE);
        root.addView(offline, new FrameLayout.LayoutParams(-1, -1));

        bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        bar.setIndeterminate(false);
        bar.setProgressTintList(android.content.res.ColorStateList.valueOf(ACCENT));
        bar.setProgressBackgroundTintList(android.content.res.ColorStateList.valueOf(Color.TRANSPARENT));
        root.addView(bar, new FrameLayout.LayoutParams(-1, dp(3), Gravity.TOP));

        setContentView(root);
        applyInsets();
        setupWeb();
        watchNetwork();

        Uri start = getIntent() != null ? getIntent().getData() : null;
        web.loadUrl(ours(start) ? start.toString() : HOME);
        checkUpdate(false);
    }

    // ---------- окно ----------

    /** Android 15 рисует приложение под системными панелями — отступаем на их размер сами. */
    void applyInsets() {
        if (Build.VERSION.SDK_INT < 35) return;
        root.setOnApplyWindowInsetsListener((v, in) -> {
            Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    View offlineView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BG);
        box.setPadding(dp(32), dp(32), dp(32), dp(32));
        box.setClickable(true);

        TextView title = text("Нет связи с SHADER", 20, FG);
        title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        box.addView(title);
        TextView hint = text("Проверьте интернет — приложение подключится само, как только связь появится.", 15, MUTED);
        hint.setPadding(0, dp(10), 0, dp(24));
        box.addView(hint);

        Button retry = new Button(this);
        retry.setText("Повторить");
        retry.setAllCaps(false);
        retry.setTextColor(0xFF0A0A0B);
        retry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(ACCENT);
        shape.setCornerRadius(dp(12));
        retry.setBackground(shape);
        retry.setPadding(dp(28), 0, dp(28), 0);
        retry.setOnClickListener(v -> retry());
        box.addView(retry, new LinearLayout.LayoutParams(-2, dp(48)));
        return box;
    }

    TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    void showOffline() {
        failed = true;
        offline.setVisibility(View.VISIBLE);
        bar.setVisibility(View.GONE);
    }

    void retry() {
        failed = false;
        offline.setVisibility(View.GONE);
        String url = web.getUrl();
        if (url == null || !url.startsWith("https://")) web.loadUrl(HOME);
        else web.reload();
    }

    void watchNetwork() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm == null) return;
        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) {
                runOnUiThread(() -> { if (failed && !isFinishing()) retry(); });
            }
        };
        try {
            cm.registerDefaultNetworkCallback(netCallback);
        } catch (RuntimeException e) {
            netCallback = null;
        }
    }

    // ---------- WebView ----------

    void setupWeb() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportZoom(false);
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(true);
        s.setUserAgentString(s.getUserAgentString() + " ShaderAndroid/" + versionName());

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);

        web.addJavascriptInterface(new Bridge(), "ShaderAndroid");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.setDownloadListener(this::download);
    }

    static boolean ours(Uri u) {
        if (u == null || !"https".equals(u.getScheme()) || u.getHost() == null) return false;
        for (String h : HOSTS) if (h.equalsIgnoreCase(u.getHost())) return true;
        return false;
    }

    /** Вход через Discord остаётся в приложении, чтобы вернуться в SHADER уже с входом. */
    static boolean discordLogin(Uri u) {
        if (u == null || !"https".equals(u.getScheme()) || u.getHost() == null) return false;
        String h = u.getHost().toLowerCase();
        return h.equals("discord.com") || h.endsWith(".discord.com");
    }

    void openOutside(Uri u) {
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
        try {
            Intent i;
            if (scheme.equals("intent")) {
                i = Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME);
                i.addCategory(Intent.CATEGORY_BROWSABLE);
                i.setComponent(null);
                i.setSelector(null);
            } else if (scheme.equals("http") || scheme.equals("https") || scheme.equals("mailto") || scheme.equals("tel")) {
                i = new Intent(Intent.ACTION_VIEW, u);
                i.addCategory(Intent.CATEGORY_BROWSABLE);
            } else {
                return;
            }
            startActivity(i);
        } catch (Exception e) {
            toast("Не получилось открыть ссылку");
        }
    }

    class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            if (!req.isForMainFrame()) return false;
            Uri u = req.getUrl();
            if (ours(u) || discordLogin(u)) return false;
            openOutside(u);
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
            bar.setVisibility(View.VISIBLE);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            bar.setVisibility(View.GONE);
            CookieManager.getInstance().flush();
            if (!failed) offline.setVisibility(View.GONE);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame()) showOffline();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // Движок страницы упал (обычно из-за нехватки памяти) — открываем окно заново, а не закрываем приложение.
            if (view == web) {
                root.removeView(web);
                web.destroy();
                web = null;
                recreate();
            }
            return true;
        }
    }

    class Chrome extends WebChromeClient {
        @Override
        public void onProgressChanged(WebView view, int p) {
            bar.setProgress(p);
            bar.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
        }

        @Override
        public void onPermissionRequest(PermissionRequest r) {
            // Только микрофон и только для SHADER: камера и всё прочее — нет.
            if (!ours(r.getOrigin())) { r.deny(); return; }
            for (String res : r.getResources()) {
                if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) { r.deny(); return; }
            }
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                r.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                return;
            }
            if (pendingMic != null) pendingMic.deny();
            pendingMic = r;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest r) {
            if (pendingMic == r) pendingMic = null;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams p) {
            if (pendingFiles != null) pendingFiles.onReceiveValue(null);
            pendingFiles = cb;
            try {
                Intent i = p.createIntent();
                i.addCategory(Intent.CATEGORY_OPENABLE);
                if (p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(i, REQ_FILES);
                return true;
            } catch (Exception e) {
                pendingFiles = null;
                toast("Не нашлось приложения для выбора файла");
                return false;
            }
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback cb) {
            // Видео на весь экран
            if (fullscreen != null) { cb.onCustomViewHidden(); return; }
            fullscreen = view;
            fullscreenDone = cb;
            view.setBackgroundColor(Color.BLACK);
            root.addView(view, new FrameLayout.LayoutParams(-1, -1));
            systemBars(false);
        }

        @Override
        public void onHideCustomView() {
            if (fullscreen == null) return;
            root.removeView(fullscreen);
            fullscreen = null;
            fullscreenDone = null;
            systemBars(true);
        }
    }

    @SuppressWarnings("deprecation")
    void systemBars(boolean show) {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c == null) return;
            if (show) c.show(WindowInsets.Type.systemBars());
            else {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(show ? 0
                    : View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        }
    }

    // ---------- файлы и разрешения ----------

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        if (req != REQ_FILES) { super.onActivityResult(req, result, data); return; }
        if (pendingFiles == null) return;
        Uri[] picked = null;
        if (result == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                picked = new Uri[clip.getItemCount()];
                for (int i = 0; i < picked.length; i++) picked[i] = clip.getItemAt(i).getUri();
            } else if (data.getData() != null) {
                picked = new Uri[]{data.getData()};
            }
        }
        pendingFiles.onReceiveValue(picked);
        pendingFiles = null;
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        if (req != REQ_MIC || pendingMic == null) return;
        if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) {
            pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pendingMic.deny();
            toast("Без доступа к микрофону в голосовом канале вас не услышат");
        }
        pendingMic = null;
    }

    /** Скачивание файла со страницы: обычные ссылки — через «Загрузки» Android, созданные страницей — через мост. */
    void download(String url, String ua, String disposition, String mime, long length) {
        String name = URLUtil.guessFileName(url, disposition, mime);
        if (url.startsWith("blob:") || url.startsWith("data:")) {
            String js = "(function(u,n,k){fetch(u).then(function(r){return r.blob()}).then(function(b){"
                    + "var f=new FileReader();f.onload=function(){var s=String(f.result);"
                    + "ShaderAndroid.save(k,n,b.type||'',s.substring(s.indexOf(',')+1))};f.readAsDataURL(b)})"
                    + ".catch(function(){ShaderAndroid.fail(k)})})("
                    + JSONObject.quote(url) + "," + JSONObject.quote(name) + "," + JSONObject.quote(bridgeKey) + ")";
            web.evaluateJavascript(js, null);
            return;
        }
        Uri u = Uri.parse(url);
        if (!"https".equals(u.getScheme())) return;
        if (Build.VERSION.SDK_INT < 29) { openOutside(u); return; }
        try {
            DownloadManager.Request r = new DownloadManager.Request(u);
            if (ours(u)) {
                String c = CookieManager.getInstance().getCookie(url);
                if (c != null) r.addRequestHeader("Cookie", c);
            }
            r.addRequestHeader("User-Agent", ua);
            if (mime != null && !mime.isEmpty()) r.setMimeType(mime);
            r.setTitle(name);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            getSystemService(DownloadManager.class).enqueue(r);
            toast("Скачивается: " + name);
        } catch (Exception e) {
            openOutside(u);
        }
    }

    class Bridge {
        @JavascriptInterface
        public void save(String key, String name, String mime, String b64) {
            if (!bridgeKey.equals(key) || b64 == null || b64.length() > MAX_FILE / 3 * 4 + 4) return;
            String file = safeName(name);
            try {
                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                String where = write(file, mime, bytes);
                runOnUiThread(() -> toast("Сохранено: " + where));
            } catch (Exception e) {
                runOnUiThread(() -> toast("Не получилось сохранить файл"));
            }
        }

        @JavascriptInterface
        public void fail(String key) {
            if (bridgeKey.equals(key)) runOnUiThread(() -> toast("Не получилось сохранить файл"));
        }
    }

    String write(String name, String mime, byte[] bytes) throws Exception {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver cr = getContentResolver();
            ContentValues v = new ContentValues();
            v.put(MediaStore.Downloads.DISPLAY_NAME, name);
            if (mime != null && !mime.isEmpty()) v.put(MediaStore.Downloads.MIME_TYPE, mime);
            v.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri item = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (item == null) throw new IllegalStateException("no uri");
            try (OutputStream out = cr.openOutputStream(item)) {
                if (out == null) throw new IllegalStateException("no stream");
                out.write(bytes);
            }
            v.clear();
            v.put(MediaStore.Downloads.IS_PENDING, 0);
            cr.update(item, v, null, null);
            return "Загрузки/" + name;
        }
        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) dir = getFilesDir();
        File f = new File(dir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f.getAbsolutePath();
    }

    static String safeName(String name) {
        String n = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.startsWith(".")) n = "shader-" + System.currentTimeMillis() + n;
        return n.length() > 120 ? n.substring(n.length() - 120) : n;
    }

    // ---------- обновления ----------

    /** Раз в несколько часов сверяемся с последней сборкой в Releases; новая — предлагаем скачать. */
    void checkUpdate(boolean force) {
        SharedPreferences prefs = getSharedPreferences("shader", MODE_PRIVATE);
        long now = System.currentTimeMillis();
        if (!force && now - prefs.getLong("update_checked", 0) < UPDATE_EVERY_MS) return;
        int mine = versionCode();
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(RELEASE + "version.json").openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(8000);
                c.setUseCaches(false);
                if (c.getResponseCode() != 200) return;
                JSONObject j = new JSONObject(read(c.getInputStream(), 4096));
                prefs.edit().putLong("update_checked", now).apply();
                int latest = j.getInt("versionCode");
                String name = j.optString("versionName", "");
                String cert = j.optString("cert", "");
                // Другой ключ подписи — поверх не встанет, нужно переустановить.
                boolean reinstall = !cert.isEmpty() && !cert.equalsIgnoreCase(myCert());
                if (latest > mine) runOnUiThread(() -> offerUpdate(name, reinstall));
            } catch (Exception ignored) {
                // нет сети — проверим в другой раз
            }
        }, "update").start();
    }

    void offerUpdate(String name, boolean reinstall) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("Вышло обновление SHADER")
                .setMessage(reinstall
                        ? "Версия " + name + ". Чтобы её поставить, удалите эту версию SHADER и установите скачанный файл заново, потом войдите ещё раз."
                        : "Версия " + name + ". Скачайте файл и установите поверх — вход и настройки сохранятся.")
                .setPositiveButton("Скачать", (d, w) -> openOutside(Uri.parse(RELEASE + "SHADER.apk")))
                .setNegativeButton("Позже", null)
                .show();
    }

    static String read(InputStream in, int max) throws Exception {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int n;
            while ((n = s.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > max) throw new IllegalStateException("too big");
            }
            return out.toString("UTF-8");
        }
    }

    // ---------- жизненный цикл ----------

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Uri u = intent.getData();
        if (ours(u) && web != null) web.loadUrl(u.toString());
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Голосовой канал продолжает работать, пока приложение свёрнуто, поэтому страницу не ставим на паузу.
        if (web != null) web.onResume();
    }

    @Override
    protected void onStop() {
        super.onStop();
        CookieManager.getInstance().flush();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (fullscreenDone != null) { fullscreenDone.onCustomViewHidden(); return; }
        if (web != null && web.canGoBack() && !failed) { web.goBack(); return; }
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (netCallback != null) {
            try {
                getSystemService(ConnectivityManager.class).unregisterNetworkCallback(netCallback);
            } catch (RuntimeException ignored) {
            }
        }
        if (pendingMic != null) pendingMic.deny();
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    // ---------- мелочи ----------

    int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    void toast(String s) {
        Toast.makeText(this, s, Toast.LENGTH_SHORT).show();
    }

    @SuppressWarnings("deprecation")
    PackageInfo info() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    @SuppressWarnings("deprecation")
    int versionCode() {
        PackageInfo p = info();
        return p == null ? 0 : p.versionCode;
    }

    String versionName() {
        PackageInfo p = info();
        return p == null || p.versionName == null ? "1.0.0" : p.versionName;
    }

    /** SHA-256 сертификата, которым подписано приложение (как в выводе apksigner). */
    @SuppressWarnings("deprecation")
    String myCert() {
        try {
            PackageManager pm = getPackageManager();
            Signature[] sigs;
            if (Build.VERSION.SDK_INT >= 28) {
                SigningInfo si = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES).signingInfo;
                sigs = si.hasMultipleSigners() ? si.getApkContentsSigners() : si.getSigningCertificateHistory();
            } else {
                sigs = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNATURES).signatures;
            }
            if (sigs == null || sigs.length == 0) return "";
            byte[] d = MessageDigest.getInstance("SHA-256").digest(sigs[sigs.length - 1].toByteArray());
            StringBuilder hex = new StringBuilder();
            for (byte b : d) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (Exception e) {
            return "";
        }
    }

    static String randomKey() {
        byte[] b = new byte[24];
        new SecureRandom().nextBytes(b);
        return Base64.encodeToString(b, Base64.NO_WRAP | Base64.URL_SAFE);
    }
}
