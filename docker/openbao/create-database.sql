-- OpenBao's own database and role in the Postgres Kodus runs, so the product
-- backup covers the vault. Idempotent; run as an admin with psql -v pw=<password>.
-- OpenBao creates its tables (openbao_kv_store, and openbao_ha_locks for HA) at
-- its first start, as the owner of this database (no other grant is needed;
-- checked with a non-superuser role by testopenbao.Start). No NOSUPERUSER: a
-- managed admin (RDS) may not touch that attribute, and CREATE ROLE never grants it.
SELECT 'CREATE ROLE openbao LOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'openbao')\gexec

ALTER ROLE openbao WITH LOGIN NOCREATEDB NOCREATEROLE PASSWORD :'pw';

SELECT 'CREATE DATABASE kodus_openbao OWNER openbao'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'kodus_openbao')\gexec

REVOKE ALL ON DATABASE kodus_openbao FROM PUBLIC;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE kodus_openbao TO openbao;
