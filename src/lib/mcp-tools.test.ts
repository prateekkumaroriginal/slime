import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Collection, DefaultRuleMapping, FillRule, StoredImage } from '@/shared/types';
import {
  COLLECTIONS_STORAGE_KEY,
  DEFAULT_COLLECTION_ID,
  DEFAULT_RULES_KEY,
  IMAGES_STORAGE_KEY,
  STORAGE_KEY,
} from '@/shared/config';
import { addCollection, addRule, toggleRule, updateRule } from '@/storage/rules';
import { callMcpTool, MCP_TOOLS } from '@/lib/mcp-tools';

// In-memory chrome.storage.local. Each call yields to the event loop first, so an
// unlocked read-change-write can interleave with another one, as in Chrome.
function installStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(structuredClone(initial)));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const state = { writes: 0 };
  const local = {
    async get(keys?: string | string[] | null) {
      await tick();
      const names = keys == null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.filter((key) => store.has(key)).map((key) => [key, structuredClone(store.get(key))]));
    },
    async set(items: Record<string, unknown>) {
      await tick();
      state.writes++;
      for (const [key, value] of Object.entries(items)) store.set(key, structuredClone(value));
    },
  };
  vi.stubGlobal('chrome', { storage: { local } });
  return {
    state,
    local,
    rules: () => ((store.get(STORAGE_KEY) as { rules: FillRule[] } | undefined)?.rules ?? []),
    collections: () => ((store.get(COLLECTIONS_STORAGE_KEY) as { collections: Collection[] } | undefined)?.collections ?? []),
    mappings: () => ((store.get(DEFAULT_RULES_KEY) as { mappings: DefaultRuleMapping[] } | undefined)?.mappings ?? []),
    snapshot: () => structuredClone(Object.fromEntries(store)),
  };
}

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function call(name: string, args: unknown = {}) {
  const result = await callMcpTool(name, args);
  return { ...result, data: result.structuredContent as Data, text: result.content[0].text };
}

function rule(overrides: Partial<FillRule> = {}): FillRule {
  return {
    id: 'rule-1', name: 'Signup', urlPattern: '*://localhost:3000/signup*', enabled: true, incrementCounter: 1,
    fields: [{ id: 'f-email', selector: 'email', matchType: 'name', valueType: 'template', value: 'qa+{{inc}}@example.com' }],
    createdAt: 1, updatedAt: 1, ...overrides,
  };
}

