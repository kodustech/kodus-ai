# Kodus Cloud seal: AWS KMS through the kms-aws KMS plugin (the cloud seals left
# the OpenBao binary in 2.7.0). Only with the image of docker/openbao/Dockerfile,
# which carries the plugin, verified at build time, in plugin_directory: nothing
# is downloaded when OpenBao starts. The plugin name and the seal name match.
#
# From the environment, so this file holds nothing of one deployment:
#   VAULT_AWSKMS_SEAL_KEY_ID   the KMS key id, ARN or alias
#   AWS_REGION                 the key's region
#   credentials                the task or instance role (kms:Encrypt,
#                              kms:Decrypt, kms:DescribeKey); never keys here
plugin_directory = "/openbao/plugins"

plugin "kms" "awskms" {
  command = "openbao-plugin-kms-aws"
}

seal "awskms" {
}
