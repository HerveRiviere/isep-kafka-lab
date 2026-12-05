import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  SchedulerClient,
} from '@aws-sdk/client-scheduler';

const schedulerClient = new SchedulerClient({});

function formatScheduleAt(date: Date): string {
  // EventBridge Scheduler at() requires yyyy-mm-ddThh:mm:ss without milliseconds or Z
  return `at(${date.toISOString().slice(0, 19)})`;
}

export async function scheduleAutoTermination(
  instanceId: string,
  expiresAt: Date,
): Promise<string> {
  const targetArn = process.env.TERMINATOR_LAMBDA_ARN;
  const roleArn = process.env.SCHEDULER_ROLE_ARN;
  const groupName = process.env.SCHEDULER_GROUP_NAME ?? 'default';

  if (!targetArn || !roleArn) {
    throw new Error('TERMINATOR_LAMBDA_ARN or SCHEDULER_ROLE_ARN is not configured');
  }

  const scheduleName = `kill-${instanceId}`.slice(0, 64);

  await schedulerClient.send(
    new CreateScheduleCommand({
      Name: scheduleName,
      GroupName: groupName,
      ScheduleExpression: formatScheduleAt(expiresAt),
      ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' },
      ActionAfterCompletion: 'DELETE',
      Target: {
        Arn: targetArn,
        RoleArn: roleArn,
        Input: JSON.stringify({
          action: 'EXPIRE_INSTANCE',
          instanceId,
        }),
        RetryPolicy: {
          MaximumRetryAttempts: 5,
          MaximumEventAgeInSeconds: 900,
        },
      },
    }),
  );

  return scheduleName;
}

export async function cancelAutoTermination(scheduleName: string): Promise<void> {
  if (!scheduleName) return;
  const groupName = process.env.SCHEDULER_GROUP_NAME ?? 'default';
  try {
    await schedulerClient.send(
      new DeleteScheduleCommand({
        Name: scheduleName,
        GroupName: groupName,
      }),
    );
  } catch (err: unknown) {
    const e = err as { name?: string };
    if (e.name === 'ResourceNotFoundException') {
      return;
    }
    console.warn(`Could not delete schedule ${scheduleName}:`, err);
  }
}
