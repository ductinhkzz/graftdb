-- Production-realistic multi-schema PostgreSQL 17 fixture for GraftDB.
-- Exercises:
--   * Multi-schema (auth + public)
--   * email_verified_at TIMESTAMPTZ (must NOT be misclassified as email string)
--   * PostgreSQL native text[] arrays
--   * JSONB nested metadata (raw_user_meta_data)
--   * NUMERIC(12,2) monetary values
--   * GENERATED ALWAYS AS IDENTITY
--   * Partitioned parent table (audit_events)
--   * Cyclic FK (organizations.primary_contact_id <-> users.org_id)

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE auth.users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  email_verified_at TIMESTAMPTZ,
  encrypted_password TEXT NOT NULL,
  raw_user_meta_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT '2026-01-15T10:00:00Z'
);

CREATE TABLE public.organizations (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  primary_contact_id UUID NULL
);

CREATE TABLE public.profiles (
  id UUID PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES public.organizations(id),
  full_name TEXT NOT NULL,
  phone TEXT,
  billing_address TEXT
);

CREATE TABLE public.invoices (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES public.organizations(id),
  amount_usd NUMERIC(12, 2) NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT '2026-06-01T12:00:00Z'
);

CREATE TABLE public.audit_events (
  id BIGINT NOT NULL,
  org_id INTEGER NOT NULL REFERENCES public.organizations(id),
  event_type TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE public.audit_events_2026
  PARTITION OF public.audit_events
  FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');

ALTER TABLE public.organizations
  ADD CONSTRAINT fk_organizations_primary_contact
  FOREIGN KEY (primary_contact_id)
  REFERENCES public.profiles(id)
  DEFERRABLE INITIALLY IMMEDIATE;

INSERT INTO auth.users (id, email, email_verified_at, encrypted_password, raw_user_meta_data) VALUES
  (
    '00000000-0000-4000-8000-000000000001',
    'canary.founder@acme-prod.example',
    '2026-01-16T08:30:00Z',
    'real_prod_bcrypt_hash_canary_1',
    '{"full_name": "Alice Canary Founder", "backup_email": "alice.private@personal.example", "plan": "enterprise"}'::jsonb
  ),
  (
    '00000000-0000-4000-8000-000000000002',
    'canary.ops@acme-prod.example',
    NULL,
    'real_prod_bcrypt_hash_canary_2',
    '{"full_name": "Bob Canary Ops", "backup_email": "bob.private@personal.example", "plan": "pro"}'::jsonb
  );

INSERT INTO public.organizations (name, tags, primary_contact_id) VALUES
  ('Acme Corp', ARRAY['enterprise', 'priority'], NULL),
  ('Northwind Labs', ARRAY['startup'], NULL);

INSERT INTO public.profiles (id, org_id, full_name, phone, billing_address) VALUES
  ('00000000-0000-4000-8000-000000000001', 1, 'Alice Canary Founder', '+15550109999', '123 Secret St'),
  ('00000000-0000-4000-8000-000000000002', 2, 'Bob Canary Ops', '+15550108888', '456 Private Ave');

UPDATE public.organizations SET primary_contact_id = '00000000-0000-4000-8000-000000000001' WHERE id = 1;
UPDATE public.organizations SET primary_contact_id = '00000000-0000-4000-8000-000000000002' WHERE id = 2;

INSERT INTO public.invoices (org_id, amount_usd, status) VALUES
  (1, 1499.50, 'failed'),
  (1, 299.00, 'paid'),
  (2, 850.75, 'failed');

INSERT INTO public.audit_events (id, org_id, event_type, created_at) VALUES
  (1, 1, 'invoice.failed', '2026-06-02T00:00:00Z'),
  (2, 2, 'invoice.failed', '2026-06-03T00:00:00Z');
