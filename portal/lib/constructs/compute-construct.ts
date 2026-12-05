import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import type { PortalConfig } from '../config.js';

export interface ComputeConstructProps {
  readonly config: PortalConfig;
}

export class ComputeConstruct extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly instanceRole: iam.Role;
  public readonly launchTemplate: ec2.LaunchTemplate;
  public readonly publicSubnetIds: string[];

  constructor(scope: Construct, id: string, props: ComputeConstructProps) {
    super(scope, id);

    const { config } = props;

    // Dedicated public-only VPC ($0/month - no NAT Gateways needed; Lambdas stay outside VPC)
    this.vpc = new ec2.Vpc(this, 'StudentVpc', {
      vpcName: `${config.projectName}-vpc`,
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'StudentPublic',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
          mapPublicIpOnLaunch: true,
        },
      ],
    });

    this.publicSubnetIds = this.vpc.publicSubnets.map((subnet) => subnet.subnetId);

    // Security group: only Amazon DCV (TCP + UDP 8443) exposed; no inbound SSH/RDP
    this.securityGroup = new ec2.SecurityGroup(this, 'DcvSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `${config.projectName}-dcv-sg`,
      description: 'Allow Amazon DCV (TCP/UDP 8443) to student Spot instances',
      allowAllOutbound: true,
    });

    this.securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(8443),
      'Amazon DCV HTTPS / WebSocket',
    );
    this.securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.udp(8443),
      'Amazon DCV QUIC / UDP',
    );

    // Least-privilege EC2 instance role: SSM Session Manager only for admin troubleshooting
    this.instanceRole = new iam.Role(this, 'StudentInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Least-privilege role for student DCV Spot instances (SSM only)',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    // Launch Template configured for EC2 Spot + IMDSv2 + Encrypted gp3 + Auto-terminate on OS shutdown.
    // Note: associatePublicIpAddress is intentionally omitted so RunInstances can pass SubnetId per AZ
    // while relying on the public subnet's mapPublicIpOnLaunch=true.
    this.launchTemplate = new ec2.LaunchTemplate(this, 'DcvSpotLaunchTemplate', {
      launchTemplateName: `${config.projectName}-spot-lt`,
      machineImage: ec2.MachineImage.genericLinux({
        [config.region]: config.amiId,
      }),
      instanceType: new ec2.InstanceType(config.instanceType),
      securityGroup: this.securityGroup,
      role: this.instanceRole,
      requireImdsv2: true,
      httpPutResponseHopLimit: 2,
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      spotOptions: {
        requestType: ec2.SpotRequestType.ONE_TIME,
        interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE,
      },
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(config.rootVolumeSizeGb, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
  }
}
