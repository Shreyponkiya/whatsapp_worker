const { contextBridge, ipcRenderer } = require('electron');

// ─── Expose a safe API to the renderer process ───────────────────────────────
contextBridge.exposeInMainWorld('whatsapp', {
    // Listen for QR code data from main process
    onQrCode: (callback) => {
        ipcRenderer.on('qr', (_event, qrData) => callback(qrData));
    },

    // Listen for status changes from main process
    onStatusChange: (callback) => {
        ipcRenderer.on('status', (_event, status) => callback(status));
    },

    // Listen for ready event with user info
    onReady: (callback) => {
        ipcRenderer.on('ready', (_event, info) => callback(info));
    },

    // Get current connection status
    getStatus: () => ipcRenderer.invoke('get-status')
});

// Handle search from native menu without using blocked window.prompt
ipcRenderer.on('search-campaigns', () => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 999999;';
    
    const dialog = document.createElement('div');
    dialog.style.cssText = 'background: white; padding: 20px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); font-family: sans-serif; display: flex; flex-direction: column; gap: 10px; min-width: 300px;';
    
    dialog.innerHTML = `
        <h3 style="margin: 0; color: #333;">Search Campaign ID</h3>
        <input type="text" id="campaign-search-input" placeholder="Enter Campaign ID..." style="padding: 8px; border: 1px solid #ccc; border-radius: 4px; font-size: 14px; outline: none; color: #333;">
        <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 10px;">
            <button id="campaign-search-cancel" style="padding: 6px 12px; border: none; background: #eee; color: #333; cursor: pointer; border-radius: 4px;">Cancel</button>
            <button id="campaign-search-submit" style="padding: 6px 12px; border: none; background: #25D366; color: white; cursor: pointer; border-radius: 4px;">Search</button>
        </div>
    `;
    
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    
    const input = document.getElementById('campaign-search-input');
    input.focus();
    
    const close = (val) => {
        if (document.body.contains(overlay)) {
            document.body.removeChild(overlay);
        }
        if (val) {
            window.alert(`Searching for Campaign ID: ${val}\n\n(Integration ready for further logic)`);
        }
    };
    
    document.getElementById('campaign-search-cancel').onclick = () => close(null);
    document.getElementById('campaign-search-submit').onclick = () => close(input.value.trim());
    input.onkeydown = (e) => { 
        if (e.key === 'Enter') close(input.value.trim()); 
        if (e.key === 'Escape') close(null); 
    };
});

// Helper: Simulate a human-like click by slightly randomizing coordinates within the element
function simulateHumanClick(element) {
    if (!element) return;
    const rect = element.getBoundingClientRect();
    // Randomize within 20% to 80% of the element's width/height to avoid edges
    const x = rect.left + rect.width * (0.2 + Math.random() * 0.6);
    const y = rect.top + rect.height * (0.2 + Math.random() * 0.6);

    const eventOpts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
    element.dispatchEvent(new MouseEvent('mousedown', eventOpts));
    element.dispatchEvent(new MouseEvent('mouseup', eventOpts));
    element.dispatchEvent(new MouseEvent('click', eventOpts));
}

// Helper: Sleep
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Helper: Simulate typing (paste) — preserves newlines as Shift+Enter for WhatsApp
async function simulateTyping(element, text) {
    if (!element) return;
    simulateHumanClick(element);
    element.focus();
    await sleep(200 + Math.random() * 300);
    
    // WhatsApp uses Draft.js or Lexical, execCommand works best for contenteditable
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
        element.value = text;
    } else {
        // Split text by newline so we can insert Shift+Enter for each line break
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].length > 0) {
                document.execCommand('insertText', false, lines[i]);
            }
            // After every line except the last, press Shift+Enter to create a new line
            if (i < lines.length - 1) {
                element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: true }));
                element.dispatchEvent(new KeyboardEvent('keypress', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: true }));
                element.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: true }));
                await sleep(50);
            }
        }
    }
    
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
}

// Helper: Safely find editable fields on screen
function getEditableFields() {
    return Array.from(document.querySelectorAll('[contenteditable="true"], input[type="text"], textarea'))
        .filter(el => {
            const rect = el.getBoundingClientRect();
            // Must be visible
            return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
        });
}

