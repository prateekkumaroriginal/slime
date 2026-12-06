import * as z from 'zod/mini';
import type {
  Collection,
  FieldMapping,
  FillRule,
  PostAction,
  RepeatGroup,
  RepeatGroupField,
  RowData,
  StoredImage,
} from '@/shared/types';
import { DEFAULT_COLLECTION_ID } from '@/shared/config';
import {
  FillRuleSchema,
  RepeatGroupSchema,
  generateId,
  getAllImages,
  getCollections,
  getDefaultRuleMappings,
  getRules,
  matchesUrl,
  moveDefaultMapping,
  restoreRuleIn,
  updateStorage,
  validateCollectionName,
} from '@/storage/rules';
import type { StorageSnapshot } from '@/storage/rules';
import { generateValue } from '@/lib/value-generator';
import { generatePlaceholderValue } from '@/lib/value-placeholder';
import type { McpToolDefinition, McpToolResult } from '@/lib/mcp-protocol';

export const MCP_INSTRUCTIONS = `Slime is a Chrome extension that fills form fields on matching pages when the user runs a rule.
Agents can create and edit rules but cannot run them. The user runs a rule from the Slime popup or the floating button.
- urlPattern supports globs such as *://example.com/* (* matches anything), * for every page, and /regex/ patterns tested against the full URL.
- A field matches by id, name, or querySelector. id and name accept /regex/.
- valueType: static, template ({{inc}}, {{random:n}}, {{pick:a,b}}, {{date:FORMAT}}, {{regex:[pattern]}}), title, desc (generated text within minLength/maxLength), image (imageId from list_images). get_placeholder_help shows each placeholder with an example value.
- postActions run in order after a field fills, or after the whole rule succeeds: click, focus, pressKey, wait.
- Repeat groups fill several similar rows: rowSelector finds each row on the page, fields are its columns, and each row holds one set of values.
Every rule belongs to a collection (Default unless you choose one). The floating button fills a page with the default rule for its URL pattern; set_default_rule chooses it.
Archive rules instead of deleting them; only archived rules can be deleted.
Changes are saved immediately. Rule values are stored as plain text. Do not put real passwords in rules.`;

// ─────────────────────────────────────────────────────────────────────────────
// Input Schemas
// ─────────────────────────────────────────────────────────────────────────────

const text = (description: string) => z.string().check(z.describe(description));
const itemId = (item: string) => z.optional(text(
  `ID of an existing ${item}, from get_rule. update_rule keeps the ${item} it names; omit it for a new ${item}. create_rule always generates new IDs.`));

const MatchType = z.enum(['id', 'name', 'querySelector']).check(z.describe(
  'How selector finds the element: by its id or name attribute (both accept /regex/), or querySelector for any CSS selector.'));
const PostActionInput = z.strictObject({
  id: itemId('action'),
  type: z.enum(['click', 'focus', 'pressKey', 'wait']).check(z.describe('Action to run.')),
  selector: z.optional(text('CSS selector of the element to click or focus. Required for click and focus.')),
  key: z.optional(text('Key to press, such as Enter, Tab, Escape, Space, or ArrowDown. Required for pressKey.')),
  delay: z.optional(z.number().check(z.describe('Milliseconds to wait. Required for wait.'))),
});
const postActions = (description: string) => z.array(PostActionInput).check(z.describe(description));
const Length = (description: string) => z.optional(z.int().check(z.minimum(1), z.describe(description)));

const FieldInput = z.strictObject({
  id: itemId('field'),
  selector: text('Element to fill, read according to matchType: an id, a name, or a CSS selector.'),
  matchType: MatchType,
  valueType: z._default(z.enum(['static', 'template', 'title', 'desc', 'image']).check(z.describe(
    'static and template fill value (template expands placeholders, see get_placeholder_help). title and desc generate text within minLength/maxLength. image uploads imageId into a file input.')), 'static'),
  value: z._default(text('Value to fill for static and template fields. Ignored for title, desc, and image.'), ''),
  minLength: Length('Minimum characters for title and desc fields.'),
  maxLength: Length('Maximum characters for title and desc fields.'),
  imageId: z.optional(text('Image ID from list_images. Required when valueType is image.')),
  postActions: z.optional(postActions('Actions to run in order after this field fills.')),
});

