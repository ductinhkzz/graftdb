import { useRef, useState } from 'react';
import { CheckCircle2, Loader2, Play, Square, XCircle } from 'lucide-react';
import type {
  DialectKind,
  GraftConfig,
  PullSummary,
  StudioJobEvent,
  StudioPullFormat,
} from '@ghost-alpha/graftdb-contracts';
import { ToneBadge } from '@/components/tone-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cancelPull, streamPull } from '@/lib/api';

function defaultOutputName(format: StudioPullFormat): string {
  switch (format) {
    case 'sql':
      return 'seed.sql';
    case 'jsonl':
      return 'seed-jsonl';
    case 'ts-seed':
      return 'seed-ts';
    case 'direct-sqlite':
      return 'dev-subset.sqlite';
  }
}

export interface PullRunnerDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly dialect: DialectKind;
  readonly config: GraftConfig;
  readonly hasSecretEnv: boolean;
  readonly secretEnvName: string;
}

export function PullRunnerDialog({
  open,
  onOpenChange,
  dialect,
  config,
  hasSecretEnv,
  secretEnvName,
}: PullRunnerDialogProps) {
  const [format, setFormat] = useState<StudioPullFormat>('sql');
  const [framework, setFramework] = useState<'prisma' | 'drizzle' | 'generic'>('generic');
  const [outputName, setOutputName] = useState<string>('seed.sql');
  const [includeDdl, setIncludeDdl] = useState(true);
  const [autoAnonymize, setAutoAnonymize] = useState(true);

  const [running, setRunning] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progressPct, setProgressPct] = useState(0);
  const [statusLabel, setStatusLabel] = useState<string>('Idle');
  const [summary, setSummary] = useState<PullSummary | null>(null);
  const [digest, setDigest] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);

  const abortRef = useRef<AbortController | null>(null);

  const handleFormatChange = (next: StudioPullFormat): void => {
    setFormat(next);
    setOutputName(defaultOutputName(next));
  };

  const handleEvent = (event: StudioJobEvent): void => {
    switch (event.type) {
      case 'started':
        setActiveJobId(event.jobId);
        setProgressPct(5);
        setStatusLabel(`Job started → ${event.outputName}`);
        break;
      case 'progress':
        switch (event.event.stage) {
          case 'introspect':
            setProgressPct(15);
            setStatusLabel(`Introspected ${event.event.tableCount} tables`);
            break;
          case 'plan':
            setProgressPct(25);
            setStatusLabel(
              `Planned (${event.event.deferredEdgeCount} deferred, ${event.event.anonymizedColumnCount} PII cols)`,
            );
            break;
          case 'closure':
            setProgressPct(50);
            setStatusLabel(`Closure: ${event.event.table} (${event.event.totalDiscovered} keys)`);
            break;
          case 'export': {
            const ratio =
              event.event.tableTotal > 0 ? event.event.rowsExported / event.event.tableTotal : 1;
            setProgressPct(Math.min(92, Math.round(55 + ratio * 35)));
            setStatusLabel(
              `Exporting ${event.event.table} (${event.event.rowsExported}/${event.event.tableTotal})`,
            );
            break;
          }
          case 'deferred-updates':
            setProgressPct(95);
            setStatusLabel(`Applied ${event.event.updatesApplied} deferred updates`);
            break;
          case 'complete':
            setProgressPct(100);
            setStatusLabel(`Complete (${event.event.totalRows} rows)`);
            break;
        }
        break;
      case 'complete':
        setProgressPct(100);
        setSummary(event.summary);
        setDigest(event.sha256 ?? null);
        setStatusLabel(`Completed in ${event.summary.durationMs} ms`);
        break;
      case 'cancelled':
        setCancelled(true);
        setStatusLabel('Cancelled');
        break;
      case 'error':
        setErrorMsg(`[${event.code}] ${event.message}`);
        setStatusLabel('Failed');
        break;
    }
  };

  const handleStart = async (): Promise<void> => {
    setRunning(true);
    setActiveJobId(null);
    setProgressPct(0);
    setStatusLabel('Connecting...');
    setSummary(null);
    setDigest(null);
    setErrorMsg(null);
    setCancelled(false);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamPull(
        {
          config,
          format,
          outputName,
          framework,
          includeDdl,
          autoAnonymize,
        },
        handleEvent,
        controller.signal,
      );
    } catch (err) {
      if (controller.signal.aborted) {
        setCancelled(true);
        setStatusLabel('Cancelled');
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setStatusLabel('Failed');
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      setActiveJobId(null);
    }
  };

  const handleCancel = async (): Promise<void> => {
    if (activeJobId !== null) {
      await cancelPull(activeJobId);
    }
    abortRef.current?.abort();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Run Deterministic Pull
            {hasSecretEnv ? (
              <ToneBadge tone="emerald">{secretEnvName} set</ToneBadge>
            ) : (
              <Badge variant="destructive">{secretEnvName} missing</Badge>
            )}
          </DialogTitle>
          <DialogDescription>
            Exports stay strictly inside the server&apos;s configured output directory.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <Label>Format</Label>
              <Select
                value={format}
                onValueChange={(v) => {
                  if (v === null) return;
                  handleFormatChange(v as StudioPullFormat);
                }}
                disabled={running}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sql">sql</SelectItem>
                  <SelectItem value="jsonl">jsonl</SelectItem>
                  <SelectItem value="ts-seed">ts-seed</SelectItem>
                  {dialect === 'sqlite' && (
                    <SelectItem value="direct-sqlite">direct-sqlite</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>

            {format === 'ts-seed' && (
              <div className="flex flex-col gap-1">
                <Label>Framework</Label>
                <Select
                  value={framework}
                  onValueChange={(v) => {
                    if (v === null) return;
                    setFramework(v as 'prisma' | 'drizzle' | 'generic');
                  }}
                  disabled={running}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="generic">generic</SelectItem>
                    <SelectItem value="prisma">prisma</SelectItem>
                    <SelectItem value="drizzle">drizzle</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="pull-output-name">Relative output path</Label>
            <Input
              id="pull-output-name"
              value={outputName}
              onChange={(e) => setOutputName(e.target.value)}
              disabled={running}
            />
          </div>

          <div className="flex items-center justify-between rounded-md border px-2.5 py-1.5">
            <Label htmlFor="pull-ddl">Include DDL (SQLite)</Label>
            <Switch
              id="pull-ddl"
              checked={includeDdl}
              onCheckedChange={setIncludeDdl}
              disabled={running}
            />
          </div>

          <div className="flex items-center justify-between rounded-md border px-2.5 py-1.5">
            <Label htmlFor="pull-auto-pii">Auto-anonymize detected PII</Label>
            <Switch
              id="pull-auto-pii"
              checked={autoAnonymize}
              onCheckedChange={setAutoAnonymize}
              disabled={running}
            />
          </div>

          <div className="flex flex-col gap-1.5 pt-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{statusLabel}</span>
              <span className="font-mono">{progressPct}%</span>
            </div>
            <Progress value={progressPct} />
          </div>

          {errorMsg !== null && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
              <XCircle className="size-3.5 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {cancelled && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
              Export cancelled cleanly.
            </div>
          )}

          {summary !== null && (
            <div className="flex flex-col gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="size-3.5" />
                Exported {summary.totalRows} rows across {summary.tableCount} tables
              </div>
              <div className="text-muted-foreground">
                Deferred updates: {summary.deferredUpdateCount} · Anonymized cols:{' '}
                {summary.anonymizedColumnCount} · Duration: {summary.durationMs} ms
              </div>
              {digest !== null && (
                <div className="truncate font-mono text-[10px] text-muted-foreground">
                  SHA-256: {digest}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          {running ? (
            <Button variant="destructive" size="sm" onClick={() => void handleCancel()}>
              <Square />
              Cancel Job
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => void handleStart()}
              disabled={!hasSecretEnv || outputName.trim().length === 0}
            >
              <Play />
              Start Export
            </Button>
          )}
          {running && <Loader2 className="size-4 animate-spin self-center text-muted-foreground" />}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
