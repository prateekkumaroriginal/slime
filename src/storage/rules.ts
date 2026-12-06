import { z } from 'zod';
import type {
  FillRule,
  StorageData,
  FABSettings,
  DefaultRuleMapping,
  DefaultRulesData,
  StoredImage,
  ImageSettings,
  ImagesStorageData,
  Collection,
  CollectionsStorageData,
} from '@/shared/types';
import {
  STORAGE_KEY,
  CURRENT_VERSION,
  SUPPORTED_VERSIONS,
  FAB_SETTINGS_KEY,
  DEFAULT_RULES_KEY,
  DEFAULT_FAB_SETTINGS,
  IMAGES_STORAGE_KEY,
  IMAGE_SETTINGS_KEY,
  DEFAULT_IMAGE_SETTINGS,
  COLLECTIONS_STORAGE_KEY,
  DEFAULT_COLLECTION_ID,
  STORAGE_LOCK_NAME,
} from '@/shared/config';

// ─────────────────────────────────────────────────────────────────────────────
// Zod Schema for Import Validation (with custom error messages)
// ─────────────────────────────────────────────────────────────────────────────

const PostActionSchema = z.object({
  id: z.string({ message: 'PostAction id must be a string' }),
  type: z.enum(['click', 'focus', 'pressKey', 'wait'], { message: 'PostAction type must be "click", "focus", "pressKey", or "wait"' }),
  selector: z.string({ message: 'PostAction selector must be a string' }).optional(),
  key: z.string({ message: 'PostAction key must be a string' }).optional(),
  delay: z.number({ message: 'PostAction delay must be a number' }).optional(),
});

const FieldMappingSchema = z.object({
  id: z.string({ message: 'Field id must be a string' }),
  selector: z.string({ message: 'Field selector must be a string' }),
  matchType: z.enum(['id', 'name', 'querySelector'], { message: 'matchType must be "id", "name", or "querySelector"' }),
  valueType: z.enum(['static', 'template', 'title', 'desc', 'image'], { message: 'valueType must be "static", "template", "title", "desc", or "image"' }),
  value: z.string({ message: 'Field value must be a string' }),
  minLength: z.number({ message: 'minLength must be a number' }).optional(),
  maxLength: z.number({ message: 'maxLength must be a number' }).optional(),
  imageId: z.string({ message: 'imageId must be a string' }).optional(),
  postActions: z.array(PostActionSchema, { message: 'postActions must be an array' }).optional(),
});

const RepeatGroupFieldSchema = z.object({
  id: z.string({ message: 'Repeat group field id must be a string' }),
  label: z.string({ message: 'Repeat group field label must be a string' }),
  selector: z.string({ message: 'Repeat group field selector must be a string' }),
  matchType: z.enum(['id', 'name', 'querySelector'], { message: 'matchType must be "id", "name", or "querySelector"' }),
});

const RowDataSchema = z.object({
  id: z.string({ message: 'Row id must be a string' }),
  values: z.record(z.string(), z.string({ message: 'Row values must be strings' }), { message: 'Row values must be an object' }),
});

// Repeat groups aren't part of the import format; rule editors validate them with this schema
export const RepeatGroupSchema = z.object({
  id: z.string({ message: 'Repeat group id must be a string' }),
  name: z.string({ message: 'Repeat group name must be a string' }),
  rowSelector: z.string({ message: 'rowSelector must be a string' }),
  fields: z.array(RepeatGroupFieldSchema, { message: 'Repeat group fields must be an array' }),
  rows: z.array(RowDataSchema, { message: 'Repeat group rows must be an array' }),
  postActions: z.array(PostActionSchema, { message: 'postActions must be an array' }).optional(),
});

export const FillRuleSchema = z.object({
  name: z.string({ message: 'Rule name must be a string' }),
  urlPattern: z.string({ message: 'urlPattern must be a string' }),
  fields: z.array(FieldMappingSchema, { message: 'fields must be an array' }),
  enabled: z.boolean({ message: 'enabled must be a boolean' }),
  incrementCounter: z.number({ message: 'incrementCounter must be a number' }).optional(),
  collectionId: z.string({ message: 'collectionId must be a string' }).optional(),
  postActions: z.array(PostActionSchema, { message: 'postActions must be an array' }).optional(),
  closeTabOnSuccess: z.boolean({ message: 'closeTabOnSuccess must be a boolean' }).optional(),
});