const RepeatFieldInput = z.strictObject({
  id: itemId('column'),
  label: text('Column name, such as "Email". Row values can be keyed by it.'),
  selector: text('Element to fill inside each row, read according to matchType.'),
  matchType: z._default(MatchType, 'querySelector'),
});
const RowInput = z.strictObject({
  id: itemId('row'),
  values: z.record(z.string(), z.string()).check(z.describe(
    'Values for this row, keyed by column label or column ID. Values can use placeholders; {{inc}} counts from 0 here. Missing columns are left empty and skipped.')),
});
const RepeatGroupInput = z.strictObject({
  id: itemId('repeat group'),
  name: text('Repeat group name shown in Slime.'),
  rowSelector: text('CSS selector that finds each row container on the page. Data row 1 fills the first match, and so on.'),
  fields: z.array(RepeatFieldInput).check(z.describe('Columns: the elements to fill inside each row.')),
  rows: z.array(RowInput).check(z.describe('Data rows to fill, in page order.')),
  postActions: z.optional(postActions('Actions to run after every row fills successfully.')),
});

const RuleId = text('Rule ID from list_rules.');
const Name = text('Rule name. The popup shows it as the rule\'s button label.');
const UrlPattern = text('Pages the rule can fill: a glob such as *://example.com/signup* (* matches anything), * for every page, or /regex/ tested against the full URL.');
const Fields = z.array(FieldInput).check(z.describe('Fields to fill, in order.'));
const RepeatGroups = z.array(RepeatGroupInput).check(z.describe('Groups of similar rows to fill after the fields.'));
const RulePostActions = postActions('Actions to run in order after all fields and repeat groups fill without errors, such as clicking submit.');
const CloseTab = z.boolean().check(z.describe('Close the tab after the whole rule completes without errors.'));
const CollectionRef = text('Collection name or ID from list_collections. "Default" is the built-in collection.');
const Enabled = z.boolean().check(z.describe('Whether the popup and floating button offer the rule.'));

