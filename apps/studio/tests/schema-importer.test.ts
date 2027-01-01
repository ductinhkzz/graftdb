import { describe, expect, it } from 'vitest';
import { importUserSchema } from '../src/lib/schema-importer';

describe('browser client-side schema importer', () => {
  it('parses cyclic Prisma schemas using real @ghost-alpha/graftdb-core planning & PII classification', () => {
    const prisma = `
      model Organization {
        id      Int    @id
        name    String
        ownerId Int?   @map("owner_id")
        owner   User?  @relation("OrgOwner", fields: [ownerId], references: [id])
        users   User[] @relation("OrgUsers")
        @@map("organizations")
      }
      model User {
        id              Int            @id
        orgId           Int            @map("org_id")
        email           String         @unique
        emailVerifiedAt DateTime?      @map("email_verified_at")
        fullName        String         @map("full_name")
        org             Organization   @relation("OrgUsers", fields: [orgId], references: [id])
        ownedOrgs       Organization[] @relation("OrgOwner")
        @@map("users")
      }
    `;
    const res = importUserSchema(prisma, 'postgres');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.kind).toBe('prisma');
    expect(res.data.response.schema.tables).toHaveLength(2);
    expect(res.data.response.plan.sccs.some((s) => s.isCyclic)).toBe(true);
    expect(res.data.response.plan.deferredEdges.length).toBeGreaterThan(0);

    const piiCols = res.data.response.piiFindings.map((f) => `${f.table}.${f.column}`);
    expect(piiCols).toContain('public.users.email');
    expect(piiCols).toContain('public.users.full_name');
    expect(piiCols).not.toContain('public.users.email_verified_at');
  });

  it('parses PostgreSQL CREATE TABLE + ALTER TABLE cyclic FKs cleanly', () => {
    const sql = `
      CREATE TABLE public.orgs (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id INTEGER NULL
      );
      CREATE TABLE public.org_members (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES public.orgs(id),
        email VARCHAR(120) NOT NULL UNIQUE,
        full_name TEXT NOT NULL
      );
      ALTER TABLE public.orgs
        ADD CONSTRAINT fk_owner FOREIGN KEY (owner_id) REFERENCES public.org_members(id);
    `;
    const res = importUserSchema(sql, 'postgres');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.kind).toBe('sql');
    expect(res.data.response.plan.sccs.some((s) => s.isCyclic)).toBe(true);
    const piiCols = res.data.response.piiFindings.map((f) => f.column);
    expect(piiCols).toContain('email');
    expect(piiCols).toContain('full_name');
  });
});