const ImportSchema = z.object({
  version: z
    .number({ message: 'version must be a number' })
    .refine((v) => SUPPORTED_VERSIONS.includes(v as typeof SUPPORTED_VERSIONS[number]), {
      message: `Unsupported version. Supported: ${SUPPORTED_VERSIONS.join(', ')}`,
    }),
  rules: z.array(FillRuleSchema, { message: 'rules must be an array' }),
  exportedAt: z.number().optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Storage Lock
// ─────────────────────────────────────────────────────────────────────────────

// Serializes every read-change-write of Slime's storage across the options page,
// popup, and service worker (including agent changes made over MCP), so one save
// can't overwrite another. Web Locks aren't reentrant: code running under the lock
// must not call another function that takes it.
export async function withStorageLock<T>(run: () => Promise<T>): Promise<T> {
  return await navigator.locks.request(STORAGE_LOCK_NAME, run) as T;
}

// Rules, collections, and default mappings read together under the storage lock
export interface StorageSnapshot {
  rules: FillRule[];
  collections: Collection[];
  defaultMappings: DefaultRuleMapping[];
}

// Reads rules, collections, and default mappings under the storage lock and lets
// `change` edit them in place. The keys it changed are saved in one write.
// Nothing is saved if `change` throws.
export function updateStorage<T>(change: (data: StorageSnapshot) => T | Promise<T>): Promise<T> {
  return withStorageLock(async () => {
    const data: StorageSnapshot = {
      rules: await getRules(),
      collections: await getCollections(),
      defaultMappings: await getDefaultRuleMappings(),
    };
    const before = {
      rules: JSON.stringify(data.rules),
      collections: JSON.stringify(data.collections),
      defaultMappings: JSON.stringify(data.defaultMappings),
    };
    const result = await change(data);

    const updates: Record<string, unknown> = {};
    if (JSON.stringify(data.rules) !== before.rules) {
      updates[STORAGE_KEY] = { rules: data.rules } satisfies StorageData;
    }
    if (JSON.stringify(data.collections) !== before.collections) {
      updates[COLLECTIONS_STORAGE_KEY] = { collections: data.collections } satisfies CollectionsStorageData;
    }
    if (JSON.stringify(data.defaultMappings) !== before.defaultMappings) {
      updates[DEFAULT_RULES_KEY] = { mappings: data.defaultMappings } satisfies DefaultRulesData;
    }
    if (Object.keys(updates).length > 0) {
      await chrome.storage.local.set(updates);
    }
    return result;
  });
}

// Get all rules from storage
export async function getRules(): Promise<FillRule[]> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const data = result[STORAGE_KEY] as StorageData | undefined;
  return data?.rules ?? [];
}

// Save all rules to storage
export async function saveRules(rules: FillRule[]): Promise<void> {
  const data: StorageData = { rules };
  await chrome.storage.local.set({ [STORAGE_KEY]: data });
}

// Get a single rule by ID
export async function getRule(id: string): Promise<FillRule | undefined> {
  const rules = await getRules();
  return rules.find((r) => r.id === id);
}

// Add a new rule
export async function addRule(rule: FillRule): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    rules.push(rule);
    await saveRules(rules);
  });
}

// Update an existing rule
export async function updateRule(updatedRule: FillRule): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const index = rules.findIndex((r) => r.id === updatedRule.id);
    if (index !== -1) {
      const oldRule = rules[index];
      const urlPatternChanged = oldRule.urlPattern !== updatedRule.urlPattern;

      // Update the rule
      rules[index] = { ...updatedRule, updatedAt: Date.now() };
      await saveRules(rules);

      // If urlPattern changed, update associated default mapping
      if (urlPatternChanged) {
        const mappings = await getDefaultRuleMappings();
        if (moveDefaultMapping(mappings, updatedRule.id, updatedRule.urlPattern)) {
          await saveDefaultRuleMappings(mappings);
        }
      }
    }
  });
}

// Keep a rule's default mapping on the rule's urlPattern after the pattern changes.
// Edits `mappings` in place and returns whether anything changed.
export function moveDefaultMapping(mappings: DefaultRuleMapping[], ruleId: string, newPattern: string): boolean {
  const mappingIndex = mappings.findIndex(m => m.ruleId === ruleId);

  if (mappingIndex === -1) {
    // No default mapping for this rule - nothing to update
    return false;
  }

  // Update the mapping's urlPattern to match the new rule pattern
  mappings[mappingIndex] = { ...mappings[mappingIndex], urlPattern: newPattern };
  return true;
}

