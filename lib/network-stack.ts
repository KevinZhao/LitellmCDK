import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface NetworkStackProps extends cdk.StackProps {
  readonly cidr?: string;
  readonly maxAzs?: number;
  readonly natGateways?: number;
  readonly enableVpcEndpoints?: boolean;
}

export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.IVpc;
  public readonly ecsSecurityGroup: ec2.SecurityGroup;
  public readonly albSecurityGroup: ec2.SecurityGroup;
  public readonly databaseSecurityGroup: ec2.SecurityGroup;
  public readonly redisSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: NetworkStackProps) {
    super(scope, id, props);

    const config = {
      cidr: props?.cidr ?? '10.0.0.0/16',
      maxAzs: props?.maxAzs ?? 3,
      natGateways: props?.natGateways ?? 1,
      enableVpcEndpoints: props?.enableVpcEndpoints ?? true,
    };

    // 使用现有的默认VPC以避免配额限制
    // 如果需要创建新VPC，请先提高AWS配额限制
    this.vpc = ec2.Vpc.fromLookup(this, 'DefaultVPC', {
      isDefault: true,
    });

    // 注意：使用默认VPC时，某些功能可能受限
    // 生产环境建议创建专用VPC

    // VPC Flow Logs（使用默认VPC时可能无法添加）
    // this.vpc.addFlowLog('VPCFlowLog', {
    //   destination: ec2.FlowLogDestination.toCloudWatchLogs(),
    //   trafficType: ec2.FlowLogTrafficType.ALL,
    // });

    // 创建安全组 - ALB
    this.albSecurityGroup = new ec2.SecurityGroup(this, 'ALB-SecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for Application Load Balancer',
      allowAllOutbound: false,
    });

    // ALB 入站规则 - 允许 HTTPS (443) 和 HTTP (80) 
    this.albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Allow HTTPS from anywhere'
    );
    
    this.albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow HTTP from anywhere (redirect to HTTPS)'
    );

    // 创建安全组 - ECS
    this.ecsSecurityGroup = new ec2.SecurityGroup(this, 'ECS-SecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for ECS tasks',
      allowAllOutbound: true, // 需要访问外部API
    });

    // ECS只允许从ALB接收流量
    this.ecsSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.allTcp(),
      'Allow traffic from ALB'
    );

    // ALB 出站规则 - 只允许到ECS
    this.albSecurityGroup.addEgressRule(
      this.ecsSecurityGroup,
      ec2.Port.allTcp(),
      'Allow traffic to ECS tasks'
    );

    // 创建安全组 - PostgreSQL
    this.databaseSecurityGroup = new ec2.SecurityGroup(this, 'Database-SecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for Aurora PostgreSQL',
      allowAllOutbound: false,
    });

    // 数据库只允许从ECS接收流量
    this.databaseSecurityGroup.addIngressRule(
      this.ecsSecurityGroup,
      ec2.Port.tcp(5432),
      'Allow PostgreSQL from ECS'
    );

    // 创建安全组 - Redis
    this.redisSecurityGroup = new ec2.SecurityGroup(this, 'Redis-SecurityGroup', {
      vpc: this.vpc,
      description: 'Security group for ElastiCache Redis',
      allowAllOutbound: false,
    });

    // Redis只允许从ECS接收流量
    this.redisSecurityGroup.addIngressRule(
      this.ecsSecurityGroup,
      ec2.Port.tcp(6379),
      'Allow Redis from ECS'
    );

    // VPC Endpoints（使用默认VPC时暂时跳过）
    // 注意：生产环境建议启用VPC Endpoints以提高安全性和降低成本

    // 输出
    new cdk.CfnOutput(this, 'VPCId', {
      value: this.vpc.vpcId,
      description: 'VPC ID',
      exportName: `${this.stackName}-VPC-ID`,
    });

    new cdk.CfnOutput(this, 'VPCCidr', {
      value: this.vpc.vpcCidrBlock,
      description: 'VPC CIDR',
      exportName: `${this.stackName}-VPC-CIDR`,
    });
  }
}