const QA: Collection = { id: 'col-qa', name: 'QA', createdAt: 1, updatedAt: 1 };
const IMAGE: StoredImage = { id: 'img-1', name: 'avatar.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA', size: 3, createdAt: 0 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tool definitions', () => {
  it('publishes exactly the planned tools with access hints', () => {
    const hints = Object.fromEntries(MCP_TOOLS.map((tool) => [tool.name, tool.annotations]));
    expect(Object.keys(hints)).toEqual([
      'list_rules', 'get_rule', 'create_rule', 'update_rule', 'archive_items', 'restore_items', 'delete_archived_items',
      'list_collections', 'create_collection', 'rename_collection', 'delete_collection', 'set_default_rule', 'list_images', 'get_placeholder_help',
    ]);
    for (const name of ['list_rules', 'get_rule', 'list_collections', 'list_images', 'get_placeholder_help']) {
      expect(hints[name]).toEqual({ readOnlyHint: true });
    }
    for (const name of ['update_rule', 'delete_archived_items', 'delete_collection']) {
      expect(hints[name]?.destructiveHint).toBe(true);
    }
    for (const name of ['create_rule', 'archive_items', 'restore_items', 'create_collection', 'rename_collection', 'set_default_rule']) {
      expect(hints[name]).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  it('publishes input schemas from the definitions that validate arguments', () => {
    const create = MCP_TOOLS.find((tool) => tool.name === 'create_rule')!.inputSchema as { required: string[]; additionalProperties: boolean; properties: Record<string, { default?: unknown }> };
    expect(create.required).toEqual(['name', 'urlPattern', 'fields']);
    expect(create.additionalProperties).toBe(false);
    expect(create.properties.enabled.default).toBe(true);
    expect(create.properties.closeTabOnSuccess.default).toBe(false);
  });
});

describe('rule tools', () => {
  it('create_rule generates IDs, resolves the collection by name, and saves a rule the content script can fill', async () => {
    const storage = installStorage({ [COLLECTIONS_STORAGE_KEY]: { collections: [QA] }, [IMAGES_STORAGE_KEY]: { images: [IMAGE] } });
    const created = await call('create_rule', {
      name: ' Signup – tester ', urlPattern: '*://localhost:3000/signup*', collection: 'qa',
      fields: [
        { selector: 'email', matchType: 'name', valueType: 'template', value: 'qa+{{inc:100}}@example.com', id: 'ignored-on-create' },
        { selector: '#bio', matchType: 'querySelector', valueType: 'desc', minLength: 80, maxLength: 200 },
        { selector: 'avatar', matchType: 'id', valueType: 'image', imageId: 'IMG-1' },
      ],
      repeatGroups: [{
        name: 'Users', rowSelector: '.user-row',
        fields: [{ label: 'Name', selector: 'input.name' }],
        rows: [{ values: { name: 'Ada' } }, { values: {} }],
      }],
      postActions: [{ type: 'click', selector: 'button[type=submit]' }, { type: 'wait', delay: 500, selector: 'dropped' }],
    });
    expect(created.isError).toBeUndefined();

    const [saved] = storage.rules();
    expect(created.data.rule.id).toBe(saved.id);
    expect(saved).toMatchObject({ name: 'Signup – tester', collectionId: QA.id, enabled: true, incrementCounter: 1, closeTabOnSuccess: false });
    expect(saved.fields.map((field) => field.id)).not.toContain('ignored-on-create');
    expect(new Set(saved.fields.map((field) => field.id)).size).toBe(3);
    expect(saved.fields[1]).toMatchObject({ valueType: 'desc', value: '{{desc:80,200}}', minLength: 80, maxLength: 200 });
    expect(saved.fields[2]).toMatchObject({ valueType: 'image', value: '', imageId: 'img-1' });
    const [group] = saved.repeatGroups!;
    const nameColumn = group.fields[0];
    expect(nameColumn).toMatchObject({ label: 'Name', matchType: 'querySelector' });
    expect(group.rows.map((row) => row.values)).toEqual([{ [nameColumn.id]: 'Ada' }, { [nameColumn.id]: '' }]);
    expect(saved.postActions).toEqual([
      { id: expect.any(String), type: 'click', selector: 'button[type=submit]' },
      { id: expect.any(String), type: 'wait', delay: 500 },
    ]);
    expect(created.data.rule.collection).toEqual({ id: QA.id, name: 'QA' });
  });

  it('create_rule refuses invalid input with field paths and saves nothing', async () => {
    const storage = installStorage({ [IMAGES_STORAGE_KEY]: { images: [IMAGE] } });
    const cases: [unknown, RegExp][] = [
      [{ name: 'A', urlPattern: '*', fields: [{ selector: 'x', matchType: 'id', valueType: 'image' }] }, /fields\.0\.imageId: Image fields need an imageId/],
      [{ name: 'A', urlPattern: '*', fields: [{ selector: 'x', matchType: 'id', valueType: 'image', imageId: 'nope' }] }, /No image has ID nope/],
      [{ name: 'A', urlPattern: '/([/', fields: [] }, /urlPattern: The regex doesn't compile/],
      [{ name: 'A', urlPattern: '*', fields: [], collection: 'Missing' }, /No collection has the ID or name "Missing"\. Use list_collections/],
      [{ name: 'A', urlPattern: '*', fields: [], postActions: [{ type: 'click' }] }, /postActions\.0\.selector: click needs/],
      [{ name: 'A', urlPattern: '*', fields: [{ selector: 'x', matchType: 'xpath' }] }, /Invalid arguments\. fields\.0\.matchType/],
      [{ name: 'A', urlPattern: '*', fields: [], extra: true }, /Invalid arguments\./],
      [{ name: ' ', urlPattern: '*', fields: [] }, /name: Enter a rule name/],
    ];
    for (const [args, message] of cases) {
      const result = await call('create_rule', args);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(message);
    }
    expect(storage.rules()).toEqual([]);
    expect(storage.state.writes).toBe(0);
  });

  it('update_rule keeps items whose id is sent, adds items without one, and keeps omitted properties', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule({
        closeTabOnSuccess: true,
        fields: [
          { id: 'f-email', selector: 'email', matchType: 'name', valueType: 'static', value: 'a@example.com', postActions: [{ id: 'fa-1', type: 'pressKey', key: 'Tab' }] },
          { id: 'f-name', selector: 'name', matchType: 'name', valueType: 'static', value: 'Ada' },
        ],
        repeatGroups: [{ id: 'g-1', name: 'Users', rowSelector: '.row', fields: [{ id: 'c-1', label: 'Name', selector: 'input', matchType: 'querySelector' }], rows: [{ id: 'r-1', values: { 'c-1': 'Ada' } }] }],
        postActions: [{ id: 'a-1', type: 'click', selector: '#submit' }],
      })] },
    });
    const updated = await call('update_rule', {
      id: ' RULE-1 ',
      fields: [
        { id: 'f-email', selector: 'email', matchType: 'name', value: 'b@example.com', postActions: [{ id: 'fa-1', type: 'pressKey', key: 'Enter' }, { type: 'wait', delay: 10 }] },
        { selector: 'phone', matchType: 'id', value: '555' },
      ],
      repeatGroups: [{ id: 'g-1', name: 'Users', rowSelector: '.row', fields: [{ id: 'c-1', label: 'Name', selector: 'input' }], rows: [{ id: 'r-1', values: { 'c-1': 'Grace' } }, { values: { Name: 'Linus' } }] }],
      incrementCounter: 42,
    });
    expect(updated.isError).toBeUndefined();

    const [saved] = storage.rules();
    expect(saved.fields.map((field) => field.id)).toEqual(['f-email', expect.any(String)]);
    expect(saved.fields[1].id).not.toBe('f-name');
    expect(saved.fields[0].value).toBe('b@example.com');
    expect(saved.fields[0].postActions!.map((action) => action.id)).toEqual(['fa-1', expect.any(String)]);
    expect(saved.repeatGroups![0].rows.map((row) => row.id)).toEqual(['r-1', expect.any(String)]);
    expect(saved.repeatGroups![0].rows[1].values).toEqual({ 'c-1': 'Linus' });
    // Omitted properties keep their saved values.
    expect(saved).toMatchObject({ name: 'Signup', closeTabOnSuccess: true, incrementCounter: 42, createdAt: 1 });
    expect(saved.postActions).toEqual([{ id: 'a-1', type: 'click', selector: '#submit' }]);
    expect(saved.updatedAt).toBeGreaterThan(1);

    const unknown = await call('update_rule', { id: 'rule-1', fields: [{ id: 'nope', selector: 'x', matchType: 'id' }] });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/fields\.0\.id: No field has ID nope\. Omit id to add a new field/);
    const duplicate = await call('update_rule', { id: 'rule-1', postActions: [{ id: 'a-1', type: 'wait', delay: 1 }, { id: 'a-1', type: 'wait', delay: 2 }] });
    expect(duplicate.text).toMatch(/postActions\.1\.id: ID a-1 is used more than once/);
    const missing = await call('update_rule', { id: 'nope', name: 'x' });
    expect(missing.text).toMatch(/No rule has ID nope\. Use list_rules/);
  });

  it('update_rule moves the default mapping when urlPattern changes and can move the rule to Default', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule({ collectionId: QA.id })] },
      [COLLECTIONS_STORAGE_KEY]: { collections: [QA] },
      [DEFAULT_RULES_KEY]: { mappings: [{ urlPattern: '*://localhost:3000/signup*', ruleId: 'rule-1' }, { urlPattern: '*', ruleId: 'other' }] },
    });
    const result = await call('update_rule', { id: 'rule-1', urlPattern: '*://localhost:4000/*', collection: 'Default' });
    expect(result.data.rule.defaultFor).toEqual(['*://localhost:4000/*']);
    expect(storage.mappings()).toEqual([{ urlPattern: '*://localhost:4000/*', ruleId: 'rule-1' }, { urlPattern: '*', ruleId: 'other' }]);
    expect(storage.rules()[0].collectionId).toBeUndefined();
  });

  it('list_rules filters by collection, archived state, and URL; get_rule returns values as stored', async () => {
    installStorage({
      [STORAGE_KEY]: { rules: [
        rule(),
        rule({ id: 'rule-2', name: 'QA login', urlPattern: '/^https:\\/\\/qa\\./', collectionId: QA.id }),
        rule({ id: 'rule-3', name: 'Old', urlPattern: '*', isArchived: true, collectionId: QA.id }),
      ] },
      [COLLECTIONS_STORAGE_KEY]: { collections: [QA] },
      [DEFAULT_RULES_KEY]: { mappings: [{ urlPattern: '*://localhost:3000/signup*', ruleId: 'rule-1' }] },
    });
    const names = async (args: unknown) => (await call('list_rules', args)).data.rules.map((r: Data) => r.name);
    expect(await names({})).toEqual(['Signup', 'QA login', 'Old']);
    expect(await names({ collection: 'QA' })).toEqual(['QA login', 'Old']);
    expect(await names({ collection: DEFAULT_COLLECTION_ID })).toEqual(['Signup']);
    expect(await names({ archived: false })).toEqual(['Signup', 'QA login']);
    expect(await names({ archived: true })).toEqual(['Old']);
    expect(await names({ url: 'https://qa.example.com/login' })).toEqual(['QA login', 'Old']);
    expect(await names({ url: 'http://localhost:3000/signup?x=1', archived: false })).toEqual(['Signup']);

    const [first] = (await call('list_rules')).data.rules;
    expect(first).toEqual({
      id: 'rule-1', name: 'Signup', urlPattern: '*://localhost:3000/signup*', enabled: true, archived: false,
      collection: { id: DEFAULT_COLLECTION_ID, name: 'Default' }, fieldCount: 1, repeatGroupCount: 0, incrementCounter: 1,
      defaultFor: ['*://localhost:3000/signup*'],
    });
    const got = await call('get_rule', { id: 'rule-1' });
    expect(got.data.rule.fields).toEqual(rule().fields);
  });
});