// Toggle rule enabled state
export async function toggleRule(id: string): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const rule = rules.find((r) => r.id === id);
    if (rule) {
      rule.enabled = !rule.enabled;
      rule.updatedAt = Date.now();
      await saveRules(rules);
    }
  });
}

// Update increment counter for a rule
export async function updateIncrement(id: string, newValue: number): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const rule = rules.find((r) => r.id === id);
    if (rule) {
      rule.incrementCounter = newValue;
      await saveRules(rules);
    }
  });
}

// Reset increment counter for a rule
export async function resetIncrement(id: string): Promise<void> {
  await updateIncrement(id, 0);
}

// Get rules matching a URL
// Supports /regex/ syntax for raw regex patterns
export function matchesUrl(pattern: string, url: string): boolean {
  // Handle wildcard patterns like "*://example.com/*"
  if (pattern === '*' || pattern === '<all_urls>') {
    return true;
  }

  try {
    // Check for /regex/ syntax
    const regexMatch = pattern.match(/^\/(.+)\/$/);
    if (regexMatch) {
      // Use raw regex pattern
      const regex = new RegExp(regexMatch[1]);
      return regex.test(url);
    }

    // Convert Chrome extension URL pattern to regex (wildcard mode)
    const regexPattern = pattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // Escape special regex chars (including *)
      .replace(/\\\*/g, '.*'); // Convert escaped \* back to .*

    const regex = new RegExp(`^${regexPattern}$`, 'i');
    return regex.test(url);
  } catch {
    return false;
  }
}

// Get rules that match a specific URL
export async function getRulesForUrl(url: string): Promise<FillRule[]> {
  const rules = await getRules();
  return rules.filter((rule) => rule.enabled && !rule.isArchived && matchesUrl(rule.urlPattern, url));
}

// Get active (non-archived) rules
export async function getActiveRules(): Promise<FillRule[]> {
  const rules = await getRules();
  return rules.filter((rule) => !rule.isArchived);
}

// Get archived rules
export async function getArchivedRules(): Promise<FillRule[]> {
  const rules = await getRules();
  return rules.filter((rule) => rule.isArchived === true);
}

// Archive a rule by ID
export async function archiveRule(id: string): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const rule = rules.find((r) => r.id === id);
    if (rule) {
      rule.isArchived = true;
      rule.updatedAt = Date.now();
      await saveRules(rules);
    }
  });
}

// Restore an archived rule by ID
export async function restoreRule(id: string): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const rule = rules.find((r) => r.id === id);
    if (rule) {
      restoreRuleIn(rule, await getCollections());
      await saveRules(rules);
    }
  });
}

// Mark a rule active again. If its collection was deleted, it moves to Default.
export function restoreRuleIn(rule: FillRule, collections: Collection[]): void {
  rule.isArchived = false;
  rule.updatedAt = Date.now();

  // Validate collectionId - if collection was deleted, move to Default
  if (rule.collectionId) {
    const collectionExists = collections.some(c => c.id === rule.collectionId);
    if (!collectionExists) {
      rule.collectionId = undefined;
    }
  }
}

// Permanently delete a rule by ID (actually removes from storage)
export async function permanentlyDeleteRule(id: string): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const filtered = rules.filter((r) => r.id !== id);
    await saveRules(filtered);

    // Also remove any default mapping for this rule
    const mappings = await getDefaultRuleMappings();
    const remaining = mappings.filter(m => m.ruleId !== id);
    if (remaining.length !== mappings.length) {
      await saveDefaultRuleMappings(remaining);
    }
  });
}

// Generate a unique ID
export function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

// Create a new empty rule
export function createEmptyRule(): FillRule {
  const now = Date.now();
  return {
    id: generateId(),
    name: '',
    urlPattern: '*',
    fields: [],
    enabled: true,
    incrementCounter: 1,
    createdAt: now,
    updatedAt: now,
  };
}

// Export all rules as JSON string
export async function exportRulesToJson(): Promise<string> {
  const rules = await getRules();
  return JSON.stringify({ rules, exportedAt: Date.now(), version: CURRENT_VERSION }, null, 2);
}

// Export a single rule as JSON string
export function exportSingleRuleToJson(rule: FillRule): string {
  return JSON.stringify({ rules: [rule], exportedAt: Date.now(), version: CURRENT_VERSION }, null, 2);
}

