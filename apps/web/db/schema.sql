-- Invoice Tracker "lite" — the whole database in one file (Neon / any Postgres 14+).
-- Generated from hasura/migrations (default + ocr) + the ml tables, then
-- adapted: passwords live here now (no Keycloak), one prediction row per invoice.
-- Applied by `npm run db:setup` (scripts/db-setup.mjs) — only when the
-- `companies` table doesn't exist yet, so re-running it is safe.



CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE FUNCTION public.enforce_seat_limit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  seat_limit int;
  taken int;
BEGIN
  IF NOT NEW.is_active OR NEW.role = 'super_admin' THEN RETURN NEW; END IF;
  seat_limit := CASE NEW.role WHEN 'admin' THEN 1 ELSE 2 END;
  -- Serialise seat checks per company so concurrent inserts can't both pass.
  PERFORM pg_advisory_xact_lock(hashtext(NEW.company_id::text));
  SELECT count(*) INTO taken FROM users
   WHERE company_id = NEW.company_id AND role = NEW.role AND is_active AND id <> NEW.id;
  IF taken >= seat_limit THEN
    RAISE EXCEPTION 'seat limit reached: % allows % active %', 'this company', seat_limit, NEW.role
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE public.approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid,
    approver text NOT NULL,
    level integer NOT NULL,
    status text DEFAULT 'pending'::text,
    acted_at timestamp with time zone,
    company_id uuid NOT NULL
);

CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid,
    event_type text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.companies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    signature_data_url text,
    gstin text,
    pan text,
    address text,
    state text,
    bank_account_name text,
    bank_name text,
    bank_account_number text,
    bank_ifsc text,
    bank_swift text,
    logo_data_url text,
    status text DEFAULT 'active'::text NOT NULL,
    deleted_at timestamp with time zone,
    digest_emails text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT companies_status_check CHECK ((status = ANY (ARRAY['active'::text, 'suspended'::text, 'deleted'::text])))
);

CREATE TABLE public.invoices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_number text NOT NULL,
    vendor_id uuid,
    po_id uuid,
    invoice_date date NOT NULL,
    due_date date NOT NULL,
    amount numeric(14,2) NOT NULL,
    tax_amount numeric(14,2) DEFAULT 0,
    department text NOT NULL,
    approval_status text DEFAULT 'pending'::text,
    payment_status text DEFAULT 'unpaid'::text,
    source text DEFAULT 'manual'::text,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    description text,
    direction text DEFAULT 'payable'::text NOT NULL,
    customer_id uuid,
    collection_status text,
    extracted_text text,
    company_id uuid NOT NULL,
    template text,
    buyer_order_no text,
    ack_no text,
    last_reminder_on date,
    reminder_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT invoices_party_ck CHECK ((((direction = 'payable'::text) AND (vendor_id IS NOT NULL) AND (customer_id IS NULL)) OR ((direction = 'receivable'::text) AND (customer_id IS NOT NULL) AND (vendor_id IS NULL))))
);

CREATE VIEW public.customer_exposure AS
 SELECT company_id,
    customer_id,
    payment_status,
    sum(amount) AS total_amount,
    count(*) AS invoice_count
   FROM public.invoices
  WHERE (direction = 'receivable'::text)
  GROUP BY company_id, customer_id, payment_status;

CREATE TABLE public.customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    tax_id text,
    email text,
    payment_terms_days integer DEFAULT 30,
    credit_limit numeric(14,2),
    created_at timestamp with time zone DEFAULT now(),
    company_id uuid NOT NULL,
    gstin text,
    address text,
    state text
);

CREATE TABLE public.delay_predictions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid,
    delay_probability numeric(5,4),
    predicted_delay_days integer,
    model_version text,
    created_at timestamp with time zone DEFAULT now(),
    explanation jsonb,
    company_id uuid NOT NULL
);

CREATE TABLE public.demo_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_name text NOT NULL,
    contact_name text NOT NULL,
    work_email text NOT NULL,
    company_size text,
    message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.duplicate_flags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid,
    matched_invoice_id uuid,
    confidence_score numeric(5,4),
    method text,
    reviewed_status text DEFAULT 'unreviewed'::text,
    created_at timestamp with time zone DEFAULT now(),
    explanation jsonb,
    reason text,
    company_id uuid NOT NULL
);

CREATE TABLE public.invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    email text NOT NULL,
    role text NOT NULL,
    token text NOT NULL,
    invited_by text,
    accepted_at timestamp with time zone,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.invoice_line_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid,
    description text,
    quantity numeric,
    unit_price numeric(14,2),
    line_amount numeric(14,2),
    company_id uuid NOT NULL,
    note text,
    hsn_sac text,
    gst_rate numeric,
    unit text DEFAULT 'Units'::text NOT NULL
);

CREATE TABLE public.payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid,
    paid_at timestamp with time zone,
    amount_paid numeric(14,2),
    company_id uuid NOT NULL
);

CREATE TABLE public.purchase_orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    po_number text NOT NULL,
    vendor_id uuid,
    amount numeric(14,2) NOT NULL,
    department text NOT NULL,
    status text DEFAULT 'open'::text,
    created_at timestamp with time zone DEFAULT now(),
    company_id uuid NOT NULL
);

