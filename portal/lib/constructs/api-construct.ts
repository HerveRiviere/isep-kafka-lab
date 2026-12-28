import * as path from 'node:path';
import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import type { PortalConfig } from '../config.js';
import type { AuthConstruct } from './auth-construct.js';
import type { ComputeConstruct } from './compute-construct.js';

export interface ApiConstructProps {
  readonly config: PortalConfig;
  readonly httpApi: apigwv2.HttpApi;
  readonly compute: ComputeConstruct;
  readonly auth: AuthConstruct;
}

export class ApiConstruct extends Construct {
  public readonly table: dynamodb.Table;
  public readonly signingSecret: secretsmanager.Secret;
  public readonly studentApiFn: NodejsFunction;
  public readonly adminApiFn: NodejsFunction;
  public readonly lifecycleFn: NodejsFunction;

  constructor(scope: Construct, id: string, props: ApiConstructProps) {
    super(scope, id);

    const { config, httpApi, compute, auth } = props;
    const stack = Stack.of(this);
    const scheduleGroupName = `${config.projectName}-schedules`;

    // Single-table DynamoDB store (On-Demand, encrypted at rest, TTL for expired logs)
    this.table = new dynamodb.Table(this, 'PortalTable', {
      tableName: `${config.projectName}-table`,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Auto-generated HMAC secret for signing student session JWTs & hashing student numbers
    this.signingSecret = new secretsmanager.Secret(this, 'StudentSigningSecret', {
      secretName: `${config.projectName}/student-signing-secret`,
      description: 'HMAC signing key for ISEP student session tokens and student number hashing',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ purpose: 'isep-dcv-portal' }),
        generateStringKey: 'secret',
        passwordLength: 64,
        excludePunctuation: true,
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Dedicated EventBridge Scheduler group for one-time 6h auto-termination timers
    const scheduleGroup = new scheduler.CfnScheduleGroup(this, 'TerminationScheduleGroup', {
      name: scheduleGroupName,
    });

    const commonBundling = {
      minify: true,
      sourceMap: true,
      target: 'node22',
      format: OutputFormat.CJS,
    };

    const lifecycleLogGroup = new logs.LogGroup(this, 'Ec2StateSyncLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const studentLogGroup = new logs.LogGroup(this, 'StudentApiLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const adminLogGroup = new logs.LogGroup(this, 'AdminApiLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // 1. EC2 Lifecycle & 6h Auto-Termination Lambda
    this.lifecycleFn = new NodejsFunction(this, 'Ec2StateSyncFn', {
      functionName: `${config.projectName}-ec2-lifecycle`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(__dirname, '..', '..', 'backend', 'handlers', 'ec2-state-sync.ts'),
      handler: 'handler',
      timeout: Duration.seconds(60),
      memorySize: 256,
      logGroup: lifecycleLogGroup,
      bundling: commonBundling,
      environment: {
        TABLE_NAME: this.table.tableName,
        SCHEDULER_GROUP_NAME: scheduleGroupName,
      },
    });

    // Role assumed by EventBridge Scheduler to invoke the terminator Lambda
    const schedulerExecutionRole = new iam.Role(this, 'SchedulerExecutionRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: {
          StringEquals: {
            'aws:SourceAccount': stack.account,
          },
        },
      }),
      description: 'Allows EventBridge Scheduler to invoke the 6h instance termination Lambda',
    });
    this.lifecycleFn.grantInvoke(schedulerExecutionRole);

    // 2. Student Portal Lambda (when config.locked=true, concurrency is forced to 0 at AWS level)
    this.studentApiFn = new NodejsFunction(this, 'StudentApiFn', {
      functionName: `${config.projectName}-student-api`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(__dirname, '..', '..', 'backend', 'handlers', 'student-api.ts'),
      handler: 'handler',
      timeout: Duration.seconds(30),
      memorySize: 256,
      reservedConcurrentExecutions: config.locked ? 0 : undefined,
      logGroup: studentLogGroup,
      bundling: commonBundling,
      environment: {
        TABLE_NAME: this.table.tableName,
        SIGNING_SECRET_ARN: this.signingSecret.secretArn,
        LAUNCH_TEMPLATE_ID: compute.launchTemplate.launchTemplateId ?? '',
        SUBNET_IDS: compute.publicSubnetIds.join(','),
        INSTANCE_TYPE: config.instanceType,
        FALLBACK_INSTANCE_TYPES: config.fallbackInstanceTypes.join(','),
        DCV_USERNAME: config.dcvUsername,
        DEFAULT_MAX_INSTANCES: String(config.defaultMaxInstances),
        INSTANCE_LIFETIME_HOURS: String(config.instanceLifetimeHours),
        TERMINATOR_LAMBDA_ARN: this.lifecycleFn.functionArn,
        SCHEDULER_ROLE_ARN: schedulerExecutionRole.roleArn,
        SCHEDULER_GROUP_NAME: scheduleGroupName,
      },
    });

    // 3. Admin Console Lambda
    this.adminApiFn = new NodejsFunction(this, 'AdminApiFn', {
      functionName: `${config.projectName}-admin-api`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(__dirname, '..', '..', 'backend', 'handlers', 'admin-api.ts'),
      handler: 'handler',
      timeout: Duration.seconds(30),
      memorySize: 256,
      logGroup: adminLogGroup,
      bundling: commonBundling,
      environment: {
        TABLE_NAME: this.table.tableName,
        SIGNING_SECRET_ARN: this.signingSecret.secretArn,
        DEFAULT_MAX_INSTANCES: String(config.defaultMaxInstances),
        ADMIN_EMAIL: config.adminEmail,
        SCHEDULER_GROUP_NAME: scheduleGroupName,
      },
    });

    // DynamoDB & Secrets least-privilege grants
    this.table.grantReadWriteData(this.studentApiFn);
    this.table.grantReadWriteData(this.adminApiFn);
    this.table.grantReadWriteData(this.lifecycleFn);

    this.signingSecret.grantRead(this.studentApiFn);
    this.signingSecret.grantRead(this.adminApiFn);

    const scheduleArnPattern = stack.formatArn({
      service: 'scheduler',
      resource: 'schedule',
      resourceName: `${scheduleGroupName}/*`,
    });

    // Student Lambda EC2 + Scheduler permissions (completely omitted when config.locked=true)
    if (!config.locked) {
      this.studentApiFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'LaunchAndManageStudentSpotInstances',
          actions: [
            'ec2:RunInstances',
            'ec2:CreateTags',
            'ec2:DescribeInstances',
            'ec2:DescribeLaunchTemplates',
            'ec2:DescribeLaunchTemplateVersions',
          ],
          resources: ['*'],
        }),
      );
      this.studentApiFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'TerminateOnlyPortalManagedInstances',
          actions: ['ec2:TerminateInstances'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'aws:ResourceTag/PortalManaged': 'true' },
          },
        }),
      );
      this.studentApiFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'PassOnlyStudentInstanceAndSchedulerRoles',
          actions: ['iam:PassRole'],
          resources: [compute.instanceRole.roleArn, schedulerExecutionRole.roleArn],
        }),
      );
      this.studentApiFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'CreateAndDeleteTerminationSchedules',
          actions: ['scheduler:CreateSchedule', 'scheduler:DeleteSchedule'],
          resources: [scheduleArnPattern],
        }),
      );
    }

    // Admin Lambda EC2 + Scheduler permissions
    this.adminApiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DescribeStudentInstances',
        actions: ['ec2:DescribeInstances'],
        resources: ['*'],
      }),
    );
    this.adminApiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'TerminatePortalManagedInstances',
        actions: ['ec2:TerminateInstances'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:ResourceTag/PortalManaged': 'true' },
        },
      }),
    );
    this.adminApiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DeleteTerminationSchedules',
        actions: ['scheduler:DeleteSchedule'],
        resources: [scheduleArnPattern],
      }),
    );

    // Lifecycle Lambda EC2 + Scheduler permissions
    this.lifecycleFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DescribeInstancesForSyncAndSweep',
        actions: ['ec2:DescribeInstances'],
        resources: ['*'],
      }),
    );
    this.lifecycleFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'TerminateExpiredPortalInstances',
        actions: ['ec2:TerminateInstances'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:ResourceTag/PortalManaged': 'true' },
        },
      }),
    );
    this.lifecycleFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CleanupSchedulesOnTermination',
        actions: ['scheduler:DeleteSchedule'],
        resources: [scheduleArnPattern],
      }),
    );

    // Safety-net sweeper running every 15 minutes via EventBridge Scheduler
    const sweeperSchedule = new scheduler.CfnSchedule(this, 'ExpiredInstanceSweeper', {
      name: `${config.projectName}-sweeper`,
      groupName: scheduleGroupName,
      description: 'Safety sweeper terminating any student instance exceeding 6h lifetime',
      scheduleExpression: 'rate(15 minutes)',
      flexibleTimeWindow: { mode: 'FLEXIBLE', maximumWindowInMinutes: 2 },
      target: {
        arn: this.lifecycleFn.functionArn,
        roleArn: schedulerExecutionRole.roleArn,
        input: JSON.stringify({ action: 'SWEEP_EXPIRED' }),
        retryPolicy: {
          maximumRetryAttempts: 3,
          maximumEventAgeInSeconds: 600,
        },
      },
    });
    sweeperSchedule.node.addDependency(scheduleGroup);

    // EventBridge rules for real-time EC2 state changes & Spot interruption notices
    new events.Rule(this, 'Ec2StateChangeRule', {
      description: 'Sync EC2 public IP (running) and release quotas (terminated) in DynamoDB',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: {
          state: ['running', 'terminated'],
        },
      },
      targets: [new targets.LambdaFunction(this.lifecycleFn)],
    });

    new events.Rule(this, 'SpotInterruptionRule', {
      description: 'Mark student instances as SPOT_INTERRUPTED when AWS reclaims Spot capacity',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Spot Instance Interruption Warning'],
      },
      targets: [new targets.LambdaFunction(this.lifecycleFn)],
    });

    // Wire HTTP API routes
    const studentIntegration = new HttpLambdaIntegration('StudentApiIntegration', this.studentApiFn);
    const adminIntegration = new HttpLambdaIntegration('AdminApiIntegration', this.adminApiFn);

    const jwtIssuer = `https://cognito-idp.${config.region}.amazonaws.com/${auth.userPool.userPoolId}`;
    const adminAuthorizer = new HttpJwtAuthorizer('CognitoAdminAuthorizer', jwtIssuer, {
      jwtAudience: [auth.userPoolClient.userPoolClientId],
    });

    // Public + Student HMAC-authenticated routes (POST /instance removed when locked)
    httpApi.addRoutes({
      path: '/api/student/portal-status',
      methods: [apigwv2.HttpMethod.GET],
      integration: studentIntegration,
    });
    httpApi.addRoutes({
      path: '/api/student/login',
      methods: [apigwv2.HttpMethod.POST],
      integration: studentIntegration,
    });
    httpApi.addRoutes({
      path: '/api/student/instance',
      methods: config.locked
        ? [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.DELETE]
        : [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST, apigwv2.HttpMethod.DELETE],
      integration: studentIntegration,
    });

    // Admin Cognito-protected routes
    httpApi.addRoutes({
      path: '/api/admin/instances',
      methods: [apigwv2.HttpMethod.GET],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/instances/kill-all',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/instances/{instanceId}',
      methods: [apigwv2.HttpMethod.DELETE],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/config',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PUT],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students',
      methods: [apigwv2.HttpMethod.GET],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students/import',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students/reset-all-quotas',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students/{email}',
      methods: [apigwv2.HttpMethod.DELETE],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students/{email}/unlock',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });
    httpApi.addRoutes({
      path: '/api/admin/students/{email}/reset-quota',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminIntegration,
      authorizer: adminAuthorizer,
    });

    // Configure throttling on the default API Gateway stage (sized for 45 concurrent students)
    const defaultStage = httpApi.defaultStage?.node.defaultChild as apigwv2.CfnStage | undefined;
    if (defaultStage) {
      defaultStage.defaultRouteSettings = {
        throttlingRateLimit: 50,
        throttlingBurstLimit: 100,
      };
    }
  }
}
