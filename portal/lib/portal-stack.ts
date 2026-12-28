import { CfnOutput, Fn, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import type { Construct } from 'constructs';
import type { PortalConfig } from './config.js';
import { ApiConstruct } from './constructs/api-construct.js';
import { AuthConstruct } from './constructs/auth-construct.js';
import { ComputeConstruct } from './constructs/compute-construct.js';
import { FrontendConstruct } from './constructs/frontend-construct.js';

export interface PortalStackProps extends StackProps {
  readonly config: PortalConfig;
}

export class IsepDcvPortalStack extends Stack {
  constructor(scope: Construct, id: string, props: PortalStackProps) {
    super(scope, id, props);

    const { config } = props;

    // 1. Bare HTTP API created first to expose its origin domain without circular dependencies
    const httpApi = new apigwv2.HttpApi(this, 'PortalHttpApi', {
      apiName: `${config.projectName}-api`,
      description: 'ISEP Amazon DCV Student & Admin API',
    });
    const apiOriginDomain = Fn.select(2, Fn.split('/', httpApi.apiEndpoint));

    // 2. Dedicated public VPC, DCV security group, SSM role, and Spot Launch Template
    const compute = new ComputeConstruct(this, 'Compute', { config });

    // 3. CloudFront + S3 static frontend & /api/* reverse proxy
    const frontend = new FrontendConstruct(this, 'Frontend', {
      config,
      apiOriginDomain,
    });

    // 4. Cognito User Pool (Admin only, MFA required) wired to CloudFront callback URL
    const auth = new AuthConstruct(this, 'Auth', {
      config,
      distributionDomainName: frontend.distribution.distributionDomainName,
    });

    // 5. DynamoDB, Secrets, Lambdas, EventBridge Scheduler/Rules & API routes
    const api = new ApiConstruct(this, 'Api', {
      config,
      httpApi,
      compute,
      auth,
    });

    // 6. Deploy compiled React SPA + runtime config.json to S3
    frontend.deployAssets({
      cognitoDomainUrl: auth.cognitoDomainUrl,
      cognitoClientId: auth.userPoolClient.userPoolClientId,
      region: config.region,
      lifetimeHours: config.instanceLifetimeHours,
    });

    // Stack Outputs
    new CfnOutput(this, 'StudentPortalUrl', {
      description: 'Public Student Portal URL',
      value: `https://${frontend.distribution.distributionDomainName}`,
    });

    new CfnOutput(this, 'AdminConsoleUrl', {
      description: 'Private Admin Dashboard URL (Cognito + MFA)',
      value: `https://${frontend.distribution.distributionDomainName}/admin`,
    });

    new CfnOutput(this, 'CognitoUserPoolId', {
      description: 'Cognito User Pool ID (used to create your admin user via CLI)',
      value: auth.userPool.userPoolId,
    });

    new CfnOutput(this, 'CognitoClientId', {
      description: 'Cognito App Client ID',
      value: auth.userPoolClient.userPoolClientId,
    });

    new CfnOutput(this, 'LaunchTemplateId', {
      description: 'EC2 Spot Launch Template ID',
      value: compute.launchTemplate.launchTemplateId ?? '',
    });

    new CfnOutput(this, 'DynamoDbTableName', {
      description: 'DynamoDB Table Name',
      value: api.table.tableName,
    });

    new CfnOutput(this, 'PortalLockState', {
      description: 'Infrastructure EC2 launch lock state',
      value: config.locked
        ? 'LOCKED (ec2:RunInstances removed, POST /api/student/instance removed, student Lambda concurrency = 0)'
        : 'UNLOCKED (EC2 Spot launches enabled)',
    });

    new CfnOutput(this, 'CreateAdminUserCommand', {
      description: 'Run once after deploy to create your single admin account',
      value: `aws cognito-idp admin-create-user --region ${config.region} --user-pool-id ${auth.userPool.userPoolId} --username ${config.adminEmail} --user-attributes Name=email,Value=${config.adminEmail} Name=email_verified,Value=true && aws cognito-idp admin-add-user-to-group --region ${config.region} --user-pool-id ${auth.userPool.userPoolId} --username ${config.adminEmail} --group-name Admins`,
    });
  }
}
