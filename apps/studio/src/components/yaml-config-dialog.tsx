import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Loader2, Save } from 'lucide-react';
import { stringify } from 'yaml';
import type { GraftConfig } from '@ghost-alpha/graftdb-contracts';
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
import { ScrollArea } from '@/components/ui/scroll-area';
import { saveConfig } from '@/lib/api';

export interface YamlConfigDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly config: GraftConfig;
  readonly canSaveConfig: boolean;
  readonly configFileName: string | null;
  readonly onSaved: (fileName: string) => void;
}

export function YamlConfigDialog({
  open,
  onOpenChange,
  config,
  canSaveConfig,
  configFileName,
  onSaved,
}: YamlConfigDialogProps) {
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const yamlText = useMemo(() => stringify(config), [config]);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(yamlText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      setError('Clipboard access was denied by the browser.');
    }
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await saveConfig(config);
      setSavedNotice(`Saved atomically to ${res.fileName}.`);
      onSaved(res.fileName);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            graftdb.yaml Configuration
            {canSaveConfig ? (
              <ToneBadge tone="emerald">{configFileName ?? 'writable'}</ToneBadge>
            ) : (
              <Badge variant="outline">read-only</Badge>
            )}
          </DialogTitle>
          <DialogDescription>
            Contains environment variable references only — zero inline credentials or database
            URIs.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[420px] rounded-md border bg-muted/40">
          <pre className="p-3.5 font-mono text-[11px] leading-relaxed">{yamlText}</pre>
        </ScrollArea>

        {error !== null && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
            {error}
          </div>
        )}
        {savedNotice !== null && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-xs text-emerald-700 dark:text-emerald-300">
            {savedNotice}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => void handleCopy()}>
            {copied ? <Check /> : <Copy />}
            {copied ? 'Copied' : 'Copy YAML'}
          </Button>
          {canSaveConfig && (
            <Button size="sm" onClick={() => void handleSave()} disabled={saving}>
              {saving ? <Loader2 className="animate-spin" /> : <Save />}
              Save to {configFileName ?? 'graftdb.yaml'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
