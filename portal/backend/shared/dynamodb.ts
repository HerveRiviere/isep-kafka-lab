import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  InstanceRecord,
  InstanceStatus,
  ParsedStudentInput,
  PortalConfigRecord,
  StudentRecord,
} from './types.js';
import {
  hashStudentNumber,
  normalizeEmail,
  studentNumberHint,
} from './validation.js';

const ddbClient = new DynamoDBClient({});
export const docClient = DynamoDBDocumentClient.from(ddbClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});

const GSI1_NAME = 'GSI1';
const CONFIG_PK = 'CONFIG#PORTAL';
const CONFIG_SK = 'META';
const COUNTER_PK = 'COUNTER#GLOBAL';
const COUNTER_SK = 'ACTIVE';

function tableName(): string {
  const name = process.env.TABLE_NAME;
  if (!name) throw new Error('TABLE_NAME environment variable is not configured');
  return name;
}

export async function getPortalConfig(defaultMaxInstances = 45): Promise<PortalConfigRecord> {
  const res = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: CONFIG_PK, SK: CONFIG_SK },
    }),
  );

  if (!res.Item) {
    return {
      isOpen: true,
      sessionCode: null,
      maxInstances: defaultMaxInstances,
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    isOpen: Boolean(res.Item.isOpen),
    sessionCode: typeof res.Item.sessionCode === 'string' && res.Item.sessionCode.length > 0
      ? res.Item.sessionCode
      : null,
    maxInstances:
      typeof res.Item.maxInstances === 'number' && res.Item.maxInstances > 0
        ? res.Item.maxInstances
        : defaultMaxInstances,
    updatedAt: String(res.Item.updatedAt ?? new Date().toISOString()),
  };
}

export async function updatePortalConfig(
  patch: Partial<Pick<PortalConfigRecord, 'isOpen' | 'sessionCode' | 'maxInstances'>>,
  defaultMaxInstances = 45,
): Promise<PortalConfigRecord> {
  const current = await getPortalConfig(defaultMaxInstances);
  const next: PortalConfigRecord = {
    isOpen: patch.isOpen !== undefined ? patch.isOpen : current.isOpen,
    sessionCode:
      patch.sessionCode !== undefined
        ? patch.sessionCode && patch.sessionCode.trim().length > 0
          ? patch.sessionCode.trim()
          : null
        : current.sessionCode,
    maxInstances:
      patch.maxInstances !== undefined && patch.maxInstances > 0
        ? Math.min(Math.floor(patch.maxInstances), 200)
        : current.maxInstances,
    updatedAt: new Date().toISOString(),
  };

  await docClient.send(
    new PutCommand({
      TableName: tableName(),
      Item: {
        PK: CONFIG_PK,
        SK: CONFIG_SK,
        ...next,
      },
    }),
  );

  return next;
}

export async function getStudent(emailRaw: string): Promise<StudentRecord | null> {
  const email = normalizeEmail(emailRaw);
  const res = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: `STUDENT#${email}`, SK: 'PROFILE' },
    }),
  );
  if (!res.Item) return null;
  return {
    email: String(res.Item.email),
    studentNumberHash: String(res.Item.studentNumberHash),
    studentNumberHint: String(res.Item.studentNumberHint ?? '****'),
    fullName: res.Item.fullName ? String(res.Item.fullName) : undefined,
    failedAttempts: Number(res.Item.failedAttempts ?? 0),
    lockedUntil: res.Item.lockedUntil ? String(res.Item.lockedUntil) : null,
    createdAt: String(res.Item.createdAt),
    updatedAt: String(res.Item.updatedAt),
  };
}

export async function listStudents(): Promise<StudentRecord[]> {
  const items: StudentRecord[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName(),
        IndexName: GSI1_NAME,
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': 'STUDENT' },
        ExclusiveStartKey: lastKey,
      }),
    );

    for (const item of res.Items ?? []) {
      items.push({
        email: String(item.email),
        studentNumberHash: String(item.studentNumberHash),
        studentNumberHint: String(item.studentNumberHint ?? '****'),
        fullName: item.fullName ? String(item.fullName) : undefined,
        failedAttempts: Number(item.failedAttempts ?? 0),
        lockedUntil: item.lockedUntil ? String(item.lockedUntil) : null,
        createdAt: String(item.createdAt),
        updatedAt: String(item.updatedAt),
      });
    }
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

