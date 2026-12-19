package com.akash.tv;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Akash for Android: the AKASH TV phone page in a native shell.
 * Adds what a browser can't do over plain http: real clipboard access, downloads without
 * "Keep" prompts, sharing files/text from other apps to the PC, and in-app updates.
 */
public class MainActivity extends Activity {

    private static final String RELEASES_API = "https://api.github.com/repos/arakash-developer/akashtv-app-host/releases?per_page=30";
    private static final Pattern APK_NAME = Pattern.compile("^Akash-(\\d+)\\.(\\d+)\\.(\\d+)\\.apk$");
    private static final int PICK_FILES = 1;

    private SharedPreferences prefs;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private long updateDownloadId = -1;
    private boolean pendingInstall = false;

    // ------------------------------------------------------------------ lifecycle

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("akash", MODE_PRIVATE);
        registerDownloadReceiver();

        String link = prefs.getString("pc_link", null);
        if (link == null) showSetup(null);
        else showWeb(link);

        handleShare(getIntent());
        checkForUpdate(false);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleShare(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingInstall) { pendingInstall = false; installDownloadedUpdate(); }
        // check again if the last check was more than 6 hours ago
        if (System.currentTimeMillis() - prefs.getLong("last_update_check", 0) > 6 * 3600_000L) checkForUpdate(false);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Android lets an app read the clipboard only while it has focus: sync phone -> PC now
        if (hasFocus && web != null) web.evaluateJavascript("typeof autoSync==='function'&&autoSync()", null);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // ------------------------------------------------------------------ setup screen

