import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import type { PortalConfig } from '../config.js';

export interface AuthConstructProps {
  readonly config: PortalConfig;
  readonly distributionDomainName: string;
}

export class AuthConstruct extends Construct {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly adminGroup: cognito.CfnUserPoolGroup;
  public readonly cognitoDomainUrl: string;

  constructor(scope: Construct, id: string, props: AuthConstructProps) {
    super(scope, id);

    const { config, distributionDomainName } = props;

    // Dedicated Admin-only Cognito User Pool: self-signup disabled, TOTP MFA required
    this.userPool = new cognito.UserPool(this, 'AdminUserPool', {
      userPoolName: `${config.projectName}-admin-pool`,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: {
        otp: true,
        sms: false,
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(7),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.adminGroup = new cognito.CfnUserPoolGroup(this, 'AdminsGroup', {
      userPoolId: this.userPool.userPoolId,
      groupName: 'Admins',
      description: 'Administrators allowed to manage student DCV instances and whitelist',
    });

    this.userPoolDomain = this.userPool.addDomain('AdminCognitoDomain', {
      cognitoDomain: {
        domainPrefix: config.cognitoDomainPrefix,
      },
    });

    this.cognitoDomainUrl = `https://${config.cognitoDomainPrefix}.auth.${config.region}.amazoncognito.com`;

    const prodCallback = `https://${distributionDomainName}/admin/callback`;
    const prodLogout = `https://${distributionDomainName}/admin`;

    // Public SPA client: no secret, Authorization Code Grant + PKCE, token revocation enabled
    this.userPoolClient = this.userPool.addClient('AdminSpaClient', {
      userPoolClientName: `${config.projectName}-admin-spa`,
      generateSecret: false,
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
        },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [prodCallback, 'http://localhost:5173/admin/callback'],
        logoutUrls: [prodLogout, 'http://localhost:5173/admin'],
      },
    });
  }
}
