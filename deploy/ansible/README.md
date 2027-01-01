# Umi VPS Ansible Hardening (`deploy/ansible`)

Idempotent baseline provisioning for the single production VPS.

## Prerequisites

1. Install Ansible and `community.general`:
   ```bash
   ansible-galaxy collection install community.general
   ```
2. Copy `inventory.example.ini` to `inventory.ini` (gitignored) and fill in host values.
3. Store `wg0_private_key` (and optional `wg0_peer_preshared_key`) in Ansible Vault — never commit real keys.

## Two-Phase SSH Lockout-Safe Rollout

**Phase 1 — Provision host, Docker, slices, `hermes`, WireGuard, UFW (`TCP/22` stays open):**

```bash
ansible-playbook -i inventory.ini site.yml \
  -e wireguard_enabled=true \
  -e @vault.yml
```

**Verify WireGuard before closing public SSH:**

```bash
# From operator workstation after bringing up local wg0:
ssh juan@10.88.0.1 "sudo wg show wg0 latest-handshakes && sudo ip -4 addr show dev wg0"
```

**Phase 2 — Lock SSH to `wg0` only:**

```bash
ansible-playbook -i inventory.ini site.yml \
  -e wireguard_enabled=true \
  -e close_public_ssh=true \
  -e @vault.yml
```

The playbook asserts both `wg0_ipv4` is bound on `wg0` AND a non-zero WireGuard handshake exists before removing public `22/tcp` from UFW or binding `sshd` to `wg0_ipv4`.

## CrowdSec

Disabled by default (`crowdsec_enabled=false`) so fresh runs do not pull external packagecloud repos unexpectedly. Enable with:

```bash
ansible-playbook -i inventory.ini site.yml -e crowdsec_enabled=true
```

After install, install relevant parsers/collections (`crowdsecurity/linux`, `crowdsecurity/sshd`, `crowdsecurity/caddy`) and optionally enroll the agent in CrowdSec Console.

## Day-0 Cleanup

Run `scripts/day0-cleanup.sh` in default `--dry-run` mode first:

```bash
./scripts/day0-cleanup.sh
./scripts/day0-cleanup.sh --apply
```

`/home/juan/*.dump` and `/home/juan/.umi-*` are **never** removed unless `--confirm-secrets-in-mfa` is explicitly passed alongside `--apply`.