const ListRulesInput = z.strictObject({
  collection: z.optional(CollectionRef.check(z.describe('Only list rules in this collection (name or ID).'))),
  archived: z.optional(z.boolean().check(z.describe('true lists only archived rules, false only active rules. Omit to list both.'))),
  url: z.optional(text('Only list rules whose urlPattern matches this full page URL, such as https://example.com/signup.')),
});
const GetRuleInput = z.strictObject({ id: RuleId });
const CreateRuleInput = z.strictObject({
  name: Name,
  urlPattern: UrlPattern,
  fields: Fields,
  repeatGroups: z.optional(RepeatGroups),
  postActions: z.optional(RulePostActions),
  closeTabOnSuccess: z._default(CloseTab, false),
  collection: z.optional(CollectionRef.check(z.describe('Collection name or ID from list_collections. Defaults to Default.'))),
  enabled: z._default(Enabled, true),
});
const UpdateRuleInput = z.strictObject({
  id: RuleId,
  name: z.optional(Name),
  urlPattern: z.optional(UrlPattern),
  fields: z.optional(Fields.check(z.describe('Replaces all fields. Send a field\'s id to keep it; fields without an id are added.'))),
  repeatGroups: z.optional(RepeatGroups.check(z.describe('Replaces all repeat groups. Send IDs to keep groups, columns, and rows.'))),
  postActions: z.optional(RulePostActions.check(z.describe('Replaces the rule\'s actions. Send an action\'s id to keep it.'))),
  closeTabOnSuccess: z.optional(CloseTab),
  collection: z.optional(CollectionRef.check(z.describe('Move the rule to this collection (name or ID).'))),
  enabled: z.optional(Enabled),
  incrementCounter: z.optional(z.int().check(z.describe('Next value of the rule\'s {{inc}} counter.'))),
});
const RuleIdsInput = (description: string) => z.strictObject({ ids: z.array(RuleId).check(z.describe(description)) });
const ArchiveInput = RuleIdsInput('IDs of the rules to archive.');
const RestoreInput = RuleIdsInput('IDs of the archived rules to restore.');
const DeleteArchivedInput = RuleIdsInput('IDs of archived rules to delete permanently.');
const NoInput = z.strictObject({});
const CollectionName = text('Collection name. Names are unique ignoring case, and "Default" is reserved.');
const CreateCollectionInput = z.strictObject({ name: CollectionName });
const CollectionId = text('Collection ID (or name) from list_collections.');
const RenameCollectionInput = z.strictObject({ id: CollectionId, name: CollectionName.check(z.describe('New collection name.')) });
const DeleteCollectionInput = z.strictObject({ id: CollectionId });
const SetDefaultRuleInput = z.strictObject({
  urlPattern: text('URL pattern the mapping is for, copied from list_rules. When setting a rule, it must equal the rule\'s urlPattern.'),
  ruleId: z.nullable(text('Rule the floating button fills on pages matching urlPattern, or null to remove the mapping.')),
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool Table
// ─────────────────────────────────────────────────────────────────────────────

const RUN = {
  list_rules: { input: ListRulesInput, run: listRules },
  get_rule: { input: GetRuleInput, run: getRuleTool },
  create_rule: { input: CreateRuleInput, run: createRule },
  update_rule: { input: UpdateRuleInput, run: updateRuleTool },
  archive_items: { input: ArchiveInput, run: archiveItems },
  restore_items: { input: RestoreInput, run: restoreItems },
  delete_archived_items: { input: DeleteArchivedInput, run: deleteArchivedItems },
  list_collections: { input: NoInput, run: listCollections },
  create_collection: { input: CreateCollectionInput, run: createCollection },
  rename_collection: { input: RenameCollectionInput, run: renameCollection },
  delete_collection: { input: DeleteCollectionInput, run: deleteCollectionTool },
  set_default_rule: { input: SetDefaultRuleInput, run: setDefaultRule },
  list_images: { input: NoInput, run: listImages },
  get_placeholder_help: { input: NoInput, run: getPlaceholderHelp },
} as const;
type ToolName = keyof typeof RUN;

const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const WRITE_IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const DESCRIPTIONS: Record<ToolName, Omit<McpToolDefinition, 'name' | 'inputSchema'>> = {
  list_rules: { title: 'List rules', annotations: READ,
    description: 'List fill rules in the order Slime shows them, with field and repeat-group counts, the {{inc}} counter, and the URL patterns where each rule is the default. Use get_rule to read a rule\'s fields.' },
  get_rule: { title: 'Get rule', annotations: READ,
    description: 'Read one rule with its fields, repeat groups and rows, post-actions, and closeTabOnSuccess. Values are returned as stored.' },
  create_rule: { title: 'Create rule', annotations: WRITE,
    description: 'Create a fill rule. Slime generates IDs for its fields, actions, repeat groups, and rows. The user runs the rule from the popup or floating button.' },
  update_rule: { title: 'Update rule', annotations: OVERWRITE,
    description: 'Change a rule. Omitted properties keep their saved values. A list you pass replaces the saved list; items keep their identity when you send back their id. Changing urlPattern also moves the rule\'s default mapping.' },
  archive_items: { title: 'Archive rules', annotations: WRITE_IDEMPOTENT,
    description: 'Archive rules by ID. Archived rules stay in Slime\'s archive and can be restored.' },
  restore_items: { title: 'Restore rules', annotations: WRITE_IDEMPOTENT,
    description: 'Restore archived rules. A rule whose collection was deleted moves to Default.' },
  delete_archived_items: { title: 'Delete archived rules', annotations: OVERWRITE,
    description: 'Permanently delete archived rules and remove their default mappings. Rules that aren\'t archived are refused; archive them first.' },
  list_collections: { title: 'List collections', annotations: READ,
    description: 'List collections, including Default, with active and archived rule counts.' },
  create_collection: { title: 'Create collection', annotations: WRITE,
    description: 'Create an empty collection.' },
  rename_collection: { title: 'Rename collection', annotations: WRITE_IDEMPOTENT,
    description: 'Rename a collection. Default can\'t be renamed.' },
  delete_collection: { title: 'Delete collection', annotations: OVERWRITE,
    description: 'Delete a collection. Refused while it has active rules: move them with update_rule or archive them first. Default can\'t be deleted.' },
  set_default_rule: { title: 'Set default rule', annotations: WRITE_IDEMPOTENT,
    description: 'Choose the rule the floating button fills on pages matching a URL pattern, replacing any current default for that pattern. Pass ruleId null to remove the mapping.' },
  list_images: { title: 'List images', annotations: READ,
    description: 'List stored images by ID, name, type, and size, without image data. Use an ID as imageId in an image field.' },
  get_placeholder_help: { title: 'Placeholder help', annotations: READ,
    description: 'Show the placeholder syntax for template values, with an example value for each.' },
};

export const MCP_TOOLS: McpToolDefinition[] = (Object.keys(RUN) as ToolName[]).map(name => {
  const inputSchema = z.toJSONSchema(RUN[name].input, { io: 'input' }) as Record<string, unknown>;
  delete inputSchema.$schema;
  return { name, ...DESCRIPTIONS[name], inputSchema };
});

class ToolError extends Error {}
// zod/mini omits default messages. Agents need them to correct their arguments.
const ARGUMENT_ERRORS = z.locales.en().localeError;

export async function callMcpTool(name: string, args: unknown): Promise<McpToolResult> {
  try {
    if (!Object.hasOwn(RUN, name)) throw new ToolError(`Unknown tool: ${name}.`);
    const tool = RUN[name as ToolName];
    const parsed = tool.input.safeParse(args ?? {}, { error: ARGUMENT_ERRORS });
    if (!parsed.success) throw new ToolError(`Invalid arguments. ${formatIssues(parsed.error.issues)}`);
    const result = await (tool.run as (input: unknown) => Promise<Record<string, unknown>>)(parsed.data);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  } catch (error) {
    const message = error instanceof ToolError ? error.message : `Slime could not complete this request. ${error instanceof Error ? error.message : String(error)}`;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

function formatIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map(issue => {
    const path = issue.path.map(String).join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  }).join(' ');
}

// ─────────────────────────────────────────────────────────────────────────────
// Lookups and Views
// ─────────────────────────────────────────────────────────────────────────────

const idKey = (id: string) => id.trim().toLowerCase();
const DEFAULT_COLLECTION = { id: DEFAULT_COLLECTION_ID, name: 'Default' };

function findRule(rules: FillRule[], id: string): FillRule {
  const rule = rules.find(r => idKey(r.id) === idKey(id));
  if (!rule) throw new ToolError(`No rule has ID ${id}. Use list_rules to find current IDs.`);
  return rule;
}

// Resolves a collection name or ID. null means the Default collection.
function findCollection(collections: Collection[], ref: string): Collection | null {
  const key = idKey(ref);
  if (key === idKey(DEFAULT_COLLECTION_ID) || key === 'default') return null;
  const collection = collections.find(c => idKey(c.id) === key) ?? collections.find(c => idKey(c.name) === key);
  if (!collection) {
    throw new ToolError(`No collection has the ID or name "${ref}". Use list_collections to find collections, or create_collection to add one.`);
  }
  return collection;
}

function viewCollectionOf(rule: FillRule, collections: Collection[]) {
  if (!rule.collectionId) return DEFAULT_COLLECTION;
  const collection = collections.find(c => c.id === rule.collectionId);
  return collection
    ? { id: collection.id, name: collection.name }
    : { id: rule.collectionId, name: null, note: 'This collection was deleted. Restoring the rule moves it to Default.' };
}

function defaultPatternsFor(rule: FillRule, data: Pick<StorageSnapshot, 'defaultMappings'>): string[] {
  return data.defaultMappings.filter(m => m.ruleId === rule.id).map(m => m.urlPattern);
}

function summarizeRule(rule: FillRule, data: StorageSnapshot) {
  return {
    id: rule.id,
    name: rule.name,
    urlPattern: rule.urlPattern,
    enabled: rule.enabled,
    archived: rule.isArchived === true,
    collection: viewCollectionOf(rule, data.collections),
    fieldCount: rule.fields.length,
    repeatGroupCount: rule.repeatGroups?.length ?? 0,
    incrementCounter: rule.incrementCounter,
    defaultFor: defaultPatternsFor(rule, data),
  };
}

function viewRule(rule: FillRule, data: StorageSnapshot) {
  return {
    id: rule.id,
    name: rule.name,
    urlPattern: rule.urlPattern,
    enabled: rule.enabled,
    archived: rule.isArchived === true,
    collection: viewCollectionOf(rule, data.collections),
    incrementCounter: rule.incrementCounter,
    closeTabOnSuccess: rule.closeTabOnSuccess === true,
    fields: rule.fields,
    repeatGroups: rule.repeatGroups ?? [],
    postActions: rule.postActions ?? [],
    defaultFor: defaultPatternsFor(rule, data),
  };
}

const ruleRef = (rule: FillRule) => ({ id: rule.id, name: rule.name });

async function readSnapshot(): Promise<StorageSnapshot> {
  const [rules, collections, defaultMappings] = await Promise.all([getRules(), getCollections(), getDefaultRuleMappings()]);
  return { rules, collections, defaultMappings };
}

// ─────────────────────────────────────────────────────────────────────────────
// Building Rules from Agent Input
// ─────────────────────────────────────────────────────────────────────────────

type RuleInput = z.infer<typeof CreateRuleInput>;
type FieldInputData = z.infer<typeof FieldInput>;
type PostActionInputData = z.infer<typeof PostActionInput>;
type RepeatGroupInputData = z.infer<typeof RepeatGroupInput>;

const SavedRuleSchema = FillRuleSchema.extend({
  repeatGroups: RepeatGroupSchema.array().optional(),
});

/**
 * IDs for a replacement list. On update, an item that sends the id of an existing item keeps it;
 * items without an id get a new one. `existing` is undefined on create, where every ID is new.
 */
function assignIds(items: { id?: string }[], existing: { id: string }[] | undefined, path: string, item: string): string[] {
  const used = new Set<string>();
  return items.map((input, index) => {
    if (existing === undefined || input.id === undefined) return generateId();
    const match = existing.find(e => idKey(e.id) === idKey(input.id!));
    if (!match) {
      throw new ToolError(`${path}.${index}.id: No ${item} has ID ${input.id}. Omit id to add a new ${item}, or use get_rule to find current IDs.`);
    }
    if (used.has(match.id)) throw new ToolError(`${path}.${index}.id: ID ${input.id} is used more than once.`);
    used.add(match.id);
    return match.id;
  });
}

// On update, the saved list a nested list's IDs are matched against. A new parent has none.
// On create (`parentExisting` undefined), nested IDs are always new.
function nestedExisting<T>(parentExisting: unknown[] | undefined, list: T[] | undefined): T[] | undefined {
  return parentExisting === undefined ? undefined : list ?? [];
}

function buildPostActions(inputs: PostActionInputData[], existing: PostAction[] | undefined, path: string): PostAction[] {
  const ids = assignIds(inputs, existing, path, 'action');
  return inputs.map((action, index) => {
    const at = `${path}.${index}`;
    const id = ids[index];
    switch (action.type) {
      case 'click':
      case 'focus':
        if (!action.selector?.trim()) throw new ToolError(`${at}.selector: ${action.type} needs the CSS selector of an element.`);
        return { id, type: action.type, selector: action.selector };
      case 'pressKey':
        if (!action.key?.trim()) throw new ToolError(`${at}.key: pressKey needs a key, such as Enter or Tab.`);
        return { id, type: action.type, key: action.key };
      case 'wait':
        if (action.delay === undefined || !Number.isFinite(action.delay) || action.delay < 0) {
          throw new ToolError(`${at}.delay: wait needs a delay in milliseconds, 0 or more.`);
        }
        return { id, type: action.type, delay: action.delay };
    }
  });
}

function buildFields(inputs: FieldInputData[], existing: FieldMapping[] | undefined, images: StoredImage[]): FieldMapping[] {
  const ids = assignIds(inputs, existing, 'fields', 'field');
  return inputs.map((input, index) => {
    const at = `fields.${index}`;
    const id = ids[index];
    if (!input.selector.trim()) throw new ToolError(`${at}.selector: Enter the element's ${input.matchType === 'querySelector' ? 'CSS selector' : input.matchType}.`);
    const previous = existing?.find(f => f.id === id);
    const field: FieldMapping = { id, selector: input.selector, matchType: input.matchType, valueType: input.valueType, value: input.value };

    if (input.valueType === 'title' || input.valueType === 'desc') {
      if (input.minLength !== undefined && input.maxLength !== undefined && input.minLength > input.maxLength) {
        throw new ToolError(`${at}.minLength: minLength must not be greater than maxLength.`);
      }
      field.value = generatePlaceholderValue(input.valueType, input.minLength, input.maxLength);
      if (input.minLength !== undefined) field.minLength = input.minLength;
      if (input.maxLength !== undefined) field.maxLength = input.maxLength;
    } else if (input.valueType === 'image') {
      if (!input.imageId) throw new ToolError(`${at}.imageId: Image fields need an imageId. Use list_images to find one.`);
      const image = images.find(img => idKey(img.id) === idKey(input.imageId!));
      if (!image) throw new ToolError(`${at}.imageId: No image has ID ${input.imageId}. Use list_images to find image IDs.`);
      field.value = '';
      field.imageId = image.id;
    }

    if (input.postActions?.length) {
      field.postActions = buildPostActions(input.postActions, nestedExisting(existing, previous?.postActions), `${at}.postActions`);
    }
    return field;
  });
}

function buildRepeatGroups(inputs: RepeatGroupInputData[], existing: RepeatGroup[] | undefined): RepeatGroup[] {
  const ids = assignIds(inputs, existing, 'repeatGroups', 'repeat group');
  return inputs.map((input, index) => {
    const at = `repeatGroups.${index}`;
    const id = ids[index];
    const previous = existing?.find(g => g.id === id);
    if (!input.rowSelector.trim()) throw new ToolError(`${at}.rowSelector: Enter a CSS selector that finds each row.`);

    const fieldIds = assignIds(input.fields, nestedExisting(existing, previous?.fields), `${at}.fields`, 'column');
    const fields: RepeatGroupField[] = input.fields.map((field, fieldIndex) => {
      if (!field.selector.trim()) throw new ToolError(`${at}.fields.${fieldIndex}.selector: Enter the element to fill inside each row.`);
      return { id: fieldIds[fieldIndex], label: field.label, selector: field.selector, matchType: field.matchType };
    });

    const rowIds = assignIds(input.rows, nestedExisting(existing, previous?.rows), `${at}.rows`, 'row');
    const rows: RowData[] = input.rows.map((row, rowIndex) => {
      const values: Record<string, string> = Object.fromEntries(fields.map(field => [field.id, '']));
      for (const [key, value] of Object.entries(row.values)) {
        const column = fields.find(f => idKey(f.id) === idKey(key)) ?? fields.find(f => idKey(f.label) === idKey(key));
        if (!column) {
          const columns = fields.map(f => `"${f.label}"`).join(', ') || 'none';
          throw new ToolError(`${at}.rows.${rowIndex}.values: No column is labeled or has ID "${key}". Columns: ${columns}.`);
        }
        values[column.id] = value;
      }
      return { id: rowIds[rowIndex], values };
    });

    const group: RepeatGroup = { id, name: input.name, rowSelector: input.rowSelector, fields, rows };
    if (input.postActions?.length) {
      group.postActions = buildPostActions(input.postActions, nestedExisting(existing, previous?.postActions), `${at}.postActions`);
    }
    return group;
  });
}

function checkUrlPattern(urlPattern: string): string {
  const pattern = urlPattern.trim();
  if (!pattern) throw new ToolError('urlPattern: Enter a URL pattern, such as *://example.com/*, or * for every page.');
  const regex = pattern.match(/^\/(.+)\/$/);
  if (regex) {
    try { new RegExp(regex[1]); } catch (error) {
      throw new ToolError(`urlPattern: The regex doesn't compile. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return pattern;
}

function checkRule(rule: FillRule): FillRule {
  const result = SavedRuleSchema.safeParse(rule);
  if (!result.success) throw new ToolError(formatIssues(result.error.issues));
  return rule;
}

// Builds the saved rule. `current` is the saved rule on update; omitted input keeps its values.
function buildRule(input: Partial<RuleInput> & { incrementCounter?: number }, current: FillRule | undefined, data: StorageSnapshot, images: StoredImage[]): FillRule {
  const now = Date.now();
  const name = input.name ?? current?.name ?? '';
  if (!name.trim()) throw new ToolError('name: Enter a rule name.');
  const rule: FillRule = {
    ...current,
    id: current?.id ?? generateId(),
    name: name.trim(),
    urlPattern: input.urlPattern === undefined ? current!.urlPattern : checkUrlPattern(input.urlPattern),
    fields: input.fields === undefined ? current!.fields : buildFields(input.fields, current?.fields, images),
    enabled: input.enabled ?? current?.enabled ?? true,
    incrementCounter: input.incrementCounter ?? current?.incrementCounter ?? 1,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  };

  if (input.repeatGroups !== undefined) {
    const groups = buildRepeatGroups(input.repeatGroups, current === undefined ? undefined : current.repeatGroups ?? []);
    if (groups.length) rule.repeatGroups = groups;
    else delete rule.repeatGroups;
  }
  if (input.postActions !== undefined) {
    const actions = buildPostActions(input.postActions, current === undefined ? undefined : current.postActions ?? [], 'postActions');
    if (actions.length) rule.postActions = actions;
    else delete rule.postActions;
  }
  if (input.closeTabOnSuccess !== undefined) rule.closeTabOnSuccess = input.closeTabOnSuccess;
  if (input.collection !== undefined) {
    const collection = findCollection(data.collections, input.collection);
    if (collection) rule.collectionId = collection.id;
    else delete rule.collectionId;
  }
  return checkRule(rule);
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule Tools
// ─────────────────────────────────────────────────────────────────────────────

async function listRules({ collection, archived, url }: z.infer<typeof ListRulesInput>) {
  const data = await readSnapshot();
  let rules = data.rules;
  if (collection !== undefined) {
    const match = findCollection(data.collections, collection);
    rules = rules.filter(rule => match ? rule.collectionId === match.id : !rule.collectionId);
  }
  if (archived !== undefined) rules = rules.filter(rule => (rule.isArchived === true) === archived);
  if (url !== undefined) rules = rules.filter(rule => matchesUrl(rule.urlPattern, url.trim()));
  return { rules: rules.map(rule => summarizeRule(rule, data)) };
}

async function getRuleTool({ id }: z.infer<typeof GetRuleInput>) {
  const data = await readSnapshot();
  return { rule: viewRule(findRule(data.rules, id), data) };
}

async function createRule(input: z.infer<typeof CreateRuleInput>) {
  const images = await getAllImages();
  return updateStorage(data => {
    const rule = buildRule(input, undefined, data, images);
    data.rules.push(rule);
    return { rule: viewRule(rule, data) };
  });
}

async function updateRuleTool({ id, ...input }: z.infer<typeof UpdateRuleInput>) {
  const images = await getAllImages();
  return updateStorage(data => {
    const current = findRule(data.rules, id);
    const rule = buildRule(input, current, data, images);
    data.rules = data.rules.map(r => r.id === current.id ? rule : r);
    // Keep the floating button's default on this rule, as the rule editor does
    if (rule.urlPattern !== current.urlPattern) moveDefaultMapping(data.defaultMappings, rule.id, rule.urlPattern);
    return { rule: viewRule(rule, data) };
  });
}

// Finds the rules for `ids`. Unknown IDs are reported; if none are found, the call is refused.
function findRules(rules: FillRule[], ids: string[]) {
  const wanted = [...new Set(ids.map(idKey))];
  if (!wanted.length) throw new ToolError('ids: List at least one rule ID.');
  const found = rules.filter(rule => wanted.includes(idKey(rule.id)));
  const notFound = wanted.filter(id => !found.some(rule => idKey(rule.id) === id));
  if (!found.length) throw new ToolError(`No rules have these IDs: ${notFound.join(', ')}. Use list_rules to find current IDs.`);
  return { found, notFound: notFound.length ? { notFound } : {} };
}

async function archiveItems({ ids }: z.infer<typeof ArchiveInput>) {
  return updateStorage(data => {
    const { found, notFound } = findRules(data.rules, ids);
    const archived = found.filter(rule => !rule.isArchived);
    for (const rule of archived) {
      rule.isArchived = true;
      rule.updatedAt = Date.now();
    }
    const alreadyArchived = found.filter(rule => !archived.includes(rule)).map(ruleRef);
    return { archived: archived.map(ruleRef), ...alreadyArchived.length ? { alreadyArchived } : {}, ...notFound };
  });
}

async function restoreItems({ ids }: z.infer<typeof RestoreInput>) {
  return updateStorage(data => {
    const { found, notFound } = findRules(data.rules, ids);
    const restored = found.filter(rule => rule.isArchived);
    for (const rule of restored) restoreRuleIn(rule, data.collections);
    const notArchived = found.filter(rule => !restored.includes(rule)).map(ruleRef);
    return {
      restored: restored.map(rule => ({ ...ruleRef(rule), collection: viewCollectionOf(rule, data.collections) })),
      ...notArchived.length ? { notArchived } : {},
      ...notFound,
    };
  });
}

async function deleteArchivedItems({ ids }: z.infer<typeof DeleteArchivedInput>) {
  return updateStorage(data => {
    const { found, notFound } = findRules(data.rules, ids);
    const active = found.filter(rule => !rule.isArchived);
    if (active.length) {
      const list = active.map(rule => `"${rule.name}" (${rule.id})`).join(', ');
      throw new ToolError(`Nothing was deleted. Only archived rules can be deleted, and these are active: ${list}. Archive them with archive_items first.`);
    }
    const remove = new Set(found.map(rule => rule.id));
    data.rules = data.rules.filter(rule => !remove.has(rule.id));
    data.defaultMappings = data.defaultMappings.filter(mapping => !remove.has(mapping.ruleId));
    return { deleted: found.map(ruleRef), ...notFound };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection Tools
// ─────────────────────────────────────────────────────────────────────────────

function viewCollection(collection: Collection | null, rules: FillRule[]) {
  const inCollection = rules.filter(rule => collection ? rule.collectionId === collection.id : !rule.collectionId);
  return {
    ...(collection ? { id: collection.id, name: collection.name } : DEFAULT_COLLECTION),
    activeRules: inCollection.filter(rule => !rule.isArchived).length,
    archivedRules: inCollection.filter(rule => rule.isArchived).length,
  };
}

function checkCollectionName(collections: Collection[], name: string, excludeId?: string): string {
  try {
    return validateCollectionName(collections, name, excludeId);
  } catch (error) {
    throw new ToolError(`name: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

async function listCollections() {
  const data = await readSnapshot();
  return { collections: [null, ...data.collections].map(collection => viewCollection(collection, data.rules)) };
}

async function createCollection({ name }: z.infer<typeof CreateCollectionInput>) {
  return updateStorage(data => {
    const now = Date.now();
    const collection: Collection = { id: generateId(), name: checkCollectionName(data.collections, name), createdAt: now, updatedAt: now };
    data.collections.push(collection);
    return { collection: viewCollection(collection, data.rules) };
  });
}

async function renameCollection({ id, name }: z.infer<typeof RenameCollectionInput>) {
  return updateStorage(data => {
    const collection = findCollection(data.collections, id);
    if (!collection) throw new ToolError('Default can\'t be renamed.');
    collection.name = checkCollectionName(data.collections, name, collection.id);
    collection.updatedAt = Date.now();
    return { collection: viewCollection(collection, data.rules) };
  });
}

async function deleteCollectionTool({ id }: z.infer<typeof DeleteCollectionInput>) {
  return updateStorage(data => {
    const collection = findCollection(data.collections, id);
    if (!collection) throw new ToolError('Default can\'t be deleted.');
    const rules = data.rules.filter(rule => rule.collectionId === collection.id);
    const active = rules.filter(rule => !rule.isArchived);
    if (active.length) {
      const list = active.map(rule => `"${rule.name}" (${rule.id})`).join(', ');
      throw new ToolError(`Nothing was deleted. "${collection.name}" still has ${active.length} active rule(s): ${list}. Move them to another collection with update_rule, or archive them with archive_items, then try again.`);
    }
    data.collections = data.collections.filter(c => c.id !== collection.id);
    const archivedRules = rules.length;
    return {
      deleted: { id: collection.id, name: collection.name },
      ...archivedRules ? { note: `${archivedRules} archived rule(s) stay in the archive. Restoring one moves it to Default.` } : {},
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Default Rules, Images, and Placeholders
// ─────────────────────────────────────────────────────────────────────────────

async function setDefaultRule({ urlPattern, ruleId }: z.infer<typeof SetDefaultRuleInput>) {
  return updateStorage(data => {
    const pattern = urlPattern;
    const previous = data.defaultMappings.find(m => m.urlPattern === pattern);
    const previousRule = previous && data.rules.find(rule => rule.id === previous.ruleId);
    const previousRef = previous && (previousRule ? ruleRef(previousRule) : { id: previous.ruleId });

    if (ruleId === null) {
      data.defaultMappings = data.defaultMappings.filter(m => m.urlPattern !== pattern);
      return { urlPattern: pattern, removed: previous !== undefined, ...previousRef ? { previousRule: previousRef } : {} };
    }

    const rule = findRule(data.rules, ruleId);
    if (rule.isArchived) throw new ToolError(`"${rule.name}" is archived. Restore it with restore_items first.`);
    if (rule.urlPattern !== pattern) {
      throw new ToolError(`urlPattern: The floating button only uses a default whose pattern equals the rule's urlPattern. "${rule.name}" uses "${rule.urlPattern}". Pass that pattern, or change the rule's urlPattern with update_rule first.`);
    }
    data.defaultMappings = [...data.defaultMappings.filter(m => m.urlPattern !== pattern), { urlPattern: pattern, ruleId: rule.id }];
    return { urlPattern: pattern, rule: ruleRef(rule), ...previousRef && previous?.ruleId !== rule.id ? { replaced: previousRef } : {} };
  });
}

async function listImages() {
  const images = await getAllImages();
  return {
    images: images.map(image => ({
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      size: image.size,
      createdAt: new Date(image.createdAt).toISOString(),
    })),
  };
}

const PLACEHOLDERS = [
  { syntax: '{{inc}}', description: 'The rule\'s counter. Each fill uses the next value and saves it; incrementCounter in list_rules shows it.' },
  { syntax: '{{inc:100}}', description: 'The counter added to a start number.' },
  { syntax: '{{random:8}}', description: 'Random letters and digits of the given length. {{random}} gives 8.' },
  { syntax: '{{pick:red,green,blue}}', description: 'One item picked at random from the comma-separated list.' },
  { syntax: '{{date:YYYY-MM-DD}}', description: 'The current date and time. Tokens: YYYY, YY, MM, M, DD, D, HH, H, mm, m, ss, s. {{date}} uses YYYY-MM-DD.' },
  { syntax: '{{regex:[[A-Z]{2}\\d{3}]}}', description: 'Text that matches the regex inside the square brackets.' },
  { syntax: '{{title:20,60}}', description: 'A short generated title within min,max characters. Fields with valueType title write this for you.' },
  { syntax: '{{desc:80,200}}', description: 'A generated paragraph within min,max characters. Fields with valueType desc write this for you.' },
];

async function getPlaceholderHelp() {
  const example = (template: string) => generateValue(template, 1).value;
  return {
    placeholders: PLACEHOLDERS.map(item => ({ ...item, example: example(item.syntax) })),
    combined: { template: 'qa+{{inc}}@{{pick:example.com,example.org}}', example: example('qa+{{inc}}@{{pick:example.com,example.org}}') },
    notes: [
      'Examples were generated now with the counter at 1. Values change on every fill.',
      'Placeholders work in field values and repeat-group row values. In rows, {{inc}} counts from 0 and is not saved.',
    ],
  };
}
