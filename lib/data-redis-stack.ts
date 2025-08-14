import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';

export interface DataRedisStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly redisSecurityGroup: ec2.SecurityGroup;
  readonly cacheNodeType?: string;
  readonly numCacheNodes?: number;
  readonly enableClusterMode?: boolean;
  readonly numNodeGroups?: number;
  readonly replicasPerNodeGroup?: number;
  readonly automaticFailoverEnabled?: boolean;
  readonly snapshotRetentionLimit?: number;
  readonly enableTransitEncryption?: boolean;
  readonly enableAtRestEncryption?: boolean;
}

export class DataRedisStack extends cdk.Stack {
  public readonly redisCluster: elasticache.CfnReplicationGroup;
  public readonly redisEndpoint: string;
  public readonly redisPort: string;
  public readonly redisSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: DataRedisStackProps) {
    super(scope, id, props);

    const config = {
      cacheNodeType: props.cacheNodeType ?? 'cache.t4g.micro', // ARM-based Graviton2
      numCacheNodes: props.numCacheNodes ?? 2,
      enableClusterMode: props.enableClusterMode ?? true,
      numNodeGroups: props.numNodeGroups ?? 2, // 分片数量
      replicasPerNodeGroup: props.replicasPerNodeGroup ?? 1, // 每个分片的副本数
      automaticFailoverEnabled: props.automaticFailoverEnabled ?? true,
      snapshotRetentionLimit: props.snapshotRetentionLimit ?? 5,
      enableTransitEncryption: props.enableTransitEncryption ?? true,
      enableAtRestEncryption: props.enableAtRestEncryption ?? true,
    };

    // 创建子网组 - 使用公有子网（默认VPC没有隔离子网）
    const cacheSubnetGroup = new elasticache.CfnSubnetGroup(this, 'CacheSubnetGroup', {
      description: 'Subnet group for ElastiCache Redis',
      subnetIds: props.vpc.publicSubnets.map(subnet => subnet.subnetId),
    });

    // 创建参数组 - Redis 7.0基础配置（仅包含必要的参数）
    const parameterGroup = new elasticache.CfnParameterGroup(this, 'RedisParameterGroup', {
      cacheParameterGroupFamily: 'redis7',
      description: 'Custom parameter group for Redis 7.0',
      properties: {
        'maxmemory-policy': 'allkeys-lru', // LRU驱逐策略
        'timeout': '300', // 5分钟客户端空闲超时
        'notify-keyspace-events': 'Ex', // 启用键过期事件
      },
    });

    // 生成Redis认证令牌（密码）
    this.redisSecret = new secretsmanager.Secret(this, 'RedisAuthToken', {
      description: 'Redis AUTH token',
      generateSecretString: {
        excludeCharacters: '@%*()_+=`~{}[]|\\:";\'?,./',
        passwordLength: 32,
      },
    });

    // 创建日志组
    const logGroup = new logs.LogGroup(this, 'RedisLogGroup', {
      logGroupName: `/aws/elasticache/${this.stackName}-redis`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 创建ElastiCache复制组
    this.redisCluster = new elasticache.CfnReplicationGroup(this, 'RedisReplicationGroup', {
      replicationGroupDescription: 'LiteLLM Redis Cluster',
      engine: 'redis',
      engineVersion: '7.0',
      cacheNodeType: config.cacheNodeType,
      cacheSubnetGroupName: cacheSubnetGroup.ref,
      securityGroupIds: [props.redisSecurityGroup.securityGroupId],
      
      // 集群模式配置
      ...(config.enableClusterMode ? {
        cacheParameterGroupName: parameterGroup.ref,
        numNodeGroups: config.numNodeGroups,
        replicasPerNodeGroup: config.replicasPerNodeGroup,
      } : {
        numCacheClusters: config.numCacheNodes,
      }),

      // 高可用配置（Multi-AZ必须启用自动故障转移）
      automaticFailoverEnabled: true, // Multi-AZ要求必须启用
      multiAzEnabled: true,
      preferredMaintenanceWindow: 'sun:05:00-sun:06:00',
      
      // 备份配置
      snapshotRetentionLimit: config.snapshotRetentionLimit,
      snapshotWindow: '03:00-04:00',
      
      // 安全配置
      transitEncryptionEnabled: config.enableTransitEncryption,
      atRestEncryptionEnabled: config.enableAtRestEncryption,
      authToken: this.redisSecret.secretValue.unsafeUnwrap(), // 生产环境应该使用更安全的方式
      
      // 日志配置
      logDeliveryConfigurations: [
        {
          destinationDetails: {
            cloudWatchLogsDetails: {
              logGroup: logGroup.logGroupName,
            },
          },
          destinationType: 'cloudwatch-logs',
          logFormat: 'json',
          logType: 'slow-log',
        },
      ],

      // 通知配置
      notificationTopicArn: undefined, // 可以添加SNS主题用于告警

      // 标签
      tags: [
        {
          key: 'Name',
          value: `${this.stackName}-Redis-Cluster`,
        },
        {
          key: 'Environment',
          value: 'Production',
        },
      ],
    });

    // 设置endpoints
    if (config.enableClusterMode) {
      this.redisEndpoint = this.redisCluster.attrConfigurationEndPointAddress;
      this.redisPort = this.redisCluster.attrConfigurationEndPointPort;
    } else {
      this.redisEndpoint = this.redisCluster.attrPrimaryEndPointAddress;
      this.redisPort = this.redisCluster.attrPrimaryEndPointPort;
    }

    // 创建CloudWatch告警
    // CPU使用率告警
    new cloudwatch.Alarm(this, 'RedisCPUAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ElastiCache',
        metricName: 'CPUUtilization',
        dimensionsMap: {
          CacheClusterId: this.redisCluster.ref,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 75,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Redis CPU utilization is too high',
    });

    // 内存使用率告警
    new cloudwatch.Alarm(this, 'RedisMemoryAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ElastiCache',
        metricName: 'DatabaseMemoryUsagePercentage',
        dimensionsMap: {
          CacheClusterId: this.redisCluster.ref,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 90,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Redis memory usage is too high',
    });

    // 连接数告警
    new cloudwatch.Alarm(this, 'RedisConnectionsAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ElastiCache',
        metricName: 'CurrConnections',
        dimensionsMap: {
          CacheClusterId: this.redisCluster.ref,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 500,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Redis connections count is too high',
    });

    // 驱逐告警
    new cloudwatch.Alarm(this, 'RedisEvictionsAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ElastiCache',
        metricName: 'Evictions',
        dimensionsMap: {
          CacheClusterId: this.redisCluster.ref,
        },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1000,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Redis is evicting too many keys',
    });

    // 输出
    new cdk.CfnOutput(this, 'RedisEndpoint', {
      value: this.redisEndpoint,
      description: 'Redis Cluster Endpoint',
      exportName: `${this.stackName}-Redis-Endpoint`,
    });

    new cdk.CfnOutput(this, 'RedisPort', {
      value: this.redisPort,
      description: 'Redis Cluster Port',
      exportName: `${this.stackName}-Redis-Port`,
    });

    new cdk.CfnOutput(this, 'RedisSecretArn', {
      value: this.redisSecret.secretArn,
      description: 'Redis Auth Token Secret ARN',
      exportName: `${this.stackName}-Redis-Secret-ARN`,
    });

    new cdk.CfnOutput(this, 'RedisClusterMode', {
      value: config.enableClusterMode ? 'enabled' : 'disabled',
      description: 'Redis Cluster Mode Status',
      exportName: `${this.stackName}-Redis-Cluster-Mode`,
    });
  }
}