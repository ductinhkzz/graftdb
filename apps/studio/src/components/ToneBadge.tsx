import type { ComponentProps } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

export type BadgeTone = 'emerald' | 'amber' | 'sky';

const TONE_CLASSES: Readonly<Record<BadgeTone, string>> = {
  emerald: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  amber: 'border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  sky: 'border-sky-500/30 bg-sky-500/15 text-sky-700 dark:text-sky-300',
};

export interface ToneBadgeProps extends Omit<ComponentProps<typeof Badge>, 'variant'> {
  readonly tone: BadgeTone;
}

export function ToneBadge({ tone, className, ...props }: ToneBadgeProps) {
  return <Badge variant="outline" className={cn(TONE_CLASSES[tone], className)} {...props} />;
}
