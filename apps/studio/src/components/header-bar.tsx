import { Database, FileCode2, Moon, Play, RefreshCw, ShieldCheck, Sun } from 'lucide-react';
import type { DialectKind } from '@ghost-alpha/graftdb-contracts';
import { ToneBadge } from '@/components/tone-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface HeaderBarProps {
  readonly dialect: DialectKind;
  readonly tableCount: number;
  readonly cyclicSccCount: number;
  readonly deferredEdgeCount: number;
  readonly piiCount: number;
  readonly hasSecretEnv: boolean;
  readonly secretEnvName: string;
  readonly canSaveConfig: boolean;
  readonly isRefreshing: boolean;
  readonly isDark: boolean;
  readonly onToggleTheme: () => void;
  readonly onRefresh: () => void;
  readonly onOpenYaml: () => void;
  readonly onOpenPull: () => void;
}

export function HeaderBar({
  dialect,
  tableCount,
  cyclicSccCount,
  deferredEdgeCount,
  piiCount,
  hasSecretEnv,
  secretEnvName,
  canSaveConfig,
  isRefreshing,
  isDark,
  onToggleTheme,
  onRefresh,
  onOpenYaml,
  onOpenPull,
}: HeaderBarProps) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b bg-card px-3.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex items-center gap-2">
          <div className="flex size-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Database className="size-3.5" />
          </div>
          <div className="flex items-baseline gap-2">
            <h1 className="text-xs font-semibold tracking-tight">GraftDB Studio</h1>
            <Badge variant="outline" className="uppercase text-[10px]">
              {dialect}
            </Badge>
          </div>
        </div>

        <Separator orientation="vertical" className="h-4" />

        <div className="hidden items-center gap-1.5 md:flex">
          <Badge variant="secondary">{tableCount} tables</Badge>
          {cyclicSccCount > 0 ? (
            <ToneBadge tone="amber">{cyclicSccCount} cyclic SCC</ToneBadge>
          ) : (
            <ToneBadge tone="emerald">DAG clean</ToneBadge>
          )}
          {deferredEdgeCount > 0 && (
            <ToneBadge tone="amber">{deferredEdgeCount} deferred</ToneBadge>
          )}
          <ToneBadge tone="sky">{piiCount} PII</ToneBadge>
          <Tooltip>
            <TooltipTrigger
              render={
                hasSecretEnv ? (
                  <ToneBadge tone="emerald" className="cursor-default" />
                ) : (
                  <Badge variant="outline" className="cursor-default" />
                )
              }
            >
              <ShieldCheck className="size-3" />
              {hasSecretEnv ? 'Secret ready' : 'Preview key'}
            </TooltipTrigger>
            <TooltipContent>
              {hasSecretEnv
                ? `Using server env var ${secretEnvName}`
                : `${secretEnvName} is not set. Live preview uses an ephemeral key; set it before running exports.`}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onToggleTheme}
                aria-label="Toggle theme"
              />
            }
          >
            {isDark ? <Sun /> : <Moon />}
          </TooltipTrigger>
          <TooltipContent>{isDark ? 'Switch to light mode' : 'Switch to dark mode'}</TooltipContent>
        </Tooltip>

        <Button variant="outline" size="sm" onClick={onRefresh} disabled={isRefreshing}>
          <RefreshCw className={isRefreshing ? 'animate-spin' : ''} />
          Refresh
        </Button>

        <Button variant="outline" size="sm" onClick={onOpenYaml}>
          <FileCode2 />
          {canSaveConfig ? 'Config YAML' : 'View YAML'}
        </Button>

        <Button size="sm" onClick={onOpenPull}>
          <Play />
          Run Pull
        </Button>
      </div>
    </header>
  );
}