// Handle campaign selection from menu and run automation
ipcRenderer.on('campaign-selected', async (_event, campaign) => {
    const campaignId = campaign.campaignId || campaign._id;
    const message = campaign.message || '';
    
    if (!campaignId) return window.alert('Invalid Campaign Selected');
    
    // Check if the user really wants to start
    const confirm = window.confirm(`Start automation for campaign ${campaignId}?\nThis will send messages with a 1-minute delay between each.`);
    if (!confirm) return;

    try {
        const res = await ipcRenderer.invoke('fetch-campaign-details', campaignId);
        if (res && res.error) throw new Error(res.message);
        
        const campaignData = res.data || res;
        const businesses = campaignData.businessRef || [];
        const templateMessage = campaignData.message || message || 'Hello!';

        if (!Array.isArray(businesses) || businesses.length === 0) {
            return window.alert('No businesses found for this campaign.');
        }

        window.alert(`Found ${businesses.length} numbers. Starting automation in 3 seconds...`);
        await sleep(3000);

        // Start progress
        ipcRenderer.send('update-progress', 0.01);

        for (let i = 0; i < businesses.length; i++) {
            const business = businesses[i];
            const phone = business.phone || business.phoneNumber || business.contact;
            
            // Update progress (e.g., 1/10 = 0.1)
            const progress = (i + 1) / businesses.length;
            ipcRenderer.send('update-progress', progress);
            document.title = `WhatsApp - Sending (${i+1}/${businesses.length})`;
            
            if (!phone) {
                console.warn('Skipping business without phone number:', business);
                continue;
            }

            console.log(`[Automation] Processing ${i+1}/${businesses.length}: ${phone}`);

            // 0. Click the green "New Chat" (+) button first
            let newChatBtn = document.querySelector('div[title="New chat"][role="button"], button[title="New chat"], div[title="New Chat"][role="button"], button[title="New Chat"], [aria-label="New chat"], [aria-label="New Chat"]');
            
            if (!newChatBtn) {
                // Fallback: look specifically for the new chat or plus icon on the screen
                const icon = document.querySelector('span[data-icon="new-chat-outline"], span[data-icon="plus"]');
                if (icon) {
                    newChatBtn = icon.closest('[role="button"], button') || icon.parentElement;
                }
            }
            
            // Additional fallback for green plus button by checking all buttons for plus icon/text
            if (!newChatBtn) {
                const allButtons = document.querySelectorAll('button, div[role="button"]');
                for (const btn of allButtons) {
                    if (btn.querySelector('span[data-icon="plus"]') || (btn.innerHTML.includes('<svg') && btn.innerHTML.includes('plus'))) {
                         newChatBtn = btn;
                         break;
                    }
                }
            }

            if (newChatBtn) {
                simulateHumanClick(newChatBtn);
            } else {
                console.warn('Could not find the green New Chat button. Trying to proceed anyway...');
            }

            // 1. Wait for and Find the Search Box (inside the New Chat pane)
            let specificSearchBox = null;
            let searchBox = null;
            
            // Poll for up to 5 seconds to find the specific search box
            for (let attempt = 0; attempt < 10; attempt++) {
                await sleep(500);
                
                specificSearchBox = document.querySelector('[title*="Search name, number or @username"], [placeholder*="Search name, number or @username"], [title*="Search name"], [placeholder*="Search name"]');
                
                if (specificSearchBox) {
                    if (specificSearchBox.getAttribute('contenteditable') !== 'true' && specificSearchBox.tagName !== 'INPUT') {
                        // Drill down to the actual editable input
                        specificSearchBox = specificSearchBox.parentElement.querySelector('[contenteditable="true"], input') || specificSearchBox.closest('div').querySelector('[contenteditable="true"], input');
                    }
                    searchBox = specificSearchBox;
                    if (searchBox) break;
                }
            }
            
            // If still not found, only fallback if we absolutely must, but the specific one is much safer.
            if (!searchBox) {
                console.warn('Could not find the exact "Search name..." placeholder. Falling back to first editable field.');
                searchBox = getEditableFields().length > 0 ? getEditableFields()[0] : null;
            }
            
            if (searchBox) {
                // Try to clear search via the clear button first if it exists
                const clearBtn = document.querySelector('button[aria-label="Cancel search"]') || document.querySelector('span[data-icon="x-alt"]')?.closest('button');
                if (clearBtn) {
                    simulateHumanClick(clearBtn);
                    await sleep(500);
                }

                simulateHumanClick(searchBox);
                await sleep(500);
                
                // Clear existing search if any just in case
                if (searchBox.tagName === 'INPUT' || searchBox.tagName === 'TEXTAREA') {
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
                    if (nativeSetter) nativeSetter.call(searchBox, '');
                    else searchBox.value = '';
                } else {
                    document.execCommand('selectAll', false, null);
                    document.execCommand('delete', false, null);
                }
                await sleep(300);

                // Type phone number
                await simulateTyping(searchBox, phone);
                
                // Wait longer for search results (unsaved numbers take time to query WhatsApp servers)
                await sleep(3500 + Math.random() * 1000);
                
                // Check if the number is not on WhatsApp
                if (document.body.innerText.includes('No chats, contacts or messages found') || document.body.innerText.includes('No results found')) {
                    console.warn(`No WhatsApp account found for ${phone}. Skipping to next number...`);
                    
                    // Click back arrow to reset to main view before next iteration
                    const backBtn = document.querySelector('button[aria-label="Back"]') || document.querySelector('span[data-icon="back"]')?.closest('button, div[role="button"]');
                    if (backBtn) {
                        simulateHumanClick(backBtn);
                        await sleep(500);
                    }
                    
                    continue; // Skip the 1-minute wait and move directly to the next number
                }

                // Press Enter to select the first result
                searchBox.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', keyCode: 13 }));
                await sleep(1500);

                // Check if message box opened. If not, explicitly click the "Chat with..." or matching list item
                let currentEditables = getEditableFields();
                if (currentEditables.length < 2) {
                    const chatItems = Array.from(document.querySelectorAll('div[role="listitem"], div[role="row"], div[role="button"]'));
                    // Find the list item that contains the phone number (stripping spaces/dashes) or explicitly says "Chat with"
                    const cleanPhone = phone.replace(/[\s\-\+]/g, '');
                    const targetItem = chatItems.find(item => item.innerText && item.innerText.replace(/[\s\-\+]/g, '').includes(cleanPhone)) || chatItems.find(item => item.innerText && item.innerText.includes('Chat with'));
                    
                    if (targetItem) {
                        simulateHumanClick(targetItem);
                        await sleep(1500);
                    }
                }
            } else {
                console.error('Search box not found! Current fields on screen:', getEditableFields().length);
            }

            // 2. Find Message Box and Type
            // The message input box is reliably the LAST text input on the screen when a chat is open
            const allEditables = getEditableFields();
            const messageBox = allEditables.length > 1 ? allEditables[allEditables.length - 1] : null;
            
            if (messageBox) {
                // Determine message to send and inject the business name
                let textToSend = templateMessage;
                if (business.name) {
                    textToSend = textToSend.replace(/\[Business Name\]/gi, business.name);
                }
                
                await simulateTyping(messageBox, textToSend);
                await sleep(1000 + Math.random() * 500); // Wait for send button to appear

                // 3. Find and Click Send Button
                // The send button usually has aria-label="Send" or a specific icon inside
                const sendBtn = document.querySelector('button[aria-label="Send"]') || document.querySelector('span[data-icon="send"]')?.closest('button');
                if (sendBtn) {
                    simulateHumanClick(sendBtn);
                } else {
                    // Fallback to Enter key
                    messageBox.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', keyCode: 13 }));
                }
            } else {
                console.error('Message box not found! Chat may not have opened correctly.');
            }

            // Wait 1 minute before the next message, unless it's the last one
            if (i < businesses.length - 1) {
                console.log('Waiting 1 minute before next message...');
                document.title = `WhatsApp - Waiting (1 min)...`;
                // 1 min + random jitter between 1-5 seconds
                await sleep(60000 + (Math.random() * 5000));
            }
        }
        
        // Remove progress bar
        ipcRenderer.send('update-progress', -1);
        document.title = 'WhatsApp';
        window.alert(`Automation completed for campaign ${campaignId}.`);
    } catch (err) {
        ipcRenderer.send('update-progress', -1);
        document.title = 'WhatsApp';
        window.alert(`Automation Error: ${err.message}`);
    }
});

