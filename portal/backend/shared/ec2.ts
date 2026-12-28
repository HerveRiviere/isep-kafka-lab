import https from 'node:https';
import {
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type _InstanceType,
} from '@aws-sdk/client-ec2';

const ec2Client = new EC2Client({});

export interface UserDataParams {
  username: string;
  password: string;
  authToken: string;
  lifetimeMinutes: number;
  idleShutdownMinutes?: number | null;
}

/**
 * Generates an Ubuntu cloud-init script tailored for the pre-configured Amazon DCV AMI:
 * 1. Ensures the DCV user (default: "student") exists and updates its password via chpasswd.
 * 2. Configures a local-only (127.0.0.1:8444) Amazon DCV external auth-token-verifier so
 *    students can connect in 1 click via https://<IP>:8443/?authToken=<TOKEN>#lab.
 * 3. Schedules an OS-level poweroff fallback at lifetimeMinutes.
 * 4. Optionally installs a cron idle watchdog that shuts down after idleShutdownMinutes
 *    of zero active DCV connections (with a 15-minute boot grace period).
 * 5. Scrubs cloud-init user-data caches so credentials do not remain on disk.
 */
export function buildUbuntuDcvUserData(params: UserDataParams): string {
  const passwordB64 = Buffer.from(params.password, 'utf8').toString('base64');
  const tokenB64 = Buffer.from(params.authToken, 'utf8').toString('base64');
  const shutdownMinutes = Math.max(15, Math.round(params.lifetimeMinutes));
  const idleMinutes =
    typeof params.idleShutdownMinutes === 'number' && params.idleShutdownMinutes >= 10
      ? Math.round(params.idleShutdownMinutes)
      : null;

  const idleWatchdogBlock = idleMinutes
    ? `
# 4b. Install DCV idle watchdog (${idleMinutes} min without active DCV connection, 15 min boot grace)
cat <<'IDLEEOF' > /usr/local/bin/dcv-idle-watchdog.sh
#!/bin/bash
set -euo pipefail

IDLE_LIMIT=${idleMinutes}
STATE_FILE="/run/dcv-idle-minutes"

# Boot grace period: 15 minutes (900 seconds)
UPTIME_SEC=$(awk '{print int($1)}' /proc/uptime)
if [ "$UPTIME_SEC" -lt 900 ]; then
  echo 0 > "$STATE_FILE"
  exit 0
fi

CONNS=$(dcv describe-session lab --json 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('num-of-connections', 0))" 2>/dev/null || echo 0)
if [ "\${CONNS:-0}" -gt 0 ]; then
  echo 0 > "$STATE_FILE"
  exit 0
fi

PREV=$(cat "$STATE_FILE" 2>/dev/null || echo 0)
NEXT=$((PREV + 5))
echo "$NEXT" > "$STATE_FILE"

if [ "$NEXT" -ge "$IDLE_LIMIT" ]; then
  shutdown -h now "ISEP portal idle shutdown (\${IDLE_LIMIT}m with no DCV connections)"
fi
IDLEEOF
chmod 755 /usr/local/bin/dcv-idle-watchdog.sh

cat <<'CRONEOF' > /etc/cron.d/dcv-idle-watchdog
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin
*/5 * * * * root /usr/local/bin/dcv-idle-watchdog.sh
CRONEOF
chmod 644 /etc/cron.d/dcv-idle-watchdog
`
    : '';

  const script = `#!/bin/bash
set -euo pipefail

DCV_USER="${params.username}"
DCV_PASS="$(echo '${passwordB64}' | base64 -d)"
DCV_TOKEN="$(echo '${tokenB64}' | base64 -d)"

# 1. Ensure user exists and set per-session password via chpasswd
id -u "$DCV_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$DCV_USER"
printf '%s:%s\\n' "$DCV_USER" "$DCV_PASS" | chpasswd
unset DCV_PASS

# 2. Install local-only Amazon DCV auth-token-verifier (127.0.0.1:8444) for 1-click browser login
printf '%s' "$DCV_TOKEN" > /etc/dcv-auth-token
chmod 600 /etc/dcv-auth-token
unset DCV_TOKEN

cat <<'PYEOF' > /usr/local/bin/dcv-token-verifier.py
#!/usr/bin/env python3
import hmac
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN_FILE = "/etc/dcv-auth-token"
DCV_USER = "${params.username}"

with open(TOKEN_FILE, "r", encoding="utf-8") as f:
    EXPECTED_TOKEN = f.read().strip()

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8", errors="ignore")
        params = urllib.parse.parse_qs(body)
        token = params.get("authenticationToken", [""])[0]
        if EXPECTED_TOKEN and hmac.compare_digest(token, EXPECTED_TOKEN):
            resp = f'<auth result="yes"><username>{DCV_USER}</username></auth>'.encode("utf-8")
        else:
            resp = b'<auth result="no"><message>Invalid token</message></auth>'
        self.send_response(200)
        self.send_header("Content-Type", "application/xml")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def log_message(self, format, *args):
        return

if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8444), Handler).serve_forever()
PYEOF
chmod 700 /usr/local/bin/dcv-token-verifier.py

cat <<'SVCEOF' > /etc/systemd/system/dcv-token-verifier.service
[Unit]
Description=Local Amazon DCV Auth Token Verifier
Before=dcvserver.service

[Service]
Type=simple
ExecStart=/usr/bin/python3 /usr/local/bin/dcv-token-verifier.py
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
SVCEOF

systemctl daemon-reload
systemctl enable --now dcv-token-verifier.service

# 3. Wire auth-token-verifier in /etc/dcv/dcv.conf under [security] and restart dcvserver
python3 - <<'CFGPY'
import pathlib, re

conf_path = pathlib.Path("/etc/dcv/dcv.conf")
text = conf_path.read_text(encoding="utf-8") if conf_path.exists() else ""
line = 'auth-token-verifier="http://127.0.0.1:8444"'

# Remove existing commented or active auth-token-verifier lines
text = re.sub(r'^[#;\\s]*auth-token-verifier\\s*=.*$', '', text, flags=re.MULTILINE)

if re.search(r'^\\[security\\]', text, flags=re.MULTILINE):
    text = re.sub(r'^(\\[security\\]\\s*)$', r'\\1\\n' + line, text, count=1, flags=re.MULTILINE)
else:
    text = text.rstrip() + "\\n\\n[security]\\n" + line + "\\n"

conf_path.write_text(text, encoding="utf-8")
CFGPY

systemctl restart dcvserver || systemctl start dcvserver || true
sleep 3
dcv list-sessions 2>/dev/null | grep -q "Session: 'lab'" || /usr/local/bin/dcv-start-session || true

# 4. OS-level safety shutdown (paired with InstanceInitiatedShutdownBehavior=terminate)
shutdown -h +${shutdownMinutes} "ISEP portal automatic shutdown" || true
${idleWatchdogBlock}
# 5. Scrub user-data cache from cloud-init directory
rm -f /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instances/*/user-data.txt* 2>/dev/null || true
`;

  return Buffer.from(script, 'utf8').toString('base64');
}

