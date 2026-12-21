/**
 * Apsara AI - Tool Functions
 * This module contains all the tool/function implementations that Apsara can use
 * 
 * SYSTEM DEPENDENCIES (for clipboard and screenshot tools):
 * 
 * Linux:
 *   - Omarchy / Wayland: grim, slurp, wl-clipboard, wtype, ydotool, hyprctl
 *   - X11 fallback: gnome-screenshot/scrot, xclip/xsel, xdotool
 *
 * macOS:
 *   - All tools are built-in (screencapture, pbcopy, pbpaste, osascript)
 *   - No additional installation required
 * 
 * Windows:
 *   - All tools use built-in PowerShell cmdlets
 *   - Requires PowerShell 5.1+ and .NET Framework
 *   - No additional installation required
 */

let nodemailerModule = null;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const { GoogleGenAI } = require('@google/genai');
const {
  captureScreenshotLinux,
  copyClipboardLinux,
  getClipboardLinux,
  pasteClipboardLinux,
  computerUseLinux,
  getOmarchySystemInfo,
  hyprlandControl,
  omarchyControl,
  omarchyPluginBridge,
} = require('./omarchy');
const {
  runBackgroundAgent,
  listAgents,
  getAgentStatus,
  cancelAgent,
} = require('./agents');
const { resolveGeminiApiKey } = require('./models');

const execAsync = promisify(exec);
const TOOLS_CONFIG_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'tools-config.json');

// Structured debug configuration (per-feature)
const DEBUG = {
  tools: process.env.DEBUG_TOOLS === 'true',
  email: process.env.DEBUG_EMAIL === 'true',
  clipboard: process.env.DEBUG_CLIPBOARD === 'true',
  memory: process.env.DEBUG_MEMORY === 'true'
};

const debugLog = (scope, ...args) => {
  if (DEBUG[scope]) {
    console.log(`[DEBUG:${scope.toUpperCase()}]`, ...args);
  }
};

// Tool enable/disable allowlist. Keep powerful destructive/shell tools opt-in while
// enabling Gemini 4 Agents & safe Omarchy controls by default.
let ENABLED_TOOLS = {
  googleSearch: false,

  // Core Gemini 4 & Deep Research
  delegate_gemini4_agent: true,
  run_deep_research: true,
  manage_background_agents: true,

  // Core Omarchy OS & Hyprland
  omarchy_system_info: true,
  hyprland_control: true,
  omarchy_control: true,
  omarchy_plugin_bridge: true,

  // Opt-in desktop utilities
  take_screenshot: false,
  clipboard: false,
  memory: false,
  files: false,
  open_url: false,
  generate_image: false,
  send_email_to_shubharthak: false,
  computer_use: false,

  // Core Live Vision & Theme
  share_screen: true,
  share_camera: true,
  change_theme: true,
  bye: true,
};

// Curated essential tool metadata for UI display (with async behavior support)
const TOOL_METADATA = {
  googleSearch: { name: 'Google Search', description: 'Live web grounding (paid tier)', async: false },
  delegate_gemini4_agent: { name: 'Gemini 4 Agent', description: 'Delegate coding/reasoning to Hydrogen, Neon, Carbon, Argon or Antigravity', async: true },
  run_deep_research: { name: 'Deep Research', description: 'Autonomous cited web research via Deep Research Agent', async: true },
  manage_background_agents: { name: 'Manage Agents', description: 'List, read output, or cancel background agent runs', async: false },
  omarchy_system_info: { name: 'Omarchy Status', description: 'Inspect active window, workspaces, monitors, GPU & Omarchy theme', async: false },
  hyprland_control: { name: 'Hyprland Control', description: 'Switch workspaces, focus/move/fullscreen/close windows, launch apps', async: false },
  omarchy_control: { name: 'Omarchy Control', description: 'Switch OS theme, notify-send alerts & launch Omarchy utilities', async: true },
  omarchy_plugin_bridge: { name: 'Omarchy Plugins', description: 'Control facecam-lock, game-manager, monitor-play & theme-manager', async: false },
  take_screenshot: { name: 'Screenshot', description: 'Capture screen (grim/slurp on Wayland)', async: true },
  clipboard: { name: 'Clipboard', description: 'Copy, read, or paste system clipboard (wl-copy/wl-paste)', async: false },
  memory: { name: 'Memory', description: 'Save, recall, or clear persistent user notes', async: false },
  files: { name: 'Files', description: 'Read, list, write, or append local files', async: false },
  open_url: { name: 'Open URL', description: 'Open websites in default browser', async: true },
  generate_image: { name: 'Generate Image', description: 'AI image generation (Nano Banana)', async: true },
  send_email_to_shubharthak: { name: 'Send Email', description: 'Send emails with optional attachments', async: true },
  computer_use: { name: 'Computer Use', description: 'Control mouse & keyboard (ydotool/wtype)', async: true },
  share_screen: { name: 'Share Screen', description: 'Live desktop screen sharing', async: true },
  share_camera: { name: 'Share Camera', description: 'Live webcam sharing', async: true },
  change_theme: { name: 'Change Theme', description: 'Switch widget UI theme (includes live Omarchy)', async: true },
  bye: { name: 'Bye (Dismiss)', description: 'Disconnect Live voice and close widget on farewell', async: false },
};

// Tool order and async settings (can be customized by user)
let toolOrder = Object.keys(ENABLED_TOOLS);
let toolAsyncSettings = {};
// Initialize async settings from metadata
Object.keys(TOOL_METADATA).forEach(key => {
  toolAsyncSettings[key] = TOOL_METADATA[key].async;
});

// Image generation model preference (flash or pro)
let imageGenerationModel = 'flash'; // default to fast model

/**
 * Get current enabled tools configuration
 * @returns {Object} Current ENABLED_TOOLS configuration
 */
function getEnabledTools() {
  return { ...ENABLED_TOOLS };
}

/**
 * Get all available tools with metadata
 * @returns {Array} Array of tool objects with metadata (sorted by toolOrder)
 */
function getAllTools() {
  // Sort tools by custom order
  const orderedKeys = toolOrder.filter(key => key in ENABLED_TOOLS);
  const unorderedKeys = Object.keys(ENABLED_TOOLS).filter(key => !toolOrder.includes(key));
  const allKeys = [...orderedKeys, ...unorderedKeys];
  
  return allKeys.map((key, index) => {
    const tool = {
      id: key,
      name: TOOL_METADATA[key]?.name || key,
      description: TOOL_METADATA[key]?.description || '',
      enabled: ENABLED_TOOLS[key],
      async: toolAsyncSettings[key] !== undefined ? toolAsyncSettings[key] : false,
      order: index
    };
    
    // Add model info for generate_image tool
    if (key === 'generate_image') {
      tool.model = imageGenerationModel;
    }
    
    return tool;
  });
}

// Load persisted user tool toggles if saved previously
function loadPersistedToolConfig() {
  try {
    if (!fs.existsSync(TOOLS_CONFIG_PATH)) return;
    const saved = JSON.parse(fs.readFileSync(TOOLS_CONFIG_PATH, 'utf8'));
    if (saved.enabled && typeof saved.enabled === 'object') {
      for (const [k, v] of Object.entries(saved.enabled)) {
        if (k in ENABLED_TOOLS && typeof v === 'boolean') ENABLED_TOOLS[k] = v;
      }
    }
    if (Array.isArray(saved.order)) {
      toolOrder = saved.order.filter((k) => k in ENABLED_TOOLS);
    }
    if (saved.asyncSettings && typeof saved.asyncSettings === 'object') {
      for (const [k, v] of Object.entries(saved.asyncSettings)) {
        if (k in ENABLED_TOOLS && typeof v === 'boolean') toolAsyncSettings[k] = v;
      }
    }
    if (saved.imageModel === 'flash' || saved.imageModel === 'pro') {
      imageGenerationModel = saved.imageModel;
    }
  } catch {
    // Ignore corrupted config
  }
}

