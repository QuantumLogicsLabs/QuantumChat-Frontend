// QuantumChat for Windows, macOS and Linux: a thin, locked-down shell around the live web app.
// The site is loaded remotely, so web releases reach desktop users without a
// new installer. Remote content gets no Node access and no preload bridge.
const { app, BrowserWindow, Menu, Tray, desktopCapturer, nativeImage, session, shell, systemPreferences } = require('electron');
const path = require('path');

const APP_URL = process.env.QUANTUMCHAT_URL || 'https://chat.quantumlogicslimited.com';
const APP_ORIGIN = new URL(APP_URL).origin;
const START_URL = `${APP_ORIGIN}/chat`;
const IS_MAC = process.platform === 'darwin';
const ICON = path.join(__dirname, 'icon.png');
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'display-capture',
  'notifications',
  'fullscreen',
  'clipboard-read',
  'clipboard-sanitized-write',
]);

let win = null;
let tray = null;
let quitting = false;

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function openExternal(url) {
  if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 400,
    minHeight: 560,
    title: 'QuantumChat',
    icon: ICON,
    backgroundColor: '#1a1214',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep calls and message delivery running while hidden in the tray.
      backgroundThrottling: false,
    },
  });

  const { webContents } = win;
  webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (event, url) => {
    if (originOf(url) === APP_ORIGIN) return;
    event.preventDefault();
    openExternal(url);
  });
  webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    // -3 is ERR_ABORTED: a navigation replaced by another, not a failure.
    if (isMainFrame && code !== -3) {
      win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: START_URL } });
    }
  });

  // Closing hides to the tray (the Dock on macOS); Quit lives in the menus.
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (IS_MAC && win.isFullScreen()) {
      // Hiding a full-screen window on macOS leaves an empty black Space.
      win.once('leave-full-screen', () => win?.hide());
      win.setFullScreen(false);
      return;
    }
    win.hide();
  });
  win.on('closed', () => {
    win = null;
  });

  win.loadURL(START_URL);
}

// The user must pick what to share: a site request alone never exposes a screen.
async function pickShareSource(callback) {
  let picked = null;
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 64, height: 36 },
    });
    if (!win || !sources.length) return callback({});
    const menu = Menu.buildFromTemplate([
      { label: 'Choose what to share', enabled: false },
      { type: 'separator' },
      ...sources.map((source) => ({
        label: source.name.replace(/&/g, '&&').slice(0, 80),
        icon: source.thumbnail.isEmpty() ? undefined : source.thumbnail,
        click: () => {
          picked = source;
        },
      })),
    ]);
    // The close callback can run before the item's click handler.
    menu.popup({ window: win, callback: () => setTimeout(() => callback(picked ? { video: picked } : {}), 100) });
  } catch {
    callback({});
  }
}

// macOS asks once per device type and needs the app itself to request it.
async function allowMacMedia(mediaTypes = []) {
  for (const type of mediaTypes) {
    const device = type === 'video' ? 'camera' : 'microphone';
    if (!(await systemPreferences.askForMediaAccess(device))) return false;
  }
  return true;
}

function setupSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = originOf(details.requestingUrl || contents.getURL());
    const allowed = origin === APP_ORIGIN && ALLOWED_PERMISSIONS.has(permission);
    if (allowed && IS_MAC && permission === 'media') {
      allowMacMedia(details.mediaTypes).then(callback, () => callback(false));
      return;
    }
    callback(allowed);
  });
  ses.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin) =>
      originOf(requestingOrigin) === APP_ORIGIN && ALLOWED_PERMISSIONS.has(permission)
  );
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (originOf(request.securityOrigin) !== APP_ORIGIN) return callback({});
    pickShareSource(callback);
  }, { useSystemPicker: true }); // macOS 15+ only; ignored elsewhere
}

function setupMenus() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      IS_MAC
        ? { role: 'appMenu' }
        : { label: 'QuantumChat', submenu: [{ role: 'reload' }, { type: 'separator' }, { role: 'quit' }] },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          ...(IS_MAC ? [{ role: 'reload' }, { type: 'separator' }] : []),
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      ...(IS_MAC ? [{ role: 'windowMenu' }] : []),
    ])
  );

  // The Dock icon already covers reopening and quitting on macOS.
  if (IS_MAC) return;

  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('QuantumChat');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open QuantumChat', click: showWindow },
      { type: 'separator' },
      { label: 'Quit QuantumChat', click: () => app.quit() },
    ])
  );
  tray.on('click', showWindow);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.quantumlogics.quantumchat');
  app.on('second-instance', showWindow);
  app.on('activate', () => {
    if (app.isReady()) showWindow();
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(() => {
    setupSession();
    setupMenus();
    createWindow();
  });
}
