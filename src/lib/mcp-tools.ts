import { z } from 'zod';
import type { McpToolDefinition, McpToolResult } from '@/shared/mcp-protocol';
import type {
  Collection,
  FieldMapping,
  FillRule,
  PostAction,
  RepeatGroup,
  StoredImage,
} from '@/shared/types';
import type { RuleStorage } from '@/storage/rules';
import {
  addCollection,
  createEmptyRule,
  generateId,
  getAllImages,
  getCollections,
  getRuleStorage,
  matchesUrl,
  updateCollection,
  updateRuleStorage,
} from '@/storage/rules';
import { generatePlaceholderValue } from './content-placeholder';

export const MCP_INSTRUCTIONS = `Slime is a Chrome extension that fills web forms from saved rules. A rule fills pages whose URL matches its urlPattern. The user runs it from the Slime popup or the floating action button; these tools manage rules but don't run them.

When a rule runs, it fills each field in order, running that field's postActions right after it. It then fills repeatGroups. The rule's own postActions run last, and only if nothing failed. Slime doesn't wait for elements to appear, so add a wait action before anything that loads late.

Selectors must match the rendered page, so read its markup or source instead of guessing. Native selects match by option value or text. Checkboxes are checked by "true", "1", or "yes". A radio is selected when its value attribute equals the field's value. Drive custom dropdowns, radios, and checkboxes with click and wait postActions; to run clicks that don't belong to an input, use a field that targets body with an empty value.

Values can contain placeholders:
- {{inc}} or {{inc:100}}: the rule's counter, optionally added to a starting number. It goes up by one on every use.
- {{random:8}}: random letters and digits.
- {{pick:a,b,c}}: one item from the list.
- {{date:YYYY-MM-DD HH:mm:ss}}: the current date and time.
- {{regex:[PATTERN]}}: text matching a regular expression. The outer [ ] wrap the pattern, so six digits is {{regex:[[0-9]{6}]}}.
- {{title:20,80}} and {{desc:50,200}}: generated text with optional minimum and maximum lengths.

Rule values are stored as plain text and shown to you, including any passwords in them. Changes are saved immediately.`;

const DEFAULT_COLLECTION_NAME = 'Default';
const MAX_DELAY_MS = 2_147_483_647;

// ─────────────────────────────────────────────────────────────────────────────
// Tool Inputs
// ─────────────────────────────────────────────────────────────────────────────

const Selector = z.string().trim().min(1, 'Enter a selector.');
const MatchTypeInput = z.enum(['id', 'name', 'querySelector']);
const REGEX_SYNTAX = /^\/(.+)\/$/;