export async function upsertStudents(
  students: ParsedStudentInput[],
  signingSecret: string,
): Promise<number> {
  const now = new Date().toISOString();
  let count = 0;

  for (const s of students) {
    const email = normalizeEmail(s.email);
    const hash = hashStudentNumber(s.studentNumber, signingSecret);
    const hint = studentNumberHint(s.studentNumber);

    await docClient.send(
      new PutCommand({
        TableName: tableName(),
        Item: {
          PK: `STUDENT#${email}`,
          SK: 'PROFILE',
          GSI1PK: 'STUDENT',
          GSI1SK: email,
          email,
          studentNumberHash: hash,
          studentNumberHint: hint,
          fullName: s.fullName,
          failedAttempts: 0,
          lockedUntil: null,
          createdAt: now,
          updatedAt: now,
        },
      }),
    );
    count++;
  }

  return count;
}

export async function deleteStudent(emailRaw: string): Promise<void> {
  const email = normalizeEmail(emailRaw);
  await docClient.send(
    new DeleteCommand({
      TableName: tableName(),
      Key: { PK: `STUDENT#${email}`, SK: 'PROFILE' },
    }),
  );
}

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export async function recordFailedLogin(emailRaw: string): Promise<{ locked: boolean }> {
  const email = normalizeEmail(emailRaw);
  const current = await getStudent(email);
  if (!current) return { locked: false };

  const attempts = current.failedAttempts + 1;
  const locked = attempts >= MAX_FAILED_LOGIN_ATTEMPTS;
  const lockedUntil = locked ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null;

  await docClient.send(
    new UpdateCommand({
      TableName: tableName(),
      Key: { PK: `STUDENT#${email}`, SK: 'PROFILE' },
      UpdateExpression: 'SET failedAttempts = :attempts, lockedUntil = :lockedUntil, updatedAt = :now',
      ExpressionAttributeValues: {
        ':attempts': attempts,
        ':lockedUntil': lockedUntil,
        ':now': new Date().toISOString(),
      },
    }),
  );

  return { locked };
}

export async function resetStudentLock(emailRaw: string): Promise<void> {
  const email = normalizeEmail(emailRaw);
  await docClient.send(
    new UpdateCommand({
      TableName: tableName(),
      Key: { PK: `STUDENT#${email}`, SK: 'PROFILE' },
      UpdateExpression: 'SET failedAttempts = :zero, lockedUntil = :nullVal, updatedAt = :now',
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: {
        ':zero': 0,
        ':nullVal': null,
        ':now': new Date().toISOString(),
      },
    }),
  );
}

export async function getActiveCount(): Promise<number> {
  const res = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: COUNTER_PK, SK: COUNTER_SK },
    }),
  );
  const count = Number(res.Item?.activeCount ?? 0);
  return Math.max(0, count);
}

export async function getActiveInstanceForEmail(emailRaw: string): Promise<InstanceRecord | null> {
  const email = normalizeEmail(emailRaw);
  const lockRes = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: `EMAIL#${email}`, SK: 'ACTIVE' },
    }),
  );

  const instanceId = lockRes.Item?.instanceId;
  if (typeof instanceId !== 'string' || instanceId.startsWith('PENDING#')) {
    return null;
  }

  return getInstanceById(instanceId);
}

export async function getInstanceById(instanceId: string): Promise<InstanceRecord | null> {
  const res = await docClient.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: `INSTANCE#${instanceId}`, SK: 'META' },
    }),
  );
  if (!res.Item) return null;
  return mapItemToInstance(res.Item);
}

export async function listInstances(limit = 200): Promise<InstanceRecord[]> {
  const items: InstanceRecord[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName(),
        IndexName: GSI1_NAME,
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': 'INSTANCE' },
        ScanIndexForward: false,
        Limit: Math.min(100, limit - items.length),
        ExclusiveStartKey: lastKey,
      }),
    );

    for (const item of res.Items ?? []) {
      items.push(mapItemToInstance(item));
    }
    lastKey = res.LastEvaluatedKey;
  } while (lastKey && items.length < limit);

  return items;
}