describe('archive and delete', () => {
  it('archive_items and restore_items toggle archived state; restore moves rules from deleted collections to Default', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule(), rule({ id: 'rule-2', isArchived: true, collectionId: 'deleted-col' })] },
    });
    const archived = await call('archive_items', { ids: ['rule-1', 'missing'] });
    expect(archived.data).toEqual({ archived: [{ id: 'rule-1', name: 'Signup' }], notFound: ['missing'] });
    expect(storage.rules()[0].isArchived).toBe(true);

    const restored = await call('restore_items', { ids: ['rule-2'] });
    expect(restored.data.restored).toEqual([{ id: 'rule-2', name: 'Signup', collection: { id: DEFAULT_COLLECTION_ID, name: 'Default' } }]);
    expect(storage.rules()[1]).toMatchObject({ isArchived: false, collectionId: undefined });
  });

  it('delete_archived_items refuses active rules and leaves storage unchanged', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule(), rule({ id: 'rule-2', name: 'Archived', isArchived: true })] },
      [DEFAULT_RULES_KEY]: { mappings: [{ urlPattern: '*://localhost:3000/signup*', ruleId: 'rule-2' }] },
    });
    const before = storage.snapshot();
    const refused = await call('delete_archived_items', { ids: ['rule-1', 'rule-2'] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/Nothing was deleted\..*"Signup" \(rule-1\)\. Archive them with archive_items first/);
    expect(storage.snapshot()).toEqual(before);
    expect(storage.state.writes).toBe(0);

    const deleted = await call('delete_archived_items', { ids: ['rule-2'] });
    expect(deleted.data).toEqual({ deleted: [{ id: 'rule-2', name: 'Archived' }] });
    expect(storage.rules().map((r) => r.id)).toEqual(['rule-1']);
    expect(storage.mappings()).toEqual([]);
  });
});

