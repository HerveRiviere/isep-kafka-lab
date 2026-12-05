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
  sessionType: 'console' | 'virtual';
  lifetimeHours: number;
}

/**
 * Generates an Ubuntu cloud-init script that:
 * 1. Creates the student Linux user with the generated password (decoded safely from base64).
 * 2. Configures & starts an Amazon DCV session (console or virtual) for that user.
 * 3. Schedules an OS-level poweroff fallback at lifetimeHours * 60 minutes.
 * 4. Scrubs cloud-init user-data caches so credentials do not remain on disk.
 */
export function buildUbuntuDcvUserData(params: UserDataParams): string {
  const passwordB64 = Buffer.from(params.password, 'utf8').toString('base64');
  const shutdownMinutes = Math.max(1, Math.round(params.lifetimeHours * 60));

  const dcvBlock =
    params.sessionType === 'virtual'
      ? `
systemctl enable --now dcvserver || true
sleep 3
dcv close-session student-session 2>/dev/null || true
dcv create-session --type=virtual --owner "$DCV_USER" --user "$DCV_USER" student-session || true
`
      : `
# Configure Amazon DCV automatic console session for the created student user
if [ -f /etc/dcv/dcv.conf ]; then
  if grep -q '^\\[session-management/automatic-console-session\\]' /etc/dcv/dcv.conf; then
    sed -i '/^\\[session-management\\/automatic-console-session\\]/,/^\\[/ s/^owner=.*/owner="'"$DCV_USER"'"/' /etc/dcv/dcv.conf
    grep -q '^owner=' /etc/dcv/dcv.conf || sed -i '/^\\[session-management\\/automatic-console-session\\]/a owner="'"$DCV_USER"'"' /etc/dcv/dcv.conf
  else
    printf '\\n[session-management/automatic-console-session]\\nowner="%s"\\n' "$DCV_USER" >> /etc/dcv/dcv.conf
  fi
fi
systemctl enable dcvserver || true
systemctl restart dcvserver || true
sleep 3
# Ensure a console session exists even if automatic-console-session is disabled in the AMI
dcv list-sessions 2>/dev/null | grep -q 'console' || dcv create-session --type=console --owner "$DCV_USER" console || true
`;

  const script = `#!/bin/bash
set -euo pipefail

DCV_USER="${params.username}"
DCV_PASS="$(echo '${passwordB64}' | base64 -d)"

# 1. Create student OS account (non-sudo by default)
if ! id -u "$DCV_USER" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "$DCV_USER"
fi
for grp in video render audio plugdev; do
  getent group "$grp" >/dev/null 2>&1 && usermod -aG "$grp" "$DCV_USER" || true
done
printf '%s:%s\\n' "$DCV_USER" "$DCV_PASS" | chpasswd
unset DCV_PASS

# 2. Configure and start Amazon DCV session
${dcvBlock.trim()}

# 3. OS-level 6h safety shutdown (paired with InstanceInitiatedShutdownBehavior=terminate)
shutdown -h +${shutdownMinutes} "ISEP portal 6h automatic shutdown" || true

# 4. Scrub user-data cache from cloud-init directory
rm -f /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instances/*/user-data.txt* 2>/dev/null || true
`;

  return Buffer.from(script, 'utf8').toString('base64');
}

export interface LaunchSpotParams {
  email: string;
  username: string;
  password: string;
  expiresAtIso: string;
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
  const primaryType = process.env.INSTANCE_TYPE ?? 'g4dn.xlarge';
  const fallbackTypes = (process.env.FALLBACK_INSTANCE_TYPES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const sessionType = process.env.DCV_SESSION_TYPE === 'virtual' ? 'virtual' : 'console';
  const lifetimeHours = Number(process.env.INSTANCE_LIFETIME_HOURS ?? '6');

  if (!launchTemplateId) {
    throw new Error('LAUNCH_TEMPLATE_ID is not configured');
  }
  if (subnetIds.length === 0) {
    throw new Error('SUBNET_IDS is not configured');
  }

  const userDataB64 = buildUbuntuDcvUserData({
    username: params.username,
    password: params.password,
    sessionType,
    lifetimeHours,
  });

  const candidateTypes = [primaryType, ...fallbackTypes.filter((t) => t !== primaryType)];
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
                  { Key: 'Name', Value: `isep-dcv-${params.username}` },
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
        // Retry in next AZ/type only for Spot capacity errors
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
