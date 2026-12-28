# ISEP Cloud Lab - Amazon DCV Spot Portal

Serverless AWS portal (CDK v2 TypeScript) allowing whitelisted ISEP students to launch on-demand **Ubuntu EC2 Spot** workstations running **Amazon DCV** with guaranteed auto-termination (Lab & Post-Lab modes), plus an instructor-only **Admin Console** protected by **Amazon Cognito + MFA**.

For the full technical specification, data model, security model, and operational runbook, see [DESIGN.md](./DESIGN.md).

## Architecture

```mermaid
flowchart TB
    Student["Student Browser"]
    Admin["Instructor Browser"]

    subgraph Edge["Edge & Static Hosting"]
        CF["Amazon CloudFront (HTTPS)"]
        S3["Amazon S3 (React SPA via OAC)"]
    end

    subgraph Auth["Admin Auth"]
        Cognito["Amazon Cognito User Pool (No Self-Signup + TOTP MFA)"]
    end

    subgraph API["Serverless API (Outside VPC)"]
        APIGW["API Gateway HTTP API"]
        LStudent["Lambda: student-api"]
        LAdmin["Lambda: admin-api"]
        LSync["Lambda: ec2-lifecycle"]
    end

    subgraph State["State, Secrets & Lifecycle"]
        DDB[("DynamoDB Single Table (Roster, Instances, Quotas, Config)")]
        SM["Secrets Manager (HMAC Key)"]
        Sched["EventBridge Scheduler (6h One-Time + 15m Sweeper)"]
        EBRule["EventBridge Rules (EC2 State & Spot Interruption)"]
    end

    subgraph Compute["Dedicated Public VPC (0 NAT)"]
        EC2["EC2 Spot Ubuntu + Amazon DCV (TCP/UDP 8443)"]
    end

    Student -->|"GET / & /api/student/*"| CF
    Admin -->|"GET /admin & /api/admin/*"| CF
    Admin <-->|"OAuth2 PKCE + MFA"| Cognito
    CF --> S3
    CF -->|"/api/*"| APIGW

    APIGW -->|"Throttled + Student HMAC JWT"| LStudent
    APIGW -->|"Cognito JWT Authorizer"| LAdmin

    LStudent -->|"Atomic quota & whitelist check"| DDB
    LStudent --> SM
    LStudent -->|"RunInstances (Spot + UserData)"| EC2
    LStudent -->|"Schedule T+6h kill"| Sched

    EC2 -.->|"running / terminated / spot warning"| EBRule
    EBRule --> LSync
    Sched -->|"T+6h or 15m sweep"| LSync
    LSync -->|"TerminateInstances"| EC2
    LSync -->|"Update state & release quota"| DDB

    LAdmin --> DDB
    LAdmin -->|"Kill / Kill-All"| EC2
    LAdmin -->|"Cancel schedule"| Sched
```

## Key Components

| Component | AWS Service | Role |
|---|---|---|
| **Frontend** | S3 (OAC) + CloudFront | Hosts `/` (student portal) and `/admin` (admin console), proxies `/api/*` with zero CORS issues. |
| **Backend API** | API Gateway HTTP API + Lambda (Node 22 ARM64) | Student auth & Spot provisioning, admin controls, EC2 lifecycle sync. Runs outside VPC ($0 NAT). |
| **Data & Quotas** | DynamoDB (On-Demand) | Single-table store with atomic transactions enforcing 1 active VM/student and global cap (default `45`). |
| **Student Auth** | Roster Whitelist + Student Number + Optional Lab Code | Strict backend regex (`@isep.fr` or `riviere.herve.isep@gmail.com`), HMAC-hashed student numbers, 5-attempt lockout, direct credential display (no SES required). |
| **Admin Auth** | Cognito User Pool (PKCE + TOTP MFA) | Self-signup disabled; only manually created instructor accounts can access `/admin`. |
| **Workstations** | EC2 Spot + Launch Template (`eu-west-3`) | Multi-AZ Spot fallback, IMDSv2 required, encrypted gp3, port `8443` TCP/UDP only, SSM Session Manager role. |
| **6h Auto-Kill** | EventBridge Scheduler + Sweeper + OS Shutdown | Triple-layer termination: exact T+6h one-time schedule, 15-min tag sweeper, and `shutdown -h +360` with `terminate` behavior. |

## Configuration

Edit `lib/config.ts` or override via CDK context (`-c`) / environment variables:

- `amiId` (`AMI_ID`): Custom Ubuntu Amazon DCV AMI ID in `eu-west-3` (default `ami-055d6ce4247a0205b`)
- `instanceType` (`INSTANCE_TYPE`): Spot instance type (default `t3.large`)
- `dcvUsername` (`DCV_USERNAME`): OS user whose password is set via `chpasswd` at boot (default `student`)
- `defaultMaxInstances` (`DEFAULT_MAX_INSTANCES`): Global concurrent cap (default `45`)
- `cognitoDomainPrefix` (`COGNITO_DOMAIN_PREFIX`): Globally unique prefix in `eu-west-3`

## Deployment

```bash
# 1. Install dependencies
npm install
npm --prefix frontend install

# 2. Bootstrap CDK once per AWS account/region
npx cdk bootstrap aws://<ACCOUNT_ID>/eu-west-3

# 3. Build frontend and deploy stack
npm run build:frontend
npx cdk deploy

# 4. (Optional) Seed 3 pre-configured test students from scripts/test-students.csv
npm run seed:test
```

## Hard Lock / Unlock (Between Lab Sessions)

Keep the portal deployed (same CloudFront URL, Cognito admin account, and student roster) while making it physically impossible to launch any EC2 instance:

```bash
npm run lock    # Removes ec2:RunInstances & iam:PassRole IAM rights, removes POST /api/student/instance, sets student Lambda concurrency to 0
npm run unlock  # Restores EC2 Spot launches (~30s stack update)
```

After deployment, run the command printed in the `CreateAdminUserCommand` stack output to provision your single Cognito admin account, sign in at `AdminConsoleUrl` (`/admin`) to enroll MFA, and upload your student CSV roster (`email,student_number[,full_name]`).

## Local Verification

```bash
npm test                 # Unit tests (node:test)
npm run build            # TypeScript check (CDK + backend)
npm run build:frontend   # Frontend typecheck & esbuild bundle
npm run synth            # Strict CDK synthesis
```
