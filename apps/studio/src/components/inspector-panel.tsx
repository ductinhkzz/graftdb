import { useState } from 'react';
import {
  AlertTriangle,
  Eye,
  GitBranch,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  EdgeId,
  EdgeOverride,
  GraftConfig,
  OnUnbreakableCyclePolicy,
  PiiFinding,
  PiiRule,
  PiiTransformerId,
  SchemaPlan,
  StudioDisplayCell,
  StudioPreviewResponse,
  TableMeta,
  TargetRule,
} from '@ghost-alpha/graftdb-contracts';
import { cn } from 'cn';
import { NumericInput } from '@/components/numeric-input';
import { ToneBadge } from '@/components/tone-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const PII_TRANSFORMERS: readonly PiiTransformerId[] = [
  'email',
  'first_name',
  'last_name',
  'full_name',
  'phone',
  'street_address',
  'city',
  'postal_code',
  'ip_address',
  'uuid',
  'credit_card',
  'date_shift',
  'number_jitter',
  'redact',
  'constant',
  'json_mask',
  'nullify',
  'preserve',
];

const DEFAULT_CAPS = {
  maxRowsPerTable: 50_000,
  maxTotalRows: 250_000,
  maxDepth: 6,
  defaultChildLimit: 25,
};

function formatDisplayCell(value: StudioDisplayCell): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export interface InspectorPanelProps {
  readonly selectedTable: TableMeta | null;
  readonly config: GraftConfig;
  readonly plan: SchemaPlan;
  readonly piiFindings: readonly PiiFinding[];
  readonly preview: StudioPreviewResponse | null;
  readonly isPreviewLoading: boolean;
  readonly previewError: string | null;
  readonly onUpdateConfig: (updater: (prev: GraftConfig) => GraftConfig) => void;
  readonly onRunPreview: (table: TableMeta) => void;
}

