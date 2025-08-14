#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { NetworkStack } from '../lib/network-stack';
import { DataPostgresStack } from '../lib/data-postgres-stack';
import { DataRedisStack } from '../lib/data-redis-stack';
import { EcsStack } from '../lib/ecs-stack';

const app = new cdk.App();

// 从context获取环境配置
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT || app.node.tryGetContext('account'),
  region: process.env.CDK_DEFAULT_REGION || app.node.tryGetContext('region') || 'us-east-1',
};

// 获取配置参数
const stackPrefix = app.node.tryGetContext('stackPrefix') || 'LiteLLM-HA';
const domainName = app.node.tryGetContext('domainName');
const certificateArn = app.node.tryGetContext('certificateArn');
const containerImage = app.node.tryGetContext('containerImage') || 'ghcr.io/berriai/litellm:main-latest';

// 环境特定配置
const isProd = app.node.tryGetContext('environment') === 'production';
const config = {
  // 网络配置
  vpcCidr: app.node.tryGetContext('vpcCidr') || '10.0.0.0/16',
  maxAzs: isProd ? 3 : 2,
  natGateways: isProd ? 2 : 1,
  enableVpcEndpoints: isProd,

  // PostgreSQL配置
  useServerless: app.node.tryGetContext('useServerlessDb') !== false,
  dbMinCapacity: isProd ? 0.5 : 0.5,
  dbMaxCapacity: isProd ? 4 : 2,
  dbAutoPauseMinutes: isProd ? 0 : 10, // 生产环境不自动暂停
  dbBackupRetentionDays: isProd ? 30 : 7,
  enablePerformanceInsights: isProd,

  // Redis配置
  cacheNodeType: isProd ? 'cache.t4g.small' : 'cache.t4g.micro',
  enableClusterMode: isProd,
  numNodeGroups: isProd ? 2 : 1,
  replicasPerNodeGroup: isProd ? 1 : 0,
  automaticFailoverEnabled: isProd,
  snapshotRetentionLimit: isProd ? 7 : 1,
  enableTransitEncryption: true,
  enableAtRestEncryption: true,

  // ECS配置
  cpu: isProd ? 2048 : 1024,
  memory: isProd ? 4096 : 2048,
  desiredCount: isProd ? 3 : 2,
  minCapacity: isProd ? 2 : 1,
  maxCapacity: isProd ? 10 : 4,
  targetCpuUtilization: 70,
  enableXRay: isProd,
};

// 添加标签
const tags = {
  Project: 'LiteLLM',
  Environment: isProd ? 'Production' : 'Development',
  ManagedBy: 'CDK',
  CostCenter: app.node.tryGetContext('costCenter') || 'Engineering',
  Owner: app.node.tryGetContext('owner') || 'DevOps',
};

// 创建网络栈
const networkStack = new NetworkStack(app, `${stackPrefix}-Network`, {
  env,
  cidr: config.vpcCidr,
  maxAzs: config.maxAzs,
  natGateways: config.natGateways,
  enableVpcEndpoints: config.enableVpcEndpoints,
  description: 'Network infrastructure for LiteLLM HA deployment',
});

// 创建PostgreSQL数据栈
const postgresStack = new DataPostgresStack(app, `${stackPrefix}-Postgres`, {
  env,
  vpc: networkStack.vpc,
  databaseSecurityGroup: networkStack.databaseSecurityGroup,
  databaseName: 'litellm',
  useServerless: config.useServerless,
  minCapacity: config.dbMinCapacity,
  maxCapacity: config.dbMaxCapacity,
  autoPauseMinutes: config.dbAutoPauseMinutes,
  backupRetentionDays: config.dbBackupRetentionDays,
  enablePerformanceInsights: config.enablePerformanceInsights,
  description: 'Aurora PostgreSQL database for LiteLLM',
});
postgresStack.addDependency(networkStack);

// 创建Redis数据栈
const redisStack = new DataRedisStack(app, `${stackPrefix}-Redis`, {
  env,
  vpc: networkStack.vpc,
  redisSecurityGroup: networkStack.redisSecurityGroup,
  cacheNodeType: config.cacheNodeType,
  enableClusterMode: config.enableClusterMode,
  numNodeGroups: config.numNodeGroups,
  replicasPerNodeGroup: config.replicasPerNodeGroup,
  automaticFailoverEnabled: config.automaticFailoverEnabled,
  snapshotRetentionLimit: config.snapshotRetentionLimit,
  enableTransitEncryption: config.enableTransitEncryption,
  enableAtRestEncryption: config.enableAtRestEncryption,
  description: 'ElastiCache Redis cluster for LiteLLM',
});
redisStack.addDependency(networkStack);

// 创建ECS栈
const ecsStack = new EcsStack(app, `${stackPrefix}-ECS`, {
  env,
  vpc: networkStack.vpc,
  ecsSecurityGroup: networkStack.ecsSecurityGroup,
  albSecurityGroup: networkStack.albSecurityGroup,
  databaseSecret: postgresStack.databaseSecret,
  databaseEndpoint: postgresStack.databaseEndpoint,
  databasePort: postgresStack.databasePort,
  redisSecret: redisStack.redisSecret,
  redisEndpoint: redisStack.redisEndpoint,
  redisPort: redisStack.redisPort,
  domainName: domainName,
  certificateArn: certificateArn,
  containerImage: containerImage,
  cpu: config.cpu,
  memory: config.memory,
  desiredCount: config.desiredCount,
  minCapacity: config.minCapacity,
  maxCapacity: config.maxCapacity,
  targetCpuUtilization: config.targetCpuUtilization,
  enableXRay: config.enableXRay,
  description: 'ECS Fargate service running LiteLLM',
});
ecsStack.addDependency(postgresStack);
ecsStack.addDependency(redisStack);

// 应用标签到所有栈
[networkStack, postgresStack, redisStack, ecsStack].forEach(stack => {
  Object.entries(tags).forEach(([key, value]) => {
    cdk.Tags.of(stack).add(key, value);
  });
});

// 输出部署摘要
const summaryStack = new cdk.Stack(app, `${stackPrefix}-Summary`, {
  env,
  description: 'Deployment summary for LiteLLM HA',
});

new cdk.CfnOutput(summaryStack, 'DeploymentSummary', {
  value: JSON.stringify({
    environment: isProd ? 'Production' : 'Development',
    region: env.region,
    stacks: {
      network: networkStack.stackName,
      postgres: postgresStack.stackName,
      redis: redisStack.stackName,
      ecs: ecsStack.stackName,
    },
    endpoints: {
      alb: `http://${ecsStack.alb.loadBalancerDnsName}`,
      ...(domainName ? { domain: `https://${domainName}` } : {}),
    },
    configuration: {
      vpcCidr: config.vpcCidr,
      availabilityZones: config.maxAzs,
      ecsInstances: `${config.minCapacity}-${config.maxCapacity}`,
      databaseType: config.useServerless ? 'Aurora Serverless v2' : 'Aurora Provisioned',
      redisMode: config.enableClusterMode ? 'Cluster Mode' : 'Non-Cluster Mode',
    },
  }, null, 2),
  description: 'Complete deployment configuration summary',
});

summaryStack.addDependency(ecsStack);

// 合成CDK应用
app.synth();