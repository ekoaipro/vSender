/**
 * Content Script - WhatsApp Web Injected Script
 *
 * Handles chat opening/search and message sending inside WhatsApp Web.
 * Chat opening and sending are deliberately separated so background
 * orchestration can survive page reloads.
 *
 * v1.3.0 — invalid-number detection fix
 */

// Set to true only during local development
const DEBUG = false;

function isExtensionValid() {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
  } catch {
    return false;
  }
}

if (!isExtensionValid()) {
  // Extension context is invalidated or not available; do not initialize
} else {
  // If an older instance or listener was previously registered, disarm its cleanup hook
  if (typeof window.__waBulkSenderCleanup === 'function') {
    try { window.__waBulkSenderCleanup(); } catch {}
  }
  window.__waBulkSenderRuntimeId = chrome.runtime.id;
  window.waBulkSenderInjected = true;

  function dbg(...args) { if (DEBUG) console.log('[WAAutomation]', ...args); }

  function safeSendMessage(message) {
    if (!isExtensionValid()) return Promise.resolve(null);
    try {
      return chrome.runtime.sendMessage(message).catch(err => {
        if (err?.message?.includes('Extension context invalidated')) return null;
        dbg('safeSendMessage error:', err?.message);
        return null;
      });
    } catch {
      return Promise.resolve(null);
    }
  }


  const WASelectors = {
    // Compose
    messageInput: '[data-testid="conversation-compose-box-input"], div[role="textbox"][contenteditable="true"][aria-label*="Type a message"], div[role="textbox"][contenteditable="true"][data-tab="10"], footer [contenteditable="true"]',
    sendButton: '[data-testid="compose-btn-send"], footer button[aria-label="Send"], footer span[data-icon="send"], footer span[data-icon="wds-ic-send-filled"], footer span[data-icon*="send"], footer button:has(span[data-icon*="send"])',

    // Attachments & Media — selector order: testid first, then aria-label, avoid over-broad icons
    chatPanel: '#main',
    chatHeader: '[data-testid="conversation-header"], header.pane-chat-header',
    chatContactName: '[data-testid="conversation-info-header-chat-title"], #main header span[dir="auto"][title]',
    attachButton: '[data-testid="attach-menu-plus"], [data-testid="conversation-clip"], footer [data-icon="plus"], footer [data-icon="attach-menu-plus"], footer button[aria-label="Attach"], footer [data-testid="clip"]',
    mediaFileInput: 'input[type="file"][accept*="image"], input[type="file"]',
    mediaPreview: '[data-testid="media-caption-input-container"], [data-testid="media-viewer-modal"], div[data-animate-media-viewer="true"], div[role="dialog"]:has([data-testid="media-caption-input-container"])',
    mediaCaptionInput: '[data-testid="media-caption-input-container"] [contenteditable="true"], [data-testid="media-caption-input-container"] [role="textbox"], div[contenteditable="true"][aria-label*="caption" i], div[contenteditable="true"][aria-label*="Add a caption" i]',
    mediaSendButton: '[data-testid="send"], [data-testid="compose-btn-send"], span[data-icon="send"], div[role="button"][aria-label="Send"], button[aria-label="Send"], [data-testid="media-preview-send"]',

    // State detection – fallbacks are critical for WA Business
    startupScreen: '[data-testid="startup"]',
    qrCode: '[data-testid="qrcode"], canvas[aria-label="Scan me!"], [data-ref]',
    invalidNumberPopup: '[data-testid="popup-contents"], [role="dialog"]',
    okButton: '[data-testid="popup-controls-ok"], [role="dialog"] button',

    // Side panel – CRITICAL: WA Web uses #side, WA Business uses #pane-side
    sidePanel: '#side, #pane-side',

    // In-page chat opening & navigation
    newChatButton: 'button[aria-label="New chat"], [data-testid="chatlist-header-new-chat-action"], span[data-icon="new-chat-outline"], span[data-icon="chat"], button:has(span[data-icon*="chat"]), [data-testid="menu-bar-chat"]',
    newChatSearchInput: 'input[data-tab="3"], div[data-tab="3"], [role="textbox"][aria-label*="Search"], input[aria-label*="Search"], [data-testid="chat-list-search"] input',
    backButton: 'button[aria-label="Back"], span[data-icon="back"], [data-testid="back"]',

    // Left panel selectors (for injected button)
    leftPanelRailButtons: 'button[aria-label="Chats"], div[role="button"][aria-label="Chats"], [data-testid="menu-bar-chats"], [data-testid="menu-bar-chat"], span[data-icon="chats-filled"], span[data-icon="chats-outline"], span[data-icon="chat-refreshed"], button[aria-label="Status"], div[role="button"][aria-label="Status"], span[data-icon="status-outline"], span[data-icon="status-refreshed"], button[aria-label="Channels"], div[role="button"][aria-label="Channels"], span[data-icon="newsletter-outline"], button[aria-label="Communities"], div[role="button"][aria-label="Communities"], span[data-icon="community-outline"]',
    leftPanelSideHeader: '#side header, #pane-side header'
  };

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function waitForElement(selector, timeout = 10000, context = document) {
    return new Promise((resolve) => {
      if (!isExtensionValid()) {
        resolve(null);
        return;
      }
      const existing = context.querySelector(selector);
      if (existing) {
        resolve(existing);
        return;
      }

      const observer = new MutationObserver(() => {
        if (!isExtensionValid()) {
          observer.disconnect();
          resolve(null);
          return;
        }
        const el = context.querySelector(selector);
        if (el) {
          observer.disconnect();
          clearTimeout(timer);
          resolve(el);
        }
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true
      });

      const timer = setTimeout(() => {
        observer.disconnect();
        resolve(null);
      }, timeout);
    });
  }

  async function waitForCondition(checkFn, timeout = 10000, interval = 200) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      // Guard: page may have navigated away or context invalidated mid-poll
      if (!isExtensionValid() || !document.body) return null;
      try {
        const result = checkFn();
        if (result) return result;
      } catch (e) {
        // DOM may be torn down during navigation — bail safely
        dbg('waitForCondition DOM error, stopping poll', e.message);
        return null;
      }
      await sleep(interval);
    }
    return null;
  }

  async function isWhatsAppReady() {
    // Check for QR code / login screen
    const qr = document.querySelector(WASelectors.qrCode);
    if (qr) {
      dbg('QR code detected – not ready');
      return false;
    }

    // Check for startup/loading screen
    const startup = document.querySelector(WASelectors.startupScreen);
    if (startup) {
      dbg('Startup screen detected – not ready');
      return false;
    }

    // Primary: check for the side panel (#side for WA Web, #pane-side for WA Business)
    const side = document.querySelector(WASelectors.sidePanel);
    if (side) return true;

    // Fallback: check for the #app container with chat panel rendered
    const app = document.getElementById('app');
    if (app) {
      const hasChatPanel = document.querySelector(WASelectors.chatPanel);
      if (hasChatPanel) return true;
    }

    dbg('No ready indicators found');
    return false;
  }

  function dismissInvalidNumberPopup() {
    // WhatsApp reuses popup-contents for several unrelated dialogs.
    // Only classify a popup as an invalid number when its actual text
    // explicitly says the phone number is invalid or is not on WhatsApp.
    const invalidNumberPattern = /(?:invalid.{0,30}(?:phone|number)|(?:phone|number).{0,30}invalid|not on whatsapp|isn't on whatsapp|is not on whatsapp|not registered on whatsapp|doesn't have whatsapp|does not have whatsapp|couldn't find.{0,30}(?:phone|number))/i;
    const candidates = [
      ...document.querySelectorAll('[data-testid="popup-contents"], [role="dialog"]')
    ];

    for (const popup of candidates) {
      const errorText = (popup.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!errorText || !invalidNumberPattern.test(errorText)) continue;

      const okBtn = popup.querySelector('[data-testid="popup-controls-ok"], button');
      if (okBtn) okBtn.click();

      return {
        success: false,
        invalidNumber: true,
        error: errorText.slice(0, 200)
      };
    }

    return null;
  }

  /**
   * Check if an element actually contains the expected text.
   * @param {Element} element
   * @param {string} expectedText
   * @returns {boolean}
   */
  /**
   * Set text in a contenteditable element reliably for WhatsApp Web.
   * @param {Element} element - The contenteditable element
   * @param {string} text - Text to set
   * @returns {Promise<boolean>} Whether text was successfully set
   */
  async function setInputText(element, text) {
    element.focus();

    // Clear any existing content first
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        document.execCommand('insertText', false, lines[i]);
      }
      if (i < lines.length - 1) {
        element.dispatchEvent(new KeyboardEvent('keydown', {
          bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: true
        }));
      }
    }

    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));

    return !!(await waitForCondition(() => verifyInputHasText(element, text), 1500, 100));
  }

  async function simulateTyping(element, text, charDelay = 50) {
    element.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);

    for (const char of text) {
      if (char === '\n') {
        element.dispatchEvent(new KeyboardEvent('keydown', {
          bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: true
        }));
      } else {
        document.execCommand('insertText', false, char);
      }
      element.dispatchEvent(new InputEvent('input', { bubbles: true }));
      const jitter = charDelay * 0.3;
      const delay = charDelay + (Math.random() * 2 - 1) * jitter;
      await sleep(Math.max(10, delay));
    }
  }

  let currentVerifiedChat = { phone: '', name: '', timestamp: 0 };

  async function getActiveChatPhoneNumber() {
    const mainHeader = document.querySelector('#main header');
    if (!mainHeader) return null;

    // 1. Direct digits in aria-label of compose input
    const input = document.querySelector(WASelectors.messageInput);
    if (input) {
      const inputAria = input.getAttribute('aria-label') || '';
      const ariaDigits = inputAria.replace(/\D/g, '');
      if (ariaDigits.length >= 7) return ariaDigits;
    }

    // 2. Direct digits in main header text
    const headerDigits = (mainHeader.textContent || '').replace(/\D/g, '');
    if (headerDigits.length >= 7) return headerDigits;

    // 3. For saved contacts with names, peek at profile details
    const profileBtn = mainHeader.querySelector('[data-testid="conversation-info-header"]')
      || mainHeader.querySelector('div[role="button"][title="Profile details"]');
    if (!profileBtn) return null;

    profileBtn.click();
    await sleep(400);

    const drawer = document.querySelector('[data-testid="drawer-right"], [data-testid="contact-info-drawer"], section');
    const drawerText = drawer ? (drawer.innerText || drawer.textContent || '') : '';

    // Immediately close profile drawer
    const closeBtn = document.querySelector('[data-testid="btn-closer"], button[aria-label="Close"]');
    if (closeBtn) {
      if (typeof closeBtn.click === 'function') closeBtn.click();
      simulateClick(closeBtn);
    }

    // Extract phone numbers from drawer text (e.g. +971 52 159 9191)
    const matches = drawerText.match(/\+?\d[\d\s-]{7,18}\d/g) || [];
    for (const m of matches) {
      const d = m.replace(/\D/g, '');
      if (d.length >= 7 && d.length <= 15) return d;
    }

    return null;
  }

  function isChatAlreadyOpen(digits) {
    const rawTarget = String(digits || '').replace(/\D/g, '');
    if (!rawTarget || rawTarget.length < 7) return false;
    const last7Target = rawTarget.slice(-7);

    // Check 1: Message input aria-label (e.g. "Type a message to +971 52 184 5172")
    const input = document.querySelector(WASelectors.messageInput);
    if (input) {
      const inputAria = input.getAttribute('aria-label') || '';
      const ariaDigits = inputAria.replace(/\D/g, '');
      if (ariaDigits.length >= 7 && (ariaDigits.includes(last7Target) || ariaDigits.includes(rawTarget))) {
        return true;
      }
    }

    // Check 2: Active chat header contact title / title attribute
    const titleEl = document.querySelector(WASelectors.chatContactName)
      || document.querySelector('#main header [title]')
      || document.querySelector('#main header span[dir="auto"]');
    if (titleEl) {
      const titleText = titleEl.getAttribute('title') || titleEl.textContent || '';
      const titleDigits = titleText.replace(/\D/g, '');
      if (titleDigits.length >= 7 && (titleDigits.includes(last7Target) || titleDigits.includes(rawTarget))) {
        return true;
      }
    }

    // Check 3: Full main header text
    const mainHeader = document.querySelector('#main header');
    if (mainHeader) {
      const headerText = mainHeader.textContent || '';
      const headerDigits = headerText.replace(/\D/g, '');
      if (headerDigits.length >= 7 && (headerDigits.includes(last7Target) || headerDigits.includes(rawTarget))) {
        return true;
      }
    }

    // Check 4: Tracked active verified chat
    if (currentVerifiedChat.phone === rawTarget && currentVerifiedChat.name && mainHeader) {
      if (mainHeader.textContent.includes(currentVerifiedChat.name)) {
        return true;
      }
    }

    return false;
  }

  async function isChatOpenOrVerify(digits) {
    const rawTarget = String(digits || '').replace(/\D/g, '');
    if (!rawTarget || rawTarget.length < 7) return false;

    // Fast check first
    if (isChatAlreadyOpen(rawTarget)) return true;

    // If chat is open but has a contact name with no digits, verify via profile details
    const activePhone = await getActiveChatPhoneNumber();
    if (activePhone) {
      const last7Target = rawTarget.slice(-7);
      if (activePhone.includes(rawTarget) || activePhone.includes(last7Target)) {
        const headerTitle = document.querySelector(WASelectors.chatContactName)?.textContent?.trim() || '';
        currentVerifiedChat = { phone: rawTarget, name: headerTitle, timestamp: Date.now() };
        return true;
      }
    }

    return false;
  }


  function setElementInputValue(inputEl, text) {
    if (!inputEl) return;
    inputEl.focus();
    if (inputEl.tagName === 'INPUT') {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) {
        nativeSetter.call(inputEl, text);
      } else {
        inputEl.value = text;
      }
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, text);
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function clickBackButton() {
    const backBtn = document.querySelector(WASelectors.backButton)?.closest('button')
      || document.querySelector(WASelectors.backButton);
    if (backBtn) {
      if (typeof backBtn.click === 'function') backBtn.click();
      simulateClick(backBtn);
    }
  }

  async function openChatViaNewChat(digits) {
    const rawDigits = String(digits || '').replace(/\D/g, '');
    if (!rawDigits || rawDigits.length < 7) return null;
    const last7Target = rawDigits.slice(-7);

    // 1. Close any existing drawer or modals before clicking
    clickBackButton();
    await sleep(300);

    // 2. Find and click "New chat" button
    let newChatBtn = document.querySelector(WASelectors.newChatButton);
    if (newChatBtn) {
      newChatBtn = newChatBtn.closest('button') || newChatBtn;
      simulateClick(newChatBtn);
    } else {
      dbg('New chat button not found');
      return null;
    }

    // 3. Wait for the New Chat drawer with its search input
    let backBtn = null;
    let drawer = null;
    let searchInput = null;
    const drawerStart = Date.now();

    while (Date.now() - drawerStart < 5000) {
      backBtn = document.querySelector('button[aria-label="Back"]');
      if (backBtn) {
        drawer = backBtn.closest('div.copyable-area, div[tabindex="-1"], div:has(> header)') || backBtn.parentElement;
        if (drawer) {
          const inputs = Array.from(drawer.querySelectorAll('input[role="textbox"], input'));
          searchInput = inputs.find(inp => {
            const placeholder = (inp.placeholder || inp.getAttribute('aria-label') || '').toLowerCase();
            return placeholder.includes('search') || placeholder.includes('name') || placeholder.includes('number');
          }) || inputs[0];

          if (searchInput && searchInput.offsetParent !== null) break;
        }
      }
      await sleep(150);
    }

    if (!drawer || !searchInput) {
      dbg('New chat search input not found in drawer');
      clickBackButton();
      return null;
    }

    await sleep(200);
    setElementInputValue(searchInput, rawDigits);

    // 4. Wait for search results inside drawer and click matching candidate
    const searchStart = Date.now();
    let matchingCandidate = null;
    let candidateName = '';

    while (Date.now() - searchStart < 12000) {
      const invalid = dismissInvalidNumberPopup();
      if (invalid) {
        clickBackButton();
        return invalid;
      }

      // Check if "No results found" is displayed
      const textNodes = Array.from(drawer.querySelectorAll('h1, h2, [role="heading"], div, span'));
      const noResults = textNodes.some(h => {
        const t = (h.textContent || '').toLowerCase();
        return t.includes('no results found') || t.includes('no contacts found');
      });
      if (noResults) {
        clickBackButton();
        return {
          success: false,
          invalidNumber: true,
          error: `Phone number ${rawDigits} is not registered on WhatsApp`
        };
      }

      // Query candidate elements, strictly excluding "New group", "New contact", etc.
      const candidateEls = Array.from(drawer.querySelectorAll(
        'div[data-testid="cell-frame-container"]'
      )).filter(el => {
        const testid = (el.getAttribute('data-testid') || '').toLowerCase();
        if (testid.includes('new-group') || testid.includes('new-contact') || testid.includes('new-community') || testid.includes('new-broadcast')) {
          return false;
        }
        const text = (el.textContent || '').trim().toLowerCase();
        if (text === 'new group' || text === 'new contact' || text === 'new community' || text === 'new business broadcast') {
          return false;
        }
        return true;
      });

      // Find matching candidate by digits
      let candidate = candidateEls.find(c => {
        const textDigits = (c.textContent || '').replace(/\D/g, '');
        return textDigits && (textDigits.includes(rawDigits) || textDigits.includes(last7Target));
      });

      // If exactly 1 candidate and search had time to filter (> 500ms)
      if (!candidate && candidateEls.length === 1 && (Date.now() - searchStart > 500)) {
        candidate = candidateEls[0];
      }

      if (candidate) {
        matchingCandidate = candidate;
        candidateName = candidate.querySelector('[data-testid="cell-frame-title"], [title]')?.textContent?.trim()
          || candidate.textContent.trim();
        dbg(`Found candidate in drawer for ${rawDigits}: "${candidateName}"`);
        break;
      }

      await sleep(250);
    }

    if (!matchingCandidate) {
      clickBackButton();
      return null;
    }

    // 5. Open candidate: press Enter on search input AND click candidate
    triggerEnterKey(searchInput);

    const clickable = matchingCandidate.closest('div[role="button"]')
      || matchingCandidate.querySelector('[role="button"]')
      || matchingCandidate;
    simulateClick(clickable);

    // 6. Positively wait for drawer to close AND chat window to be active for THIS contact
    const switched = await waitForCondition(() => {
      const hasBack = !!document.querySelector('button[aria-label="Back"]');
      if (hasBack) return false;

      const directMatch = isChatAlreadyOpen(rawDigits);
      const nameMatch = candidateName && (document.querySelector('#main header')?.textContent || '').includes(candidateName);
      return directMatch || nameMatch;
    }, 8000, 200);

    if (switched) {
      currentVerifiedChat = { phone: rawDigits, name: candidateName, timestamp: Date.now() };
      dbg(`Chat opened successfully via New Chat for ${rawDigits} (${candidateName})`);
      await sleep(500); // Allow chat header & DOM to stabilize
      return { success: true, method: 'new_chat_search', phone: rawDigits, name: candidateName };
    }

    clickBackButton();
    return null;
  }

  async function openChatViaSideSearch(digits) {
    const rawDigits = String(digits || '').replace(/\D/g, '');
    if (!rawDigits || rawDigits.length < 7) return null;
    const last7Target = rawDigits.slice(-7);

    const sidePanel = document.querySelector(WASelectors.sidePanel);
    if (!sidePanel) return null;

    const sideInput = sidePanel.querySelector('input[data-tab="3"], [role="textbox"]');
    if (!sideInput) return null;

    setElementInputValue(sideInput, rawDigits);

    const start = Date.now();

    while (Date.now() - start < 8000) {
      const invalid = dismissInvalidNumberPopup();
      if (invalid) return invalid;

      const cells = Array.from(sidePanel.querySelectorAll('div[data-testid="cell-frame-container"][role="button"], [role="gridcell"], [role="listitem"]'));
      for (const cell of cells) {
        const textDigits = (cell.textContent || '').replace(/\D/g, '');
        if (textDigits && (textDigits.includes(rawDigits) || textDigits.includes(last7Target))) {
          const clickable = cell.closest('[role="button"]') || cell;
          simulateClick(clickable);

          const switched = await waitForCondition(() => {
            return isChatAlreadyOpen(rawDigits);
          }, 8000, 200);

          if (switched) {
            dbg(`Chat opened successfully via Side Search for ${rawDigits}`);
            currentVerifiedChat = { phone: rawDigits, name: '', timestamp: Date.now() };
            await sleep(500);
            return { success: true, method: 'side_search' };
          }
        }
      }
      await sleep(250);
    }

    return null;
  }

  async function handleOpenChat(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits || digits.length < 7) {
      return { success: false, error: 'Invalid phone number provided' };
    }

    // 1. Check if chat is already active for this recipient
    if (await isChatOpenOrVerify(digits)) {
      dbg(`Chat for ${digits} is already active`);
      return { success: true, method: 'already_open' };
    }

    // 2. Try New Chat in-page automation (supports saved & unsaved numbers)
    const newChatResult = await openChatViaNewChat(digits);
    if (newChatResult?.success) return newChatResult;
    if (newChatResult?.invalidNumber) return newChatResult;

    // 3. Fallback: Try main side panel search
    const sideResult = await openChatViaSideSearch(digits);
    if (sideResult?.success) return sideResult;
    if (sideResult?.invalidNumber) return sideResult;

    // 4. Final verification: only declare success if the chat actually matches
    if (await isChatOpenOrVerify(digits)) {
      return { success: true, method: 'verified_open' };
    }

    return {
      success: false,
      error: `Could not open chat for ${digits} in WhatsApp Web`
    };
  }

  async function sendTextMessage(message, humanTyping = false) {
    const input = await waitForElement(WASelectors.messageInput, 10000);
    if (!input) return { success: false, error: 'Message input not found' };

    input.click();
    input.focus();
    await sleep(300);

    if (humanTyping) {
      await simulateTyping(input, message, 40);
    } else {
      const insertSuccess = await setInputText(input, message);
      if (!insertSuccess) return { success: false, error: 'Message text could not be verified' };
    }

    await sleep(300);

    // Step 1: Attempt to send via Send button click (single click only)
    const sendBtn = await waitForElement(WASelectors.sendButton, 5000);
    if (sendBtn) {
      const clickTarget = sendBtn.closest('button') || sendBtn.closest('[role="button"]') || sendBtn;
      if (typeof clickTarget.click === 'function') {
        clickTarget.click();
      } else {
        clickTarget.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
    } else {
      // Fallback: If no send button appeared, trigger Enter key once on the input
      triggerEnterKey(input);
    }

    // Step 2: Wait for input text to clear (indicates message was consumed and sent by WhatsApp)
    let inputCleared = await waitForCondition(() => {
      const curInput = document.querySelector(WASelectors.messageInput);
      if (!curInput) return true;
      const curText = (curInput.textContent || curInput.innerText || '').trim();
      return curText === '';
    }, 4000, 150);

    // Step 3: If input is still not cleared after 4s, try a single Enter keypress as fallback
    if (!inputCleared) {
      dbg('Input still has text after send button click, trying single Enter keypress fallback');
      const curInput = document.querySelector(WASelectors.messageInput);
      if (curInput) {
        curInput.focus();
        triggerEnterKey(curInput);
      }
      inputCleared = await waitForCondition(() => {
        const cur = document.querySelector(WASelectors.messageInput);
        if (!cur) return true;
        return (cur.textContent || cur.innerText || '').trim() === '';
      }, 3000, 150);
    }

    if (!inputCleared) {
      return { success: false, error: 'Message input did not clear after send attempt' };
    }

    await sleep(800);
    return { success: true };
  }

  function verifyInputHasText(element, expectedText) {
    const currentText = (element.textContent || element.innerText || '').trim();
    const currentHtml = (element.innerHTML || '').replace(/<[^>]+>/g, ' ').trim();
    const strippedExpected = expectedText.replace(/\s+/g, '').substring(0, 30);
    const strippedCurrent = currentText.replace(/\s+/g, '');
    const strippedHtml = currentHtml.replace(/\s+/g, '');
    const found = strippedCurrent.includes(strippedExpected) || strippedHtml.includes(strippedExpected);
    if (!found) {
      dbg('verifyInputHasText check:', {
        expected: strippedExpected,
        current: strippedCurrent.substring(0, 50),
        html: strippedHtml.substring(0, 50)
      });
    }
    return found;
  }

  function dataUrlToFile(dataUrl, filename = 'image.png') {
    try {
      const arr = dataUrl.split(',');
      if (arr.length < 2) return null;
      const mimeMatch = arr[0].match(/:(.*?);/);
      const mime = mimeMatch ? mimeMatch[1] : 'image/png';
      const bstr = atob(arr[1]);
      let n = bstr.length;
      const u8arr = new Uint8Array(n);
      while (n--) {
        u8arr[n] = bstr.charCodeAt(n);
      }
      return new File([u8arr], filename, { type: mime });
    } catch (err) {
      dbg('dataUrlToFile conversion error:', err);
      return null;
    }
  }

  function simulateClick(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clientX = rect.left + (rect.width > 0 ? rect.width / 2 : 10);
    const clientY = rect.top + (rect.height > 0 ? rect.height / 2 : 10);

    const pointerOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
      pointerId: 1,
      isPrimary: true
    };

    const mouseOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1
    };

    if (typeof PointerEvent !== 'undefined') {
      try {
        el.dispatchEvent(new PointerEvent('pointerover', pointerOpts));
        el.dispatchEvent(new PointerEvent('pointerenter', pointerOpts));
        el.dispatchEvent(new PointerEvent('pointerdown', pointerOpts));
        el.dispatchEvent(new PointerEvent('pointerup', { ...pointerOpts, buttons: 0 }));
      } catch (e) {
        dbg('PointerEvent dispatch error:', e.message);
      }
    }

    if (typeof MouseEvent !== 'undefined') {
      try {
        el.dispatchEvent(new MouseEvent('mouseover', mouseOpts));
        el.dispatchEvent(new MouseEvent('mouseenter', mouseOpts));
        el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
        el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));
      } catch (e) {
        dbg('MouseEvent dispatch error:', e.message);
      }
    }

    if (typeof el.click === 'function') {
      el.click();
    } else if (typeof MouseEvent !== 'undefined') {
      try {
        el.dispatchEvent(new MouseEvent('click', { ...mouseOpts, buttons: 0 }));
      } catch (e) {
        dbg('MouseEvent click dispatch error:', e.message);
      }
    }
  }

  function triggerEnterKey(el) {
    if (!el) return;
    const enterOpts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
    el.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
    el.dispatchEvent(new KeyboardEvent('keyup', enterOpts));
  }

  function isMediaModalActive() {
    // 1. Caption input container or contenteditable caption element (unique to media preview)
    const captionContainer = document.querySelector('[data-testid="media-caption-input-container"]');
    if (captionContainer && captionContainer.isConnected) {
      const rect = captionContainer.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }

    const captionInput = document.querySelector('div[contenteditable="true"][aria-label*="caption" i], div[contenteditable="true"][aria-label*="Add a caption" i]');
    if (captionInput && captionInput.isConnected) {
      const rect = captionInput.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }

    // 2. Media editor tools (crop, draw, undo) which only exist in the media modal
    const editorTool = document.querySelector('span[data-icon="media-editor-crop"], span[data-icon="crop"], span[data-icon="media-draw-tool"], span[data-icon="media-undo"]');
    if (editorTool && editorTool.isConnected) {
      const rect = editorTool.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }

    // 3. Media viewer modal or animated container
    const mediaModal = document.querySelector('[data-testid="media-viewer-modal"], div[data-animate-media-viewer="true"]');
    if (mediaModal && mediaModal.isConnected) {
      const rect = mediaModal.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }

    // 4. Send button specifically for media preview
    const mediaSend = document.querySelector('[data-testid="media-preview-send"]');
    if (mediaSend && mediaSend.isConnected) {
      const rect = mediaSend.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }

    return false;
  }

  function getMediaModalContainer() {
    const anchor = document.querySelector('[data-testid="media-caption-input-container"]')
      || document.querySelector('div[contenteditable="true"][aria-label*="caption" i]')
      || document.querySelector('span[data-icon="media-editor-crop"]')
      || document.querySelector('[data-testid="media-viewer-modal"]')
      || document.querySelector('div[data-animate-media-viewer="true"]');

    if (!anchor || !anchor.isConnected) return null;

    const rect = anchor.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return null;

    let cur = anchor;
    let modalWrapper = anchor;
    while (cur && cur !== document.body && cur.id !== 'main') {
      if (cur.getAttribute('role') === 'dialog' || cur.dataset?.animateMediaViewer === 'true' || cur.getAttribute('data-testid') === 'media-viewer-modal') {
        return cur;
      }
      modalWrapper = cur;
      cur = cur.parentElement;
    }
    return modalWrapper;
  }

  function findMediaSendButton() {
    const selectors = [
      '[data-testid="send"]',
      '[data-testid="compose-btn-send"]',
      '[data-testid="media-preview-send"]',
      'div[role="button"][aria-label="Send"]',
      'button[aria-label="Send"]',
      'span[data-icon="send"]',
      'span[data-icon="send-light"]',
      'span[data-icon="wds-ic-send-filled"]',
      'span[data-icon="wds-ic-send-outline"]',
      'span[data-icon*="send"]',
      'div[role="button"]:has(span[data-icon*="send"])',
      'button:has(span[data-icon*="send"])',
      'div[data-tab="11"]'
    ];

    // 1. Search inside active media preview container first
    const container = getMediaModalContainer();
    if (container) {
      for (const sel of selectors) {
        try {
          const found = container.querySelectorAll(sel);
          for (const el of found) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              return el;
            }
          }
        } catch {}
      }
    }

    // 2. Global search: pick the last visible send button strictly outside #main footer
    const all = document.querySelectorAll(selectors.join(','));
    for (let i = all.length - 1; i >= 0; i--) {
      const el = all[i];
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        if (!el.closest('#main footer') && !el.closest('footer')) {
          return el;
        }
      }
    }

    return null;
  }

  async function sendMediaMessage(media, caption = '', humanTyping = false) {
    if (!media || !media.dataUrl) {
      return { success: false, error: 'No media data provided' };
    }

    const file = dataUrlToFile(media.dataUrl, media.filename || 'image.png');
    if (!file) {
      return { success: false, error: 'Failed to parse image data' };
    }

    dbg('Preparing media file:', file.name, file.type, file.size);

    // 1. First attempt: Dispatch synthetic paste event with ClipboardEvent & DataTransfer
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);

    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer
    });

    const chatTarget = document.querySelector(WASelectors.messageInput)
      || document.querySelector(WASelectors.chatPanel)
      || document.body;

    if (chatTarget.focus) chatTarget.focus();
    chatTarget.dispatchEvent(pasteEvent);

    // 2. Check if media preview appears
    let previewOpened = await waitForCondition(() => isMediaModalActive(), 4000, 200);

    // Fallback: If paste didn't trigger preview, try clicking Attach menu and file input
    if (!previewOpened) {
      dbg('Paste did not trigger media preview, trying attach button fallback');
      const attachBtn = document.querySelector(WASelectors.attachButton);
      if (attachBtn) {
        const clickTarget = attachBtn.closest('button') || attachBtn.closest('[role="button"]') || attachBtn;
        simulateClick(clickTarget);
        await sleep(600);

        const fileInput = document.querySelector(WASelectors.mediaFileInput);
        if (fileInput) {
          try {
            fileInput.files = dataTransfer.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            fileInput.dispatchEvent(new Event('input', { bubbles: true }));
          } catch (e) {
            dbg('Failed to assign fileInput.files:', e.message);
          }
        }
      }

      previewOpened = await waitForCondition(() => isMediaModalActive(), 6000, 300);
    }

    if (!previewOpened) {
      return { success: false, error: 'Media preview dialog did not appear' };
    }

    dbg('Media preview opened successfully');
    await sleep(800);

    let captionInputEl = null;
    // 3. Inject caption if provided
    if (caption && caption.trim()) {
      captionInputEl = await waitForElement(WASelectors.mediaCaptionInput, 5000);
      if (captionInputEl) {
        captionInputEl.focus();
        await sleep(200);
        if (humanTyping) {
          await simulateTyping(captionInputEl, caption, 35);
        } else {
          await setInputText(captionInputEl, caption);
        }
        await sleep(500);
      } else {
        dbg('Caption input not found, continuing without caption');
      }
    }

    // 4. Dispatch send action
    dbg('Dispatching media send action');
    const mediaSendBtn = findMediaSendButton();
    let sendDispatched = false;

    if (mediaSendBtn) {
      const sendTarget = mediaSendBtn.closest('button')
        || mediaSendBtn.closest('[role="button"]')
        || mediaSendBtn.parentElement
        || mediaSendBtn;
      simulateClick(sendTarget);
      sendDispatched = true;
    } else if (captionInputEl && captionInputEl.isConnected) {
      captionInputEl.focus();
      triggerEnterKey(captionInputEl);
      sendDispatched = true;
    }

    if (!sendDispatched) {
      return { success: false, error: 'Could not locate send button or caption input to dispatch media' };
    }

    // 5. Positively wait for media preview modal to unmount / dismiss
    // Generous 12s timeout allows WhatsApp to process media and upload
    let modalDismissed = await waitForCondition(() => !isMediaModalActive(), 12000, 300);

    // If modal is still lingering after 12s, attempt a single fallback send dispatch
    if (!modalDismissed && isMediaModalActive()) {
      dbg('Modal still active after 12s, trying fallback send click once');
      const retryBtn = findMediaSendButton();
      if (retryBtn) {
        const retryTarget = retryBtn.closest('button') || retryBtn.closest('[role="button"]') || retryBtn;
        simulateClick(retryTarget);
      } else if (captionInputEl && captionInputEl.isConnected) {
        captionInputEl.focus();
        triggerEnterKey(captionInputEl);
      }
      modalDismissed = await waitForCondition(() => !isMediaModalActive(), 6000, 300);
    }

    if (isMediaModalActive()) {
      return { success: false, error: 'Media preview dialog did not close after sending' };
    }

    dbg('Media send completed successfully');

    // Safety buffer for WhatsApp CDN upload and DOM stabilization
    await sleep(1500);

    return { success: true };
  }

  async function handleMessage(message) {
    const { type, payload = {} } = message;
    switch (type) {
      case 'CHECK_READY': return { ready: await isWhatsAppReady() };
      case 'OPEN_CHAT': return handleOpenChat(payload.phone);
      case 'SEND_IN_CURRENT_CHAT': {
        const expectedDigits = payload.expectedPhone ? String(payload.expectedPhone).replace(/\D/g, '') : '';
        const now = Date.now();

        // Global DOM & window-level lock: Drop any concurrent/duplicate send calls
        if (
          window.__vsenderGlobalSending ||
          document.documentElement.dataset.vsenderSending === 'true' ||
          (expectedDigits && window.__vsenderLastSendPhone === expectedDigits && now - (window.__vsenderLastSendTime || 0) < 4000)
        ) {
          dbg('Duplicate send call suppressed by global lock/debounce for recipient:', expectedDigits);
          return { success: true, deduped: true };
        }

        window.__vsenderGlobalSending = true;
        window.__vsenderLastSendPhone = expectedDigits;
        window.__vsenderLastSendTime = now;
        document.documentElement.dataset.vsenderSending = 'true';

        try {
          if (expectedDigits) {
            const isVerified = await isChatOpenOrVerify(expectedDigits);
            if (!isVerified) {
              dbg(`Safety abort: Active chat does not match expected recipient ${expectedDigits}`);
              return {
                success: false,
                error: `Chat recipient mismatch: active conversation does not match target ${expectedDigits}`
              };
            }
          }
          if (payload.media && payload.media.dataUrl) {
            return await sendMediaMessage(payload.media, payload.text || '', payload.humanTyping === true);
          }
          return await sendTextMessage(payload.text || '', payload.humanTyping === true);
        } finally {
          setTimeout(() => {
            window.__vsenderGlobalSending = false;
            document.documentElement.dataset.vsenderSending = 'false';
          }, 1200);
        }
      }
      case 'PING': return { pong: true, timestamp: Date.now() };
      default: return { success: false, error: `Unknown message type: ${type}` };
    }
  }

  if (isExtensionValid() && chrome.runtime?.onMessage) {
    if (window.__waBulkSenderMessageListener) {
      try { chrome.runtime.onMessage.removeListener(window.__waBulkSenderMessageListener); } catch {}
    }
    const messageListener = (message, sender, sendResponse) => {
      if (!isExtensionValid()) return false;
      handleMessage(message).then(sendResponse).catch(err => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    };
    window.__waBulkSenderMessageListener = messageListener;
    chrome.runtime.onMessage.addListener(messageListener);
  }

  function findLeftPanelTarget() {
    // 1. Primary: WhatsApp Web Left Navigation Rail (vertical rail on far left)
    const railButtons = document.querySelectorAll(WASelectors.leftPanelRailButtons);
    for (const el of railButtons) {
      const btn = el.closest('button, [role="button"]') || el;
      if (!btn) continue;

      let cur = btn;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const parent = cur.parentElement;
        if (!parent) break;
        // Check if parent contains multiple rail navigation items
        const navButtons = parent.querySelectorAll(
          'button, [role="button"], span[data-icon*="chat"], span[data-icon*="status"], span[data-icon*="community"], span[data-icon*="newsletter"]'
        );
        if (navButtons.length > 1) {
          return {
            type: 'rail',
            container: parent,
            referenceNode: null,
            placement: 'append'
          };
        }
        cur = parent;
      }

      if (btn.parentElement) {
        return {
          type: 'rail',
          container: btn.parentElement,
          referenceNode: null,
          placement: 'append'
        };
      }
    }

    // 2. Secondary: Left side panel header options (#side header or #pane-side header)
    const sideHeader = document.querySelector(WASelectors.leftPanelSideHeader);
    if (sideHeader) {
      const optionsContainer = sideHeader.querySelector(
        '[data-testid="chatlist-header-options-container"], [role="toolbar"], div:has(button[aria-label="New chat"]), div:has(span[data-icon="new-chat-outline"])'
      );
      if (optionsContainer) {
        return {
          type: 'side_header_options',
          container: optionsContainer,
          placement: 'prepend'
        };
      }
      return {
        type: 'side_header',
        container: sideHeader,
        placement: 'append'
      };
    }

    // 3. Fallback: New chat button inside #side
    const newChat = document.querySelector('#side button[aria-label="New chat"], #side span[data-icon="new-chat-outline"]')?.closest('button');
    if (newChat && newChat.parentElement) {
      return {
        type: 'side_new_chat',
        container: newChat.parentElement,
        referenceNode: newChat,
        placement: 'before'
      };
    }

    return null;
  }

  function injectBulkSenderButton() {
    const existingBtn = document.getElementById('wa-bulk-sender-btn');
    if (existingBtn) {
      if (existingBtn.isConnected) {
        // If currently in a fallback side_header location, but the left rail is now available, upgrade to rail
        if (!existingBtn.classList.contains('vsender-target-rail')) {
          const railButtons = document.querySelectorAll(WASelectors.leftPanelRailButtons);
          if (railButtons.length > 0) {
            existingBtn.remove();
          } else {
            return;
          }
        } else {
          return;
        }
      } else {
        existingBtn.remove();
      }
    }

    const targetInfo = findLeftPanelTarget();
    if (!targetInfo || !targetInfo.container) return;

    const buttonWrapper = document.createElement('div');
    buttonWrapper.id = 'wa-bulk-sender-btn';
    buttonWrapper.className = `vsender-target-${targetInfo.type}`;
    buttonWrapper.title = 'vSender - Bulk Sender';

    const iconUrl = isExtensionValid() ? chrome.runtime.getURL('icons/icon48.png') : '';

    buttonWrapper.innerHTML = `
      <button class="vsender-btn" type="button" aria-label="vSender - Bulk Sender" title="vSender - Bulk Sender">
        <img src="${iconUrl}" alt="vSender" class="vsender-icon-img" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='block';" />
        <svg class="vsender-icon-svg" viewBox="0 0 24 24" fill="#25D366">
          <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/>
        </svg>
      </button>
    `;

    buttonWrapper.querySelector('button').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      safeSendMessage({ type: 'OPEN_POPUP' });
    });

    if (targetInfo.placement === 'prepend') {
      targetInfo.container.prepend(buttonWrapper);
    } else if (targetInfo.placement === 'before' && targetInfo.referenceNode) {
      targetInfo.container.insertBefore(buttonWrapper, targetInfo.referenceNode);
    } else {
      targetInfo.container.appendChild(buttonWrapper);
    }
  }

  async function init() {
    if (!isExtensionValid()) return;
    dbg('Content script loaded');

    if (await isWhatsAppReady()) {
      injectBulkSenderButton();
    }

    const observer = new MutationObserver(() => {
      if (!isExtensionValid()) {
        observer.disconnect();
        return;
      }
      const existing = document.getElementById('wa-bulk-sender-btn');
      if (!existing || (!existing.classList.contains('vsender-target-rail') && document.querySelector(WASelectors.leftPanelRailButtons))) {
        if (findLeftPanelTarget()) injectBulkSenderButton();
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true
    });

    window.__waBulkSenderCleanup = () => {
      try { observer.disconnect(); } catch {}
      if (window.__waBulkSenderMessageListener && chrome.runtime?.onMessage) {
        try { chrome.runtime.onMessage.removeListener(window.__waBulkSenderMessageListener); } catch {}
        window.__waBulkSenderMessageListener = null;
      }
      const existingBtn = document.getElementById('wa-bulk-sender-btn');
      if (existingBtn) existingBtn.remove();
    };

    safeSendMessage({ type: 'CONTENT_SCRIPT_READY' });
  }

  init();
}