    /** Ask for the PC link (the one the PC launcher prints / the tray "Copy phone link"). */
    private void showSetup(String error) {
        web = null;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));
        box.setBackgroundColor(Color.parseColor("#121212"));

        TextView title = new TextView(this);
        title.setText("Akash");
        title.setTextColor(Color.WHITE);
        title.setTextSize(30);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        TextView hint = new TextView(this);
        hint.setText((error != null ? error + "\n\n" : "") +
                "Paste your PC link.\nOn the PC: right-click the Akash tray icon → Copy phone link.\nIt looks like http://192.168.1.103:8765/?key=...");
        hint.setTextColor(Color.parseColor("#ADB1B6"));
        hint.setTextSize(15);
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(0, dp(12), 0, dp(20));
        box.addView(hint);

        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setTextColor(Color.WHITE);
        input.setHintTextColor(Color.parseColor("#7F8286"));
        input.setHint("http://192.168.1.103:8765/?key=...");
        input.setText(prefs.getString("pc_link", ""));
        box.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button paste = new Button(this);
        paste.setText("Paste from clipboard");
        paste.setOnClickListener(v -> {
            String c = readClipboard();
            if (c != null) input.setText(c.trim());
        });
        box.addView(paste);

        Button save = new Button(this);
        save.setText("Connect");
        save.setBackgroundColor(Color.parseColor("#F46721"));
        save.setTextColor(Color.WHITE);
        save.setOnClickListener(v -> {
            String link = input.getText().toString().trim();
            Uri u = Uri.parse(link);
            if (!"http".equals(u.getScheme()) && !"https".equals(u.getScheme()) || u.getQueryParameter("key") == null) {
                Toast.makeText(this, "That is not a PC link (it needs http:// and ?key=)", Toast.LENGTH_LONG).show();
                return;
            }
            prefs.edit().putString("pc_link", link).apply();
            showWeb(link);
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        box.addView(save, lp);

        TextView ver = new TextView(this);
        ver.setText("Version " + versionName());
        ver.setTextColor(Color.parseColor("#545556"));
        ver.setGravity(Gravity.CENTER);
        ver.setPadding(0, dp(24), 0, 0);
        ver.setOnClickListener(v -> checkForUpdate(true));
        box.addView(ver);

        setContentView(box);
    }

    // ------------------------------------------------------------------ the phone page

    private void showWeb(String link) {
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#121212"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " AkashApp/" + versionName());
        web.addJavascriptInterface(new Bridge(), "AkashNative");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                // Give the page a working clipboard (browsers block it on plain http)
                view.evaluateJavascript(
                        "(function(){try{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{" +
                        "readText:function(){return Promise.resolve(AkashNative.readClipboard()||'')}," +
                        "writeText:function(t){AkashNative.writeClipboard(String(t));return Promise.resolve()}}});" +
                        "if(typeof autoSync==='function')autoSync();}catch(e){}})()", null);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) showOffline(link, String.valueOf(err.getDescription()));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                // links to other sites (from the clipboard list) open in the phone's browser
                if (!sameServer(u, Uri.parse(link))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                    return true;
                }
                return false;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(Intent.createChooser(i, "Send files to PC"), PICK_FILES);
                return true;
            }
        });

        // PC -> phone files: straight into the phone's Downloads folder, no "Keep" prompt
        web.setDownloadListener((url, ua, disposition, mime, length) -> {
            String name = fileNameFrom(disposition);
            if (name == null) name = URLUtil.guessFileName(url, disposition, mime);
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
            r.setTitle(name);
            r.setDescription("From Akash PC");
            r.setMimeType(mime);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
        });

        setContentView(web);
        web.loadUrl(link);
    }

    private void showOffline(String link, String why) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));
        box.setBackgroundColor(Color.parseColor("#121212"));
        TextView t = new TextView(this);
        t.setText("Can't reach the PC\n\nIs the PC on, on the same Wi-Fi, with Akash running?\n\n(" + why + ")");
        t.setTextColor(Color.WHITE);
        t.setTextSize(17);
        t.setGravity(Gravity.CENTER);
        box.addView(t);
        Button retry = new Button(this);
        retry.setText("Try again");
        retry.setOnClickListener(v -> showWeb(link));
        box.addView(retry);
        Button change = new Button(this);
        change.setText("Change PC link");
        change.setOnClickListener(v -> showSetup(null));
        box.addView(change);
        web = null;
        setContentView(box);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != PICK_FILES || fileCallback == null) return;
        Uri[] result = null;
        if (res == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                ClipData c = data.getClipData();
                result = new Uri[c.getItemCount()];
                for (int i = 0; i < c.getItemCount(); i++) result[i] = c.getItemAt(i).getUri();
            } else if (data.getData() != null) result = new Uri[]{data.getData()};
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    /** JavaScript calls these as AkashNative.* */
    private class Bridge {
        @JavascriptInterface public String readClipboard() { return MainActivity.this.readClipboard(); }
        @JavascriptInterface public void writeClipboard(String text) { ui.post(() -> MainActivity.this.writeClipboard(text)); }
        @JavascriptInterface public String version() { return versionName(); }
        @JavascriptInterface public void checkUpdate() { ui.post(() -> checkForUpdate(true)); }
        @JavascriptInterface public void changePc() { ui.post(() -> showSetup(null)); }
    }

    // ------------------------------------------------------------------ share from other apps

    /** "Share -> Akash" from any app: text goes to the PC clipboard, files to the PC Downloads folder. */
    private void handleShare(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        String link = prefs.getString("pc_link", null);
        if (link == null) { Toast.makeText(this, "Set your PC link first", Toast.LENGTH_LONG).show(); return; }

        ArrayList<Uri> files = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) files.addAll(list);
        } else {
            Uri one = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (one != null) files.add(one);
        }
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        intent.setAction(null); // don't send twice on rotation

        Uri base = Uri.parse(link);
        String key = base.getQueryParameter("key");
        String server = base.getScheme() + "://" + base.getEncodedAuthority();

        new Thread(() -> {
            int ok = 0;
            try {
                if (files.isEmpty() && text != null) {
                    if (post(server + "/send?key=" + key, text)) ok++;
                }
                for (Uri f : files) {
                    String name = displayName(f);
                    toast("Sending " + name + " to PC...");
                    if (upload(server + "/upload?key=" + key + "&name=" + URLEncoder.encode(name, "UTF-8"), f)) ok++;
                }
            } catch (Exception e) { /* reported below */ }
            int total = files.isEmpty() ? 1 : files.size();
            toast(ok == total ? (files.isEmpty() ? "Text sent to PC clipboard" : "Sent to PC Downloads") : "Could not reach the PC");
        }).start();
    }

    private boolean post(String url, String body) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(5000);
        c.setRequestProperty("Content-Type", "text/plain; charset=utf-8");
        try (OutputStream o = c.getOutputStream()) { o.write(body.getBytes(StandardCharsets.UTF_8)); }
        return c.getResponseCode() == 200;
    }

    private boolean upload(String url, Uri file) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("PUT");
        c.setDoOutput(true);
        c.setConnectTimeout(5000);
        c.setChunkedStreamingMode(1 << 20); // stream big files without loading them in memory
        c.setRequestProperty("Content-Type", "application/octet-stream");
        try (InputStream in = getContentResolver().openInputStream(file); OutputStream o = c.getOutputStream()) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        }
        return c.getResponseCode() == 200;
    }

    // ------------------------------------------------------------------ in-app update

    /** Looks for a newer Akash-x.y.z.apk in the GitHub releases and offers to install it. */
    private void checkForUpdate(boolean userAsked) {
        prefs.edit().putLong("last_update_check", System.currentTimeMillis()).apply();
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(RELEASES_API).openConnection();
                c.setRequestProperty("Accept", "application/vnd.github+json");
                c.setConnectTimeout(8000);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
                JSONArray releases = new JSONArray(sb.toString());
                int[] best = parse(versionName());
                String bestUrl = null, bestName = null;
                for (int i = 0; i < releases.length(); i++) {
                    JSONObject rel = releases.getJSONObject(i);
                    if (rel.optBoolean("draft") || rel.optBoolean("prerelease")) continue;
                    JSONArray assets = rel.getJSONArray("assets");
                    for (int j = 0; j < assets.length(); j++) {
                        JSONObject a = assets.getJSONObject(j);
                        Matcher m = APK_NAME.matcher(a.getString("name"));
                        if (!m.matches()) continue;
                        int[] v = {Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)), Integer.parseInt(m.group(3))};
                        if (newer(v, best)) { best = v; bestUrl = a.getString("browser_download_url"); bestName = a.getString("name"); }
                    }
                }
                final String url = bestUrl, name = bestName, ver = best[0] + "." + best[1] + "." + best[2];
                ui.post(() -> {
                    if (url == null) { if (userAsked) Toast.makeText(this, "Akash is up to date (" + versionName() + ")", Toast.LENGTH_SHORT).show(); return; }
                    new AlertDialog.Builder(this)
                            .setTitle("Update available")
                            .setMessage("Akash " + ver + " is available (you have " + versionName() + ").")
                            .setPositiveButton("Update", (d, w) -> downloadUpdate(url, name))
                            .setNegativeButton("Later", null)
                            .show();
                });
            } catch (Exception e) {
                if (userAsked) toast("Could not check for updates");
            }
        }).start();
    }

    private void downloadUpdate(String url, String name) {
        DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
        r.setTitle("Akash update");
        r.setDescription(name);
        r.setMimeType("application/vnd.android.package-archive");
        r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
        r.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name);
        updateDownloadId = ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
        Toast.makeText(this, "Downloading update...", Toast.LENGTH_SHORT).show();
    }

    private void registerDownloadReceiver() {
        BroadcastReceiver done = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent i) {
                long id = i.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                if (id == updateDownloadId && id != -1) installDownloadedUpdate();
            }
        };
        IntentFilter f = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(done, f, Context.RECEIVER_EXPORTED);
        else registerReceiver(done, f);
    }

    private void installDownloadedUpdate() {
        if (updateDownloadId == -1) return;
        // Android needs a one-time "allow installing from Akash" switch
        if (!getPackageManager().canRequestPackageInstalls()) {
            pendingInstall = true;
            Toast.makeText(this, "Allow Akash to install updates, then come back", Toast.LENGTH_LONG).show();
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            return;
        }
        Uri apk = ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).getUriForDownloadedFile(updateDownloadId);
        if (apk == null) { Toast.makeText(this, "Update download failed", Toast.LENGTH_LONG).show(); return; }
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(apk, "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(install);
    }

    // ------------------------------------------------------------------ helpers

    private String readClipboard() {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm == null || !cm.hasPrimaryClip() || cm.getPrimaryClip() == null || cm.getPrimaryClip().getItemCount() == 0) return null;
        CharSequence t = cm.getPrimaryClip().getItemAt(0).coerceToText(this);
        return t == null ? null : t.toString();
    }

    private void writeClipboard(String text) {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("Akash", text));
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) { }
        String last = uri.getLastPathSegment();
        return last != null ? last : "file";
    }

    /** filename*=UTF-8''name.ext (what the PC sends) or filename="name.ext" */
    private static String fileNameFrom(String disposition) {
        if (disposition == null) return null;
        try {
            Matcher m = Pattern.compile("filename\\*=UTF-8''([^;]+)", Pattern.CASE_INSENSITIVE).matcher(disposition);
            if (m.find()) return URLDecoder.decode(m.group(1), "UTF-8").replace("/", "_");
            m = Pattern.compile("filename=\"?([^\";]+)\"?", Pattern.CASE_INSENSITIVE).matcher(disposition);
            if (m.find()) return m.group(1).replace("/", "_");
        } catch (Exception ignored) { }
        return null;
    }

    private static boolean sameServer(Uri a, Uri b) {
        return a.getHost() != null && a.getHost().equals(b.getHost()) && a.getPort() == b.getPort();
    }

    private String versionName() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
        catch (Exception e) { return "0.0.0"; }
    }

    private static int[] parse(String v) {
        String[] p = v.split("\\.");
        int[] r = new int[3];
        for (int i = 0; i < 3 && i < p.length; i++) {
            try { r[i] = Integer.parseInt(p[i].replaceAll("[^0-9]", "")); } catch (Exception ignored) { }
        }
        return r;
    }

    private static boolean newer(int[] a, int[] b) {
        for (int i = 0; i < 3; i++) if (a[i] != b[i]) return a[i] > b[i];
        return false;
    }

    private void toast(String msg) { ui.post(() -> Toast.makeText(this, msg, Toast.LENGTH_LONG).show()); }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }
}
