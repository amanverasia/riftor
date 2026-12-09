import type { BrowserPlatformKey } from "./runtimeProvisioner.ts";

export type ChromiumPins = Readonly<Record<string, Readonly<Partial<Record<BrowserPlatformKey, string>>>>>;

/**
 * Chrome for Testing does not publish archive checksums (#141), so managed
 * installs use a pinned version whose `chrome-headless-shell` ZIP SHA-256
 * digests are checked in here. Each digest was computed from the official
 * Google Storage download and cross-checked against the object's
 * `x-goog-hash` MD5. To bump: add the new version's digests for every
 * platform, then update `PINNED_CHROMIUM_VERSION`.
 */
export const PINNED_CHROMIUM_VERSION = "159.0.8154.59";

export const CHROMIUM_PINS: ChromiumPins = {
  "159.0.8154.59": {
    "mac-arm64": "ecc6d4de24a3b0319fd1c6b7c284d05c6798ce4649c4b74a7d657fd6ad1b4c3b",
    "mac-x64": "a4d6ed656087e7465f2a72a59878680497b3b1771c38fa10292b576bd0bc6566",
    linux64: "175781202ddace36fc99c5f7ea3d610bb43a6e0bebe318ac61fd4480b0d3f693",
  },
};
