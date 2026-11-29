# Ansible Provisioning (`isep-kafka-lab`)

## Amazon DCV Desktop on AWS EC2 Spot (Ubuntu 24.04 LTS)

This Ansible setup provisions low-cost AWS **EC2 Spot** Ubuntu 24.04 LTS instances (`x86_64` or `arm64`) and installs a lightweight Linux desktop (**XFCE** by default, or **MATE**) with **Amazon DCV** (`Xdcv` virtual session, HTTPS web viewer + QUIC/UDP for the native client) and **Google Chrome** (`.deb`, `x86_64` only).

> **Roadmap**: The `kafka` role will be migrated to Ubuntu 24.04 and integrated into `install_dcv.yml` / `site.yml` in a subsequent step.

### Playbooks & Roles Overview

| File / Role | Purpose |
|---|---|
| [`site.yml`](site.yml) | End-to-end deployment: runs `provision_ec2.yml` then `install_dcv.yml` |
| [`provision_ec2.yml`](provision_ec2.yml) | Provisions Security Group, Spot Launch Template, EC2 Spot instance(s), writes `inventory/inventory`, and waits for SSH |
| [`install_dcv.yml`](install_dcv.yml) | Standalone playbook installing XFCE/MATE + Google Chrome + Amazon DCV on hosts in `[isep-kafka]` |
| [`destroy_ec2.yml`](destroy_ec2.yml) | Terminates tagged EC2 Spot instance(s) and removes Launch Template, Security Group, and generated inventory |
| `roles/ec2_spot` | Declarative AWS EC2 Spot provisioning & teardown using `amazon.aws` |
| `roles/dcv` | Idempotent Ubuntu 24.04 desktop + Amazon DCV setup (`ansible.builtin` only) |

### Prerequisites

1. **Install Python dependencies and the `amazon.aws` collection** (from WSL / Linux / macOS):
   ```bash
   cd ansible
   pip install -r requirements.txt
   ansible-galaxy collection install -r requirements.yml
   ```
   *(If you only run `install_dcv.yml` against existing instances, no external collection or `boto3` is needed.)*

2. **Configure AWS credentials** (default region `eu-west-3`):
   ```bash
   aws configure
   ```

### Quick Start (End-to-End with EC2 Spot)

1. **Provision Spot instance + install Amazon DCV in one command**:
   ```bash
   cd ansible
   ansible-playbook site.yml
   ```
   Ansible will interactively prompt for:
   - `ec2_key_name`: AWS EC2 SSH key pair name (e.g. `my_key`)
   - `ec2_ssh_private_key_file`: local path to your `.pem` file (e.g. `~/.ssh/my_key.pem`; leave empty if using SSH agent or `ec2_create_key_pair=true`)
   - `dcv_user`: Linux username for the DCV session (default: `ubuntu`; created automatically if it does not exist)
   - `dcv_password`: password for the DCV session user (masked + confirmation)

   Or pass the key pair non-interactively / let Ansible **auto-create a temporary key pair** under `inventory/` (gitignored):
   ```bash
   ansible-playbook site.yml -e "ec2_key_name=my_key" -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem"
   # Or auto-create a temporary key pair:
   ansible-playbook site.yml -e "ec2_key_name=isep-kafka-dcv-key" -e "ec2_create_key_pair=true"
   ```

2. **Connect to the desktop**:
   - **Web browser** (Chrome, Edge, Firefox): `https://<EC2_PUBLIC_IP>:8443` *(accept the self-signed TLS certificate warning)*
   - **Native Amazon DCV client** (recommended for best fluidity over QUIC/UDP): `<EC2_PUBLIC_IP>:8443`

3. **Clean up all AWS resources when done**:
   ```bash
   ansible-playbook destroy_ec2.yml
   ```
   *(Add `-e "ec2_key_name=isep-kafka-dcv-key" -e "ec2_delete_key_pair=true"` if you auto-created a temporary key pair.)*

### Running Provisioning and Configuration Separately

- **Provision EC2 Spot only** (generates `inventory/inventory`):
  ```bash
  ansible-playbook provision_ec2.yml -e "ec2_key_name=my_key" -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem"
  ```
- **Run Amazon DCV install only** (uses `inventory/inventory` generated above or copied from [`inventory.example`](inventory.example)):
  ```bash
  ansible all -m ping
  ansible-playbook install_dcv.yml
  ```

### Useful Variable Overrides

Defaults are defined in [`roles/ec2_spot/defaults/main.yml`](roles/ec2_spot/defaults/main.yml) and [`roles/dcv/defaults/main.yml`](roles/dcv/defaults/main.yml):

- **Non-interactive DCV credentials**:
  ```bash
  ansible-playbook site.yml \
    -e "ec2_key_name=my_key" \
    -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem" \
    -e "dcv_user=student" \
    -e "dcv_password=ChangeMe!"
  ```
- **Set French AZERTY keyboard**:
  ```bash
  ansible-playbook site.yml \
    -e "ec2_key_name=my_key" \
    -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem" \
    -e "dcv_keyboard_layout=fr"
  ```
- **Use Graviton ARM64 (`t4g.medium`) Spot instance**:
  ```bash
  ansible-playbook site.yml \
    -e "ec2_key_name=my_key" \
    -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem" \
    -e "ec2_instance_type=t4g.medium" \
    -e "ec2_architecture=arm64"
  ```
- **Launch multiple student instances & install MATE instead of XFCE**:
  ```bash
  ansible-playbook site.yml \
    -e "ec2_key_name=my_key" \
    -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem" \
    -e "ec2_instance_count=3" \
    -e "dcv_desktop_env=mate"
  ```
