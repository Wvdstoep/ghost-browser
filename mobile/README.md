# GB Mobile — Ghost Browser on your own device

GB Mobile is Ghost Browser as a native Android app. It runs a real on-device Chromium WebView on your
own phone, with your own connection and your own logins. A hosted Ghost Browser can send it the same
commands it sends a server browser, so an agent can work on the phone when a site refuses a server.

**App control.** With **Settings → Control apps** switched on, the app's accessibility service can open,
read, tap, type, scroll and swipe in other apps on the phone. Only apps you put on the allow list can be
touched. While it works, the app window shows a green frame with "Ghost Browser is working here" and a
**Take over** button, and a notification has a Stop button. The phone keeps a log of every action (time,
app, action, result), never the screen text or what was typed.

**Sign-in.** Tap **Sign in with MyApp.Engineer** on first launch and sign in with email and password or
Google. The app then finds and connects to your own hosted browser. **Sign out of this device** in
Account & sync removes the saved device login; **Disconnect** pauses the connection and keeps it.

**Browser features.**

Choose Ghost Browser as your default under Android **Settings → Apps → Default apps → Browser app**.
Visited-link suggestions stay on the phone, separate for each profile; use **⋮ → Clear visited links**
to erase the current profile's suggestions.
The home-screen widget picker offers a search shortcut and a watcher summary. The watcher widget shows
the last data fetched by the app and its sync time; tap it to open and refresh Watchers. The header's
**⋮ → Developer tools** opens page Console, Elements, Sources, Network, Performance, and Memory views.
Android WebView only exposes page-visible resource timings and optional JavaScript heap data, so its
Network and Memory views are more limited than desktop Chrome DevTools.

Two ways to drive it, sharing one browser (tap the header's **⋮ → Settings** to open the panel):

## 1. Standalone — on-device agent (your Ollama key, no cluster)
Give it your Ollama-compatible endpoint + key + model and a task; the app runs the full
**perceive → think → act** loop on the device:
1. Open **⋮ → Settings → On-device agent**.
2. **Endpoint** — e.g. `https://your-ollama-host/v1` (OpenAI-compatible `/v1/chat/completions`).
3. **API key**, **model** (e.g. `glm-4`), then a **Task** ("go to bugcrowd and list the top bug bounty programs").
4. **▶ Run** — watch each step in the Activity log; **■ Stop** any time.

It perceives the page as a numbered list of interactive elements (set-of-mark), asks your model for one
action, performs it in the real WebView, and repeats — the same model as the server engine, on real hardware.

## 2. Cluster — let the hosted backend drive this device
Turn the phone into a Ghost Browser node your platform can drive for a hunt:
1. Tap **Sign in with MyApp.Engineer** and sign in using email/password or Google. Return to the app when prompted; it connects automatically. The on-device API remains available on `:8471`.
2. Join the device to your **tailnet** (Tailscale) so the cluster can reach it; browsing still exits over the
   device's own connection (real IP).
3. The backend calls the same GB API it uses for a server GB — `/v1/navigate`, `/v1/analyze`, `/v1/click`,
   `/v1/type`, `/v1/content`, `/v1/screenshot` — authenticated with the device token (`Authorization: Bearer <token>`).

So control travels the tailnet; browsing travels the device.

## Try it (development APK)
Built apps are not kept in this repository. Download the current Android app and Windows installer
from [my-app.engineer/download/ghost-browser](https://my-app.engineer/download/ghost-browser), build
them yourself (below), or take the `ghost-browser-debug-apk` artifact of the Android workflow.

Android 0.82 and desktop 1.0.31 expose **Flows → Recordings** using the same shared Compose screen.
The library and recent execution evidence refresh while the tab is open. Captured requests,
built-in Maps routines, browser walks, replay fallbacks and login blockers remain distinct.
The Android workflow also publishes a `ghost-browser-desktop-windows` artifact containing the
portable Windows app and its Java runtime; extract it and run `Ghost Browser.exe`.

This is a debuggable build signed with an Android debug key. Use a test account only. There is no
signed production release build yet. The [Android workflow](https://github.com/Wvdstoep/ghost-browser/actions/workflows/android.yml)
also produces a `ghost-browser-debug-apk` artifact for each successful commit; its build-machine
debug signature differs from the one on the download page.

## Build it yourself
Needs the Android SDK + JDK 17+:
```
./gradlew assembleDebug   # -> app/build/outputs/apk/debug/app-debug.apk
```

On Windows, run `gradlew.bat :app:assembleDebug` from this directory. GitHub Actions also builds the
debug APK and runs shared desktop tests on pushes to `main`, pull requests, and manual dispatches.
Download the `ghost-browser-debug-apk` artifact from the corresponding Actions run. A production
release requires a separately configured release signing key and release process.

The Windows Compose installer is built locally with `gradlew.bat :desktop:packageMsi :desktop:packageExe`.
Version 1.0.30 keeps the desktop installer out of GitHub because of its size. The desktop uses the
same header-menu navigation as Android, and **Developer tools** opens Chromium's native DevTools
for the active tab. The Windows browser engine still uses one shared cookie store across its tabs;
Android's isolated profile containers are not yet implemented on Windows.

Phone platform logins stay on the phone unless you turn on **Share login with cluster** for that
platform on the Profiles page. Sharing copies session cookies to the cluster. Android's WebView cookie API does
not expose the original scope or HttpOnly flags, so only enable sharing for accounts you choose to
share. You can also sign in separately in the hosted cluster profile.

## What's next
Embed Tailscale (`tsnet`/gomobile) so joining the tailnet is one tap inside the app; a live-view stream
for the console; and a laptop sibling that drives real desktop Chrome over CDP behind the same API.

Earlier version notes are in [CHANGELOG.md](CHANGELOG.md). The range scan, the evidence inbox and the
responsible-disclosure draft are described in [../docs/security-research.md](../docs/security-research.md).