describe('collection tools', () => {
  it('lists Default first with rule counts, creates, and renames collections', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule(), rule({ id: 'rule-2', collectionId: QA.id }), rule({ id: 'rule-3', collectionId: QA.id, isArchived: true })] },
      [COLLECTIONS_STORAGE_KEY]: { collections: [QA] },
    });
    expect((await call('list_collections')).data.collections).toEqual([
      { id: DEFAULT_COLLECTION_ID, name: 'Default', activeRules: 1, archivedRules: 0 },
      { id: QA.id, name: 'QA', activeRules: 1, archivedRules: 1 },
    ]);
    const created = await call('create_collection', { name: ' Staging ' });
    expect(created.data.collection).toMatchObject({ name: 'Staging', activeRules: 0 });
    expect((await call('create_collection', { name: 'qa' })).text).toMatch(/name: A collection with the name "qa" already exists/);
    expect((await call('create_collection', { name: 'default' })).text).toMatch(/cannot be "Default"/);

    expect((await call('rename_collection', { id: 'Default', name: 'Main' })).text).toBe('Default can\'t be renamed.');
    const renamed = await call('rename_collection', { id: QA.id, name: 'Quality' });
    expect(renamed.data.collection).toMatchObject({ id: QA.id, name: 'Quality' });
    expect(storage.collections().map((c) => c.name)).toEqual(['Quality', 'Staging']);
  });

  it('delete_collection refuses while the collection has active rules and names them', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule({ collectionId: QA.id }), rule({ id: 'rule-2', name: 'Archived', collectionId: QA.id, isArchived: true })] },
      [COLLECTIONS_STORAGE_KEY]: { collections: [QA] },
    });
    const before = storage.snapshot();
    const refused = await call('delete_collection', { id: 'QA' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/Nothing was deleted\. "QA" still has 1 active rule\(s\): "Signup" \(rule-1\)\./);
    expect(storage.snapshot()).toEqual(before);
    expect((await call('delete_collection', { id: DEFAULT_COLLECTION_ID })).text).toBe('Default can\'t be deleted.');

    await call('archive_items', { ids: ['rule-1'] });
    const deleted = await call('delete_collection', { id: QA.id });
    expect(deleted.data.deleted).toEqual({ id: QA.id, name: 'QA' });
    expect(storage.collections()).toEqual([]);
    // Archived rules are never deleted with the collection.
    expect(storage.rules().map((r) => r.id)).toEqual(['rule-1', 'rule-2']);
  });
});

