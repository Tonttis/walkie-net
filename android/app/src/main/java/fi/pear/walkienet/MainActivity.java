package fi.pear.walkienet;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Thin native shell around the WALKIE//NET web app. The page itself IS the
 * walkie-talkie: same server, same rooms as browser users — fully compatible.
 *
 * The only thing native adds is real Android audio focus. While anyone talks,
 * the page calls AndroidDuck.setDucking(1) and we request
 * AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK, so Spotify/YouTube duck (the same
 * mechanism voice assistants use); setDucking(0) releases it and music returns.
 */
public class MainActivity extends Activity {
    private static final String HOME_URL = "https://walkie.pear-home.dedyn.io/";

    private WebView web;
    private AudioManager audio;
    private AudioFocusRequest focusRequest;
    private boolean focusHeld = false;

    private final AudioManager.OnAudioFocusChangeListener focusListener =
            change -> { /* focus changes (incoming call, etc.) need no action here */ };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        audio = (AudioManager) getSystemService(AUDIO_SERVICE);
        requestMicPermission();

        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);               // app settings persistence
        web.getSettings().setMediaPlaybackRequiresUserGesture(false); // autoplay received audio
        web.setKeepScreenOn(true);

        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void setDucking(int active) {
                runOnUiThread(() -> setDuckingNative(active == 1));
            }
        }, "AndroidDuck");

        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                // grant the page whatever it asks for (microphone for WebRTC)
                runOnUiThread(() -> request.grant(request.getResources()));
            }
        });

        setContentView(web);
        web.loadUrl(HOME_URL);
    }

    private void requestMicPermission() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, 1);
        }
    }

    private void setDuckingNative(boolean active) {
        if (active) {
            if (focusRequest == null) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build())
                        .setOnAudioFocusChangeListener(focusListener)
                        .build();
            }
            focusHeld = audio.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        } else if (focusHeld && focusRequest != null) {
            audio.abandonAudioFocusRequest(focusRequest);
            focusHeld = false;
        }
    }

    @Override
    protected void onDestroy() {
        if (focusHeld && focusRequest != null) {
            audio.abandonAudioFocusRequest(focusRequest);
            focusHeld = false;
        }
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