function persistToolConfig() {
  try {
    fs.mkdirSync(path.dirname(TOOLS_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(
      TOOLS_CONFIG_PATH,
      JSON.stringify(
        {
          enabled: ENABLED_TOOLS,
          order: toolOrder,
          asyncSettings: toolAsyncSettings,
          imageModel: imageGenerationModel,
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // Best-effort persistence
  }
}

loadPersistedToolConfig();

/**
 * Update tool order
 * @param {Array} newOrder - New order of tool IDs
 * @returns {Object} Updated tools
 */
function setToolOrder(newOrder) {
  // Validate that all keys exist
  for (const key of newOrder) {
    if (!(key in ENABLED_TOOLS)) {
      throw new Error(`Unknown tool: ${key}`);
    }
  }
  
  toolOrder = newOrder;
  debugLog('tools', '🔧 Updated tool order:', toolOrder);
  persistToolConfig();
  
  return getAllTools();
}

/**
 * Update tool async settings
 * @param {Object} asyncSettings - Object mapping tool IDs to async boolean
 * @returns {Object} Updated tools
 */
function setToolAsyncSettings(asyncSettings) {
  // Validate that all keys exist
  for (const key in asyncSettings) {
    if (!(key in ENABLED_TOOLS)) {
      throw new Error(`Unknown tool: ${key}`);
    }
  }
  
  toolAsyncSettings = { ...toolAsyncSettings, ...asyncSettings };
  debugLog('tools', '🔧 Updated tool async settings:', toolAsyncSettings);
  persistToolConfig();
  
  return getAllTools();
}

/**
 * Get current image generation model
 * @returns {string} Current model ('flash' or 'pro')
 */
function getImageGenerationModel() {
  return imageGenerationModel;
}

/**
 * Set image generation model
 * @param {string} model - Model to use ('flash' or 'pro')
 * @returns {string} Updated model
 */
function setImageGenerationModel(model) {
  if (model !== 'flash' && model !== 'pro') {
    throw new Error('Invalid model. Must be "flash" or "pro"');
  }
  
  imageGenerationModel = model;
  debugLog('tools', `🎨 Image generation model set to: ${model}`);
  persistToolConfig();
  
  return imageGenerationModel;
}

/**
 * Update enabled tools configuration
 * @param {Object} newConfig - New enabled tools configuration
 * @returns {Object} Updated configuration
 */
function setEnabledTools(newConfig) {
  // Validate that all keys exist
  for (const key in newConfig) {
    if (!(key in ENABLED_TOOLS)) {
      throw new Error(`Unknown tool: ${key}`);
    }
  }
  
  // Update configuration
  ENABLED_TOOLS = { ...ENABLED_TOOLS, ...newConfig };
  debugLog('tools', '🔧 Updated ENABLED_TOOLS:', ENABLED_TOOLS);
  persistToolConfig();
  
  return { ...ENABLED_TOOLS };
}

// Email configuration
let emailTransporter = null;

// Memory storage - persistent to JSON file
const MEMORY_FILE = path.join(__dirname, 'apsara-memory.json');
let memoryStore = [];

// Load memories from file on startup
function loadMemories() {
  try {
    if (fs.existsSync(MEMORY_FILE)) {
      const data = fs.readFileSync(MEMORY_FILE, 'utf8');
      memoryStore = JSON.parse(data);
      console.log(`💾 Loaded ${memoryStore.length} memories from persistent storage`);
    } else {
      console.log('💾 No existing memory file found, starting fresh');
    }
  } catch (error) {
    console.error('❌ Error loading memories:', error);
    memoryStore = [];
  }
}

// Save memories to file
function saveMemories() {
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(memoryStore, null, 2), 'utf8');
    debugLog('memory', `💾 Saved ${memoryStore.length} memories to persistent storage`);
  } catch (error) {
    console.error('❌ Error saving memories:', error);
  }
}

// Initialize memories on module load
loadMemories();

/**
 * Initialize email transporter
 */
function initEmailTransporter() {
  // Respect configuration to avoid initializing Gmail when disabled
  if (process.env.EMAIL_ENABLED !== 'true') {
    throw new Error('Email tool is disabled by configuration (EMAIL_ENABLED != true)');
  }

  if (!emailTransporter) {
    if (!nodemailerModule) {
      nodemailerModule = require('nodemailer');
    }
    emailTransporter = nodemailerModule.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_APP_PASSWORD
      }
    });
    debugLog('email', 'Email transporter initialized');
  }

  return emailTransporter;
}

/**
 * Send email with optional file attachment
 * @param {string} message - The message content
 * @param {string} recipientEmail - Email address to send to (defaults to Shubharthak)
 * @param {string} senderInfo - Optional sender information
 * @param {string} fileBase64 - Optional base64 encoded file (or 'use_last_screenshot')
 * @param {string} filename - Optional filename for the attachment
 * @param {string} mimeType - Optional MIME type (e.g., 'image/png', 'application/pdf')
 * @returns {Promise<Object>} Result object with success status
 */
async function sendEmailToShubharthak(message, recipientEmail = 'shubharthaksangharsha@gmail.com', senderInfo = '', fileBase64 = null, filename = 'attachment.dat', mimeType = null) {
  try {
    const transporter = initEmailTransporter();
    
    // If fileBase64 is placeholder or 'use_last_screenshot', use the stored screenshot
    if (fileBase64 === 'base64_encoded_screenshot_data' || fileBase64 === 'use_last_screenshot' || (!fileBase64 && lastScreenshotData)) {
      if (lastScreenshotData) {
        console.log('📎 Using last screenshot for email attachment');
        fileBase64 = lastScreenshotData.image;
        filename = lastScreenshotData.filename;
        mimeType = lastScreenshotData.mimeType;
      } else {
        console.warn('⚠️ No screenshot available, sending without attachment');
        fileBase64 = null;
      }
    }
    
    const mailOptions = {
      from: process.env.EMAIL_USER,
      to: recipientEmail,
      subject: `Message from Apsara Live Assistant`,
      html: `
        <h2>New message from Apsara Live</h2>
        <p><strong>Message:</strong> ${message}</p>
        ${senderInfo ? `<p><strong>Context:</strong> ${senderInfo}</p>` : ''}
        <p><em>Sent at: ${new Date().toLocaleString()}</em></p>
      `
    };

    // Add file attachment if provided (works with any file type)
    if (fileBase64 && fileBase64 !== 'base64_encoded_screenshot_data') {
      const attachment = {
        filename: filename,
        content: fileBase64,
        encoding: 'base64'
      };
      
      // Add MIME type if provided
      if (mimeType) {
        attachment.contentType = mimeType;
      }
      
      mailOptions.attachments = [attachment];
      console.log(`📎 Attaching file: ${filename} (${mimeType || 'unknown type'})`);
    }

    console.log(`📧 Sending email to: ${recipientEmail}`);
    const info = await transporter.sendMail(mailOptions);
    debugLog('email', '✅ Email sent:', info.messageId);
    
    // Clear last screenshot after successful email
    if (lastScreenshotData) {
      lastScreenshotData = null;
      console.log('🗑️ Cleared screenshot cache');
    }
    
    return { success: true, messageId: info.messageId, sentTo: recipientEmail };
  } catch (error) {
    console.error('❌ Email error:', error);
    return { success: false, error: error.message };
  }
}

// Store last screenshot for email use
let lastScreenshotData = null;

/**
 * Take a screenshot of the current screen
 * @param {boolean} returnImage - If true, returns image data (for internal use)
 * @returns {Promise<Object>} Result with base64 encoded screenshot
 */
