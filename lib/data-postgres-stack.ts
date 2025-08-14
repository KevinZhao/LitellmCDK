import * as cdk from 'aws-cdk-lib';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface DataPostgresStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly databaseSecurityGroup: ec2.SecurityGroup;
  readonly databaseName?: string;
  readonly useServerless?: boolean;
  readonly minCapacity?: number;
  readonly maxCapacity?: number;
  readonly autoPauseMinutes?: number;
  readonly backupRetentionDays?: number;
  readonly enablePerformanceInsights?: boolean;
}

export class DataPostgresStack extends cdk.Stack {
  public readonly cluster: rds.DatabaseCluster | rds.ServerlessCluster;
  public readonly databaseSecret: secretsmanager.Secret;
  public readonly databaseEndpoint: string;
  public readonly databasePort: string;

  constructor(scope: Construct, id: string, props: DataPostgresStackProps) {
    super(scope, id, props);

    const config = {
      databaseName: props.databaseName ?? 'litellm',
      useServerless: props.useServerless ?? true,
      minCapacity: props.minCapacity ?? 0.5,
      maxCapacity: props.maxCapacity ?? 4,
      autoPauseMinutes: props.autoPauseMinutes ?? 10,
      backupRetentionDays: props.backupRetentionDays ?? 7,
      enablePerformanceInsights: props.enablePerformanceInsights ?? true,
    };

    // 创建 KMS 密钥用于加密
    const encryptionKey = new kms.Key(this, 'DatabaseEncryptionKey', {
      description: 'KMS key for Aurora PostgreSQL encryption',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 创建数据库凭证
    this.databaseSecret = new secretsmanager.Secret(this, 'DatabaseSecret', {
      description: 'Aurora PostgreSQL database credentials',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          username: 'postgres',
        }),
        generateStringKey: 'password',
        excludeCharacters: ' %+~`#$&*()|[]{}:;<>?!\'/@"\\',
        passwordLength: 32,
      },
    });

