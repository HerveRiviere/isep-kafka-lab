# ISEP Cloud Lab Portal — Architecture & Design Document

**Repository:** `isep-kafka-lab/portal`  
**Target Environment:** AWS `eu-west-3` (Europe — Paris)  
**Infrastructure as Code:** AWS CDK v2 (TypeScript)  
**Status:** Production-deployed (`IsepDcvPortalStack`)

---

## 1. Executive Summary & Goals

The **ISEP Cloud Lab Portal** is a serverless AWS web application that provisions on-demand, ephemeral **Ubuntu 24.04 + Apache Kafka 4.x + Amazon DCV** workstations on **EC2 Spot** instances for engineering students at ISEP Paris.

### Core Requirements
- **Zero-friction classroom onboarding (45 concurrent students):** Students authenticate using their `@isep.fr` email and student number (no AWS accounts, no SSH keys, no email/SES deliverability dependencies) and open their remote Linux desktop in **one click** via browser-based Amazon DCV.
- **Strict cost containment:** All control-plane infrastructure is serverless and runs outside any VPC (**$0 NAT Gateway**). Workstations run exclusively on EC2 Spot (`t3.large`, fallback `t3a.large`) with multi-layer automatic termination.
- **Two operational modes without redeployment:**
  - **Lab Mode (TP):** Up to 45 concurrent instances, 6-hour lifetime, unlimited launches.
  - **Post-Lab Self-Service Mode:** Up to 5 concurrent instances, 90-minute lifetime, 3 session credits per student, 45-minute DCV idle auto-shutdown, and automatic closing date.
- **Instructor-only Admin Console (`/admin`):** Protected by Amazon Cognito + TOTP MFA; provides real-time visibility into active instances (IP, credentials, countdown), single-click Kill / Kill-All, CSV roster management, quota resets, and live mode switching.
- **Infrastructure-level Hard Lock (`npm run lock`):** Keeps the portal deployed with its fixed URL and data between lab sessions while physically removing EC2 launch permissions, the launch route, and student Lambda concurrency in AWS.

---

## 2. System Architecture

```mermaid
flowchart TB
    Student["Student Browser"]
    Admin["Instructor Browser"]

    subgraph Edge["Edge & Static Hosting (HTTPS)"]
        CF["Amazon CloudFront (PriceClass 100 + Security Headers)"]
        CFFn["CloudFront Function (SPA Rewrite on S3 only)"]
        S3["Amazon S3 (Private Bucket via OAC)"]
    end

    subgraph Auth["Admin Authentication"]
        Cognito["Amazon Cognito User Pool (No Self-Signup + TOTP MFA + PKCE)"]
    end

    subgraph API["Serverless Control Plane (Outside VPC, $0 NAT)"]
        APIGW["API Gateway HTTP API (50 req/s, burst 100)"]
        LStudent["Lambda: student-api (Node 22 ARM64)"]
        LAdmin["Lambda: admin-api (Node 22 ARM64)"]
        LSync["Lambda: ec2-lifecycle (Node 22 ARM64)"]
    end

    subgraph State["State, Secrets & Lifecycle"]
        DDB[("DynamoDB Single Table (On-Demand, GSI1, TTL)")]
        SM["Secrets Manager (HMAC-SHA256 Signing Key)"]
        Sched["EventBridge Scheduler (T+N min One-Time + 15m Sweeper)"]
        EBRule["EventBridge Rules (EC2 State Change & Spot Interruption)"]
    end

    subgraph Compute["Dedicated Public VPC (3 AZs, 0 NAT Gateways)"]
        LT["EC2 Launch Template (t3.large Spot, IMDSv2, Encrypted gp3)"]
        EC2["Ubuntu 24.04 + Kafka 4.x + Amazon DCV (:8443 TCP/UDP)"]
    end

    Student -->|"GET / & /api/student/*"| CF
    Admin -->|"GET /admin & /api/admin/*"| CF
    Admin <-->|"OAuth2 Auth Code + PKCE + MFA"| Cognito

    CF -->|"Default behavior"| CFFn --> S3
    CF -->|"/api/* (No Cache)"| APIGW

    APIGW -->|"HMAC JWT (student routes)"| LStudent
    APIGW -->|"Cognito JWT Authorizer (admin routes)"| LAdmin

    LStudent -->|"Atomic 3-clause transaction"| DDB
    LStudent --> SM
    LStudent -->|"RunInstances (Multi-AZ Spot + UserData)"| LT --> EC2
    LStudent -->|"HTTPS :8443 Healthcheck"| EC2
    LStudent -->|"Create one-time kill timer"| Sched

    EC2 -.->|"running / terminated / spot warning"| EBRule --> LSync
    Sched -->|"Expire / 15m Sweep"| LSync
    LSync -->|"TerminateInstances (PortalManaged=true)"| EC2
    LSync -->|"Sync IP, release quota, refund Spot"| DDB

    LAdmin --> DDB
    LAdmin -->|"Kill / Kill-All"| EC2
    LAdmin -->|"Delete schedule"| Sched
```

