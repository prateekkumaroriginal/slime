import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { FillRule } from '@/shared/types';
import { callMcpTool, MCP_TOOLS } from '@/lib/mcp-tools';
import {
  addCollection,
  archiveRule,
  createEmptyRule,
  getDefaultRuleForUrl,
  getDefaultRuleMappings,
  getRules,
  saveImageDirect,
  saveRules,
} from '@/storage/rules';

type Data = Record<string, unknown> & {
  rule: Record<string, unknown> & { id: string };
  rules: { id: string; name: string }[];
};

let stored: Record<string, unknown> = {};
Object.assign(globalThis, {
  chrome: {
    storage: {
      local: {
        // Deliver a snapshot later, like Chrome does, so unlocked concurrent writes overwrite each other.
        get: async (key: string) => {
          const snapshot = structuredClone({ [key]: stored[key] });
          await new Promise((resolve) => setTimeout(resolve, 1));
          return snapshot;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(stored, structuredClone(items));
        },
      },
    },
  },
});

beforeEach(() => {
  stored = {};
});

async function call(name: string, args: unknown = {}) {
  const result = await callMcpTool(name, args);
  return {
    isError: result.isError === true,
    text: result.content[0].text,
    data: result.structuredContent as Data,
  };
}

const EMAIL = { selector: 'email', matchType: 'name', valueType: 'template', value: 'a{{inc}}@b.co' };
const SIGNUP = { name: 'Signup', urlPattern: '*://example.com/signup*', fields: [EMAIL] };

test('tool schemas are published from the same definitions that validate arguments', () => {
  const create = MCP_TOOLS.find((tool) => tool.name === 'create_rule')!;
  assert.deepEqual(create.inputSchema.required, ['name', 'urlPattern', 'fields']);
  assert.equal(create.inputSchema.additionalProperties, false);
  const update = MCP_TOOLS.find((tool) => tool.name === 'update_rule')!;
  assert.deepEqual(update.inputSchema.required, ['id']);
  assert.doesNotMatch(JSON.stringify(update.inputSchema), /"default":true/);
});

test('a created rule is stored as the editor stores it and reads back in the shape it was sent', async () => {
  await addCollection('Work');
  const input = {
    ...SIGNUP,
    fields: [
      { ...EMAIL, postActions: [{ type: 'pressKey', key: 'Tab' }] },
      { selector: '#bio', matchType: 'querySelector', valueType: 'desc', minLength: 50, maxLength: 200 },
    ],
    repeatGroups: [
      {
        name: 'Users',
        rowSelector: '.row',
        fields: [
          { label: 'Name', selector: '.name', matchType: 'querySelector' },
          { label: 'Name', selector: 'age', matchType: 'name' },
        ],
        rows: [['Ann', '30'], ['Bob', '']],
      },
    ],
    postActions: [{ type: 'wait', delay: 500 }, { type: 'click', selector: 'button' }],
    closeTabOnSuccess: true,
    collection: 'work',
    isDefault: true,
  };
  const created = await call('create_rule', input);
  assert.equal(created.isError, false, created.text);

  const [rule] = await getRules();
  assert.equal(rule.fields[1].value, '{{desc:50,200}}');
  assert.equal(rule.incrementCounter, 1);
  const group = rule.repeatGroups![0];
  assert.deepEqual(
    group.rows.map((row) => group.fields.map((field) => row.values[field.id])),
    [['Ann', '30'], ['Bob', '']]
  );
  assert.equal((await getDefaultRuleForUrl('https://example.com/signup'))?.rule.id, rule.id);

  const { rule: view } = (await call('get_rule', { id: rule.id })).data;
  assert.deepEqual(view, { ...input, id: rule.id, collection: 'Work', enabled: true, incrementCounter: 1 });

  // What get_rule returns can be sent back without changing the rule.
  const { id, fields, repeatGroups, postActions } = view;
  const updated = await call('update_rule', { id, fields, repeatGroups, postActions });
  assert.deepEqual(updated.data.rule, view);
});

