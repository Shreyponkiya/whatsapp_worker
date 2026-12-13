const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const { startServer } = require('./api/server');
const { addOptOut } = require('./api/messageQueue');

let mainWindow;
let whatsappClient;

// ─── Create the Electron Browser Window ───────────────────────────────────────
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 900,
        height: 700,
        title: 'WhatsApp Custom Browser',
        icon: path.join(__dirname, 'renderer', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });

    mainWindow.loadURL('https://web.whatsapp.com/');

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

// ─── Initialize the WhatsApp Client ───────────────────────────────────────────
function initWhatsApp() {
    whatsappClient = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu'
            ]
        }
    });

    // ── QR Code Event ──────────────────────────────────────────────────────────
    whatsappClient.on('qr', async (qr) => {
        console.log('[WhatsApp] QR code received');
        try {
            // Convert QR string to a data URL image
            const qrDataUrl = await QRCode.toDataURL(qr, {
                width: 256,
                margin: 2,
                color: {
                    dark: '#000000',
                    light: '#ffffff'
                }
            });
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('qr', qrDataUrl);
            }
        } catch (err) {
            console.error('[WhatsApp] Failed to generate QR image:', err);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('qr', qr); // Send raw string as fallback
            }
        }
    });

    // ── Loading Screen ─────────────────────────────────────────────────────────
    whatsappClient.on('loading_screen', (percent, message) => {
        console.log(`[WhatsApp] Loading: ${percent}% - ${message}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'loading',
                message: `Loading WhatsApp... ${percent}%`
            });
        }
    });

    // ── Authenticated Event ────────────────────────────────────────────────────
    whatsappClient.on('authenticated', () => {
        console.log('[WhatsApp] Authenticated successfully');
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'authenticated',
                message: 'Authenticated! Loading WhatsApp...'
            });
        }
    });

    // ── Ready Event ────────────────────────────────────────────────────────────
    whatsappClient.on('ready', () => {
        console.log('[WhatsApp] Client is ready!');
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'ready',
                message: 'WhatsApp is connected and ready!'
            });
            mainWindow.webContents.send('ready', {
                pushName: whatsappClient.info.pushname,
                phone: whatsappClient.info.wid.user
            });
        }

        // Start the Express API server once WhatsApp is ready
        startServer(whatsappClient);
    });

    // ── Incoming Message (Opt-Out Handler) ─────────────────────────────────────
    whatsappClient.on('message', async (msg) => {
        if (msg.body && typeof msg.body === 'string') {
            const text = msg.body.trim().toUpperCase();
            const optOutKeywords = ['STOP', 'UNSUBSCRIBE', 'NO', 'CANCEL'];
            
            if (optOutKeywords.includes(text)) {
                addOptOut(msg.from);
                try {
                    await msg.reply("You have been successfully unsubscribed. You will no longer receive messages from us.");
                } catch (err) {
                    console.error('[WhatsApp] Failed to send opt-out confirmation:', err);
                }
            }
        }
    });

    // ── Authentication Failure ─────────────────────────────────────────────────
    whatsappClient.on('auth_failure', (msg) => {
        console.error('[WhatsApp] Authentication failed:', msg);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'auth_failure',
                message: 'Authentication failed. Please restart the app.'
            });
        }
    });

    // ── Disconnected Event ─────────────────────────────────────────────────────
    whatsappClient.on('disconnected', (reason) => {
        console.log('[WhatsApp] Disconnected:', reason);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'disconnected',
                message: `Disconnected: ${reason}. Restart the app to reconnect.`
            });
        }
    });

    // ── Initialize ─────────────────────────────────────────────────────────────
    console.log('[WhatsApp] Initializing client...');
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('status', {
            state: 'initializing',
            message: 'Initializing WhatsApp... Please wait.'
        });
    }

    whatsappClient.initialize().catch((err) => {
        console.error('[WhatsApp] Failed to initialize:', err);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('status', {
                state: 'error',
                message: `Failed to initialize: ${err.message}`
            });
        }
    });
}

// ─── App Lifecycle ────────────────────────────────────────────────────────────
app.whenReady().then(() => {
    app.userAgentFallback = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    createWindow();
    initWhatsApp();
    createCustomMenu();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

let selectedCampaign = null;

// ─── Custom Application Menu ──────────────────────────────────────────────────
async function createCustomMenu() {
    // Initial template while loading
    const template = [
        { label: 'File', submenu: [{ role: 'quit' }] },
        { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }] },
        { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
        { label: 'Campaigns', submenu: [{ label: 'Loading...', enabled: false }] }
    ];

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));

    try {
        const res = await fetch('https://backend-system-yr4g.onrender.com/api/campaigns/names');
        if (res.ok) {
            const data = await res.json();
            const campaigns = data.data || data;
            
            const rebuildMenu = () => {
                const campaignItems = Array.isArray(campaigns) ? campaigns.map(campaign => {
                    const label = typeof campaign === 'object' ? (campaign.campaignId || campaign._id || 'Unknown Campaign') : campaign;
                    const isSelected = selectedCampaign && (selectedCampaign._id === campaign._id);
                    return {
                        label: String(label),
                        type: 'radio',
                        checked: isSelected,
                        click: () => {
                            selectedCampaign = campaign;
                            console.log('[Menu] Selected campaign:', label);
                            rebuildMenu(); // Refresh the menu so "Start Sending" enables
                        }
                    };
                }) : [];
                
                if (campaignItems.length === 0) {
                    campaignItems.push({ label: 'No campaigns found', enabled: false });
                }

                template[3].submenu = [
                    {
                        label: selectedCampaign ? `Start Sending (${selectedCampaign.campaignId || 'Selected'})` : 'Start Sending (Select a Campaign first)',
                        enabled: !!selectedCampaign,
                        click: () => {
                            if (mainWindow && selectedCampaign) {
                                mainWindow.webContents.send('campaign-selected', selectedCampaign);
                            }
                        }
                    },
                    { type: 'separator' },
                    {
                        label: 'Search Campaign ID...',
                        click: () => {
                            if (mainWindow) {
                                mainWindow.webContents.send('search-campaigns');
                            }
                        }
                    },
                    { type: 'separator' },
                    ...campaignItems
                ];
                Menu.setApplicationMenu(Menu.buildFromTemplate(template));
            };

            rebuildMenu();
        }
    } catch (err) {
        console.error('[Menu] Failed to load campaigns:', err);
        template[3].submenu = [{ label: 'Error loading campaigns', enabled: false }];
        Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    }
}

// Handle taskbar progress
ipcMain.on('update-progress', (event, progress) => {
    if (mainWindow) {
        // progress is a value between 0.0 and 1.0. Set to -1 to remove.
        mainWindow.setProgressBar(progress);
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        if (whatsappClient) {
            whatsappClient.destroy().then(() => {
                app.quit();
            }).catch(() => {
                app.quit();
            });
        } else {
            app.quit();
        }
    }
});

// ─── IPC Handlers ─────────────────────────────────────────────────────────────
ipcMain.handle('get-status', () => {
    if (!whatsappClient || !whatsappClient.info) {
        return { connected: false };
    }
    return {
        connected: true,
        pushName: whatsappClient.info.pushname,
        phone: whatsappClient.info.wid.user
    };
});

ipcMain.handle('fetch-campaigns', async () => {
    try {
        const res = await fetch('https://backend-system-yr4g.onrender.com/api/campaigns/names');
        if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
        const data = await res.json();
        return data;
    } catch (err) {
        console.error('[WhatsApp] Failed to fetch campaigns:', err);
        return { error: true, message: err.message };
    }
});

ipcMain.handle('fetch-campaign-details', async (_event, campaignId) => {
    try {
        const res = await fetch(`https://backend-system-yr4g.onrender.com/api/campaigns/sending-sms/${campaignId}`);
        if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
        const data = await res.json();
        return data;
    } catch (err) {
        console.error('[WhatsApp] Failed to fetch campaign details:', err);
        return { error: true, message: err.message };
    }
});