### Key Architectural Decisions
- **Same-Origin Reverse Proxy via CloudFront:** CloudFront routes `/` and `/admin` to S3 (via Origin Access Control) and `/api/*` to API Gateway HTTP API. This eliminates CORS complexity and exposes a single HTTPS endpoint.
- **Scoped SPA Rewrite Function:** A viewer-request CloudFront Function rewrites extensionless paths to `/index.html` *only* on the S3 default behavior (rather than global CloudFront custom error pages), ensuring `/api/*` JSON `401`/`403`/`404` responses pass through untouched.
- **Runtime Frontend Config (`/config.json`):** CDK breaks the circular dependency between CloudFront and Cognito by creating the bare `HttpApi` first, then `CloudFront` (knowing `HttpApi` domain), then `Cognito` (knowing CloudFront callback URL), and finally deploying `/config.json` alongside the compiled SPA via `BucketDeployment`.
- **Lambdas Outside VPC:** All three Lambdas interact solely with public AWS APIs and outbound HTTPS (`:8443` healthcheck), avoiding NAT Gateway fixed costs (~$35/month saved).
- **Dedicated Public-Only VPC:** Three `/24` public subnets across `eu-west-3a/b/c` (`natGateways: 0`, 753 usable IPs, `$0/month`) isolate student workstations from other account resources while assigning public IPs automatically via `mapPublicIpOnLaunch`.

---

## 3. Authentication & Authorization

### 3.1 Student Authentication (Roster Whitelist + HMAC JWT)
- **Email Regex Enforcement:** Every login and CSV import enforces `/^(?:[a-z0-9._%+-]+@isep\.fr|riviere\.herve\.isep@gmail\.com)$/i` on the backend.
- **Roster Whitelist:** Students are imported in `/admin` (CSV or manual entry). Student numbers are normalized and stored only as **HMAC-SHA256** hashes using a 64-character secret auto-generated in AWS Secrets Manager (never stored in plaintext; compared with `crypto.timingSafeEqual`).
- **Brute-Force Protection:** Accounts lock for 15 minutes after 5 failed attempts (`lockedUntil`) and can be unlocked by the instructor in `/admin`.
- **Optional Classroom Session Code:** Instructors can set a rotating lab code in `/admin` (projected on screen during class) to restrict launches to students physically present.
- **Session Token:** Successful login issues an HS256 JWT (TTL `>= max(lifetimeMinutes, 120)` minutes) stored in browser `sessionStorage`.

### 3.2 Admin Authentication (Amazon Cognito + MFA)
- Dedicated Cognito User Pool (`selfSignUpEnabled: false`, TOTP MFA **required**, 12+ character complex password policy).
- Public SPA App Client using **OAuth2 Authorization Code Grant with PKCE** (`generateSecret: false`, token revocation enabled, 1-hour ID/access token validity, stored in `sessionStorage`).
- Every `/api/admin/*` route is protected by an **API Gateway HTTP JWT Authorizer** validating Cognito issuer and audience, backed by claim verification inside `admin-api`.

---

## 4. Data Model (DynamoDB Single-Table Design)

Table `isep-dcv-portal-table` (`PAY_PER_REQUEST`, AWS-managed encryption at rest, `GSI1`, `ttl` attribute):