    // 选择子网组 - 使用公有子网（默认VPC没有隔离子网）
    const subnetGroup = new rds.SubnetGroup(this, 'DatabaseSubnetGroup', {
      description: 'Subnet group for Aurora PostgreSQL',
      vpc: props.vpc,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PUBLIC,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 创建参数组
    const parameterGroup = new rds.ParameterGroup(this, 'DatabaseParameterGroup', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: rds.AuroraPostgresEngineVersion.VER_15_3,
      }),
      description: 'Custom parameter group for Aurora PostgreSQL',
      parameters: {
        'shared_preload_libraries': 'pg_stat_statements',
        'log_statement': 'all',
        'log_duration': '1',
        'log_min_duration_statement': '1000', // 记录慢查询 (> 1秒)
        'auto_explain.log_min_duration': '1000',
        'random_page_cost': '1.1', // SSD优化
      },
    });

    if (config.useServerless) {
      // 创建 Aurora Serverless v2 集群
      const serverlessCluster = new rds.DatabaseCluster(this, 'ServerlessCluster', {
        engine: rds.DatabaseClusterEngine.auroraPostgres({
          version: rds.AuroraPostgresEngineVersion.VER_15_3,
        }),
        credentials: rds.Credentials.fromSecret(this.databaseSecret),
        defaultDatabaseName: config.databaseName,
        vpc: props.vpc,
        vpcSubnets: {
          subnetType: ec2.SubnetType.PUBLIC,
        },
        securityGroups: [props.databaseSecurityGroup],
        storageEncryptionKey: encryptionKey,
        backup: {
          retention: cdk.Duration.days(config.backupRetentionDays),
          preferredWindow: '03:00-04:00',
        },
        preferredMaintenanceWindow: 'sun:04:00-sun:05:00',
        cloudwatchLogsExports: ['postgresql'],
        cloudwatchLogsRetention: logs.RetentionDays.ONE_MONTH,
        parameterGroup: parameterGroup,
        serverlessV2MinCapacity: config.minCapacity,
        serverlessV2MaxCapacity: config.maxCapacity,
        writer: rds.ClusterInstance.serverlessV2('Writer', {
          publiclyAccessible: false,
          enablePerformanceInsights: config.enablePerformanceInsights,
        }),
        readers: [
          rds.ClusterInstance.serverlessV2('Reader', {
            publiclyAccessible: false,
            enablePerformanceInsights: config.enablePerformanceInsights,
            scaleWithWriter: true,
          }),
        ],
        deletionProtection: true,
        removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      });

      this.cluster = serverlessCluster;
      this.databaseEndpoint = serverlessCluster.clusterEndpoint.hostname;
      this.databasePort = serverlessCluster.clusterEndpoint.port.toString();

    } else {
      // 创建传统 Aurora 集群 (Multi-AZ)
      const traditionalCluster = new rds.DatabaseCluster(this, 'TraditionalCluster', {
        engine: rds.DatabaseClusterEngine.auroraPostgres({
          version: rds.AuroraPostgresEngineVersion.VER_15_3,
        }),
        credentials: rds.Credentials.fromSecret(this.databaseSecret),
        defaultDatabaseName: config.databaseName,
        vpc: props.vpc,
        vpcSubnets: {
          subnetType: ec2.SubnetType.PUBLIC,
        },
        securityGroups: [props.databaseSecurityGroup],
        storageEncryptionKey: encryptionKey,
        backup: {
          retention: cdk.Duration.days(config.backupRetentionDays),
          preferredWindow: '03:00-04:00',
        },
        preferredMaintenanceWindow: 'sun:04:00-sun:05:00',
        cloudwatchLogsExports: ['postgresql'],
        cloudwatchLogsRetention: logs.RetentionDays.ONE_MONTH,
        parameterGroup: parameterGroup,
        writer: rds.ClusterInstance.provisioned('Writer', {
          instanceType: ec2.InstanceType.of(
            ec2.InstanceClass.BURSTABLE4_GRAVITON,
            ec2.InstanceSize.MEDIUM
          ),
          publiclyAccessible: false,
          enablePerformanceInsights: config.enablePerformanceInsights,
        }),
        readers: [
          rds.ClusterInstance.provisioned('Reader1', {
            instanceType: ec2.InstanceType.of(
              ec2.InstanceClass.BURSTABLE4_GRAVITON,
              ec2.InstanceSize.MEDIUM
            ),
            publiclyAccessible: false,
            enablePerformanceInsights: config.enablePerformanceInsights,
          }),
        ],
        deletionProtection: true,
        removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      });

      this.cluster = traditionalCluster;
      this.databaseEndpoint = traditionalCluster.clusterEndpoint.hostname;
      this.databasePort = traditionalCluster.clusterEndpoint.port.toString();
    }

    // 创建CloudWatch告警
    new cdk.aws_cloudwatch.Alarm(this, 'DatabaseCPUAlarm', {
      metric: new cdk.aws_cloudwatch.Metric({
        namespace: 'AWS/RDS',
        metricName: 'ServerlessDatabaseCapacity',
        dimensionsMap: {
          DBClusterIdentifier: this.cluster.clusterIdentifier,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: config.maxCapacity * 0.8,
      evaluationPeriods: 2,
      treatMissingData: cdk.aws_cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // 输出
    new cdk.CfnOutput(this, 'DatabaseEndpoint', {
      value: this.databaseEndpoint,
      description: 'Aurora PostgreSQL Endpoint',
      exportName: `${this.stackName}-Database-Endpoint`,
    });

    new cdk.CfnOutput(this, 'DatabasePort', {
      value: this.databasePort,
      description: 'Aurora PostgreSQL Port',
      exportName: `${this.stackName}-Database-Port`,
    });

    new cdk.CfnOutput(this, 'DatabaseSecretArn', {
      value: this.databaseSecret.secretArn,
      description: 'Database Secret ARN',
      exportName: `${this.stackName}-Database-Secret-ARN`,
    });

    new cdk.CfnOutput(this, 'DatabaseName', {
      value: config.databaseName,
      description: 'Database Name',
      exportName: `${this.stackName}-Database-Name`,
    });
  }
}