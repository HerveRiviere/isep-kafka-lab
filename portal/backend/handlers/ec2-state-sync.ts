import {
  getInstanceById,
  listInstances,
  markInstanceTerminated,
  refundStudentSession,
  setInstancePublicIp,
} from '../shared/dynamodb.js';
import {
  describeInstanceInfo,
  findExpiredManagedEc2Instances,
  terminateEc2Instance,
} from '../shared/ec2.js';
import { cancelAutoTermination } from '../shared/scheduler.js';
import { TERMINAL_STATUSES } from '../shared/types.js';

interface SchedulerEvent {
  action: 'EXPIRE_INSTANCE' | 'SWEEP_EXPIRED';
  instanceId?: string;
}

interface Ec2StateChangeEvent {
  source: 'aws.ec2';
  'detail-type': string;
  detail: {
    'instance-id': string;
    state?: string;
    'instance-action'?: string;
  };
}

type LifecycleEvent = SchedulerEvent | Ec2StateChangeEvent;

function isEc2Event(event: LifecycleEvent): event is Ec2StateChangeEvent {
  return 'source' in event && event.source === 'aws.ec2';
}

async function expireInstance(instanceId: string): Promise<void> {
  console.log(`Expiring instance ${instanceId} (6h lifetime reached)`);
  const record = await getInstanceById(instanceId);
  await terminateEc2Instance(instanceId);
  if (record) {
    await cancelAutoTermination(record.scheduleName);
    await markInstanceTerminated(instanceId, 'EXPIRED');
  }
}

async function sweepExpiredInstances(): Promise<void> {
  const nowMs = Date.now();
  const toTerminate = new Set<string>();

  // 1. Check EC2 directly via PortalManaged tag (catches orphaned instances even if DB record is missing)
  const ec2Expired = await findExpiredManagedEc2Instances(nowMs);
  for (const id of ec2Expired) {
    toTerminate.add(id);
  }

  // 2. Check DynamoDB active instances past expiresAt
  const dbInstances = await listInstances(200);
  for (const inst of dbInstances) {
    if (TERMINAL_STATUSES.has(inst.status)) continue;
    const expiresMs = Date.parse(inst.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      toTerminate.add(inst.instanceId);
    }
  }

  console.log(`Sweeper found ${toTerminate.size} expired instance(s)`);

  for (const instanceId of toTerminate) {
    try {
      await expireInstance(instanceId);
    } catch (err) {
      console.error(`Sweeper failed to expire ${instanceId}`, err);
    }
  }
}

async function handleEc2Event(event: Ec2StateChangeEvent): Promise<void> {
  const instanceId = event.detail?.['instance-id'];
  if (!instanceId) return;

  const record = await getInstanceById(instanceId);
  if (!record) {
    // Not a portal-managed instance
    return;
  }

  if (event['detail-type'] === 'EC2 Spot Instance Interruption Warning') {
    console.log(`Spot interruption warning for ${instanceId}`);
    await cancelAutoTermination(record.scheduleName);
    const transitioned = await markInstanceTerminated(instanceId, 'SPOT_INTERRUPTED');
    if (transitioned) {
      await refundStudentSession(record.email);
    }
    return;
  }

  const state = event.detail.state;
  if (state === 'running') {
    const info = await describeInstanceInfo(instanceId);
    if (info?.publicIp) {
      await setInstancePublicIp(instanceId, info.publicIp, record.authToken);
      console.log(`Instance ${instanceId} assigned IP ${info.publicIp} (awaiting DCV healthcheck)`);
    }
  } else if (state === 'terminated') {
    console.log(`Instance ${instanceId} transitioned to terminated`);
    await cancelAutoTermination(record.scheduleName);
    await markInstanceTerminated(instanceId, 'TERMINATED');
  }
}

export const handler = async (event: LifecycleEvent): Promise<void> => {
  if (isEc2Event(event)) {
    await handleEc2Event(event);
    return;
  }

  if (event.action === 'EXPIRE_INSTANCE' && event.instanceId) {
    await expireInstance(event.instanceId);
    return;
  }

  if (event.action === 'SWEEP_EXPIRED') {
    await sweepExpiredInstances();
    return;
  }

  console.warn('Ignored unknown lifecycle event', event);
};
