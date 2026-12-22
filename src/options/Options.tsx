import {
  useEffect,
  useState,
  useRef,
  useCallback,
} from 'react';
import {
  Bot,
  Plus,
  FileText,
  Download,
  Upload,
  Menu,
  Zap,
  HardDrive,
} from 'lucide-react';
import type {
  FillRule,
  DefaultRuleMapping,
  Collection,
} from '@/shared/types';
import {
  SIDEBAR_PREFERENCE_KEY,
  DEFAULT_COLLECTION_ID,
} from '@/shared/config';
import type { RuleVersionChange } from '@/storage/rules';
import {
  getActiveRules,
  getArchivedRules,
  addRule,
  updateRule,
  archiveRule,
  restoreRule,
  permanentlyDeleteRule,
  createEmptyRule,
  resetIncrement,
  exportRulesToJson,
  exportSingleRuleToJson,
  importRulesFromJson,
  ImportValidationError,
  toggleRule,
  generateId,
  getDefaultRuleMappings,
  setDefaultRuleForUrl,
  removeDefaultRuleForUrl,
  getCollections,
  getRulesForCollection, getRule,
  reorderRules,
  moveRuleToCollection,
  subscribeToRuleStorage,
} from '@/storage/rules';
import { Routes, Route, useRoute, useNavigate } from '@/lib/hash-router';
import {
  Button,
  Card,
} from '@/components';
import RuleForm from './components/RuleForm';
import RuleList from './components/RuleList';
import SyntaxHelp from './components/SyntaxHelp';
import ArchivedRulesSidebar from './components/ArchivedRulesSidebar';
import CollectionSidebar from './components/CollectionSidebar';
import FabConfig from './components/FabConfig';
import ImageStorageConfig from './components/ImageStorageConfig';
import AgentConfig from './components/AgentConfig';