function mapItemToInstance(item: Record<string, unknown>): InstanceRecord {
  return {
    instanceId: String(item.instanceId),
    email: String(item.email),
    username: String(item.username),
    password: String(item.password),
    authToken: typeof item.authToken === 'string' ? item.authToken : undefined,
    publicIp: typeof item.publicIp === 'string' ? item.publicIp : null,
    dcvUrl: typeof item.dcvUrl === 'string' ? item.dcvUrl : null,
    status: String(item.status) as InstanceStatus,
    instanceType: String(item.instanceType),
    availabilityZone: String(item.availabilityZone),
    createdAt: String(item.createdAt),
    expiresAt: String(item.expiresAt),
    terminatedAt: typeof item.terminatedAt === 'string' ? item.terminatedAt : null,
    scheduleName: String(item.scheduleName),
  };
}

export type ReserveSlotResult =
  | { ok: true; reservationId: string }
  | { ok: false; reason: 'ALREADY_HAS_INSTANCE' | 'GLOBAL_CAP_REACHED' };

/**
 * Atomically reserves 1 instance slot for the student and increments the global active counter.
 */
export async function reserveInstanceSlot(
  emailRaw: string,
  maxInstances: number,
  reservationId: string,
): Promise<ReserveSlotResult> {
  const email = normalizeEmail(emailRaw);
  const now = new Date().toISOString();

  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: tableName(),
              Item: {
                PK: `EMAIL#${email}`,
                SK: 'ACTIVE',
                instanceId: `PENDING#${reservationId}`,
                createdAt: now,
              },
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          {
            Update: {
              TableName: tableName(),
              Key: { PK: COUNTER_PK, SK: COUNTER_SK },
              UpdateExpression: 'ADD activeCount :one SET updatedAt = :now',
              ConditionExpression: 'attribute_not_exists(activeCount) OR activeCount < :max',
              ExpressionAttributeValues: {
                ':one': 1,
                ':max': maxInstances,
                ':now': now,
              },
            },
          },
        ],
      }),
    );
    return { ok: true, reservationId };
  } catch (err: unknown) {
    const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
    if (e.name === 'TransactionCanceledException' && Array.isArray(e.CancellationReasons)) {
      if (e.CancellationReasons[0]?.Code === 'ConditionalCheckFailed') {
        return { ok: false, reason: 'ALREADY_HAS_INSTANCE' };
      }
      if (e.CancellationReasons[1]?.Code === 'ConditionalCheckFailed') {
        return { ok: false, reason: 'GLOBAL_CAP_REACHED' };
      }
    }
    throw err;
  }
}

export async function rollbackReservation(emailRaw: string, reservationId: string): Promise<void> {
  const email = normalizeEmail(emailRaw);
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: tableName(),
              Key: { PK: `EMAIL#${email}`, SK: 'ACTIVE' },
              ConditionExpression: 'instanceId = :pending',
              ExpressionAttributeValues: { ':pending': `PENDING#${reservationId}` },
            },
          },
          {
            Update: {
              TableName: tableName(),
              Key: { PK: COUNTER_PK, SK: COUNTER_SK },
              UpdateExpression: 'ADD activeCount :negOne SET updatedAt = :now',
              ConditionExpression: 'activeCount > :zero',
              ExpressionAttributeValues: {
                ':negOne': -1,
                ':zero': 0,
                ':now': new Date().toISOString(),
              },
            },
          },
        ],
      }),
    );
  } catch (err) {
    console.error('Failed to rollback reservation', err);
  }
}

export async function finalizeInstanceCreation(
  record: InstanceRecord,
  reservationId: string,
): Promise<void> {
  const email = normalizeEmail(record.email);
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: tableName(),
            Item: {
              PK: `INSTANCE#${record.instanceId}`,
              SK: 'META',
              GSI1PK: 'INSTANCE',
              GSI1SK: record.createdAt,
              ...record,
              email,
            },
          },
        },
        {
          Update: {
            TableName: tableName(),
            Key: { PK: `EMAIL#${email}`, SK: 'ACTIVE' },
            UpdateExpression: 'SET instanceId = :id',
            ConditionExpression: 'instanceId = :pending',
            ExpressionAttributeValues: {
              ':id': record.instanceId,
              ':pending': `PENDING#${reservationId}`,
            },
          },
        },
      ],
    }),
  );
}

