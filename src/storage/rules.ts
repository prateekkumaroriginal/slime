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

const FillRuleSchema = z.object({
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
// Write Lock
// ─────────────────────────────────────────────────────────────────────────────

// Every write below reads a whole list, changes it, and stores it again. The lock is
// shared by the options page, popup, and service worker, so concurrent writes (such as
// several MCP calls at once) can't overwrite each other. It is not reentrant: a locked
// function must not call another locked function.
const RULES_LOCK = 'slimeRules';

function locked<Args extends unknown[], Result>(
  operation: (...args: Args) => Promise<Result>
): (...args: Args) => Promise<Result> {
  return async (...args) => await navigator.locks.request(RULES_LOCK, () => operation(...args));
}

// Get all rules from storage
export async function getRules(): Promise<FillRule[]> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const data = result[STORAGE_KEY] as StorageData | undefined;
  return data?.rules ?? [];
}

// Rules together with the data that refers to them
export interface RuleStorage {
  rules: FillRule[];
  collections: Collection[];
  defaultMappings: DefaultRuleMapping[];
}

export async function getRuleStorage(): Promise<RuleStorage> {
  const [rules, collections, defaultMappings] = await Promise.all([
    getRules(),
    getCollections(),
    getDefaultRuleMappings(),
  ]);
  return { rules, collections, defaultMappings };
}

// Change rules, collections, and default mappings in one write. Nothing is saved if update throws.
export const updateRuleStorage = locked(
  async (update: (current: RuleStorage) => RuleStorage): Promise<RuleStorage> => {
    const next = update(await getRuleStorage());
    await chrome.storage.local.set({
      [STORAGE_KEY]: { rules: next.rules } satisfies StorageData,
      [COLLECTIONS_STORAGE_KEY]: { collections: next.collections } satisfies CollectionsStorageData,
      [DEFAULT_RULES_KEY]: { mappings: next.defaultMappings } satisfies DefaultRulesData,
    });
    return next;
  }
);

// Call onChange when rules, collections, or default mappings change in any extension context
export function subscribeToRuleStorage(onChange: () => void): () => void {
  const keys = [STORAGE_KEY, COLLECTIONS_STORAGE_KEY, DEFAULT_RULES_KEY];
  function handleChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
    if (area === 'local' && keys.some((key) => key in changes)) onChange();
  }
  chrome.storage.onChanged.addListener(handleChange);
  return () => chrome.storage.onChanged.removeListener(handleChange);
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

// The ID if that collection still exists, otherwise undefined (Default collection)
async function resolveCollectionId(collectionId: string | undefined): Promise<string | undefined> {
  const collections = await getCollections();
  return collections.find((c) => c.id === collectionId)?.id;
}

// Add a new rule
export const addRule = locked(async (rule: FillRule): Promise<void> => {
  const rules = await getRules();
  rules.push({ ...rule, collectionId: await resolveCollectionId(rule.collectionId) });
  await saveRules(rules);
});

// Save an edited rule, but only if the stored rule still has the updatedAt that the caller
// last saw (undefined = deleted, which adds the rule again). Otherwise nothing is saved, and
// storedVersion is the updatedAt to pass once the user has agreed to replace that version.
export const updateRule = locked(
  async (
    updatedRule: FillRule,
    expectedVersion: number | undefined
  ): Promise<{ saved: boolean; storedVersion: number | undefined }> => {
    const rules = await getRules();
    const index = rules.findIndex((r) => r.id === updatedRule.id);
    const oldRule = index === -1 ? undefined : rules[index];
    const storedVersion = oldRule?.updatedAt;
    if (storedVersion !== expectedVersion) return { saved: false, storedVersion };

    const collectionId = await resolveCollectionId(updatedRule.collectionId);
    rules.splice(oldRule ? index : rules.length, 1, { ...updatedRule, collectionId, updatedAt: Date.now() });
    await saveRules(rules);

    // If urlPattern changed, update associated default mapping
    if (oldRule && oldRule.urlPattern !== updatedRule.urlPattern) {
      await syncDefaultMappingOnUrlPatternChange(updatedRule.id, updatedRule.urlPattern);
    }
    return { saved: true, storedVersion };
  }
);

// Sync default mapping when a rule's urlPattern changes
async function syncDefaultMappingOnUrlPatternChange(ruleId: string, newPattern: string): Promise<void> {
  const mappings = await getDefaultRuleMappings();
  const mappingIndex = mappings.findIndex(m => m.ruleId === ruleId);

  if (mappingIndex === -1) {
    // No default mapping for this rule - nothing to update
    return;
  }

  // Update the mapping's urlPattern to match the new rule pattern
  mappings[mappingIndex] = { ...mappings[mappingIndex], urlPattern: newPattern };
  await saveDefaultRuleMappings(mappings);
}

// Toggle rule enabled state
export const toggleRule = locked(async (id: string): Promise<void> => {
  const rules = await getRules();
  const rule = rules.find((r) => r.id === id);
  if (rule) {
    rule.enabled = !rule.enabled;
    rule.updatedAt = Date.now();
    await saveRules(rules);
  }
});

// Update increment counter for a rule
export const updateIncrement = locked(async (id: string, newValue: number): Promise<void> => {
  const rules = await getRules();
  const rule = rules.find((r) => r.id === id);
  if (rule) {
    rule.incrementCounter = newValue;
    await saveRules(rules);
  }
});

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

// updatedAt of a rule before and after a change
export interface RuleVersionChange {
  from: number;
  to: number;
}

// Archive a rule by ID
export const archiveRule = locked(async (id: string): Promise<RuleVersionChange | undefined> => {
  const rules = await getRules();
  const rule = rules.find((r) => r.id === id);
  if (rule) {
    const from = rule.updatedAt;
    rule.isArchived = true;
    rule.updatedAt = Date.now();
    await saveRules(rules);
    return { from, to: rule.updatedAt };
  }
});

// Restore an archived rule by ID
export const restoreRule = locked(async (id: string): Promise<RuleVersionChange | undefined> => {
  const rules = await getRules();
  const rule = rules.find((r) => r.id === id);
  if (rule) {
    const from = rule.updatedAt;
    rule.isArchived = false;
    rule.updatedAt = Date.now();
    rule.collectionId = await resolveCollectionId(rule.collectionId);
    await saveRules(rules);
    return { from, to: rule.updatedAt };
  }
});

// Permanently delete a rule by ID (actually removes from storage)
export const permanentlyDeleteRule = locked(async (id: string): Promise<void> => {
  const rules = await getRules();
  const filtered = rules.filter((r) => r.id !== id);
  await saveRules(filtered);

  // Also remove any default mapping for this rule
  await removeDefaultMappingForRule(id);
});

// Remove default mapping for a rule (by ruleId)
async function removeDefaultMappingForRule(ruleId: string): Promise<void> {
  const mappings = await getDefaultRuleMappings();
  const filtered = mappings.filter(m => m.ruleId !== ruleId);
  if (filtered.length !== mappings.length) {
    await saveDefaultRuleMappings(filtered);
  }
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
export const importRulesFromJson = locked(async (jsonString: string): Promise<number> => {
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
  const existingRules = await getRules();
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

  await saveRules([...existingRules, ...newRules]);
  return newRules.length;
});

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
  const settings = await getFABSettings();
  const updated: FABSettings = {
    ...settings,
    position: { ...DEFAULT_FAB_SETTINGS.position },
  };
  await saveFABSettings(updated);
  return updated;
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

// Set a rule as default for a URL pattern (replaces any existing default for that pattern).
// Returns false and saves nothing if the rule no longer exists with that pattern.
export const setDefaultRuleForUrl = locked(async (urlPattern: string, ruleId: string): Promise<boolean> => {
  if ((await getRule(ruleId))?.urlPattern !== urlPattern) return false;
  const mappings = await getDefaultRuleMappings();

  // Remove any existing mapping for this pattern
  const filtered = mappings.filter((m) => m.urlPattern !== urlPattern);

  // Add new mapping
  filtered.push({ urlPattern, ruleId });

  await saveDefaultRuleMappings(filtered);
  return true;
});

// Remove default rule for a URL pattern
export const removeDefaultRuleForUrl = locked(async (urlPattern: string): Promise<void> => {
  const mappings = await getDefaultRuleMappings();
  const filtered = mappings.filter((m) => m.urlPattern !== urlPattern);
  await saveDefaultRuleMappings(filtered);
});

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

  const images = await getAllImages();
  images.push(newImage);
  await saveAllImages(images);

  return newImage.id;
}

// Save image directly from StoredImage object (used by service worker)
export async function saveImageDirect(image: StoredImage): Promise<void> {
  const images = await getAllImages();
  images.push(image);
  await saveAllImages(images);
}

// Delete an image by ID
export async function deleteImage(id: string): Promise<void> {
  const images = await getAllImages();
  const filtered = images.filter((img) => img.id !== id);
  await saveAllImages(filtered);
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

// Create a new collection
export const addCollection = locked(async (name: string): Promise<Collection> => {
  // Validate name is not "Default" (case-insensitive)
  if (name.toLowerCase().trim() === 'default') {
    throw new Error('Collection name cannot be "Default"');
  }
  
  // Validate name is not empty
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('Collection name cannot be empty');
  }
  
  const collections = await getCollections();
  
  // Check for duplicate names (case-insensitive)
  const nameExists = collections.some(c => c.name.toLowerCase() === trimmedName.toLowerCase());
  if (nameExists) {
    throw new Error(`A collection with the name "${trimmedName}" already exists`);
  }
  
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

// Update/rename a collection
export const updateCollection = locked(async (id: string, name: string): Promise<void> => {
  // Prevent updating "Default" collection
  if (id === DEFAULT_COLLECTION_ID) {
    throw new Error('Cannot rename "Default" collection');
  }
  
  // Validate name is not "Default" (case-insensitive)
  if (name.toLowerCase().trim() === 'default') {
    throw new Error('Collection name cannot be "Default"');
  }
  
  // Validate name is not empty
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('Collection name cannot be empty');
  }
  
  const collections = await getCollections();
  const index = collections.findIndex(c => c.id === id);
  
  if (index === -1) {
    throw new Error('Collection not found');
  }
  
  // Check for duplicate names (case-insensitive, excluding current collection)
  const nameExists = collections.some(c => c.id !== id && c.name.toLowerCase() === trimmedName.toLowerCase());
  if (nameExists) {
    throw new Error(`A collection with the name "${trimmedName}" already exists`);
  }
  
  collections[index] = {
    ...collections[index],
    name: trimmedName,
    updatedAt: Date.now(),
  };
  
  await saveCollections(collections);
});

// Delete a collection and its rules, unless it holds rules that the user didn't confirm deleting
export const deleteCollection = locked(async (id: string, confirmedRuleIds: string[]): Promise<void> => {
  // Prevent deleting "Default" collection
  if (id === DEFAULT_COLLECTION_ID) {
    throw new Error('Cannot delete "Default" collection');
  }
  
  const collections = await getCollections();
  const index = collections.findIndex(c => c.id === id);
  
  if (index === -1) {
    throw new Error('Collection not found');
  }
  
  // Delete all non-archived rules in this collection
  const rules = await getRules();
  const rulesToDelete = rules.filter(r => r.collectionId === id && !r.isArchived);
  if (rulesToDelete.some(r => !confirmedRuleIds.includes(r.id))) {
    throw new Error('Rules were added to this collection in the meantime. Nothing was deleted. Try again.');
  }
  const ruleIdsToDelete = new Set(rulesToDelete.map(r => r.id));
  
  // Remove rules from storage
  const remainingRules = rules.filter(r => !ruleIdsToDelete.has(r.id));
  await saveRules(remainingRules);
  
  // Remove collection
  collections.splice(index, 1);
  await saveCollections(collections);
});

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
export const moveRuleToCollection = locked(async (ruleId: string, collectionId: string | null): Promise<void> => {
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

// Reorder rules by saving them in the order specified by ruleIds
// Only reorders rules that are in the provided ruleIds array
export const reorderRules = locked(async (ruleIds: string[]): Promise<void> => {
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