export interface LaunchSpotParams {
  email: string;
  username: string;
  password: string;
  authToken: string;
  expiresAtIso: string;
  lifetimeMinutes: number;
  idleShutdownMinutes?: number | null;
}

export interface LaunchSpotResult {
  instanceId: string;
  publicIp: string | null;
  availabilityZone: string;
  instanceType: string;
}

export async function launchSpotInstance(params: LaunchSpotParams): Promise<LaunchSpotResult> {
  const launchTemplateId = process.env.LAUNCH_TEMPLATE_ID;
  const subnetIds = (process.env.SUBNET_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const primaryType = process.env.INSTANCE_TYPE ?? 't3.medium';
  const fallbackTypes = (process.env.FALLBACK_INSTANCE_TYPES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!launchTemplateId) {
    throw new Error('LAUNCH_TEMPLATE_ID is not configured');
  }
  if (subnetIds.length === 0) {
    throw new Error('SUBNET_IDS is not configured');
  }

  const userDataB64 = buildUbuntuDcvUserData({
    username: params.username,
    password: params.password,
    authToken: params.authToken,
    lifetimeMinutes: params.lifetimeMinutes,
    idleShutdownMinutes: params.idleShutdownMinutes,
  });

  const candidateTypes = [primaryType, ...fallbackTypes.filter((t) => t !== primaryType)];
  const emailTagSlug = params.email.split('@')[0]?.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'student';
  let lastError: unknown;

  for (const instanceType of candidateTypes) {
    for (const subnetId of subnetIds) {
      try {
        const res = await ec2Client.send(
          new RunInstancesCommand({
            LaunchTemplate: {
              LaunchTemplateId: launchTemplateId,
              Version: '$Latest',
            },
            InstanceType: instanceType as _InstanceType,
            SubnetId: subnetId,
            MinCount: 1,
            MaxCount: 1,
            UserData: userDataB64,
            TagSpecifications: [
              {
                ResourceType: 'instance',
                Tags: [
                  { Key: 'Name', Value: `isep-dcv-${emailTagSlug}` },
                  { Key: 'PortalManaged', Value: 'true' },
                  { Key: 'Project', Value: 'isep-dcv-portal' },
                  { Key: 'StudentEmail', Value: params.email },
                  { Key: 'ExpiresAt', Value: params.expiresAtIso },
                ],
              },
            ],
          }),
        );

        const inst = res.Instances?.[0];
        if (!inst?.InstanceId) {
          throw new Error('EC2 RunInstances returned no instance ID');
        }

        return {
          instanceId: inst.InstanceId,
          publicIp: inst.PublicIpAddress ?? null,
          availabilityZone: inst.Placement?.AvailabilityZone ?? 'unknown',
          instanceType: inst.InstanceType ?? instanceType,
        };
      } catch (err: unknown) {
        const e = err as { name?: string; Code?: string };
        const code = e.Code ?? e.name ?? '';
        lastError = err;
        if (
          code === 'InsufficientInstanceCapacity' ||
          code === 'Unsupported' ||
          code === 'SpotMaxPriceTooLow'
        ) {
          console.warn(`Capacity error (${code}) for ${instanceType} in ${subnetId}, trying next`);
          continue;
        }
        throw err;
      }
    }
  }

  throw lastError ?? new Error('Unable to allocate Spot capacity in any configured AZ');
}

export async function describeInstanceInfo(instanceId: string): Promise<{
  state: string;
  publicIp: string | null;
} | null> {
  try {
    const res = await ec2Client.send(
      new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
    );
    const inst = res.Reservations?.[0]?.Instances?.[0];
    if (!inst) return null;
    return {
      state: inst.State?.Name ?? 'unknown',
      publicIp: inst.PublicIpAddress ?? null,
    };
  } catch (err: unknown) {
    const e = err as { name?: string; Code?: string };
    if (e.name === 'InvalidInstanceID.NotFound' || e.Code === 'InvalidInstanceID.NotFound') {
      return null;
    }
    throw err;
  }
}

export async function checkDcvHealth(publicIp: string, timeoutMs = 2500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: publicIp,
        port: 8443,
        path: '/',
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 500);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => {
      resolve(false);
    });
    req.end();
  });
}