async function takeScreenshot(returnImage = false) {
  try {
    const platform = process.platform;
    const screenshotPath = path.join(__dirname, 'temp_screenshot.png');
    
    let command;
    if (platform === 'linux') {
      const linuxShot = await captureScreenshotLinux(screenshotPath);
      if (!linuxShot.success) return linuxShot;
    } else if (platform === 'darwin') {
      // macOS
      command = `screencapture -x ${screenshotPath}`;
    } else if (platform === 'win32') {
      // Windows - using PowerShell to capture screen to file
      const psCommand = `
        Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
        $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
        $bitmap = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height;
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap);
        $graphics.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size);
        $bitmap.Save('${screenshotPath.replace(/\\/g, '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Png);
        $graphics.Dispose();
        $bitmap.Dispose();
      `.replace(/\n/g, ' ');
      command = `powershell -command "${psCommand}"`;
    } else {
      return { success: false, error: 'Unsupported platform' };
    }

    if (command) {
      await execAsync(command);
    }
    
    // Read the screenshot file
    if (fs.existsSync(screenshotPath)) {
      const imageBuffer = fs.readFileSync(screenshotPath);
      const base64Image = imageBuffer.toString('base64');
      
      // Clean up temp file
      fs.unlinkSync(screenshotPath);
      
      debugLog('tools', '✅ Screenshot captured successfully');
      
      // Store image temporarily for potential email use
      const filename = `screenshot_${new Date().toISOString().replace(/:/g, '-')}.png`;
      lastScreenshotData = { image: base64Image, filename, mimeType: 'image/png' };
      
      // If called internally (for email), return full data
      if (returnImage) {
        return { 
          success: true, 
          image: base64Image,
          mimeType: 'image/png',
          filename: filename
        };
      }
      
      // For Gemini response, return lightweight metadata only
      return { 
        success: true,
        message: `Screenshot captured successfully: ${filename}`,
        filename: filename,
        size: `${Math.round(base64Image.length / 1024)}KB`
      };
    } else {
      return { success: false, error: 'Screenshot file not created' };
    }
  } catch (error) {
    console.error('❌ Screenshot error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Copy text to system clipboard
 * @param {string} text - The text to copy
 * @returns {Promise<Object>} Result object
 */
async function copyToClipboard(text) {
  try {
    const platform = process.platform;
    
    let command;
    if (platform === 'linux') {
      const res = await copyClipboardLinux(text);
      if (res.success) debugLog('clipboard', '✅ Text copied to clipboard');
      return res;
    } else if (platform === 'darwin') {
      // macOS
      command = `echo "${text.replace(/"/g, '\\"')}" | pbcopy`;
    } else if (platform === 'win32') {
      // Windows
      command = `powershell -command "Set-Clipboard -Value '${text.replace(/'/g, "''")}'"`; 
    } else {
      return { success: false, error: 'Unsupported platform' };
    }

    await execAsync(command);
  debugLog('clipboard', '✅ Text copied to clipboard');
    return { success: true, message: 'Text copied to clipboard successfully' };
  } catch (error) {
    console.error('❌ Clipboard error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Get text from system clipboard
 * @returns {Promise<Object>} Result with clipboard text
 */
async function getClipboardText() {
  try {
    const platform = process.platform;
    
    let command;
    if (platform === 'linux') {
      const res = await getClipboardLinux();
      if (res.success) debugLog('clipboard', '✅ Retrieved clipboard text');
      return res;
    } else if (platform === 'darwin') {
      command = 'pbpaste';
    } else if (platform === 'win32') {
      command = 'powershell -command "Get-Clipboard"';
    } else {
      return { success: false, error: 'Unsupported platform' };
    }

    const { stdout } = await execAsync(command);
  debugLog('clipboard', '✅ Retrieved clipboard text');
    return { success: true, text: stdout.trim() };
  } catch (error) {
    console.error('❌ Clipboard retrieval error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Paste text from clipboard using keyboard shortcut (Ctrl+V / Cmd+V)
 * @returns {Promise<Object>} Result object
 */
async function pasteFromClipboard() {
  try {
    const platform = process.platform;
    
    let command;
    if (platform === 'linux') {
      const res = await pasteClipboardLinux();
      if (res.success) debugLog('clipboard', '✅ Paste command executed');
      return res;
    } else if (platform === 'darwin') {
      // macOS - use AppleScript to simulate Cmd+V
      command = 'osascript -e \'tell application "System Events" to keystroke "v" using command down\'';
    } else if (platform === 'win32') {
      // Windows - use PowerShell with SendKeys
      command = 'powershell -command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(\'^v\')"';
    } else {
      return { success: false, error: 'Unsupported platform' };
    }

    await execAsync(command);
  debugLog('clipboard', '✅ Paste command executed');
    return { success: true, message: 'Paste command executed successfully' };
  } catch (error) {
    console.error('❌ Paste error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Store a memory/note for later retrieval
 * @param {string} content - The content to remember
 * @param {string} category - Optional category/tag for the memory
 * @returns {Promise<Object>} Result object
 */
async function storeMemory(content, category = 'general') {
  try {
    const memory = {
      id: Date.now(),
      content: content,
      category: category,
      timestamp: new Date().toISOString(),
      date: new Date().toLocaleString()
    };
    
    memoryStore.push(memory);
    saveMemories(); // Persist to file
    debugLog('memory', `💾 Memory stored: [${category}] ${content.substring(0, 50)}...`);
    
    return { 
      success: true, 
      message: `Memory stored successfully and persisted`,
      memoryId: memory.id,
      totalMemories: memoryStore.length
    };
  } catch (error) {
    console.error('❌ Memory storage error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Retrieve memories based on search query or category
 * @param {string} query - Search query or category
 * @returns {Promise<Object>} Result with matching memories
 */
async function retrieveMemories(query = '') {
  try {
    let results;
    
    if (!query || query.trim() === '') {
      // Return all memories if no query
      results = memoryStore;
    } else {
      // Search in content and category
      const searchTerm = query.toLowerCase();
      results = memoryStore.filter(mem => 
        mem.content.toLowerCase().includes(searchTerm) ||
        mem.category.toLowerCase().includes(searchTerm)
      );
    }
    
  debugLog('memory', `🔍 Memory search for "${query}": ${results.length} results`);
    
    return {
      success: true,
      count: results.length,
      memories: results.map(m => ({
        content: m.content,
        category: m.category,
        date: m.date
      }))
    };
  } catch (error) {
    console.error('❌ Memory retrieval error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Clear all memories or specific category
 * @param {string} category - Optional category to clear (clears all if not specified)
 * @returns {Promise<Object>} Result object
 */
async function clearMemories(category = null) {
  try {
    const beforeCount = memoryStore.length;
    
    if (category) {
      memoryStore = memoryStore.filter(m => m.category.toLowerCase() !== category.toLowerCase());
      debugLog('memory', `🗑️ Cleared memories in category: ${category}`);
    } else {
      memoryStore = [];
      debugLog('memory', '🗑️ Cleared all memories');
    }
    
    saveMemories(); // Persist to file
    const clearedCount = beforeCount - memoryStore.length;
    
    return {
      success: true,
      message: category ? `Cleared ${clearedCount} memories from category "${category}"` : `Cleared all ${clearedCount} memories`,
      remainingMemories: memoryStore.length
    };
  } catch (error) {
    console.error('❌ Memory clear error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Read a file from the local filesystem and return its content
 * @param {string} filePath - Absolute or relative path to the file
 * @param {boolean} asBase64 - Return as base64 encoded string (useful for binary files)
 * @returns {Promise<Object>} Result with file content
 */
async function readFile(filePath, asBase64 = false) {
  try {
    // Resolve to absolute path
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    
    // Check if file exists
    if (!fs.existsSync(absolutePath)) {
      return { 
        success: false, 
        error: `File not found: ${filePath}` 
      };
    }
    
    // Check if it's a file (not a directory)
    const stats = fs.statSync(absolutePath);
    if (!stats.isFile()) {
      return { 
        success: false, 
        error: `Path is not a file: ${filePath}` 
      };
    }
    
    // Read file
    if (asBase64) {
      const buffer = fs.readFileSync(absolutePath);
      const base64 = buffer.toString('base64');
      const mimeType = getMimeType(path.basename(absolutePath));
      
      return {
        success: true,
        filename: path.basename(absolutePath),
        filepath: absolutePath,
        size: stats.size,
        sizeKB: Math.round(stats.size / 1024),
        mimeType: mimeType,
        base64Content: base64,
        message: `File read successfully: ${path.basename(absolutePath)} (${Math.round(stats.size / 1024)}KB)`
      };
    } else {
      const content = fs.readFileSync(absolutePath, 'utf8');
      
      return {
        success: true,
        filename: path.basename(absolutePath),
        filepath: absolutePath,
        size: stats.size,
        sizeKB: Math.round(stats.size / 1024),
        content: content,
        message: `File read successfully: ${path.basename(absolutePath)} (${Math.round(stats.size / 1024)}KB)`
      };
    }
  } catch (error) {
    console.error('❌ File read error:', error);
    return { 
      success: false, 
      error: error.message 
    };
  }
}

/**
 * Browse files and directories in a given path
 * @param {string} dirPath - Directory path to browse (defaults to home directory)
 * @param {boolean} includeHidden - Include hidden files/folders
 * @returns {Promise<Object>} Result with directory listing
 */
async function browseFiles(dirPath = require('os').homedir(), includeHidden = false) {
  try {
    // Resolve to absolute path
    const absolutePath = path.isAbsolute(dirPath) ? dirPath : path.resolve(dirPath);
    
    // Check if directory exists
    if (!fs.existsSync(absolutePath)) {
      return { 
        success: false, 
        error: `Directory not found: ${dirPath}` 
      };
    }
    
    // Check if it's a directory
    const stats = fs.statSync(absolutePath);
    if (!stats.isDirectory()) {
      return { 
        success: false, 
        error: `Path is not a directory: ${dirPath}` 
      };
    }
    
    // Read directory
    let items = fs.readdirSync(absolutePath);
    
    // Filter hidden files if requested
    if (!includeHidden) {
      items = items.filter(item => !item.startsWith('.'));
    }
    
    // Get detailed info for each item
    const itemDetails = items.map(item => {
      const itemPath = path.join(absolutePath, item);
      try {
        const itemStats = fs.statSync(itemPath);
        return {
          name: item,
          path: itemPath,
          type: itemStats.isDirectory() ? 'directory' : 'file',
          size: itemStats.isFile() ? itemStats.size : 0,
          sizeKB: itemStats.isFile() ? Math.round(itemStats.size / 1024) : 0,
          modified: itemStats.mtime.toISOString()
        };
      } catch (e) {
        return {
          name: item,
          path: itemPath,
          type: 'unknown',
          error: 'Permission denied or inaccessible'
        };
      }
    });
    
    // Sort: directories first, then files, alphabetically
    itemDetails.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1;
      if (a.type !== 'directory' && b.type === 'directory') return 1;
      return a.name.localeCompare(b.name);
    });
    
    return {
      success: true,
      currentPath: absolutePath,
      parentPath: path.dirname(absolutePath),
      itemCount: itemDetails.length,
      directories: itemDetails.filter(i => i.type === 'directory').length,
      files: itemDetails.filter(i => i.type === 'file').length,
      items: itemDetails,
      message: `Found ${itemDetails.length} items in ${absolutePath}`
    };
  } catch (error) {
    console.error('❌ File browse error:', error);
    return { 
      success: false, 
      error: error.message 
    };
  }
}

/**
 * Create a new file with content
 * @param {string} filePath - Path where to create the file
 * @param {string} content - Content to write to the file
 * @param {boolean} overwrite - Overwrite if file exists (default: false)
 * @returns {Promise<Object>} Result object
 */
async function createFile(filePath, content, overwrite = false) {
  try {
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    
    // Check if file already exists
    if (fs.existsSync(absolutePath) && !overwrite) {
      return {
        success: false,
        error: `File already exists: ${filePath}. Set overwrite=true to replace it.`
      };
    }
    
    // Create directory if it doesn't exist
    const dir = path.dirname(absolutePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    // Write file
    fs.writeFileSync(absolutePath, content, 'utf8');
    const stats = fs.statSync(absolutePath);
    
    return {
      success: true,
      filepath: absolutePath,
      filename: path.basename(absolutePath),
      size: stats.size,
      sizeKB: Math.round(stats.size / 1024),
      message: `File created successfully: ${path.basename(absolutePath)} (${Math.round(stats.size / 1024)}KB)`
    };
  } catch (error) {
    console.error('❌ File create error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Edit an existing file (write or append content)
 * @param {string} filePath - Path to the file to edit
 * @param {string} content - New content or content to append
 * @param {string} mode - 'write' (replace all) or 'append' (add to end)
 * @returns {Promise<Object>} Result object
 */
async function editFile(filePath, content, mode = 'write') {
  try {
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    
    // Check if file exists
    if (!fs.existsSync(absolutePath)) {
      return {
        success: false,
        error: `File not found: ${filePath}. Use create_file to create new files.`
      };
    }
    
    // Check if it's a file
    const stats = fs.statSync(absolutePath);
    if (!stats.isFile()) {
      return { success: false, error: `Path is not a file: ${filePath}` };
    }
    
    // Edit file based on mode
    if (mode === 'append') {
      fs.appendFileSync(absolutePath, content, 'utf8');
    } else {
      fs.writeFileSync(absolutePath, content, 'utf8');
    }
    
    const newStats = fs.statSync(absolutePath);
    
    return {
      success: true,
      filepath: absolutePath,
      filename: path.basename(absolutePath),
      size: newStats.size,
      sizeKB: Math.round(newStats.size / 1024),
      mode: mode,
      message: `File ${mode === 'append' ? 'appended' : 'updated'} successfully: ${path.basename(absolutePath)} (${Math.round(newStats.size / 1024)}KB)`
    };
  } catch (error) {
    console.error('❌ File edit error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Move a file to a new location
 * @param {string} sourcePath - Current file path
 * @param {string} destinationPath - New file path
 * @param {boolean} overwrite - Overwrite if destination exists (default: false)
 * @returns {Promise<Object>} Result object
 */
async function moveFile(sourcePath, destinationPath, overwrite = false) {
  try {
    const absoluteSource = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(sourcePath);
    const absoluteDestination = path.isAbsolute(destinationPath) ? destinationPath : path.resolve(destinationPath);
    
    // Check if source exists
    if (!fs.existsSync(absoluteSource)) {
      return { success: false, error: `Source file not found: ${sourcePath}` };
    }
    
    // Check if destination exists
    if (fs.existsSync(absoluteDestination) && !overwrite) {
      return {
        success: false,
        error: `Destination already exists: ${destinationPath}. Set overwrite=true to replace it.`
      };
    }
    
    // Create destination directory if needed
    const destDir = path.dirname(absoluteDestination);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    
    // Move file
    fs.renameSync(absoluteSource, absoluteDestination);
    const stats = fs.statSync(absoluteDestination);
    
    return {
      success: true,
      from: absoluteSource,
      to: absoluteDestination,
      filename: path.basename(absoluteDestination),
      size: stats.size,
      sizeKB: Math.round(stats.size / 1024),
      message: `File moved successfully: ${path.basename(absoluteSource)} → ${path.basename(absoluteDestination)}`
    };
  } catch (error) {
    console.error('❌ File move error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Rename a file
 * @param {string} filePath - Current file path
 * @param {string} newName - New filename (not full path)
 * @returns {Promise<Object>} Result object
 */
async function renameFile(filePath, newName) {
  try {
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    
    // Check if file exists
    if (!fs.existsSync(absolutePath)) {
      return { success: false, error: `File not found: ${filePath}` };
    }
    
    // Create new path with same directory
    const dir = path.dirname(absolutePath);
    const newPath = path.join(dir, newName);
    
    // Check if new name already exists
    if (fs.existsSync(newPath)) {
      return {
        success: false,
        error: `A file with name "${newName}" already exists in this directory.`
      };
    }
    
    // Rename file
    fs.renameSync(absolutePath, newPath);
    const stats = fs.statSync(newPath);
    
    return {
      success: true,
      oldPath: absolutePath,
      newPath: newPath,
      oldName: path.basename(absolutePath),
      newName: newName,
      size: stats.size,
      sizeKB: Math.round(stats.size / 1024),
      message: `File renamed successfully: ${path.basename(absolutePath)} → ${newName}`
    };
  } catch (error) {
    console.error('❌ File rename error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Delete a file
 * @param {string} filePath - Path to file to delete
 * @param {boolean} confirm - Safety confirmation (must be true)
 * @returns {Promise<Object>} Result object
 */
async function deleteFile(filePath, confirm = false) {
  try {
    // Safety check - require explicit confirmation
    if (!confirm) {
      return {
        success: false,
        error: 'Deletion requires confirmation. Set confirm=true to delete the file.'
      };
    }
    
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    
    // Check if file exists
    if (!fs.existsSync(absolutePath)) {
      return { success: false, error: `File not found: ${filePath}` };
    }
    
    // Check if it's a file (not a directory)
    const stats = fs.statSync(absolutePath);
    if (!stats.isFile()) {
      return {
        success: false,
        error: `Path is not a file: ${filePath}. Use a directory deletion tool for directories.`
      };
    }
    
    const filename = path.basename(absolutePath);
    const size = Math.round(stats.size / 1024);
    
    // Delete file
    fs.unlinkSync(absolutePath);
    
    return {
      success: true,
      deletedFile: filename,
      deletedPath: absolutePath,
      size: stats.size,
      sizeKB: size,
      message: `File deleted successfully: ${filename} (${size}KB)`
    };
  } catch (error) {
    console.error('❌ File delete error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Open a URL in the default browser
 * @param {string} url - URL to open
 * @returns {Promise<Object>} Result object
 */
async function openUrl(url) {
  try {
    // Validate URL format
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = 'https://' + url;
    }
    
    const platform = process.platform;
    let command;
    
    if (platform === 'linux') {
      command = `xdg-open "${url}"`;
    } else if (platform === 'darwin') {
      command = `open "${url}"`;
    } else if (platform === 'win32') {
      command = `start "" "${url}"`;
    } else {
      return { success: false, error: 'Unsupported platform' };
    }
    
    await execAsync(command);
    
    return {
      success: true,
      url: url,
      message: `Opened URL in browser: ${url}`
    };
  } catch (error) {
    console.error('❌ URL open error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Share screen with Apsara (triggers screen sharing in the frontend)
 * @param {string} resolution - Screen resolution (e.g., '1920x1080', '3072x1920')
 * @returns {Promise<Object>} Result object
 */
async function shareScreen(actionOrResolution = null, maybeResolution = null) {
  try {
    let action = 'start';
    let resolution = null;
    if (actionOrResolution && typeof actionOrResolution === 'object') {
      action = String(actionOrResolution.action || 'start').toLowerCase();
      resolution = actionOrResolution.resolution || null;
    } else if (actionOrResolution === 'stop' || actionOrResolution === 'start') {
      action = actionOrResolution;
      resolution = maybeResolution;
    } else {
      resolution = actionOrResolution;
    }

    if (action === 'stop') {
      return {
        success: true,
        action: 'stop_screen_share',
        message: 'Stopped screen sharing',
        note: 'Screen sharing stopped in the UI',
      };
    }

    const availableResolutions = [
      '1280x720', '1920x1080', '2560x1440', '3072x1920', '3840x2160'
    ];

    if (resolution && !availableResolutions.includes(resolution)) {
      return {
        success: false,
        error: `Invalid resolution: ${resolution}. Available: ${availableResolutions.join(', ')}`
      };
    }

    return {
      success: true,
      action: 'start_screen_share',
      resolution: resolution,
      message: resolution
        ? `Starting screen share at ${resolution}`
        : 'Starting screen share at default resolution',
      note: 'Screen sharing will be initiated in the UI'
    };
  } catch (error) {
    console.error('❌ Screen share error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Share or stop camera with Apsara (triggers camera sharing in the frontend)
 * @param {string|Object} actionOrResolution - 'start'/'stop', resolution string, or { action, resolution }
 * @returns {Promise<Object>} Result object
 */
async function shareCamera(actionOrResolution = null, maybeResolution = null) {
  try {
    let action = 'start';
    let resolution = null;
    if (actionOrResolution && typeof actionOrResolution === 'object') {
      action = String(actionOrResolution.action || 'start').toLowerCase();
      resolution = actionOrResolution.resolution || null;
    } else if (actionOrResolution === 'stop' || actionOrResolution === 'start') {
      action = actionOrResolution;
      resolution = maybeResolution;
    } else {
      resolution = actionOrResolution;
    }

    if (action === 'stop') {
      return {
        success: true,
        action: 'stop_camera',
        message: 'Stopped camera sharing',
        note: 'Camera sharing stopped in the UI',
      };
    }

    const availableResolutions = [
      '640x480', '1280x720', '1920x1080'
    ];

    if (resolution && !availableResolutions.includes(resolution)) {
      return {
        success: false,
        error: `Invalid resolution: ${resolution}. Available: ${availableResolutions.join(', ')}`
      };
    }

    return {
      success: true,
      action: 'start_camera',
      resolution: resolution,
      message: resolution
        ? `Starting camera at ${resolution}`
        : 'Starting camera at default resolution',
      note: 'Camera sharing will be initiated in the UI'
    };
  } catch (error) {
    console.error('❌ Camera share error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Computer Use - Control mouse and keyboard using coordinates
 * SAFETY: This is a POWERFUL tool. Use with extreme care.
 * @param {string} action - Action to perform: 'click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'move'
 * @param {number} x - X coordinate (pixels from left edge, 0 = left)
 * @param {number} y - Y coordinate (pixels from top edge, 0 = top)
 * @param {string} text - Text to type (for 'type' action)
 * @param {string} key - Key to press (for 'key' action): 'Return', 'Tab', 'Escape', 'Up', 'Down', 'Left', 'Right', etc.
 * @param {string} direction - Scroll direction (for 'scroll' action): 'up' or 'down'
 * @param {number} amount - Scroll amount in pixels or clicks (default: 100)
 * @returns {Promise<Object>} Result object
 */
async function computerUse(action, x = null, y = null, text = null, key = null, direction = null, amount = 100) {
  try {
    const platform = process.platform; // 'linux', 'darwin' (macOS), 'win32' (Windows)
    
    // Validate action
    const validActions = ['click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'move'];
    if (!validActions.includes(action)) {
      return {
        success: false,
        error: `Invalid action: ${action}. Valid actions: ${validActions.join(', ')}`
      };
    }
    
    // Validate coordinates for actions that need them
    if (['click', 'double_click', 'right_click', 'move'].includes(action)) {
      if (x === null || y === null || x < 0 || y < 0) {
        return {
          success: false,
          error: `Action '${action}' requires valid coordinates (x >= 0, y >= 0)`
        };
      }
      // Basic sanity check (assuming max 8K resolution)
      if (x > 7680 || y > 4320) {
        return {
          success: false,
          error: `Coordinates out of reasonable bounds (max 7680x4320). Got: ${x}, ${y}`
        };
      }
    }
    
    // Execute action based on platform
    let command;
    let result;
    
    switch (platform) {
      case 'linux':
        return await computerUseLinux(action, x, y, text, key, direction, amount);
      
      case 'darwin':
        // macOS uses cliclick (needs to be installed: brew install cliclick)
        switch (action) {
          case 'click':
            command = `cliclick m:${x},${y} c:${x},${y}`;
            break;
          case 'double_click':
            command = `cliclick m:${x},${y} dc:${x},${y}`;
            break;
          case 'right_click':
            command = `cliclick m:${x},${y} rc:${x},${y}`;
            break;
          case 'move':
            command = `cliclick m:${x},${y}`;
            break;
          case 'type':
            if (!text) return { success: false, error: 'Text is required for type action' };
            command = `cliclick t:'${text.replace(/'/g, "'\\''")}'`;
            break;
          case 'key':
            if (!key) return { success: false, error: 'Key is required for key action' };
            // Map common keys to cliclick format
            const keyMap = {
              'Return': 'enter',
              'Escape': 'esc',
              'Tab': 'tab',
              'Delete': 'delete',
              'Up': 'arrow-up',
              'Down': 'arrow-down',
              'Left': 'arrow-left',
              'Right': 'arrow-right'
            };
            const mappedKey = keyMap[key] || key.toLowerCase();
            command = `cliclick kp:${mappedKey}`;
            break;
          case 'scroll':
            if (!direction) return { success: false, error: 'Direction (up/down) is required for scroll' };
            const scrollDir = direction === 'up' ? 'u' : 'd';
            const scrollAmt = Math.floor(amount / 10) || 5;
            command = `for i in {1..${scrollAmt}}; do cliclick w:${scrollDir}; done`;
            break;
        }
        break;
      
      case 'win32':
        // Windows uses PowerShell
        switch (action) {
          case 'click':
          case 'double_click':
          case 'right_click':
          case 'move':
            const clickType = action === 'right_click' ? 'Right' : 'Left';
            const clickCount = action === 'double_click' ? 2 : 1;
            const clickAction = action === 'move' ? '' : `;[System.Windows.Forms.Cursor]::Position.X=$($cursor.X);[System.Windows.Forms.Cursor]::Position.Y=$($cursor.Y);for($i=0;$i-lt${clickCount};$i++){Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait('{${clickType}}');}`;
            command = `powershell -Command "Add-Type -AssemblyName System.Windows.Forms;$cursor=New-Object System.Drawing.Point(${x},${y});[System.Windows.Forms.Cursor]::Position=$cursor${clickAction}"`;
            break;
          case 'type':
            if (!text) return { success: false, error: 'Text is required for type action' };
            // Escape PowerShell special characters
            const psText = text.replace(/"/g, '`"').replace(/'/g, "''");
            command = `powershell -Command "Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait('${psText}')"`;
            break;
          case 'key':
            if (!key) return { success: false, error: 'Key is required for key action' };
            // Map keys to SendKeys format
            const psKeyMap = {
              'Return': '{ENTER}',
              'Escape': '{ESC}',
              'Tab': '{TAB}',
              'Delete': '{DELETE}',
              'Up': '{UP}',
              'Down': '{DOWN}',
              'Left': '{LEFT}',
              'Right': '{RIGHT}'
            };
            const psKey = psKeyMap[key] || `{${key.toUpperCase()}}`;
            command = `powershell -Command "Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait('${psKey}')"`;
            break;
          case 'scroll':
            if (!direction) return { success: false, error: 'Direction (up/down) is required for scroll' };
            const scrollValue = direction === 'up' ? amount : -amount;
            command = `powershell -Command "Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait('{SCROLLUP ${Math.abs(scrollValue)}}')"`;
            break;
        }
        break;
      
      default:
        return { success: false, error: `Unsupported platform: ${platform}` };
    }
    
    // Execute the command
    debugLog('computer-use', `🖱️ Executing ${action} on ${platform}:`, command);
    result = await execAsync(command);
    
    // Build response message
    let message = '';
    switch (action) {
      case 'click':
        message = `Clicked at (${x}, ${y})`;
        break;
      case 'double_click':
        message = `Double-clicked at (${x}, ${y})`;
        break;
      case 'right_click':
        message = `Right-clicked at (${x}, ${y})`;
        break;
      case 'move':
        message = `Moved mouse to (${x}, ${y})`;
        break;
      case 'type':
        message = `Typed: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`;
        break;
      case 'key':
        message = `Pressed key: ${key}`;
        break;
      case 'scroll':
        message = `Scrolled ${direction} by ${amount} pixels`;
        break;
    }
    
    return {
      success: true,
      action: action,
      x: x,
      y: y,
      text: text,
      key: key,
      direction: direction,
      amount: amount,
      platform: platform,
      message: message
    };
  } catch (error) {
    console.error('❌ Computer use error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Change the UI theme (triggers theme change in the frontend)
 * @param {string} theme - Theme name (e.g., 'light', 'dark', 'nightly', 'dracula', 'monokai', 'nord', 'solarized-light', 'solarized-dark')
 * @returns {Promise<Object>} Result object
 */
async function changeTheme(theme) {
  try {
    // This tool sends a message to the frontend to change the theme
    
    const availableThemes = [
      'omarchy', 'light', 'dark', 'nightly', 'dracula', 'monokai', 'nord', 'solarized-light', 'solarized-dark'
    ];
    
    if (!theme) {
      return { 
        success: false, 
        error: `Theme name is required. Available themes: ${availableThemes.join(', ')}` 
      };
    }
    
    // Normalize theme name (lowercase, handle variations)
    const normalizedTheme = theme.toLowerCase().replace(/[_\s]/g, '-');
    
    // Validate theme
    if (!availableThemes.includes(normalizedTheme)) {
      return {
        success: false,
        error: `Invalid theme: ${theme}. Available themes: ${availableThemes.join(', ')}`
      };
    }
    
    return {
      success: true,
      action: 'change_theme',
      theme: normalizedTheme,
      message: `Changing theme to ${normalizedTheme}`,
      note: 'Theme will be changed in the UI'
    };
  } catch (error) {
    console.error('❌ Theme change error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Disconnect Apsara Live voice session and dismiss the overlay widget
 * @param {string} farewell - Optional short farewell line
 * @returns {Promise<Object>} Result object
 */
async function byeSession(farewell = 'Goodbye!') {
  const text = String(farewell || 'Goodbye!').trim() || 'Goodbye!';
  debugLog('tools', `👋 Bye requested: ${text}`);
  return {
    success: true,
    action: 'bye',
    farewell: text,
    message: 'Disconnecting Live voice and closing Apsara widget.',
  };
}

/**
 * Generate an image using Nano Banana (Gemini Image Generation)
 * @param {string} prompt - Text description of the image to generate
 * @param {string} model - Model to use: 'flash' (gemini-2.5-flash-image) or 'pro' (gemini-3-pro-image-preview)
 * @param {string} aspectRatio - Aspect ratio (e.g., '1:1', '16:9', '9:16')
 * @param {string} imageSize - Image resolution: '1K', '2K', or '4K' (pro only, flash uses default)
 * @returns {Promise<Object>} Result with base64 image data
 */
async function generateImage(prompt, model, aspectRatio = '1:1', imageSize = '1K') {
  try {
    if (!prompt || prompt.trim() === '') {
      return { success: false, error: 'Prompt is required for image generation' };
    }
    
    // Use configured model if not specified
    if (!model) {
      model = imageGenerationModel;
    }
    
    // Validate model
    const modelMap = {
      'flash': 'gemini-2.5-flash-image',
      'pro': 'gemini-3-pro-image-preview'
    };
    
    const selectedModel = modelMap[model] || modelMap[imageGenerationModel];
    
    // Initialize Google GenAI with IMAGE_API_KEY (falls back to GEMINI_API_KEY / ~/.config/apsara-widget/env)
    const apiKey = process.env.IMAGE_API_KEY || resolveGeminiApiKey('IMAGE_API_KEY');
    if (!apiKey) {
      return { success: false, error: 'IMAGE_API_KEY, GEMINI_API_KEY, or GOOGLE_API_KEY not found in environment' };
    }
    
    // Always log which API key is being used (not just debug mode)
    let keySource = 'UNKNOWN';
    if (process.env.IMAGE_API_KEY) {
      keySource = 'IMAGE_API_KEY';
    } else if (process.env.GEMINI_API_KEY) {
      keySource = 'GEMINI_API_KEY (fallback)';
    } else if (process.env.GOOGLE_API_KEY) {
      keySource = 'GOOGLE_API_KEY (fallback)';
    }
    
    const keyPreview = apiKey ? `${apiKey.substring(0, 8)}...` : 'none';
    console.log(`🔑 Image Generation API Key Source: ${keySource}`);
    console.log(`🔑 API Key Preview: ${keyPreview}`);
    console.log(`🎨 Generating image with model: ${selectedModel}`);
    
    // Temporarily unset other env vars to prevent library confusion
    const originalGoogleKey = process.env.GOOGLE_API_KEY;
    const originalGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    
    const ai = new GoogleGenAI({ apiKey });
    
    // Restore original env vars
    if (originalGoogleKey) process.env.GOOGLE_API_KEY = originalGoogleKey;
    if (originalGeminiKey) process.env.GEMINI_API_KEY = originalGeminiKey;
    
    // Build config based on model
    const config = {
      responseModalities: ['IMAGE']
    };
    
    // Add image config for aspect ratio and size
    if (model === 'pro') {
      config.imageConfig = {
        aspectRatio: aspectRatio,
        imageSize: imageSize.toUpperCase()
      };
    } else {
      config.imageConfig = {
        aspectRatio: aspectRatio
      };
    }
    
    debugLog('tools', `🎨 Generating image with ${selectedModel}...`);
    debugLog('tools', `📝 Prompt: ${prompt.substring(0, 100)}${prompt.length > 100 ? '...' : ''}`);
    
    // Generate the image
    const response = await ai.models.generateContent({
      model: selectedModel,
      contents: prompt,
      config: config
    });
    
    // Extract image data from response
    let imageData = null;
    let textResponse = '';
    
    for (const part of response.candidates[0].content.parts) {
      if (part.text) {
        textResponse += part.text;
      } else if (part.inlineData) {
        imageData = part.inlineData.data; // base64 encoded
      }
    }
    
    if (!imageData) {
      return { 
        success: false, 
        error: 'No image was generated',
        textResponse: textResponse 
      };
    }
    
    // Generate filename with timestamp
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `apsara-generated-${timestamp}.png`;
    const filepath = path.join(__dirname, 'generated_images', filename);
    
    // Ensure directory exists
    const dir = path.dirname(filepath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    // Save image to disk
    const buffer = Buffer.from(imageData, 'base64');
    fs.writeFileSync(filepath, buffer);
    
    debugLog('tools', `✅ Image generated and saved: ${filename}`);
    
    return {
      success: true,
      message: `Image generated successfully using ${selectedModel}`,
      filename: filename,
      filepath: filepath,
      model: selectedModel,
      aspectRatio: aspectRatio,
      imageSize: model === 'pro' ? imageSize : 'default',
      fileSize: `${Math.round(buffer.length / 1024)}KB`,
      base64Image: imageData, // Include for direct use in UI
      mimeType: 'image/png',
      textResponse: textResponse || undefined
    };
  } catch (error) {
    console.error('❌ Image generation error:', error);
    return { 
      success: false, 
      error: error.message,
      details: error.stack
    };
  }
}

/**
 * Get MIME type from filename
 * @param {string} filename
 * @returns {string} MIME type
 */
function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const mimeTypes = {
    '.txt': 'text/plain',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.zip': 'application/zip',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.wav': 'audio/wav'
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

/**
 * Helper to add behavior to function declaration
 */
function addBehavior(declaration, toolId) {
  declaration.behavior = toolAsyncSettings[toolId] ? 'NON_BLOCKING' : 'BLOCKING';
  return declaration;
}

/**
 * Generate tool function declarations for Gemini API (filtered by ENABLED_TOOLS)
 * This must be called dynamically to reflect current enabled tools
 */
function getToolDeclarations() {
  const declarations = [];
  
  // Google Search - add if enabled
  if (ENABLED_TOOLS.googleSearch) {
    declarations.push({ googleSearch: {} });
  }

  // Custom tools - build function declarations array
  const functionDeclarations = [];

  if (ENABLED_TOOLS.send_email_to_shubharthak) {
    functionDeclarations.push(addBehavior({
      name: 'send_email_to_shubharthak',
      description: 'Send an email to any recipient with optional file attachment. WORKFLOWS: (1) Screenshot: call take_screenshot, then this with fileBase64="use_last_screenshot". (2) Any file: call read_file with asBase64=true, then this with fileBase64=result.base64Content, filename=result.filename, mimeType=result.mimeType.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Email message content' },
          recipientEmail: { type: 'string', description: 'Email address to send to (defaults to shubharthaksangharsha@gmail.com)' },
          senderInfo: { type: 'string', description: 'Optional context or sender information' },
          fileBase64: { type: 'string', description: 'Base64 encoded file content OR "use_last_screenshot". Get this from read_file result.base64Content or take_screenshot.' },
          filename: { type: 'string', description: 'Filename for attachment (e.g., start.sh, document.pdf). Get from read_file result.filename.' },
          mimeType: { type: 'string', description: 'MIME type (e.g., text/plain, application/pdf). Get from read_file result.mimeType.' }
        },
        required: ['message']
      }
    }, 'send_email_to_shubharthak'));
  }

  if (ENABLED_TOOLS.take_screenshot) {
    functionDeclarations.push(addBehavior({
      name: 'take_screenshot',
      description: 'Take a screenshot of the current screen.',
      parameters: { type: 'object', properties: {} }
    }, 'take_screenshot'));
  }

  if (ENABLED_TOOLS.clipboard) {
    functionDeclarations.push(addBehavior({
      name: 'clipboard',
      description: 'Copy, read, or paste text with the system clipboard.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['copy', 'get', 'paste'], description: 'Clipboard action' },
          text: { type: 'string', description: 'Text to copy when action=copy' },
        },
        required: ['action'],
      },
    }, 'clipboard'));
  }

  if (ENABLED_TOOLS.memory) {
    functionDeclarations.push(addBehavior({
      name: 'memory',
      description: 'Store, retrieve, or clear persistent notes and user preferences.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'recall', 'clear'], description: 'Memory action' },
          content: { type: 'string', description: 'Text to remember when action=save' },
          query: { type: 'string', description: 'Optional search filter when action=recall' },
          category: { type: 'string', description: 'Optional memory tag/category' },
        },
        required: ['action'],
      },
    }, 'memory'));
  }

  if (ENABLED_TOOLS.files) {
    functionDeclarations.push(addBehavior({
      name: 'files',
      description: 'Read, list directories, write, or append local files.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'list', 'write', 'append'], description: 'File action' },
          path: { type: 'string', description: 'Target file or directory path' },
          content: { type: 'string', description: 'Text content for write/append' },
          asBase64: { type: 'boolean', description: 'Return base64Content when action=read for attachments' },
        },
        required: ['action'],
      },
    }, 'files'));
  }

  if (ENABLED_TOOLS.open_url) {
    functionDeclarations.push(addBehavior({
      name: 'open_url',
      description: 'Open a URL in the default web browser. Automatically adds https:// if missing.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to open (e.g., google.com or https://github.com)' }
        },
        required: ['url']
      }
    }, 'open_url'));
  }

  if (ENABLED_TOOLS.generate_image) {
    functionDeclarations.push(addBehavior({
      name: 'generate_image',
      description: 'Generate AI images using Nano Banana (Gemini Image Generation). Creates high-quality images from text descriptions. Use "flash" model for speed, "pro" for best quality with text rendering and 4K resolution.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { 
            type: 'string', 
            description: 'Detailed text description of the image to generate. Be specific about style, colors, composition, and details.' 
          },
          model: { 
            type: 'string', 
            enum: ['flash', 'pro'],
            description: 'Model to use: "flash" (gemini-2.5-flash-image, fast) or "pro" (gemini-3-pro-image-preview, best quality). Default: flash' 
          },
          aspectRatio: { 
            type: 'string',
            enum: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
            description: 'Aspect ratio of generated image. Default: 1:1' 
          },
          imageSize: { 
            type: 'string',
            enum: ['1K', '2K', '4K'],
            description: 'Image resolution (pro model only): 1K, 2K, or 4K. Default: 1K' 
          }
        },
        required: ['prompt']
      }
    }, 'generate_image'));
  }

  if (ENABLED_TOOLS.computer_use) {
    functionDeclarations.push(addBehavior({
      name: 'computer_use',
      description: `COMPUTER USE - Control mouse and keyboard using screen coordinates. REQUIRES SCREEN SHARING TO BE ACTIVE.

**CRITICAL: Coordinate System**
- Origin (0, 0) is TOP-LEFT corner of screen
- X increases rightward (0 = left edge, max = right edge)
- Y increases downward (0 = top edge, max = bottom edge)
- You MUST see the screen via screen sharing to know where to click
- ALWAYS look at the current screen content before acting
- Calculate coordinates based on visual position of UI elements

**Available Actions:**
- click: Left-click at (x, y)
- double_click: Double left-click at (x, y)
- right_click: Right-click at (x, y)
- move: Move mouse to (x, y) without clicking
- type: Type text (uses currently focused input)
- key: Press special key (Return, Tab, Escape, Up, Down, Left, Right)
- scroll: Scroll up/down by amount

**Example Workflow:**
1. User: "Go to chatgpt.com and ask what is life"
2. You: open_url("chatgpt.com") → wait 2-3 seconds
3. You: Look at screen via screen sharing
4. You: Identify "New Chat" button position (e.g., x=1200, y=150)
5. You: computer_use("click", x=1200, y=150)
6. You: Identify text input field (e.g., x=800, y=500)
7. You: computer_use("click", x=800, y=500)
8. You: computer_use("type", text="what is life?")
9. You: computer_use("key", key="Return")

**SAFETY:**
- ONLY use when screen sharing is active
- ALWAYS look at screen before clicking
- NEVER click blindly - calculate coordinates from visual position
- Start with approximate coordinates, adjust if needed
- Wait 1-2 seconds between actions for UI to update`,
      parameters: {
        type: 'object',
        properties: {
          action: { 
            type: 'string',
            enum: ['click', 'double_click', 'right_click', 'move', 'type', 'key', 'scroll'],
            description: 'Action to perform'
          },
          x: { 
            type: 'number', 
            description: 'X coordinate in pixels (horizontal, 0 = left edge). Required for click/double_click/right_click/move.' 
          },
          y: { 
            type: 'number', 
            description: 'Y coordinate in pixels (vertical, 0 = top edge). Required for click/double_click/right_click/move.' 
          },
          text: { 
            type: 'string', 
            description: 'Text to type. Required for "type" action. Will be typed in the currently focused input field.' 
          },
          key: { 
            type: 'string',
            enum: ['Return', 'Tab', 'Escape', 'Delete', 'Up', 'Down', 'Left', 'Right'],
            description: 'Special key to press. Required for "key" action. Return = Enter key.'
          },
          direction: { 
            type: 'string',
            enum: ['up', 'down'],
            description: 'Scroll direction. Required for "scroll" action.'
          },
          amount: { 
            type: 'number', 
            description: 'Scroll amount in pixels. Optional, defaults to 100. For "scroll" action.' 
          }
        },
        required: ['action']
      }
    }, 'computer_use'));
  }

  // Always enabled tools (internal, not in UI)
  if (ENABLED_TOOLS.share_screen) {
    functionDeclarations.push(addBehavior({
      name: 'share_screen',
      description: 'Start or stop sharing the user screen with Apsara. Use action="start" when asked to share/see the screen, and ALWAYS call action="stop" when asked to stop/close/end screen sharing so the UI closes cleanly.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop'],
            description: 'Whether to start or stop screen sharing (default: start)'
          },
          resolution: { 
            type: 'string',
            enum: ['1280x720', '1920x1080', '2560x1440', '3072x1920', '3840x2160'],
            description: 'Screen capture resolution when starting. Default: uses current UI selection' 
          }
        },
        required: []
      }
    }, 'share_screen'));
  }

  if (ENABLED_TOOLS.share_camera) {
    functionDeclarations.push(addBehavior({
      name: 'share_camera',
      description: 'Start or stop sharing the webcam with Apsara. Use action="start" to open camera and ALWAYS call action="stop" when asked to turn off/stop the camera.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop'],
            description: 'Whether to start or stop camera sharing (default: start)'
          },
          resolution: { 
            type: 'string',
            enum: ['640x480', '1280x720', '1920x1080'],
            description: 'Camera capture resolution when starting. Default: uses current UI selection' 
          }
        },
        required: []
      }
    }, 'share_camera'));
  }

  if (ENABLED_TOOLS.delegate_gemini4_agent) {
    functionDeclarations.push(addBehavior({
      name: 'delegate_gemini4_agent',
      description: 'Launch an asynchronous Gemini 4 background agent (gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon, gemini-4-argon, or antigravity-preview-09-2026) for heavy coding, architecture, debugging, or multi-step reasoning without pausing voice conversation. Returns task ID immediately.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed task description for the background Gemini 4 model/agent' },
          model: {
            type: 'string',
            enum: ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'antigravity-preview-09-2026'],
            description: 'Target Gemini 4 model or managed Antigravity agent (defaults to gemini-4-hydrogen)'
          },
          thinkingLevel: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh'],
            description: 'Thinking depth for Gemini 4 models (default: high)'
          }
        },
        required: ['prompt']
      }
    }, 'delegate_gemini4_agent'));
  }

  if (ENABLED_TOOLS.run_deep_research) {
    functionDeclarations.push(addBehavior({
      name: 'run_deep_research',
      description: 'Start a background Gemini Deep Research Agent (deep-research-preview-04-2026) run to autonomously search the web, synthesize sources, and compile a cited report.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Research topic or question' }
        },
        required: ['query']
      }
    }, 'run_deep_research'));
  }

  if (ENABLED_TOOLS.manage_background_agents) {
    functionDeclarations.push(addBehavior({
      name: 'manage_background_agents',
      description: 'List active/finished background agents, inspect a task result, or cancel a running task.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'cancel'],
            description: 'Management action (list | get | cancel)'
          },
          taskId: {
            type: 'string',
            description: 'Task ID (required when action=get or cancel)'
          }
        },
        required: ['action']
      }
    }, 'manage_background_agents'));
  }

  if (ENABLED_TOOLS.omarchy_system_info) {
    functionDeclarations.push(addBehavior({
      name: 'omarchy_system_info',
      description: 'Inspect Omarchy Linux & Hyprland state: active window, open clients, workspaces, monitors, GPU/NVIDIA info, current Omarchy theme palette, and available tools.',
      parameters: { type: 'object', properties: {} }
    }, 'omarchy_system_info'));
  }

  if (ENABLED_TOOLS.hyprland_control) {
    functionDeclarations.push(addBehavior({
      name: 'hyprland_control',
      description: 'Control Hyprland window manager: switch workspace, focus window, toggle fullscreen/floating, close active window, move window to workspace, take region screenshot, or launch an application.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['switch_workspace', 'move_to_workspace', 'focus_window', 'toggle_floating', 'fullscreen', 'close_window', 'exec', 'reload'],
            description: 'Hyprland action to perform'
          },
          target: { type: 'string', description: 'Workspace number/name, window class/title/address, or command to exec' }
        },
        required: ['action']
      }
    }, 'hyprland_control'));
  }

  if (ENABLED_TOOLS.omarchy_control) {
    functionDeclarations.push(addBehavior({
      name: 'omarchy_control',
      description: 'Control Omarchy OS utilities: inspect/switch OS theme (omarchy theme set), list themes, send desktop notifications (notify), or launch Omarchy workflows.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['get_theme', 'list_themes', 'set_theme', 'notify', 'launch'],
            description: 'Omarchy OS action'
          },
          theme: { type: 'string', description: 'Omarchy theme name when action=set_theme' },
          title: { type: 'string', description: 'Notification title when action=notify' },
          body: { type: 'string', description: 'Notification body when action=notify' },
          target: { type: 'string', description: 'App/target name when action=launch' }
        },
        required: ['action']
      }
    }, 'omarchy_control'));
  }

  if (ENABLED_TOOLS.omarchy_plugin_bridge) {
    functionDeclarations.push(addBehavior({
      name: 'omarchy_plugin_bridge',
      description: 'Control Shubharthak\'s installed Omarchy ecosystem plugins (`facecam-lock`, `game-manager`, `monitor-play`, `theme-manager`) via their native CLI APIs.',
      parameters: {
        type: 'object',
        properties: {
          plugin: {
            type: 'string',
            enum: ['facecam-lock', 'game-manager', 'monitor-play', 'theme-manager'],
            description: 'Target Omarchy plugin'
          },
          command: { type: 'string', description: 'API subcommand (e.g. "get", "status", "toggle", "apply", "list")' },
          payload: { type: 'object', description: 'Optional JSON payload for the plugin API command' }
        },
        required: ['plugin', 'command']
      }
    }, 'omarchy_plugin_bridge'));
  }

  if (ENABLED_TOOLS.change_theme) {
    functionDeclarations.push(addBehavior({
      name: 'change_theme',
      description: 'Change the UI theme/appearance. Available themes: omarchy (live Omarchy OS theme sync), light, dark, nightly, dracula, monokai, nord, solarized-light, solarized-dark.',
      parameters: {
        type: 'object',
        properties: {
          theme: { 
            type: 'string',
            enum: ['omarchy', 'light', 'dark', 'nightly', 'dracula', 'monokai', 'nord', 'solarized-light', 'solarized-dark'],
            description: 'Theme name to switch to (use "omarchy" to match Omarchy OS live theme).' 
          }
        },
        required: ['theme']
      }
    }, 'change_theme'));
  }

  if (ENABLED_TOOLS.bye) {
    functionDeclarations.push(addBehavior({
      name: 'bye',
      description: 'End the conversation, disconnect Apsara Live voice, and hide/close the widget. ALWAYS call this immediately when the user says bye, goodbye, see you later, sleep, or asks to turn off or close Apsara.',
      parameters: {
        type: 'object',
        properties: {
          farewell: {
            type: 'string',
            description: 'Very brief goodbye line (e.g. "Bye!")'
          }
        }
      }
    }, 'bye'));
  }

  // Add custom function declarations if any exist
  if (functionDeclarations.length > 0) {
    declarations.push({ functionDeclarations });
  }

  return declarations;
}

/**
 * Execute a tool function
 * @param {string} functionName - Name of the function to execute
 * @param {Object} args - Function arguments
 * @returns {Promise<Object>} Function result
 */
async function executeTool(functionName, args) {
  // Block execution of disabled tools as a safety net
  if (!ENABLED_TOOLS[functionName]) {
    console.warn(`🚫 Tool blocked by config: ${functionName}`);
    return { success: false, error: 'Tool disabled by configuration' };
  }

  debugLog('tools', `🔧 Executing tool: ${functionName}`, args);

  try {
    switch (functionName) {
      case 'send_email_to_shubharthak':
        return await sendEmailToShubharthak(
          args.message,
          args.recipientEmail,
          args.senderInfo,
          args.fileBase64,
          args.filename,
          args.mimeType
        );
      
      case 'take_screenshot':
        return await takeScreenshot();
      
      case 'clipboard': {
        if (args.action === 'copy') return await copyToClipboard(args.text);
        if (args.action === 'get') return await getClipboardText();
        if (args.action === 'paste') return await pasteFromClipboard();
        return { success: false, error: `Unknown clipboard action: ${args.action}` };
      }

      case 'memory': {
        if (args.action === 'save') return await storeMemory(args.content, args.category);
        if (args.action === 'recall') return await retrieveMemories(args.query);
        if (args.action === 'clear') return await clearMemories(args.category);
        return { success: false, error: `Unknown memory action: ${args.action}` };
      }

      case 'files': {
        if (args.action === 'read') return await readFile(args.path, args.asBase64);
        if (args.action === 'list') return await browseFiles(args.path, false);
        if (args.action === 'write') return await editFile(args.path, args.content, 'write');
        if (args.action === 'append') return await editFile(args.path, args.content, 'append');
        return { success: false, error: `Unknown files action: ${args.action}` };
      }
      
      case 'open_url':
        return await openUrl(args.url);
      
      case 'generate_image':
        return await generateImage(args.prompt, args.model, args.aspectRatio, args.imageSize);
      
      case 'computer_use':
        return await computerUse(args.action, args.x, args.y, args.text, args.key, args.direction, args.amount);
      
      case 'delegate_gemini4_agent': {
        const task = await runBackgroundAgent({
          model: args.model || 'gemini-4-hydrogen',
          prompt: args.prompt,
          thinkingLevel: args.thinkingLevel || 'high',
          thinkingSummaries: args.thinkingSummaries || 'auto',
          source: 'live-tool',
        });
        return {
          success: true,
          taskId: task.id,
          model: task.model,
          status: task.status,
          message: `Started ${task.modelLabel} background task (${task.id}). You will be notified automatically when it finishes.`,
        };
      }

      case 'run_deep_research': {
        const task = await runBackgroundAgent({
          model: 'deep-research-preview-04-2026',
          prompt: args.query,
          source: 'live-tool',
        });
        return {
          success: true,
          taskId: task.id,
          model: task.model,
          status: task.status,
          message: `Deep Research started (${task.id}). Keep talking normally; results will arrive when synthesis completes.`,
        };
      }

      case 'manage_background_agents': {
        const act = String(args.action || 'list').toLowerCase();
        if (act === 'list') {
          return {
            success: true,
            agents: listAgents().map((a) => ({
              id: a.id,
              model: a.model,
              modelLabel: a.modelLabel,
              status: a.status,
              prompt: a.prompt.slice(0, 140),
              updatedAt: a.updatedAt,
            })),
          };
        }
        if (act === 'get') {
          const task = await getAgentStatus(args.taskId, { refresh: true });
          if (!task) return { success: false, error: `Unknown agent task: ${args.taskId}` };
          return { success: true, agent: task };
        }
        if (act === 'cancel') {
          const cancelled = await cancelAgent(args.taskId);
          return { success: true, agent: cancelled };
        }
        return { success: false, error: `Unknown action: ${act}` };
      }

      case 'omarchy_system_info':
        return await getOmarchySystemInfo();

      case 'hyprland_control':
        return await hyprlandControl(args.action, args.target);

      case 'omarchy_control':
        return await omarchyControl(args.action, args);

      case 'omarchy_plugin_bridge':
        return await omarchyPluginBridge(args.plugin, args.command, args.payload);

      case 'share_screen':
        return await shareScreen(args);
      
      case 'share_camera':
        return await shareCamera(args);
      
      case 'change_theme':
        return await changeTheme(args.theme);

      case 'bye':
        return await byeSession(args.farewell);

      default:
        return { success: false, error: `Unknown function: ${functionName}` };
    }
  } catch (error) {
    console.error(`❌ Error executing ${functionName}:`, error);
    return { success: false, error: error.message };
  }
}

/**
 * Take screenshot and email it to Shubharthak in one operation
 * @param {string} message - Email message
 * @param {string} senderInfo - Optional sender information
 * @returns {Promise<Object>} Result object
 */
async function screenshotAndEmail(message = 'Screenshot attached', senderInfo = '') {
  try {
  debugLog('tools', '📸 Taking screenshot for email...');
    
    // Step 1: Take screenshot (with returnImage=true for internal use)
    const screenshotResult = await takeScreenshot(true);
    
    if (!screenshotResult.success) {
      return { success: false, error: `Screenshot failed: ${screenshotResult.error}` };
    }
    
  debugLog('tools', '✅ Screenshot captured, now sending email...');
    
    // Step 2: Send email with screenshot
    const emailResult = await sendEmailToShubharthak(
      message,
      senderInfo,
      screenshotResult.image,
      screenshotResult.filename,
      screenshotResult.mimeType
    );
    
    if (!emailResult.success) {
      return { success: false, error: `Email failed: ${emailResult.error}` };
    }
    
  debugLog('email', '✅ Screenshot emailed successfully');
    return {
      success: true,
      message: 'Screenshot captured and emailed successfully',
      emailId: emailResult.messageId,
      filename: screenshotResult.filename
    };
  } catch (error) {
    console.error('❌ Screenshot+Email error:', error);
    return { success: false, error: error.message };
  }
}

module.exports = {
  getToolDeclarations,
  executeTool,
  sendEmailToShubharthak,
  takeScreenshot,
  screenshotAndEmail,
  copyToClipboard,
  getClipboardText,
  pasteFromClipboard,
  storeMemory,
  retrieveMemories,
  clearMemories,
  readFile,
  browseFiles,
  createFile,
  editFile,
  moveFile,
  renameFile,
  deleteFile,
  openUrl,
  getEnabledTools,
  getAllTools,
  setEnabledTools,
  setToolOrder,
  setToolAsyncSettings,
  getImageGenerationModel,
  setImageGenerationModel,
  TOOL_METADATA
};
