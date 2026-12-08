# XenMedia app icons

Generated from `public/logo.svg` with `npm.cmd run icons` (Windows) or `npm run icons`.

## Android APK

This repository is a web app and does not contain an Android project or APK build configuration.
Copy the contents of `android-icons/res/` into the Android wrapper's `app/src/main/res/`.
Set these attributes on the existing `<application>` element in `AndroidManifest.xml`:

```xml
android:icon="@mipmap/ic_launcher"
android:roundIcon="@mipmap/ic_launcher_round"
```

Includes legacy icons at all five densities and adaptive foreground/background resources for Android 8+.
`play-store-512.png` is the store listing icon. Build the APK from the Android wrapper after copying resources.

## iPhone PWA

`public/apple-touch-icon.png` is an opaque 180x180 PNG linked in `public/index.html`.
Publish `public/` over HTTPS, open the site in Safari, then use Share > Add to Home Screen.
If an existing installation retains its old icon, remove the Home Screen shortcut and add it again.
The web manifest also includes standard and maskable PNGs at 192x192 and 512x512.

References: [Apple web app configuration](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/ConfiguringWebApplications/ConfiguringWebApplications.html), [Android adaptive icons](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive).