function OptionsContent() {
  const navigate = useNavigate();
  const { route } = useRoute();
  const [allRules, setAllRules] = useState<FillRule[]>([]);
  const [rules, setRules] = useState<FillRule[]>([]);
  const [archivedRules, setArchivedRules] = useState<FillRule[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [isCollectionSidebarOpen, setIsCollectionSidebarOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<FillRule | null>(null);
  const [loadingRule, setLoadingRule] = useState(false);
  const [showSyntaxHelp, setShowSyntaxHelp] = useState(false);
  const [isArchivedSidebarOpen, setIsArchivedSidebarOpen] = useState(false);
  const [defaultMappings, setDefaultMappings] = useState<DefaultRuleMapping[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // updatedAt of the saved rule that the open editor started from
  const editedVersionRef = useRef<number | undefined>(undefined);

  // Derive selectedCollectionId from route (available on list, create, edit views)
  const selectedCollectionId = 'collectionId' in route ? (route.collectionId ?? null) : null;

  useEffect(() => {
    loadRules();
    loadCollections();
    loadDefaultMappings();
    loadSidebarPreference();

    // Rules can also change outside this page, such as through an MCP agent
    return subscribeToRuleStorage(() => {
      loadRules();
      loadCollections();
      loadDefaultMappings();
    });
  }, []);

  async function loadSidebarPreference() {
    const result = await chrome.storage.local.get(SIDEBAR_PREFERENCE_KEY);
    if (typeof result[SIDEBAR_PREFERENCE_KEY] === 'boolean') {
      setIsCollectionSidebarOpen(result[SIDEBAR_PREFERENCE_KEY]);
    }
  }

  async function handleToggleCollectionSidebar() {
    const newState = !isCollectionSidebarOpen;
    setIsCollectionSidebarOpen(newState);
    await chrome.storage.local.set({ [SIDEBAR_PREFERENCE_KEY]: newState });
  }

  function getCollectionName(): string {
    if (selectedCollectionId === null) {
      return 'All Rules';
    }
    if (selectedCollectionId === DEFAULT_COLLECTION_ID) {
      return 'Default';
    }
    const collection = collections.find(c => c.id === selectedCollectionId);
    return collection?.name || 'Unknown';
  }

  useEffect(() => {
    filterRulesByCollection();
  }, [allRules, selectedCollectionId]);

  async function loadRules() {
    const activeRules = await getActiveRules();
    const archived = await getArchivedRules();
    setAllRules(activeRules);
    setArchivedRules(archived);
  }

  async function loadCollections() {
    const cols = await getCollections();
    setCollections(cols);
  }

  async function filterRulesByCollection() {
    if (selectedCollectionId === null) {
      // "All Rules" - show all active rules
      setRules(allRules);
    } else {
      // Filter by collection
      const filtered = await getRulesForCollection(selectedCollectionId);
      setRules(filtered.filter(r => !r.isArchived));
    }
  }

  async function loadDefaultMappings() {
    const mappings = await getDefaultRuleMappings();
    setDefaultMappings(mappings);
  }

  const loadRuleForEdit = useCallback(async (ruleId: string) => {
    setLoadingRule(true);
    try {
      const rule = await getRule(ruleId);
      if (rule) {
        editedVersionRef.current = rule.updatedAt;
        setEditingRule({ ...rule });
      } else {
        // Rule not found, redirect to list
        navigate('');
      }
    } catch (error) {
      console.error('Failed to load rule:', error);
      navigate('');
    } finally {
      setLoadingRule(false);
    }
  }, [navigate]);

  // Load rule when route changes to edit/{ruleId}
  useEffect(() => {
    if (route.view === 'edit') {
      loadRuleForEdit(route.ruleId);
    } else if (route.view === 'create') {
      setEditingRule(createEmptyRule());
    } else {
      setEditingRule(null);
    }
  }, [route, loadRuleForEdit]);

  async function handleSetDefault(rule: FillRule) {
    if (confirm(`Set "${rule.name}" as default for URL pattern: ${rule.urlPattern}?`)) {
      const isSet = await setDefaultRuleForUrl(rule.urlPattern, rule.id);
      if (!isSet) alert('This rule was changed or deleted in the meantime. The default was not changed.');
      await loadDefaultMappings();
    }
  }

  async function handleRemoveDefault(urlPattern: string) {
    if (confirm(`Remove default rule for URL pattern: ${urlPattern}?`)) {
      await removeDefaultRuleForUrl(urlPattern);
      await loadDefaultMappings();
    }
  }

  function handleCreate() {
    if (selectedCollectionId) {
      navigate(`collection/${selectedCollectionId}/create`);
    } else {
      navigate('create');
    }
  }

  function handleEdit(rule: FillRule) {
    if (selectedCollectionId) {
      navigate(`collection/${selectedCollectionId}/edit/${rule.id}`);
    } else {
      navigate(`edit/${rule.id}`);
    }
    if (isArchivedSidebarOpen) {
      setIsArchivedSidebarOpen(false);
    }
  }

  async function handleSave(rule: FillRule) {
    const isCreating = route.view === 'create';
    if (isCreating) {
      // Assign current collection to new rule (if not "All Rules" view)
      await addRule({ ...rule, collectionId: selectedCollectionId ?? undefined });
    } else {
      // An agent or another tab can have changed the rule while it was open here
      let result = await updateRule(rule, editedVersionRef.current);
      while (!result.saved) {
        const question = result.storedVersion === undefined
          ? 'This rule was deleted while you were editing it. Save it again?'
          : 'This rule changed while you were editing it. Replace those changes with yours?';
        if (!confirm(question)) return;
        result = await updateRule(rule, result.storedVersion);
      }
    }
    await loadRules();
    // Navigate back to the collection we came from
    if (selectedCollectionId) {
      navigate(`collection/${selectedCollectionId}`);
    } else {
      navigate('');
    }
  }

  function handleCancel() {
    // Navigate back to the collection we came from
    if (selectedCollectionId) {
      navigate(`collection/${selectedCollectionId}`);
    } else {
      navigate('');
    }
  }

  // Archiving or restoring the rule open in the editor keeps the draft current, unless it was already outdated
  function trackEditedVersion(id: string, change: RuleVersionChange | undefined) {
    if (change && id === editingRule?.id && change.from === editedVersionRef.current) {
      editedVersionRef.current = change.to;
    }
  }

  async function handleArchive(id: string) {
    trackEditedVersion(id, await archiveRule(id));
    await loadRules();
  }

  async function handleRestore(id: string) {
    trackEditedVersion(id, await restoreRule(id));
    await loadRules();
  }

  async function handlePermanentDelete(id: string) {
    if (confirm('Are you sure you want to permanently delete this rule? This action cannot be undone.')) {
      await permanentlyDeleteRule(id);
      await loadRules();
    }
  }

  function handleToggleArchivedSidebar() {
    setIsArchivedSidebarOpen(!isArchivedSidebarOpen);
    if (!isArchivedSidebarOpen) {
      setShowSyntaxHelp(false);
    }
  }

  function handleToggleSyntaxHelp() {
    setShowSyntaxHelp(!showSyntaxHelp);
    if (!showSyntaxHelp) {
      setIsArchivedSidebarOpen(false);
    }
  }

  async function handleResetIncrement(id: string) {
    await resetIncrement(id);
    await loadRules();
  }

  async function handleToggle(id: string) {
    await toggleRule(id);
    await loadRules();
  }

  async function handleDuplicate(rule: FillRule) {
    const now = Date.now();
    const duplicatedRule: FillRule = {
      ...rule,
      id: generateId(),
      name: `${rule.name} (Copy)`,
      fields: rule.fields.map((f) => ({ ...f, id: generateId() })),
      incrementCounter: 1,
      createdAt: now,
      updatedAt: now,
    };
    await addRule(duplicatedRule);
    await loadRules();
  }

  async function handleReorder(ruleIds: string[]) {
    await reorderRules(ruleIds);
    await loadRules();
  }

  async function handleMoveToCollection(ruleId: string, collectionId: string | null) {
    await moveRuleToCollection(ruleId, collectionId);
    await loadRules();
  }

  async function handleExport() {
    try {
      const jsonString = await exportRulesToJson();
      const blob = new Blob([jsonString], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const date = new Date().toISOString().split('T')[0];
      a.download = `slime-rules-${date}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      alert(`Failed to export rules: ${error}`);
    }
  }

  function handleExportSingle(rule: FillRule) {
    try {
      const jsonString = exportSingleRuleToJson(rule);
      const blob = new Blob([jsonString], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      // Sanitize rule name for filename
      const sanitizedName = rule.name.replace(/[^a-z0-9]/gi, '-').toLowerCase() || 'rule';
      const date = new Date().toISOString().split('T')[0];
      a.download = `slime-rule-${sanitizedName}-${date}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      alert(`Failed to export rule: ${error}`);
    }
  }

  function handleImportClick() {
    fileInputRef.current?.click();
  }

  async function handleImportFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const count = await importRulesFromJson(text);
      await loadRules();
      alert(`Successfully imported ${count} rule(s)`);
    } catch (error) {
      if (error instanceof ImportValidationError) {
        alert(`Import failed:\n${error.message}`);
      } else {
        alert(`Failed to import rules: ${error}`);
      }
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }

  const listView = (
    <>
      <div className="flex flex-wrap gap-2 items-center justify-between mb-6">
        <h2 className="text-xl font-semibold text-zinc-200">{getCollectionName()}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => navigate('action-button')}>
            <Zap className="w-4 h-4" />
            Action Button
          </Button>
          <Button variant="secondary" onClick={() => navigate('image-storage')}>
            <HardDrive className="w-4 h-4" />
            Image Storage
          </Button>
          <Button variant="secondary" onClick={() => navigate('agents')}>
            <Bot className="w-4 h-4" />
            Agents
          </Button>
          <Button variant="secondary" onClick={handleExport}>
            <Upload className="w-4 h-4" />
            Export
          </Button>
          <Button variant="secondary" onClick={handleImportClick}>
            <Download className="w-4 h-4" />
            Import
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
          <Button onClick={handleCreate}>
            <Plus className="w-5 h-5" />
            New Rule
          </Button>
        </div>
      </div>

      {rules.length === 0 ? (
        <Card className="items-center text-center py-16">
          <div className="w-16 h-16 mx-auto rounded-full bg-zinc-800 flex items-center justify-center">
            <FileText className="w-8 h-8 text-zinc-500" />
          </div>
          <h3 className="text-lg font-medium text-zinc-300">No rules yet</h3>
          <p className="text-zinc-500 -mt-2">Create your first rule to start auto-filling forms</p>
          <Button onClick={handleCreate}>Create Rule</Button>
        </Card>
      ) : (
        <RuleList
          rules={rules}
          collections={collections}
          onEdit={handleEdit}
          onArchive={handleArchive}
          onResetIncrement={handleResetIncrement}
          onDuplicate={handleDuplicate}
          onToggle={handleToggle}
          onExport={handleExportSingle}
          onReorder={handleReorder}
          onMoveToCollection={handleMoveToCollection}
          defaultMappings={defaultMappings}
          onSetDefault={handleSetDefault}
          onRemoveDefault={handleRemoveDefault}
        />
      )}
    </>
  );

  const createView =
    editingRule ? (
      <RuleForm
        rule={editingRule}
        onSave={handleSave}
        onCancel={handleCancel}
        isNew={true}
        isHelpOpen={showSyntaxHelp}
        isArchivedSidebarOpen={isArchivedSidebarOpen}
        onArchive={handleArchive}
        onRestore={handleRestore}
        onPermanentDelete={handlePermanentDelete}
      />
    ) : null;

  const editView =
    loadingRule ? (
      <div className="flex items-center justify-center py-16">
        <div className="w-8 h-8 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin" />
      </div>
    ) : editingRule ? (
      <RuleForm
        rule={editingRule}
        onSave={handleSave}
        onCancel={handleCancel}
        isNew={false}
        isHelpOpen={showSyntaxHelp}
        isArchivedSidebarOpen={isArchivedSidebarOpen}
        onArchive={handleArchive}
        onRestore={handleRestore}
        onPermanentDelete={handlePermanentDelete}
      />
    ) : null;

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <CollectionSidebar
        collections={collections}
        rules={allRules}
        selectedCollectionId={selectedCollectionId}
        onSelectCollection={(id) => {
          if (id === null) {
            navigate('');
          } else {
            navigate(`collection/${id}`);
          }
        }}
        onCollectionsChange={loadCollections}
        onRulesChange={loadRules}
        isOpen={isCollectionSidebarOpen}
        onToggle={handleToggleCollectionSidebar}
      />
      <div className="max-w-4xl mx-auto px-6 pt-10 pb-[200px]">
        <header className="mb-10">
          <div className="flex items-start justify-between">
            <h1 className="text-3xl font-bold tracking-tight text-emerald-400">Slime</h1>
            {!isArchivedSidebarOpen && (
              <Button
                variant="secondary"
                size="icon"
                onClick={handleToggleArchivedSidebar}
                title="Show Archived Rules"
                className="rounded px-3"
              >
                <Menu className="w-5 h-5 text-zinc-300" />
              </Button>
            )}
          </div>
          <p className="text-zinc-400 mt-2">Manage your form filling rules and field mappings</p>
        </header>

        <Route
          path="image-storage"
          element={<ImageStorageConfig onBack={() => navigate('')} />}
        />
        <Route
          path="action-button"
          element={<FabConfig onBack={() => navigate('')} />}
        />
        <Route
          path="agents"
          element={<AgentConfig onBack={() => navigate('')} />}
        />
        <Route path="create" element={createView} />
        <Route path="collection/:collectionId/create" element={createView} />
        <Route path="edit/:ruleId" element={editView} />
        <Route path="collection/:collectionId/edit/:ruleId" element={editView} />
        <Route path="" element={listView} />
        <Route path="collection/:collectionId" element={listView} />
      </div>

      <SyntaxHelp isOpen={showSyntaxHelp && !isArchivedSidebarOpen} onToggle={handleToggleSyntaxHelp} canOpen={!isArchivedSidebarOpen} />
      <ArchivedRulesSidebar
        isOpen={isArchivedSidebarOpen}
        onToggle={handleToggleArchivedSidebar}
        archivedRules={archivedRules}
        onRestore={handleRestore}
        onEdit={handleEdit}
        onPermanentDelete={handlePermanentDelete}
        onExport={handleExportSingle}
      />
    </div>
  );
}

export default function Options() {
  return (
    <Routes>
      <OptionsContent />
    </Routes>
  );
}
