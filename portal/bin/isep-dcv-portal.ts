#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { resolvePortalConfig } from '../lib/config.js';
import { IsepDcvPortalStack } from '../lib/portal-stack.js';

const app = new cdk.App();

const config = resolvePortalConfig((key) => app.node.tryGetContext(key));

new IsepDcvPortalStack(app, 'IsepDcvPortalStack', {
  config,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: config.region,
  },
  description: 'ISEP Student EC2 Spot (Amazon DCV) Portal and Admin Console',
});
