# E-Hatud Android apps (Trusted Web Activity)

Two Play Store apps from one Gradle project. Each opens the live PWA at
https://e-hatud.click in Chrome (full screen once Digital Asset Links is set up).
The web apps are not bundled or changed.

| Flavor   | App name      | applicationId          | Opens                              |
|----------|---------------|------------------------|------------------------------------|
| customer | E-Hatud       | click.ehatud.customer  | https://e-hatud.click/customer.html |
| rider    | E-Hatud Rider | click.ehatud.rider     | https://e-hatud.click/rider.html    |
| admin    | E-Hatud Admin | click.ehatud.admin     | https://e-hatud.click/admin.html    |

compileSdk / targetSdk 36, minSdk 23.

## Build in GitHub Actions

Workflow: `.github/workflows/build-android.yml`

1. Add the four repository secrets (Settings > Secrets and variables > Actions):
   `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
2. Actions > Build Android > Run workflow. Enter the version name (e.g. 1.0.0) and,
   optionally, a version code (must go up on every Play upload; empty = run number).
3. Download the artifacts:
   - `ehatud-customer-…`, `ehatud-rider-…` and `ehatud-admin-…`: signed `.aab` for the Play Console.
   - `ehatud-customer-…-apk`, `ehatud-rider-…-apk` and `ehatud-admin-…-apk`: signed `.apk` for testers.

The keystore is decoded to a temporary file only for the build and deleted afterwards.
Pushes and pull requests that touch `android/` also run the workflow; without the
secrets they build UNSIGNED bundles as a compile check.

## Free testing with the APK (no Play Store)

1. Easiest: run the workflow on `main` with **Publish release** checked. It creates a
   GitHub Release `v<version name>` with direct links (no login, no unzip):
   `https://github.com/E-HatudServices/E-Hatud/releases/download/v<version>/E-Hatud-<version>.apk`
   `…/E-Hatud-Rider-<version>.apk` and `…/E-Hatud-Admin-<version>.apk`. Use a new version name each time.
   Otherwise, download the `…-apk` artifact (a `.zip`) and unzip it to get the `.apk`.
2. Send the `.apk` to testers (Messenger, Google Drive, etc.).
3. On the tester's phone: open the `.apk`, allow "Install unknown apps" for the app
   that opened it (Chrome, Files, Messenger), then tap Install.
4. To update, install a newer APK from a later run over the old one (same signing key,
   higher version code). Data is kept.

The APK is signed with the upload key, whose SHA-256 is in `/.well-known/assetlinks.json`,
so it opens full screen without the address bar. If a phone already has the Play Store
version installed, uninstall it first (different signing key).

## Make the upload keystore (one time, on a phone)

This repository is public: never commit a keystore, a password, or the base64 text,
and never upload them as a workflow artifact.

1. Install **Termux** from F-Droid (or use Google Cloud Shell in the browser).
2. In Termux run:

   ```bash
   pkg install -y openjdk-17
   ```

   ```bash
   keytool -genkeypair -v -storetype PKCS12 -keystore ehatud-upload.jks -alias ehatud-upload -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=E-Hatud, O=E-Hatud Services, C=PH"
   ```

   It asks for a password twice. Use a strong one (12+ characters) and write it down.
   PKCS12 uses the same password for the key, so the keystore and key passwords are equal.

3. Make the one-line base64 text and copy it:

   ```bash
   base64 -w0 ehatud-upload.jks > ehatud-upload.b64 && cat ehatud-upload.b64
   ```

   Long-press in Termux > Select > copy all of it.

4. In GitHub (browser): Settings > Secrets and variables > Actions > New repository secret:
   - `ANDROID_KEYSTORE_BASE64` = the copied base64 text
   - `ANDROID_KEYSTORE_PASSWORD` = the password
   - `ANDROID_KEY_PASSWORD` = the same password
   - `ANDROID_KEY_ALIAS` = `ehatud-upload`

5. Back up `ehatud-upload.jks` and the password somewhere private (e.g. your Google
   Drive, not this repo), then delete the base64 file:

   ```bash
   cp ehatud-upload.jks /sdcard/Download/ && rm ehatud-upload.b64
   ```

Use Play App Signing (the default for new apps): Google keeps the real app signing key
and this keystore is only the upload key. If it is ever lost, Play support can reset it.

## Full screen (no address bar)

After the first upload, copy the **App signing key SHA-256** from Play Console
(Test and release > App integrity) for each app and publish
`https://e-hatud.click/.well-known/assetlinks.json` listing both package names.
Until then the apps work but show a small Chrome address bar.