| Entity | `PK` | `SK` | `GSI1PK` / `GSI1SK` | Key Attributes |
|---|---|---|---|---|
| **Portal Config** | `CONFIG#PORTAL` | `META` | — | `isOpen`, `sessionCode`, `maxInstances`, `lifetimeMinutes`, `maxSessionsPerStudent`, `closesAt`, `idleShutdownMinutes`, `updatedAt` |
| **Student Profile** | `STUDENT#<email>` | `PROFILE` | `STUDENT` / `<email>` | `email`, `studentNumberHash`, `studentNumberHint`, `fullName`, `failedAttempts`, `lockedUntil`, `sessionsUsed`, `lastSessionAt` |
| **EC2 Instance** | `INSTANCE#<id>` | `META` | `INSTANCE` / `<createdAt>` | `instanceId`, `email`, `username`, `password`, `authToken`, `publicIp`, `dcvUrl`, `status`, `instanceType`, `availabilityZone`, `createdAt`, `expiresAt`, `terminatedAt`, `scheduleName`, `ttl` (30d post-termination) |
| **Active Student Lock** | `EMAIL#<email>` | `ACTIVE` | — | `instanceId` (or `PENDING#<uuid>`), `createdAt` |
| **Global Active Counter** | `COUNTER#GLOBAL` | `ACTIVE` | — | `activeCount`, `updatedAt` |

### Atomic Quota & Concurrency Guarantees
Launching an instance executes a **single DynamoDB `TransactWriteItems`** with up to 3 conditional clauses:
1. `Put EMAIL#<email>/ACTIVE` with `attribute_not_exists(PK)` — enforces **at most 1 active VM per student**.
2. `Update COUNTER#GLOBAL/ACTIVE` (`ADD activeCount 1`) with `activeCount < :maxInstances` — enforces the **global concurrent cap** (`45` in TP mode, `5` in Post-Lab mode).
3. *(When `maxSessionsPerStudent` is set)* `Update STUDENT#<email>/PROFILE` (`ADD sessionsUsed 1`) with `sessionsUsed < :maxSessions` — enforces **per-student session credits** (`3` in Post-Lab mode).

If `RunInstances` fails (e.g. Spot capacity error), `rollbackReservation` atomically removes the lock, decrements `activeCount`, and refunds `sessionsUsed`. Termination (`markInstanceTerminated`) uses a conditional status guard so concurrent triggers (Admin Kill + 6h/90m Scheduler + EC2 `terminated` event) never double-decrement `activeCount`.

---

## 5. Workstation Provisioning & Lifecycle

```mermaid
sequenceDiagram
    participant S as Student Browser
    participant API as student-api Lambda
    participant DDB as DynamoDB
    participant EC2 as EC2 Spot (Ubuntu DCV)
    participant Sched as EventBridge Scheduler

    S->>API: POST /api/student/instance
    API->>DDB: TransactWrite (Lock + Global Cap + Credit)
    API->>EC2: RunInstances (t3.large Spot + UserData)
    API->>Sched: CreateSchedule (at T + lifetimeMinutes)
    API->>DDB: Finalize INSTANCE#id (status=PROVISIONING)
    API-->>S: 202 Accepted (credentials hidden while PROVISIONING)

    Note over EC2: Cloud-init (~30s): chpasswd, local auth-token-verifier<br/>(127.0.0.1:8444), dcvserver restart, session 'lab',<br/>shutdown timer & optional 45m idle watchdog

    loop Poll every 5s until >= 60s AND HTTPS :8443 healthy
        S->>API: GET /api/student/instance
        API->>EC2: DescribeInstances + HTTPS GET :8443/
    end

    API->>DDB: Update status=RUNNING
    API-->>S: 200 OK (dcvUrl with ?authToken=...#lab, username, password)
    S->>EC2: Open https://<IP>:8443/?authToken=<TOKEN>#lab
    EC2->>EC2: dcvserver POSTs token to 127.0.0.1:8444 -> <auth result="yes">
```

