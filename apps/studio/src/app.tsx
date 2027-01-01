import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, LockKeyhole, ShieldAlert } from 'lucide-react';
import type {
  DialectKind,
  GraftConfig,
  StudioPreviewResponse,
  StudioSchemaResponse,
  TableId,
  TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { DemoBanner } from '@/components/demo-banner';
import { HeaderBar } from '@/components/header-bar';
import { ImportSchemaDialog } from '@/components/import-schema-dialog';
import { InspectorPanel } from '@/components/inspector-panel';
import { PullRunnerDialog } from '@/components/pull-runner-dialog';
import { SchemaCanvas } from '@/components/schema-canvas';
import { YamlConfigDialog } from '@/components/yaml-config-dialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  IS_DEMO_MODE,
  bootstrapSessionToken,
  establishCookieSession,
  fetchPreview,
  fetchSchema,
  getDemoDialect,
  setDemoDialect,
} from '@/lib/api';
import { buildGraphLayout } from '@/lib/graph-layout';
import type { ImportedSchemaResult } from '@/lib/schema-importer';

export function App() {
  const [hasFragmentToken] = useState(() => bootstrapSessionToken() !== null);
  const [sessionMissing, setSessionMissing] = useState(false);
  const [demoDialect, setDemoDialectState] = useState<DialectKind>(() => getDemoDialect());
  const [isDark, setIsDark] = useState(true);
  const [data, setData] = useState<StudioSchemaResponse | null>(null);
  const [config, setConfig] = useState<GraftConfig | null>(null);
  const [selectedTableId, setSelectedTableId] = useState<TableId | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [preview, setPreview] = useState<StudioPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [yamlOpen, setYamlOpen] = useState(false);
  const [pullOpen, setPullOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [hasCustomSchema, setHasCustomSchema] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  const loadSchema = useCallback(async (refresh: boolean): Promise<void> => {
    if (refresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const response = await fetchSchema(refresh);
      setData(response);
      setConfig(response.config);
      let nextSelected: TableMeta | undefined;
      setSelectedTableId((current) => {
        if (current !== null) {
          const existing = response.schema.tables.find((t) => t.id === current);
          if (existing !== undefined) {
            nextSelected = existing;
            return existing.id;
          }
        }
        if (IS_DEMO_MODE) {
          const usersTable = response.schema.tables.find((t) => t.name === 'users');
          if (usersTable !== undefined) {
            nextSelected = usersTable;
            return usersTable.id;
          }
        }
        nextSelected = response.schema.tables[0];
        return nextSelected?.id ?? null;
      });
      if (IS_DEMO_MODE && nextSelected !== undefined) {
        try {
          const previewRes = await fetchPreview({
            table: nextSelected.id,
            limit: 10,
            piiRules: response.config.pii ?? [],
            autoAnonymize: true,
          });
          setPreview(previewRes);
          setPreviewError(null);
        } catch (previewErr) {
          setPreviewError(previewErr instanceof Error ? previewErr.message : String(previewErr));
        }
      }
    } catch (err) {
      if (!IS_DEMO_MODE && err instanceof Error && 'status' in err && err.status === 401) {
        setSessionMissing(true);
      } else {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      if (hasFragmentToken && !IS_DEMO_MODE) {
        await establishCookieSession();
      }
      await loadSchema(false);
    })();
  }, [hasFragmentToken, loadSchema]);

  const selectedTable: TableMeta | null = useMemo(() => {
    if (data === null || selectedTableId === null) return null;
    return data.schema.tables.find((t) => t.id === selectedTableId) ?? null;
  }, [data, selectedTableId]);

  const layout = useMemo(() => {
    if (data === null || config === null) {
      return { nodes: [], edges: [] };
    }
    return buildGraphLayout(
      data.schema,
      data.plan,
      data.piiFindings,
      config.targets,
      config.edges ?? [],
      selectedTableId,
    );
  }, [data, config, selectedTableId]);

  const cyclicSccCount = useMemo(() => {
    if (data === null) return 0;
    return data.plan.sccs.filter((s) => s.isCyclic).length;
  }, [data]);

  const handleRunPreview = useCallback(
    async (table: TableMeta): Promise<void> => {
      if (config === null) return;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await fetchPreview({
          table: table.id,
          limit: 10,
          piiRules: config.pii ?? [],
          autoAnonymize: true,
        });
        setPreview(res);
      } catch (err) {
        setPreviewError(err instanceof Error ? err.message : String(err));
      } finally {
        setPreviewLoading(false);
      }
    },
    [config],
  );

  const handleChangeDemoDialect = useCallback(
    (next: DialectKind): void => {
      if (next === demoDialect) return;
      setDemoDialect(next);
      setDemoDialectState(next);
      setSelectedTableId(null);
      setPreview(null);
      setPreviewError(null);
      void loadSchema(true);
    },
    [demoDialect, loadSchema],
  );

  const handleImportCustomSchema = useCallback(
    async (imported: ImportedSchemaResult) => {
      const { setCustomDemoSchema } = await import('@/lib/demo-client');
      setCustomDemoSchema(imported);
      setHasCustomSchema(true);
      setSelectedTableId(imported.response.schema.tables[0]?.id ?? null);
      setPreview(null);
      setPreviewError(null);
      await loadSchema(true);
    },
    [loadSchema],
  );

  const handleResetDemoSchema = useCallback(async () => {
    const { setCustomDemoSchema } = await import('@/lib/demo-client');
    setCustomDemoSchema(null);
    setHasCustomSchema(false);
    setSelectedTableId(null);
    setPreview(null);
    setPreviewError(null);
    await loadSchema(true);
  }, [loadSchema]);

  if (sessionMissing) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border bg-card p-6 text-center shadow-sm">
          <LockKeyhole className="size-8 text-amber-500" />
          <h1 className="text-base font-semibold">Session Token Missing</h1>
          <p className="text-xs text-muted-foreground">
            Open the exact URL printed by <code className="font-mono">graftdb studio</code>{' '}
            including the <code className="font-mono">#token=...</code> fragment. The token is
            exchanged into an HttpOnly SameSite=Strict session cookie for browser reloads.
          </p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Introspecting schema...
        </div>
      </div>
    );
  }

  if (loadError !== null || data === null || config === null) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6">
        <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center shadow-sm">
          <ShieldAlert className="size-8 text-destructive" />
          <h1 className="text-base font-semibold">Failed to load Studio</h1>
          <p className="text-xs text-muted-foreground">{loadError ?? 'Unknown error'}</p>
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider delay={200}>
      <div className="flex h-full flex-col bg-background text-foreground">
        <HeaderBar
          dialect={data.dialect}
          tableCount={data.schema.tables.length}
          cyclicSccCount={cyclicSccCount}
          deferredEdgeCount={data.plan.deferredEdges.length}
          piiCount={data.piiFindings.length}
          hasSecretEnv={data.hasSecretEnv}
          secretEnvName={data.secretEnvName}
          canSaveConfig={data.canSaveConfig}
          isRefreshing={refreshing}
          isDark={isDark}
          onToggleTheme={() => setIsDark((prev) => !prev)}
          onRefresh={() => void loadSchema(true)}
          onOpenYaml={() => setYamlOpen(true)}
          onOpenPull={() => setPullOpen(true)}
        />

        {IS_DEMO_MODE && (
          <DemoBanner
            dialect={demoDialect}
            onChangeDialect={handleChangeDemoDialect}
            onOpenImportSchema={() => setImportOpen(true)}
            hasCustomSchema={hasCustomSchema}
          />
        )}

        <main className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <SchemaCanvas
            layout={layout}
            isDark={isDark}
            onSelectTable={(tableId) => {
              setSelectedTableId(tableId);
              setPreviewError(null);
            }}
          />
          <InspectorPanel
            selectedTable={selectedTable}
            config={config}
            plan={data.plan}
            piiFindings={data.piiFindings}
            preview={preview}
            isPreviewLoading={previewLoading}
            previewError={previewError}
            onUpdateConfig={(updater) =>
              setConfig((prev) => (prev === null ? prev : updater(prev)))
            }
            onRunPreview={(table) => void handleRunPreview(table)}
          />
        </main>

        <YamlConfigDialog
          open={yamlOpen}
          onOpenChange={setYamlOpen}
          config={config}
          canSaveConfig={data.canSaveConfig}
          configFileName={data.configFileName}
          onSaved={() => void loadSchema(true)}
        />

        {IS_DEMO_MODE && (
          <ImportSchemaDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            dialect={demoDialect}
            hasCustomSchema={hasCustomSchema}
            onImport={(res) => void handleImportCustomSchema(res)}
            onReset={() => void handleResetDemoSchema()}
          />
        )}

        <PullRunnerDialog
          open={pullOpen}
          onOpenChange={setPullOpen}
          dialect={data.dialect}
          config={config}
          hasSecretEnv={data.hasSecretEnv}
          secretEnvName={data.secretEnvName}
        />
      </div>
    </TooltipProvider>
  );
}
