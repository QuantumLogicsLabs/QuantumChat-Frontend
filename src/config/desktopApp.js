/** Always resolves to the newest published installers (see desktop/README.md). */
const LATEST_RELEASE =
  'https://github.com/QuantumLogicsLabs/QuantumChat-Frontend/releases/latest/download';

export const WINDOWS_INSTALLER_URL = `${LATEST_RELEASE}/QuantumChat-Setup.exe`;
export const MAC_DMG_URL = `${LATEST_RELEASE}/QuantumChat-Mac.dmg`;
export const LINUX_APPIMAGE_URL = `${LATEST_RELEASE}/QuantumChat-Linux.AppImage`;
export const LINUX_DEB_URL = `${LATEST_RELEASE}/QuantumChat-Linux.deb`;

/** Which desktop build to offer first; phones and unknown systems get Windows. */
export function getDesktopPlatform() {
  const ua = navigator.userAgent || '';
  // iPads report "Macintosh" too; their touchscreen gives them away.
  if (/Macintosh/i.test(ua) && !(navigator.maxTouchPoints > 1)) return 'mac';
  if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'linux';
  return 'windows';
}
