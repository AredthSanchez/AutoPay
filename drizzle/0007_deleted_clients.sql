-- Remember removed client emails so historical invoices do not recreate their profiles.
-- Only adding a client explicitly clears this marker; invoice history stays unchanged.
CREATE TABLE deleted_clients (
  business TEXT NOT NULL,
  email TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (business, email)
);