export async function terminateEc2Instance(instanceId: string): Promise<void> {
  try {
    await ec2Client.send(
      new TerminateInstancesCommand({ InstanceIds: [instanceId] }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string; Code?: string };
    if (e.name === 'InvalidInstanceID.NotFound' || e.Code === 'InvalidInstanceID.NotFound') {
      return;
    }
    throw err;
  }
}

export async function findExpiredManagedEc2Instances(nowMs: number): Promise<string[]> {
  const expiredIds: string[] = [];
  let nextToken: string | undefined;

  do {
    const res = await ec2Client.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: 'tag:PortalManaged', Values: ['true'] },
          { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] },
        ],
        NextToken: nextToken,
      }),
    );

    for (const reservation of res.Reservations ?? []) {
      for (const inst of reservation.Instances ?? []) {
        if (!inst.InstanceId) continue;
        const expiresTag = inst.Tags?.find((t) => t.Key === 'ExpiresAt')?.Value;
        const launchMs = inst.LaunchTime ? inst.LaunchTime.getTime() : 0;
        const fallbackExpiryMs = launchMs > 0 ? launchMs + 6 * 3600 * 1000 : 0;
        const expiresMs = expiresTag ? Date.parse(expiresTag) : fallbackExpiryMs;

        if (Number.isFinite(expiresMs) && expiresMs > 0 && expiresMs <= nowMs) {
          expiredIds.push(inst.InstanceId);
        }
      }
    }

    nextToken = res.NextToken;
  } while (nextToken);

  return expiredIds;
}
