import { useState } from 'react';
import { FileCode2, RotateCcw, Sparkles } from 'lucide-react';
import type { DialectKind } from '@ghost-alpha/graftdb-contracts';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { importUserSchema, type ImportedSchemaResult } from '@/lib/schema-importer';

const PRISMA_PRESET = `model Organization {
  id      Int    @id
  name    String
  ownerId Int?   @map("owner_id")
  owner   User?  @relation("OrgOwner", fields: [ownerId], references: [id])
  users   User[] @relation("OrgUsers")
  @@map("organizations")
}

model User {
  id              Int           @id
  orgId           Int           @map("org_id")
  email           String        @unique
  emailVerifiedAt DateTime?     @map("email_verified_at")
  fullName        String        @map("full_name")
  phone           String?
  org             Organization  @relation("OrgUsers", fields: [orgId], references: [id])
  ownedOrgs       Organization[] @relation("OrgOwner")
  @@map("users")
}

model Order {
  id        Int    @id
  userId    Int    @map("user_id")
  status    String
  totalCents Int   @map("total_cents")
  user      User   @relation(fields: [userId], references: [id])
  @@map("orders")
}`;

const SQL_PRESET = `CREATE TABLE public.organizations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id INTEGER NULL
);

CREATE TABLE public.users (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES public.organizations(id),
  email VARCHAR(160) NOT NULL UNIQUE,
  email_verified_at TIMESTAMPTZ,
  full_name TEXT NOT NULL,
  phone TEXT,
  ip_address TEXT
);

ALTER TABLE public.organizations
  ADD CONSTRAINT fk_org_owner FOREIGN KEY (owner_id) REFERENCES public.users(id);

CREATE TABLE public.orders (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES public.users(id),
  status TEXT NOT NULL,
  total_cents INTEGER NOT NULL
);`;

export interface ImportSchemaDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly dialect: DialectKind;
  readonly hasCustomSchema: boolean;
  readonly onImport: (result: ImportedSchemaResult) => void;
  readonly onReset: () => void;
}

export function ImportSchemaDialog({
  open,
  onOpenChange,
  dialect,
  hasCustomSchema,
  onImport,
  onReset,
}: ImportSchemaDialogProps) {
  const [text, setText] = useState(PRISMA_PRESET);
  const [error, setError] = useState<string | null>(null);

  const handleAnalyze = (): void => {
    const result = importUserSchema(text, dialect);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    onImport(result.data);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <FileCode2 className="size-4 text-emerald-500" />
            Paste Your Own Schema (100% Client-Side)
          </DialogTitle>
          <DialogDescription className="text-xs">
            Paste a <code className="font-mono">schema.prisma</code> or{' '}
            <code className="font-mono">CREATE TABLE</code> SQL snippet. Runs GraftDB&apos;s real
            Tarjan SCC, cycle-breaker, DSU, and PII classifier directly in your browser — nothing
            leaves your machine.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              setText(PRISMA_PRESET);
              setError(null);
            }}
          >
            Preset: Prisma Cyclic SaaS
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              setText(SQL_PRESET);
              setError(null);
            }}
          >
            Preset: PostgreSQL Cyclic SQL
          </Button>
        </div>

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          spellCheck={false}
          className="h-64 w-full resize-y rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-ring"
          placeholder="Paste schema.prisma or CREATE TABLE SQL..."
        />

        {error !== null && (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
          <div>
            {hasCustomSchema && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="gap-1.5 text-xs"
                onClick={() => {
                  onReset();
                  onOpenChange(false);
                }}
              >
                <RotateCcw className="size-3.5" />
                Reset Default Demo
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" className="gap-1.5" onClick={handleAnalyze}>
              <Sparkles className="size-3.5" />
              Analyze in Browser
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