CREATE TABLE public.review_queue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_draft jsonb NOT NULL,
    issues text[] DEFAULT '{}'::text[] NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    company_id uuid NOT NULL
);

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    username text NOT NULL,
    email text NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    is_active boolean DEFAULT true NOT NULL
);

CREATE VIEW public.vendor_exposure AS
 SELECT company_id,
    vendor_id,
    payment_status,
    sum(amount) AS total_amount,
    count(*) AS invoice_count
   FROM public.invoices
  WHERE (direction = 'payable'::text)
  GROUP BY company_id, vendor_id, payment_status;

CREATE TABLE public.vendors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    tax_id text,
    payment_terms_days integer DEFAULT 30,
    created_at timestamp with time zone DEFAULT now(),
    email text,
    company_id uuid NOT NULL
);

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.delay_predictions
    ADD CONSTRAINT delay_predictions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.demo_requests
    ADD CONSTRAINT demo_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.duplicate_flags
    ADD CONSTRAINT duplicate_flags_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invites
    ADD CONSTRAINT invites_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invites
    ADD CONSTRAINT invites_token_key UNIQUE (token);

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_vendor_number_key UNIQUE (vendor_id, invoice_number);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.purchase_orders
    ADD CONSTRAINT purchase_orders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_queue
    ADD CONSTRAINT review_queue_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_company_id_username_key UNIQUE (company_id, username);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.vendors
    ADD CONSTRAINT vendors_pkey PRIMARY KEY (id);

CREATE INDEX audit_logs_company_id_idx ON public.audit_logs USING btree (company_id);

CREATE INDEX audit_logs_event_type_idx ON public.audit_logs USING btree (event_type);

CREATE INDEX idx_approvals_company ON public.approvals USING btree (company_id);

CREATE INDEX idx_approvals_invoice_id ON public.approvals USING btree (invoice_id);

CREATE INDEX idx_customers_company ON public.customers USING btree (company_id);

CREATE INDEX idx_delay_predictions_company ON public.delay_predictions USING btree (company_id);

CREATE INDEX idx_delay_predictions_invoice_id ON public.delay_predictions USING btree (invoice_id);

CREATE INDEX idx_duplicate_flags_company ON public.duplicate_flags USING btree (company_id);

CREATE INDEX idx_duplicate_flags_invoice_id ON public.duplicate_flags USING btree (invoice_id);

CREATE INDEX idx_invites_company ON public.invites USING btree (company_id);

CREATE INDEX idx_invites_token ON public.invites USING btree (token);

CREATE INDEX idx_invoice_line_items_company ON public.invoice_line_items USING btree (company_id);

CREATE INDEX idx_invoices_approval_status ON public.invoices USING btree (approval_status);

CREATE INDEX idx_invoices_company ON public.invoices USING btree (company_id);

CREATE INDEX idx_invoices_customer_id ON public.invoices USING btree (customer_id);

CREATE INDEX idx_invoices_direction ON public.invoices USING btree (direction);

CREATE INDEX idx_invoices_payment_due ON public.invoices USING btree (payment_status, due_date);

CREATE INDEX idx_invoices_vendor_id ON public.invoices USING btree (vendor_id);

CREATE INDEX idx_payments_company ON public.payments USING btree (company_id);

CREATE INDEX idx_payments_invoice_id ON public.payments USING btree (invoice_id);

CREATE INDEX idx_purchase_orders_company ON public.purchase_orders USING btree (company_id);

CREATE INDEX idx_review_queue_company ON public.review_queue USING btree (company_id);

CREATE INDEX idx_review_queue_status ON public.review_queue USING btree (status, created_at DESC);

CREATE INDEX idx_vendors_company ON public.vendors USING btree (company_id);

CREATE TRIGGER users_seat_limit BEFORE INSERT OR UPDATE OF role, is_active, company_id ON public.users FOR EACH ROW EXECUTE FUNCTION public.enforce_seat_limit();

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.invites
    ADD CONSTRAINT invites_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_po_id_fkey FOREIGN KEY (po_id) REFERENCES public.purchase_orders(id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_vendor_id_fkey FOREIGN KEY (vendor_id) REFERENCES public.vendors(id);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.purchase_orders
    ADD CONSTRAINT purchase_orders_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

ALTER TABLE ONLY public.purchase_orders
    ADD CONSTRAINT purchase_orders_vendor_id_fkey FOREIGN KEY (vendor_id) REFERENCES public.vendors(id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.vendors
    ADD CONSTRAINT vendors_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);



-- ---- lite additions ----------------------------------------------------------
-- Credentials (previously owned by Keycloak). bcrypt hash.
ALTER TABLE public.users ADD COLUMN password_hash text;
ALTER TABLE public.users ADD COLUMN failed_logins integer DEFAULT 0 NOT NULL;
ALTER TABLE public.users ADD COLUMN locked_until timestamp with time zone;
CREATE UNIQUE INDEX users_username_lower_key ON public.users (lower(username));

-- One current prediction / duplicate flag per invoice (upserted by the scorer).
CREATE UNIQUE INDEX delay_predictions_invoice_key ON public.delay_predictions (invoice_id);
CREATE UNIQUE INDEX duplicate_flags_invoice_key ON public.duplicate_flags (invoice_id);