// Validation error for import
export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportValidationError';
  }
}

// Format Zod errors into readable strings with paths
function formatZodErrors(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
    return `${path}: ${issue.message}`;
  });
}

// Import rules from JSON, adding them to existing rules
// Throws ImportValidationError if validation fails
// Returns the count of imported rules
export async function importRulesFromJson(jsonString: string): Promise<number> {
  // Parse JSON
  let rawData: unknown;
  try {
    rawData = JSON.parse(jsonString);
  } catch (parseError) {
    const message = parseError instanceof Error ? parseError.message : 'Unknown parse error';
    throw new ImportValidationError(`Invalid JSON: ${message}`);
  }

  // Validate entire structure in one call
  const result = ImportSchema.safeParse(rawData);

  if (!result.success) {
    const errors = formatZodErrors(result.error);
    console.error('[Slime Import] Validation failed:', errors);
    throw new ImportValidationError(errors.join('\n'));
  }

  const { rules: validatedRules } = result.data;

  if (validatedRules.length === 0) {
    return 0;
  }

  // Generate new IDs and timestamps
  const now = Date.now();

  const newRules: FillRule[] = validatedRules.map((rule) => ({
    ...rule,
    id: generateId(),
    fields: rule.fields.map((f) => ({
      ...f,
      id: generateId(),
    })),
    incrementCounter: rule.incrementCounter ?? 1,
    createdAt: now,
    updatedAt: now,
  }));

  await withStorageLock(async () => {
    const existingRules = await getRules();
    await saveRules([...existingRules, ...newRules]);
  });
  return newRules.length;
}

// ─────────────────────────────────────────────────────────────────────────────
// FAB Settings Functions
// ─────────────────────────────────────────────────────────────────────────────

// Get FAB settings from storage
export async function getFABSettings(): Promise<FABSettings> {
  const result = await chrome.storage.local.get(FAB_SETTINGS_KEY);
  const stored = result[FAB_SETTINGS_KEY] as FABSettings | undefined;
  if (stored) {
    // Migrate old settings without shortcut
    if (!stored.shortcut) {
      stored.shortcut = { ...DEFAULT_FAB_SETTINGS.shortcut };
    }
    return stored;
  }
  return {
    enabled: DEFAULT_FAB_SETTINGS.enabled,
    position: { x: DEFAULT_FAB_SETTINGS.position.x, y: DEFAULT_FAB_SETTINGS.position.y },
    shortcut: { ...DEFAULT_FAB_SETTINGS.shortcut },
  };
}

// Save FAB settings to storage
export async function saveFABSettings(settings: FABSettings): Promise<void> {
  await chrome.storage.local.set({ [FAB_SETTINGS_KEY]: settings });
}

