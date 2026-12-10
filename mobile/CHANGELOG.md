# GB Mobile changelog

Earlier version notes, newest first.

## v0.81

MyApp sign-in opens inside Ghost Browser when no external browser is available. Verified the actual Settings button with Chrome disabled, automatic return to the correct cluster, cookie-free device access, and login persistence after a process restart. Google sign-in still uses an external browser and explains how to enable one without cancelling an existing email login.

## v0.80

Settings displays the installed version. A rejected device login now clears the connected state and asks for sign-in instead of showing a false connection or attempting hidden WebView enrollment. Verified the real Android Settings button, return to the app, correct-cluster discovery, and saved login after a full process restart against the live cluster proxy.

## v0.79

Account setup no longer exposes a cluster URL or manual Connect step. Sign in with MyApp.Engineer to discover and connect the correct hosted browser automatically. MyApp.Engineer's Google button also opens the system browser when pressed inside the app, and sign-in cannot loop into Ghost Browser when it is Android's default browser. A failed browser launch now displays an error.

## v0.78

Tap **Sign in with MyApp.Engineer** on first launch. Use your existing platform email/password or Google account in the system browser; the app opens again and connects to your own hosted browser automatically. No Tools-tab visit or separate Ghost Browser password is needed. The return uses a short-lived, single-use code protected by PKCE; the callback contains no device API key.

## v0.77

Account & sync now has **Sign out of this device**. It removes the saved Android device login so closing and reopening the app cannot reconnect it. **Disconnect** pauses the connection and keeps the login. The cluster tool is **Ghost Browser Hosted**; its web-console session is separate from the Android app's device login.

## v0.76

The domain picker also reads a page's canonical and Open Graph URL hints, including when reviewing an older saved scan. Suggested domains must resolve to the observed IP and still require your selection. Evidence labels the page title separately from the URL. If no matching domain is found, the observed IP remains the address and the IP-only local baseline is available.
