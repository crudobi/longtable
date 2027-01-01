/**
 * Platform-appropriate copy (2026-12-31 review, U-M1).
 *
 * The same bundle runs in the Android app (Capacitor) and in a plain
 * web browser, but the risks differ: on Android the danger is a lost
 * phone and secrets falling back from the Keystore to plain storage;
 * on the web there is no Keystore and no phone — the danger is the
 * browser profile (anyone with access to it can read plain browser
 * storage) and the browser clearing/evicting site storage. Copy that
 * names the wrong platform teaches the user to ignore it, so every
 * user-facing mention of the device/storage risk goes through here.
 */
import { Capacitor } from '@capacitor/core'

/** True inside the native (Android) app, false in a web browser/PWA. */
export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform()
  } catch {
    return false
  }
}

export interface PlatformCopy {
  /** "this phone" (native) vs "this browser" (web). */
  device: string
  /**
   * One sentence naming what is lost, and how, without a backup:
   * lost phone on native, cleared/evicted browser storage on web.
   */
  lossWarning: string
  /**
   * Why plain-text secret storage is a problem on this platform, and
   * what the protected store would have been.
   */
  plainSecretsWarning: string
}

export function platformCopy(native: boolean = isNativeApp()): PlatformCopy {
  if (native) {
    return {
      device: 'this phone',
      lossWarning:
        'If this phone is lost, your recipes go with it — there is no cloud copy.',
      plainSecretsWarning:
        "Your device's secure storage isn't available, so your identity key, " +
        'vault, and pair secrets sit in plain storage instead of the Android ' +
        "Keystore. Make an encrypted backup now, so a lost phone doesn't lose " +
        'them for good.',
    }
  }
  return {
    device: 'this browser',
    lossWarning:
      "If this browser's storage is cleared — or the browser evicts it to " +
      'free space — your recipes go with it. There is no cloud copy.',
    plainSecretsWarning:
      'In a web browser there is no app secure storage: your identity key, ' +
      'vault, and pair secrets sit as plain text in this browser’s storage, ' +
      'where anyone with access to this browser profile could read them, ' +
      'and the browser may clear that storage. Make an encrypted backup ' +
      'now, so clearing this browser doesn’t lose them for good.',
  }
}