// Reset FAB position to default
export async function resetFABPosition(): Promise<FABSettings> {
  return withStorageLock(async () => {
    const settings = await getFABSettings();
    const updated: FABSettings = {
      ...settings,
      position: { ...DEFAULT_FAB_SETTINGS.position },
    };
    await saveFABSettings(updated);
    return updated;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Default Rule Mapping Functions
// ─────────────────────────────────────────────────────────────────────────────

// Get all default rule mappings
export async function getDefaultRuleMappings(): Promise<DefaultRuleMapping[]> {
  const result = await chrome.storage.local.get(DEFAULT_RULES_KEY);
  const data = result[DEFAULT_RULES_KEY] as DefaultRulesData | undefined;
  return data?.mappings ?? [];
}

// Save all default rule mappings
async function saveDefaultRuleMappings(mappings: DefaultRuleMapping[]): Promise<void> {
  const data: DefaultRulesData = { mappings };
  await chrome.storage.local.set({ [DEFAULT_RULES_KEY]: data });
}

// Calculate URL pattern specificity score for priority matching
// Higher score = more specific pattern
export function calculatePatternSpecificity(pattern: string): number {
  // Wildcard patterns have lowest priority
  if (pattern === '*' || pattern === '<all_urls>') {
    return 0;
  }

  // Check for regex pattern
  if (pattern.match(/^\/(.+)\/$/)) {
    // Regex patterns get medium-high priority based on length
    return 300 + pattern.length;
  }

  let score = 0;

  // Has specific protocol (not *)
  if (!pattern.startsWith('*://')) {
    score += 100;
  }

  // Has specific domain (not just wildcards)
  const domainMatch = pattern.match(/:\/\/([^/]+)/);
  if (domainMatch) {
    const domain = domainMatch[1];
    if (!domain.startsWith('*')) {
      score += 200;
    }
    // More domain segments = more specific
    score += (domain.split('.').length - 1) * 10;
  }

  // Has path component
  const pathMatch = pattern.match(/:\/\/[^/]+(\/.*)/);
  if (pathMatch) {
    const path = pathMatch[1];
    // More path segments = more specific
    const segments = path.split('/').filter(Boolean);
    score += segments.length * 50;

    // Exact path (no wildcards) is most specific
    if (!path.includes('*')) {
      score += 500;
    }
  }

  return score;
}

// Get the default rule for a specific URL (finds highest priority matching pattern)
export async function getDefaultRuleForUrl(url: string): Promise<{ rule: FillRule; mapping: DefaultRuleMapping } | null> {
  const mappings = await getDefaultRuleMappings();
  const rules = await getRules();

  // Find all matching patterns with their rules
  const matches: { mapping: DefaultRuleMapping; rule: FillRule; score: number }[] = [];

  for (const mapping of mappings) {
    if (matchesUrl(mapping.urlPattern, url)) {
      const rule = rules.find((r) => r.id === mapping.ruleId);
      // Validate that the mapping's urlPattern still matches the rule's current urlPattern
      // This filters out stale mappings where the rule's urlPattern was changed after setting as default
      if (rule && rule.enabled && !rule.isArchived && rule.urlPattern === mapping.urlPattern) {
        matches.push({
          mapping,
          rule,
          score: calculatePatternSpecificity(mapping.urlPattern),
        });
      }
    }
  }

  if (matches.length === 0) {
    return null;
  }

  // Sort by score descending and return highest priority
  matches.sort((a, b) => b.score - a.score);
  return { rule: matches[0].rule, mapping: matches[0].mapping };
}

// Set a rule as default for a URL pattern (replaces any existing default for that pattern)
export async function setDefaultRuleForUrl(urlPattern: string, ruleId: string): Promise<void> {
  await withStorageLock(async () => {
    const mappings = await getDefaultRuleMappings();

    // Remove any existing mapping for this pattern
    const filtered = mappings.filter((m) => m.urlPattern !== urlPattern);

    // Add new mapping
    filtered.push({ urlPattern, ruleId });

    await saveDefaultRuleMappings(filtered);
  });
}

// Remove default rule for a URL pattern
export async function removeDefaultRuleForUrl(urlPattern: string): Promise<void> {
  await withStorageLock(async () => {
    const mappings = await getDefaultRuleMappings();
    const filtered = mappings.filter((m) => m.urlPattern !== urlPattern);
    await saveDefaultRuleMappings(filtered);
  });
}

// Check if a rule is set as default for any pattern
export async function isRuleDefaultForPattern(ruleId: string, urlPattern: string): Promise<boolean> {
  const mappings = await getDefaultRuleMappings();
  return mappings.some((m) => m.urlPattern === urlPattern && m.ruleId === ruleId);
}

// Get the active default rule ID for a URL (the one that would be used on click)
export async function getActiveDefaultRuleId(url: string): Promise<string | null> {
  const result = await getDefaultRuleForUrl(url);
  return result?.rule.id ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Image Storage Functions
// ─────────────────────────────────────────────────────────────────────────────

// Get all stored images
export async function getAllImages(): Promise<StoredImage[]> {
  const result = await chrome.storage.local.get(IMAGES_STORAGE_KEY);
  const data = result[IMAGES_STORAGE_KEY] as ImagesStorageData | undefined;
  return data?.images ?? [];
}

// Save all images to storage
async function saveAllImages(images: StoredImage[]): Promise<void> {
  const data: ImagesStorageData = { images };
  await chrome.storage.local.set({ [IMAGES_STORAGE_KEY]: data });
}

// Get a single image by ID
export async function getImage(id: string): Promise<StoredImage | null> {
  const images = await getAllImages();
  return images.find((img) => img.id === id) ?? null;
}

// Save a new image (from File object)
// Returns the image ID
// Throws error if storage limit would be exceeded
export async function saveImage(file: File): Promise<string> {
  // Check if we can store this image
  const canStore = await canStoreImage(file.size);
  if (!canStore) {
    throw new Error('Storage limit exceeded. Delete some images or increase the limit.');
  }

  // Convert file to base64 data URL
  const dataUrl = await fileToDataUrl(file);

  const newImage: StoredImage = {
    id: generateId(),
    name: file.name,
    mimeType: file.type,
    dataUrl,
    size: file.size,
    createdAt: Date.now(),
  };

  await saveImageDirect(newImage);

  return newImage.id;
}

// Save image directly from StoredImage object (used by service worker)
export async function saveImageDirect(image: StoredImage): Promise<void> {
  await withStorageLock(async () => {
    const images = await getAllImages();
    images.push(image);
    await saveAllImages(images);
  });
}

// Delete an image by ID
export async function deleteImage(id: string): Promise<void> {
  await withStorageLock(async () => {
    const images = await getAllImages();
    const filtered = images.filter((img) => img.id !== id);
    await saveAllImages(filtered);
  });
}

// Convert File to base64 data URL
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read file as data URL'));
      }
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Image Settings Functions
// ─────────────────────────────────────────────────────────────────────────────

// Get image settings from storage
export async function getImageSettings(): Promise<ImageSettings> {
  const result = await chrome.storage.local.get(IMAGE_SETTINGS_KEY);
  const stored = result[IMAGE_SETTINGS_KEY] as ImageSettings | undefined;
  return stored ?? { ...DEFAULT_IMAGE_SETTINGS };
}

// Save image settings to storage
export async function saveImageSettings(settings: ImageSettings): Promise<void> {
  await chrome.storage.local.set({ [IMAGE_SETTINGS_KEY]: settings });
}

// Get current image storage usage
export async function getImageStorageUsage(): Promise<{ used: number; limit: number }> {
  const images = await getAllImages();
  const settings = await getImageSettings();

  const used = images.reduce((total, img) => total + img.size, 0);
  return { used, limit: settings.maxStorageBytes };
}

// Check if a new image of given size can be stored
export async function canStoreImage(fileSize: number): Promise<boolean> {
  const { used, limit } = await getImageStorageUsage();
  return used + fileSize <= limit;
}

// Format bytes to human-readable string (e.g., "2.4 MB")
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collections Functions
// ─────────────────────────────────────────────────────────────────────────────

// Get all collections from storage
export async function getCollections(): Promise<Collection[]> {
  const result = await chrome.storage.local.get(COLLECTIONS_STORAGE_KEY);
  const data = result[COLLECTIONS_STORAGE_KEY] as CollectionsStorageData | undefined;
  return data?.collections ?? [];
}

// Save all collections to storage (internal)
async function saveCollections(collections: Collection[]): Promise<void> {
  const data: CollectionsStorageData = { collections };
  await chrome.storage.local.set({ [COLLECTIONS_STORAGE_KEY]: data });
}

// Check a new collection name against the existing collections.
// Returns the trimmed name. `excludeId` skips the collection being renamed.
export function validateCollectionName(collections: Collection[], name: string, excludeId?: string): string {
  // Validate name is not "Default" (case-insensitive)
  if (name.toLowerCase().trim() === 'default') {
    throw new Error('Collection name cannot be "Default"');
  }

  // Validate name is not empty
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('Collection name cannot be empty');
  }

  // Check for duplicate names (case-insensitive)
  const nameExists = collections.some(c => c.id !== excludeId && c.name.toLowerCase() === trimmedName.toLowerCase());
  if (nameExists) {
    throw new Error(`A collection with the name "${trimmedName}" already exists`);
  }

  return trimmedName;
}

// Create a new collection
export async function addCollection(name: string): Promise<Collection> {
  return withStorageLock(async () => {
    const collections = await getCollections();
    const trimmedName = validateCollectionName(collections, name);

    const now = Date.now();
    const newCollection: Collection = {
      id: generateId(),
      name: trimmedName,
      createdAt: now,
      updatedAt: now,
    };

    collections.push(newCollection);
    await saveCollections(collections);

    return newCollection;
  });
}

// Update/rename a collection
export async function updateCollection(id: string, name: string): Promise<void> {
  // Prevent updating "Default" collection
  if (id === DEFAULT_COLLECTION_ID) {
    throw new Error('Cannot rename "Default" collection');
  }

  await withStorageLock(async () => {
    const collections = await getCollections();
    const trimmedName = validateCollectionName(collections, name, id);
    const index = collections.findIndex(c => c.id === id);

    if (index === -1) {
      throw new Error('Collection not found');
    }

    collections[index] = {
      ...collections[index],
      name: trimmedName,
      updatedAt: Date.now(),
    };

    await saveCollections(collections);
  });
}

// Delete a collection
export async function deleteCollection(id: string): Promise<void> {
  // Prevent deleting "Default" collection
  if (id === DEFAULT_COLLECTION_ID) {
    throw new Error('Cannot delete "Default" collection');
  }

  await withStorageLock(async () => {
    const collections = await getCollections();
    const index = collections.findIndex(c => c.id === id);

    if (index === -1) {
      throw new Error('Collection not found');
    }

    // Delete all non-archived rules in this collection
    const rules = await getRules();
    const rulesToDelete = rules.filter(r => r.collectionId === id && !r.isArchived);
    const ruleIdsToDelete = new Set(rulesToDelete.map(r => r.id));

    // Remove rules from storage
    const remainingRules = rules.filter(r => !ruleIdsToDelete.has(r.id));
    await saveRules(remainingRules);

    // Remove collection
    collections.splice(index, 1);
    await saveCollections(collections);
  });
}

// Get rules for a specific collection
export async function getRulesForCollection(collectionId: string | null): Promise<FillRule[]> {
  const rules = await getRules();
  
  if (collectionId === null) {
    // "All Rules" - return all rules
    return rules;
  }
  
  if (collectionId === DEFAULT_COLLECTION_ID) {
    // "Default" - return rules with no collectionId
    return rules.filter(r => !r.collectionId);
  }
  
  // Specific collection - return rules with matching collectionId
  return rules.filter(r => r.collectionId === collectionId);
}

// Re-export DEFAULT_COLLECTION_ID for convenience
export { DEFAULT_COLLECTION_ID };

// Move a rule to a different collection
export async function moveRuleToCollection(ruleId: string, collectionId: string | null): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();
    const rule = rules.find(r => r.id === ruleId);

    if (!rule) {
      throw new Error('Rule not found');
    }

    // Validate collection exists (if not null and not DEFAULT_COLLECTION_ID)
    if (collectionId !== null && collectionId !== DEFAULT_COLLECTION_ID) {
      const collections = await getCollections();
      const collectionExists = collections.some(c => c.id === collectionId);
      if (!collectionExists) {
        throw new Error('Collection not found');
      }
    }

    // Set collectionId (null = Default, undefined = Default)
    rule.collectionId = collectionId === DEFAULT_COLLECTION_ID ? undefined : collectionId || undefined;
    rule.updatedAt = Date.now();

    await saveRules(rules);
  });
}

