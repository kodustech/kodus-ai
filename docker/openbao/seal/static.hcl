# Dev and self-hosted seal: static key auto-unseal, the 32-byte key the
# installer generates once and keeps apart from the database backup
# (https://openbao.org/docs/configuration/seal/static/). Losing it loses the
# vault; leaked with a database backup, it opens every org secret.
seal "static" {
  current_key_id = "kodus-runtime-1"
  current_key    = "file:///openbao/secrets/unseal.key"
}
