-- db_realestate table schema snapshot
--
-- Source inspected read-only on 2026-11-13:
--   PostgreSQL 18.7
--   PostGIS 3.6.2 installed in public
--
-- This baseline contains application schemas, the PostGIS dependency, tables,
-- constraints, and non-constraint indexes. It intentionally contains no data
-- and is not a substitute for the authoritative migration artifact produced by:
--
--   pg_dump --schema-only --no-owner --no-privileges db_realestate
--
-- A complete dump must also be reviewed for roles, grants, owners, comments,
-- views, materialized views, functions, policies, publications, subscriptions,
-- and current identity/sequence values. Rehearse this file only in an empty
-- scratch database; do not run it against the source database.

CREATE SCHEMA IF NOT EXISTS analytics;

CREATE SCHEMA IF NOT EXISTS audit;

CREATE SCHEMA IF NOT EXISTS core;

CREATE SCHEMA IF NOT EXISTS integration;

CREATE SCHEMA IF NOT EXISTS lz;

CREATE SCHEMA IF NOT EXISTS mart;

CREATE SCHEMA IF NOT EXISTS pub;

CREATE SCHEMA IF NOT EXISTS raw;

CREATE SCHEMA IF NOT EXISTS raw_import;

CREATE SCHEMA IF NOT EXISTS stage;

-- Source extension version: 3.6.2
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;

CREATE TABLE audit.identity_review_queue (
    review_id uuid DEFAULT gen_random_uuid() NOT NULL,
    issue_type text NOT NULL,
    left_party_id uuid,
    right_party_id uuid,
    match_score numeric(5,4),
    issue_details jsonb DEFAULT '{}'::jsonb NOT NULL,
    review_status text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reviewed_at timestamp with time zone
);

CREATE TABLE audit.ingest_files (
    ingest_file_id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_system text NOT NULL,
    export_class text NOT NULL,
    source_message_id text,
    source_mailbox text,
    original_file_name text NOT NULL,
    storage_path text NOT NULL,
    sha256_hex character(64) NOT NULL,
    byte_count bigint NOT NULL,
    received_at timestamp with time zone,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    rights_review_reference text,
    status text DEFAULT 'pending'::text NOT NULL,
    row_count integer,
    error_summary text
);

