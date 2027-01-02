/** Always resolves to the newest published installers (see desktop/README.md). */
const LATEST_RELEASE =
  'https://github.com/QuantumLogicsLabs/QuantumChat-Frontend/releases/latest/download';

export const WINDOWS_INSTALLER_URL = `${LATEST_RELEASE}/QuantumChat-Setup.exe`;
export const MAC_DMG_URL = `${LATEST_RELEASE}/QuantumChat-Mac.dmg`;
export const LINUX_APPIMAGE_URL = `${LATEST_RELEASE}/QuantumChat-Linux.AppImage`;
export const LINUX_DEB_URL = `${LATEST_RELEASE}/QuantumChat-Linux.deb`;

/** Released from its own repo, so it never replaces the desktop "latest" (see mobileApp docs/BUILD.md). */
export const ANDROID_APK_URL =
  'https://github.com/QuantumLogicsLabs/QuantumChat-MobileApp/releases/latest/download/QuantumChat.apk';
