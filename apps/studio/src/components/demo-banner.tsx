import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, FileCode2, Sparkles } from 'lucide-react';
import type { DialectKind } from '@ghost-alpha/graftdb-contracts';
import { ToneBadge } from '@/components/tone-badge';
import { Button } from '@/components/ui/button';

const DEMO_DIALECTS: readonly { readonly id: DialectKind; readonly label: string }[] = [
  { id: 'postgres', label: 'PostgreSQL' },
  { id: 'mysql', label: 'MySQL 8+' },
  { id: 'sqlite', label: 'SQLite' },
];

const CLI_COMMAND = 'npx @ghost-alpha/graftdb studio';

export interface DemoBannerProps {
  readonly dialect: DialectKind;
  readonly onChangeDialect: (dialect: DialectKind) => void;
  readonly onOpenImportSchema?: () => void;
  readonly hasCustomSchema?: boolean;
}

export function DemoBanner({
  dialect,
  onChangeDialect,
  onOpenImportSchema,
  hasCustomSchema = false,
}: DemoBannerProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const handleCopyCli = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(CLI_COMMAND);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be blocked in restricted browser contexts.
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/10 px-3.5 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <ToneBadge tone="emerald">
          <Sparkles className="size-3" />
          Interactive Demo
        </ToneBadge>
        <span className="text-muted-foreground">Synthetic B2B SaaS DB · 0 backend required</span>

        <div className="flex items-center gap-1 rounded-md border bg-background/80 p-0.5">
          {DEMO_DIALECTS.map((item) => (
            <Button
              key={item.id}
              type="button"
              variant={dialect === item.id ? 'secondary' : 'ghost'}
              size="xs"
              className="h-5 px-2 text-[11px]"
              onClick={() => onChangeDialect(item.id)}
            >
              {item.label}
            </Button>
          ))}
        </div>

        {onOpenImportSchema !== undefined && (
          <Button
            type="button"
            variant={hasCustomSchema ? 'secondary' : 'outline'}
            size="xs"
            className="h-5 gap-1 px-2 text-[11px]"
            onClick={onOpenImportSchema}
          >
            <FileCode2 className="size-3" />
            {hasCustomSchema ? 'Custom Schema' : 'Paste Schema'}
          </Button>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="h-6 gap-1.5 font-mono text-[10px]"
          onClick={() => void handleCopyCli()}
          aria-label="Copy GraftDB Studio CLI command"
        >
          {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
          {copied ? 'Copied!' : CLI_COMMAND}
        </Button>

        <Button
          variant="ghost"
          size="xs"
          className="h-6 gap-1 text-[11px]"
          render={
            <a href="https://github.com/ductinhkzz/graftdb" target="_blank" rel="noreferrer" />
          }
        >
          GitHub
          <ExternalLink className="size-3" />
        </Button>
      </div>
    </div>
  );
}
