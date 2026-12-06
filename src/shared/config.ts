// ─────────────────────────────────────────────────────────────────────────────
// Application Configuration
// ─────────────────────────────────────────────────────────────────────────────

import type { FABSettings, ImageSettings } from './types';

// Chrome storage key for persisting rules
export const STORAGE_KEY = 'slimeData';

// Chrome storage key for FAB settings
export const FAB_SETTINGS_KEY = 'slimeFabSettings';

// Chrome storage key for default rule mappings
export const DEFAULT_RULES_KEY = 'slimeDefaultRules';

// Chrome storage key for images
export const IMAGES_STORAGE_KEY = 'slimeImages';

// Chrome storage key for image settings
export const IMAGE_SETTINGS_KEY = 'slimeImageSettings';

// Chrome storage key for collections
export const COLLECTIONS_STORAGE_KEY = 'slimeCollections';

// Chrome storage key for sidebar preference
export const SIDEBAR_PREFERENCE_KEY = 'slimeSidebarOpen';

// Web Lock that serializes every read-change-write of Slime's storage
export const STORAGE_LOCK_NAME = 'slimeStorage';

// Special reserved ID for "Default" collection
export const DEFAULT_COLLECTION_ID = '__default__';

// Import/Export versioning
export const CURRENT_VERSION = 1;
export const SUPPORTED_VERSIONS = [1] as const;

// Default FAB settings
export const DEFAULT_FAB_SETTINGS: FABSettings = {
  enabled: false,
  position: { x: 5, y: 10 }, // 5% from right, 10% from bottom
  shortcut: { modifier: 'ctrl', key: 'q' }, // Ctrl+Q default
};

// Default image settings
export const DEFAULT_IMAGE_SETTINGS: ImageSettings = {
  maxStorageBytes: 10 * 1024 * 1024, // 10 MB default
};

// Image storage limits
export const MIN_IMAGE_STORAGE_MB = 1;   // 1 MB minimum
export const MAX_IMAGE_STORAGE_MB = 100; // 100 MB maximum


// ─────────────────────────────────────────────────────────────────────────────
// MCP (agent connection) Configuration
// ─────────────────────────────────────────────────────────────────────────────

// Native messaging host that serves MCP over HTTP on 127.0.0.1
export const MCP_HOST_NAME = 'com.slime.mcp';

// Default local port for the MCP server
export const MCP_DEFAULT_PORT = 47823;

// File name of the downloadable setup script
export const MCP_SETUP_FILE = 'slime-mcp-setup.mjs';

// Global the setup script uses to embed the helper and extension ID
export const MCP_SETUP_GLOBAL = '__slimeMcpSetup';

// Chrome storage key for MCP settings (storage.local)
export const MCP_SETTINGS_KEY = 'slimeMcpSettings';

// Chrome storage key for MCP server status (storage.session)
export const MCP_STATUS_KEY = 'slimeMcpStatus';
