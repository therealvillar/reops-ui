# Cloud PostgreSQL and opportunity-chat architecture

Status: architecture recommendation reviewed on 2026-11-13; implementation
readiness remains subject to the gates below. No cloud database, replication,
publication, subscription, or production application change has been made.

## Decision

Use managed PostgreSQL as the single authoritative database. Put the Cloudflare
application and chatbot API in front of it with Workers and Hyperdrive.

Do not use D1 as a one-to-one PostgreSQL replica. D1 has SQLite semantics and
cannot faithfully reproduce PostgreSQL types, PostGIS, constraints, extensions,
functions, sequences, or logical-replication behavior. Hyperdrive is a
connection-pooling and optional query-caching layer; it does not host or
replicate data.

Do not begin with active-active or bidirectional database replication. Give each
canonical row one writer. The safe interpretation of "updates both ways" is:

- Managed PostgreSQL owns canonical rows.
- Interactive changes go through one cloud API/database.
- Local importers submit idempotent commands or outbox events to that API.
- Cloud changes may return to a read-only local replica or purpose-built local
  projection.
- No canonical table has two independent writers.

References:

- [Cloudflare database options](https://developers.cloudflare.com/workers/databases/connecting-to-databases/)
- [Hyperdrive](https://developers.cloudflare.com/hyperdrive/)
- [PostgreSQL logical-replication restrictions](https://www.postgresql.org/docs/18/logical-replication-restrictions.html)
- [PostgreSQL logical-replication conflicts](https://www.postgresql.org/docs/18/logical-replication-conflicts.html)

## Observed state

- The current `reops-ui` application is a Cloudflare Worker backed by D1. Its
  code uses the D1 API and SQLite-specific SQL, so changing a binding will not
  convert it to PostgreSQL.
- The live source is PostgreSQL 18.7 on `HANDLESS-ALIEN`, database
  `db_realestate`.
- PostGIS 3.6.2 is installed in `public`.
- Application schemas are `analytics`, `audit`, `core`, `integration`, `lz`,
  `mart`, `pub`, `raw`, `raw_import`, and `stage`.
- There are 24 application tables. Canonical `core`, `audit`, and `integration`
  tables generally have primary keys.
- `lz.nw_transactions`, `raw.nw_deals`, and
  `raw_import.closed_deals_20250101_20250601_staging` do not have primary keys.
  These landing/raw tables cannot safely support update/delete logical
  replication without an explicit replica identity.
- PostgreSQL reports `wal_level = replica`, `max_wal_senders = 10`, and
  `max_replication_slots = 10`. A logical-replication publisher requires
  `wal_level = logical` and a restart.
- There are no publications or subscriptions.
- `integration.sync_outbox` already establishes an outbox pattern, although its
  current columns and checks are specific to contact-system synchronization.

The read-only catalog snapshot is in
[`postgres/0001_db_realestate_schema.sql`](../postgres/0001_db_realestate_schema.sql).
It contains table DDL, constraints, and indexes. A real `pg_dump --schema-only`
remains the authoritative artifact for a migration.

## Target topology

```text
Local importers on HANDLESS-ALIEN
        |
        | idempotent commands / outbox events
        v
Cloudflare Access -> Worker API -> Hyperdrive -> Managed PostgreSQL
                                         |
                                         +-> Queue -> embeddings -> Vectorize
                                         |
                                         +-> optional read-only local projection
```

Use a cache-disabled Hyperdrive configuration for permissions, current
opportunity calculations, and read-after-write paths because database writes do
not invalidate Hyperdrive's cached reads.

[Hyperdrive query-caching behavior](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)

## Provider selection

Cloudflare-billed PlanetScale PostgreSQL is operationally attractive and has a
direct Hyperdrive integration. It is only a candidate until a target cluster is
verified to support the required PostGIS version, PostgreSQL-version path,
logical-replication or migration method, and direct connectivity.

[Cloudflare and PlanetScale PostgreSQL](https://developers.cloudflare.com/hyperdrive/planetscale/)

Supabase is a useful comparison candidate because its official documentation
explicitly supports PostGIS and external PostgreSQL logical replication. Its
recommended PostGIS schema placement differs from the source's current
`public.geometry` references, so that difference must be resolved during a
migration.

- [Supabase PostGIS](https://supabase.com/docs/guides/database/extensions/postgis)
- [Supabase external logical replication](https://supabase.com/docs/guides/database/postgres/setup-replication-external)

Provider choice remains gated by region, budget, recovery objectives, PostGIS
compatibility, PostgreSQL 18 compatibility, direct replication privileges, and
migration support.

## Migration phases

### 1. Inventory and freeze the contract

- Produce an authoritative `pg_dump --schema-only`.
- Inventory views, materialized views, functions, triggers, RLS, grants, large
  objects, sequences, and extension-owned objects.
- Classify schemas as canonical, derived, landing-only, or disposable.
- Add stable keys or explicit replica identities only where ongoing CDC needs
  update/delete support.

### 2. Create and validate an isolated cloud target

- Provision a non-production managed PostgreSQL environment.
- Enable a compatible PostGIS version and resolve its target schema.
- Apply version-controlled schema migrations.
- Restore a representative copy and run application, constraint, and geospatial
  compatibility tests.

### 3. Initial data migration

The inspected database is currently small, so prefer `pg_dump`/`pg_restore`
with a short, controlled write pause. If near-zero downtime becomes necessary,
set `wal_level = logical`, restart the source, and run CDC from an always-on
bridge that can reach both Tailscale and the managed database over TLS. Do not
expose PostgreSQL publicly merely to make replication convenient.

### 4. Cutover

- Pause source writes.
- Apply the final delta.
- Validate table counts, representative checksums, constraints, PostGIS queries,
  and identity/sequence positions.
- Switch all canonical application writes to managed PostgreSQL.
- Make the old canonical tables read-only.

### 5. Application migration

- Replace D1-specific `D1Database.prepare().bind()` code with a PostgreSQL data
  access layer and parameterized queries.
- Preserve the existing optimistic-concurrency and audit behavior.
- Keep the current D1 deployment unchanged until the PostgreSQL path passes
  staging, cutover, and rollback tests.

## Opportunity-chat path

Start with deterministic, auditable SQL before adding semantic retrieval.

- Put the chatbot Worker behind Cloudflare Access.
- Give it a read-only PostgreSQL role with `statement_timeout`, row limits, and
  access only to allowlisted `chat_api` views/functions.
- Never permit unrestricted model-generated SQL.
- Build explainable opportunity views or signals for price spread, assessment
  ratio, days on market, transaction history, geography, and comparable sales.
- Return property/transaction IDs and source timestamps with every answer.
- Use Vectorize only for unstructured descriptions, notes, and documents.
  Retrieve candidate IDs, then re-fetch current canonical records from
  PostgreSQL.
- Feed indexing through an idempotent outbox and Queue consumer because Queue
  delivery is at least once.
- Store versioned `opportunity_signal`, `chat_run`, `chat_tool_call`, and
  `chat_evidence` records for reproducibility.
- Exclude protected classes and likely proxies from opportunity scoring, and
  keep a human review step for investment decisions.

References:

- [Cloudflare Queue delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
- [Cloudflare Vectorize](https://developers.cloudflare.com/vectorize/)

## Gates before provisioning or production changes

- Select provider, region, budget, RPO, and RTO.
- Confirm PostgreSQL 18 and PostGIS compatibility.
- Confirm whether local offline writes are genuinely required.
- Identify every current writer for each canonical table.
- Decide whether local is a failover node or only a read copy.
- Decide acceptable cutover downtime.
- Capture a schema-only dump and verified backup.
- Resolve keys/replica identity for every table selected for CDC.
- Define schema-change sequencing and rollback.
- Define PII boundaries for the chatbot, Vectorize metadata, and model context.
