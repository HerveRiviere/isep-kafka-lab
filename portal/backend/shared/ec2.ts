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
  lifetimeHours: number;
}

/**
 * Generates an Ubuntu cloud-init script tailored for the pre-configured Amazon DCV AMI:
 * 1. Ensures the DCV user (default: "student") exists and updates its password via chpasswd.
 * 2. Schedules an OS-level poweroff fallback at lifetimeHours * 60 minutes.
 * 3. Scrubs cloud-init user-data caches so credentials do not remain on disk.
 */
export function buildUbuntuDcvUserData(params: UserDataParams): string {
  const passwordB64 = Buffer.from(params.password, 'utf8').toString('base64');
  const shutdownMinutes = Math.max(1, Math.round(params.lifetimeHours * 60));

  const script = `#!/bin/bash
set -euo pipefail

DCV_USER="${params.username}"
DCV_PASS="$(echo '${passwordB64}' | base64 -d)"

# 1. Ensure user exists and set per-session password via chpasswd
id -u "$DCV_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$DCV_USER"
printf '%s:%s\\n' "$DCV_USER" "$DCV_PASS" | chpasswd
unset DCV_PASS

# 2. Ensure Amazon DCV service is active
systemctl is-active --quiet dcvserver || systemctl start dcvserver || true

# 3. OS-level 6h safety shutdown (paired with InstanceInitiatedShutdownBehavior=terminate)
shutdown -h +${shutdownMinutes} "ISEP portal automatic shutdown" || true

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
  const primaryType = process.env.INSTANCE_TYPE ?? 't3.medium';
  const fallbackTypes = (process.env.FALLBACK_INSTANCE_TYPES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
    lifetimeHours,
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