function findRegexError(text: string): string | null {
  const source = text.match(REGEX_SYNTAX)?.[1];
  if (source === undefined) return null;
  try {
    new RegExp(source);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkSelector(
  input: { selector: string; matchType: z.infer<typeof MatchTypeInput> },
  context: z.RefinementCtx
) {
  if (input.matchType === 'querySelector') return;
  const message = findRegexError(input.selector);
  if (message) context.addIssue({ code: 'custom', path: ['selector'], message });
}

const ACTION_PARAMETER = {
  click: 'selector',
  focus: 'selector',
  pressKey: 'key',
  wait: 'delay',
} as const;

const PostActionInput = z
  .strictObject({
    type: z.enum(['click', 'focus', 'pressKey', 'wait']),
    selector: Selector.optional().describe('click and focus: CSS selector of the element.'),
    key: z
      .string()
      .min(1)
      .optional()
      .describe('pressKey: key name, such as Enter, Tab, Escape, or ArrowDown.'),
    delay: z
      .number()
      .min(0)
      .max(MAX_DELAY_MS)
      .optional()
      .describe('wait: milliseconds to wait.'),
  })
  .superRefine((action, context) => {
    const needed = ACTION_PARAMETER[action.type];
    for (const parameter of ['selector', 'key', 'delay'] as const) {
      if ((parameter === needed) === (action[parameter] !== undefined)) continue;
      const message =
        parameter === needed
          ? `Required for ${action.type}.`
          : `${action.type} doesn't use ${parameter}.`;
      context.addIssue({ code: 'custom', path: [parameter], message });
    }
  });

const PostActionsInput = z.array(PostActionInput);
const LengthInput = z.int().min(1);

const FieldInput = z
  .strictObject({
    selector: Selector.describe(
      'Element ID, name attribute, or CSS selector, depending on matchType. id and name also accept /regex/.'
    ),
    matchType: MatchTypeInput,
    valueType: z
      .enum(['static', 'template', 'title', 'desc', 'image'])
      .describe(
        'static: fixed text. template: text with {{placeholders}}. title: generated short phrase. desc: generated paragraph. image: attaches a stored image to a file input.'
      ),
    value: z.string().optional().describe('static and template: the text to fill in.'),
    minLength: LengthInput.optional().describe('title and desc: minimum characters.'),
    maxLength: LengthInput.optional().describe('title and desc: maximum characters.'),
    imageId: z.string().optional().describe('image: ID returned by list_images.'),
    postActions: PostActionsInput.optional().describe('Actions to run after this field is filled.'),
  })
  .superRefine((field, context) => {
    checkSelector(field, context);
    const isText = field.valueType === 'static' || field.valueType === 'template';
    const isGenerated = field.valueType === 'title' || field.valueType === 'desc';
    const isImage = field.valueType === 'image';
    function addIssue(path: string, message: string) {
      context.addIssue({ code: 'custom', path: [path], message });
    }

    if (isText && field.value === undefined) addIssue('value', `Required for ${field.valueType}.`);
    if (!isText && field.value !== undefined) {
      addIssue('value', `${field.valueType} doesn't use value.`);
    }
    if (isImage && !field.imageId) addIssue('imageId', 'Required for image.');
    if (!isImage && field.imageId !== undefined) {
      addIssue('imageId', `${field.valueType} doesn't use imageId.`);
    }
    for (const limit of ['minLength', 'maxLength'] as const) {
      if (!isGenerated && field[limit] !== undefined) {
        addIssue(limit, `${field.valueType} doesn't use ${limit}.`);
      }
    }
    if (field.minLength && field.maxLength && field.minLength > field.maxLength) {
      addIssue('maxLength', 'Must be at least minLength.');
    }
  });

const RepeatGroupInput = z
  .strictObject({
    name: z.string().trim().min(1, 'Enter a name.'),
    rowSelector: Selector.describe('CSS selector that matches every row container on the page.'),
    fields: z
      .array(
        z
          .strictObject({
            label: z.string().describe('Column name shown in Slime.'),
            selector: Selector.describe('Selector for the input inside its row.'),
            matchType: MatchTypeInput.default('querySelector'),
          })
          .superRefine(checkSelector)
      )
      .min(1, 'Add at least one field.'),
    rows: z
      .array(z.array(z.string()))
      .describe(
        'Data rows, filled into the page rows in order. Each row has one value per field, in the same order as fields. Empty values are skipped. Placeholders work, but {{inc}} is always 0.'
      ),
    postActions: PostActionsInput.optional().describe('Actions to run after all rows are filled.'),
  })
  .superRefine((group, context) => {
    group.rows.forEach((row, index) => {
      if (row.length === group.fields.length) return;
      context.addIssue({
        code: 'custom',
        path: ['rows', index],
        message: `Has ${row.length} value(s) for ${group.fields.length} field(s).`,
      });
    });
  });

const RuleId = z.string().describe('Rule ID returned by list_rules or create_rule.');
const CollectionName = z
  .string()
  .describe('Collection name. "Default" holds rules without a collection.');

const UrlPattern = z
  .string()
  .trim()
  .min(1, 'Enter a URL pattern.')
  .superRefine((pattern, context) => {
    if (REGEX_SYNTAX.test(pattern)) {
      const message = findRegexError(pattern);
      if (message) context.addIssue({ code: 'custom', message });
      return;
    }
    // The pattern covers the whole URL, so "example.com/*" can never match.
    if (pattern !== '<all_urls>' && !/^(\*|[a-z][a-z0-9+.-]*(:\/\/|\*))/i.test(pattern)) {
      context.addIssue({
        code: 'custom',
        message: 'Must match the whole URL. Start it with a scheme or *, such as *://example.com/*.',
      });
    }
  })
  .describe(
    'Page URLs the rule applies to: * for every page, a wildcard pattern for the whole URL such as *://example.com/signup*, or /regex/.'
  );

const RULE_SETTINGS = {
  name: z.string().trim().min(1, 'Enter a name.').describe('Rule name shown in Slime.'),
  urlPattern: UrlPattern,
  fields: z.array(FieldInput).describe('Inputs to fill, in order.'),
  repeatGroups: z
    .array(RepeatGroupInput)
    .describe('Data for pages with several similar rows, such as a list of users.'),
  postActions: PostActionsInput.describe(
    'Actions to run after everything is filled without errors, such as clicking Submit.'
  ),
  closeTabOnSuccess: z.boolean().describe('Close the tab after the whole rule succeeds.'),
  enabled: z.boolean().describe('Whether the rule is offered on matching pages.'),
  collection: CollectionName,
  isDefault: z
    .boolean()
    .describe(
      'Whether the action button and its shortcut run this rule on pages matching its urlPattern. Replaces another default with the same urlPattern.'
    ),
  incrementCounter: z.int().min(0).describe('Next number used by {{inc}}.'),
};

const ListRulesInput = z.strictObject({
  url: z.string().optional().describe('Only list rules that match this page URL.'),
  collection: CollectionName.optional(),
  includeArchived: z.boolean().default(false),
});
const GetRuleInput = z.strictObject({ id: RuleId });
const CreateRuleInput = z.strictObject({
  name: RULE_SETTINGS.name,
  urlPattern: RULE_SETTINGS.urlPattern,
  fields: RULE_SETTINGS.fields,
  repeatGroups: RULE_SETTINGS.repeatGroups.optional(),
  postActions: RULE_SETTINGS.postActions.optional(),
  closeTabOnSuccess: RULE_SETTINGS.closeTabOnSuccess.optional(),
  enabled: RULE_SETTINGS.enabled.default(true),
  collection: RULE_SETTINGS.collection.optional(),
  isDefault: RULE_SETTINGS.isDefault.optional(),
  incrementCounter: RULE_SETTINGS.incrementCounter.optional(),
});
const UpdateRuleInput = z.strictObject({
  id: RuleId,
  ...z.object(RULE_SETTINGS).partial().shape,
  fields: RULE_SETTINGS.fields.optional().describe('Replaces all fields.'),
  repeatGroups: RULE_SETTINGS.repeatGroups.optional().describe('Replaces all repeat groups.'),
  postActions: RULE_SETTINGS.postActions
    .optional()
    .describe('Replaces the actions that run after everything is filled.'),
  archived: z
    .boolean()
    .optional()
    .describe('true moves the rule to the archive, where it never runs. false restores it.'),
});
const DeleteRulesInput = z.strictObject({
  ids: z.array(RuleId).min(1, 'List at least one rule ID.'),
});

const NoInput = z.strictObject({});
const CreateCollectionInput = z.strictObject({ name: z.string().describe('Collection name.') });
const RenameCollectionInput = z.strictObject({
  name: z.string().describe('Current collection name.'),
  newName: z.string().describe('New collection name.'),
});
const DeleteCollectionInput = z.strictObject({
  name: z.string().describe('Collection name.'),
  deleteRuleIds: z
    .array(z.string())
    .default([])
    .describe(
      'IDs of the rules the user agreed to delete with the collection, as listed by a refused call. Ask the user before passing it.'
    ),
});

type RuleSettings = Partial<Omit<z.infer<typeof UpdateRuleInput>, 'id'>>;

// ─────────────────────────────────────────────────────────────────────────────
// Views (what agents see)
// ─────────────────────────────────────────────────────────────────────────────

class ToolError extends Error {}

function viewPostActions(actions: PostAction[] | undefined) {
  if (!actions?.length) return {};
  return {
    postActions: actions.map((action) => {
      const parameter = ACTION_PARAMETER[action.type];
      return { type: action.type, [parameter]: action[parameter] };
    }),
  };
}

function viewField(field: FieldMapping) {
  const { selector, matchType, valueType, value, minLength, maxLength, imageId } = field;
  const base = { selector, matchType };
  const actions = viewPostActions(field.postActions);
  if (valueType === 'image') return { ...base, valueType, imageId, ...actions };
  if (valueType === 'title' || valueType === 'desc') {
    // Only the value is used when filling. An imported rule can have one that its limits don't describe.
    return value === generatePlaceholderValue(valueType, minLength, maxLength)
      ? { ...base, valueType, minLength, maxLength, ...actions }
      : { ...base, valueType: 'template', value, ...actions };
  }
  return { ...base, valueType, value, ...actions };
}

function viewRepeatGroup(group: RepeatGroup) {
  return {
    name: group.name,
    rowSelector: group.rowSelector,
    fields: group.fields.map(({ label, selector, matchType }) => ({ label, selector, matchType })),
    rows: group.rows.map((row) => group.fields.map((field) => row.values[field.id] ?? '')),
    ...viewPostActions(group.postActions),
  };
}

function viewSummary(rule: FillRule, storage: RuleStorage) {
  const collection = storage.collections.find((item) => item.id === rule.collectionId);
  return {
    id: rule.id,
    name: rule.name,
    urlPattern: rule.urlPattern,
    enabled: rule.enabled,
    ...(rule.isArchived ? { archived: true } : {}),
    collection: collection?.name ?? DEFAULT_COLLECTION_NAME,
    isDefault: storage.defaultMappings.some(
      (mapping) => mapping.ruleId === rule.id && mapping.urlPattern === rule.urlPattern
    ),
  };
}

function viewRule(rule: FillRule, storage: RuleStorage) {
  return {
    ...viewSummary(rule, storage),
    incrementCounter: rule.incrementCounter,
    closeTabOnSuccess: rule.closeTabOnSuccess === true,
    fields: rule.fields.map(viewField),
    ...(rule.repeatGroups?.length ? { repeatGroups: rule.repeatGroups.map(viewRepeatGroup) } : {}),
    ...viewPostActions(rule.postActions),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Lookups and Builders
// ─────────────────────────────────────────────────────────────────────────────

function findRule(rules: FillRule[], id: string): FillRule {
  const rule = rules.find((item) => item.id === id.trim());
  if (!rule) throw new ToolError(`No rule has ID ${id}. Use list_rules to find current IDs.`);
  return rule;
}

function isDefaultCollection(name: string): boolean {
  return name.trim().toLowerCase() === DEFAULT_COLLECTION_NAME.toLowerCase();
}

function findCollection(collections: Collection[], name: string): Collection {
  const collection = collections.find(
    (item) => item.name.toLowerCase() === name.trim().toLowerCase()
  );
  if (!collection) {
    throw new ToolError(
      `No collection is named "${name}". Use list_collections to see them or create_collection to add one.`
    );
  }
  return collection;
}

function findCollectionId(collections: Collection[], name: string): string | undefined {
  return isDefaultCollection(name) ? undefined : findCollection(collections, name).id;
}

function buildPostActions(input: z.infer<typeof PostActionsInput>): PostAction[] {
  return input.map((action) => ({ ...action, id: generateId() }));
}

function buildField(input: z.infer<typeof FieldInput>): FieldMapping {
  const { postActions, ...field } = input;
  return {
    ...field,
    id: generateId(),
    value: field.value ?? generatePlaceholderValue(field.valueType, field.minLength, field.maxLength),
    ...(postActions?.length ? { postActions: buildPostActions(postActions) } : {}),
  };
}

function buildRepeatGroup(input: z.infer<typeof RepeatGroupInput>): RepeatGroup {
  const fields = input.fields.map((field) => ({ ...field, id: generateId() }));
  return {
    id: generateId(),
    name: input.name,
    rowSelector: input.rowSelector,
    fields,
    rows: input.rows.map((row) => ({
      id: generateId(),
      values: Object.fromEntries(fields.map((field, index) => [field.id, row[index]])),
    })),
    ...(input.postActions?.length ? { postActions: buildPostActions(input.postActions) } : {}),
  };
}

// Applies the given settings to a rule. Omitted settings keep their current values.
function applySettings(
  rule: FillRule,
  settings: RuleSettings,
  { collections }: RuleStorage
): FillRule {
  const { fields, repeatGroups, postActions, collection, archived, ...rest } = settings;
  delete rest.isDefault; // Stored in the default mappings, not in the rule
  const next: FillRule = { ...rule, ...rest, updatedAt: Date.now() };
  if (fields) next.fields = fields.map(buildField);
  if (repeatGroups) next.repeatGroups = repeatGroups.map(buildRepeatGroup);
  if (postActions) next.postActions = buildPostActions(postActions);
  if (archived !== undefined) next.isArchived = archived;
  if (collection !== undefined) {
    next.collectionId = findCollectionId(collections, collection);
  } else if (archived === false && !collections.some((item) => item.id === rule.collectionId)) {
    next.collectionId = undefined; // Its collection was deleted while it was archived
  }
  return next;
}

function applyDefault(
  mappings: RuleStorage['defaultMappings'],
  rule: FillRule,
  isDefault: boolean | undefined,
  previousPattern?: string
): RuleStorage['defaultMappings'] {
  const { id: ruleId, urlPattern } = rule;
  if (isDefault === undefined && urlPattern === previousPattern) return mappings;
  const others = mappings.filter((mapping) => mapping.ruleId !== ruleId);
  // Unless told otherwise, a default rule stays the default when its URL pattern changes.
  if (!(isDefault ?? others.length < mappings.length)) return others;
  return [
    ...others.filter((mapping) => mapping.urlPattern !== urlPattern),
    { ruleId, urlPattern },
  ];
}

async function checkImages(fields: z.infer<typeof FieldInput>[] | undefined): Promise<void> {
  const ids = (fields ?? []).flatMap((field) => field.imageId ?? []);
  if (!ids.length) return;
  const images = await getAllImages();
  const missing = ids.filter((id) => !images.some((image) => image.id === id));
  if (missing.length) {
    throw new ToolError(
      `No stored image has ID ${missing.join(', ')}. Use list_images to find current IDs. The user adds images in Slime.`
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tools
// ─────────────────────────────────────────────────────────────────────────────

async function listRules(input: z.infer<typeof ListRulesInput>) {
  const storage = await getRuleStorage();
  const { url, collection, includeArchived } = input;
  const isAnyCollection = collection === undefined;
  const collectionId = isAnyCollection
    ? undefined
    : findCollectionId(storage.collections, collection);
  const rules = storage.rules.filter(
    (rule) =>
      (includeArchived || !rule.isArchived) &&
      // An archived rule whose collection was deleted counts as Default
      (isAnyCollection ||
        storage.collections.find((item) => item.id === rule.collectionId)?.id === collectionId) &&
      (url === undefined || matchesUrl(rule.urlPattern, url))
  );
  return {
    rules: rules.map((rule) => ({
      ...viewSummary(rule, storage),
      fieldCount: rule.fields.length,
      repeatGroupCount: rule.repeatGroups?.length ?? 0,
    })),
  };
}

async function getRule({ id }: z.infer<typeof GetRuleInput>) {
  const storage = await getRuleStorage();
  return { rule: viewRule(findRule(storage.rules, id), storage) };
}

async function createRule(input: z.infer<typeof CreateRuleInput>) {
  await checkImages(input.fields);
  const draft = createEmptyRule();
  const saved = await updateRuleStorage((storage) => {
    const rule = applySettings(draft, input, storage);
    return {
      ...storage,
      rules: [...storage.rules, rule],
      defaultMappings: applyDefault(storage.defaultMappings, rule, input.isDefault),
    };
  });
  return { rule: viewRule(findRule(saved.rules, draft.id), saved) };
}

async function updateRule({ id, ...settings }: z.infer<typeof UpdateRuleInput>) {
  await checkImages(settings.fields);
  const saved = await updateRuleStorage((storage) => {
    const current = findRule(storage.rules, id);
    const rule = applySettings(current, settings, storage);
    return {
      ...storage,
      rules: storage.rules.map((item) => (item.id === rule.id ? rule : item)),
      defaultMappings: applyDefault(
        storage.defaultMappings,
        rule,
        settings.isDefault,
        current.urlPattern
      ),
    };
  });
  return { rule: viewRule(findRule(saved.rules, id), saved) };
}

function removeRules(storage: RuleStorage, ids: ReadonlySet<string>): RuleStorage {
  return {
    ...storage,
    rules: storage.rules.filter((rule) => !ids.has(rule.id)),
    defaultMappings: storage.defaultMappings.filter((mapping) => !ids.has(mapping.ruleId)),
  };
}

async function deleteRules(input: z.infer<typeof DeleteRulesInput>) {
  const ids = new Set(input.ids.map((id) => id.trim()));
  let deleted: { id: string; name: string }[] = [];
  await updateRuleStorage((storage) => {
    // Nothing is deleted unless every ID is current.
    deleted = [...ids].map((id) => {
      const rule = findRule(storage.rules, id);
      return { id, name: rule.name };
    });
    return removeRules(storage, ids);
  });
  return { deleted };
}

function viewCollection(name: string, collectionId: string | undefined, rules: FillRule[]) {
  const ruleCount = rules.filter(
    (rule) => !rule.isArchived && (rule.collectionId || undefined) === collectionId
  ).length;
  return { name, ruleCount };
}

async function listCollections() {
  const { rules, collections } = await getRuleStorage();
  return {
    collections: [
      viewCollection(DEFAULT_COLLECTION_NAME, undefined, rules),
      ...collections.map((collection) => viewCollection(collection.name, collection.id, rules)),
    ],
  };
}

async function createCollection({ name }: z.infer<typeof CreateCollectionInput>) {
  const collection = await addCollection(name);
  return { collection: { name: collection.name, ruleCount: 0 } };
}

async function renameCollection({ name, newName }: z.infer<typeof RenameCollectionInput>) {
  const { id } = findCollection(await getCollections(), name);
  await updateCollection(id, newName);
  const { rules, collections } = await getRuleStorage();
  const collection = collections.find((item) => item.id === id);
  return { collection: viewCollection(collection?.name ?? newName, id, rules) };
}

async function deleteCollection(input: z.infer<typeof DeleteCollectionInput>) {
  let deletedRules: { id: string; name: string }[] = [];
  let deleted = '';
  await updateRuleStorage((storage) => {
    const collection = findCollection(storage.collections, input.name);
    deleted = collection.name;
    const contents = storage.rules.filter(
      (rule) => rule.collectionId === collection.id && !rule.isArchived
    );
    if (contents.some((rule) => !input.deleteRuleIds.includes(rule.id))) {
      const list = contents.map((rule) => `"${rule.name}" (${rule.id})`).join(', ');
      throw new ToolError(
        `Nothing was deleted. Deleting "${collection.name}" also deletes its ${contents.length} rule(s): ${list}. ` +
          `Ask the user, then repeat the call with deleteRuleIds: ${JSON.stringify(contents.map((rule) => rule.id))}. ` +
          'To keep the rules, move them with update_rule first.'
      );
    }
    deletedRules = contents.map(({ id, name }) => ({ id, name }));
    return {
      ...removeRules(storage, new Set(contents.map((rule) => rule.id))),
      collections: storage.collections.filter((item) => item.id !== collection.id),
    };
  });
  return { deleted, deletedRules };
}

async function listImages() {
  const images = await getAllImages();
  return {
    images: images.map(({ id, name, mimeType, size }: StoredImage) => ({
      id,
      name,
      mimeType,
      size,
    })),
  };
}

interface McpTool extends Omit<McpToolDefinition, 'name' | 'inputSchema'> {
  input: z.ZodType;
  run: (input: unknown) => Promise<Record<string, unknown>>;
}

// Checks that a tool's handler accepts what its input schema produces.
function defineTool<Input>(
  tool: Omit<McpToolDefinition, 'name' | 'inputSchema'> & {
    input: z.ZodType<Input>;
    run: (input: Input) => Promise<Record<string, unknown>>;
  }
): McpTool {
  return { ...tool, run: (input) => tool.run(input as Input) };
}

const READ = { readOnlyHint: true };
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const TOOLS: Record<string, McpTool> = {
  list_rules: defineTool({
    title: 'List rules',
    description: 'List saved rules. Use get_rule to read what a rule fills.',
    annotations: READ,
    input: ListRulesInput,
    run: listRules,
  }),
  get_rule: defineTool({
    title: 'Get rule',
    description: 'Read one saved rule, including its fields, repeat groups, and post-actions.',
    annotations: READ,
    input: GetRuleInput,
    run: getRule,
  }),
  create_rule: defineTool({
    title: 'Create rule',
    description: 'Create a rule that fills form inputs on pages matching a URL pattern.',
    annotations: CREATE,
    input: CreateRuleInput,
    run: createRule,
  }),
  update_rule: defineTool({
    title: 'Update rule',
    description:
      'Change parts of a saved rule. Omitted settings keep their values. To change one field, read the rule and send all of its fields. Also turns a rule on or off, archives or restores it, and moves it to another collection.',
    annotations: CHANGE,
    input: UpdateRuleInput,
    run: updateRule,
  }),
  delete_rules: defineTool({
    title: 'Delete rules',
    description:
      'Permanently delete rules by ID. To remove a rule but keep it recoverable, use update_rule with archived: true.',
    annotations: CHANGE,
    input: DeleteRulesInput,
    run: deleteRules,
  }),
  list_collections: defineTool({
    title: 'List collections',
    description: 'List the collections that organize rules, with the number of rules in each.',
    annotations: READ,
    input: NoInput,
    run: listCollections,
  }),
  create_collection: defineTool({
    title: 'Create collection',
    description: 'Create an empty collection.',
    annotations: CREATE,
    input: CreateCollectionInput,
    run: createCollection,
  }),
  rename_collection: defineTool({
    title: 'Rename collection',
    description: 'Rename a collection. Its rules stay in it.',
    annotations: CHANGE,
    input: RenameCollectionInput,
    run: renameCollection,
  }),
  delete_collection: defineTool({
    title: 'Delete collection',
    description:
      'Permanently delete a collection and the rules in it, once the user confirms. Archived rules are kept.',
    annotations: CHANGE,
    input: DeleteCollectionInput,
    run: deleteCollection,
  }),
  list_images: defineTool({
    title: 'List images',
    description: 'List stored images that image fields can attach. Image contents are omitted.',
    annotations: READ,
    input: NoInput,
    run: listImages,
  }),
};

export const MCP_TOOLS: McpToolDefinition[] = Object.entries(TOOLS).map(([name, tool]) => {
  const inputSchema: Record<string, unknown> = z.toJSONSchema(tool.input, { io: 'input' });
  delete inputSchema.$schema;
  const { title, description, annotations } = tool;
  return { name, title, description, annotations, inputSchema };
});

function formatIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ` : '') + issue.message)
    .join(' ');
}

export async function callMcpTool(name: string, args: unknown): Promise<McpToolResult> {
  try {
    if (!Object.hasOwn(TOOLS, name)) throw new ToolError(`Unknown tool: ${name}.`);
    const tool = TOOLS[name];
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      throw new ToolError(`Invalid arguments. ${formatIssues(parsed.error.issues)}`);
    }
    const result = await tool.run(parsed.data);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const text =
      error instanceof ToolError ? message : `Slime could not complete this request. ${message}`;
    return { content: [{ type: 'text', text }], isError: true };
  }
}