### EC2 Spot Configuration (`ComputeConstruct`)
- **AMI:** `ami-055d6ce4247a0205b` (`isep-kafka-lab-ubuntu2404-kafka44-dcv-20261228`, Ubuntu 24.04 LTS, Kafka 4.x KRaft + 3 brokers, Prometheus, VS Code, Chrome, Amazon DCV virtual session `lab`).
- **Instance Type:** `t3.large` Spot (2 vCPU, 8 GiB RAM), automatic fallback to `t3a.large` across `eu-west-3a/b/c`.
- **Hardening:** `IMDSv2` required (`httpPutResponseHopLimit: 2`), encrypted 20 GiB `gp3` root volume (`deleteOnTermination: true`), `InstanceInitiatedShutdownBehavior: TERMINATE`, Security Group restricted strictly to **TCP/UDP 8443**, and IAM Instance Profile limited to `AmazonSSMManagedInstanceCore`.

### 1-Click Amazon DCV Login (`authToken`)
- At boot, `UserData` sets the random 16-character password for OS user `student` via `chpasswd`, writes a 32-hex random `authToken` to `/etc/dcv-auth-token` (`chmod 600`), starts a loopback-only Python verifier (`127.0.0.1:8444`) managed by `systemd`, configures `auth-token-verifier="http://127.0.0.1:8444"` in `/etc/dcv/dcv.conf`, restarts `dcvserver`, and verifies virtual session `lab` is active.
- Clicking **Open** launches `https://<IP>:8443/?authToken=<TOKEN>#lab` directly into the XFCE desktop without typing credentials, while `student` + password remains available as fallback.

### Quadruple Termination Safeguards
1. **Exact One-Time Timer:** EventBridge Scheduler triggers `ec2-lifecycle` at `T + lifetimeMinutes` (`ActionAfterCompletion: DELETE`).
2. **15-Minute Safety Sweeper:** Recurring EventBridge Scheduler scans all EC2 instances tagged `PortalManaged=true` and DynamoDB records past `ExpiresAt`.
3. **OS-Level Fallback:** `shutdown -h +<lifetimeMinutes>` paired with `InstanceInitiatedShutdownBehavior: TERMINATE`.
4. **DCV Idle Watchdog (Post-Lab Mode):** Cron job (`/etc/cron.d/dcv-idle-watchdog`, every 5 min, 15 min boot grace) queries `dcv describe-session lab --json` (`num-of-connections`) and shuts down after `idleShutdownMinutes` (45 min) of zero active connections.
5. **Spot Interruption Sync:** EventBridge Rule on `EC2 Spot Instance Interruption Warning` marks `SPOT_INTERRUPTED`, releases the global slot, and automatically refunds `-1` session credit to the student.

---

## 6. Operational Modes & Hard Lock

### Dynamic Presets in `/admin` (`Portal Controls`)
| Setting | Lab Mode (TP) | Post-Lab Self-Service Mode |
|---|---|---|
| `maxInstances` | `45` | `5` |
| `lifetimeMinutes` | `360` (6 hours) | `90` (1h30) |
| `maxSessionsPerStudent` | Unlimited (`null`) | `3` (1 credit = 1 launch) |
| `idleShutdownMinutes` | Disabled (`null`) | `45` minutes |
| `closesAt` | None (`null`) | Auto-close date (default `+7 days 23:59`) |

### Infrastructure Hard Lock (`npm run lock` / `npm run unlock`)
Setting CDK context `-c locked=true` (~30-second CloudFormation update) applies three independent AWS-level locks while keeping the CloudFront URL, Cognito pool, and DynamoDB table intact:
1. Removes `ec2:RunInstances`, `ec2:CreateTags`, `iam:PassRole`, and `scheduler:CreateSchedule` from `student-api`'s IAM role.
2. Deletes the `POST /api/student/instance` route from API Gateway.
3. Sets `ReservedConcurrentExecutions = 0` on `isep-dcv-portal-student-api`.

Admin (`/admin`) and lifecycle (`ec2-lifecycle`) Lambdas remain operational.

---

