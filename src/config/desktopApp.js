/** Always resolves to the newest published installers (see desktop/README.md). */
const LATEST_RELEASE =
  'https://github.com/QuantumLogicsLabs/QuantumChat-Frontend/releases/latest/download';

export const WINDOWS_INSTALLER_URL = `${LATEST_RELEASE}/QuantumChat-Setup.exe`;
export const LINUX_APPIMAGE_URL = `${LATEST_RELEASE}/QuantumChat-Linux.AppImage`;
export const LINUX_DEB_URL = `${LATEST_RELEASE}/QuantumChat-Linux.deb`;

/** True on desktop Linux; Android also reports "Linux" but can't run these builds. */
export function isLinuxDesktop() {
  const ua = navigator.userAgent || '';
  return /Linux/i.test(ua) && !/Android/i.test(ua);
}
