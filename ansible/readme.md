# Ansible Provisioning (`isep-kafka-lab`)

## Amazon DCV Desktop & Apache Kafka KRaft Cluster on AWS EC2 Spot (Ubuntu 24.04 LTS)

This Ansible setup provisions low-cost AWS **EC2 Spot** Ubuntu 24.04 LTS instances (`x86_64` or `arm64`), installs a lightweight Linux desktop (**XFCE** by default, or **MATE**) with **Amazon DCV** (`Xdcv` virtual session, HTTPS web viewer + QUIC/UDP for the native client) and **Google Chrome** (`.deb`, `x86_64` only), and deploys an **Apache Kafka 4.4.0** cluster in **KRaft** mode (**1 dedicated controller** + **3 dedicated brokers** on ports `9092`, `9093`, `9094`) with **Prometheus 3.16.0** (`localhost:9090`) and **JMX Exporter 1.7.0**.

### Playbooks & Roles Overview

| File / Role | Purpose |
|---|---|
| [`site.yml`](site.yml) | End-to-end deployment: runs `provision_ec2.yml`, `install_dcv.yml`, `install_kafka.yml`, and `install_vscode.yml` |
| [`provision_ec2.yml`](provision_ec2.yml) | Provisions Security Group, Spot Launch Template, EC2 Spot instance(s), writes `inventory/inventory`, and waits for SSH |
| [`install_dcv.yml`](install_dcv.yml) | Standalone playbook installing XFCE/MATE + Google Chrome + Amazon DCV on hosts in `[isep-kafka]` |
| [`install_kafka.yml`](install_kafka.yml) | Standalone playbook installing OpenJDK 21 + Apache Kafka 4.4.0 (KRaft controller + 3 brokers) + Prometheus 3.16.0 / JMX Exporter on hosts in `[isep-kafka]` |
| [`install_vscode.yml`](install_vscode.yml) | Standalone playbook installing 2 GB swap, Gradle 8.14.3, VS Code + Java Extension Pack, and the student lab workspace on hosts in `[isep-kafka]` |
| [`destroy_ec2.yml`](destroy_ec2.yml) | Terminates tagged EC2 Spot instance(s) and removes Launch Template, Security Group, and generated inventory |
| `roles/ec2_spot` | Declarative AWS EC2 Spot provisioning & teardown using `amazon.aws` |
| `roles/dcv` | Idempotent Ubuntu 24.04 desktop + Amazon DCV setup (`ansible.builtin` only) |
| `roles/kafka` | Idempotent Apache Kafka 4.4.0 KRaft cluster (`kafka-controller` on `9099` + `kafka-1`/`kafka-2`/`kafka-3` on `9092`/`9093`/`9094`) + Prometheus (`9090`) & JMX Exporter (`9192`–`9194`, `9199`) |
| `roles/vscode` | Idempotent VS Code + Java Pack + Gradle 8.14.3 + 2 GB swap + `isep-kafka-lab` workspace & Desktop shortcut |

### Prerequisites

1. **Install Python dependencies and the `amazon.aws` collection** (from WSL / Linux / macOS):
   ```bash
   cd ansible
   pip install -r requirements.txt
   ansible-galaxy collection install -r requirements.yml
   ```
   *(If you only run `install_dcv.yml` or `install_kafka.yml` against existing instances, no external collection or `boto3` is needed.)*

2. **Configure AWS credentials** (default region `eu-west-3`):
   ```bash
   aws configure
   ```

### Quick Start (End-to-End with EC2 Spot)

1. **Provision Spot instance + install Amazon DCV & Kafka KRaft cluster in one command**:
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

3. **Verify the Kafka KRaft cluster and Prometheus monitoring on the instance**:
   ```bash
   sudo systemctl status prometheus kafka-controller kafka-1 kafka-2 kafka-3
   kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status
   kafka-cluster.sh list-endpoints --bootstrap-server localhost:9092
   # Prometheus web UI (from Google Chrome inside the DCV desktop):
   # http://localhost:9090
   ```

4. **Clean up all AWS resources when done**:
   ```bash
   ansible-playbook destroy_ec2.yml
   ```
   *(Add `-e "ec2_key_name=isep-kafka-dcv-key" -e "ec2_delete_key_pair=true"` if you auto-created a temporary key pair.)*

### Running Playbooks Separately

- **Provision EC2 Spot only** (generates `inventory/inventory`):
  ```bash
  ansible-playbook provision_ec2.yml -e "ec2_key_name=my_key" -e "ec2_ssh_private_key_file=~/.ssh/my_key.pem"
  ```
- **Run Amazon DCV install only** (uses `inventory/inventory` generated above or copied from [`inventory.example`](inventory.example)):
  ```bash
  ansible all -m ping
  ansible-playbook install_dcv.yml
  ```
- **Run Apache Kafka KRaft install only**:
  ```bash
  ansible-playbook install_kafka.yml
  ```

### Useful Variable Overrides

Defaults are defined in [`roles/ec2_spot/defaults/main.yml`](roles/ec2_spot/defaults/main.yml), [`roles/dcv/defaults/main.yml`](roles/dcv/defaults/main.yml), and [`roles/kafka/defaults/main.yml`](roles/kafka/defaults/main.yml):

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
