# ShopRetto for Android

The shop's own ShopRetto server in an app, plus what a phone browser cannot do:

* **Camera barcode scanning** (on-device, works offline). Use "Scan with camera"
  on the POS or product screen.
* **Bluetooth receipt printers** (classic Bluetooth, ESC/POS, 58/80 mm). Pair the
  printer in Android settings, then print; you are asked to pick it once.
  BLE-only printers are not supported.

Needs Android 7 or newer and a ShopRetto server of **1.12.0 or newer** (older
servers open, but scanning and printing use the browser methods, which do not
work here). On first start enter the server address, e.g. `192.168.1.20:1994`.
Plain http is allowed for the shop's own network; use https for anything else.

## Build

JDK 17 or 21 and the Android SDK (platform 36).

```bash
echo "sdk.dir=/path/to/android/sdk" > local.properties
./gradlew bundleRelease assembleRelease   # .aab for Play, .apk to side-load
```

Release signing is read from `~/.shopretto-android.properties`
(`storeFile`, `storePassword`, `keyAlias`, `keyPassword`). Without it the build is
unsigned. Keep the keystore and that file backed up and out of git. Raise
`versionCode` for every upload.

Always test the **release** build: code shrinking can break what works in debug.