describe('defaults, images, and placeholders', () => {
  it('set_default_rule sets, replaces, and removes mappings for a rule\'s own pattern', async () => {
    const pattern = '*://localhost:3000/signup*';
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule(), rule({ id: 'rule-2', name: 'Other' }), rule({ id: 'rule-3', urlPattern: '*' })] },
    });
    expect((await call('set_default_rule', { urlPattern: pattern, ruleId: 'rule-1' })).data).toEqual({ urlPattern: pattern, rule: { id: 'rule-1', name: 'Signup' } });
    const replaced = await call('set_default_rule', { urlPattern: pattern, ruleId: 'rule-2' });
    expect(replaced.data.replaced).toEqual({ id: 'rule-1', name: 'Signup' });
    expect(storage.mappings()).toEqual([{ urlPattern: pattern, ruleId: 'rule-2' }]);

    const mismatch = await call('set_default_rule', { urlPattern: pattern, ruleId: 'rule-3' });
    expect(mismatch.text).toMatch(/"Signup" uses "\*"/);

    const removed = await call('set_default_rule', { urlPattern: pattern, ruleId: null });
    expect(removed.data).toEqual({ urlPattern: pattern, removed: true, previousRule: { id: 'rule-2', name: 'Other' } });
    expect(storage.mappings()).toEqual([]);
    expect((await call('set_default_rule', { urlPattern: pattern })).isError).toBe(true);
  });

  it('list_images returns metadata without image data', async () => {
    installStorage({ [IMAGES_STORAGE_KEY]: { images: [IMAGE] } });
    const result = await call('list_images');
    expect(result.data.images).toEqual([{ id: 'img-1', name: 'avatar.png', mimeType: 'image/png', size: 3, createdAt: '1970-01-01T00:00:00.000Z' }]);
    expect(result.text).not.toContain('base64');
  });

  it('get_placeholder_help shows each placeholder with a generated example', async () => {
    installStorage();
    const { placeholders, combined } = (await call('get_placeholder_help')).data;
    const examples = Object.fromEntries(placeholders.map((p: Data) => [p.syntax, p.example]));
    expect(examples['{{inc}}']).toBe('1');
    expect(examples['{{inc:100}}']).toBe('101');
    expect(examples['{{random:8}}']).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(['red', 'green', 'blue']).toContain(examples['{{pick:red,green,blue}}']);
    expect(examples['{{date:YYYY-MM-DD}}']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(examples['{{regex:[[A-Z]{2}\\d{3}]}}']).toMatch(/^[A-Z]{2}\d{3}$/);
    expect(examples['{{desc:80,200}}'].length).toBeGreaterThanOrEqual(80);
    expect(combined.example).toMatch(/^qa\+1@example\.(com|org)$/);
  });
});