// Reorder rules by saving them in the order specified by ruleIds
// Only reorders rules that are in the provided ruleIds array
export async function reorderRules(ruleIds: string[]): Promise<void> {
  await withStorageLock(async () => {
    const rules = await getRules();

    // Create a map for quick lookup
    const ruleMap = new Map(rules.map(r => [r.id, r]));

    // Build the new order: first the reordered rules, then any rules not in ruleIds
    const reorderedRules: FillRule[] = [];
    const ruleIdsSet = new Set(ruleIds);

    // Add rules in the new order
    for (const id of ruleIds) {
      const rule = ruleMap.get(id);
      if (rule) {
        reorderedRules.push(rule);
      }
    }

    // Add any remaining rules that weren't in the reorder list (e.g., archived rules)
    for (const rule of rules) {
      if (!ruleIdsSet.has(rule.id)) {
        reorderedRules.push(rule);
      }
    }

    await saveRules(reorderedRules);
  });
}

// Export a collection to JSON
export async function exportCollectionToJson(collectionId: string): Promise<string> {
  if (collectionId === DEFAULT_COLLECTION_ID) {
    throw new Error('Cannot export "Default" collection');
  }
  
  const collections = await getCollections();
  const collection = collections.find(c => c.id === collectionId);
  
  if (!collection) {
    throw new Error('Collection not found');
  }
  
  const rules = await getRulesForCollection(collectionId);
  
  return JSON.stringify({
    version: CURRENT_VERSION,
    collection: {
      name: collection.name,
    },
    rules: rules.map(r => {
      // Remove id, collectionId, createdAt, updatedAt for export
      const exportRule: Partial<FillRule> = { ...r };
      delete exportRule.id;
      delete exportRule.collectionId;
      delete exportRule.createdAt;
      delete exportRule.updatedAt;
      return exportRule;
    }),
    exportedAt: Date.now(),
  }, null, 2);
}