export async function setInstancePublicIp(
  instanceId: string,
  publicIp: string,
  authToken?: string,
): Promise<void> {
  const effectiveToken = authToken ?? (await getInstanceById(instanceId))?.authToken;
  const dcvUrl = effectiveToken
    ? `https://${publicIp}:8443/?authToken=${effectiveToken}#lab`
    : `https://${publicIp}:8443`;
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: `INSTANCE#${instanceId}`, SK: 'META' },
        UpdateExpression: 'SET publicIp = :ip, dcvUrl = :url',
        ConditionExpression: 'attribute_exists(PK) AND (#st = :prov OR #st = :running)',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':running': 'RUNNING',
          ':prov': 'PROVISIONING',
          ':ip': publicIp,
          ':url': dcvUrl,
        },
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
  }
}

export async function updateInstanceRunning(
  instanceId: string,
  publicIp: string,
  authToken?: string,
): Promise<void> {
  const effectiveToken = authToken ?? (await getInstanceById(instanceId))?.authToken;
  const dcvUrl = effectiveToken
    ? `https://${publicIp}:8443/?authToken=${effectiveToken}#lab`
    : `https://${publicIp}:8443`;
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: `INSTANCE#${instanceId}`, SK: 'META' },
        UpdateExpression: 'SET #st = :running, publicIp = :ip, dcvUrl = :url',
        ConditionExpression: 'attribute_exists(PK) AND (#st = :prov OR #st = :running)',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':running': 'RUNNING',
          ':prov': 'PROVISIONING',
          ':ip': publicIp,
          ':url': dcvUrl,
        },
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
  }
}

/**
 * Idempotently transitions an instance to a terminal status and releases the email lock
 * and global counter exactly once.
 */
export async function markInstanceTerminated(
  instanceId: string,
  finalStatus: 'TERMINATED' | 'EXPIRED' | 'SPOT_INTERRUPTED',
): Promise<boolean> {
  const existing = await getInstanceById(instanceId);
  if (!existing) return false;

  const now = new Date().toISOString();
  const ttl30Days = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;

  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: `INSTANCE#${instanceId}`, SK: 'META' },
        UpdateExpression: 'SET #st = :finalStatus, terminatedAt = :now, #ttl = :ttl',
        ConditionExpression:
          'attribute_exists(PK) AND NOT #st IN (:s1, :s2, :s3)',
        ExpressionAttributeNames: {
          '#st': 'status',
          '#ttl': 'ttl',
        },
        ExpressionAttributeValues: {
          ':finalStatus': finalStatus,
          ':now': now,
          ':ttl': ttl30Days,
          ':s1': 'TERMINATED',
          ':s2': 'EXPIRED',
          ':s3': 'SPOT_INTERRUPTED',
        },
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name === 'ConditionalCheckFailedException') {
      return false;
    }
    throw err;
  }

  // Release student lock if it still points to this instance
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: tableName(),
        Key: { PK: `EMAIL#${normalizeEmail(existing.email)}`, SK: 'ACTIVE' },
        ConditionExpression: 'instanceId = :id',
        ExpressionAttributeValues: { ':id': instanceId },
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name !== 'ConditionalCheckFailedException') {
      console.error('Failed to release email lock', err);
    }
  }

  // Decrement global counter safely
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: COUNTER_PK, SK: COUNTER_SK },
        UpdateExpression: 'ADD activeCount :negOne SET updatedAt = :now',
        ConditionExpression: 'activeCount > :zero',
        ExpressionAttributeValues: {
          ':negOne': -1,
          ':zero': 0,
          ':now': now,
        },
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name !== 'ConditionalCheckFailedException') {
      console.error('Failed to decrement active counter', err);
    }
  }

  return true;
}
