# Portable YouTube download repair (2026-12-08)

## Observed issue and verified recovery

After updating the portable server to v1.2.0, a missing playlist episode still failed with:

```text
WARNING: [youtube] No supported JavaScript runtime could be found.
ERROR: unable to download video data: HTTP Error 416: Requested range not satisfiable
```

The server executable was current, but the portable installation had no discoverable external JavaScript runtime. Several format-specific files from previous attempts also remained in the episode directory.

Recovery on the affected installation:

1. Wait until the download job has stopped.
2. Back up the affected episode's format-specific temporary files, such as `005_*.f*.mp4` and `005_*.f*.m4a`, outside its episode directory. Preserve complete episode files, metadata and other episodes. Do not delete the library.
3. Add a supported standalone Node runtime as `bin/node.exe`, with its license.
4. Add `--js-runtimes node` to `bin/yt-dlp.conf`. On Windows, yt-dlp can find Node beside `yt-dlp.exe`; this avoids a machine-specific absolute path.
5. Retry only the missing episode. The user confirmed that the episode downloaded successfully after this recovery.

Both changes were applied together. This confirms recovery, but does not isolate which change resolved HTTP 416. Missing-runtime warnings and stale byte-range downloads are separate symptoms. YouTube changes or interrupted downloads can still cause future failures.

## Packaging changes

`build-exe.js` now includes the build machine's standalone Node executable and license in `bin/`, and creates a portable yt-dlp runtime configuration if none exists. `scripts/package-portable.js` already calls this build step, so transfer packages inherit these runtime files.

The build still requires a Node version supporting the project's `--build-sea` command. The existing `src/tools.js` already discovers `bin/node.exe`; no runtime detection code was changed.

This source update does not replace the already published v1.2.0 release binary or automatically repair an existing installation.

## Verification and rollback

Verify the runtime using `bin/node.exe --version`, then check that a retry completes and the episode plays. Keep the original files until verification finishes.

To undo the runtime configuration, restore any previous `bin/yt-dlp.conf` or remove the newly added configuration and Node files. Restore backed-up temporary files only while the downloader is stopped and only if their original destinations are absent. Revert this commit to undo the packaging changes.

No media, cookies, credentials, local configuration, or binaries are stored in this repository update.

References: [yt-dlp JavaScript runtime setup](https://github.com/yt-dlp/yt-dlp/wiki/EJS), [yt-dlp configuration](https://github.com/yt-dlp/yt-dlp#configuration).