CREATE TABLE core.agents (
    agent_id uuid DEFAULT gen_random_uuid() NOT NULL,
    party_id uuid NOT NULL,
    source_system text,
    external_agent_id text,
    license_number text,
    license_state text,
    brokerage_party_id uuid,
    active boolean,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.communication_permissions (
    contact_point_id uuid NOT NULL,
    permission_status text DEFAULT 'unknown'::text NOT NULL,
    permission_source text NOT NULL,
    proof_reference text,
    permission_recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    last_modified_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.contact_points (
    contact_point_id uuid DEFAULT gen_random_uuid() NOT NULL,
    party_id uuid NOT NULL,
    kind text NOT NULL,
    raw_value text NOT NULL,
    normalized_value text NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    is_verified boolean DEFAULT false NOT NULL,
    marketing_use_authorized boolean DEFAULT false NOT NULL,
    suppressed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.listing_agents (
    listing_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    listing_role text NOT NULL,
    first_observed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.listings (
    listing_id uuid DEFAULT gen_random_uuid() NOT NULL,
    property_id uuid NOT NULL,
    source_system text NOT NULL,
    external_listing_id text NOT NULL,
    listing_kind text,
    listing_status text,
    original_list_price numeric(15,2),
    current_list_price numeric(15,2),
    list_date date,
    close_date date,
    observed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.locations (
    location_id uuid DEFAULT gen_random_uuid() NOT NULL,
    street_address text,
    address_line_2 text,
    city text,
    municipality text,
    county text,
    state_code text,
    postal_code text,
    parcel_number text,
    latitude numeric(10,7),
    longitude numeric(10,7),
    address_normalized text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.parties (
    party_id uuid DEFAULT gen_random_uuid() NOT NULL,
    party_kind text NOT NULL,
    display_name text NOT NULL,
    given_name text,
    family_name text,
    organization_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.permission_events (
    permission_event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    contact_point_id uuid NOT NULL,
    permission_status text NOT NULL,
    source_system text NOT NULL,
    external_event_id text,
    proof_reference text,
    event_time timestamp with time zone NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.properties (
    property_id uuid DEFAULT gen_random_uuid() NOT NULL,
    location_id uuid NOT NULL,
    local_property_reference text,
    property_category text,
    building_identifier text,
    unit_designation text,
    description text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.transaction_agents (
    transaction_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    representation_role text NOT NULL
);

CREATE TABLE core.transaction_parties (
    transaction_id uuid NOT NULL,
    transactor_id uuid NOT NULL,
    transaction_role text NOT NULL
);

CREATE TABLE core.transactions (
    transaction_id uuid DEFAULT gen_random_uuid() NOT NULL,
    property_id uuid NOT NULL,
    listing_id uuid,
    transaction_kind text NOT NULL,
    transaction_status text DEFAULT 'proposed'::text NOT NULL,
    contract_date date,
    close_date date,
    transaction_amount numeric(15,2),
    external_reference text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.transactors (
    transactor_id uuid DEFAULT gen_random_uuid() NOT NULL,
    party_id uuid NOT NULL,
    transactor_type text DEFAULT 'unspecified'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE integration.contact_links (
    contact_link_id uuid DEFAULT gen_random_uuid() NOT NULL,
    party_id uuid NOT NULL,
    source_system text NOT NULL,
    external_contact_id text NOT NULL,
    etag text,
    last_remote_modified_at timestamp with time zone,
    last_synced_at timestamp with time zone,
    last_local_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE integration.inbound_events (
    inbound_event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_system text NOT NULL,
    external_event_key text NOT NULL,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone,
    processing_status text DEFAULT 'pending'::text NOT NULL
);

CREATE TABLE integration.sync_outbox (
    outbox_id uuid DEFAULT gen_random_uuid() NOT NULL,
    target_system text NOT NULL,
    internal_party_id uuid,
    action text NOT NULL,
    idempotency_key text NOT NULL,
    request_body jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    remote_activity_id text,
    last_error_summary text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone
);

CREATE TABLE integration.sync_runs (
    sync_run_id uuid DEFAULT gen_random_uuid() NOT NULL,
    job_name text NOT NULL,
    source_system text,
    status text DEFAULT 'running'::text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    checkpoint_token text,
    processed_count integer,
    error_summary text
);

CREATE TABLE lz.nw_transactions (
    id integer GENERATED ALWAYS AS IDENTITY NOT NULL,
    tax_id character varying,
    full_address character varying,
    bedrooms numeric,
    bathrooms numeric,
    sqft_total numeric,
    lot_size numeric,
    acquisition_price numeric,
    aa_repair_cost numeric,
    aa_arv numeric,
    disposition_price numeric,
    deal_stage character varying,
    created_date character varying,
    disposition_close_date character varying,
    latitude numeric,
    longitude numeric
);

CREATE TABLE raw.nw_deals (
    row_num text,
    salesforce_id text,
    tax_id text,
    mls_id text,
    full_address text,
    bedrooms text,
    bathrooms text,
    half_bathrooms text,
    sqft_total text,
    lot_size text,
    garage text,
    created_date_raw text,
    deal_stage text,
    latitude text,
    longitude text,
    chatter_message text,
    geom public.geometry(Point,4326)
);

CREATE TABLE raw.source_rows (
    ingest_file_id uuid NOT NULL,
    row_ordinal integer NOT NULL,
    original_headers jsonb NOT NULL,
    payload jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE raw_import.closed_deals_20250101_20250601_staging (
    row_num text,
    salesforce_id text,
    tax_id text,
    mls_id text,
    full_address text,
    bedrooms text,
    bathrooms text,
    half_bathrooms text,
    sqft_total text,
    lot_size text,
    garage text,
    created_date_raw text,
    deal_stage text,
    latitude text,
    longitude text,
    chatter_message text
);

CREATE TABLE stage.bright_listing_agents_csv (
    import_row_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    ingest_file_id uuid,
    mls_number text,
    agent_mls_id text,
    first_name text,
    last_name text,
    email text,
    phone text,
    brokerage_name text,
    street_address text,
    city text,
    state_code text,
    postal_code text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    validation_status text DEFAULT 'unreviewed'::text NOT NULL,
    validation_errors jsonb
);

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_pkey PRIMARY KEY (review_id);

ALTER TABLE ONLY audit.ingest_files ADD CONSTRAINT ingest_files_pkey PRIMARY KEY (ingest_file_id);

ALTER TABLE ONLY audit.ingest_files ADD CONSTRAINT ingest_files_source_system_sha256_hex_key UNIQUE (source_system, sha256_hex);

ALTER TABLE ONLY core.agents ADD CONSTRAINT agents_pkey PRIMARY KEY (agent_id);

ALTER TABLE ONLY core.agents ADD CONSTRAINT agents_party_id_key UNIQUE (party_id);

ALTER TABLE ONLY core.communication_permissions ADD CONSTRAINT communication_permissions_pkey PRIMARY KEY (contact_point_id);

ALTER TABLE ONLY core.contact_points ADD CONSTRAINT contact_points_pkey PRIMARY KEY (contact_point_id);

ALTER TABLE ONLY core.contact_points ADD CONSTRAINT contact_points_party_id_kind_normalized_value_key UNIQUE (party_id, kind, normalized_value);

ALTER TABLE ONLY core.listing_agents ADD CONSTRAINT listing_agents_pkey PRIMARY KEY (listing_id, agent_id, listing_role);

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_listing_id_property_id_key UNIQUE (listing_id, property_id);

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_pkey PRIMARY KEY (listing_id);

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_source_system_external_listing_id_key UNIQUE (source_system, external_listing_id);

ALTER TABLE ONLY core.locations ADD CONSTRAINT locations_pkey PRIMARY KEY (location_id);

ALTER TABLE ONLY core.parties ADD CONSTRAINT parties_pkey PRIMARY KEY (party_id);

ALTER TABLE ONLY core.permission_events ADD CONSTRAINT permission_events_pkey PRIMARY KEY (permission_event_id);

ALTER TABLE ONLY core.properties ADD CONSTRAINT properties_pkey PRIMARY KEY (property_id);

ALTER TABLE ONLY core.transaction_agents ADD CONSTRAINT transaction_agents_pkey PRIMARY KEY (transaction_id, agent_id, representation_role);

ALTER TABLE ONLY core.transaction_parties ADD CONSTRAINT transaction_parties_pkey PRIMARY KEY (transaction_id, transactor_id, transaction_role);

ALTER TABLE ONLY core.transactions ADD CONSTRAINT transactions_pkey PRIMARY KEY (transaction_id);

ALTER TABLE ONLY core.transactors ADD CONSTRAINT transactors_party_id_key UNIQUE (party_id);

ALTER TABLE ONLY core.transactors ADD CONSTRAINT transactors_pkey PRIMARY KEY (transactor_id);

ALTER TABLE ONLY integration.contact_links ADD CONSTRAINT contact_links_pkey PRIMARY KEY (contact_link_id);

ALTER TABLE ONLY integration.contact_links ADD CONSTRAINT contact_links_source_system_external_contact_id_key UNIQUE (source_system, external_contact_id);

ALTER TABLE ONLY integration.inbound_events ADD CONSTRAINT inbound_events_source_system_external_event_key_key UNIQUE (source_system, external_event_key);

ALTER TABLE ONLY integration.inbound_events ADD CONSTRAINT inbound_events_pkey PRIMARY KEY (inbound_event_id);

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_pkey PRIMARY KEY (outbox_id);

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_target_system_idempotency_key_key UNIQUE (target_system, idempotency_key);

ALTER TABLE ONLY integration.sync_runs ADD CONSTRAINT sync_runs_pkey PRIMARY KEY (sync_run_id);

ALTER TABLE ONLY raw.source_rows ADD CONSTRAINT source_rows_pkey PRIMARY KEY (ingest_file_id, row_ordinal);

ALTER TABLE ONLY stage.bright_listing_agents_csv ADD CONSTRAINT bright_listing_agents_csv_pkey PRIMARY KEY (import_row_id);

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_review_status_check CHECK (review_status = ANY (ARRAY['open'::text, 'deferred'::text, 'resolved'::text, 'rejected'::text]));

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_check CHECK (left_party_id IS NULL OR right_party_id IS NULL OR left_party_id <> right_party_id);

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_match_score_check CHECK (match_score >= 0::numeric AND match_score <= 1::numeric);

ALTER TABLE ONLY audit.ingest_files ADD CONSTRAINT ingest_files_byte_count_check CHECK (byte_count >= 0);

ALTER TABLE ONLY audit.ingest_files ADD CONSTRAINT ingest_files_row_count_check CHECK (row_count >= 0);

ALTER TABLE ONLY audit.ingest_files ADD CONSTRAINT ingest_files_status_check CHECK (status = ANY (ARRAY['pending'::text, 'approved'::text, 'processing'::text, 'processed'::text, 'duplicate'::text, 'quarantined'::text, 'failed'::text]));

ALTER TABLE ONLY core.communication_permissions ADD CONSTRAINT communication_permissions_permission_status_check CHECK (permission_status = ANY (ARRAY['unknown'::text, 'explicit_opt_in'::text, 'opted_out'::text]));

ALTER TABLE ONLY core.communication_permissions ADD CONSTRAINT communication_permissions_check CHECK (permission_status <> 'explicit_opt_in'::text OR proof_reference IS NOT NULL);

ALTER TABLE ONLY core.contact_points ADD CONSTRAINT contact_points_kind_check CHECK (kind = ANY (ARRAY['email'::text, 'phone'::text, 'other'::text]));

ALTER TABLE ONLY core.contact_points ADD CONSTRAINT contact_points_normalized_value_check CHECK (length(btrim(normalized_value)) > 0);

ALTER TABLE ONLY core.listing_agents ADD CONSTRAINT listing_agents_listing_role_check CHECK (listing_role = ANY (ARRAY['listing'::text, 'co_listing'::text, 'buyer'::text, 'other'::text]));

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_current_list_price_check CHECK (current_list_price >= 0::numeric);

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_original_list_price_check CHECK (original_list_price >= 0::numeric);

ALTER TABLE ONLY core.locations ADD CONSTRAINT locations_latitude_check CHECK (latitude >= '-90'::integer::numeric AND latitude <= 90::numeric);

ALTER TABLE ONLY core.locations ADD CONSTRAINT locations_longitude_check CHECK (longitude >= '-180'::integer::numeric AND longitude <= 180::numeric);

ALTER TABLE ONLY core.parties ADD CONSTRAINT parties_party_kind_check CHECK (party_kind = ANY (ARRAY['person'::text, 'organization'::text]));

ALTER TABLE ONLY core.permission_events ADD CONSTRAINT permission_events_permission_status_check CHECK (permission_status = ANY (ARRAY['unknown'::text, 'explicit_opt_in'::text, 'opted_out'::text]));

ALTER TABLE ONLY core.permission_events ADD CONSTRAINT permission_events_check CHECK (permission_status <> 'explicit_opt_in'::text OR proof_reference IS NOT NULL);

ALTER TABLE ONLY core.transaction_agents ADD CONSTRAINT transaction_agents_representation_role_check CHECK (representation_role = ANY (ARRAY['buyer_agent'::text, 'seller_agent'::text, 'listing_agent'::text, 'dual_agent'::text, 'other'::text]));

ALTER TABLE ONLY core.transaction_parties ADD CONSTRAINT transaction_parties_transaction_role_check CHECK (transaction_role = ANY (ARRAY['buyer'::text, 'seller'::text, 'tenant'::text, 'landlord'::text, 'other'::text]));

ALTER TABLE ONLY core.transactions ADD CONSTRAINT transactions_transaction_amount_check CHECK (transaction_amount >= 0::numeric);

ALTER TABLE ONLY core.transactions ADD CONSTRAINT transactions_transaction_kind_check CHECK (transaction_kind = ANY (ARRAY['sale'::text, 'lease'::text, 'other'::text]));

ALTER TABLE ONLY core.transactors ADD CONSTRAINT transactors_transactor_type_check CHECK (transactor_type = ANY (ARRAY['unspecified'::text, 'individual'::text, 'legal_entity'::text]));

ALTER TABLE ONLY integration.contact_links ADD CONSTRAINT contact_links_source_system_check CHECK (source_system = ANY (ARRAY['constant_contact'::text, 'contacts_plus'::text, 'other'::text]));

ALTER TABLE ONLY integration.inbound_events ADD CONSTRAINT inbound_events_processing_status_check CHECK (processing_status = ANY (ARRAY['pending'::text, 'applied'::text, 'ignored'::text, 'review'::text, 'failed'::text]));

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_target_system_check CHECK (target_system = ANY (ARRAY['constant_contact'::text, 'contacts_plus'::text]));

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_action_check CHECK (action = ANY (ARRAY['upsert_contact'::text, 'suppress_contact'::text, 'update_contact'::text, 'tag_contact'::text]));

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_status_check CHECK (status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'succeeded'::text, 'retry'::text, 'failed'::text, 'cancelled'::text]));

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_attempts_check CHECK (attempts >= 0);

ALTER TABLE ONLY integration.sync_runs ADD CONSTRAINT sync_runs_status_check CHECK (status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text]));

ALTER TABLE ONLY raw.source_rows ADD CONSTRAINT source_rows_row_ordinal_check CHECK (row_ordinal >= 1);

ALTER TABLE ONLY stage.bright_listing_agents_csv ADD CONSTRAINT bright_listing_agents_csv_validation_status_check CHECK (validation_status = ANY (ARRAY['unreviewed'::text, 'valid'::text, 'quarantined'::text, 'rejected'::text]));

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_right_party_id_fkey FOREIGN KEY (right_party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY audit.identity_review_queue ADD CONSTRAINT identity_review_queue_left_party_id_fkey FOREIGN KEY (left_party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.agents ADD CONSTRAINT agents_party_id_fkey FOREIGN KEY (party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.agents ADD CONSTRAINT agents_brokerage_party_id_fkey FOREIGN KEY (brokerage_party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.communication_permissions ADD CONSTRAINT communication_permissions_contact_point_id_fkey FOREIGN KEY (contact_point_id) REFERENCES core.contact_points(contact_point_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.contact_points ADD CONSTRAINT contact_points_party_id_fkey FOREIGN KEY (party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.listing_agents ADD CONSTRAINT listing_agents_listing_id_fkey FOREIGN KEY (listing_id) REFERENCES core.listings(listing_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.listing_agents ADD CONSTRAINT listing_agents_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES core.agents(agent_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.listings ADD CONSTRAINT listings_property_id_fkey FOREIGN KEY (property_id) REFERENCES core.properties(property_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.permission_events ADD CONSTRAINT permission_events_contact_point_id_fkey FOREIGN KEY (contact_point_id) REFERENCES core.contact_points(contact_point_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.properties ADD CONSTRAINT properties_location_id_fkey FOREIGN KEY (location_id) REFERENCES core.locations(location_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transaction_agents ADD CONSTRAINT transaction_agents_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES core.transactions(transaction_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transaction_agents ADD CONSTRAINT transaction_agents_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES core.agents(agent_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transaction_parties ADD CONSTRAINT transaction_parties_transactor_id_fkey FOREIGN KEY (transactor_id) REFERENCES core.transactors(transactor_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transaction_parties ADD CONSTRAINT transaction_parties_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES core.transactions(transaction_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transactions ADD CONSTRAINT transactions_property_id_fkey FOREIGN KEY (property_id) REFERENCES core.properties(property_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transactions ADD CONSTRAINT transactions_listing_id_property_id_fkey FOREIGN KEY (listing_id, property_id) REFERENCES core.listings(listing_id, property_id) ON DELETE RESTRICT;

ALTER TABLE ONLY core.transactors ADD CONSTRAINT transactors_party_id_fkey FOREIGN KEY (party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY integration.contact_links ADD CONSTRAINT contact_links_party_id_fkey FOREIGN KEY (party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY integration.sync_outbox ADD CONSTRAINT sync_outbox_internal_party_id_fkey FOREIGN KEY (internal_party_id) REFERENCES core.parties(party_id) ON DELETE RESTRICT;

ALTER TABLE ONLY raw.source_rows ADD CONSTRAINT source_rows_ingest_file_id_fkey FOREIGN KEY (ingest_file_id) REFERENCES audit.ingest_files(ingest_file_id) ON DELETE RESTRICT;

ALTER TABLE ONLY stage.bright_listing_agents_csv ADD CONSTRAINT bright_listing_agents_csv_ingest_file_id_fkey FOREIGN KEY (ingest_file_id) REFERENCES audit.ingest_files(ingest_file_id);

CREATE INDEX idx_review_status ON audit.identity_review_queue USING btree (review_status, issue_type);

CREATE INDEX idx_ingest_files_status ON audit.ingest_files USING btree (status, recorded_at);

CREATE UNIQUE INDEX uq_agent_external_key ON core.agents USING btree (source_system, external_agent_id) WHERE ((external_agent_id IS NOT NULL) AND (source_system IS NOT NULL));

CREATE INDEX idx_contact_value ON core.contact_points USING btree (kind, normalized_value);

CREATE UNIQUE INDEX uq_contact_primary_by_kind ON core.contact_points USING btree (party_id, kind) WHERE is_primary;

CREATE INDEX idx_listing_property ON core.listings USING btree (property_id);

CREATE UNIQUE INDEX uq_location_parcel_jurisdiction ON core.locations USING btree (state_code, county, municipality, parcel_number) WHERE (parcel_number IS NOT NULL);

CREATE INDEX idx_party_kind ON core.parties USING btree (party_kind);

CREATE INDEX idx_permission_events_lookup ON core.permission_events USING btree (contact_point_id, event_time DESC);

CREATE UNIQUE INDEX uq_permission_external_event ON core.permission_events USING btree (source_system, external_event_id) WHERE (external_event_id IS NOT NULL);

CREATE INDEX idx_property_location ON core.properties USING btree (location_id);

CREATE INDEX idx_transaction_property ON core.transactions USING btree (property_id);

CREATE INDEX idx_link_by_party ON integration.contact_links USING btree (party_id, source_system);

CREATE INDEX idx_outbox_ready ON integration.sync_outbox USING btree (target_system, status, next_attempt_at);

CREATE INDEX idx_sync_runs_status ON integration.sync_runs USING btree (job_name, started_at DESC);

CREATE INDEX nwdeals_geom_gix ON raw.nw_deals USING gist (geom);

CREATE INDEX idx_source_rows_payload_gin ON raw.source_rows USING gin (payload);

CREATE INDEX idx_stage_agents_external ON stage.bright_listing_agents_csv USING btree (agent_mls_id, mls_number);