describe('storage locks', () => {
  it('the storage double loses a change when two read-change-writes interleave without the lock', async () => {
    const storage = installStorage({ [STORAGE_KEY]: { rules: [] } });
    const unlockedAdd = async (id: string) => {
      const { [STORAGE_KEY]: data } = await storage.local.get(STORAGE_KEY) as { [STORAGE_KEY]: { rules: FillRule[] } };
      await storage.local.set({ [STORAGE_KEY]: { rules: [...data.rules, rule({ id })] } });
    };
    await Promise.all([unlockedAdd('a'), unlockedAdd('b')]);
    expect(storage.rules()).toHaveLength(1);
  });

  it('an MCP write and UI saves made at the same time are all kept', async () => {
    const storage = installStorage({
      [STORAGE_KEY]: { rules: [rule(), rule({ id: 'rule-2', name: 'Toggle me' })] },
      [COLLECTIONS_STORAGE_KEY]: { collections: [QA] },
      [DEFAULT_RULES_KEY]: { mappings: [{ urlPattern: '*://localhost:3000/signup*', ruleId: 'rule-1' }] },
    });
    const results = await Promise.all([
      call('create_rule', { name: 'From agent', urlPattern: '*', fields: [] }),
      addRule(rule({ id: 'ui-rule', name: 'From UI' })),
      call('create_collection', { name: 'Agent collection' }),
      addCollection('UI collection'),
      toggleRule('rule-2'),
      updateRule({ ...rule(), urlPattern: '*://localhost:5000/*' }),
      call('archive_items', { ids: ['rule-2'] }),
    ]);
    expect(results.filter((result) => result && 'isError' in result && result.isError)).toEqual([]);

    expect(storage.rules().map((r) => r.name).sort()).toEqual(['From UI', 'From agent', 'Signup', 'Toggle me']);
    expect(storage.rules().find((r) => r.id === 'rule-2')).toMatchObject({ enabled: false, isArchived: true });
    expect(storage.collections().map((c) => c.name).sort()).toEqual(['Agent collection', 'QA', 'UI collection']);
    expect(storage.mappings()).toEqual([{ urlPattern: '*://localhost:5000/*', ruleId: 'rule-1' }]);
  });
});