test('invalid rules are rejected with field paths and are not saved', async () => {
  const cases: [object, RegExp][] = [
    [{ name: ' ' }, /name: Enter a name/],
    [{ urlPattern: 'example.com/*' }, /urlPattern: Must match the whole URL/],
    [{ urlPattern: '/(/' }, /urlPattern: .*regular expression/i],
    [{ fields: [{ ...EMAIL, selector: '/[/' }] }, /fields\.0\.selector/],
    [{ fields: [{ ...EMAIL, value: undefined }] }, /fields\.0\.value: Required for template/],
    [{ fields: [{ ...EMAIL, valueType: 'title' }] }, /fields\.0\.value: title doesn't use value/],
    [{ fields: [{ ...EMAIL, value: undefined, valueType: 'image' }] }, /imageId: Required/],
    [{ fields: [{ ...EMAIL, value: undefined, valueType: 'image', imageId: 'x' }] }, /No stored image has ID x/],
    [{ postActions: [{ type: 'click' }] }, /postActions\.0\.selector: Required for click/],
    [{ postActions: [{ type: 'wait', delay: 1, key: 'Tab' }] }, /wait doesn't use key/],
    [{ collection: 'Nope' }, /No collection is named "Nope"/],
    [{ color: 'red' }, /color/],
    [
      {
        repeatGroups: [
          { name: 'G', rowSelector: 'tr', fields: [{ label: '', selector: 'a' }], rows: [['1', '2']] },
        ],
      },
      /repeatGroups\.0\.rows\.0: Has 2 value\(s\) for 1 field/,
    ],
  ];
  for (const [change, message] of cases) {
    const result = await call('create_rule', { ...SIGNUP, ...change });
    assert.equal(result.isError, true, JSON.stringify(change));
    assert.match(result.text, message);
  }
  assert.deepEqual(await getRules(), []);

  for (const urlPattern of ['*', '<all_urls>', 'http*://localhost:4200/*', '/^https:.*$/']) {
    assert.equal((await call('create_rule', { ...SIGNUP, urlPattern })).isError, false, urlPattern);
  }
});

test('update_rule changes only what it is given', async () => {
  const { id } = (await call('create_rule', { ...SIGNUP, isDefault: true })).data.rule;
  const [before] = await getRules();

  await call('update_rule', { id, enabled: false, urlPattern: '*://example.com/join*' });
  const [after] = await getRules();
  assert.deepEqual(after, {
    ...before,
    enabled: false,
    urlPattern: '*://example.com/join*',
    updatedAt: after.updatedAt,
  });
  // The default follows the rule to its new pattern.
  assert.deepEqual(await getDefaultRuleMappings(), [{ urlPattern: '*://example.com/join*', ruleId: id }]);

  const other = (await call('create_rule', { ...SIGNUP, urlPattern: after.urlPattern, isDefault: true })).data.rule;
  assert.deepEqual(await getDefaultRuleMappings(), [{ urlPattern: after.urlPattern, ruleId: other.id }]);

  // Moving a default onto a pattern that already has one replaces it.
  await call('update_rule', { id, urlPattern: '*', isDefault: true });
  await call('update_rule', { id, urlPattern: after.urlPattern });
  assert.deepEqual(await getDefaultRuleMappings(), [{ urlPattern: after.urlPattern, ruleId: id }]);

  // The editor can leave two defaults on one pattern. An unrelated change must not pick between them.
  const both = [id, other.id].map((ruleId) => ({ urlPattern: after.urlPattern, ruleId }));
  await chrome.storage.local.set({ slimeDefaultRules: { mappings: both } });
  await call('update_rule', { id: other.id, name: 'Renamed' });
  assert.deepEqual(await getDefaultRuleMappings(), both);
  await call('update_rule', { id, isDefault: false });
  await call('update_rule', { id: other.id, isDefault: false });
  assert.deepEqual(await getDefaultRuleMappings(), []);
  assert.match((await call('update_rule', { id: 'nope', enabled: true })).text, /No rule has ID nope/);
});

test('concurrent calls keep every change', async () => {
  const names = Array.from({ length: 10 }, (_, index) => `Rule ${index}`);
  await Promise.all(names.map((name) => call('create_rule', { ...SIGNUP, name })));
  assert.deepEqual((await getRules()).map((rule) => rule.name).sort(), names);
});

test('list_rules filters by page, collection, and archive', async () => {
  await addCollection('Work');
  const work = (await call('create_rule', { ...SIGNUP, name: 'Work', collection: 'Work' })).data.rule;
  await call('create_rule', { ...SIGNUP, name: 'Any', urlPattern: '*' });
  const old = (await call('create_rule', { ...SIGNUP, name: 'Old' })).data.rule;
  await archiveRule(old.id);

  const names = async (args: object) =>
    (await call('list_rules', args)).data.rules.map((rule) => rule.name);
  assert.deepEqual(await names({}), ['Work', 'Any']);
  assert.deepEqual(await names({ includeArchived: true }), ['Work', 'Any', 'Old']);
  assert.deepEqual(await names({ url: 'https://other.com/' }), ['Any']);
  assert.deepEqual(await names({ collection: 'default' }), ['Any']);
  assert.deepEqual((await call('list_rules', { collection: 'WORK' })).data.rules[0], {
    id: work.id,
    name: 'Work',
    urlPattern: SIGNUP.urlPattern,
    enabled: true,
    collection: 'Work',
    isDefault: false,
    fieldCount: 1,
    repeatGroupCount: 0,
  });
});

test('deleting a collection needs the IDs of the rules it would delete', async () => {
  await call('create_collection', { name: 'Work' });
  const { id } = (await call('create_rule', { ...SIGNUP, collection: 'Work', isDefault: true })).data.rule;
  const archived = (await call('create_rule', { ...SIGNUP, collection: 'Work' })).data.rule;
  await call('update_rule', { id: archived.id, archived: true });

  const refused = await call('delete_collection', { name: 'Work' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, new RegExp(`Nothing was deleted.*deleteRuleIds: \\["${id}"\\]`));
  assert.equal((await getRules()).length, 2);

  const deleted = await call('delete_collection', { name: 'work', deleteRuleIds: [id] });
  assert.deepEqual(deleted.data, { deleted: 'Work', deletedRules: [{ id, name: 'Signup' }] });
  assert.deepEqual(await getDefaultRuleMappings(), []);

  // The archived rule outlives its collection and returns to Default.
  const listed = await call('list_rules', { collection: 'Default', includeArchived: true });
  assert.deepEqual(listed.data.rules.map((rule) => rule.id), [archived.id]);
  const restored = await call('update_rule', { id: archived.id, archived: false });
  assert.equal(restored.data.rule.collection, 'Default');
  assert.equal((await getRules())[0].collectionId, undefined);
});

test('delete_rules deletes nothing when an ID is unknown', async () => {
  const { id } = (await call('create_rule', SIGNUP)).data.rule;
  assert.equal((await call('delete_rules', { ids: [id, 'nope'] })).isError, true);
  assert.equal((await getRules()).length, 1);
  assert.deepEqual((await call('delete_rules', { ids: [id] })).data, { deleted: [{ id, name: 'Signup' }] });
  assert.deepEqual(await getRules(), []);
});

test('images are listed without contents, and imported rules show the value they fill', async () => {
  const image = { id: 'img', name: 'a.png', mimeType: 'image/png', size: 3 };
  await saveImageDirect({ ...image, dataUrl: 'data:image/png;base64,AAAA', createdAt: 1 });
  assert.deepEqual((await call('list_images')).data, { images: [image] });
  const field = { selector: 'f', matchType: 'id', valueType: 'image', imageId: 'img' };
  assert.equal((await call('create_rule', { ...SIGNUP, fields: [field] })).isError, false);

  const imported: FillRule = {
    ...createEmptyRule(),
    fields: [{ id: '1', selector: 't', matchType: 'id', valueType: 'title', value: '{{title:5,}}!' }],
  };
  await saveRules([imported]);
  assert.deepEqual((await call('get_rule', { id: imported.id })).data.rule.fields, [
    { selector: 't', matchType: 'id', valueType: 'template', value: '{{title:5,}}!' },
  ]);
});