export function InspectorPanel({
  selectedTable,
  config,
  plan,
  piiFindings,
  preview,
  isPreviewLoading,
  previewError,
  onUpdateConfig,
  onRunPreview,
}: InspectorPanelProps) {
  const [activeTab, setActiveTab] = useState('table');

  const caps = config.caps ?? DEFAULT_CAPS;
  const targets = config.targets;
  const edgeOverrides = config.edges ?? [];
  const piiRules = config.pii ?? [];

  const matchedTarget: TargetRule | undefined =
    selectedTable !== null
      ? targets.find((t) => t.table === selectedTable.id || t.table === selectedTable.name)
      : undefined;

  const piiFindingsForTable =
    selectedTable !== null ? piiFindings.filter((f) => f.table === selectedTable.id) : [];
  const findingByCol = new Map(piiFindingsForTable.map((f) => [f.column, f]));

  const ruleByCol = new Map<string, PiiRule>();
  if (selectedTable !== null) {
    for (const rule of piiRules) {
      if (rule.table === selectedTable.id || rule.table === selectedTable.name) {
        ruleByCol.set(rule.column, rule);
      }
    }
  }

  const updateTarget = (table: TableMeta, next: TargetRule | null): void => {
    onUpdateConfig((prev) => {
      const remaining = prev.targets.filter((t) => t.table !== table.id && t.table !== table.name);
      if (next === null) {
        if (remaining.length === 0) {
          return prev;
        }
        return { ...prev, targets: remaining };
      }
      return { ...prev, targets: [...remaining, next] };
    });
  };

  const updateEdgeOverride = (edgeId: EdgeId, nextAction: 'include' | 'nullify'): void => {
    onUpdateConfig((prev) => {
      const existing = prev.edges ?? [];
      const found = existing.find((e) => e.edgeId === edgeId);
      const updated: EdgeOverride =
        found !== undefined && found.childLimit !== undefined
          ? { edgeId, action: nextAction, childLimit: found.childLimit }
          : { edgeId, action: nextAction };
      const nextEdges = [...existing.filter((e) => e.edgeId !== edgeId), updated];
      return { ...prev, edges: nextEdges };
    });
  };

  const updateEdgeChildLimit = (edgeId: EdgeId, nextLimit: number | undefined): void => {
    onUpdateConfig((prev) => {
      const existing = prev.edges ?? [];
      const current = existing.find((e) => e.edgeId === edgeId);
      const action = current?.action ?? 'include';
      const nextItem: EdgeOverride =
        nextLimit !== undefined ? { edgeId, action, childLimit: nextLimit } : { edgeId, action };
      return { ...prev, edges: [...existing.filter((e) => e.edgeId !== edgeId), nextItem] };
    });
  };

  const updatePiiRule = (table: TableMeta, column: string, transformer: string): void => {
    onUpdateConfig((prev) => {
      const existing = prev.pii ?? [];
      const remaining = existing.filter(
        (r) => !((r.table === table.id || r.table === table.name) && r.column === column),
      );
      if (transformer === 'auto') {
        return { ...prev, pii: remaining };
      }
      return {
        ...prev,
        pii: [
          ...remaining,
          { table: table.id, column, transformer: transformer as PiiTransformerId },
        ],
      };
    });
  };

  const updateCap = (key: keyof typeof DEFAULT_CAPS, nextValue: number | undefined): void => {
    if (nextValue === undefined) return;
    onUpdateConfig((prev) => ({
      ...prev,
      caps: {
        ...(prev.caps ?? DEFAULT_CAPS),
        [key]: nextValue,
      },
    }));
  };

  return (
    <aside className="flex h-full w-full shrink-0 flex-col border-l bg-card lg:w-[440px]">
      <div className="border-b px-3.5 py-2.5">
        {selectedTable !== null ? (
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-xs font-semibold">{selectedTable.name}</h2>
              <p className="truncate text-[10px] font-mono text-muted-foreground">
                {selectedTable.id} · {selectedTable.columns.length} columns
              </p>
            </div>
            {matchedTarget !== undefined && (
              <ToneBadge tone="emerald">
                {matchedTarget.mode === 'full' ? 'Full target' : `Sample ${matchedTarget.limit}`}
              </ToneBadge>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Select a table node to inspect rules.</p>
        )}
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(String(value))}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="border-b px-3.5 py-1.5">
          <TabsList className="w-full">
            <TabsTrigger value="table">
              <Layers />
              Table
            </TabsTrigger>
            <TabsTrigger value="pii">
              <ShieldAlert />
              PII &amp; Preview
            </TabsTrigger>
            <TabsTrigger value="plan">
              <SlidersHorizontal />
              Plan &amp; Caps
            </TabsTrigger>
          </TabsList>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="p-3.5">
            <TabsContent value="table" className="mt-0 flex flex-col gap-3">
              {selectedTable !== null ? (
                <>
                  <Card size="sm">
                    <CardHeader>
                      <CardTitle>Subset Target Rule</CardTitle>
                      <CardDescription>
                        Include this table as a seed root for dependency closure.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-3">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="target-toggle">Include as target root</Label>
                        <Switch
                          id="target-toggle"
                          checked={matchedTarget !== undefined}
                          disabled={matchedTarget !== undefined && targets.length === 1}
                          onCheckedChange={(checked) => {
                            if (checked) {
                              updateTarget(selectedTable, {
                                mode: 'sample',
                                table: selectedTable.id,
                                limit: 100,
                              });
                            } else {
                              updateTarget(selectedTable, null);
                            }
                          }}
                        />
                      </div>

                      {matchedTarget !== undefined && (
                        <div className="grid grid-cols-2 gap-2.5">
                          <div className="flex flex-col gap-1">
                            <Label>Mode</Label>
                            <Select
                              value={matchedTarget.mode}
                              onValueChange={(value) => {
                                if (value === null) return;
                                if (value === 'full') {
                                  updateTarget(selectedTable, {
                                    mode: 'full',
                                    table: selectedTable.id,
                                  });
                                } else {
                                  updateTarget(selectedTable, {
                                    mode: 'sample',
                                    table: selectedTable.id,
                                    limit:
                                      matchedTarget.mode === 'sample' ? matchedTarget.limit : 100,
                                  });
                                }
                              }}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="sample">sample</SelectItem>
                                <SelectItem value="full">full</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>

                          {matchedTarget.mode === 'sample' && (
                            <div className="flex flex-col gap-1">
                              <Label htmlFor="target-limit">Row limit</Label>
                              <NumericInput
                                id="target-limit"
                                value={matchedTarget.limit}
                                min={1}
                                max={500_000}
                                onCommit={(nextLimit) => {
                                  if (nextLimit !== undefined) {
                                    updateTarget(selectedTable, {
                                      ...matchedTarget,
                                      table: selectedTable.id,
                                      limit: nextLimit,
                                    });
                                  }
                                }}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  <Card size="sm">
                    <CardHeader>
                      <CardTitle>Columns ({selectedTable.columns.length})</CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-1">
                      {selectedTable.columns.map((col) => {
                        const finding = findingByCol.get(col.name);
                        return (
                          <div
                            key={col.name}
                            className="flex items-center justify-between gap-2 rounded-md border px-2 py-1"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              {col.isPrimaryKey && (
                                <KeyRound className="size-3 shrink-0 text-amber-500" />
                              )}
                              <span className="truncate font-mono text-[11px]">{col.name}</span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <span className="text-[10px] font-mono text-muted-foreground">
                                {col.normalizedType}
                              </span>
                              {col.nullable && (
                                <Badge variant="outline" className="h-4 px-1 py-0 text-[9px]">
                                  null
                                </Badge>
                              )}
                              {col.isUnique && (
                                <Badge variant="secondary" className="h-4 px-1 py-0 text-[9px]">
                                  uniq
                                </Badge>
                              )}
                              {finding !== undefined && (
                                <ToneBadge tone="sky" className="h-4 px-1 py-0 text-[9px]">
                                  {finding.category}
                                </ToneBadge>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </CardContent>
                  </Card>

                  <Card size="sm">
                    <CardHeader>
                      <CardTitle className="flex items-center gap-1.5">
                        <Link2 className="size-3.5" />
                        Outgoing Foreign Keys ({selectedTable.foreignKeys.length})
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2">
                      {selectedTable.foreignKeys.length === 0 ? (
                        <p className="text-xs text-muted-foreground">No outgoing foreign keys.</p>
                      ) : (
                        selectedTable.foreignKeys.map((fk) => {
                          const ov = edgeOverrides.find((e) => e.edgeId === fk.id);
                          const action = ov?.action ?? 'include';
                          // MATCH FULL composite FKs can only be nullified when all columns are nullable.
                          const canNullify =
                            fk.matchType === 'FULL' ? fk.allColumnsNullable : fk.anyColumnNullable;
                          return (
                            <div key={fk.id} className="flex flex-col gap-2 rounded-md border p-2">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono text-[10px]">
                                  {fk.fromColumns.join(', ')} → {fk.toTable}
                                </span>
                                {canNullify && (
                                  <Badge variant="outline" className="h-4 px-1 py-0 text-[9px]">
                                    nullable
                                  </Badge>
                                )}
                              </div>
                              <div className="grid grid-cols-2 gap-2">
                                <Select
                                  value={action}
                                  onValueChange={(val) => {
                                    if (val === null) return;
                                    updateEdgeOverride(
                                      fk.id,
                                      val === 'nullify' ? 'nullify' : 'include',
                                    );
                                  }}
                                >
                                  <SelectTrigger className="w-full">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="include">include</SelectItem>
                                    <SelectItem value="nullify" disabled={!canNullify}>
                                      nullify
                                    </SelectItem>
                                  </SelectContent>
                                </Select>
                                <NumericInput
                                  value={ov?.childLimit}
                                  min={0}
                                  max={10_000}
                                  placeholder="childLimit"
                                  allowEmpty
                                  onCommit={(nextLimit) => updateEdgeChildLimit(fk.id, nextLimit)}
                                />
                              </div>
                            </div>
                          );
                        })
                      )}
                    </CardContent>
                  </Card>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Click any table node on the canvas to configure targets and edges.
                </p>
              )}
            </TabsContent>

            <TabsContent value="pii" className="mt-0 flex flex-col gap-3">
              {selectedTable !== null ? (
                <>
                  <Card size="sm">
                    <CardHeader>
                      <CardTitle>Column PII Transformers</CardTitle>
                      <CardDescription>
                        Override deterministic HMAC-SHA256 anonymization rules for this table.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-1.5">
                      {selectedTable.columns.map((col) => {
                        const finding = findingByCol.get(col.name);
                        const explicit = ruleByCol.get(col.name);
                        const value = explicit?.transformer ?? 'auto';
                        return (
                          <div
                            key={col.name}
                            className="flex items-center justify-between gap-2 rounded-md border px-2 py-1"
                          >
                            <div className="flex min-w-0 flex-col">
                              <span className="truncate font-mono text-[11px]">{col.name}</span>
                              {finding !== undefined && (
                                <span className="text-[10px] text-sky-600 dark:text-sky-400">
                                  detected: {finding.category} ({finding.confidence})
                                </span>
                              )}
                            </div>
                            <div className="w-[145px] shrink-0">
                              <Select
                                value={value}
                                onValueChange={(next) => {
                                  if (next === null) return;
                                  updatePiiRule(selectedTable, col.name, next);
                                }}
                              >
                                <SelectTrigger className="w-full">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="auto">
                                    {finding !== undefined
                                      ? `auto (${finding.category})`
                                      : 'auto (none)'}
                                  </SelectItem>
                                  {PII_TRANSFORMERS.map((id) => (
                                    <SelectItem key={id} value={id}>
                                      {id}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        );
                      })}
                    </CardContent>
                  </Card>

                  <Card size="sm">
                    <CardHeader>
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <CardTitle>Live Side-by-Side Preview</CardTitle>
                          <CardDescription>
                            Read-only sample (max 10 rows) with real deterministic output.
                          </CardDescription>
                        </div>
                        <Button
                          size="sm"
                          onClick={() => onRunPreview(selectedTable)}
                          disabled={isPreviewLoading}
                        >
                          {isPreviewLoading ? <Loader2 className="animate-spin" /> : <Eye />}
                          Preview
                        </Button>
                      </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2.5">
                      {previewError !== null && (
                        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                          {previewError}
                        </div>
                      )}

                      {preview !== null && preview.table === selectedTable.id && (
                        <>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="secondary">{preview.rows.length} rows</Badge>
                            <ToneBadge tone="sky">
                              {preview.anonymizedColumns.length} anonymized cols
                            </ToneBadge>
                            {preview.ephemeralPreviewKey && (
                              <ToneBadge tone="amber">ephemeral preview key</ToneBadge>
                            )}
                          </div>

                          {preview.warnings.length > 0 && (
                            <div className="flex flex-col gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-700 dark:text-amber-300">
                              {preview.warnings.map((w) => (
                                <span key={w} className="flex items-start gap-1.5">
                                  <AlertTriangle className="size-3 shrink-0 mt-0.5" />
                                  {w}
                                </span>
                              ))}
                            </div>
                          )}

                          {preview.rows.length === 0 ? (
                            <p className="text-xs text-muted-foreground">Table has no rows.</p>
                          ) : (
                            <div className="rounded-md border">
                              <Table>
                                <TableHeader>
                                  <TableRow>
                                    <TableHead>Column</TableHead>
                                    <TableHead>Raw</TableHead>
                                    <TableHead>Anonymized</TableHead>
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {preview.rows.flatMap((row, rowIdx) =>
                                    preview.columns
                                      .filter((col) =>
                                        preview.anonymizedColumns.length > 0
                                          ? preview.anonymizedColumns.includes(col)
                                          : true,
                                      )
                                      .map((col) => {
                                        const rawVal = row.raw[col] ?? null;
                                        const anonVal = row.anonymized[col] ?? null;
                                        const changed = rawVal !== anonVal;
                                        return (
                                          <TableRow key={`${rowIdx}-${col}`}>
                                            <TableCell className="font-mono text-[10px] text-muted-foreground">
                                              #{rowIdx + 1} {col}
                                            </TableCell>
                                            <TableCell
                                              className="max-w-[115px] truncate font-mono text-[10px]"
                                              title={formatDisplayCell(rawVal)}
                                            >
                                              {formatDisplayCell(rawVal)}
                                            </TableCell>
                                            <TableCell
                                              className={cn(
                                                'max-w-[130px] truncate font-mono text-[10px]',
                                                changed &&
                                                  'text-emerald-600 dark:text-emerald-400 font-medium',
                                              )}
                                              title={formatDisplayCell(anonVal)}
                                            >
                                              {formatDisplayCell(anonVal)}
                                            </TableCell>
                                          </TableRow>
                                        );
                                      }),
                                  )}
                                </TableBody>
                              </Table>
                            </div>
                          )}
                        </>
                      )}
                    </CardContent>
                  </Card>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Select a table to edit PII rules and run a live preview.
                </p>
              )}
            </TabsContent>

            <TabsContent value="plan" className="mt-0 flex flex-col gap-3">
              <Card size="sm">
                <CardHeader>
                  <CardTitle>Global Caps &amp; Cycle Policy</CardTitle>
                  <CardDescription>
                    Hard bounds protecting local exports from runaway closure.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2.5">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="cap-per-table">maxRowsPerTable</Label>
                      <NumericInput
                        id="cap-per-table"
                        value={caps.maxRowsPerTable}
                        min={1}
                        max={5_000_000}
                        onCommit={(val) => updateCap('maxRowsPerTable', val)}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="cap-total">maxTotalRows</Label>
                      <NumericInput
                        id="cap-total"
                        value={caps.maxTotalRows}
                        min={1}
                        max={20_000_000}
                        onCommit={(val) => updateCap('maxTotalRows', val)}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="cap-depth">maxDepth</Label>
                      <NumericInput
                        id="cap-depth"
                        value={caps.maxDepth}
                        min={0}
                        max={32}
                        onCommit={(val) => updateCap('maxDepth', val)}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="cap-child">defaultChildLimit</Label>
                      <NumericInput
                        id="cap-child"
                        value={caps.defaultChildLimit}
                        min={0}
                        max={10_000}
                        onCommit={(val) => updateCap('defaultChildLimit', val)}
                      />
                    </div>
                  </div>

                  <Separator />

                  <div className="flex flex-col gap-1">
                    <Label>onUnbreakableCycle</Label>
                    <Select
                      value={config.onUnbreakableCycle}
                      onValueChange={(value) => {
                        if (value === null) return;
                        onUpdateConfig((prev) => ({
                          ...prev,
                          onUnbreakableCycle: value as OnUnbreakableCyclePolicy,
                        }));
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="error">error</SelectItem>
                        <SelectItem value="defer-constraints">defer-constraints</SelectItem>
                        <SelectItem value="disable-fk-checks">disable-fk-checks</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <CardTitle>Canonical Insertion Order</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-1">
                  {plan.insertionOrder.map((tableId, idx) => (
                    <Badge key={tableId} variant="secondary" className="font-mono text-[10px]">
                      {idx + 1}. {tableId}
                    </Badge>
                  ))}
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <CardTitle className="flex items-center gap-1.5">
                    <GitBranch className="size-3.5" />
                    Deferred Phase 2 Edges ({plan.deferredEdges.length})
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-1.5">
                  {plan.deferredEdges.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No deferred edges required.</p>
                  ) : (
                    plan.deferredEdges.map((edge) => (
                      <div
                        key={edge.edgeId}
                        className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 font-mono text-[10px]"
                      >
                        {edge.fromTable} ({edge.nullableColumnsToDefer.join(', ')}) → {edge.toTable}
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <CardTitle>
                    DSU FK Equivalence Classes ({plan.equivalenceClasses.length})
                  </CardTitle>
                  <CardDescription>
                    Linked columns sharing a single deterministic HMAC subkey.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-1.5">
                  {plan.equivalenceClasses.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No equivalence classes.</p>
                  ) : (
                    plan.equivalenceClasses.map((eq) => (
                      <div
                        key={eq.canonicalDomainKey}
                        className="rounded-md border px-2 py-1 text-[10px]"
                      >
                        <div className="font-mono font-medium">{eq.canonicalDomainKey}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {eq.members.join(' ↔ ')}
                        </div>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          </div>
        </ScrollArea>
      </Tabs>
    </aside>
  );
}