## 7. API Surface

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /api/student/portal-status` | Public | Returns `{ isOpen, closesAt, requiresSessionCode }` |
| `POST /api/student/login` | Whitelist + Student # (+ Code) | Authenticates student; returns HMAC JWT, quota, capacity & active instance |
| `GET /api/student/instance` | Student HMAC JWT | Polls state, runs `:8443` healthcheck after 60s, returns credentials once `RUNNING` |
| `POST /api/student/instance` | Student HMAC JWT | Atomically reserves slot/credit and launches EC2 Spot *(removed when locked)* |
| `DELETE /api/student/instance` | Student HMAC JWT | Terminates student's own instance and cancels timer |
| `GET /api/admin/instances` | Cognito JWT | Lists active & recent instances (with IP, credentials, countdown) + config |
| `DELETE /api/admin/instances/{id}` | Cognito JWT | Terminates a single instance and releases quota |
| `POST /api/admin/instances/kill-all` | Cognito JWT | Terminates all active student instances |
| `GET / PUT /api/admin/config` | Cognito JWT | Reads / updates portal controls and mode parameters |
| `GET /api/admin/students` | Cognito JWT | Lists whitelisted students with `sessionsUsed` and lockout status |
| `POST /api/admin/students/import` | Cognito JWT | Bulk CSV or single-student upsert (preserves existing `sessionsUsed`) |
| `DELETE /api/admin/students/{email}` | Cognito JWT | Removes student from whitelist |
| `POST /api/admin/students/{email}/unlock` | Cognito JWT | Clears 5-failure brute-force lockout |
| `POST /api/admin/students/{email}/reset-quota` | Cognito JWT | Resets `sessionsUsed` to `0` for one student |
| `POST /api/admin/students/reset-all-quotas` | Cognito JWT | Resets `sessionsUsed` to `0` for all students |

---

## 8. Security Posture & Known Trade-Offs

### Implemented Controls
- No inbound SSH (22) or RDP (3389); SSM Session Manager only.
- `ec2:TerminateInstances` strictly conditioned on `aws:ResourceTag/PortalManaged = true`.
- `iam:PassRole` strictly scoped to the EC2 instance role and EventBridge Scheduler execution role.
- CloudFront security headers (`HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`).
- Cloud-init user-data files scrubbed after execution; API Gateway stage throttled at `50 req/s` (burst `100`).

### Accepted Trade-Offs & Future Hardening Options
- **Self-signed DCV TLS certificate:** Required because instances are accessed via raw public IP; documented with browser screenshots in `kafka_lab_instructions.pdf`.
- **`authToken` in URL query string:** Acceptable for ephemeral 90m–6h student labs on personal laptops; leaves token in browser history.
- **Recommended hardening before scaling beyond a single class:** Add a CloudFront `Content-Security-Policy` header, enforce atomic `ADD failedAttempts` on login failures, `REMOVE password` from DynamoDB on termination, require explicit `Admins` group membership in `verifyAdminClaims`, and detach CDK deployment policies from CI/local IAM users between deploys.

---

## 9. Cost & Capacity Profile (`eu-west-3` Paris)

| Scenario | Calculation | Estimated Cost |
|---|---|---|
| **Control plane (idle / locked)** | Secrets Manager (`$0.40/mo`), all other services in AWS Free Tier | **~$0.10 / week** |
| **In-class Lab (45 × `t3.large` Spot × 4 h)** | `180 h × ~$0.0115/h` Spot + `~$0.50` gp3 EBS | **~$2.60 total** |
| **Post-Lab Week (45 students × 3 × 90 m max)** | `202.5 h max × ~$0.014/h` (Spot + EBS) | **~$1.50 – $2.90 max** |
| **Total per full lab cycle (class + 1 week)** | Compute + EBS + Control plane | **~$4.50 – $6.00** |

### Verified Account Limits (`eu-west-3`)
- **EC2 Spot Standard vCPU Quota (`L-34B43A08`):** `1,080 vCPUs` (540 × `t3.large` max; 45 students = 8.3% utilization).
- **VPC IP Capacity:** `3 × /24` subnets = `753` usable IPv4 addresses.
- **API Gateway Throttling:** `50 req/s`, burst `100` (comfortably absorbs 45 simultaneous launches + 5s polling).

---

## 10. Operational Runbook

```bash
# Deploy or update full stack
cd portal
npm run deploy

# Before lab session (~30s): unlock EC2 launches
npm run unlock
# Then in /admin: import student CSV -> Apply Lab Mode -> Save Configuration

# End of lab session: switch to Post-Lab in /admin
# Instances -> Kill All | Students -> Reset All Quotas | Portal Controls -> Apply Post-Lab Mode -> Save

# After report deadline (~30s): hard-lock backend (keeps URL & data at ~$0.10/wk)
npm run lock

# Full teardown ($0/month)
npx cdk destroy
```
